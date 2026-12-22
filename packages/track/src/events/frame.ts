import { computeHash } from './canonical.js'
import type { EventCore, Sha256, TrackEvent } from './types.js'

/**
 * contentHash domain = the `EventCore` (the event minus its integrity frame
 * `{seq, prevHash, contentHash}`), faithful to h2a `journal.ts` `stripFrame()`.
 * canonicalize() drops `undefined` keys and sorts keys, so an absent `cmdId`/`cmd`
 * does not change the hash.
 */
export function contentHashOf(core: EventCore): Sha256 {
  return computeHash(core) as Sha256
}

/**
 * Durable identity of a persisted event for dedup/containment: the ULID `id` when present,
 * otherwise the `contentHash`. Legacy logs carry events with NO top-level `id` at all (and no
 * `eventId`/`core.id` either — e.g. DS origin/main lines 1210-1221), whose honestly-computed
 * `contentHash` is the only stable identity. Keying by the raw `id` would collapse every such
 * event under the single key `undefined`; keying by this derived identity keeps distinct cores
 * distinct while an exact duplicate line (same core, same hash) still collapses. The fallback is
 * derived at read time only — reseal never mints it into a core, so cores stay byte-identical.
 */
export function eventIdentity(event: Pick<TrackEvent, 'contentHash'> & { id?: unknown }): string {
  return typeof event.id === 'string' && event.id.length > 0 ? event.id : event.contentHash
}

/** Recover the hash domain from a persisted event (drops the integrity frame). */
export function stripFrame(event: TrackEvent): EventCore {
  const { seq: _seq, prevHash: _prevHash, contentHash: _contentHash, ...core } = event
  void _seq
  void _prevHash
  void _contentHash
  return core
}
