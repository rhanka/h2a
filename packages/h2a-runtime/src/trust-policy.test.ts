/**
 * Increment 2 (#913): Owner-level global trust policy, kill switch,
 * protected read, lane-writable root guard, owner-TTY CLI, and
 * enforcement on conductor trust paths (RED first).
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { durableWorkspaceId } from "@sentropic/track";
import { afterEach, describe, expect, it } from "vitest";

import {
  appendJsonlPrivate,
  codexConfigPath,
  deriveTrustWorkspaceId,
  h2aOwnerAlertsPath,
  h2aTrustAuditPath,
  museTrustConfigPath,
  trustConductorsPath,
} from "./onboarding-core.js";
import { MIN_LEASE_SECONDS } from "./trust-roles.js";
import {
  TRUST_POLICY_BASE,
  TRUST_POLICY_PROFILES,
  TRUST_POLICY_SCHEMA,
  collectExistingLaneWritableRoots,
  defaultTrustPolicyPath,
  evaluateTrustPolicy,
  loadTrustPolicy,
  mutateTrustPolicy,
  resolveTrustPolicyLocation,
  validateTrustPolicyDocument,
} from "./trust-policy.js";
import {
  approveConductorFolderTrustSync,
  runTrustCodexCommand,
  runTrustGrantConductorCommand,
  runTrustMuseCommand,
  runTrustPolicyCommand,
  type TrustCliDeps,
} from "./trust-cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const TEST_MACHINE_ID = "0123456789abcdef0123456789abcdef";
const CONDUCTOR_INSTANCE = "h2a:conductor:policydemo01";
const CONDUCTOR_REASON = "approved worktree for policy verification";

const tempDirs: string[] = [];

function scratchBase(): string {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  return fromBarrier ? join(fromBarrier, "trust-policy") : join(REPO_ROOT, ".tmp", "trust-policy");
}

function sha256File(path: string): string {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "ABSENT";
}

interface PolicyBox {
  readonly base: string;
  readonly home: string;
  readonly xdgConfig: string;
  readonly env: Record<string, string>;
  readonly store: string;
  readonly startLock: string;
  readonly now: number;
}

function makeBox(): PolicyBox {
  mkdirSync(scratchBase(), { recursive: true, mode: 0o700 });
  const base = realpathSync(mkdtempSync(join(scratchBase(), "inc2-")));
  tempDirs.push(base);
  const home = join(base, "home");
  const xdgConfig = join(base, "config");
  const xdgState = join(base, "state");
  const store = join(base, "store");
  const runUser = join(base, "run");
  for (const dir of [home, xdgConfig, xdgState, store, runUser]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    base,
    home,
    xdgConfig,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_STATE_HOME: xdgState,
      H2A_ROOT: store,
      H2A_SESSION_CLASS: "human",
    },
    store,
    startLock: join(runUser, "agy-start.lock"),
    now: Date.now(),
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ownerDeps(box: PolicyBox, answers: string[] = []): TrustCliDeps & { outText: () => string; errText: () => string } {
  let out = "";
  let err = "";
  let idx = 0;
  const { H2A_SESSION_CLASS: _drop, ...ownerEnv } = box.env;
  return {
    env: ownerEnv,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    startLockPath: box.startLock,
    machineId: TEST_MACHINE_ID,
    now: () => box.now,
    promptLine: async () => answers[idx++] ?? "",
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    outText: () => out,
    errText: () => err,
  };
}

function conductorDeps(box: PolicyBox, extra: Partial<TrustCliDeps> = {}): TrustCliDeps {
  return {
    env: { ...box.env },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    startLockPath: box.startLock,
    machineId: TEST_MACHINE_ID,
    now: () => box.now,
    promptLine: async () => { throw new Error("conductor flow must never prompt"); },
    stdout: () => {},
    stderr: () => {},
    ...extra,
  };
}

// #913 inc 8b: `grant-conductor` refuses (deprecated); legacy setups seed the
// retired `trust-conductors.jsonl` log directly — the read path stays live.
function seedConductorGrant(box: PolicyBox, instance: string, wsReal: string): void {
  appendJsonlPrivate(trustConductorsPath(box.env), {
    instance, role: "CONDUCTOR", scope: deriveTrustWorkspaceId(TEST_MACHINE_ID, wsReal),
    by: "owner-tty", at: new Date(box.now).toISOString(), workspaceReal: wsReal,
  });
}

function writePresence(box: PolicyBox, workspacePath: string, instance = CONDUCTOR_INSTANCE, name?: string): void {
  const wsReal = realpathSync(resolve(workspacePath));
  const wsId = durableWorkspaceId(wsReal) ?? deriveTrustWorkspaceId(TEST_MACHINE_ID, wsReal);
  mkdirSync(join(box.store, "presence"), { recursive: true, mode: 0o700 });
  const sessionId = `sess-pol-${Math.floor(Math.random() * 1e9)}`;
  writeFileSync(
    join(box.store, "presence", `${sessionId}.json`),
    `${JSON.stringify({
      sessionId,
      instance,
      ...(name ? { name } : {}),
      heartbeatAt: new Date(box.now).toISOString(),
      state: "active",
      interests: [],
      subscribedTopics: [],
      workspace: { id: wsId, host: "h2a", label: basename(wsReal), path: wsReal },
    })}\n`,
    { mode: 0o600 },
  );
}

function writeOperatorConfig(box: PolicyBox, doc: unknown): string {
  const path = join(box.xdgConfig, "sentropic", "h2a", "config.json");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  return path;
}

describe("trust-policy.ts schema, protected read & fail-closed guarantees", () => {
  it("exports MIN_LEASE_SECONDS=60 and base defaults when policy file is absent", () => {
    expect(MIN_LEASE_SECONDS).toBe(60);
    expect(TRUST_POLICY_SCHEMA).toBe("h2a.trust-policy.v1");
    expect([...TRUST_POLICY_PROFILES]).toEqual(["codex", "muse", "claude", "vibe", "agy"]);

    const box = makeBox();
    const res = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(res.source).toBe("base");
    expect(res.explicitPath).toBe(false);
    expect(res.alert).toBeUndefined();
    expect(res.policy).toEqual(TRUST_POLICY_BASE);
    expect(res.policy.enabled).toBe(true);
    expect(res.policy.allowedProfiles).toEqual(["codex", "muse", "claude", "vibe", "agy"]);
    expect(res.policy.defaultLeaseSeconds).toBe(604_800);
    expect(res.policy.maxLeaseSeconds).toBe(2_592_000);
  });

  it("fails closed when explicit trustPolicy.path is missing", () => {
    const box = makeBox();
    const missing = join(box.base, "operator", "missing-policy.json");
    writeOperatorConfig(box, { trustPolicy: { path: missing } });

    const res = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(res.source).toBe("fail-closed");
    expect(res.explicitPath).toBe(true);
    expect(res.policy.enabled).toBe(false);
    expect(res.policy.allowedProfiles).toEqual([]);
    expect(res.alert).toMatchObject({ severity: "error", kind: "trust-config-unreadable" });
  });

  it("fails closed on corrupt JSON, symlinked policy, bad permissions, or schema violation", () => {
    const box = makeBox();
    const policyPath = defaultTrustPolicyPath(box.env);
    mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });

    // Corrupt JSON
    writeFileSync(policyPath, "{broken", { mode: 0o600 });
    const corrupt = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(corrupt.source).toBe("fail-closed");
    expect(corrupt.policy.enabled).toBe(false);
    expect(corrupt.policy.allowedProfiles).toEqual([]);
    expect(corrupt.alert?.kind).toBe("trust-config-unreadable");

    // Symlinked policy
    const realTarget = join(box.base, "real-policy.json");
    writeFileSync(realTarget, JSON.stringify(TRUST_POLICY_BASE), { mode: 0o600 });
    rmSync(policyPath);
    symlinkSync(realTarget, policyPath);
    const symlinked = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(symlinked.source).toBe("fail-closed");
    expect(symlinked.policy.enabled).toBe(false);
    expect(symlinked.policy.allowedProfiles).toEqual([]);

    // Group-writable policy
    rmSync(policyPath);
    writeFileSync(policyPath, JSON.stringify(TRUST_POLICY_BASE), { mode: 0o600 });
    chmodSync(policyPath, 0o620);
    const groupWritable = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(groupWritable.source).toBe("fail-closed");
    expect(groupWritable.policy.enabled).toBe(false);
    expect(groupWritable.policy.allowedProfiles).toEqual([]);

    // Strict schema rejections
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, unknownKey: true }).ok).toBe(false);
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, allowedProfiles: ["bogus"] }).ok).toBe(false);
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, denyPaths: ["relative/path"] }).ok).toBe(false);
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, defaultLeaseSeconds: MIN_LEASE_SECONDS - 1 }).ok).toBe(false);
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, defaultLeaseSeconds: 300, maxLeaseSeconds: 120 }).ok).toBe(false);
    expect(validateTrustPolicyDocument({ ...TRUST_POLICY_BASE, maxLeaseSeconds: 31_536_001 }).ok).toBe(false);

    chmodSync(policyPath, 0o600);
    writeFileSync(policyPath, JSON.stringify({ ...TRUST_POLICY_BASE, extra: 1 }), { mode: 0o600 });
    const badSchema = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(badSchema.source).toBe("fail-closed");
    expect(badSchema.policy.enabled).toBe(false);
    expect(badSchema.policy.allowedProfiles).toEqual([]);
  });

  it("handles lane-writable roots: skips unrelated missing roots, rejects existing or lexically matching missing roots", () => {
    const box = makeBox();
    const policyPath = defaultTrustPolicyPath(box.env);
    mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
    writeFileSync(policyPath, JSON.stringify(TRUST_POLICY_BASE), { mode: 0o600 });

    const unrelatedMissing = join(box.base, "absent-lane-worktree");
    const check = collectExistingLaneWritableRoots([unrelatedMissing], policyPath);
    expect(check.existing).toEqual([]);
    expect(check.lexicalRejected).toBeUndefined();

    const loaded = loadTrustPolicy({ env: box.env, laneWritableRoots: [unrelatedMissing] });
    expect(loaded.source).toBe("file");
    expect(loaded.policy.enabled).toBe(true);

    // Missing root lexically enclosing policyPath must reject
    const missingParent = join(box.base, "absent-parent");
    const enclosedPolicy = join(missingParent, "trust-policy.json");
    const lexCheck = collectExistingLaneWritableRoots([missingParent], enclosedPolicy);
    expect(lexCheck.lexicalRejected).toBe(missingParent);

    writeOperatorConfig(box, { trustPolicy: { path: enclosedPolicy } });
    const rejectedLex = loadTrustPolicy({ env: box.env, laneWritableRoots: [missingParent] });
    expect(rejectedLex.source).toBe("fail-closed");
    expect(rejectedLex.policy.enabled).toBe(false);
    expect(rejectedLex.policy.allowedProfiles).toEqual([]);

    // Existing lane-writable root containing policyPath must reject
    const existingLane = join(box.base, "lane-dir");
    mkdirSync(existingLane, { mode: 0o700 });
    const lanePolicy = join(existingLane, "trust-policy.json");
    writeFileSync(lanePolicy, JSON.stringify(TRUST_POLICY_BASE), { mode: 0o600 });
    writeOperatorConfig(box, { trustPolicy: { path: lanePolicy } });
    const rejectedLane = loadTrustPolicy({ env: box.env, laneWritableRoots: [existingLane] });
    expect(rejectedLane.source).toBe("fail-closed");
    expect(rejectedLane.policy.enabled).toBe(false);
    expect(rejectedLane.policy.allowedProfiles).toEqual([]);
  });

  it("carries over legacy trust-conductors.jsonl revocations and fails closed on corrupt/symlinked legacy file", () => {
    const box = makeBox();
    const grantsPath = trustConductorsPath(box.env);
    mkdirSync(dirname(grantsPath), { recursive: true, mode: 0o700 });
    const ws = join(box.home, "repo");
    mkdirSync(ws, { recursive: true });
    writeFileSync(
      grantsPath,
      `${JSON.stringify({
        instance: CONDUCTOR_INSTANCE,
        role: "CONDUCTOR",
        scope: deriveTrustWorkspaceId(TEST_MACHINE_ID, realpathSync(ws)),
        by: "owner-tty",
        at: new Date(box.now).toISOString(),
        workspaceReal: realpathSync(ws),
        revoked: true,
      })}\n`,
      { mode: 0o600 },
    );

    const loaded = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(loaded.source).toBe("base");
    expect(loaded.policy.denyConductors.instances).toContain(CONDUCTOR_INSTANCE);
    const evalRevoked = evaluateTrustPolicy(loaded.policy, {
      profile: "codex",
      targetReal: realpathSync(ws),
      instance: CONDUCTOR_INSTANCE,
      workspaceReal: realpathSync(ws),
    });
    expect(evalRevoked.allowed).toBe(false);

    // Corrupt legacy file collapses fail-closed
    writeFileSync(grantsPath, "{corrupt-jsonl\n", { mode: 0o600 });
    const corruptLegacy = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(corruptLegacy.source).toBe("fail-closed");
    expect(corruptLegacy.policy.enabled).toBe(false);
    expect(corruptLegacy.policy.allowedProfiles).toEqual([]);

    // Symlinked legacy file collapses fail-closed
    const decoy = join(box.base, "decoy-conductors.jsonl");
    writeFileSync(decoy, "", { mode: 0o600 });
    rmSync(grantsPath);
    symlinkSync(decoy, grantsPath);
    const symlinkLegacy = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(symlinkLegacy.source).toBe("fail-closed");
    expect(symlinkLegacy.policy.enabled).toBe(false);
    expect(symlinkLegacy.policy.allowedProfiles).toEqual([]);
  });

  it("fails closed when policy/config files are absent under a group/world-writable or foreign-owned directory", () => {
    const box = makeBox();
    const policyDir = dirname(defaultTrustPolicyPath(box.env));
    mkdirSync(policyDir, { recursive: true, mode: 0o700 });
    chmodSync(policyDir, 0o777);

    const worldWritable = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(worldWritable.source).toBe("fail-closed");
    expect(worldWritable.policy.enabled).toBe(false);
    expect(worldWritable.policy.allowedProfiles).toEqual([]);

    const worldWritableDirect = loadTrustPolicy({ env: box.env, operatorConfig: {}, laneWritableRoots: [] });
    expect(worldWritableDirect.source).toBe("fail-closed");
    expect(worldWritableDirect.policy.enabled).toBe(false);
    expect(worldWritableDirect.policy.allowedProfiles).toEqual([]);

    chmodSync(policyDir, 0o700);
    const foreignUid = (process.getuid?.() ?? 1000) + 1;
    const foreignOwner = loadTrustPolicy({ env: box.env, laneWritableRoots: [], ownerUid: foreignUid });
    expect(foreignOwner.source).toBe("fail-closed");
    expect(foreignOwner.policy.enabled).toBe(false);
    expect(foreignOwner.policy.allowedProfiles).toEqual([]);

    const foreignOwnerDirect = loadTrustPolicy({
      env: box.env,
      operatorConfig: {},
      laneWritableRoots: [],
      ownerUid: foreignUid,
    });
    expect(foreignOwnerDirect.source).toBe("fail-closed");
    expect(foreignOwnerDirect.policy.enabled).toBe(false);
    expect(foreignOwnerDirect.policy.allowedProfiles).toEqual([]);
  });

  it("rejects relative/traversal trustPolicy.path and symlinked ancestor or lane-root writes even on disable/reset", () => {
    const box = makeBox();
    const prevCwd = process.cwd();

    // (a) Relative trustPolicy.path must fail location validation and never write into cwd
    writeOperatorConfig(box, { trustPolicy: { path: "policy.json" } });
    expect(resolveTrustPolicyLocation({ env: box.env, laneWritableRoots: [] }).ok).toBe(false);
    expect(loadTrustPolicy({ env: box.env, laneWritableRoots: [] }).source).toBe("fail-closed");
    try {
      process.chdir(box.home);
      expect(() => mutateTrustPolicy("disable", {}, { env: box.env, laneWritableRoots: [] })).toThrow();
      expect(() => mutateTrustPolicy("set", { reset: true }, { env: box.env, laneWritableRoots: [] })).toThrow();
    } finally {
      process.chdir(prevCwd);
    }
    expect(existsSync(join(box.home, "policy.json"))).toBe(false);

    // (a2) Parent-traversal ".." segments must fail location validation and never write
    const traversalPath = `${box.base}/a/../b/policy.json`;
    writeOperatorConfig(box, { trustPolicy: { path: traversalPath } });
    expect(resolveTrustPolicyLocation({ env: box.env, laneWritableRoots: [] }).ok).toBe(false);
    expect(() => mutateTrustPolicy("disable", {}, { env: box.env, laneWritableRoots: [] })).toThrow();
    expect(existsSync(join(box.base, "b", "policy.json"))).toBe(false);

    // (b1) Missing policy file under a symlinked ancestor pointing into a lane-writable root
    const laneDir = join(box.base, "lane-target");
    mkdirSync(laneDir, { mode: 0o700 });
    const symlinkAncestor = join(box.base, "link-parent");
    symlinkSync(laneDir, symlinkAncestor);
    const linkedPolicy = join(symlinkAncestor, "trust-policy.json");
    writeOperatorConfig(box, { trustPolicy: { path: linkedPolicy } });
    expect(loadTrustPolicy({ env: box.env, laneWritableRoots: [laneDir] }).source).toBe("fail-closed");
    expect(() => mutateTrustPolicy("disable", {}, { env: box.env, laneWritableRoots: [laneDir] })).toThrow();
    expect(() => mutateTrustPolicy("set", { reset: true }, { env: box.env, laneWritableRoots: [laneDir] })).toThrow();
    expect(existsSync(join(laneDir, "trust-policy.json"))).toBe(false);

    // (b2) Missing policy file when a lane-writable root is a symlink to the policy directory
    const realPolicyDir = join(box.base, "real-policy-dir");
    mkdirSync(realPolicyDir, { mode: 0o700 });
    const laneSymlink = join(box.base, "lane-symlink");
    symlinkSync(realPolicyDir, laneSymlink);
    const dirPolicy = join(realPolicyDir, "trust-policy.json");
    writeOperatorConfig(box, { trustPolicy: { path: dirPolicy } });
    expect(loadTrustPolicy({ env: box.env, laneWritableRoots: [laneSymlink] }).source).toBe("fail-closed");
    expect(() => mutateTrustPolicy("disable", {}, { env: box.env, laneWritableRoots: [laneSymlink] })).toThrow();
    expect(() => mutateTrustPolicy("set", { reset: true }, { env: box.env, laneWritableRoots: [laneSymlink] })).toThrow();
    expect(existsSync(dirPolicy)).toBe(false);
  });
});

describe("owner-TTY trust policy CLI & enforcement in trust-cli.ts", () => {
  it("requires owner TTY for policy show|set|disable|enable and disable overwrites corrupt/symlinked files atomically", async () => {
    const box = makeBox();
    // Inside h2a session or non-TTY must refuse
    await expect(runTrustPolicyCommand("show", {}, conductorDeps(box))).rejects.toMatchObject({
      code: "cli-workspace-not-trusted",
    });
    await expect(
      runTrustPolicyCommand("disable", {}, { ...ownerDeps(box), stdinIsTTY: false }),
    ).rejects.toMatchObject({ code: "cli-workspace-not-trusted" });

    // Show base defaults
    const showDeps = ownerDeps(box);
    expect(await runTrustPolicyCommand("show", { json: true }, showDeps)).toBe(0);
    const shown = JSON.parse(showDeps.outText()) as { source: string; policy: { enabled: boolean } };
    expect(shown.source).toBe("base");
    expect(shown.policy.enabled).toBe(true);

    // Corrupt + symlink policy path -> `disable` overwrites atomically with O_NOFOLLOW temp+rename
    const policyPath = defaultTrustPolicyPath(box.env);
    mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
    const decoy = join(box.base, "decoy.json");
    writeFileSync(decoy, "{broken", { mode: 0o600 });
    symlinkSync(decoy, policyPath);

    expect(await runTrustPolicyCommand("disable", {}, ownerDeps(box))).toBe(0);
    expect(lstatSync(policyPath).isSymbolicLink()).toBe(false);
    expect(lstatSync(policyPath).mode & 0o777).toBe(0o600);
    const afterDisable = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(afterDisable.source).toBe("file");
    expect(afterDisable.policy.enabled).toBe(false);

    // Corrupt file -> `enable` refuses, `set --reset` recovers atomically
    writeFileSync(policyPath, "{broken", { mode: 0o600 });
    await expect(runTrustPolicyCommand("enable", {}, ownerDeps(box))).rejects.toMatchObject({
      code: "cli-trust-config-unreadable",
    });
    expect(await runTrustPolicyCommand("set", { reset: true }, ownerDeps(box))).toBe(0);
    expect(loadTrustPolicy({ env: box.env, laneWritableRoots: [] }).policy).toEqual(TRUST_POLICY_BASE);
  });

  it("enforces kill switch, profile deny, conductor deny, and path deny BEFORE any write on conductor trust paths", async () => {
    const box = makeBox();
    const ws = join(box.home, "workspace");
    mkdirSync(ws, { recursive: true });
    // Initialize git repo for checkConductorTargetScopeSync
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("git", ["init", "-q", ws]).status).toBe(0);
    expect(
      spawnSync("git", ["-C", ws, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"]).status,
    ).toBe(0);

    const wsReal = realpathSync(ws);
    writePresence(box, wsReal, CONDUCTOR_INSTANCE, "lead");
    seedConductorGrant(box, CONDUCTOR_INSTANCE, wsReal);

    // 1. Kill switch refuses BEFORE any write
    expect(await runTrustPolicyCommand("disable", {}, ownerDeps(box))).toBe(0);
    const beforeKillMuse = sha256File(museTrustConfigPath(box.env));
    const beforeKillCodex = sha256File(codexConfigPath(box.env));
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    await expect(
      runTrustCodexCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(() =>
      approveConductorFolderTrustSync(
        "muse",
        wsReal,
        { instance: CONDUCTOR_INSTANCE, root: box.store, workspaceReal: wsReal, workspaceId: deriveTrustWorkspaceId(TEST_MACHINE_ID, wsReal) },
        CONDUCTOR_REASON,
        conductorDeps(box),
      ),
    ).toThrow(/trust-policy-disabled/);
    expect(sha256File(museTrustConfigPath(box.env))).toBe(beforeKillMuse);
    expect(sha256File(codexConfigPath(box.env))).toBe(beforeKillCodex);

    // Re-enable
    expect(await runTrustPolicyCommand("enable", {}, ownerDeps(box))).toBe(0);

    // 2. Profile deny refuses codex while allowing muse
    expect(
      await runTrustPolicyCommand("set", { denyProfile: ["codex"] }, ownerDeps(box)),
    ).toBe(0);
    await expect(
      runTrustCodexCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(sha256File(codexConfigPath(box.env))).toBe("ABSENT");

    // 3. Conductor deny refuses BEFORE any write
    expect(
      await runTrustPolicyCommand("set", { denyConductor: [CONDUCTOR_INSTANCE] }, ownerDeps(box)),
    ).toBe(0);
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(sha256File(museTrustConfigPath(box.env))).toBe("ABSENT");

    // Allow conductor again
    expect(
      await runTrustPolicyCommand("set", { allowConductor: [CONDUCTOR_INSTANCE] }, ownerDeps(box)),
    ).toBe(0);

    // 4. Path deny refuses BEFORE any write
    expect(
      await runTrustPolicyCommand("set", { denyPath: [wsReal] }, ownerDeps(box)),
    ).toBe(0);
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(sha256File(museTrustConfigPath(box.env))).toBe("ABSENT");

    // 4b. --deny-conductor by name, --profiles allowlist, and TTL validation
    expect(await runTrustPolicyCommand("set", { reset: true }, ownerDeps(box))).toBe(0);
    expect(await runTrustPolicyCommand("set", { denyConductor: ["lead"] }, ownerDeps(box))).toBe(0);
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(sha256File(museTrustConfigPath(box.env))).toBe("ABSENT");

    expect(await runTrustPolicyCommand("set", { allowConductor: ["lead"], profiles: "muse", defaultTtl: "120", maxTtl: "600" }, ownerDeps(box))).toBe(0);
    await expect(
      runTrustCodexCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    await expect(
      runTrustPolicyCommand("set", { defaultTtl: "30" }, ownerDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });
    await expect(
      runTrustPolicyCommand("set", { denyPath: ["relative/dir"] }, ownerDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });

    // Verify denied attempt was audited and owner alerts file exists
    expect(existsSync(h2aTrustAuditPath(box.env))).toBe(true);
    expect(existsSync(h2aOwnerAlertsPath(box.env))).toBe(true);

    // 5. Reset policy -> muse succeeds; ungranted conductor still refused (no relaxation!)
    expect(await runTrustPolicyCommand("set", { reset: true }, ownerDeps(box))).toBe(0);
    const ungranted = "h2a:conductor:ungranted99";
    writePresence(box, wsReal, ungranted, "other");
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: ungranted, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(
      await runTrustMuseCommand(wsReal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).toBe(0);
    expect(sha256File(museTrustConfigPath(box.env))).not.toBe("ABSENT");
  });

  it("allows owner trust policy show/disable/enable/set when cwd encloses XDG config (e.g. $HOME or ~/.config)", async () => {
    const box = makeBox();
    const { XDG_CONFIG_HOME: _dropXdg, H2A_SESSION_CLASS: _dropClass, ...homeEnv } = box.env;
    const dotConfig = join(box.home, ".config");
    mkdirSync(dotConfig, { recursive: true, mode: 0o700 });
    const makeHomeDeps = () => {
      let out = "";
      return {
        env: homeEnv,
        stdinIsTTY: true,
        stdoutIsTTY: true,
        startLockPath: box.startLock,
        machineId: TEST_MACHINE_ID,
        now: () => box.now,
        stdout: (s: string) => { out += s; },
        stderr: () => {},
        outText: () => out,
      };
    };

    const prevCwd = process.cwd();
    try {
      process.chdir(box.home);
      const showDeps = makeHomeDeps();
      expect(await runTrustPolicyCommand("show", { json: true }, showDeps)).toBe(0);
      const shown = JSON.parse(showDeps.outText()) as { source: string; policy: { enabled: boolean } };
      expect(shown.source).toBe("base");
      expect(shown.policy.enabled).toBe(true);

      expect(await runTrustPolicyCommand("disable", {}, makeHomeDeps())).toBe(0);
      expect(loadTrustPolicy({ env: homeEnv }).policy.enabled).toBe(false);

      process.chdir(dotConfig);
      expect(await runTrustPolicyCommand("enable", {}, makeHomeDeps())).toBe(0);
      expect(await runTrustPolicyCommand("set", { denyProfile: ["codex"] }, makeHomeDeps())).toBe(0);
      const updated = loadTrustPolicy({ env: homeEnv });
      expect(updated.source).toBe("file");
      expect(updated.policy.enabled).toBe(true);
      expect(updated.policy.denyProfiles).toContain("codex");
    } finally {
      process.chdir(prevCwd);
    }

    // Explicit cwd option still acts as a lane-writable root guard
    expect(loadTrustPolicy({ env: homeEnv, cwd: box.home }).source).toBe("fail-closed");
  });

  it("preserves legacy trust-conductors.jsonl revocations across disable followed by enable", async () => {
    const box = makeBox();
    const grantsPath = trustConductorsPath(box.env);
    mkdirSync(dirname(grantsPath), { recursive: true, mode: 0o700 });
    const ws = join(box.home, "repo");
    mkdirSync(ws, { recursive: true });
    const wsReal = realpathSync(ws);
    writeFileSync(
      grantsPath,
      `${JSON.stringify({
        instance: CONDUCTOR_INSTANCE,
        conductorName: "revoked-lead",
        role: "CONDUCTOR",
        scope: deriveTrustWorkspaceId(TEST_MACHINE_ID, wsReal),
        by: "owner-tty",
        at: new Date(box.now).toISOString(),
        workspaceReal: wsReal,
        revoked: true,
      })}\n`,
      { mode: 0o600 },
    );

    const before = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(before.source).toBe("base");
    expect(before.policy.denyConductors.instances).toContain(CONDUCTOR_INSTANCE);
    expect(before.policy.denyConductors.conductorNames).toContain("revoked-lead");

    expect(await runTrustPolicyCommand("disable", {}, ownerDeps(box))).toBe(0);
    expect(await runTrustPolicyCommand("enable", {}, ownerDeps(box))).toBe(0);

    const after = loadTrustPolicy({ env: box.env, laneWritableRoots: [] });
    expect(after.source).toBe("file");
    expect(after.policy.enabled).toBe(true);
    expect(after.policy.denyConductors.instances).toContain(CONDUCTOR_INSTANCE);
    expect(after.policy.denyConductors.conductorNames).toContain("revoked-lead");
    expect(
      evaluateTrustPolicy(after.policy, {
        profile: "codex",
        targetReal: wsReal,
        instance: CONDUCTOR_INSTANCE,
        conductorName: "revoked-lead",
        workspaceReal: wsReal,
      }).allowed,
    ).toBe(false);
  });

  it("preserves trust-caller-not-conductor for non-conductors while kill switch refuses a real conductor before any write", async () => {
    const box = makeBox();
    const ws = join(box.home, "repo-kill");
    mkdirSync(ws, { recursive: true });
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync("git", ["init", "-q", ws]).status).toBe(0);
    expect(
      spawnSync("git", ["-C", ws, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"]).status,
    ).toBe(0);
    const wsReal = realpathSync(ws);

    const realConductor = CONDUCTOR_INSTANCE;
    const revokedConductor = "h2a:conductor:revoked0001";
    const ungrantedConductor = "h2a:conductor:ungranted02";

    // Seed pre-existing native trust configs so we can verify zero writes and zero .bak-* files.
    const musePath = museTrustConfigPath(box.env);
    const codexPath = codexConfigPath(box.env);
    mkdirSync(dirname(musePath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(codexPath), { recursive: true, mode: 0o700 });
    writeFileSync(musePath, `${JSON.stringify({ schema_version: 1, projects: {} }, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(codexPath, "# pre-existing codex config\n", { mode: 0o600 });

    writePresence(box, wsReal, realConductor, "real-lead");
    writePresence(box, wsReal, revokedConductor, "revoked-lead");
    writePresence(box, wsReal, ungrantedConductor, "stranger");
    seedConductorGrant(box, realConductor, wsReal);
    seedConductorGrant(box, revokedConductor, wsReal);
    expect(await runTrustGrantConductorCommand(revokedConductor, wsReal, { revoke: true }, ownerDeps(box, [basename(wsReal)]))).toBe(0);

    const museBefore = sha256File(musePath);
    const codexBefore = sha256File(codexPath);

    // Revoked conductor still gets trust-caller-not-conductor (existing refusal code preserved)
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: revokedConductor, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });

    // Activate global kill switch
    expect(await runTrustPolicyCommand("disable", {}, ownerDeps(box))).toBe(0);

    // Non-conductors (both ungranted and revoked) still get trust-caller-not-conductor even under kill switch
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: ungrantedConductor, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    await expect(
      runTrustCodexCommand(wsReal, { asInstance: revokedConductor, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });

    // Real conductor IS refused by the kill switch before any write or backup
    const museErr = await runTrustMuseCommand(
      wsReal,
      { asInstance: realConductor, reason: CONDUCTOR_REASON },
      conductorDeps(box),
    ).catch((e: unknown) => e);
    expect(museErr).toMatchObject({ code: "cli-trust-refused" });
    expect((museErr as Error).message).toMatch(/trust-policy-disabled/);
    const codexErr = await runTrustCodexCommand(
      wsReal,
      { asInstance: realConductor, reason: CONDUCTOR_REASON },
      conductorDeps(box),
    ).catch((e: unknown) => e);
    expect(codexErr).toMatchObject({ code: "cli-trust-refused" });
    expect((codexErr as Error).message).toMatch(/trust-policy-disabled/);

    expect(sha256File(musePath)).toBe(museBefore);
    expect(sha256File(codexPath)).toBe(codexBefore);
    expect(readdirSync(dirname(musePath)).filter((f) => f.includes(".bak-"))).toEqual([]);
    expect(readdirSync(dirname(codexPath)).filter((f) => f.includes(".bak-"))).toEqual([]);

    // Re-enabling policy allows the real conductor to succeed while revoked remains trust-caller-not-conductor
    expect(await runTrustPolicyCommand("enable", {}, ownerDeps(box))).toBe(0);
    await expect(
      runTrustMuseCommand(wsReal, { asInstance: revokedConductor, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(await runTrustMuseCommand(wsReal, { asInstance: realConductor, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    expect(sha256File(musePath)).not.toBe(museBefore);
  });
});
