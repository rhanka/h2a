import type { ItemId, ItemState, WorkLevel, WorkRank } from '../model/item.js'

export type RankRule = 'C1' | 'C2' | 'C2b' | 'C3' | 'C4' | 'C5' | 'C6' | 'C7' | 'C8'
export type RankBadge = 'projeté' | 'virtuel' | 'hérité' | 'saut hérité' | 'sans epic'
export const VIRTUAL_UNFILED = 'virtual-unfiled' as const
export type VirtualGroupId = typeof VIRTUAL_UNFILED | `virtual-story:${ItemId}`

export interface RankContext {
  readonly items: ReadonlyMap<ItemId, ItemState>
  readonly childrenByParent?: ReadonlyMap<ItemId, ReadonlyArray<ItemState>>
}

export interface EffectiveRank {
  readonly rank: WorkRank
  readonly level: WorkLevel
  readonly rule: RankRule
  readonly badges: readonly RankBadge[]
  readonly virtualGroup?: VirtualGroupId
}

export const LEVEL_TO_RANK: Readonly<Record<WorkLevel, WorkRank>> = {
  epic: 0,
  feature: 1,
  'user-story': 2,
  task: 3,
}

export function buildRankContext(state: { readonly items: ReadonlyMap<ItemId, ItemState> }): RankContext {
  const childrenByParent = new Map<ItemId, ItemState[]>()
  for (const item of state.items.values()) {
    if (item.parentId === undefined) continue
    const list = childrenByParent.get(item.parentId)
    if (list !== undefined) list.push(item)
    else childrenByParent.set(item.parentId, [item])
  }
  return { items: state.items, childrenByParent }
}

function hasLeafChild(itemId: ItemId, ctx: RankContext): boolean {
  if (ctx.childrenByParent !== undefined) {
    return (ctx.childrenByParent.get(itemId) ?? []).some((c) => c.role === undefined)
  }
  for (const c of ctx.items.values()) {
    if (c.parentId === itemId && c.role === undefined) return true
  }
  return false
}

/**
 * Pure, clock-free read-only rank projection (Lot L1). Evaluates the whole folded workspace
 * `State.items` map without splitting on `item.workspace` so cross-workspace parent edges resolve.
 */
export function resolveEffectiveRank(item: ItemState, ctx: RankContext): EffectiveRank {
  if (item.level !== undefined) {
    return { rank: LEVEL_TO_RANK[item.level], level: item.level, rule: 'C8', badges: [] }
  }
  if (item.role === 'stream') {
    return { rank: 0, level: 'epic', rule: 'C1', badges: [] }
  }
  const parent = item.parentId !== undefined ? ctx.items.get(item.parentId) : undefined
  if (item.role === 'workpackage') {
    if (parent?.role === 'stream') {
      return { rank: 1, level: 'feature', rule: 'C2b', badges: [] }
    }
    if (parent?.role === 'workpackage') {
      throw new Error(`Rule C3 (nested workpackage ${item.id}) pending owner decision R3`)
    }
    throw new Error(`Rule C2 (root workpackage ${item.id}) pending owner decision R2`)
  }
  if (item.role === 'spec-phase') {
    return { rank: 2, level: 'user-story', rule: 'C4', badges: [] }
  }
  if (hasLeafChild(item.id, ctx)) {
    const badges: readonly RankBadge[] = parent?.role === 'workpackage' ? ['projeté'] : ['projeté', 'hérité']
    return { rank: 2, level: 'user-story', rule: 'C5', badges }
  }
  if (parent === undefined) {
    return { rank: 3, level: 'task', rule: 'C7', badges: ['hérité'], virtualGroup: VIRTUAL_UNFILED }
  }
  if (parent.role === 'stream') {
    return { rank: 2, level: 'user-story', rule: 'C7', badges: ['saut hérité'] }
  }
  if (parent.role === undefined || parent.role === 'spec-phase') {
    return { rank: 3, level: 'task', rule: 'C7', badges: [] }
  }
  throw new Error(`Rule C6 (leaf ${item.id} under workpackage) pending owner decision R1`)
}

/** Deterministic ID-sorted list of terminal root leaves routed to `virtual-unfiled` (C7). */
export function collectUnfiledIds(ctx: RankContext): ItemId[] {
  const indexed = ctx.childrenByParent !== undefined ? ctx : buildRankContext(ctx)
  const ids: ItemId[] = []
  for (const item of indexed.items.values()) {
    if (item.level !== undefined || item.role !== undefined) continue
    if (item.parentId !== undefined && indexed.items.has(item.parentId)) continue
    if (resolveEffectiveRank(item, indexed).virtualGroup === VIRTUAL_UNFILED) ids.push(item.id)
  }
  return ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}
