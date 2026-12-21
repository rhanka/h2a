import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join, resolve } from "node:path";

import {
  projectCatalogueRow,
  nativeCatalogueSid,
  setSessionExcluded,
  clearSessionExcluded,
  readShareAllowlist,
  resolveShareAllowlistFilePath,
  setShareOptIn,
  clearShareOptIn,
  isShareOptedIn,
  readShareOptInTuple,
  revokeAllShareOptIns,
  runRemoteControlVerbAsync,
  validateAgainstAllowlist,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  checkClaudeRcOptInEligibility,
  runClaudeRcTerminalAction
} from "../../h2a-runtime/dist/native-terminal/claude-account-rc-observe.js";
import { appendClaudeRcPreActionAudit } from "../../h2a-runtime/dist/native-terminal/claude-account-rc-audit.js";
import { observeLocks } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";

// RA-1 (BRIEF §5, r3b deltas): default-deny opt-in bound to the exact
// (sid, hostGeneration, incarnation) triple, exclusions still deny, catalogue
// rows and term.* carry generation/incarnation, mismatches answer
// `stale-incarnation`. The r3b owner decision removes the isolation clause:
// there is no `isolationArgvSha256` in an entry and no `refused-not-sandboxed`.

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "ra1-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  return { base, root, configHome, env, options: { root, configDir: configHome, env } };
}

function cleanup(fx) {
  rmSync(fx.base, { recursive: true, force: true });
}

test("RA-1 opt-in: default-deny, exact triple match, exclusions still deny", () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-ra1-optin");
    const triple = { sid, hostGeneration: "gen-1", incarnation: "inc-1" };

    // Default-deny: with no allowlist file at all, nothing is shared.
    const emptyRead = readShareAllowlist(fx.options);
    assert.equal(emptyRead.ok, true);
    assert.deepEqual(emptyRead.file.entries, []);
    assert.equal(isShareOptedIn(emptyRead.file, triple), false);

    // Opt-in creates a 0600 entry with exactly the documented fields.
    const opted = setShareOptIn({ ...triple, ...fx.options, now: () => Date.parse("2026-12-06T10:00:00.000Z") });
    assert.equal(opted.ok, true);
    assert.equal(opted.entry.sid, sid);
    assert.equal(opted.entry.hostGeneration, "gen-1");
    assert.equal(opted.entry.incarnation, "inc-1");
    assert.equal(opted.entry.optedInAt, "2026-12-06T10:00:00.000Z");
    assert.equal("isolationArgvSha256" in opted.entry, false, "r3b: no isolation hash in an opt-in entry");

    const allowlistPath = resolveShareAllowlistFilePath(fx.options);
    assert.equal(statSync(allowlistPath).mode & 0o777, 0o600);
    assert.equal(statSync(join(fx.configHome, "remote-control")).mode & 0o777, 0o700);

    const stored = JSON.parse(readFileSync(allowlistPath, "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.entries.length, 1);
    assert.deepEqual(Object.keys(stored.entries[0]).sort(), [
      "hostGeneration",
      "incarnation",
      "optedInAt",
      "shareRevision",
      "sid"
    ]);

    // Exact triple matches; the same sid under a new incarnation or a new host
    // generation does not (a restarted CLI, an exited PTY, a restarted host).
    const read = readShareAllowlist(fx.options);
    assert.equal(isShareOptedIn(read.file, triple), true);
    assert.equal(isShareOptedIn(read.file, { ...triple, incarnation: "inc-2" }), false);
    assert.equal(isShareOptedIn(read.file, { ...triple, hostGeneration: "gen-2" }), false);

    // Mismatch answers `stale-incarnation`; match is allowed.
    assert.deepEqual(validateAgainstAllowlist(read.file, triple), { allowed: true });
    assert.deepEqual(validateAgainstAllowlist(read.file, { ...triple, incarnation: "inc-2" }), {
      allowed: false,
      reason: "stale-incarnation"
    });
    assert.deepEqual(validateAgainstAllowlist(read.file, { ...triple, hostGeneration: "gen-2" }), {
      allowed: false,
      reason: "stale-incarnation"
    });

    // Exclusions stay a deny: an excluded sid cannot be opted in.
    writeCatalogueIdsIndex([sid], fx.options);
    const excluded = setSessionExcluded(sid, fx.options);
    assert.equal(excluded.ok, true);
    const refused = setShareOptIn({ ...triple, ...fx.options });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "excluded");

    // `opt-in` mode is the default and an unavailable allowlist fails closed.
    writeFileSync(allowlistPath, "{ not json", { mode: 0o600 });
    const corrupt = readShareAllowlist(fx.options);
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.reason, "share-allowlist-unavailable");
    const closed = validateAgainstAllowlist(null, triple);
    assert.deepEqual(closed, { allowed: false, reason: "share-allowlist-unavailable" });

    // revokeAll wipes every entry (used by `down` / `kill`).
    writeFileSync(allowlistPath, JSON.stringify({ version: 1, entries: [opted.entry] }), { mode: 0o600 });
    const revokedAll = revokeAllShareOptIns(fx.options);
    assert.equal(revokedAll.ok, true);
    assert.equal(readShareAllowlist(fx.options).file.entries.length, 0);

    // Individual revoke removes the entry and is reported (lift the exclusion
    // recorded above first: exclusions stay a deny).
    assert.equal(clearSessionExcluded(sid, fx.options).ok, true);
    const reOpted = setShareOptIn({ ...triple, ...fx.options });
    assert.equal(reOpted.ok, true);
    assert.equal(reOpted.replaced, false);
    const cleared = clearShareOptIn(triple.sid, fx.options);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, true);
    assert.equal(isShareOptedIn(readShareAllowlist(fx.options).file, triple), false);
  } finally {
    cleanup(fx);
  }
});

test("RA-1 wire: catalogue rows carry generation and incarnation", () => {
  const row = projectCatalogueRow(
    {
      sessionId: nativeCatalogueSid("h2a-ra1-wire"),
      instance: "claude:ra1-wire:abcdef123456",
      host: "claude",
      name: "session-ra1-wire",
      startedAt: "2026-12-06T10:00:00.000Z",
      heartbeatAt: "2026-12-06T10:00:30.000Z",
      state: "live",
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      workStatus: "working"
    },
    { hostKind: "native", operable: true, generation: "gen-9", incarnation: "inc-9" }
  );
  assert.equal(row.generation, "gen-9");
  assert.equal(row.incarnation, "inc-9");
  // Absent generation/incarnation stays absent: no fabricated value on a row
  // the host never reported.
  const bare = projectCatalogueRow(
    {
      sessionId: nativeCatalogueSid("h2a-ra1-bare"),
      instance: "claude:ra1-bare:abcdef123456",
      startedAt: "2026-12-06T10:00:00.000Z",
      heartbeatAt: "2026-12-06T10:00:30.000Z",
      state: "live",
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: []
    },
    { hostKind: "native", operable: true }
  );
  assert.equal("generation" in bare, false);
  assert.equal("incarnation" in bare, false);
});

test("R5 eligibility bridges H2A-RA opt-in store with live session and enforces CONTROL anti-grant", async () => {
  const fx = makeFixture();
  try {
    const sessionId = "h2a-ra-step4-fixture";
    const sid = nativeCatalogueSid(sessionId);
    const liveSession = {
      sessionId,
      hostGeneration: "gen-fixture-1",
      incarnation: "inc-fixture-1",
      host: "fixture-host-1",
      workspace: "/fixture/workspace"
    };

    // Missing opt-in refuses with zero terminal actions.
    assert.equal(readShareOptInTuple({ ...fx.options, sessionId }), null);
    let spyCalls = 0;
    assert.deepEqual(
      runClaudeRcTerminalAction({
        readOptIn: () => readShareOptInTuple({ ...fx.options, sessionId }),
        readLiveSession: () => liveSession,
        terminalAction: () => {
          spyCalls += 1;
          return "should-not-run";
        }
      }),
      { ok: false, reason: "not_opted_in" }
    );
    assert.equal(spyCalls, 0);

    // Non-interactive CONTROL path cannot grant or restore an opt-in.
    const controlOn = await runRemoteControlVerbAsync("on", {
      ...fx.options,
      session: sid,
      isInteractive: false,
      confirm: "on",
      readNativeInventory: async () => ({
        complete: true,
        sessions: [
          {
            id: sessionId,
            generation: liveSession.hostGeneration,
            incarnation: liveSession.incarnation,
            pid: 4242,
            status: "running",
            latestSeq: 1,
            exit: null,
            stopSignal: null,
            controlled: false,
            socketPath: join(fx.base, "native.sock")
          }
        ]
      })
    });
    assert.equal(controlOn.ok, false);
    assert.equal(controlOn.reason, "terminal-gate");
    assert.equal(readShareOptInTuple({ ...fx.options, sessionId }), null);

    // Owner-authorized opt-in produces an eligible match on exact tuple.
    const opted = setShareOptIn({
      sid,
      hostGeneration: liveSession.hostGeneration,
      incarnation: liveSession.incarnation,
      ...fx.options
    });
    assert.equal(opted.ok, true);
    assert.deepEqual(
      checkClaudeRcOptInEligibility({
        optIn: readShareOptInTuple({ ...fx.options, sessionId }),
        liveSession
      }),
      {
        eligible: true,
        optIn: {
          sessionId,
          hostGeneration: liveSession.hostGeneration,
          incarnation: liveSession.incarnation
        },
        session: liveSession
      }
    );

    // Operation 1 runs; after revocation on disk, Operation 2 is stopped.
    const auditPath = join(fx.base, "audit", "claude-rc-pre-action.jsonl");
    const op1 = runClaudeRcTerminalAction({
      readOptIn: () => readShareOptInTuple({ ...fx.options, sessionId }),
      readLiveSession: () => liveSession,
      terminalAction: () => {
        spyCalls += 1;
        return "op1-ok";
      },
      audit: {
        actor: "owner@example.invalid",
        action: "rc-reconnect",
        now: () => Date.parse("2026-12-13T09:00:00.000Z"),
        write: (record) => appendClaudeRcPreActionAudit(auditPath, record)
      }
    });
    assert.equal(op1.ok, true);
    assert.equal(spyCalls, 1);
    assert.deepEqual(
      JSON.parse(readFileSync(auditPath, "utf8").trimEnd()),
      {
        schema: "h2a.claude-rc-pre-action-audit.v1",
        actor: "owner@example.invalid",
        action: "rc-reconnect",
        decision: "allowed",
        decidedAt: "2026-12-13T09:00:00.000Z",
        optIn: {
          sessionId,
          hostGeneration: liveSession.hostGeneration,
          incarnation: liveSession.incarnation
        }
      }
    );

    assert.equal(clearShareOptIn(sid, fx.options).ok, true);
    const op2 = runClaudeRcTerminalAction({
      readOptIn: () => readShareOptInTuple({ ...fx.options, sessionId }),
      readLiveSession: () => liveSession,
      terminalAction: () => {
        spyCalls += 1;
        return "op2-should-not-run";
      }
    });
    assert.deepEqual(op2, { ok: false, reason: "not_opted_in" });
    assert.equal(spyCalls, 1);
  } finally {
    cleanup(fx);
  }
});

test("R5 opt-in tuple read takes the shared .exclusions.lock", () => {
  const fx = makeFixture();
  try {
    const sessionId = "h2a-ra-step5-fixture";
    const sid = nativeCatalogueSid(sessionId);
    const opted = setShareOptIn({
      sid,
      hostGeneration: "gen-fixture-5",
      incarnation: "inc-fixture-5",
      ...fx.options
    });
    assert.equal(opted.ok, true);

    // The (exclusions, allowlist) pair must be read as one critical section:
    // a concurrent clearShareOptIn / setSessionExcluded commits only under the
    // same lock, never between the two reads.
    const events = [];
    const tuple = observeLocks(
      (event) => events.push(`${event.lock}:${event.event}`),
      () => readShareOptInTuple({ ...fx.options, sessionId })
    );
    assert.deepEqual(tuple, {
      sessionId,
      hostGeneration: "gen-fixture-5",
      incarnation: "inc-fixture-5"
    });
    assert.deepEqual(events, ["remote-control:acquired", "remote-control:released"]);

    // An absent opt-in is read under the same lock and still answers null.
    const absentEvents = [];
    const absent = observeLocks(
      (event) => absentEvents.push(`${event.lock}:${event.event}`),
      () => readShareOptInTuple({ ...fx.options, sessionId: "h2a-ra-step5-absent" })
    );
    assert.equal(absent, null);
    assert.deepEqual(absentEvents, ["remote-control:acquired", "remote-control:released"]);
  } finally {
    cleanup(fx);
  }
});
