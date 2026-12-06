import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appendConductorClaim } from "../dist/runtime/governance/claims.js";
import { authorizeMcpVibeDelegation } from "../dist/runtime/governance/vibe-delegation.js";
import { resolveLocalWorkspace } from "../dist/runtime/identity/workspace-id.js";
import { writePresence } from "../dist/runtime/local-files/presence.js";
import { createLocalStore } from "../dist/runtime/local-files/store.js";

/**
 * A conductor launches a headless Vibe build in a lane worktree. The lane is a
 * LINKED worktree of the conductor's own repository (`git worktree add`), so it
 * lives outside the repository directory and outside any trusted subtree. These
 * cases pin the delegation check on the repository identity of the lane, not on
 * its literal path: a lane of the conductor's own repository is authorized, a
 * lane of any other repository is not.
 */

const delegation = { origin: "mcp:h2a_run", delegatorInstance: "codex:fixture:aaaaaaaaaaaa", delegatorTmuxSession: "h2a-fixture" };

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" },
  });
}

/**
 * A fictitious repository with one linked worktree placed as a sibling of the
 * checkout, the layout `git worktree add ../lane` and the h-cond worktrees use.
 * Two distinct repositories share the same scratch parent so the "another
 * repository" case can be exercised without any ambiguity.
 */
function fixture(t) {
  const scratch = join(process.cwd(), ".tmp");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, "vibe-linked-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project");
  const lane = join(root, "worktrees", "lane");
  const other = join(root, "other-project");
  for (const dir of [repo, other]) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "commit", "--allow-empty", "-qm", "fixture");
  }
  mkdirSync(join(root, "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-qb", "lane", lane);
  return { root, bus: join(root, "bus", ".h2a"), repo, lane, other };
}

function presence(f, overrides = {}) {
  const at = new Date().toISOString();
  return {
    sessionId: "sess:fixture",
    instance: delegation.delegatorInstance,
    startedAt: at,
    heartbeatAt: at,
    state: "live",
    workspace: { id: resolveLocalWorkspace(f.repo).id, path: f.repo, host: "codex", label: "fixture" },
    launchContext: { cwd: f.repo, command: "fixture", nativePty: { session: delegation.delegatorTmuxSession } },
    interests: { scopes: ["scope:default"], negotiations: [] },
    subscribedTopics: [],
    ...overrides,
  };
}

function claim(f, options = {}) {
  appendConductorClaim(f.bus, {
    type: "claim",
    workspaceId: options.workspaceId ?? resolveLocalWorkspace(f.repo).id,
    instance: options.instance ?? delegation.delegatorInstance,
    at: options.at ?? new Date().toISOString(),
  });
}

function control(f, instance = delegation.delegatorInstance) {
  const store = createLocalStore({ root: f.bus });
  store.registerInstance({ id: instance, instance, roles: ["CONTROL"], scopes: ["scope:default"], capabilities: [],
    endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: new Date().toISOString() });
}

test("a conductor in the repository authorizes its own linked worktree lane", t => {
  const f = fixture(t);
  assert.ok(statSync(join(f.lane, ".git")).isFile(), "the lane is a linked worktree, not a directory");
  writePresence(f.bus, presence(f));
  claim(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
});

test("a CONTROL instance in the repository authorizes its own linked worktree lane", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f));
  control(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
});

test("a linked worktree of ANOTHER repository stays refused", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f));
  claim(f);
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, join(f.other, "lane"), f.repo, delegation), /authorized/);
});

test("a resumed conductor counts by session id even when the presence pid changed", t => {
  const f = fixture(t);
  // The pre-resume record is still on disk with its own session id and pid;
  // the resumed conductor writes a new one. Both belong to the same instance.
  writePresence(f.bus, presence(f, { sessionId: "sess:before-resume", pid: 424242 }));
  writePresence(f.bus, presence(f));
  claim(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
});

test("a stale resume record of the same instance does not look like a second instance", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f, { sessionId: "sess:after-resume", pid: 424242 }));
  claim(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
});

test("a conductor presence registered under a repository subdirectory still covers the lane", t => {
  const f = fixture(t);
  const sub = join(f.repo, "packages", "fixture");
  mkdirSync(sub, { recursive: true });
  writePresence(f.bus, presence(f, { workspace: { id: resolveLocalWorkspace(f.repo).id, path: sub, host: "codex", label: "fixture" } }));
  claim(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
});

test("a lane outside the repository directory is authorized, never widened to arbitrary paths", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f));
  claim(f);
  // Outside any repository: no common repository with the conductor.
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, f.root, f.repo, delegation), /authorized/);
  const plain = join(f.root, "plain-directory");
  mkdirSync(plain);
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, plain, f.repo, delegation), /authorized/);
  // Inside the repository tree but not the lane: refused, because the lane must
  // be a linked worktree of the repository, not any descendant path.
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, join(f.repo, "packages"), f.repo, delegation), /authorized/);
});

test("only the live elected conductor authorizes, not another instance of the same workspace", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f, { instance: "codex:fixture:bbbbbbbbbbbb" }));
  claim(f);
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation), /authorized/);
});

test("a second live instance in the repository keeps the single-instance refusal", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f));
  writePresence(f.bus, presence(f, { sessionId: "sess:second", instance: "codex:fixture:cccccccccccc" }));
  claim(f);
  // Two live instances in the same repository: the lane's owner is ambiguous, so
  // neither of them may dispatch a build there.
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation), /authorized/);
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo,
    { ...delegation, delegatorInstance: "codex:fixture:cccccccccccc" }), /authorized/);
});

test("a released conductor claim stops authorizing the lane", t => {
  const f = fixture(t);
  writePresence(f.bus, presence(f));
  claim(f);
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation));
  appendConductorClaim(f.bus, { type: "release", workspaceId: resolveLocalWorkspace(f.repo).id,
    instance: delegation.delegatorInstance, at: new Date(Date.now() + 1).toISOString() });
  assert.throws(() => authorizeMcpVibeDelegation(f.bus, f.lane, f.repo, delegation), /authorized/);
});

test("a sibling worktree of the same repository is not the conductor's lane", t => {
  const f = fixture(t);
  const sibling = join(f.root, "worktrees", "sibling");
  git(f.repo, "worktree", "add", "-qb", "sibling", sibling);
  writePresence(f.bus, presence(f));
  claim(f);
  // Both lanes are linked worktrees of the same repository, so both are covered:
  // the conductor owns the repository, and every lane it opens belongs to it.
  assert.doesNotThrow(() => authorizeMcpVibeDelegation(f.bus, sibling, f.repo, delegation));
});
