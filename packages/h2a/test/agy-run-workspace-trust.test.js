import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  createMcpRunExecutor,
  createMcpServer,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import {
  executeH2aRunWithAsyncSpawn,
  executeH2aRunWithSpawn,
  validateH2aRunRequest,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/index";
import {
  agySettingsPath,
  h2aTrustApprovalsPath,
  h2aTrustAuditPath,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";
import {
  checkProfileTrustPreflightSync,
  trustPreflightArgs,
} from "../../h2a-runtime/dist/trust-preflight.js";
import { OnboardingLaunchError } from "../../h2a-runtime/dist/onboarding-core.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

function policyReadable(t, fx) {
  let dir = fx.root;
  for (;;) {
    const owner = statSync(dir).uid;
    if (owner !== process.getuid?.() && owner !== 0) {
      t.diagnostic(`policy assertions skipped: ${dir} is uid ${owner} (host root unmapped)`);
      return false;
    }
    if (dir === "/") return true;
    dir = dirname(dir);
  }
}

function makeSubmoduleFixture(parentRepo, relPath, sourceRepo) {
  const subDir = join(parentRepo, relPath);
  const modDir = join(parentRepo, ".git", "modules", relPath);
  git(parentRepo, ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", sourceRepo, relPath]);
  git(parentRepo, ["commit", "--quiet", "-m", `add submodule ${relPath}`]);
  return { subDir: realpathSync(subDir), modDir: realpathSync(modDir) };
}

function loadRuntimePreflight() {
  return import("../../h2a-runtime/dist/trust-preflight.js");
}

function loadOnboardingCore() {
  return import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core");
}

function git(cwd, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) env[k] = v;
  }
  env.LC_ALL = "C";
  env.GIT_CONFIG_NOSYSTEM = "1";
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env,
    timeout: 10_000,
  });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "fixture@example.invalid"]);
  git(dir, ["config", "user.name", "Fixture"]);
  writeFileSync(join(dir, "README.md"), "# fixture\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "--quiet", "-m", "fixture commit"]);
}

function makeFixture(t, settingsObj) {
  const tmpBase = join(REPO_ROOT, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const root = mkdtempSync(join(tmpBase, "agy-ws-trust-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const xdgConfig = join(root, "config");
  const xdgState = join(root, "state");
  const storeRoot = join(root, "store");
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  const nestedForeign = join(repoA, "vendor", "foreign-repo");
  const wt1 = join(repoA, ".claude", "worktrees", "models-nano");
  const wt2 = join(repoA, "tmp", "pdftotext-timeout");
  const plain = join(root, "plain-dir");

  for (const d of [home, xdgConfig, xdgState, storeRoot, plain]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  initRepo(repoA);
  initRepo(repoB);
  initRepo(nestedForeign);
  mkdirSync(join(repoA, ".claude", "worktrees"), { recursive: true });
  git(repoA, ["worktree", "add", "--quiet", "-b", "wt-1", wt1, "HEAD"]);
  mkdirSync(join(repoA, "tmp"), { recursive: true });
  git(repoA, ["worktree", "add", "--quiet", "-b", "wt-2", wt2, "HEAD"]);

  const env = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
  };
  const settingsFile = agySettingsPath(env);
  let initialSettingsRaw;
  if (settingsObj !== undefined) {
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
    initialSettingsRaw = `${JSON.stringify(settingsObj, null, 2)}\n`;
    writeFileSync(settingsFile, initialSettingsRaw, { mode: 0o600 });
  }

  return {
    root,
    env,
    storeRoot,
    settingsFile,
    initialSettingsRaw,
    auditFile: h2aTrustAuditPath(env),
    approvalsFile: h2aTrustApprovalsPath(env),
    repoA: realpathSync(repoA),
    repoB: realpathSync(repoB),
    nestedForeign: realpathSync(nestedForeign),
    wt1: realpathSync(wt1),
    wt2: realpathSync(wt2),
    plain: realpathSync(plain),
  };
}

function readAuditEvents(auditFile) {
  if (!existsSync(auditFile)) return [];
  return readFileSync(auditFile, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

test("linked worktree of caller repo is trusted via session --settings override without editing settings.json", (t) => {
  const already = "/fixture/already-trusted";
  const fx = makeFixture(t, {
    theme: "dark",
    custom: { keep: [1, 2, 3] },
    trustedWorkspaces: [already],
  });
  if (!policyReadable(t, fx)) return;

  const preflight = checkProfileTrustPreflightSync({
    profile: "agy",
    cwd: fx.wt1,
    env: fx.env,
    callerWorkspace: fx.repoA,
  });

  assert.equal(preflight.coverage, "caller-workspace");
  assert.equal(preflight.realCwd, fx.wt1);
  assert.equal(preflight.needsSettingsOverride, true);
  assert.deepEqual(preflight.trustedWorkspacesAdded, [fx.wt1]);
  assert.deepEqual(JSON.parse(preflight.settingsOverrideJson), {
    trustedWorkspaces: [already, fx.wt1],
  });
  assert.deepEqual(trustPreflightArgs(preflight), [
    "--settings",
    preflight.settingsOverrideJson,
  ]);
  // settings.json must remain byte-for-byte untouched (all other keys preserved)
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("caller repo root itself is trusted via session --settings override when never trusted before", (t) => {
  const fx = makeFixture(t, { theme: "solarized", trustedWorkspaces: [] });
  if (!policyReadable(t, fx)) return;

  const preflight = checkProfileTrustPreflightSync({
    profile: "agy",
    cwd: fx.repoA,
    env: fx.env,
    callerWorkspace: fx.repoA,
  });

  assert.equal(preflight.coverage, "caller-workspace");
  assert.equal(preflight.realCwd, fx.repoA);
  assert.deepEqual(preflight.trustedWorkspacesAdded, [fx.repoA]);
  assert.deepEqual(JSON.parse(preflight.settingsOverrideJson), {
    trustedWorkspaces: [fx.repoA],
  });
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("foreign repo (sibling and nested) is refused with typed error agy-workspace-untrusted naming path and reason", (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: [] });
  if (!policyReadable(t, fx)) return;

  for (const foreign of [fx.repoB, fx.nestedForeign]) {
    assert.throws(
      () =>
        checkProfileTrustPreflightSync({
          profile: "agy",
          cwd: foreign,
          env: fx.env,
          callerWorkspace: fx.repoA,
        }),
      (error) => {
        assert.ok(error instanceof OnboardingLaunchError);
        assert.equal(error.code, "agy-workspace-untrusted");
        assert.ok(error.message.includes(foreign), `missing path in: ${error.message}`);
        assert.match(error.message, /different repository|git common dir/i);
        return true;
      },
    );
  }
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
  assert.deepEqual(readAuditEvents(fx.auditFile), []);
});

test("non-git target or non-git caller workspace is refused with agy-workspace-untrusted", (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  if (!policyReadable(t, fx)) return;

  // Inside our test harness worktree, plain-dir inherits the outer repo's .git
  // (different git common dir from repo-a), or no .git at all when outside any repo.
  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.plain,
        env: fx.env,
        callerWorkspace: fx.repoA,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "agy-workspace-untrusted" &&
      error.message.includes(fx.plain) &&
      /not in a git repository|different repository/i.test(error.message),
  );

  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        callerWorkspace: fx.plain,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "agy-workspace-untrusted" &&
      error.message.includes(fx.wt1) &&
      /not in a git repository|different repository/i.test(error.message),
  );
});

test("idempotent: repeated checks produce deduplicated override and already-trusted paths add nothing", (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  if (!policyReadable(t, fx)) return;
  mkdirSync(join(fx.env.HOME, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  writeFileSync(fx.settingsFile, `${JSON.stringify({ trustedWorkspaces: [fx.wt2] }, null, 2)}\n`, { mode: 0o600 });

  const first = checkProfileTrustPreflightSync({
    profile: "agy",
    cwd: fx.wt1,
    env: fx.env,
    callerWorkspace: fx.repoA,
  });
  const second = checkProfileTrustPreflightSync({
    profile: "agy",
    cwd: fx.wt1,
    env: fx.env,
    callerWorkspace: fx.repoA,
  });
  assert.deepEqual(first.settingsOverrideJson, second.settingsOverrideJson);
  assert.deepEqual(JSON.parse(first.settingsOverrideJson).trustedWorkspaces, [fx.wt2, fx.wt1]);

  const already = checkProfileTrustPreflightSync({
    profile: "agy",
    cwd: fx.wt2,
    env: fx.env,
    callerWorkspace: fx.repoA,
  });
  assert.equal(already.coverage, "native");
  assert.equal(already.needsSettingsOverride, false);
  assert.equal(already.trustedWorkspacesAdded, undefined);
});

test("explicit owner refusal in trust-approvals.json is never bypassed by caller workspace", (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  mkdirSync(join(fx.env.XDG_CONFIG_HOME, "sentropic", "h2a"), { recursive: true, mode: 0o700 });
  writeFileSync(
    fx.approvalsFile,
    JSON.stringify({ agy: { subtrees: [], exact: [], refused: [fx.wt1] } }),
    { mode: 0o600 },
  );

  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        callerWorkspace: fx.repoA,
      }),
    (error) => error instanceof OnboardingLaunchError && error.code === "cli-trust-refused",
  );
});

test("createMcpRunExecutor refuses foreign repo with agy-workspace-untrusted and never writes journal or settings", async (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: [] });
  if (!policyReadable(t, fx)) return;
  const execute = createMcpRunExecutor(fx.storeRoot, fx.env, fx.repoA);

  const result = await execute({
    profile: "agy",
    name: "fixture-foreign",
    workspace: fx.nestedForeign,
    prompt: "fixture brief",
    background: true,
    gateway: "off",
    headless: true,
    h2aSidecar: false,
  });

  assert.equal(result.kind, "h2a.run.failure");
  assert.equal(result.state, "not-started");
  assert.equal(result.phase, "onboarding");
  assert.equal(result.code, "agy-workspace-untrusted");
  assert.ok(result.error.includes(fx.nestedForeign));
  assert.equal(result.creationAttempted, false);
  assert.equal(result.retrySafe, true);
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
  assert.deepEqual(readAuditEvents(fx.auditFile), []);
});

test("concurrent trust checks + journal appends for sibling worktrees stay safe and keep other settings keys", async (t) => {
  const already = "/fixture/existing-entry";
  const fx = makeFixture(t, {
    theme: "dark",
    telemetry: false,
    trustedWorkspaces: [already],
  });
  if (!policyReadable(t, fx)) return;

  const targets = [fx.wt1, fx.wt2, fx.wt1, fx.wt2];
  const results = await Promise.all(
    targets.map((cwd) =>
      Promise.resolve().then(() =>
        checkProfileTrustPreflightSync({
          profile: "agy",
          cwd,
          env: fx.env,
          callerWorkspace: fx.repoA,
        }),
      ),
    ),
  );

  for (let i = 0; i < targets.length; i++) {
    const parsed = JSON.parse(results[i].settingsOverrideJson);
    assert.deepEqual(parsed.trustedWorkspaces, [already, targets[i]]);
  }
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("MCP caller cannot spoof callerWorkspace argument", (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  assert.throws(
    () =>
      validateH2aRunRequest(
        {
          profile: "agy",
          name: "fixture-spoof",
          workspace: fx.wt1,
          prompt: "fixture brief",
          background: true,
          callerWorkspace: fx.repoB,
        },
        fx.repoA,
      ),
    /unknown field\(s\): callerWorkspace/,
  );
});

test("createMcpServer h2a_run refuses nested foreign repo with agy-workspace-untrusted and leaves settings.json untouched", async (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: ["/fixture/keep"] });
  if (!policyReadable(t, fx)) return;
  const store = createLocalStore({ root: fx.storeRoot });
  const server = createMcpServer({
    root: fx.storeRoot,
    workspaceRoot: fx.repoA,
    store,
    focusEnv: fx.env,
  });

  const raw = await server.callTool("h2a_run", {
    profile: "agy",
    name: "fixture-nested-foreign",
    workspace: fx.nestedForeign,
    prompt: "fixture brief",
    background: true,
    headless: true,
    h2aSidecar: false,
  });
  const parsed = typeof raw?.content?.[0]?.text === "string"
    ? JSON.parse(raw.content[0].text)
    : raw;

  assert.equal(parsed.code, "agy-workspace-untrusted");
  assert.equal(parsed.state, "not-started");
  assert.ok(String(parsed.error).includes(fx.nestedForeign));
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("executeH2aRunWithSpawn strips H2A_RUN_CALLER_WORKSPACE and issues a one-shot attestation token for agy only", async (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  const savedXdg = process.env.XDG_STATE_HOME;
  const savedCaller = process.env.H2A_RUN_CALLER_WORKSPACE;
  const savedTok = process.env.H2A_RUN_CALLER_WORKSPACE_TOKEN;
  process.env.XDG_STATE_HOME = fx.env.XDG_STATE_HOME;
  process.env.H2A_RUN_CALLER_WORKSPACE = fx.repoB;
  process.env.H2A_RUN_CALLER_WORKSPACE_TOKEN = "stale-inherited-token";
  t.after(() => {
    if (savedXdg === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = savedXdg;
    if (savedCaller === undefined) delete process.env.H2A_RUN_CALLER_WORKSPACE; else process.env.H2A_RUN_CALLER_WORKSPACE = savedCaller;
    if (savedTok === undefined) delete process.env.H2A_RUN_CALLER_WORKSPACE_TOKEN; else process.env.H2A_RUN_CALLER_WORKSPACE_TOKEN = savedTok;
  });
  const seen = {};
  const core = await loadOnboardingCore();
  for (const profile of ["agy", "codex"]) {
    const out = executeH2aRunWithSpawn(
      {
        profile,
        name: `fixture-${profile}`,
        workspace: fx.wt1,
        callerWorkspace: fx.repoA,
        prompt: "fixture brief",
        background: true,
        gateway: "off",
        headless: true,
        h2aSidecar: false,
      },
      (_cmd, _args, opts) => {
        const consumed = profile === "agy"
          ? core.consumeCallerWorkspaceAttestation?.({
              token: opts.env.H2A_RUN_CALLER_WORKSPACE_TOKEN,
              launchToken: opts.env.H2A_RUN_LAUNCH_TOKEN,
              launchId: `fixture-${profile}`,
              profile,
              cwd: fx.wt1,
              env: fx.env,
            })
          : undefined;
        seen[profile] = {
          hasRawEnv: "H2A_RUN_CALLER_WORKSPACE" in opts.env,
          rawEnv: opts.env.H2A_RUN_CALLER_WORKSPACE,
          token: opts.env.H2A_RUN_CALLER_WORKSPACE_TOKEN,
          consumed,
        };
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            kind: "h2a.run.result",
            version: 1,
            apiVersion: "h2a.run/v1",
            runtimeVersion: "0.98.13",
            ok: true,
            state: "started",
            session: {
              id: `fixture-${profile}`,
              tmuxSession: `h2a-fixture-${profile}`,
              host: "native",
              profile,
              workspace: fx.wt1,
              mode: "headless",
              background: true,
              gateway: "direct",
              h2aSidecar: false,
              pid: 4242,
            },
            attach: null,
          }),
        };
      },
    );
    assert.equal(out.ok, true);
  }
  assert.equal(seen.agy.hasRawEnv, false);
  assert.equal(seen.agy.rawEnv, undefined);
  assert.match(String(seen.agy.token), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(seen.agy.consumed, fx.repoA);
  assert.equal(seen.codex.hasRawEnv, false);
  assert.equal(seen.codex.token, undefined);
});

test("createMcpRunExecutor journals session-override outcome without touching settings.json when caller repo matches", async (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: ["/fixture/keep"] });
  if (!policyReadable(t, fx)) return;
  const execute = createMcpRunExecutor(fx.storeRoot, fx.env, fx.repoA);

  try {
    await execute({
      profile: "agy",
      name: "fixture-wt1",
      workspace: fx.wt1,
      prompt: "fixture brief",
      background: true,
      gateway: "off",
      headless: true,
      h2aSidecar: false,
    });
  } catch {
    // Expected downstream launch error outside a live lane scope.
  }

  const events = readAuditEvents(fx.auditFile);
  assert.equal(events.length, 1);
  assert.equal(events[0].cli, "agy");
  assert.equal(events[0].action, "session-override");
  assert.equal(events[0].path, fx.wt1);
  assert.equal(events[0].settingsWritten, false);
  assert.equal(events[0].scope, "exact");
  assert.equal(events[0].outcome, "error");
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("REVIEW B1: direct CLI runtime never reads self-asserted H2A_RUN_CALLER_WORKSPACE", () => {
  const runtimeSrc = readFileSync(
    join(REPO_ROOT, "packages", "h2a-runtime", "src", "index.ts"),
    "utf8",
  );
  assert.equal(
    runtimeSrc.includes("H2A_RUN_CALLER_WORKSPACE\""),
    false,
    "index.ts must not read H2A_RUN_CALLER_WORKSPACE",
  );
  assert.equal(
    /process\.env\.H2A_RUN_CALLER_WORKSPACE\b/.test(runtimeSrc),
    false,
    "index.ts must not read process.env.H2A_RUN_CALLER_WORKSPACE",
  );
  assert.match(runtimeSrc, /consumeCallerWorkspaceAttestation\(/);
});

test("REVIEW B1: caller-workspace attestation token is one-shot, spawn-bound, private, and rejects spoofs", async (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  const core = await loadOnboardingCore();
  assert.equal(typeof core.issueCallerWorkspaceAttestation, "function");
  assert.equal(typeof core.consumeCallerWorkspaceAttestation, "function");
  assert.equal(typeof core.h2aCallerWorkspaceAttestationDir, "function");

  const issued = core.issueCallerWorkspaceAttestation({
    launchToken: "lt-one",
    launchId: "run-1",
    profile: "agy",
    workspace: fx.wt1,
    callerWorkspace: fx.repoA,
    env: fx.env,
    nowMs: 1_000,
    ttlMs: 60_000,
  });
  assert.ok(issued);
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: issued.token,
      launchToken: "wrong-lt",
      launchId: "run-1",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
      nowMs: 2_000,
    }),
    undefined,
    "wrong launchToken must fail and consume",
  );
  assert.equal(existsSync(issued.path), false, "failed consume must still delete token file");

  // Re-issue for valid consume + replay check
  const issued2 = core.issueCallerWorkspaceAttestation({
    launchToken: "lt-two",
    launchId: "run-2",
    profile: "agy",
    workspace: fx.wt1,
    callerWorkspace: fx.repoA,
    env: fx.env,
    nowMs: 1_000,
    ttlMs: 60_000,
  });
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: issued2.token,
      launchToken: "lt-two",
      launchId: "run-2",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
      nowMs: 2_000,
    }),
    fx.repoA,
  );
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: issued2.token,
      launchToken: "lt-two",
      launchId: "run-2",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
      nowMs: 2_000,
    }),
    undefined,
    "replay must be rejected",
  );

  // Mismatched launchId, workspace, profile, expired
  for (const bad of [
    { label: "launchId", override: { launchId: "other-run" } },
    { label: "workspace", override: { cwd: fx.wt2 } },
    { label: "profile", override: { profile: "codex" } },
    { label: "expired", override: { nowMs: 70_000 } },
  ]) {
    const it = core.issueCallerWorkspaceAttestation({
      launchToken: "lt-bad",
      launchId: "run-bad",
      profile: "agy",
      workspace: fx.wt1,
      callerWorkspace: fx.repoA,
      env: fx.env,
      nowMs: 1_000,
      ttlMs: 60_000,
    });
    assert.equal(
      core.consumeCallerWorkspaceAttestation({
        token: it.token,
        launchToken: "lt-bad",
        launchId: "run-bad",
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        nowMs: 2_000,
        ...bad.override,
      }),
      undefined,
      `mismatch ${bad.label} must be rejected`,
    );
    it.cleanup();
  }

  // Symlinked and world-readable token files rejected
  const attDir = core.h2aCallerWorkspaceAttestationDir(fx.env);
  mkdirSync(attDir, { recursive: true, mode: 0o700 });
  const fakeTok = randomBytes(32).toString("base64url");
  const fakeHash = createHash("sha256").update(fakeTok, "utf8").digest("hex");
  const fakeFile = join(attDir, `${fakeHash}.json`);
  const payload = JSON.stringify({
    version: 1,
    kind: "h2a.caller-workspace-attestation",
    tokenHash: fakeHash,
    launchToken: "lt-perm",
    launchId: "run-perm",
    profile: "agy",
    workspace: fx.wt1,
    callerWorkspace: fx.repoA,
    issuedAtMs: 1_000,
    expiresAtMs: 61_000,
  });
  writeFileSync(fakeFile, payload, { mode: 0o644 });
  chmodSync(fakeFile, 0o644);
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: fakeTok,
      launchToken: "lt-perm",
      launchId: "run-perm",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
      nowMs: 2_000,
    }),
    undefined,
    "world-readable token file must be rejected",
  );
  rmSync(fakeFile, { force: true });

  const targetFile = join(fx.root, "target-att.json");
  writeFileSync(targetFile, payload, { mode: 0o600 });
  symlinkSync(targetFile, fakeFile);
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: fakeTok,
      launchToken: "lt-perm",
      launchId: "run-perm",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
      nowMs: 2_000,
    }),
    undefined,
    "symlinked token file must be rejected",
  );
});

test("REVIEW M2: executeH2aRunWithAsyncSpawn strips inherited H2A_RUN_CALLER_WORKSPACE when unattested", async (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  let capturedEnv;
  const fakeChild = {
    pid: undefined,
    stdin: { on() {}, end() {} },
    stdout: { setEncoding() { return this; }, on() { return this; }, destroy() {} },
    stderr: { setEncoding() { return this; }, on() { return this; }, destroy() {} },
    on(event, fn) {
      if (event === "close") queueMicrotask(() => fn(0, null));
      return this;
    },
    kill() {},
  };
  const out = await executeH2aRunWithAsyncSpawn(
    {
      profile: "agy",
      name: "fixture-unattested",
      workspace: fx.repoB,
      prompt: "fixture brief",
      background: true,
      gateway: "off",
      headless: true,
      h2aSidecar: false,
    },
    (_cmd, _args, opts) => {
      capturedEnv = opts.env;
      fakeChild.stdout = {
        setEncoding() { return this; },
        on(ev, cb) {
          if (ev === "data") {
            queueMicrotask(() => cb(JSON.stringify({
              kind: "h2a.run.result",
              version: 1,
              apiVersion: "h2a.run/v1",
              runtimeVersion: "0.98.13",
              ok: true,
              state: "started",
              session: {
                id: "fixture-unattested",
                tmuxSession: "h2a-fixture-unattested",
                host: "native",
                profile: "agy",
                workspace: fx.repoB,
                mode: "headless",
                background: true,
                gateway: "direct",
                h2aSidecar: false,
                pid: 4242,
              },
              attach: null,
            })));
          }
          return this;
        },
        destroy() {},
      };
      return fakeChild;
    },
    5_000,
    {
      ...fx.env,
      H2A_RUN_CALLER_WORKSPACE: fx.repoB,
      H2A_RUN_CALLER_WORKSPACE_TOKEN: "spoofed-inherited-token",
    },
  );
  assert.equal(out.ok, true);
  assert.equal("H2A_RUN_CALLER_WORKSPACE" in capturedEnv, false);
  assert.equal("H2A_RUN_CALLER_WORKSPACE_TOKEN" in capturedEnv, false);
});

test("REVIEW M3: fail-closed trust policy is never softened by callerWorkspace", async (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: [] });
  const policyDir = join(fx.env.XDG_CONFIG_HOME, "sentropic", "h2a");
  mkdirSync(policyDir, { recursive: true, mode: 0o700 });
  const policyPath = join(policyDir, "trust-policy.json");
  writeFileSync(policyPath, "{", { mode: 0o600 });

  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        callerWorkspace: fx.repoA,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "cli-workspace-not-trusted",
  );
  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        callerWorkspace: fx.repoA,
        strictPolicy: true,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "trust-policy-disabled",
  );

  const execute = createMcpRunExecutor(fx.storeRoot, fx.env, fx.repoA);
  const result = await execute({
    profile: "agy",
    name: "fixture-fail-closed",
    workspace: fx.wt1,
    prompt: "fixture brief",
    background: true,
    gateway: "off",
    headless: true,
    h2aSidecar: false,
  });
  assert.equal(result.code, "trust-policy-disabled");
  assert.equal(result.state, "not-started");
  assert.deepEqual(readAuditEvents(fx.auditFile), []);
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});

test("REVIEW M4: submodule .git file without commondir is its own repo, never the parent's", async (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  const { subDir, modDir } = makeSubmoduleFixture(fx.repoA, "submod-b", fx.repoB);
  const nestedInSub = join(subDir, "deep");
  mkdirSync(nestedInSub, { recursive: true });

  const rt = await loadRuntimePreflight();
  assert.equal(typeof rt.gitCommonDirOf, "function");
  const parentCommon = rt.gitCommonDirOf(fx.repoA);
  const subCommon = rt.gitCommonDirOf(subDir);
  assert.equal(subCommon, modDir);
  assert.notEqual(subCommon, parentCommon);
  assert.equal(rt.gitCommonDirOf(nestedInSub), modDir);

  // Dangling .git file must return undefined, never walk up to parent repo
  const brokenSub = join(fx.repoA, "broken-sub");
  mkdirSync(brokenSub, { recursive: true });
  writeFileSync(join(brokenSub, ".git"), "gitdir: ./.git/modules/nonexistent\n");
  assert.equal(rt.gitCommonDirOf(brokenSub), undefined);

  if (!policyReadable(t, fx)) return;
  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: subDir,
        env: fx.env,
        callerWorkspace: fx.repoA,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "agy-workspace-untrusted",
  );
  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.repoA,
        env: fx.env,
        callerWorkspace: subDir,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "agy-workspace-untrusted",
  );
});

test("REVIEW M5: regular file callerWorkspace is rejected", async (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  const fileAsCaller = join(fx.repoA, "README.md");
  const core = await loadOnboardingCore();
  assert.equal(typeof core.issueCallerWorkspaceAttestation, "function");
  assert.equal(
    core.issueCallerWorkspaceAttestation({
      launchToken: "lt-file",
      launchId: "run-file",
      profile: "agy",
      workspace: fx.wt1,
      callerWorkspace: fileAsCaller,
      env: fx.env,
    }),
    undefined,
  );

  // Crafted token file pointing callerWorkspace at a regular file must also be rejected
  const attDir = core.h2aCallerWorkspaceAttestationDir(fx.env);
  mkdirSync(attDir, { recursive: true, mode: 0o700 });
  const tok = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(tok, "utf8").digest("hex");
  writeFileSync(
    join(attDir, `${hash}.json`),
    JSON.stringify({
      version: 1,
      kind: "h2a.caller-workspace-attestation",
      tokenHash: hash,
      launchToken: "lt-file2",
      launchId: "run-file2",
      profile: "agy",
      workspace: fx.wt1,
      callerWorkspace: fileAsCaller,
      issuedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    }),
    { mode: 0o600 },
  );
  assert.equal(
    core.consumeCallerWorkspaceAttestation({
      token: tok,
      launchToken: "lt-file2",
      launchId: "run-file2",
      profile: "agy",
      cwd: fx.wt1,
      env: fx.env,
    }),
    undefined,
  );

  if (!policyReadable(t, fx)) return;
  assert.throws(
    () =>
      checkProfileTrustPreflightSync({
        profile: "agy",
        cwd: fx.wt1,
        env: fx.env,
        callerWorkspace: fileAsCaller,
      }),
    (error) =>
      error instanceof OnboardingLaunchError &&
      error.code === "agy-workspace-untrusted",
  );
});
