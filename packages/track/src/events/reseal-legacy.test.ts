import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { idsOf } from '../cli/events-contains.js'
import { runCli, type CliIO } from '../cli/index.js'
import { fold } from '../state/fold.js'
import { canonicalize } from './canonical.js'
import { contentHashOf, eventIdentity, stripFrame } from './frame.js'
import { readHead } from './head.js'
import { resealEvents } from './reseal.js'
import { EventStore } from './store.js'
import type { EventCore, Sha256, TrackEvent } from './types.js'
import { validate } from './validate.js'

// Legacy DS repair — 12 persisted events (origin/main lines 1210-1221, 2026-06-19..21, by
// machine:claude-sonnet-4-6) carry NO top-level `id` at all: 11 without `prov`, 1 with
// `prov:{auth:'machine'}`. There is no `eventId`/`core.id` fallback — `contentHash` is the only
// durable identity. Pre-fix `resealEvents` keyed its duplicate map by `e.id`, so every id-less
// event collapsed under the single Map key `undefined` and the second distinct core refused as
// `duplicate-event-id undefined (…)`. These fixtures rebuild both legacy generations with honest
// content hashes (hash domain = core without `id`) plus the DS fork (main tip vs orphan branch
// off an earlier prefix) and pin that reseal re-chains ONLY the envelope (`seq`/`prevHash`).

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'track-reseal-legacy-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function logPath(label: string): string {
  const p = join(dir, label, '.track', 'events.jsonl')
  mkdirSync(dirname(p), { recursive: true })
  return p
}

/** Hash a core that may legitimately omit `id` (the runtime shape `readAll` yields for legacy logs). */
function hashCore(core: Record<string, unknown>): Sha256 {
  return contentHashOf(core as unknown as EventCore)
}

/** A normally-identified persisted event (current generation). */
function framed(
  core: Record<string, unknown> & { id: string },
  frame: { seq: number; prevHash: Sha256 | null },
): TrackEvent {
  return { ...core, seq: frame.seq, prevHash: frame.prevHash, contentHash: hashCore(core) } as unknown as TrackEvent
}

/** A legacy persisted event with NO `id` key at all. `prov` splits the two DS generations. */
function legacyFramed(
  core: Record<string, unknown>,
  frame: { seq: number; prevHash: Sha256 | null },
): TrackEvent {
  const event = { ...core, seq: frame.seq, prevHash: frame.prevHash, contentHash: hashCore(core) }
  expect(Object.hasOwn(event, 'id')).toBe(false)
  return event as unknown as TrackEvent
}

function writeLog(path: string, events: ReadonlyArray<TrackEvent>): void {
  writeFileSync(path, events.map((e) => canonicalize(e)).join('\n') + '\n', 'utf8')
}

/** Canonical core bytes (frame-free) — the unit reseal must preserve byte-for-byte. */
function coreBytes(events: ReadonlyArray<TrackEvent>): string[] {
  return events.map((e) => canonicalize(stripFrame(e))).sort()
}

function cliIO(cwd: string): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { cwd, out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }
}

describe('reseal — legacy id-less events (two generations)', () => {
  it('keeps two distinct id-less events distinct instead of collapsing them under undefined', () => {
    const first = framed(
      {
        id: 'evt-normal-1',
        type: 'item.created',
        aggregate: 'item',
        aggregateId: 'item-P',
        at: '2026-06-19T10:00:00.000Z',
        by: 'human:fabien.antoine@m4x.org',
        payload: { kind: 'feature', title: 'P1', workspace: 'w' },
        prov: { auth: 'local-user', proposed: false, transport: 'cli' },
      },
      { seq: 1, prevHash: null },
    )
    // Generation A — no `id`, no `prov` (11 of the 12 DS legacy events).
    const legacyA = legacyFramed(
      {
        aggregate: 'item',
        aggregateId: 'item-L1',
        at: '2026-06-19T10:46:14.000Z',
        by: 'machine:claude-sonnet-4-6',
        payload: { kind: 'feature', title: 'L1', workspace: 'w' },
        type: 'item.created',
      },
      { seq: 1, prevHash: first.contentHash },
    )
    // Generation B — no `id`, WITH `prov:{auth:'machine'}` (DS line 1220).
    const legacyB = legacyFramed(
      {
        aggregate: 'item',
        aggregateId: 'item-L2',
        at: '2026-06-19T22:14:55.714Z',
        by: 'machine:claude-sonnet-4-6',
        payload: { kind: 'chore', title: 'L2', workspace: 'w' },
        prov: { auth: 'machine', proposed: false, transport: 'cli' },
        type: 'item.created',
      },
      { seq: 1, prevHash: legacyA.contentHash },
    )
    expect(legacyA.contentHash).not.toBe(legacyB.contentHash)
    expect(eventIdentity(legacyA)).toBe(legacyA.contentHash)
    expect(eventIdentity(legacyB)).toBe(legacyB.contentHash)
    expect(eventIdentity(first)).toBe('evt-normal-1')

    const before = [first, legacyA, legacyB]
    const { events: out, result } = resealEvents(before)
    // Already correctly chained ⇒ a no-op re-frame, but crucially NOT a duplicate-undefined refusal.
    expect(result).toEqual({ events: 3, resealed: 0, deduplicated: 0 })
    expect(coreBytes(out)).toEqual(coreBytes(before))
    // No `id` is minted into a legacy core — reseal touches only the envelope.
    expect(Object.hasOwn(out[1]!, 'id')).toBe(false)
    expect(Object.hasOwn(out[2]!, 'id')).toBe(false)
    expect(validate(out, { streamLength: out.length, lastContentHash: legacyB.contentHash }).ok).toBe(true)
  })

  it('collapses an exact duplicate id-less line but still refuses a forged duplicate real id', () => {
    const legacy = legacyFramed(
      {
        aggregate: 'item',
        aggregateId: 'item-L1',
        at: '2026-06-19T10:46:14.000Z',
        by: 'machine:claude-sonnet-4-6',
        payload: { kind: 'feature', title: 'L1', workspace: 'w' },
        type: 'item.created',
      },
      { seq: 1, prevHash: null },
    )
    const dup = resealEvents([legacy, legacy])
    expect(dup.result).toEqual({ events: 1, resealed: 0, deduplicated: 1 })
    expect(dup.events).toHaveLength(1)

    const original = framed(
      {
        id: 'evt-shared',
        type: 'item.created',
        aggregate: 'item',
        aggregateId: 'item-E',
        at: '2026-06-19T10:00:00.000Z',
        by: 'tester',
        payload: { kind: 'feature', title: 'E1', workspace: 'w' },
      },
      { seq: 1, prevHash: null },
    )
    const forgedCore = {
      id: 'evt-shared',
      type: 'item.created',
      aggregate: 'item',
      aggregateId: 'item-E',
      at: '2026-06-19T10:00:00.000Z',
      by: 'tester',
      payload: { kind: 'bug', title: 'E1-forged', workspace: 'w' },
    }
    const forged = framed(forgedCore, { seq: 1, prevHash: null })
    expect(forged.contentHash).not.toBe(original.contentHash)
    expect(() => resealEvents([original, forged])).toThrow(/duplicate-event-id evt-shared/)
  })

  it('merges a forked chain whose common prefix holds legacy events (DS 1436 fork shape)', () => {
    // Common prefix P: one current event + both legacy generations (the DS prefix up to line 1436).
    const p1 = framed(
      {
        id: 'evt-p1',
        type: 'item.created',
        aggregate: 'item',
        aggregateId: 'item-P',
        at: '2026-06-09T00:23:26.050Z',
        by: 'human:fabien.antoine@m4x.org',
        payload: { kind: 'feature', title: 'P1', workspace: 'w' },
        prov: { auth: 'local-user', proposed: false, transport: 'cli' },
      },
      { seq: 1, prevHash: null },
    )
    const pLegacyA = legacyFramed(
      {
        aggregate: 'item',
        aggregateId: 'item-L1',
        at: '2026-06-19T10:46:14.000Z',
        by: 'machine:claude-sonnet-4-6',
        payload: { kind: 'feature', title: 'L1', workspace: 'w' },
        type: 'item.created',
      },
      { seq: 1, prevHash: p1.contentHash },
    )
    const pLegacyB = legacyFramed(
      {
        aggregate: 'item',
        aggregateId: 'item-L2',
        at: '2026-06-19T22:14:55.714Z',
        by: 'machine:claude-sonnet-4-6',
        payload: { kind: 'chore', title: 'L2', workspace: 'w' },
        prov: { auth: 'machine', proposed: false, transport: 'cli' },
        type: 'item.created',
      },
      { seq: 1, prevHash: pLegacyA.contentHash },
    )
    const prefix = [p1, pLegacyA, pLegacyB]
    const forkHash = pLegacyB.contentHash
    // Main suffix (DS lines 1437..1713 stand-in) and orphan suffix BOTH chain from the fork point.
    const mainEvent = framed(
      {
        id: 'evt-main-1',
        type: 'item.created',
        aggregate: 'item',
        aggregateId: 'item-M',
        at: '2026-11-07T00:26:48.150Z',
        by: 'human:fabien.antoine@m4x.org',
        payload: { kind: 'feature', title: 'M1', workspace: 'w' },
        prov: { auth: 'local-user', proposed: false, transport: 'cli' },
      },
      { seq: 1, prevHash: forkHash },
    )
    const orphan1 = framed(
      {
        id: 'evt-orphan-1',
        type: 'item.created',
        aggregate: 'item',
        aggregateId: 'item-O',
        at: '2026-11-12T02:20:40.097Z',
        by: 'human:fabien.antoine@m4x.org',
        payload: { kind: 'feature', title: 'O1', workspace: 'streams' },
        prov: { auth: 'local-user', proposed: false, transport: 'cli' },
      },
      { seq: 1, prevHash: forkHash },
    )
    const orphan2 = framed(
      {
        id: 'evt-orphan-2',
        type: 'realization.transition',
        aggregate: 'item',
        aggregateId: 'item-O',
        at: '2026-11-12T02:22:33.946Z',
        by: 'human:fabien.antoine@m4x.org',
        payload: { to: 'in-progress' },
        prov: { auth: 'local-user', proposed: false, transport: 'cli' },
      },
      { seq: 2, prevHash: orphan1.contentHash },
    )
    // Union = prefix + main suffix + orphan suffix (orphan line 1 still points at the fork hash).
    const union = [...prefix, mainEvent, orphan1, orphan2]
    expect(validate(union).ok).toBe(false)

    const mainPath = logPath('main')
    writeLog(mainPath, [...prefix, mainEvent])
    const orphanPath = logPath('orphan-branch')
    writeLog(orphanPath, [...prefix, orphan1, orphan2])
    const unionPath = logPath('union')
    writeLog(unionPath, union)
    const coresBefore = coreBytes(new EventStore(unionPath).readAll())

    const { io, out } = cliIO(dirname(dirname(unionPath)))
    expect(runCli(['reseal'], io)).toBe(0)
    // Only the orphan seam frame moves (prevHash fork -> main tip); disjoint aggregates keep `seq`.
    expect(out.join('')).toBe('resealed 6 events (1 frames updated, 0 duplicates collapsed)\n')

    const after = new EventStore(unionPath).readAll()
    expect(after).toHaveLength(6)
    expect(validate(after, readHead(unionPath)).ok).toBe(true)
    expect(coreBytes(after)).toEqual(coresBefore)
    expect(after[4]!.prevHash).toBe(mainEvent.contentHash)
    expect(fold(after).items.has('item-O')).toBe(true)

    // Containment distinguishes every legacy event (no single `undefined` set entry).
    expect(idsOf(unionPath).size).toBe(6)
    const contains = cliIO(dir)
    expect(runCli(['events-contains', '--base', mainPath, '--candidate', unionPath], contains.io)).toBe(0)
    expect(runCli(['events-contains', '--base', orphanPath, '--candidate', unionPath], contains.io)).toBe(0)

    // Dropping ONE legacy event is a detectable loss, named by its content hash.
    const droppedPath = logPath('dropped')
    writeLog(droppedPath, after.filter((_, i) => i !== 1))
    const loss = cliIO(dir)
    expect(runCli(['events-contains', '--base', unionPath, '--candidate', droppedPath], loss.io)).toBe(1)
    expect(loss.out.join('')).toContain(pLegacyA.contentHash)
    expect(readFileSync(unionPath, 'utf8')).toBeTruthy()
  })
})
