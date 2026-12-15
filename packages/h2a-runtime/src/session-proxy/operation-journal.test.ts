/**
 * Lot 3 (RULING session-proxy R11-R13, §7) — durable operation journal and
 * lifecycle locking.
 *
 * RED contract: one durable reconciliation operation per logical session
 * (PREFLIGHT → PREPARED → STOPPING → RESUMING → VERIFYING → COMMITTED, plus
 * FAILED). The lifecycle lock is acquired before any transition and held by
 * the operation incarnation; a second apply on the same session refuses with
 * `operation_in_progress`, a holder from a previous incarnation refuses with
 * `stale_incarnation`, and a crash at any transition leaves a journaled
 * nonterminal operation that recovery reports precisely instead of blindly
 * launching a replacement. Journal and locking only: no relaunch, no input
 * to any live session. Fictitious data only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  advanceOperation,
  beginOperation,
  loadOperation,
  operationLockPath,
  recoverOperation,
  releaseOperationLock,
  takeOverOperation,
  type BeginOperationRequest,
  type OperationState,
} from "./operation-journal.js";

const NOW = 1_700_000_000_000;
const SESSION = "sess-fictitious-1";
const INCARNATION = "inc-1";
const DEAD: (pid: number) => boolean = () => false;
const ALIVE: (pid: number) => boolean = () => true;

let tick = 0;
const at = (): number => NOW + (tick += 1) * 1_000;

const beginReq = (over: Partial<BeginOperationRequest> = {}): BeginOperationRequest => ({
  sessionId: SESSION,
  operationId: "op-1",
  requestId: "req-1",
  kind: "apply",
  incarnation: INCARNATION,
  ...over,
});

describe("Lot 3 — durable operation journal", () => {
  let dir: string;
  let journal: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-operation-journal-"));
    journal = join(dir, "session-proxy-journal.json");
    tick = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const advanceTo = (token: string, states: OperationState[], incarnation = INCARNATION) => {
    let current = loadOperation(journal, SESSION);
    expect(current.ok).toBe(true);
    for (const toState of states) {
      if (!current.ok || !current.operation) throw new Error("operation missing");
      const next = advanceOperation(journal, {
        sessionId: SESSION,
        operationId: current.operation.operationId,
        incarnation,
        lockToken: token,
        expectedRevision: current.operation.revision,
        toState,
      }, at());
      expect(next.ok).toBe(true);
      current = loadOperation(journal, SESSION);
    }
    if (!current.ok || !current.operation) throw new Error("operation missing");
    return current.operation;
  };

  it("persists the operation in PREFLIGHT before anything stops, owner-only, and holds the lock", () => {
    const begun = beginOperation(journal, beginReq(), at());
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    expect(begun.lockToken).not.toBe("");
    expect(begun.operation).toMatchObject({
      operationId: "op-1",
      sessionId: SESSION,
      incarnation: INCARNATION,
      kind: "apply",
      requestId: "req-1",
      state: "PREFLIGHT",
      revision: 1,
      failureReason: null,
      history: [{ state: "PREFLIGHT", at: NOW + 1_000 }],
    });
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: begun.operation });
    expect(statSync(journal).mode & 0o777).toBe(0o600);
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(true);
  });

  it("walks PREFLIGHT → COMMITTED with a revision per transition, then releases the lock", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    const committed = advanceTo(begun.lockToken, ["PREPARED", "STOPPING", "RESUMING", "VERIFYING", "COMMITTED"]);
    expect(committed.state).toBe("COMMITTED");
    expect(committed.revision).toBe(6);
    expect(committed.history.map((h) => h.state)).toEqual(
      ["PREFLIGHT", "PREPARED", "STOPPING", "RESUMING", "VERIFYING", "COMMITTED"]);
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
    expect(recoverOperation(journal, SESSION)).toMatchObject({ status: "committed" });
  });

  it("refuses malformed requests and persists nothing", () => {
    for (const over of [
      { sessionId: "../escape" }, { sessionId: "has space" }, { sessionId: "" },
      { operationId: "" }, { requestId: "a/b" }, { incarnation: "" },
      { kind: "plan" as never },
    ]) {
      expect(beginOperation(journal, beginReq(over), at())).toMatchObject({ ok: false, reason: "invalid_request" });
    }
    expect(existsSync(journal)).toBe(false);
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: null });
    expect(recoverOperation(journal, SESSION)).toEqual({ status: "none", operation: null });
  });
});

describe("Lot 3 — concurrent apply (mandatory)", () => {
  let dir: string;
  let journal: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-operation-journal-"));
    journal = join(dir, "session-proxy-journal.json");
    tick = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses a second apply on the same session while the first is active; the first is untouched", () => {
    const first = beginOperation(journal, beginReq(), at());
    if (!first.ok) throw new Error("begin refused");
    const second = beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at());
    expect(second).toMatchObject({ ok: false, reason: "operation_in_progress" });
    if (!second.ok) expect(second.operation).toMatchObject({ operationId: "op-1", state: "PREFLIGHT", revision: 1 });
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: first.operation });
  });

  it("refuses a transition from a caller that does not hold the lifecycle lock", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    const forged = advanceOperation(journal, {
      sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
      lockToken: "not-the-holder-token", expectedRevision: 1, toState: "PREPARED",
    }, at());
    expect(forged).toMatchObject({ ok: false, reason: "lock_not_held" });
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: begun.operation });
  });

  it("locks per session: another session proceeds while the first operation is active", () => {
    const first = beginOperation(journal, beginReq(), at());
    const other = beginOperation(
      journal, beginReq({ sessionId: "sess-fictitious-2", operationId: "op-9" }), at());
    expect(first.ok && other.ok).toBe(true);
    if (!other.ok) return;
    expect(loadOperation(journal, "sess-fictitious-2")).toEqual({ ok: true, operation: other.operation });
  });

  it("accepts a fresh operation on the same session once the previous one committed", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    let op = begun.operation;
    for (const toState of ["PREPARED", "STOPPING", "RESUMING", "VERIFYING", "COMMITTED"] as OperationState[]) {
      const next = advanceOperation(journal, {
        sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
        lockToken: begun.lockToken, expectedRevision: op.revision, toState,
      }, at());
      if (!next.ok) throw new Error("advance refused");
      op = next.operation;
    }
    const again = beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at());
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.operation).toMatchObject({ operationId: "op-2", state: "PREFLIGHT", revision: 1 });
  });

  it("replaying begin for a committed operationId is idempotent and changes nothing", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    let op = begun.operation;
    for (const toState of ["PREPARED", "STOPPING", "RESUMING", "VERIFYING", "COMMITTED"] as OperationState[]) {
      const next = advanceOperation(journal, {
        sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
        lockToken: begun.lockToken, expectedRevision: op.revision, toState,
      }, at());
      if (!next.ok) throw new Error("advance refused");
      op = next.operation;
    }
    const replay = beginOperation(journal, beginReq(), at());
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.operation).toEqual(op);
      expect(replay.lockToken).toBe("");
    }
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
  });
});

describe("Lot 3 — stale incarnation and invalid transitions (mandatory)", () => {
  let dir: string;
  let journal: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-operation-journal-"));
    journal = join(dir, "session-proxy-journal.json");
    tick = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const tryAdvance = (over: object) => advanceOperation(journal, {
    sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
    lockToken: "", expectedRevision: 1, toState: "PREPARED" as OperationState, ...over,
  }, at());

  it("refuses a transition from the previous process incarnation and persists nothing", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    const stale = tryAdvance({ lockToken: begun.lockToken, incarnation: "inc-0" });
    expect(stale).toMatchObject({ ok: false, reason: "stale_incarnation" });
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: begun.operation });
    // The current incarnation holder is unaffected by the stale attempt.
    expect(tryAdvance({ lockToken: begun.lockToken })).toMatchObject({ ok: true });
  });

  it("refuses a transition against an old revision (optimistic concurrency)", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    const moved = tryAdvance({ lockToken: begun.lockToken });
    if (!moved.ok) throw new Error("advance refused");
    const stale = tryAdvance({ lockToken: begun.lockToken, expectedRevision: 1 });
    expect(stale).toMatchObject({ ok: false, reason: "stale_session_revision" });
    expect(loadOperation(journal, SESSION)).toMatchObject({
      ok: true, operation: { state: "PREPARED", revision: 2 },
    });
  });

  it("refuses skipped and backwards transitions; FAILED needs a reason and is terminal", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    expect(tryAdvance({ lockToken: begun.lockToken, toState: "STOPPING" }))
      .toMatchObject({ ok: false, reason: "invalid_transition" });
    expect(tryAdvance({ lockToken: begun.lockToken, toState: "FAILED" }))
      .toMatchObject({ ok: false, reason: "invalid_request" });
    const failed = tryAdvance({
      lockToken: begun.lockToken, toState: "FAILED", failureReason: "preflight-refused-fictitious",
    });
    expect(failed).toMatchObject({ ok: true, operation: { state: "FAILED", failureReason: "preflight-refused-fictitious" } });
    if (!failed.ok) return;
    expect(recoverOperation(journal, SESSION)).toMatchObject({ status: "failed" });
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
    expect(tryAdvance({ lockToken: begun.lockToken, expectedRevision: failed.operation.revision, toState: "PREPARED" }))
      .toMatchObject({ ok: false, reason: "invalid_transition" });
  });

  it("refuses transitions for an unknown operation", () => {
    expect(tryAdvance({ lockToken: "x", operationId: "op-unknown" }))
      .toMatchObject({ ok: false, reason: "operation_not_found" });
  });
});

describe("Lot 3 — crash recovery (mandatory)", () => {
  let dir: string;
  let journal: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-operation-journal-"));
    journal = join(dir, "session-proxy-journal.json");
    tick = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Begin and move to STOPPING, then drop the handle: the holder crashed. */
  const crashAtStopping = () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    let op = begun.operation;
    for (const toState of ["PREPARED", "STOPPING"] as OperationState[]) {
      const next = advanceOperation(journal, {
        sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
        lockToken: begun.lockToken, expectedRevision: op.revision, toState,
      }, at());
      if (!next.ok) throw new Error("advance refused");
      op = next.operation;
    }
    return { crashed: op, token: begun.lockToken };
  };

  it("reports a crashed holder precisely and never disturbs a live one", () => {
    const { crashed } = crashAtStopping();
    expect(recoverOperation(journal, SESSION, { pidAlive: ALIVE })).toMatchObject({
      status: "in_progress", operation: { operationId: "op-1", state: "STOPPING", revision: 3 },
    });
    expect(recoverOperation(journal, SESSION, { pidAlive: DEAD })).toMatchObject({
      status: "recoverable", staleIncarnation: false,
      operation: { operationId: "op-1", state: "STOPPING", revision: 3 },
    });
    expect(recoverOperation(journal, SESSION, { incarnation: "inc-0", pidAlive: DEAD })).toMatchObject({
      status: "recoverable", staleIncarnation: true,
    });
    // A fresh apply stays refused: recovery is explicit, never a blind relaunch.
    expect(beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at()))
      .toMatchObject({ ok: false, reason: "operation_in_progress" });
    expect(loadOperation(journal, SESSION)).toEqual({ ok: true, operation: crashed });
  });

  it("takeover requires the current incarnation and revision, then resumes from the journaled state", () => {
    const { crashed, token } = crashAtStopping();
    expect(takeOverOperation(journal, SESSION, {
      incarnation: INCARNATION, expectedRevision: 1, now: at(), pidAlive: DEAD,
    })).toMatchObject({ ok: false, reason: "stale_session_revision" });
    expect(takeOverOperation(journal, SESSION, {
      incarnation: "inc-0", expectedRevision: crashed.revision, now: at(), pidAlive: DEAD,
    })).toMatchObject({ ok: false, reason: "stale_incarnation" });
    expect(takeOverOperation(journal, SESSION, {
      incarnation: INCARNATION, expectedRevision: crashed.revision, now: at(), pidAlive: ALIVE,
    })).toMatchObject({ ok: false, reason: "operation_in_progress" });

    const taken = takeOverOperation(journal, SESSION, {
      incarnation: INCARNATION, expectedRevision: crashed.revision, now: at(), pidAlive: DEAD,
    });
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    // Takeover changes only the holder: no state was advanced for us.
    expect(taken.operation).toEqual(crashed);
    expect(taken.lockToken).not.toBe(token);
    const failed = advanceOperation(journal, {
      sessionId: SESSION, operationId: "op-1", incarnation: INCARNATION,
      lockToken: taken.lockToken, expectedRevision: crashed.revision,
      toState: "FAILED", failureReason: "holder-crashed-at-stopping",
    }, at());
    expect(failed).toMatchObject({ ok: true, operation: { state: "FAILED", revision: 4 } });
    expect(recoverOperation(journal, SESSION, { pidAlive: DEAD })).toMatchObject({ status: "failed" });
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
  });

  it("takeover with the lock file lost still requires the journaled revision", () => {
    const { crashed } = crashAtStopping();
    rmSync(operationLockPath(journal, SESSION));
    expect(beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at()))
      .toMatchObject({ ok: false, reason: "operation_in_progress" });
    const taken = takeOverOperation(journal, SESSION, {
      incarnation: INCARNATION, expectedRevision: crashed.revision, now: at(), pidAlive: DEAD,
    });
    expect(taken.ok).toBe(true);
  });

  it("an unreadable lock token fails closed: takeover refused, recovery does not claim the orphan", () => {
    crashAtStopping();
    writeFileSync(operationLockPath(journal, SESSION), "not-a-token");
    expect(recoverOperation(journal, SESSION, { pidAlive: DEAD })).toMatchObject({ status: "in_progress" });
    expect(takeOverOperation(journal, SESSION, {
      incarnation: INCARNATION, expectedRevision: 3, now: at(), pidAlive: DEAD,
    })).toMatchObject({ ok: false, reason: "operation_in_progress" });
  });

  it("a corrupt journal fails closed on load, recovery and begin, and leaves no lock behind", () => {
    crashAtStopping();
    rmSync(operationLockPath(journal, SESSION));
    writeFileSync(journal, "{not-json");
    expect(loadOperation(journal, SESSION)).toEqual({ ok: false, reason: "journal_corrupt", operation: null });
    expect(recoverOperation(journal, SESSION, { pidAlive: DEAD }))
      .toEqual({ status: "journal_corrupt", operation: null });
    expect(beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at()))
      .toMatchObject({ ok: false, reason: "journal_corrupt" });
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
  });

  it("only the holder releases the lock; releasing does not erase the active journaled operation", () => {
    const begun = beginOperation(journal, beginReq(), at());
    if (!begun.ok) throw new Error("begin refused");
    expect(releaseOperationLock(journal, { sessionId: SESSION, operationId: "op-1", lockToken: "bogus" }))
      .toEqual({ ok: false, reason: "lock_not_held" });
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(true);
    expect(releaseOperationLock(journal, { sessionId: SESSION, operationId: "op-1", lockToken: begun.lockToken }))
      .toEqual({ ok: true });
    expect(existsSync(operationLockPath(journal, SESSION))).toBe(false);
    expect(beginOperation(journal, beginReq({ operationId: "op-2", requestId: "req-2" }), at()))
      .toMatchObject({ ok: false, reason: "operation_in_progress" });
  });
});
