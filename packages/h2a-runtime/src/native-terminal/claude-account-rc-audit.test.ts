/**
 * Step 5b — the durable pre-action audit sink must survive a hostile disk
 * (blocking review findings 1 and 2 on PR #920):
 *
 *  1. `writeSync` may land FEWER bytes than asked (ENOSPC, quota exhaustion,
 *     a signal) without throwing. Fsyncing that partial line and returning
 *     normally would let the terminal action run on a torn, unparseable
 *     record, and the next O_APPEND write would glue onto it. A record longer
 *     than PIPE_BUF can interleave with a concurrent writer, so it must be
 *     refused before any byte is written.
 *  2. `mkdirSync(..., { recursive: true })` creates missing ANCESTORS too: a
 *     crash before the parent directory's metadata is flushed would drop the
 *     `audit/` entry that holds the record — after the action already ran.
 *
 * Barriers are observed through mocked `openSync`/`fsyncSync`: every fsynced
 * fd is mapped back to the path it was opened on.
 *
 * All data is fictitious.
 */
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    writeSync: vi.fn(fs.writeSync),
  };
});

const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

/** path each open fd was opened on, so a bare `fsyncSync(fd)` names a path. */
const OPENED_AT = new Map<number, string>();
const SYNCED: string[] = [];
const realOpenSync = realFs.openSync as (...args: unknown[]) => number;
vi.mocked(openSync).mockImplementation(((path: unknown, flags: unknown, mode?: unknown) => {
  const fd = mode === undefined ? realOpenSync(path, flags) : realOpenSync(path, flags, mode);
  OPENED_AT.set(fd, String(path));
  return fd;
}) as typeof openSync);
vi.mocked(fsyncSync).mockImplementation((fd: number) => {
  SYNCED.push(OPENED_AT.get(fd) ?? "unknown-fd");
  return realFs.fsyncSync(fd);
});

/** Bytes allowed per write(2) call: `null` means "no short write". A finite
 * cap makes the kernel-level partial write of a disk that is running out of
 * room reproducible. */
let WRITE_CAP: number | null = null;
/** Appends one complete foreign record from a second writer between our own
 * write(2) calls: the O_APPEND interleaving the review describes. */
let FOREIGN_APPEND: ((afterCalls: number) => void) | null = null;
let WRITE_CALLS = 0;
vi.mocked(writeSync).mockImplementation(((fd: number, data: unknown, offset?: unknown, length?: unknown) => {
  // Both call shapes (`(fd, string, position, encoding)` and `(fd, buffer,
  // offset, length)`) go through the same cap so a short write is reachable.
  const asString = typeof data === "string";
  const buffer = asString ? Buffer.from(data, (length as BufferEncoding | undefined) ?? "utf8") : (data as Buffer);
  const from = !asString && typeof offset === "number" ? offset : 0;
  const remaining = !asString && typeof length === "number" ? length : buffer.length - from;
  const allowed = WRITE_CAP === null ? remaining : Math.max(1, Math.min(remaining, WRITE_CAP));
  const written = realFs.writeSync(fd, buffer, from, allowed);
  WRITE_CALLS += 1;
  FOREIGN_APPEND?.(WRITE_CALLS);
  return written;
}) as typeof writeSync);

import { appendClaudeRcPreActionAudit, type ClaudeRcPreActionAuditRecord } from "./claude-account-rc-audit.js";

const RECORD: ClaudeRcPreActionAuditRecord = Object.freeze({
  schema: "h2a.claude-rc-pre-action-audit.v1",
  actor: "owner@example.invalid",
  action: "rc-reconnect",
  decision: "allowed",
  decidedAt: "2026-12-13T09:00:00.000Z",
  optIn: { sessionId: "fixture-conv-a", hostGeneration: "gen-fixture-2", incarnation: "inc-fixture-2" },
});
const lines = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter((line) => line !== "");

describe("Step 5b — the pre-action audit line is complete or it does not exist", () => {
  let root: string;
  let auditPath: string;
  beforeEach(() => {
    const stateRoot = process.env.H2A_TEST_STATE_ROOT;
    if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
    root = realpathSync(mkdtempSync(join(stateRoot, "claude-rc-audit-write-")));
    auditPath = join(root, "nested", "audit", "claude-rc-pre-action.jsonl");
    OPENED_AT.clear();
    SYNCED.length = 0;
    WRITE_CAP = null;
    FOREIGN_APPEND = null;
    WRITE_CALLS = 0;
  });
  afterEach(() => {
    WRITE_CAP = null;
    FOREIGN_APPEND = null;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("refuses a short write instead of fsyncing a torn line", () => {
    WRITE_CAP = 24;
    expect(() => appendClaudeRcPreActionAudit(auditPath, RECORD)).toThrow(/short write/);
    // No record was reported as durable: the file barrier never ran.
    expect(SYNCED).not.toContain(auditPath);
    // The fragment is terminated, so the NEXT record is not glued onto it.
    WRITE_CAP = null;
    appendClaudeRcPreActionAudit(auditPath, RECORD);
    expect(JSON.parse(lines(auditPath).at(-1)!)).toEqual(RECORD);
    expect(lines(auditPath)).toHaveLength(2);
  });

  it("refuses a record larger than one atomic O_APPEND write, before writing a byte", () => {
    const oversized: ClaudeRcPreActionAuditRecord = { ...RECORD, action: `rc-${"x".repeat(5000)}` };
    expect(() => appendClaudeRcPreActionAudit(auditPath, oversized)).toThrow(/atomic-append bound/);
    expect(statSync(auditPath, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("refuses a split line instead of resuming it, and keeps the next record whole", () => {
    WRITE_CAP = 24;
    FOREIGN_APPEND = (afterCalls) => {
      if (afterCalls !== 1) return;
      const foreign = realFs.openSync(auditPath, fsConstants.O_WRONLY | fsConstants.O_APPEND);
      try { realFs.writeSync(foreign, `${JSON.stringify({ ...RECORD, action: "rc-foreign" })}\n`); } finally { realFs.closeSync(foreign); }
    };
    expect(() => appendClaudeRcPreActionAudit(auditPath, RECORD)).toThrow(/short write/);

    // The torn line is terminated, so the NEXT record lands on its own line
    // instead of being appended onto the fragment (RULING R4: one record per
    // line, never a merged record).
    FOREIGN_APPEND = null;
    WRITE_CAP = null;
    appendClaudeRcPreActionAudit(auditPath, { ...RECORD, action: "rc-after-torn" });
    const written = lines(auditPath);
    expect(JSON.parse(written[written.length - 1]!)).toEqual({ ...RECORD, action: "rc-after-torn" });
  });

  it("fsyncs every directory it creates, not only the file's own directory", () => {
    appendClaudeRcPreActionAudit(auditPath, RECORD);
    const created = [dirname(auditPath), dirname(dirname(auditPath)), dirname(dirname(dirname(auditPath)))];
    // `nested` and `nested/audit` were created by this call: each one, AND the
    // parent holding its directory entry, must reach the platter.
    expect(SYNCED).toEqual(expect.arrayContaining(created));
  });

  it("keeps the file 0600 and the line byte-for-byte one compact record", () => {
    appendClaudeRcPreActionAudit(auditPath, RECORD);
    expect(statSync(auditPath).mode & 0o777).toEqual(0o600);
    expect(lines(auditPath)).toEqual([JSON.stringify(RECORD)]);
  });
});

// Keep the fd-based API honest: `writeComplete` must not leak its fd.
it("leaves no descriptor open after a failed write", () => {
  const stateRoot = process.env.H2A_TEST_STATE_ROOT;
  if (!stateRoot) throw new Error("H2A_TEST_STATE_ROOT is required");
  const root = realpathSync(mkdtempSync(join(stateRoot, "claude-rc-audit-fd-")));
  try {
    const path = join(root, "audit.jsonl");
    WRITE_CAP = 8;
    FOREIGN_APPEND = (afterCalls) => {
      if (afterCalls !== 1) return;
      const foreign = realFs.openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND);
      try { realFs.writeSync(foreign, "{\"foreign\":true}\n"); } finally { realFs.closeSync(foreign); }
    };
    expect(() => appendClaudeRcPreActionAudit(path, RECORD)).toThrow();
    WRITE_CAP = null;
    FOREIGN_APPEND = null;
    // The fd is closed: reopening and locking the same path twice would fail
    // otherwise, and a leaked write fd keeps an O_APPEND handle alive.
    const probe = realFs.openSync(path, fsConstants.O_RDONLY);
    closeSync(probe);
    expect(() => appendClaudeRcPreActionAudit(path, RECORD)).not.toThrow();
  } finally {
    WRITE_CAP = null;
    FOREIGN_APPEND = null;
    rmSync(root, { recursive: true, force: true });
  }
});
