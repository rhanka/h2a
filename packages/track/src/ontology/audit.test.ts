import { describe, expect, it } from 'vitest'

import type { ItemState } from '../model/index.js'
import { auditOntologyCohorts } from './audit.js'

function makeItem(id: string, over: Partial<ItemState> = {}): ItemState {
  return {
    id,
    kind: 'feature',
    title: `T-${id}`,
    workspace: 'ws-a',
    specStatus: 'to-specify',
    realization: 'to-do',
    disposition: { orientation: 'required', commitment: 'required' },
    ...over,
  }
}

function stateOf(items: ItemState[]): { items: Map<string, ItemState> } {
  return { items: new Map(items.map((i) => [i.id, i])) }
}

describe('auditOntologyCohorts — L1.3 structural cohorts (H1, H3, H4)', () => {
  it('flags H1 (empty or cancelled streams), respecting cross-workspace children', () => {
    const sEmpty = makeItem('S-3', { role: 'stream', realization: 'to-do' })
    const sCancelledEmpty = makeItem('S-1', { role: 'stream', realization: 'cancelled' })
    const sCancelledChild = makeItem('S-2', { role: 'stream', realization: 'cancelled' })
    const sActive = makeItem('S-4', { role: 'stream', workspace: 'ws-a' })
    const childA = makeItem('L-1', { parentId: sCancelledChild.id })
    const childCrossWs = makeItem('WP-1', { role: 'workpackage', parentId: sActive.id, workspace: 'ws-b' })
    const res = auditOntologyCohorts(stateOf([sEmpty, sCancelledEmpty, sCancelledChild, sActive, childA, childCrossWs]))
    expect(res.H1).toEqual([
      { id: 'S-1', empty: true, cancelled: true },
      { id: 'S-2', empty: false, cancelled: true },
      { id: 'S-3', empty: true, cancelled: false },
    ])
  })

  it('flags H3 (all childless WPs, open or closed, root or nested) and excludes parents', () => {
    const wpParent = makeItem('WP-1', { role: 'workpackage', workspace: 'ws-a' })
    const wpNestedEmpty = makeItem('WP-2', { role: 'workpackage', parentId: wpParent.id, realization: 'to-do', workspace: 'ws-b' })
    const wpClosedEmpty = makeItem('WP-3', { role: 'workpackage', realization: 'cancelled' })
    const wpDoneEmpty = makeItem('WP-0', { role: 'workpackage', realization: 'done' })
    const res = auditOntologyCohorts(stateOf([wpParent, wpNestedEmpty, wpClosedEmpty, wpDoneEmpty]))
    expect(res.H3).toEqual([
      { id: 'WP-0', realization: 'done' },
      { id: 'WP-2', realization: 'to-do' },
      { id: 'WP-3', realization: 'cancelled' },
    ])
  })

  it('flags H4 (open root leaves only) and excludes closed, non-root, and explicit epic roots', () => {
    const wp = makeItem('WP-1', { role: 'workpackage' })
    const openTodo = makeItem('L-B', { realization: 'to-do' })
    const openProg = makeItem('L-A', { realization: 'in-progress' })
    const closedDone = makeItem('L-C', { realization: 'done' })
    const closedCancel = makeItem('L-D', { realization: 'cancelled' })
    const closedReject = makeItem('L-E', { realization: 'rejected' })
    const childLeaf = makeItem('L-F', { parentId: wp.id, realization: 'to-do' })
    const epicRoot = makeItem('E-1', { level: 'epic', realization: 'to-do' })
    const res = auditOntologyCohorts(
      stateOf([wp, openTodo, openProg, closedDone, closedCancel, closedReject, childLeaf, epicRoot]),
    )
    expect(res.H4).toEqual([
      { id: 'L-A', realization: 'in-progress' },
      { id: 'L-B', realization: 'to-do' },
    ])
  })

  it('is strictly invariant to Map insertion order and never depends on wall clock', () => {
    const items = [
      makeItem('S-2', { role: 'stream' }),
      makeItem('S-1', { role: 'stream', realization: 'cancelled' }),
      makeItem('WP-2', { role: 'workpackage', realization: 'done' }),
      makeItem('WP-1', { role: 'workpackage' }),
      makeItem('L-2', { realization: 'in-progress' }),
      makeItem('L-1', { realization: 'to-do' }),
    ]
    const forward = auditOntologyCohorts(stateOf(items))
    const reversed = auditOntologyCohorts(stateOf([...items].reverse()))
    expect(forward).toEqual(reversed)
    expect(forward.H1.map((e) => e.id)).toEqual(['S-1', 'S-2'])
    expect(forward.H3.map((e) => e.id)).toEqual(['WP-1', 'WP-2'])
    expect(forward.H4.map((e) => e.id)).toEqual(['L-1', 'L-2'])
  })
})
