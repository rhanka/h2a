import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { conductorFor, createLocalStore, writePresence } from "../dist/index.js";
import { deletePresence } from "../dist/runtime/local-files/presence.js";
import { captureLegacyClaimCutoff } from "../dist/runtime/governance/index.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { readProcessFrame } from "../dist/runtime/handover/proc-identity.js";
import { durableWorkspaceId } from "../dist/runtime/identity/workspace-id.js";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const FRAME = readProcessFrame();
const BOOT = FRAME.bootId ?? "0f0e0d0c-0b0a-4908-8706-050403020100";

/**
 * Fleet incident 20/12 (track 01MAB2WDXYPXT6QCXC22SJCDQX): upgrading the central
 * rc.8 -> rc.14 dropped every legacy seat. rc.8 predates the clone-scoping commit
 * (57c2087e0), so its journal rows are unversioned and carry gitCommonDir only
 * when the MCP claim path resolved a binding — the CLI claim/release verbs and
 * the MCP release verb never stamp it. rc.14's gitCommonDir-scoped election then
 * either refuses the resolution as claim-clone-ambiguous (read-only lookup) or
 * throws claim-clone-unknown inside foldActiveClaims, surfaced as
 * claim-journal-reconciliation-required. A pre-cutoff row predates clone
 * scoping, so its missing gitCommonDir must be treated as scope-wildcard, not as
 * a clone proof failure; post-cutoff rows keep the strict scoping.
 */

function fixture(t) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "legacy-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const mainRepo = join(dir, "main");
  const otherRepo = join(dir, "other");
  mkdirSync(join(dir, "home"), { mode: 0o700 });
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);
  execFileSync("git", ["init", "-q", otherRepo], { cwd: dir });
  fixtureCommit(otherRepo);

  const workspaceId = durableWorkspaceId(mainRepo);
  const gitCommonDir = join(mainRepo, ".git");
  const otherGitCommonDir = join(otherRepo, ".git");
  const store = createLocalStore({ root });
  const govDir = join(root, "governance");
  const file = join(govDir, "conductor-claims.jsonl");
  const startTime = observeProcess(process.pid).startTime;
  const nowIso = new Date().toISOString();
  const holder = { instance: "claude:h2a:3d8b4304c927", sessionId: "sess:old-1", attachmentId: "att-old-1" };
  const other = { instance: "claude:other:999999999999", sessionId: "sess:other-1", attachmentId: "att-other-1" };

  for (const who of [holder, other]) {
    store.registerInstance({
      id: who.instance, instance: who.instance, roles: ["AGENTS"], scopes: [workspaceId],
      capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: nowIso
    });
  }

  function seedRaw(row) {
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    const prev = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    writeFileSync(file, prev + JSON.stringify(row) + "\n");
  }

  // rc.8 MCP claim path: stamps gitCommonDir only when the binding resolved.
  function rc8McpClaim(who, at, withDir = true) {
    seedRaw({ type: "claim", workspaceId, instance: who.instance, at, ...(withDir ? { gitCommonDir } : {}) });
  }
  // rc.8 CLI `h2a conductor claim/release` and MCP release: never stamp gitCommonDir.
  function rc8BareClaim(who, at) {
    seedRaw({ type: "claim", workspaceId, instance: who.instance, at });
  }
  function rc8BareRelease(who, at) {
    seedRaw({ type: "release", workspaceId, instance: who.instance, at });
  }

  // Presence re-registration after the central restart: same perennial instance,
  // NEW sessionId and attachmentId.
  function livePresence(who, sessionId, attachmentId, checkout = mainRepo) {
    const ts = new Date().toISOString();
    writePresence(root, {
      instance: who.instance, host: who.instance.split(":")[0], sessionId,
      ...(attachmentId ? { attachmentId } : {}),
      state: "live", startedAt: ts, heartbeatAt: ts,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      pid: process.pid, startTime, bootId: BOOT, providerTransport: "central",
      workspace: { id: workspaceId, path: checkout, host: who.instance.split(":")[0], label: "fixture" }
    });
  }

  // Central restart: the old attachment's presence row is gone; the same
  // perennial instance re-registers under a NEW sessionId/attachmentId.
  function restartPresence(who, sessionId, attachmentId) {
    deletePresence(root, who.sessionId);
    who.sessionId = sessionId;
    who.attachmentId = attachmentId;
    livePresence(who, sessionId, attachmentId);
  }

  const electFull = () => conductorFor({ root, workspaceId, workspacePath: mainRepo, gitCommonDir });
  const electReadOnly = () => conductorFor({ root, workspaceId });

  return { dir, root, mainRepo, otherRepo, workspaceId, gitCommonDir, otherGitCommonDir, store, govDir, file,
    holder, other, seedRaw, rc8McpClaim, rc8BareClaim, rc8BareRelease, livePresence, restartPresence, electFull, electReadOnly };
}

test("restart: rc.8 MCP claim (with gitCommonDir) + dir-less rc.8 history rows elect legacy-claim after re-registration", (t) => {
  const f = fixture(t);
  // Fleet journal shape: an older claimant claimed and released through the
  // dir-less rc.8 CLI/release verbs, then the holder claimed via the MCP path.
  f.rc8BareClaim(f.other, "2026-12-20T12:00:00.000Z");
  f.rc8BareRelease(f.other, "2026-12-20T12:30:00.000Z");
  f.rc8McpClaim(f.holder, "2026-12-20T13:08:00.000Z", true);
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);

  captureLegacyClaimCutoff(f.root);

  // Central restart: the same instance re-registers with a new session/attachment.
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  for (const [label, elect] of [["full opts", f.electFull], ["read-only", f.electReadOnly]]) {
    const elected = elect();
    assert.equal(elected.conductor, f.holder.instance, `${label}: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.assurance, "legacy-claim", label);
    assert.equal(elected.providerVerified, false, label);
    assert.equal(elected.reason, undefined, label);
  }
});

test("restart: dir-less rc.8 claim (CLI verb / binding-less MCP claim) elects legacy-claim after re-registration", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);

  captureLegacyClaimCutoff(f.root);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  for (const [label, elect] of [["full opts", f.electFull], ["read-only", f.electReadOnly]]) {
    const elected = elect();
    assert.equal(elected.conductor, f.holder.instance, `${label}: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.assurance, "legacy-claim", label);
    assert.equal(elected.providerVerified, false, label);
    assert.equal(elected.reason, undefined, label);
  }
});

test("restart: dir-less rc.8 release cancels a dir-less rc.8 claim (fold must see both rows)", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.rc8BareRelease(f.holder, "2026-12-20T13:30:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  captureLegacyClaimCutoff(f.root);

  for (const [label, elect] of [["full opts", f.electFull], ["read-only", f.electReadOnly]]) {
    const elected = elect();
    assert.equal(elected.conductor, null, `${label}: released seat must not elect: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.reason, undefined, label);
    assert.equal(elected.standing.length, 0, label);
  }
});

test("security: post-cutoff dir-less unverified claim never elects (fail closed)", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);
  captureLegacyClaimCutoff(f.root);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");
  assert.equal(f.electFull().assurance, "legacy-claim");

  // Post-cutoff unversioned row (rc.8 rollback wrote one) -> journal rejected.
  f.rc8BareClaim(f.other, "2026-12-20T14:00:00.000Z");
  f.livePresence(f.other, "sess:other-2", "att-other-2");
  for (const [label, elect] of [["full opts", f.electFull], ["read-only", f.electReadOnly]]) {
    const elected = elect();
    assert.equal(elected.conductor, null, `${label}: post-cutoff unverified claim must not elect`);
    assert.equal(elected.reason, "claim-journal-reconciliation-required", label);
  }
});

test("security: a genuine clone (two live processes, verified claims on different git common dirs) stays ambiguous", (t) => {
  const f = fixture(t);
  // Two checkouts of the same repo identity would share workspaceId; here we
  // model the clone with a second git common dir under the same workspace id.
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);
  captureLegacyClaimCutoff(f.root);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");
  assert.equal(f.electFull().assurance, "legacy-claim");

  // Post-cutoff verified v1 claim stamped with a DIFFERENT git common dir
  // (a real second clone) must not elect in this clone's scope, and the
  // read-only lookup must keep refusing as claim-clone-ambiguous.
  const revision = (() => {
    const prev = readFileSync(f.file);
    return createHash("sha256").update(prev).digest("hex");
  })();
  f.seedRaw({
    version: 1, revision, decisionId: "11111111-1111-4111-8111-111111111111",
    type: "claim", workspaceId: f.workspaceId, gitCommonDir: f.otherGitCommonDir,
    instance: f.other.instance, at: "2026-12-20T14:00:00.000Z", sessionId: "sess:other-2"
  });
  f.livePresence(f.other, "sess:other-2", "att-other-2");

  const inScope = f.electFull();
  assert.equal(inScope.conductor, f.holder.instance, "legacy seat stays elected in its own clone scope");
  assert.equal(inScope.assurance, "legacy-claim");

  const readOnly = f.electReadOnly();
  assert.equal(readOnly.conductor, null, "read-only lookup over two clone dirs stays ambiguous");
  assert.equal(readOnly.reason, "claim-clone-ambiguous");
});
