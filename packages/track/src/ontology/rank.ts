import type { ItemId, ItemState, WorkLevel, WorkRank } from '../model/item.js'

export type RankRule = 'C1' | 'C2' | 'C2b' | 'C3' | 'C4' | 'C5' | 'C6' | 'C7' | 'C8'
export type RankBadge = 'projeté' | 'virtuel' | 'hérité' | 'saut hérité' | 'sans epic'
export type VirtualGroupId = 'virtual-unfiled' | `virtual-story:${ItemId}`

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
  if (parent?.role === 'workpackage') {
    throw new Error(`Rule C6 (leaf ${item.id} under workpackage) pending owner decision R1`)
  }
  throw new Error(`Unimplemented leaf rule for item ${item.id} (pending L1.2)`)
}
