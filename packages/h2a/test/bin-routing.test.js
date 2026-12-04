import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BARE_INTERACTIVE_RESTORE_ARGS,
  H2A_NATIVE_VERBS,
  H2A_RUNTIME_CLI_API_VERSION,
  evaluateInteractiveOwnerBareContext,
  resolveH2aRuntimeDispatch,
  shouldDispatchBareInteractiveRestore,
  shouldDispatchRuntime
} from "../dist/bin-routing.js";
import { H2A_CLI_VERB_CONTRACTS } from "../dist/cli-contract.js";
import { TRACK_FACADE_VERBS } from "../dist/cli.js";

const ROOT = process.cwd();

test("parité: les verbes runtime (non-natifs) → dispatch runtime", () => {
  for (const v of [
    "ls", "jobs", "delegate", "wake-request", "rename", "restart", "select", "report-ai",
    "pick", "back", "migrate", "run", "attach", "stop", "workspace", "agents", "tunnel", "secrets"
  ]) {
    assert.equal(shouldDispatchRuntime([v]), true, `${v} doit être délégué au runtime`);
  }
});

test("les verbes h2a-natifs (dont collisions) → PAS de délégation", () => {
  for (const v of [
    "status", "connect", "conductor-launch", "loop", "negotiate", "discover", "report-context",
    "inbox", "sessions", "drumbeat", "mcp-serve", "keepalive", "remote", "drive", "sysml",
    // façade track (déléguée par runCli à la CLI track, PAS au runtime)
    "item", "decision", "demand", "report", "snapshot", "query", "blocker", "focus"
  ]) {
    assert.equal(shouldDispatchRuntime([v]), false, `${v} doit rester natif`);
  }
});

test("focus reste natif pour permettre l'interception exacte serve/web avant la façade track", () => {
  assert.equal(shouldDispatchRuntime(["focus", "serve"]), false);
  assert.equal(shouldDispatchRuntime(["focus", "web"]), false);
  assert.ok(TRACK_FACADE_VERBS.has("focus"), "le focus Track historique reste dans la façade");
});

test("anti-drift: façade track ⊆ verbes natifs (ne partent jamais au runtime)", () => {
  for (const v of TRACK_FACADE_VERBS) {
    assert.ok(H2A_NATIVE_VERBS.has(v), `verbe façade track "${v}" doit être natif`);
  }
});

test("argv vide → pas de délégation", () => {
  assert.equal(shouldDispatchRuntime([]), false);
});

test("runtime dispatch: forwards argv byte-for-byte through the canonical capability", async () => {
  let received;
  const runtime = {
    H2A_RUNTIME_CLI_API_VERSION,
    dispatchH2a: async (argv) => {
      received = argv;
      return 17;
    }
  };
  const dispatch = resolveH2aRuntimeDispatch(runtime);
  const argv = ["node", "/opt/h2a", "delegate", "codex", "a ; $b", "--headless"];
  assert.equal(await dispatch(argv), 17);
  assert.strictEqual(received, argv);
});

test("runtime dispatch: rejects a legacy-only runtime before dispatch", () => {
  let called = false;
  assert.throws(
    () => resolveH2aRuntimeDispatch({ dispatch: async () => { called = true; return 0; } }),
    /legacy runtime.*dispatchH2a/i
  );
  assert.equal(called, false);
});

test("runtime dispatch: rejects an incompatible capability version", () => {
  let called = false;
  assert.throws(
    () => resolveH2aRuntimeDispatch({
      H2A_RUNTIME_CLI_API_VERSION: H2A_RUNTIME_CLI_API_VERSION + 1,
      dispatchH2a: async () => { called = true; return 0; }
    }),
    /runtime CLI API.*incompatible/i
  );
  assert.equal(called, false);
});

test("anti-drift: le set natif couvre TOUS les 1ers mots du contrat CLI + routes bin.ts", () => {
  for (const c of H2A_CLI_VERB_CONTRACTS) {
    const first = c.verb.split(" ")[0];
    assert.ok(H2A_NATIVE_VERBS.has(first), `1er mot du contrat "${first}" doit être natif`);
  }
  for (const w of ["mcp-serve", "remote", "drive", "drumbeat", "sysml", "keepalive", "loop"]) {
    assert.ok(H2A_NATIVE_VERBS.has(w), `route bin.ts "${w}" doit être native`);
  }
});

test("golden cli-verbs.json câblé : chaque 1er mot est un verbe natif", () => {
  const golden = JSON.parse(readFileSync(join(ROOT, "docs/contracts/golden/cli-verbs.json"), "utf8"));
  for (const v of golden) {
    assert.ok(H2A_NATIVE_VERBS.has(v.split(" ")[0]), `golden "${v}" 1er mot doit être natif`);
  }
});

test("les 3 collisions connues sont natives (contrat gelé intact)", () => {
  for (const v of ["status", "connect", "conductor-launch"]) {
    assert.ok(H2A_NATIVE_VERBS.has(v), `collision ${v} doit rester native`);
  }
});

test("chaque 1er mot branché dans bin.ts est routable (natif, ou version servie avant dispatch)", () => {
  // Régression 0.98.7-rc.7 : un dispatch précoce interceptait `version`,
  // `--version` et `-v` avant leur branche. Chaque branche native de bin.ts
  // doit rester native (le dispatch ne la voit jamais) ; le trio version est
  // servi par bin.ts avant tout dispatch (couvert par bin-version.test.js).
  const src = readFileSync(join(ROOT, "packages", "h2a", "src", "bin.ts"), "utf8") + "\n" +
    readFileSync(join(ROOT, "packages", "h2a", "src", "bin-heavy.ts"), "utf8");
  const branched = new Set(
    [...src.matchAll(/argv\[0\] === "([^"]+)"/g)].map((m) => m[1])
  );
  assert.ok(branched.has("version"), "bin.ts doit brancher `version`");
  assert.ok(branched.has("__operator-break"), "bin.ts doit brancher `__operator-break`");
  for (const first of ["mcp-serve", "mcp-central-serve", "mcp-central-connect", "track-mcp", "remote", "drive", "drumbeat", "sysml", "keepalive", "focus", "canevas", "loop", "status"]) {
    assert.ok(branched.has(first), `bin.ts doit brancher \`${first}\``);
    assert.equal(shouldDispatchRuntime([first]), false, `\`${first}\` branché dans bin.ts doit rester natif`);
  }
  for (const v of ["--version", "-v", "version"]) {
    assert.ok(branched.has(v), `bin.ts doit brancher \`${v}\``);
  }
});

test("L3.2: bare interactive owner TTY routes to restore iff stdin+stdout TTY and P1..P4=0", () => {
  const cleanCtx = {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    env: { TERM: "xterm-256color", H2A_SESSION_TOKEN: "kept-not-p4" },
    cgroupText: "0::/user.slice/user-1000.slice/session-1.scope\n",
    procChain: [
      { pid: 300, ppid: 200, startTime: 3000, exe: "/usr/bin/node", argv: ["node", "h2a"] },
      { pid: 200, ppid: 100, startTime: 2000, exe: "/bin/bash", argv: ["-bash"] },
      { pid: 100, ppid: 1, startTime: 1000, exe: "/usr/bin/gnome-terminal-server", argv: ["gnome-terminal-server", "--title", "claude codex"] },
    ],
    bootId: "boot-1",
    sessionFiches: [],
  };
  assert.deepEqual(evaluateInteractiveOwnerBareContext(cleanCtx), { allowed: true });
  assert.equal(shouldDispatchBareInteractiveRestore([], cleanCtx), true);
  // Explicit flags/verbs never trigger bare restore.
  assert.equal(shouldDispatchBareInteractiveRestore(["--help"], cleanCtx), false);
  assert.equal(shouldDispatchBareInteractiveRestore(["status"], cleanCtx), false);

  // Non-TTY / pipe / redirect -> help
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({ ...cleanCtx, stdinIsTTY: false }),
    { allowed: false, reason: "non-tty" },
  );
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({ ...cleanCtx, stdoutIsTTY: false }),
    { allowed: false, reason: "non-tty" },
  );

  // h2a-shell / daemon -> help
  assert.equal(
    evaluateInteractiveOwnerBareContext({ ...cleanCtx, env: { H2A_NATIVE_TERMINAL: "1" } }).allowed,
    false,
  );
  assert.equal(
    evaluateInteractiveOwnerBareContext({ ...cleanCtx, env: { H2A_SHELL: "1" } }).allowed,
    false,
  );
  assert.equal(
    evaluateInteractiveOwnerBareContext({ ...cleanCtx, env: { H2A_DAEMON: "1" } }).allowed,
    false,
  );

  // P4 env markers (exact DESIGN-r18.md:254 table; H2A_SESSION_TOKEN stayed allowed above)
  for (const key of [
    "H2A_SESSION_CLASS",
    "H2A_SESSION_REF",
    "H2A_SESSION_PROOF_PATH",
    "H2A_NATIVE_PTY_SESSION",
    "REMOTE_JOB_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
  ]) {
    const verdict = evaluateInteractiveOwnerBareContext({ ...cleanCtx, env: { [key]: "1" } });
    assert.equal(verdict.allowed, false, `P4 ${key} must refuse bare pane`);
  }

  // P3 cgroup -> help
  for (const cg of [
    "0::/user.slice/h2a-session-abc.scope\n",
    "0::/user.slice/h2a-lane-pane-inc3.scope\n",
    "0::/user.slice/h2a-agents.slice/foo.scope\n",
  ]) {
    const verdict = evaluateInteractiveOwnerBareContext({ ...cleanCtx, cgroupText: cg });
    assert.deepEqual(verdict, { allowed: false, reason: "p3:cgroup" });
  }

  // P2 ancestor host CLI -> help (exe, argv[0], or interpreter argv[1]; argv[2..] already ignored above)
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({
      ...cleanCtx,
      procChain: [
        { pid: 300, ppid: 200, startTime: 3000, exe: "/usr/bin/node", argv: ["node", "h2a"] },
        { pid: 200, ppid: 1, startTime: 2000, exe: "/usr/local/bin/claude", argv: ["claude"] },
      ],
    }),
    { allowed: false, reason: "p2:claude" },
  );
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({
      ...cleanCtx,
      procChain: [
        { pid: 300, ppid: 200, startTime: 3000, exe: "/usr/bin/node", argv: ["node", "h2a"] },
        { pid: 200, ppid: 1, startTime: 2000, exe: "/usr/bin/node", argv: ["node", "/opt/bin/codex.js"] },
      ],
    }),
    { allowed: false, reason: "p2:codex" },
  );

  // P1 active session fiche -> help
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({
      ...cleanCtx,
      sessionFiches: [{ leaderPid: 200, leaderStartTime: 2000, bootId: "boot-1" }],
    }),
    { allowed: false, reason: "p1:fiche-leader" },
  );
  // Stale fiche from previous bootId -> ignored
  assert.deepEqual(
    evaluateInteractiveOwnerBareContext({
      ...cleanCtx,
      sessionFiches: [{ leaderPid: 200, leaderStartTime: 2000, bootId: "old-boot" }],
    }),
    { allowed: true },
  );
});

test("Inc3.1 Blocker 1: bare interactive h2a stays in safe consultation mode (restore --lazy) before L5", () => {
  assert.deepEqual([...BARE_INTERACTIVE_RESTORE_ARGS], ["restore", "--lazy"]);
  const binHeavySrc = readFileSync(join(ROOT, "packages", "h2a", "src", "bin-heavy.ts"), "utf8");
  assert.match(
    binHeavySrc,
    /if\s*\(__bareInteractiveRestore\)[\s\S]*?\.\.\.BARE_INTERACTIVE_RESTORE_ARGS/,
    "bin-heavy.ts must forward BARE_INTERACTIVE_RESTORE_ARGS (restore --lazy) for bare interactive h2a",
  );
});
