import { TrackReader, type ItemRole, type ItemState } from "@sentropic/track";

/**
 * Lot 4 (`H-LANE-TRACK-BIND`), increment 2 — pure read and attribution of the
 * Track binding behind a lane's `claimedItemId`.
 *
 * Authority boundary: `STP:63` binds `harness` alone, so this package (not
 * `harness`) is the one allowed to read a `.track` log, through the read-only
 * `TrackReader` surface. This module never writes to `.track/**`; the caller
 * resolves and passes the events path, and every refusal below is thrown
 * before anything is returned.
 *
 * A claimable item is an existing leaf (no item or decision child) that is not a `stream`,
 * carries a title of at least 12 trimmed characters, is not dropped, and
 * declares non-empty `scope.allowed` globs. "Dropped" is derived from
 * `realization` (`cancelled`/`rejected`) on the item and every ancestor —
 * deliberately NOT from `reader.report(...)`, whose `AWAITED > DROPPED`
 * precedence would let a cancelled item with an open awaited flag pass.
 *
 * The state is read directly via `TrackReader.foldedState()` — one `readAll()`
 * plus `fold`, with no report computation (no buckets, no baseline), so no
 * report precedence can leak into this verdict. Leaf means no child in either
 * folded collection: `state.items` or `state.decisions`.
 */

export type LaneTrackBinding = {
  claimedItemId: string;
  title: string;
  role: ItemRole | undefined;
  scopeGlobs: string[];
};

/** Minimum trimmed title length for a claimable item (spec bound: 11 refuses, 12 accepts). */
const MIN_TITLE_LENGTH = 12;

/** Realizations that make an item — or, by ancestry, its subtree — dropped. */
const DROPPED_REALIZATIONS: ReadonlySet<string> = new Set(["cancelled", "rejected"]);

function refused(reason: string): Error {
  return new Error(`lane track binding refused: ${reason}`);
}

/**
 * Resolve `claimedItemId` against the `.track` log at `eventsPath`.
 * Throws on the first violated condition; a returned binding is fully attributed.
 */
export function resolveLaneTrackBinding(
  eventsPath: string,
  claimedItemId: string,
): LaneTrackBinding {
  if (typeof claimedItemId !== "string" || claimedItemId.trim().length === 0) {
    throw refused("claimedItemId is required and must be non-blank");
  }
  const id = claimedItemId.trim();
  const reader = new TrackReader(eventsPath);
  const state = reader.foldedState();
  const items = state.items;

  const item = items.get(id);
  if (item === undefined) throw refused(`unknown claimedItemId ${id}`);
  if (item.role === "stream") throw refused(`item ${id} is a stream, not a claimable leaf`);
  const hasChild = [...state.items.values(), ...state.decisions.values()].some(
    (other) => other.parentId === item.id,
  );
  if (hasChild) {
    throw refused(`item ${id} is not a leaf (it has children)`);
  }
  if (item.title.trim().length < MIN_TITLE_LENGTH) {
    const trimmed = item.title.trim().length;
    throw refused(
      `item ${id} title must be at least ${MIN_TITLE_LENGTH} trimmed characters (got ${trimmed})`,
    );
  }
  assertNotDropped(items, item);
  return {
    claimedItemId: id,
    title: item.title,
    role: item.role,
    scopeGlobs: canonicalGlobs(item),
  };
}

/**
 * Fail closed when the item or any ancestor is `cancelled`/`rejected`.
 * A broken or cyclic `parentId` chain proves nothing, so it refuses too.
 */
function assertNotDropped(items: Map<string, ItemState>, item: ItemState): void {
  const seen = new Set<string>();
  let current: ItemState | undefined = item;
  while (current !== undefined) {
    if (seen.has(current.id)) throw refused(`item ${item.id} ancestry cycles at ${current.id}`);
    seen.add(current.id);
    if (DROPPED_REALIZATIONS.has(current.realization)) {
      const where = current.id === item.id ? "item" : `ancestor ${current.id} of item`;
      throw refused(`${where} ${current.id} is dropped (realization ${current.realization})`);
    }
    const parentId = current.parentId;
    if (parentId === undefined) break;
    current = items.get(parentId);
    if (current === undefined) {
      throw refused(`item ${item.id} ancestry is broken: unknown parent ${parentId}`);
    }
  }
}

/**
 * The item's declared `scope.allowed`, canonicalized the way the dispatch
 * journal records it (trim, dedupe, sort). A blank entry refuses outright:
 * silently dropping it would attribute a narrower scope than declared.
 */
function canonicalGlobs(item: ItemState): string[] {
  const allowed = item.scope?.allowed;
  if (allowed === undefined || allowed.length === 0) {
    throw refused(`item ${item.id} declares no scope.allowed globs`);
  }
  const globs = allowed.map((glob) => glob.trim());
  if (globs.some((glob) => glob.length === 0)) {
    throw refused(`item ${item.id} scope.allowed contains a blank glob`);
  }
  return [...new Set(globs)].sort();
}
