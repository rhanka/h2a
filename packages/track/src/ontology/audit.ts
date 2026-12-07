import type { ItemId, Realization } from '../model/item.js'
import type { State } from '../state/fold.js'

export type OpenRealization = Extract<Realization, 'to-do' | 'in-progress'>

export interface CohortH1Entry {
  readonly id: ItemId
  readonly empty: boolean
  readonly cancelled: boolean
}

export interface CohortH3Entry {
  readonly id: ItemId
  readonly realization: Realization
}

export interface CohortH4Entry {
  readonly id: ItemId
  readonly realization: OpenRealization
}

export interface OntologyCohortAudit {
  readonly H1: readonly CohortH1Entry[]
  readonly H3: readonly CohortH3Entry[]
  readonly H4: readonly CohortH4Entry[]
}

const compareById = <T extends { readonly id: ItemId }>(a: T, b: T): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0

const isOpen = (r: Realization): r is OpenRealization => r === 'to-do' || r === 'in-progress'

/**
 * Pure, clock-free structural cohort audit (Lot L1.3: H1, H3, H4). Evaluates the whole
 * `State.items` map without splitting on `item.workspace`, returning ID-sorted cohorts.
 */
export function auditOntologyCohorts(state: Pick<State, 'items'>): OntologyCohortAudit {
  const childCounts = new Map<ItemId, number>()
  for (const item of state.items.values()) {
    if (item.parentId !== undefined && state.items.has(item.parentId)) {
      childCounts.set(item.parentId, (childCounts.get(item.parentId) ?? 0) + 1)
    }
  }
  const H1: CohortH1Entry[] = []
  const H3: CohortH3Entry[] = []
  const H4: CohortH4Entry[] = []
  for (const item of state.items.values()) {
    const children = childCounts.get(item.id) ?? 0
    if (item.role === 'stream') {
      const empty = children === 0
      const cancelled = item.realization === 'cancelled'
      if (empty || cancelled) H1.push({ id: item.id, empty, cancelled })
    } else if (item.role === 'workpackage') {
      if (children === 0) H3.push({ id: item.id, realization: item.realization })
    } else if (item.role === undefined && (item.level === undefined || item.level === 'task')) {
      const isRoot = item.parentId === undefined || !state.items.has(item.parentId)
      if (isRoot && isOpen(item.realization)) H4.push({ id: item.id, realization: item.realization })
    }
  }
  return { H1: H1.sort(compareById), H3: H3.sort(compareById), H4: H4.sort(compareById) }
}
