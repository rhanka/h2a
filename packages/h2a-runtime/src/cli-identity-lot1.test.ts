import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  consumeOwnerGrantForAct,
  issueOwnerGrant,
  listOwnerGrants,
  ownerGrantsDir,
  purgeStaleOwnerGrants,
  revokeOwnerGrant,
  sanitizeOwnerGrantReason,
} from "./owner-grants.js";
import {
  mintSessionKeyAndSecret,
  readBootId,
  readMachineId,
  readPidNamespaceId,
  readProcStat,
  resolveSessionRuntimeDir,
  SESSION_IDENTITY_SCRUB_KEYS,
  scrubSessionIdentityEnv,
  verifySessionSecretFile,
  writeSessionFiche,
} from "./session-auth.js";
import {
  assertOwnerTerminalAccess,
  isInsideH2aSessionEnv,
} from "./trust-cli.js";
import {
  runAuthorizeIssueCommand,
  runAuthorizeListCommand,
  runAuthorizeRevokeCommand,
} from "./authorize-cli.js";
import {
  LOCAL_WRAPPER,
  localRelaunchCommand,
  tmuxEnvironmentArgs,
  tmuxPaneEnvPrefix,
} from "./tmux.js";
import { buildSessionExecWrapperCommandLine } from "./session-exec-wrapper.js";
import {
  checkCallerOwnsTargetSession,
  describeVerifiedCaller,
  ForeignResumeRefusedError,
  lookupBoundResumeIdentity,
  prepareSessionIdentityLaunch,
  provesResumeKey,
  resolveLaunchSessionIdentity,
  resolveRuntimeDirForLauncher,
} from "./launch-identity.js";
import { prepareStationCliAuth } from "./native-terminal/op.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "h2a-cli-identity-lot1-"));

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

describe("CLI identity lot 1.1+1.2 runtime primitives", () => {
  it("Annex C: scrubSessionIdentityEnv strips all 51 closed keys while keeping owner/session context vars", () => {
    expect(SESSION_IDENTITY_SCRUB_KEYS.length).toBe(51);
    const polluted: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/h",
      H2A_SESSION_HOST: "native",
      H2A_REMOTE_CONTROL: "1",
      REMOTE_DELEGATE_DEPTH: "2",
      TMPDIR: "/tmp/custom-tmp",
      TMP: "/tmp/custom-tmp",
      TEMP: "/tmp/custom-tmp",
      CLAUDE_CODE_SUPPRESS_SESSION_ATTRIBUTION: "1",
      H2A_MCP_AUTHORITY: "central",
    };
    for (const k of SESSION_IDENTITY_SCRUB_KEYS) {
      polluted[k] = `leaked-${k}`;
    }
    const clean = scrubSessionIdentityEnv(polluted);
    for (const k of SESSION_IDENTITY_SCRUB_KEYS) {
      expect(clean[k]).toBeUndefined();
    }
    expect(clean.H2A_SESSION_HOST).toBe("native");
    expect(clean.H2A_REMOTE_CONTROL).toBe("1");
    expect(clean.REMOTE_DELEGATE_DEPTH).toBe("2");
    expect(clean.TMPDIR).toBe("/tmp/custom-tmp");
    expect(clean.TMP).toBe("/tmp/custom-tmp");
    expect(clean.TEMP).toBe("/tmp/custom-tmp");
    expect(clean.CLAUDE_CODE_SUPPRESS_SESSION_ATTRIBUTION).toBe("1");
    expect(clean.H2A_MCP_AUTHORITY).toBe("central");

    // B-1: exclude preserves explicit REMOTE_JOB_ID across scrub while still stripping inherited leaked keys.
    const jobClean = scrubSessionIdentityEnv(polluted, { exclude: new Set(["REMOTE_JOB_ID"]) });
    expect(jobClean.REMOTE_JOB_ID).toBe("leaked-REMOTE_JOB_ID");
    expect(jobClean.H2A_INSTANCE).toBeUndefined();
  });

  it("B-2: tmuxPaneEnvPrefix preserves excluded -e keys and wrapper unsets session refs", () => {
    const prefix = tmuxPaneEnvPrefix({
      excludeUnset: new Set(["H2A_MCP_READY_FILE", "H2A_MCP_READY_NONCE"]),
      setVars: { H2A_SESSION_CLASS: "background", REMOTE_JOB_ID: "job-1" },
    });
    const joined = prefix.join(" ");
    expect(joined).toContain("-u H2A_SESSION_REF");
    expect(joined).not.toContain("-u H2A_MCP_READY_FILE");
    expect(joined).not.toContain("-u H2A_MCP_READY_NONCE");
    expect(prefix).toContain("H2A_SESSION_CLASS=background");
    expect(prefix).toContain("REMOTE_JOB_ID=job-1");
    expect(LOCAL_WRAPPER).toContain("unset H2A_SESSION_REF H2A_SESSION_PROOF_PATH");
  });

  it("NB-4: trust-cli recognizes REMOTE_JOB_ID, H2A_SESSION_REF, and H2A_SESSION_PROOF_PATH as inside-session", () => {
    for (const key of ["REMOTE_JOB_ID", "H2A_SESSION_REF", "H2A_SESSION_PROOF_PATH"]) {
      expect(isInsideH2aSessionEnv({ [key]: "val" })).toBe(true);
    }
    expect(isInsideH2aSessionEnv({ H2A_SESSION_HOST: "native" })).toBe(false);
    expect(() =>
      assertOwnerTerminalAccess({
        stdinIsTTY: false,
        stdoutIsTTY: true,
        env: {},
      }, "authorize"),
    ).toThrow(/interactive owner TTY required/);
    expect(() =>
      assertOwnerTerminalAccess({
        stdinIsTTY: true,
        stdoutIsTTY: true,
        env: { REMOTE_JOB_ID: "job-99" },
      }, "authorize"),
    ).toThrow(/forbidden inside any h2a session/);
  });

  it("verifySessionSecretFile enforces 0600 mode, O_NOFOLLOW, size <= 128B, and constant-time sha256", () => {
    const dir = mkdtempSync(join(SCRATCH, "secret-"));
    const goodPath = join(dir, "good.secret");
    const secret = Buffer.from("0123456789abcdef0123456789abcdef");
    writeFileSync(goodPath, secret, { mode: 0o600 });
    const shaHex = createHash("sha256").update(secret).digest("hex");
    expect(verifySessionSecretFile(goodPath, shaHex)).toBe(true);
    expect(verifySessionSecretFile(goodPath, "0".repeat(64))).toBe(false);
    chmodSync(goodPath, 0o644);
    expect(verifySessionSecretFile(goodPath, shaHex)).toBe(false);
    const linkPath = join(dir, "link.secret");
    symlinkSync(goodPath, linkPath);
    expect(verifySessionSecretFile(linkPath, shaHex)).toBe(false);
    const bigPath = join(dir, "big.secret");
    writeFileSync(bigPath, Buffer.alloc(200, 0x41), { mode: 0o600 });
    expect(verifySessionSecretFile(bigPath, shaHex)).toBe(false);
  });

  it("owner-grants: single-use consume, clock/uptime NB-5 bounds, NB-7 purge & bounded reason, NB-8 warning", () => {
    const rt = mkdtempSync(join(SCRATCH, "grants-rt-"));
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const nowMs = 1_700_000_000_000;
    const bootId = "boot-uuid-1";
    const machineId = readMachineId();

    expect(sanitizeOwnerGrantReason("  hello\x1b[31m\nworld  ")).toEqual({
      ok: true,
      reason: "hello [31m world",
    });
    expect(sanitizeOwnerGrantReason("x".repeat(400)).ok).toBe(false);

    const issued = issueOwnerGrant(rt, {
      act: "central-compact",
      actorId: "codex:work:123456789abc",
      ttlMs: 60_000,
      reason: "compact test",
      now: nowMs,
      bootId,
      machineId,
      uptimeSec: 100,
      issuerPid: process.pid,
      issuerTty: "pts/0",
      expectedUid: uid,
    });
    expect(issued.act).toBe("central-compact");
    expect(listOwnerGrants(rt, { expectedUid: uid, now: nowMs, bootId, machineId, uptimeSec: 100 }).length).toBe(1);

    // Wrong act fails without consuming.
    expect(
      consumeOwnerGrantForAct(rt, {
        act: "central-stop",
        actorId: "codex:work:123456789abc",
        now: nowMs + 1000,
        bootId,
        machineId,
        uptimeSec: 101,
        expectedUid: uid,
      }).ok,
    ).toBe(false);

    // NB-5: future clock or rebooted uptime rejected before consume.
    expect(
      consumeOwnerGrantForAct(rt, {
        act: "central-compact",
        actorId: "codex:work:123456789abc",
        now: nowMs - 10_000,
        bootId,
        machineId,
        uptimeSec: 101,
        expectedUid: uid,
      }).ok,
    ).toBe(false);
    expect(
      consumeOwnerGrantForAct(rt, {
        act: "central-compact",
        actorId: "codex:work:123456789abc",
        now: nowMs + 1000,
        bootId,
        machineId,
        uptimeSec: 10,
        expectedUid: uid,
      }).ok,
    ).toBe(false);

    // Valid consume succeeds once, second consume fails (one-shot).
    const first = consumeOwnerGrantForAct(rt, {
      act: "central-compact",
      actorId: "codex:work:123456789abc",
      now: nowMs + 2000,
      bootId,
      machineId,
      uptimeSec: 102,
      expectedUid: uid,
    });
    expect(first.ok).toBe(true);
    const second = consumeOwnerGrantForAct(rt, {
      act: "central-compact",
      actorId: "codex:work:123456789abc",
      now: nowMs + 2500,
      bootId,
      machineId,
      uptimeSec: 102,
      expectedUid: uid,
    });
    expect(second.ok).toBe(false);

    // NB-7: purge stale expired grants and leftover .tmp/.claiming files.
    const gDir = ownerGrantsDir(rt);
    writeFileSync(join(gDir, "grant.json.tmp"), "{}", { mode: 0o600 });
    writeFileSync(join(gDir, "grant.json.claiming.999"), "{}", { mode: 0o600 });
    const staleSec = (nowMs - 120_000) / 1000;
    utimesSync(join(gDir, "grant.json.tmp"), staleSec, staleSec);
    utimesSync(join(gDir, "grant.json.claiming.999"), staleSec, staleSec);
    const expired = issueOwnerGrant(rt, {
      act: "central-stop",
      actorId: "claude:work:abcdef123456",
      ttlMs: 10_000,
      now: nowMs - 120_000,
      bootId,
      machineId,
      uptimeSec: 10,
      issuerPid: process.pid,
      issuerTty: "pts/0",
      expectedUid: uid,
    });
    const purged = purgeStaleOwnerGrants(rt, {
      now: nowMs,
      bootId,
      machineId,
      uptimeSec: 100,
      expectedUid: uid,
    });
    expect(purged.some((n) => n.includes(expired.grantId))).toBe(true);
    expect(existsSync(join(gDir, "grant.json.tmp"))).toBe(false);
    expect(existsSync(join(gDir, "grant.json.claiming.999"))).toBe(false);

    // CLI authorize issue / list / revoke (NB-8 warning when actor unregistered + TTY owner checks).
    const busRoot = mkdtempSync(join(SCRATCH, "bus-"));
    mkdirSync(join(busRoot, "registry"), { recursive: true });
    writeFileSync(join(busRoot, "registry", "instances.jsonl"), "");
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const cleanCliEnv: Record<string, string | undefined> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: SCRATCH,
      XDG_STATE_HOME: join(SCRATCH, "state"),
      H2A_ROOT: busRoot,
    };
    const cliDeps = {
      stdinIsTTY: true,
      stdoutIsTTY: true,
      env: cleanCliEnv,
      sessionRuntimeDir: rt,
      promptLine: async () => "central-stop",
      stdout: (s: string) => { cliOut.push(s); },
      stderr: (s: string) => { cliErr.push(s); },
    };
    return runAuthorizeIssueCommand(
      "central-stop",
      { for: "codex:unreg:123456789abc", ttl: "5m", reason: "audit test", json: true },
      cliDeps,
    ).then(async (rc) => {
      expect(rc).toBe(0);
      expect(cliErr.join("")).toContain("no active session fiche currently matches");
      expect(cliErr.join("")).toContain("process argv");
      const parsedIssue = JSON.parse(cliOut.at(-1) ?? "");
      expect(parsedIssue.grant.grantId).toMatch(/^[0-9a-f-]{36}$/i);
      cliOut.length = 0;
      const listRc = await runAuthorizeListCommand({ json: true }, cliDeps);
      expect(listRc).toBe(0);
      expect(JSON.parse(cliOut.join("")).grants.length).toBe(1);
      cliOut.length = 0;
      const revRc = await runAuthorizeRevokeCommand(parsedIssue.grant.grantId, { json: true }, cliDeps);
      expect(revRc).toBe(0);
      expect(revokeOwnerGrant(rt, parsedIssue.grant.grantId).ok).toBe(false);
    });
  });

  it("Q2-1 checkCallerOwnsTargetSession permits own delegator and refuses foreign/human with alert", () => {
    const rt = mkdtempSync(join(SCRATCH, "q2-rt-"));
    const stateDir = mkdtempSync(join(SCRATCH, "q2-state-"));
    chmodSync(rt, 0o700);
    const procStat = readProcStat(process.pid);
    expect(procStat).toBeDefined();
    const { sessionKey, secretSha256 } = mintSessionKeyAndSecret(rt);
    writeSessionFiche(rt, {
      version: 1,
      sessionKey,
      actorId: "codex:lead:111111111111",
      agentUuid: "11111111-1111-4111-8111-111111111111",
      host: "codex",
      invocationMode: "headless",
      createdBy: "launcher",
      hostSessionId: null,
      cliPid: null,
      cliStartTime: null,
      sessionClass: "human",
      delegatorInstance: null,
      delegatorSessionKey: null,
      secretSha256,
      leaderPid: process.pid,
      leaderStartTime: procStat!.startTime,
      bootId: readBootId() ?? "nonlinux-boot",
      pidNamespace: readPidNamespaceId("self") ?? "nonlinux-pidns",
      machineId: readMachineId(),
      scopeUnit: null,
      issuedAt: new Date().toISOString(),
    });
    const q2Env: Record<string, string | undefined> = {
      XDG_STATE_HOME: stateDir,
      HOME: SCRATCH,
    };
    for (const key of [
      "H2A_TEST_STATE_ROOT",
      "H2A_TEST_STATE_RECEIPT",
      "H2A_TEST_STATE_ATTESTATION",
      "H2A_TEST_STATE_BARRIER",
      "H2A_TEST_SANDBOX_NONCE",
      "H2A_TEST_OWNER_HOME",
      "H2A_TEST_QUALIFICATION_ROOT",
      "H2A_HOST_QUALIFICATION_RESERVATION",
    ]) {
      if (process.env[key] !== undefined) q2Env[key] = process.env[key];
    }
    const owned = checkCallerOwnsTargetSession({
      commandVerb: "stop",
      targetLabel: "worker-1",
      targetDelegatorInstance: "codex:lead:111111111111",
      sessionRuntimeDir: rt,
      env: q2Env,
    });
    expect(owned.ok).toBe(true);

    const foreign = checkCallerOwnsTargetSession({
      commandVerb: "stop",
      targetLabel: "human-sess",
      targetDelegatorInstance: undefined,
      sessionRuntimeDir: rt,
      env: q2Env,
    });
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) {
      expect(foreign.message).toContain("session-not-owned-by-caller");
    }
    const wrapper = buildSessionExecWrapperCommandLine({
      sessionKey: "sess_wrap",
      relaunchHint: "h2a run claude",
      command: "claude",
      commandArgs: [],
      noShell: true,
    });
    expect(wrapper.some((t) => t.includes("sess_wrap"))).toBe(true);
    expect(lstatSync(rt).isDirectory()).toBe(true);
  });

  it("B-1 clean reboot: launchers idempotently create 0700 runtime dir without D16/injected dir and validate owner/mode", () => {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const storeRoot = mkdtempSync(join(SCRATCH, "clean-reboot-store-"));
    const baseCleanEnv: Record<string, string | undefined> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: SCRATCH,
      H2A_ROOT: storeRoot,
      // Intentionally set XDG_RUNTIME_DIR on Linux test to verify Linux prod ignores env XDG_RUNTIME_DIR.
      XDG_RUNTIME_DIR: join(SCRATCH, "xdg-ignored-on-linux"),
    };

    const pathsToCover = ["run", "delegate", "jobs", "restart", "relaunch", "resume", "restore"] as const;
    for (const label of pathsToCover) {
      const linuxRoot = mkdtempSync(join(SCRATCH, `rb-linux-${label}-`));
      const uidParent = join(linuxRoot, String(uid));
      mkdirSync(uidParent, { mode: 0o700 });
      const expectedLinuxRt = join(uidParent, "h2a");
      expect(existsSync(expectedLinuxRt)).toBe(false);

      const identity =
        label === "delegate" || label === "jobs"
          ? ({
              kind: "mint" as const,
              host: "codex",
              label,
              sessionClass: "background" as const,
              invocationMode: "interactive" as const,
              delegatorInstance: "codex:lead:111111111111",
            })
          : resolveLaunchSessionIdentity({
              host: "claude",
              label,
              sessionClass: label === "run" ? "human" : "background",
              invocationMode: "interactive",
              caller: { actorId: null, sessionKey: null },
              storeRoot,
              env: baseCleanEnv,
            });
      const prepared = prepareSessionIdentityLaunch(identity, {
        ...(label === "delegate" || label === "jobs" ? { jobId: `job-${label}` } : {}),
        storeRoot,
        env: baseCleanEnv,
        uid,
        platform: "linux",
        linuxRunUserRoot: linuxRoot,
      });
      expect(prepared.kind).toBe("verified");
      if (prepared.kind === "verified") {
        expect(prepared.runtimeDir).toBe(expectedLinuxRt);
        const st = lstatSync(expectedLinuxRt);
        expect(st.isDirectory()).toBe(true);
        expect(st.isSymbolicLink()).toBe(false);
        expect(st.uid).toBe(uid);
        expect(st.mode & 0o777).toBe(0o700);
        // Linux prod must NOT create under XDG_RUNTIME_DIR env.
        expect(existsSync(join(baseCleanEnv.XDG_RUNTIME_DIR!, "h2a"))).toBe(false);
      }
      // Second call must be idempotent on existing 0700 dir.
      const rt2 = resolveRuntimeDirForLauncher({
        env: baseCleanEnv,
        uid,
        platform: "linux",
        linuxRunUserRoot: linuxRoot,
      });
      expect(rt2).toBe(expectedLinuxRt);
    }

    // Non-Linux clean reboot creates <XDG_RUNTIME_DIR>/h2a in 0700 idempotently (no D16 / injected dir).
    const darwinXdg = join(mkdtempSync(join(SCRATCH, "rb-darwin-")), "xdg");
    const darwinEnv: Record<string, string | undefined> = {
      ...baseCleanEnv,
      XDG_RUNTIME_DIR: darwinXdg,
    };
    const darwinRt = resolveRuntimeDirForLauncher({
      env: darwinEnv,
      uid,
      platform: "darwin",
    });
    expect(darwinRt).toBe(join(darwinXdg, "h2a"));
    expect(lstatSync(darwinRt).mode & 0o777).toBe(0o700);

    // Station launcher helper (`prepareStationCliAuth`) creates 0700 runtime dir & issues receipt on clean reboot.
    const stationLinuxRoot = mkdtempSync(join(SCRATCH, "rb-station-"));
    mkdirSync(join(stationLinuxRoot, String(uid)), { mode: 0o700 });
    const stationAuth = prepareStationCliAuth(
      { args: ["relaunch", "sess-1"], env: { H2A_SESSION_CLASS: "human" } },
      { baseEnv: baseCleanEnv, uid, platform: "linux", linuxRunUserRoot: stationLinuxRoot },
    );
    try {
      expect(stationAuth.runtimeDir).toBe(join(stationLinuxRoot, String(uid), "h2a"));
      expect(lstatSync(stationAuth.runtimeDir!).mode & 0o777).toBe(0o700);
      expect(stationAuth.launchId).toBeTruthy();
      expect(stationAuth.env["H2A_RUN_LAUNCH_ID"]).toBe(stationAuth.launchId);
    } finally {
      stationAuth.cleanup();
    }

    // Concurrent idempotent creation & rejection of symlink / 0755 pre-existing runtime dirs.
    const badModeRoot = mkdtempSync(join(SCRATCH, "rb-badmode-"));
    const badUidDir = join(badModeRoot, String(uid));
    mkdirSync(join(badUidDir, "h2a"), { recursive: true, mode: 0o755 });
    chmodSync(join(badUidDir, "h2a"), 0o755);
    expect(() =>
      resolveSessionRuntimeDir({
        env: baseCleanEnv,
        uid,
        platform: "linux",
        linuxRunUserRoot: badModeRoot,
        createIfMissing: true,
      }),
    ).toThrow(/0700|unsafe|permissions/i);

    const symlinkRoot = mkdtempSync(join(SCRATCH, "rb-symlink-"));
    const symUidDir = join(symlinkRoot, String(uid));
    mkdirSync(symUidDir, { mode: 0o700 });
    const realTarget = mkdtempSync(join(SCRATCH, "rb-target-"));
    chmodSync(realTarget, 0o700);
    symlinkSync(realTarget, join(symUidDir, "h2a"));
    expect(() =>
      resolveSessionRuntimeDir({
        env: baseCleanEnv,
        uid,
        platform: "linux",
        linuxRunUserRoot: symlinkRoot,
        createIfMissing: true,
      }),
    ).toThrow(/non-symlink|unsafe/i);

    const raceRoot = mkdtempSync(join(SCRATCH, "rb-race-"));
    mkdirSync(join(raceRoot, String(uid)), { mode: 0o700 });
    const firstRace = resolveSessionRuntimeDir({
      env: baseCleanEnv,
      uid,
      platform: "linux",
      linuxRunUserRoot: raceRoot,
      createIfMissing: true,
    });
    const secondRace = resolveSessionRuntimeDir({
      env: baseCleanEnv,
      uid,
      platform: "linux",
      linuxRunUserRoot: raceRoot,
      createIfMissing: true,
    });
    expect(secondRace.dir).toBe(firstRace.dir);
    expect(lstatSync(firstRace.dir).mode & 0o777).toBe(0o700);
  });

  it("Criterion (2) partial: resume falls back to bindings.jsonl + local key proof and mints new login if unbacked", () => {
    const storeRoot = mkdtempSync(join(SCRATCH, "resume-fallback-store-"));
    mkdirSync(join(storeRoot, "identity"), { recursive: true, mode: 0o700 });
    mkdirSync(join(storeRoot, "keys"), { recursive: true, mode: 0o700 });
    mkdirSync(join(storeRoot, "registry"), { recursive: true, mode: 0o700 });
    const agentUuid = randomUUID();
    const actorId = `claude:legacy:${agentUuid.replace(/-/g, "").slice(0, 12)}`;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const safeKey = actorId.replace(/[:/]/g, "-");
    writeFileSync(join(storeRoot, "keys", `${safeKey}.key.pem`), privPem, { mode: 0o600 });
    writeFileSync(join(storeRoot, "keys", `${safeKey}.pub.pem`), pubPem, { mode: 0o600 });
    writeFileSync(
      join(storeRoot, "registry", "instances.jsonl"),
      `${JSON.stringify({ id: actorId, instance: actorId, agentUuid, publicKeys: [pubPem] })}\n`,
    );
    writeFileSync(
      join(storeRoot, "identity", "bindings.jsonl"),
      `${JSON.stringify({
        host: "claude",
        providerSessionId: "legacy-conv-1",
        workspaceId: "ws-1",
        instance: actorId,
        agentUuid,
        at: new Date().toISOString(),
      })}\n`,
    );

    const lookedUp = lookupBoundResumeIdentity({
      host: "claude",
      hostSessionId: "legacy-conv-1",
      storeRoot,
    });
    expect(lookedUp).toEqual({ actorId, agentUuid });

    const preLot1EntryResolved = resolveLaunchSessionIdentity({
      host: "claude",
      label: "legacy-sess",
      sessionClass: "human",
      invocationMode: "interactive",
      hostSessionId: "legacy-conv-1",
      caller: { actorId: null, sessionKey: null },
      storeRoot,
    });
    expect(preLot1EntryResolved.kind).toBe("reuse");
    if (preLot1EntryResolved.kind === "reuse") {
      expect(preLot1EntryResolved.actorId).toBe(actorId);
      expect(preLot1EntryResolved.agentUuid).toBe(agentUuid);
    }

    // Mismatched / missing key proof forces minting a fresh login instead of claiming an unproven binding.
    const wrongKeys = generateKeyPairSync("ed25519");
    writeFileSync(
      join(storeRoot, "keys", `${safeKey}.key.pem`),
      wrongKeys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      { mode: 0o600 },
    );
    const unbacked = resolveLaunchSessionIdentity({
      host: "claude",
      label: "legacy-sess",
      sessionClass: "human",
      invocationMode: "interactive",
      hostSessionId: "legacy-conv-1",
      caller: { actorId: null, sessionKey: null },
      storeRoot,
    });
    expect(unbacked.kind).toBe("mint");
  });

  it("fix2 & NB-r2-1/2/9: a resume reuses only a proven login and refuses a foreign conversation to an agent", () => {
    const storeRoot = mkdtempSync(join(SCRATCH, "resume-own-store-"));
    for (const dir of ["identity", "keys", "registry"]) {
      mkdirSync(join(storeRoot, dir), { recursive: true, mode: 0o700 });
    }
    const env = { HOME: storeRoot, XDG_STATE_HOME: join(storeRoot, "state"), H2A_ROOT: storeRoot };
    const enroll = (label: string) => {
      const agentUuid = randomUUID();
      const actorId = `claude:${label}:${agentUuid.replace(/-/g, "").slice(0, 12)}`;
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
      const keyFile = join(storeRoot, "keys", `${actorId.replace(/[:/]/g, "-")}.key.pem`);
      writeFileSync(keyFile, privateKey.export({ format: "pem", type: "pkcs8" }).toString(), { mode: 0o600 });
      writeFileSync(keyFile.replace(/\.key\.pem$/, ".pub.pem"), pubPem, { mode: 0o600 });
      writeFileSync(
        join(storeRoot, "registry", "instances.jsonl"),
        `${JSON.stringify({ id: actorId, instance: actorId, agentUuid, publicKeys: [pubPem] })}\n`,
        { flag: "a" },
      );
      return { actorId, agentUuid, pubPem, keyFile };
    };
    const lead = enroll("lead");
    const worker = enroll("worker");
    const stranger = "claude:stranger:000000000000";
    const base = {
      host: "claude",
      label: "sess",
      sessionClass: "background" as const,
      invocationMode: "interactive" as const,
      storeRoot,
      env,
    };
    const asLead = { actorId: lead.actorId, sessionKey: "sess_lead_key_00000001", isAgent: true };
    const asOwner = { actorId: null, sessionKey: null, isAgent: false };

    // Own conversation: the resolved login is the verified caller.
    expect(
      resolveLaunchSessionIdentity({
        ...base, hostSessionId: "conv-lead", actorId: lead.actorId, agentUuid: lead.agentUuid, caller: asLead,
      }),
    ).toMatchObject({ kind: "reuse", actorId: lead.actorId });

    // Own sub-agent: the recorded delegator is the caller, and it is kept.
    const sub = resolveLaunchSessionIdentity({
      ...base, hostSessionId: "conv-worker", actorId: worker.actorId, agentUuid: worker.agentUuid,
      delegatorInstance: lead.actorId, delegatorSessionKey: "sess_first_launch_0001", caller: asLead,
    });
    expect(sub).toMatchObject({
      kind: "reuse", actorId: worker.actorId,
      delegatorInstance: lead.actorId, delegatorSessionKey: "sess_first_launch_0001",
    });

    // Foreign conversation: refused to an agent, open to the owner terminal,
    // and the resuming caller never replaces the recorded delegator.
    const foreign = {
      ...base, hostSessionId: "conv-worker", actorId: worker.actorId, agentUuid: worker.agentUuid,
      delegatorInstance: stranger,
    };
    expect(() => resolveLaunchSessionIdentity({ ...foreign, caller: asLead })).toThrow(ForeignResumeRefusedError);
    expect(resolveLaunchSessionIdentity({ ...foreign, caller: asOwner })).toMatchObject({
      kind: "reuse", actorId: worker.actorId, delegatorInstance: stranger,
    });

    // NB-r2-1: a revoked key event withdraws the proof (keys.jsonl is read).
    writeFileSync(
      join(storeRoot, "registry", "keys.jsonl"),
      `${JSON.stringify({ instance: worker.actorId, type: "revoked", publicKey: worker.pubPem })}\n`,
    );
    expect(provesResumeKey(storeRoot, worker.actorId)).toBe(false);
    expect(provesResumeKey(storeRoot, lead.actorId)).toBe(true);
    // NB-r2-2: a registry row whose key is not proven is minted afresh, not reused.
    expect(
      resolveLaunchSessionIdentity({
        ...base, hostSessionId: "conv-worker", actorId: worker.actorId, agentUuid: worker.agentUuid, caller: asOwner,
      }).kind,
    ).toBe("mint");
    // NB-r2-1: registration is mandatory, an absent registry proves nothing.
    rmSync(join(storeRoot, "registry", "instances.jsonl"));
    expect(provesResumeKey(storeRoot, lead.actorId)).toBe(false);
  });

  it("no-MCP fallback: identity status reports the caller the CLI guard verified, never its session key", () => {
    const slot = globalThis as Record<symbol, unknown>;
    const symbol = Symbol.for("h2a.verifiedCallerContext");
    const before = slot[symbol];
    try {
      delete slot[symbol];
      expect(describeVerifiedCaller()).toEqual({
        verified: false, mode: "unverified", instance: null, host: null,
        agentUuid: null, delegatorInstance: null, channel: "cli",
      });
      slot[symbol] = {
        verified: true, mode: "agent", isAgent: true, actorId: "claude:builder-demo:0123456789ab",
        sessionKey: "session-key-demo", agentUuid: "01234567-89ab-4cde-8f01-23456789abcd",
        host: "claude", delegatorInstance: "claude:lead-demo:ba9876543210",
      };
      const status = describeVerifiedCaller();
      expect(status).toEqual({
        verified: true, mode: "agent", instance: "claude:builder-demo:0123456789ab", host: "claude",
        agentUuid: "01234567-89ab-4cde-8f01-23456789abcd",
        delegatorInstance: "claude:lead-demo:ba9876543210", channel: "cli",
      });
      expect(JSON.stringify(status)).not.toContain("session-key-demo");
    } finally {
      if (before === undefined) delete slot[symbol];
      else slot[symbol] = before;
    }
  });

  it("B-2 & NB-3: localRelaunchCommand shape matches h2a-shell and startLocalSession prefix preserves tmux -e vars", () => {
    const cmd = localRelaunchCommand("claude", "/tmp/work", "alpha", ["--resume", "conv-7"]);
    expect(cmd).toContain("h2a run claude");
    expect(cmd).toContain("--name");
    expect(cmd).toContain("alpha");
    expect(cmd).toContain("-r conv-7");

    const envArgs = tmuxEnvironmentArgs("human");
    expect(envArgs).toContain("H2A_SESSION_CLASS=human");
    expect(envArgs.some((a) => a.startsWith("H2A_DIRECT_ROUTING_SCRUB="))).toBe(true);

    const prefix = tmuxPaneEnvPrefix({
      excludeUnset: new Set(["H2A_DIRECT_ROUTING_SCRUB", "H2A_SESSION_CLASS"]),
      setVars: { H2A_SESSION_CLASS: "human" },
    });
    const joined = prefix.join(" ");
    expect(joined).not.toContain("-u H2A_DIRECT_ROUTING_SCRUB");
    expect(joined).not.toContain("-u H2A_SESSION_CLASS");
    expect(prefix).toContain("H2A_SESSION_CLASS=human");
  });
});
