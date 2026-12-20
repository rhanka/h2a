import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createMcpRunExecutor,
  createMcpServer,
} from "../dist/runtime/mcp/server.js";
import { executeH2aRunWithSpawn, validateH2aRunRequest } from "../dist/runtime/mcp/agent-launch.js";
import { createLocalStore } from "../dist/runtime/local-files/index.js";
import {
  agySettingsPath,
  h2aTrustApprovalsPath,
  h2aTrustAuditPath,
} from "../dist/runtime/onboarding-core.js";
import {
  checkProfileTrustPreflightSync,
  trustPreflightArgs,
} from "../../h2a-runtime/dist/trust-preflight.js";
import { OnboardingLaunchError } from "../../h2a-runtime/dist/onboarding-core.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..");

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

test("executeH2aRunWithSpawn forwards H2A_RUN_CALLER_WORKSPACE for agy only", (t) => {
  const fx = makeFixture(t, { trustedWorkspaces: [] });
  const seenEnv = {};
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
        seenEnv[profile] = opts.env.H2A_RUN_CALLER_WORKSPACE;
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
  assert.equal(seenEnv.agy, fx.repoA);
  assert.equal(seenEnv.codex, undefined);
});

test("createMcpRunExecutor journals session-override without touching settings.json when caller repo matches", async (t) => {
  const fx = makeFixture(t, { theme: "dark", trustedWorkspaces: ["/fixture/keep"] });
  const execute = createMcpRunExecutor(fx.storeRoot, fx.env, fx.repoA);

  // Launch will fail downstream because no real lane-scope/runtime exists in unit tests,
  // but preflight authorizes the linked worktree and records the journal entry first.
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
  assert.equal(readFileSync(fx.settingsFile, "utf8"), fx.initialSettingsRaw);
});
