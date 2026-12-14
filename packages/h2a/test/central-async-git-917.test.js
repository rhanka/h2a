/**
 * #917 RC-3: the central must never run a synchronous git subprocess on a
 * request path. `resolveLocalWorkspaceAsync` derives the workspace id with
 * async `execFile` (hard timeout), serves repeats from a bounded,
 * stamp-validated cache, and keeps the loop responsive while a slow git is
 * in flight. A fake slow `git` on PATH (inside the worktree tmp/ folder)
 * proves the lag property; the synchronous API keeps its behaviour.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  clearDurableWorkspaceIdCache,
  computeDurableWorkspaceId,
  durableWorkspaceId,
  durableWorkspaceIdAsync,
  legacyPathWorkspaceId,
  resolveLocalWorkspace,
  resolveLocalWorkspaceAsync
} from "../dist/runtime/identity/workspace-id.js";
import { createLocalStore, createMcpServer, listConductorClaims } from "../dist/index.js";
import { prefetchConductorTrackActivityAsync, sessionOpenRequestAsync } from "../dist/runtime/mcp/handlers.js";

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
    `#!/bin/sh\nif [ -n "$FAKE_GIT_COUNT" ]; then printf x >> "$FAKE_GIT_COUNT"; fi\nsleep "\${FAKE_GIT_SLEEP:-0}"\nexec ${realGit} "$@"\n`,
    { mode: 0o755 });
  chmodSync(join(binDir, "git"), 0o755);
  const rootSha = execFileSync(realGit, ["-C", repo, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
  return { base, repo, binDir, countFile, realGit, expectedId: computeDurableWorkspaceId(rootSha, "") };
}

function gitCount(lab) {
  return existsSync(lab.countFile) ? readFileSync(lab.countFile, "utf8").length : 0;
}

async function withFakeGit(lab, sleepSeconds, fn) {
  const saved = {
    PATH: process.env.PATH,
    FAKE_GIT_SLEEP: process.env.FAKE_GIT_SLEEP,
    FAKE_GIT_COUNT: process.env.FAKE_GIT_COUNT
  };
  clearDurableWorkspaceIdCache();
  process.env.PATH = `${lab.binDir}:${saved.PATH ?? ""}`;
  process.env.FAKE_GIT_SLEEP = sleepSeconds;
  process.env.FAKE_GIT_COUNT = lab.countFile;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    clearDurableWorkspaceIdCache();
  }
}

async function probeLag(fn) {
  let last = Date.now();
  let maxGapMs = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
    ticks++;
  }, 10);
  try {
    const result = await fn();
    await new Promise((resolve) => setTimeout(resolve, 40));
    return { result, maxGapMs, ticks };
  } finally {
    clearInterval(timer);
  }
}

test("RC-3: async workspace resolution keeps the event loop responsive under a slow git", { timeout: 20_000 }, async () => {
  assert.equal(typeof resolveLocalWorkspaceAsync, "function", "resolveLocalWorkspaceAsync must exist");
  const lab = makeLab();
  try {
    const { result, maxGapMs, ticks } = await withFakeGit(lab, "0.35", () =>
      probeLag(() => resolveLocalWorkspaceAsync(lab.repo)));
    assert.equal(result.id, lab.expectedId);
    assert.equal(result.path, realpathSync(lab.repo));
    assert.equal(gitCount(lab), 3, "rev-list + rev-parse --git-dir + rev-parse --git-common-dir");
    assert.ok(ticks >= 3, `probe must tick while git is in flight (ticks=${ticks})`);
    assert.ok(maxGapMs < 150, `event loop frozen by synchronous git (maxGapMs=${maxGapMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: second async lookup hits the cache (0 new git invocations)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    await withFakeGit(lab, "0.02", async () => {
      const first = await resolveLocalWorkspaceAsync(lab.repo);
      assert.equal(first.id, lab.expectedId);
      assert.equal(gitCount(lab), 3);
      const second = await resolveLocalWorkspaceAsync(lab.repo);
      assert.equal(second.id, lab.expectedId);
      assert.equal(gitCount(lab), 3, "cached lookup must not spawn git again");
      // The synchronous API keeps its exact behaviour and value.
      assert.equal(durableWorkspaceId(lab.repo), lab.expectedId);
      assert.equal(resolveLocalWorkspace(lab.repo).id, lab.expectedId);
    });
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: async resolution honours a hard timeout and falls back without blocking", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const started = Date.now();
    const { result, maxGapMs } = await withFakeGit(lab, "3", () =>
      probeLag(() => resolveLocalWorkspaceAsync(lab.repo, undefined, { timeoutMs: 250 })));
    const elapsedMs = Date.now() - started;
    assert.equal(result.id, legacyPathWorkspaceId(realpathSync(lab.repo)),
      "a timed-out git derivation falls back to the legacy path id, like the sync API on failure");
    assert.ok(elapsedMs < 2_000, `hard timeout must bound the wait (elapsedMs=${elapsedMs})`);
    assert.ok(maxGapMs < 150, `event loop frozen during timed-out git (maxGapMs=${maxGapMs})`);
    assert.ok(gitCount(lab) >= 1, "the timed-out git invocation must have been attempted");
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: the cache invalidates when the root commit changes (orphan branch)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    clearDurableWorkspaceIdCache();
    const first = await durableWorkspaceIdAsync(lab.repo);
    assert.equal(first, lab.expectedId);
    const git = (...args) => execFileSync(lab.realGit,
      ["-c", "user.email=rc3@example.invalid", "-c", "user.name=RC3", ...args],
      { cwd: lab.repo, stdio: "ignore", timeout: 10_000 });
    git("checkout", "--orphan", "other");
    writeFileSync(join(lab.repo, "g.txt"), "y\n");
    git("add", "-A");
    git("commit", "-qm", "new-root");
    const newRoot = execFileSync(lab.realGit, ["-C", lab.repo, "rev-list", "--max-parents=0", "HEAD"], { encoding: "utf8" }).trim();
    const second = await durableWorkspaceIdAsync(lab.repo);
    assert.notEqual(second, first);
    assert.equal(second, computeDurableWorkspaceId(newRoot, ""));
  } finally {
    clearDurableWorkspaceIdCache();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: sync behaviour preserved (non-repo falls back, sync id unchanged)", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    clearDurableWorkspaceIdCache();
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
    clearDurableWorkspaceIdCache();
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: sessionOpenRequestAsync resolves the identity workspace without blocking", { timeout: 20_000 }, async () => {
  const lab = makeLab();
  try {
    const { result, maxGapMs } = await withFakeGit(lab, "0.35", () =>
      probeLag(() => sessionOpenRequestAsync(
        { instance: "codex:rc3:aaaaaaaaaaaa", host: "codex" },
        { workspaceRoot: lab.repo, instance: "codex:rc3:aaaaaaaaaaaa" })));
    assert.equal(result.workspace?.id, lab.expectedId);
    assert.equal(result.workspaceBinding?.id, lab.expectedId);
    assert.ok(maxGapMs < 150, `event loop frozen by synchronous git (maxGapMs=${maxGapMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});

test("RC-3: prefetch resolves the workspace id asynchronously for conductor launch", { timeout: 30_000 }, async () => {
  const lab = makeLab();
  try {
    const { result, maxGapMs } = await withFakeGit(lab, "0.35", () =>
      probeLag(() => prefetchConductorTrackActivityAsync({ workspacePath: lab.repo })));
    assert.equal(result?.workspaceId, lab.expectedId);
    assert.ok(maxGapMs < 150, `event loop frozen by synchronous git (maxGapMs=${maxGapMs})`);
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
    const { result, maxGapMs } = await withFakeGit(lab, "0.35", () =>
      probeLag(async () => {
        const claimed = await server.callTool("h2a_conductor_claim", { instance, workspacePath: lab.repo });
        assert.ok(!("error" in claimed), `unexpected error: ${JSON.stringify(claimed)}`);
        const read = await server.callTool("h2a_conductor", { workspacePath: lab.repo });
        assert.ok(!("error" in read), `unexpected error: ${JSON.stringify(read)}`);
        return read;
      }));
    assert.equal(result.workspaceId, lab.expectedId);
    const events = listConductorClaims(root);
    assert.ok(events.some((event) => event.type === "claim" && event.workspaceId === lab.expectedId && event.instance === instance),
      `claim must be recorded under the async-resolved id: ${JSON.stringify(events)}`);
    assert.ok(maxGapMs < 150, `event loop frozen by synchronous git (maxGapMs=${maxGapMs})`);
  } finally {
    rmSync(lab.base, { recursive: true, force: true });
  }
});
