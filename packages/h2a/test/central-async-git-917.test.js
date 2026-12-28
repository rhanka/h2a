/**
 * #917 RC-3: the central must never run a synchronous git subprocess on a
 * request path. `resolveLocalWorkspaceAsync` derives the workspace id with async
 * `execFile` under one hard deadline with a real kill, serves repeats from a
 * bounded stamp-validated cache, coalesces concurrent callers, and keeps the loop
 * responsive while a slow git is in flight. A fake slow `git` on PATH (inside the
 * worktree tmp/ folder) proves the property by timer settlement order and tick
 * counts, never by a wall-clock gap (see probeLoopService); the synchronous API
 * keeps its behaviour.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  clearDurableWorkspaceIdState,
  computeDurableWorkspaceId,
  durableWorkspaceId,
  durableWorkspaceIdAsync,
  legacyPathWorkspaceId,
  resolveLocalWorkspace,
  resolveLocalWorkspaceAsync
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { createLocalStore, createMcpServer, listConductorClaims } from "../dist/index.js";
import { prefetchConductorTrackActivityAsync, handleConductorClaimAsync, sessionOpenRequestAsync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TMP_BASE = join(REPO_ROOT, "tmp", "central-async-git-917");
let labCounter = 0;

function realGitPath() {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const candidate = join(dir, "git");
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* next */ }
  }
  throw new Error("git not found on PATH");
}

function makeLab() {
  const realGit = realGitPath();
  const base = join(TMP_BASE, `lab-${process.pid}-${++labCounter}`);
  const repo = join(base, "repo");
  const binDir = join(base, "bin");
  mkdirSync(repo, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const git = (...args) => execFileSync(realGit,
    ["-c", "user.email=rc3@example.invalid", "-c", "user.name=RC3", ...args],
    { cwd: repo, stdio: "ignore", timeout: 10_000 });
  git("init", "-q");
  writeFileSync(join(repo, "f.txt"), "x\n");
  git("add", "-A");
  git("commit", "-qm", "root");
  const countFile = join(base, "git-count");
  writeFileSync(join(binDir, "git"),
    `#!/bin/sh\nif [ -n "$FAKE_GIT_COUNT" ]; then printf x >> "$FAKE_GIT_COUNT"; fi\nsleep "\${FAKE_GIT_SLEEP:-0}"\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 });
  chmodSync(join(binDir, "git"), 0o755);
  const rootSha = execFileSync(realGit, ["-C", repo, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
  return { base, repo, binDir, countFile, realGit, expectedId: computeDurableWorkspaceId(rootSha, "") };
}

function gitCount(lab) {
  return existsSync(lab.countFile) ? readFileSync(lab.countFile, "utf8").length : 0;
}

/** Install a bespoke `git` shim (body is the sh script after the shebang). */
function writeShim(lab, body) {
  writeFileSync(join(lab.binDir, "git"), `#!/bin/sh\nif [ -n "$FAKE_GIT_COUNT" ]; then printf x >> "$FAKE_GIT_COUNT"; fi\n${body}`, { mode: 0o755 });
  chmodSync(join(lab.binDir, "git"), 0o755);
}

/** The shim every non-specialised test wants: count, optionally sleep, then real git. */
function passthroughShim(lab) {
  return `sleep "\${FAKE_GIT_SLEEP:-0}"\nexec "${lab.realGit}" "$@"\n`;
}

/** Run the REAL git in the lab repo, bypassing whatever shim is on PATH. */
function gitIn(lab, ...args) {
  return execFileSync(lab.realGit,
    ["-c", "user.email=rc3@example.invalid", "-c", "user.name=RC3", ...args],
    { cwd: lab.repo, stdio: "pipe", timeout: 10_000 }).toString("utf8").trim();
}

/** Put the lab's shim dir first on PATH for the duration of `fn`. */
async function withShimmedPath(lab, fn) {
  const saved = { PATH: process.env.PATH, FAKE_GIT_COUNT: process.env.FAKE_GIT_COUNT };
  clearDurableWorkspaceIdState();
  process.env.PATH = `${lab.binDir}:${saved.PATH ?? ""}`;
  process.env.FAKE_GIT_COUNT = lab.countFile;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    clearDurableWorkspaceIdState();
  }
}

async function withFakeGit(lab, sleepSeconds, fn) {
  const saved = {
    PATH: process.env.PATH,
    FAKE_GIT_SLEEP: process.env.FAKE_GIT_SLEEP,
    FAKE_GIT_COUNT: process.env.FAKE_GIT_COUNT
  };
  clearDurableWorkspaceIdState();
  process.env.PATH = `${lab.binDir}:${saved.PATH ?? ""}`;
  process.env.FAKE_GIT_SLEEP = sleepSeconds;
  process.env.FAKE_GIT_COUNT = lab.countFile;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    clearDurableWorkspaceIdState();
  }
}

const TICK_MS = 10;
const FIRST_TICK_MS = 30;

/**
 * Probe how the event loop is SERVICED while `fn` is in flight.
 *
 * The verdicts are settlement order and tick counts, never a wall-clock gap. A
 * loaded CI runner starves timers for over 150 ms with nothing blocking at all
 * (run 49321858852, node-shard (22,1): maxGapMs=186 on a call that lasted only
 * 250 ms end to end), so an absolute gap bound flakes on load, not on
 * regressions. A loop frozen by a synchronous subprocess cannot run a single
 * timer for the whole blocking wall time — on an idle machine exactly as on a
 * loaded one — so the same probe over the synchronous API is the in-run
 * baseline (see "the probe discriminates" below).
 *
 * `order` records which settled first: the 30 ms one-shot timer or the call.
 * ["timer", "call"] means the loop serviced timers while git was in flight;
 * ["call", "timer"] means the call held the loop until it returned. `ticks`
 * counts 10 ms interval firings over the call window.
 */
async function probeLoopService(fn) {
  const order = [];
  const ticks = [];
  const ticker = setInterval(() => ticks.push(1), TICK_MS);
  const firstTick = new Promise((resolve) => {
    setTimeout(() => {
      order.push("timer");
      resolve();
    }, FIRST_TICK_MS);
  });
  const startedAt = Date.now();
  let result;
  try {
    const call = (async () => fn())().then((value) => {
      order.push("call");
      return value;
    });
    [result] = await Promise.all([call, firstTick]);
  } finally {
    clearInterval(ticker);
  }
  return { result, order, ticks: ticks.length, elapsedMs: Date.now() - startedAt };
}

/**
 * Assert the loop was serviced while a slow git was in flight.
 *
 * The tick floor is a QUARTER of the ticks the observed window allowed, not a
 * constant: `elapsedMs` is dominated by the fake git sleeps (`minWindowMs`
 * proves it really was), and blocking code yields 0-2 ticks whatever that
 * window is, so a quarter of it is unreachable for a synchronous derivation
 * while a runner that deschedules the process 4x over still clears it.
 */
function assertServiced(label, probe, minWindowMs) {
  assert.ok(probe.elapsedMs >= minWindowMs, `${label}: the slow git must dominate the window (elapsedMs=${probe.elapsedMs} < ${minWindowMs})`);
  assert.equal(probe.order[0], "timer", `${label}: a timer must fire while git is in flight (order=${JSON.stringify(probe.order)})`);
  const quarter = Math.floor(probe.elapsedMs / TICK_MS / 4);
  assert.ok(probe.ticks >= quarter, `${label}: the loop must be serviced while git is in flight (ticks=${probe.ticks} < ${quarter}, elapsedMs=${probe.elapsedMs})`);
}

test("RC-3: the responsiveness probe discriminates — the sync derivation freezes the loop, the async one does not", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    const blocking = await withFakeGit(lab, "0.3", () => probeLoopService(() => durableWorkspaceId(lab.repo)));
    assert.equal(blocking.result, lab.expectedId);
    // Witness: the same probe over the synchronous derivation that origin/main's
    // call sites used reports a frozen loop. This is what a regression looks
    // like here, and the reason the async assertions cannot be met by code that
    // blocks the loop.
    assert.ok(blocking.elapsedMs >= 300, `the sync derivation must really wait on git (elapsedMs=${blocking.elapsedMs})`);
    assert.equal(blocking.order[0], "call", `a blocking derivation settles before any timer runs (order=${JSON.stringify(blocking.order)})`);
    assert.ok(blocking.ticks <= 2, `a blocking derivation lets the loop tick at most twice on the way out (ticks=${blocking.ticks})`);
    const serviced = await withFakeGit(lab, "0.3", () => probeLoopService(() => resolveLocalWorkspaceAsync(lab.repo)));
    assert.equal(serviced.result.id, lab.expectedId);
    assertServiced("resolveLocalWorkspaceAsync", serviced, 300);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: async workspace resolution keeps the event loop responsive under a slow git", { timeout: 20_000 }, async () => {
  assert.equal(typeof resolveLocalWorkspaceAsync, "function", "resolveLocalWorkspaceAsync must exist");
  const lab = makeLab();
  try {
    const probe = await withFakeGit(lab, "0.35", () =>
      probeLoopService(() => resolveLocalWorkspaceAsync(lab.repo)));
    assert.equal(probe.result.id, lab.expectedId);
    assert.equal(probe.result.path, realpathSync(lab.repo));
    assert.equal(gitCount(lab), 2, "rev-list + rev-parse --git-dir --git-common-dir");
    assertServiced("resolveLocalWorkspaceAsync", probe, 300);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: async resolution honours a hard timeout and fails closed without blocking", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    // The fake git sleeps 3 s and the derivation is capped at 400 ms: the
    // window is the timeout, so the sync API (2 spawns x 3 s) needs at least
    // 3 000 ms here and the 2 000 ms bound below already excludes it. A real
    // repository that could not be read fails closed (review #947 B4) instead
    // of answering with a path-derived id no peer would ever read.
    const probe = await withFakeGit(lab, "3", () =>
      probeLoopService(() => resolveLocalWorkspaceAsync(lab.repo, undefined, { timeoutMs: 400 }).catch((error) => error)));
    assert.match(String(probe.result), /durable workspace id unavailable/,
      "a timed-out derivation on a real repository must fail closed");
    assert.ok(probe.elapsedMs < 2_000, `hard timeout must bound the wait (elapsedMs=${probe.elapsedMs})`);
    assertServiced("timed-out resolveLocalWorkspaceAsync", probe, 300);
    assert.ok(gitCount(lab) >= 1, "the timed-out git invocation must have been attempted");
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: sync behaviour preserved (non-repo falls back, sync id unchanged)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const plain = join(lab.base, "plain");
    mkdirSync(plain, { recursive: true });
    // The lab lives inside this git worktree: ceiling the ascent at the lab
    // base so `plain` is a genuine non-repo for both derivations.
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = lab.base;
    try {
      assert.equal(durableWorkspaceId(plain), undefined);
      const asyncPlain = await resolveLocalWorkspaceAsync(plain);
      assert.equal(asyncPlain.id, legacyPathWorkspaceId(realpathSync(plain)));
    } finally {
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
    }
    assert.equal(resolveLocalWorkspace(lab.repo).id, lab.expectedId);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: sessionOpenRequestAsync resolves the identity workspace without blocking", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const probe = await withFakeGit(lab, "0.35", () =>
      probeLoopService(() => sessionOpenRequestAsync(
        { instance: "codex:rc3:aaaaaaaaaaaa", host: "codex" },
        { workspaceRoot: lab.repo, instance: "codex:rc3:aaaaaaaaaaaa" })));
    assert.equal(probe.result.workspace?.id, lab.expectedId);
    assert.equal(probe.result.workspaceBinding?.id, lab.expectedId);
    assertServiced("sessionOpenRequestAsync", probe, 300);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: prefetch resolves the workspace id asynchronously for conductor launch", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    const probe = await withFakeGit(lab, "0.35", () =>
      probeLoopService(() => prefetchConductorTrackActivityAsync({ workspacePath: lab.repo })));
    assert.equal(probe.result?.workspaceId, lab.expectedId);
    assertServiced("prefetchConductorTrackActivityAsync", probe, 300);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: central participant routing resolves conductor claim/read without synchronous git", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const root = join(lab.base, "store", ".h2a");
    createLocalStore({ root });
    const participant = {
      read: (fn) => fn(),
      call: (fn) => fn(),
      callAsync: async (fn) => fn(),
      runOwner: (fn) => fn()
    };
    const server = createMcpServer({ root, workspaceRoot: lab.repo, participant });
    const instance = "claude:rc3:bbbbbbbbbbbb";
    const probe = await withFakeGit(lab, "0.35", () =>
      probeLoopService(async () => {
        // Main's #913 claim gate needs a live main-root presence, which this lab has
        // none of, so the claim itself may be refused for trust reasons. RC-3 owns
        // only that the claim resolves its workspace id off the loop and that no
        // claim is ever recorded under an id the async derivation did not produce.
        await server.callTool("h2a_conductor_claim", { instance, workspacePath: lab.repo });
        const read = await server.callTool("h2a_conductor", { workspacePath: lab.repo });
        assert.ok(!("error" in read), `unexpected error: ${JSON.stringify(read)}`);
        return read;
      }));
    assert.equal(probe.result.workspaceId, lab.expectedId);
    const events = listConductorClaims(root);
    assert.equal(events.filter((event) => event.type === "claim" && event.workspaceId !== lab.expectedId).length, 0,
      `no claim may be recorded under a non-async workspace id: ${JSON.stringify(events)}`);
    assertServiced("h2a_conductor claim + read", probe, 300);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Review #947 B3/B4: one deadline with a real kill, fail-closed inside a repo.
// ---------------------------------------------------------------------------
test("RC-3/B3: a git that traps SIGTERM is killed at the deadline instead of being waited on", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    // `sleep` is a grandchild that inherits the stdio pipes, so a SIGKILL to the
    // shell alone would still leave execFile waiting for the pipes to close.
    writeShim(lab, "trap '' TERM\nsleep 2\nprintf 'ignored-the-deadline\\n'\n");
    const started = Date.now();
    await assert.rejects(withShimmedPath(lab, () => durableWorkspaceIdAsync(lab.repo, { timeoutMs: 250 })),
      /durable workspace id unavailable/, "a killed git must fail closed, not fall back to a path id");
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 1_500, `the deadline must kill the whole invocation, not wait for it (elapsedMs=${elapsedMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B3: one deadline bounds the whole derivation instead of one timeout per git call", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab).replace('"${FAKE_GIT_SLEEP:-0}"', "0.3"));
    const started = Date.now();
    await assert.rejects(withShimmedPath(lab, () => durableWorkspaceIdAsync(lab.repo, { timeoutMs: 350 })),
      /durable workspace id unavailable/,
      "rev-list (300 ms) + rev-parse (300 ms) must share one 350 ms budget, not get 350 ms each");
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 1_000, `the total must stay near the single deadline (elapsedMs=${elapsedMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B3: a non-positive or non-finite timeoutMs still bounds the wait", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    // `exec` so the killed pid IS the sleeper (a surviving shell would hold the
    // stdio pipes open and make the timeout look unbounded).
    writeShim(lab, `case "$*" in *--max-parents=0*) exec sleep 9;; esac\nexec "${lab.realGit}" "$@"\n`);
    const started = Date.now();
    await assert.rejects(withShimmedPath(lab, () => durableWorkspaceIdAsync(lab.repo, { timeoutMs: 0 })),
      /durable workspace id unavailable/,
      "timeoutMs: 0 must mean the 5 s default, not Node's unbounded wait");
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 7_000, `the default 5 s deadline must apply (elapsedMs=${elapsedMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B4: a git failure inside a real repository fails closed, never a path-derived id", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    // A real repository with commits, but git is broken: indistinguishable from
    // a timeout on a contended central, and equally not a reason to mint a
    // path-derived workspace id no peer or conductor will ever read.
    writeShim(lab, "exit 1\n");
    await assert.rejects(withShimmedPath(lab, () => resolveLocalWorkspaceAsync(lab.repo)),
      /durable workspace id unavailable/,
      "a broken git must not silently degrade to legacyPathWorkspaceId");
    const root = join(lab.base, "store", ".h2a");
    createLocalStore({ root });
    const claimed = await withShimmedPath(lab, () => handleConductorClaimAsync(root, { instance: "claude:rc3:cccccccccccc", workspacePath: lab.repo }));
    assert.ok("error" in claimed, `the central claim must answer with an error: ${JSON.stringify(claimed)}`);
    assert.equal(listConductorClaims(root).filter((event) => event.type === "claim").length, 0,
      "no claim may be persisted under a path-derived workspace id");
    // Genuine unborn repository: there is no durable id to fail closed to, so
    // the documented legacy fallback stays.
    const unborn = join(lab.base, "unborn");
    mkdirSync(unborn, { recursive: true });
    execFileSync(lab.realGit, ["init", "-q"], { cwd: unborn, stdio: "ignore", timeout: 10_000 });
    const fresh = await withShimmedPath(lab, () => resolveLocalWorkspaceAsync(unborn));
    assert.equal(fresh.id, legacyPathWorkspaceId(realpathSync(unborn)),
      "an unborn repository has no durable id and keeps the legacy fallback");
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M1: a short-timeout caller is not coalesced into another caller's derivation", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab).replace('"${FAKE_GIT_SLEEP:-0}"', "1"));
    await withShimmedPath(lab, async () => {
      const settle = (promise) => promise.then((id) => ({ id }), (error) => ({ error }));
      const patient = settle(durableWorkspaceIdAsync(lab.repo));
      const impatient = settle(durableWorkspaceIdAsync(lab.repo, { timeoutMs: 250 }));
      await new Promise((resolve) => setTimeout(resolve, 400));
      const [impatientResult, patientResult] = await Promise.all([impatient, patient]);
      assert.ok("error" in impatientResult && /durable workspace id unavailable/.test(impatientResult.error.message),
        `a 250 ms caller must not inherit the 5 s derivation: ${JSON.stringify(impatientResult)}`);
      assert.equal(patientResult.id, lab.expectedId);
    });
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B4: git's own 'not a git repository' verdict stays a legacy fallback, other failures stay closed", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    // Same repository, same stamp: the only difference is what git says. A path git
    // reads as outside every repository (a sandbox mount under the checkout) is the
    // ordinary non-repo case; any other failure inside a readable repo must not mint
    // a path-derived id.
    writeShim(lab, `printf 'fatal: not a git repository (or any parent up to mount point /)\\n' >&2\nexit 128\n`);
    assert.equal(await withShimmedPath(lab, () => durableWorkspaceIdAsync(lab.repo)), undefined,
      "a directory git cannot reach keeps the legacy fallback");
    writeShim(lab, `printf 'fatal: unable to read tree\\n' >&2\nexit 128\n`);
    await assert.rejects(withShimmedPath(lab, () => durableWorkspaceIdAsync(lab.repo)),
      /durable workspace id unavailable/,
      "another git failure in a readable repository still fails closed");
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M5: concurrent lookups coalesce into a single derivation", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab).replace('"${FAKE_GIT_SLEEP:-0}"', "0.4"));
    await withShimmedPath(lab, async () => {
      const ids = await Promise.all(Array.from({ length: 5 }, () => durableWorkspaceIdAsync(lab.repo)));
      assert.deepEqual(new Set(ids), new Set([lab.expectedId]));
      assert.equal(gitCount(lab), 2, "five concurrent lookups must share one derivation (rev-list + rev-parse)");
    });
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Review #947 B1/B2/M1/M2: the bounded cache, the stamp a cached id cannot
// outlive, and the in-flight key a HEAD change must not share.
// ---------------------------------------------------------------------------

test("RC-3: second async lookup hits the cache (0 new git invocations)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    await withFakeGit(lab, "0.02", async () => {
      const first = await resolveLocalWorkspaceAsync(lab.repo);
      assert.equal(first.id, lab.expectedId);
      assert.equal(gitCount(lab), 2);
      const second = await resolveLocalWorkspaceAsync(lab.repo);
      assert.equal(second.id, lab.expectedId);
      assert.equal(gitCount(lab), 2, "cached lookup must not spawn git again");
      // The synchronous API keeps its exact behaviour and value.
      assert.equal(durableWorkspaceId(lab.repo), lab.expectedId);
      assert.equal(resolveLocalWorkspace(lab.repo).id, lab.expectedId);
    });
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: the cache invalidates when the root commit changes (orphan branch)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    clearDurableWorkspaceIdState();
    const first = await durableWorkspaceIdAsync(lab.repo);
    assert.equal(first, lab.expectedId);
    gitIn(lab, "checkout", "-q", "--orphan", "other");
    writeFileSync(join(lab.repo, "g.txt"), "y\n");
    gitIn(lab, "add", "-A");
    gitIn(lab, "commit", "-qm", "new-root");
    const newRoot = gitIn(lab, "rev-list", "--max-parents=0", "HEAD");
    const second = await durableWorkspaceIdAsync(lab.repo);
    assert.notEqual(second, first);
    assert.equal(second, computeDurableWorkspaceId(newRoot, ""));
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B1: a repository replaced at the same path is re-derived, never served from the cache", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    // Pack the ref so the loose-ref file is gone, exactly as it is right after
    // `git clone` / `git gc`.
    gitIn(lab, "pack-refs", "--all");
    clearDurableWorkspaceIdState();
    const first = await durableWorkspaceIdAsync(lab.repo);
    assert.equal(first, lab.expectedId);
    // Replace the repository IN PLACE with one that has a different root commit
    // and pack its refs too: same git dir path, same HEAD line. Only the
    // filesystem identity of the git dirs and packed-refs differ.
    rmSync(lab.repo, { recursive: true, force: true });
    mkdirSync(lab.repo, { recursive: true });
    gitIn(lab, "init", "-q");
    writeFileSync(join(lab.repo, "other.txt"), "z\n");
    gitIn(lab, "add", "-A");
    gitIn(lab, "commit", "-qm", "other-root");
    gitIn(lab, "pack-refs", "--all");
    const otherRoot = gitIn(lab, "rev-list", "--max-parents=0", "HEAD");
    const second = await durableWorkspaceIdAsync(lab.repo);
    assert.notEqual(second, first, "a replaced repository must not be served from the cache");
    assert.equal(second, computeDurableWorkspaceId(otherRoot, ""));
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B2: an id derived across a mid-flight HEAD change is never cached under the new stamp", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    const mainBranch = gitIn(lab, "rev-parse", "--abbrev-ref", "HEAD");
    gitIn(lab, "checkout", "-q", "--orphan", "other");
    writeFileSync(join(lab.repo, "other.txt"), "z\n");
    gitIn(lab, "add", "-A");
    gitIn(lab, "commit", "-qm", "other-root");
    const otherRoot = gitIn(lab, "rev-list", "--max-parents=0", "HEAD");
    gitIn(lab, "checkout", "-q", "-f", mainBranch);
    // The shim produces git's output for the CURRENT head, then moves HEAD
    // before the derivation re-stamps the repository: the id describes the old
    // head while the stamp describes the new one. Caching that pair poisons the
    // cache for the new head.
    writeShim(lab, `out=$("${lab.realGit}" "$@") || exit $?\n"${lab.realGit}" -C "${lab.repo}" symbolic-ref HEAD refs/heads/other\nprintf '%s' "$out"\n`);
    const [stale, fresh] = await withShimmedPath(lab, async () => [
      await durableWorkspaceIdAsync(lab.repo),
      await durableWorkspaceIdAsync(lab.repo)
    ]);
    assert.equal(stale, lab.expectedId, "the first derivation still reports the head it read");
    assert.equal(fresh, computeDurableWorkspaceId(otherRoot, ""),
      "a lookup after the HEAD change must re-derive, not replay the stale pair");
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M1: a caller that starts after a HEAD change does not join the previous head's derivation", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab).replace('"${FAKE_GIT_SLEEP:-0}"', "0.6"));
    await withShimmedPath(lab, async () => {
      // `stampBefore` is read synchronously, before the first await, so moving
      // HEAD right here is exactly the mid-flight change the in-flight key must
      // see. Detaching keeps the root commit identical, so the two derivations
      // agree on the id and only the coalescing differs.
      const detaching = durableWorkspaceIdAsync(lab.repo);
      gitIn(lab, "checkout", "-q", "--detach");
      const afterDetach = durableWorkspaceIdAsync(lab.repo);
      assert.equal(await detaching, lab.expectedId);
      assert.equal(await afterDetach, lab.expectedId);
      assert.equal(gitCount(lab), 4,
        "a caller arriving after the HEAD change must derive for itself, not join the stale one");
    });
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M2: GIT_CEILING_DIRECTORIES is part of the cache identity", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const sub = join(lab.repo, "sub");
    mkdirSync(sub, { recursive: true });
    clearDurableWorkspaceIdState();
    assert.equal(await durableWorkspaceIdAsync(sub), lab.expectedId);
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
    try {
      // The ceiling is the directory git may not ascend from, so naming the repo
      // root hides the repository from `sub`. The answer changes, so the cached
      // durable id must not be served for this environment.
      process.env.GIT_CEILING_DIRECTORIES = lab.repo;
      assert.equal(await durableWorkspaceIdAsync(sub), undefined,
        "with the repository ceilinged away the derivation must not answer from the cache");
    } finally {
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
    }
    clearDurableWorkspaceIdState();
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Review #951 B1/B2/B3: the three ways a cached id could still outlive the
// repository state it describes.
// ---------------------------------------------------------------------------
test("RC-3/B1: a packed-refs repository still fails closed — the head sha is read, never empty", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const branch = gitIn(lab, "rev-parse", "--abbrev-ref", "HEAD");
    // A git failure that is NOT git's "not a git repository" verdict must stay
    // closed on every repository shape.
    writeShim(lab, `printf 'fatal: unable to read tree\\n' >&2\nexit 128\n`);
    await withShimmedPath(lab, async () => {
      await assert.rejects(() => durableWorkspaceIdAsync(lab.repo), /durable workspace id unavailable/,
        "loose ref (baseline): a readable repository fails closed");
      // Exactly the state `git clone` and `git gc` leave: the commit lives only in
      // packed-refs as `<sha> <ref>`, with no loose ref file to read.
      gitIn(lab, "pack-refs", "--all");
      assert.ok(!existsSync(join(lab.repo, ".git", "refs", "heads", branch)),
        `the loose ref must be gone for this to be the packed case: ${join(lab.repo, ".git", "refs", "heads", branch)}`);
      await assert.rejects(() => durableWorkspaceIdAsync(lab.repo), /durable workspace id unavailable/,
        "packed ref: a readable repository still fails closed, it must not answer with a path id");
      // And the same repository still derives its real id with a working git.
      writeShim(lab, passthroughShim(lab));
      clearDurableWorkspaceIdState();
      assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId,
        "a packed-refs repository derives the same durable id");
    });
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B2: a bare repository is stamped as the repository git reads, so its cached id is invalidated", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    const mainBranch = gitIn(lab, "rev-parse", "--abbrev-ref", "HEAD");
    gitIn(lab, "checkout", "-q", "--orphan", "other");
    writeFileSync(join(lab.repo, "g.txt"), "y\n");
    gitIn(lab, "add", "-A");
    gitIn(lab, "commit", "-qm", "other-root");
    const otherRoot = gitIn(lab, "rev-list", "--max-parents=0", "HEAD");
    gitIn(lab, "checkout", "-q", "-f", mainBranch);
    const bare = join(lab.base, "bare.git");
    gitIn(lab, "clone", "-q", "--bare", lab.repo, bare);
    clearDurableWorkspaceIdState();
    const first = await durableWorkspaceIdAsync(bare);
    assert.equal(first, lab.expectedId, "a bare repository derives the id of the commits it holds");
    // Move the bare repository's HEAD to another root commit: no `.git` entry ever
    // changes here, so only a stamp taken on the real repository can see it.
    gitIn(lab, "fetch", "-q", lab.repo, "refs/heads/other:refs/heads/other");
    execFileSync(lab.realGit, ["-C", bare, "symbolic-ref", "HEAD", "refs/heads/other"], { stdio: "ignore", timeout: 10_000 });
    assert.equal(await durableWorkspaceIdAsync(bare), computeDurableWorkspaceId(otherRoot, ""),
      "a HEAD move in a bare repository must re-derive, never serve the cached id");
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B2: GIT_DISCOVERY_ACROSS_FILESYSTEM is part of the cache identity and caches nothing under it", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab));
    await withShimmedPath(lab, async () => {
      assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId);
      assert.equal(gitCount(lab), 2, "the first lookup derives and caches");
      process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM = "1";
      try {
        assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId);
        assert.equal(gitCount(lab), 4,
          "an environment that changes which repository git discovers must not read another environment's entry");
        assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId);
        assert.equal(gitCount(lab), 6,
          "nothing may be cached under an environment whose repository the stamp cannot describe");
      } finally {
        delete process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM;
      }
    });
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/B3: a clear during an in-flight derivation keeps that derivation out of the cache", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    writeShim(lab, passthroughShim(lab).replace('"${FAKE_GIT_SLEEP:-0}"', "0.4"));
    await withShimmedPath(lab, async () => {
      const inFlight = durableWorkspaceIdAsync(lab.repo);
      await new Promise((resolve) => setTimeout(resolve, 100));
      clearDurableWorkspaceIdState();
      assert.equal(await inFlight, lab.expectedId, "the caller that started before the clear still gets its id");
      assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId);
      assert.equal(gitCount(lab), 4,
        "a derivation that started before the clear must not repopulate the cache it was cleared from");
    });
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M3: a repository the stamp cannot read drops its cached entry instead of serving it", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId);
    const legacy = legacyPathWorkspaceId(realpathSync(lab.repo));
    assert.notEqual(legacy, lab.expectedId, "the legacy id must differ for this to discriminate");
    // An unreadable `.git` gives no stamp at all: the cached id describes a
    // repository state nobody can validate, so it must go rather than be served.
    // (A deleted .git/HEAD is NOT this case: git's own is_git_directory test
    // requires HEAD, so git climbs to the enclosing repository and answers for it,
    // which is the answer the derivation is supposed to report.)
    const gitDirPath = join(lab.repo, ".git");
    renameSync(gitDirPath, `${gitDirPath}-moved`);
    writeFileSync(gitDirPath, "garbage\n");
    assert.equal((await resolveLocalWorkspaceAsync(lab.repo)).id, legacy,
      "a repository whose stamp cannot be read must not answer from the cache");
    rmSync(gitDirPath);
    renameSync(`${gitDirPath}-moved`, gitDirPath);
    assert.equal(await durableWorkspaceIdAsync(lab.repo), lab.expectedId,
      "a restored repository derives its id again");
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3/M3: a removed linked worktree is not served from the cache", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const worktree = join(lab.base, "linked");
    gitIn(lab, "worktree", "add", "-q", "--detach", worktree, "HEAD");
    const linkedId = await durableWorkspaceIdAsync(worktree);
    assert.ok(linkedId && linkedId !== lab.expectedId,
      `a linked worktree has its own id: ${linkedId} vs ${lab.expectedId}`);
    rmSync(worktree, { recursive: true, force: true });
    assert.notEqual((await resolveLocalWorkspaceAsync(worktree)).id, linkedId,
      "a worktree that no longer exists must not answer with the id it had");
  } finally {
    clearDurableWorkspaceIdState();
    rmSync(lab.base, { recursive: true, force: true });
  }
});
