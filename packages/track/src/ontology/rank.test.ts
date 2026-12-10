import { describe, expect, it } from 'vitest'

import { WORK_LEVELS, type ItemState, type WorkLevel, type WorkRank } from '../model/index.js'
import {
  VIRTUAL_UNFILED,
  buildRankContext,
  collectUnfiledIds,
  resolveEffectiveRank,
  type RankContext,
} from './rank.js'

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

function ctxOf(...items: ItemState[]): RankContext {
  return { items: new Map(items.map((i) => [i.id, i])) }
}

describe('resolveEffectiveRank — L1.1 settled rules (C8, C1, C2b, C4)', () => {
  it('maps explicit item.level via C8 to ranks 0..3 with no badges (overrides role)', () => {
    const cases: Array<[WorkLevel, WorkRank]> = [
      ['epic', 0],
      ['feature', 1],
      ['user-story', 2],
      ['task', 3],
    ]
    expect(WORK_LEVELS).toEqual(['epic', 'feature', 'user-story', 'task'])
    for (const [level, rank] of cases) {
      const item = makeItem(`L-${rank}`, { level, role: 'workpackage' })
      expect(resolveEffectiveRank(item, ctxOf(item))).toEqual({
        rank,
        level,
        rule: 'C8',
        badges: [],
      })
    }
  })

  it('maps stream -> C1 (0 epic, []) and spec-phase -> C4 (2 user-story, [])', () => {
    const stream = makeItem('S-1', { role: 'stream' })
    const wp = makeItem('WP-1', { role: 'workpackage', parentId: stream.id })
    const phase = makeItem('SP-1', { role: 'spec-phase', parentId: wp.id })
    const ctx = ctxOf(stream, wp, phase)
    expect(resolveEffectiveRank(stream, ctx)).toEqual({
      rank: 0,
      level: 'epic',
      rule: 'C1',
      badges: [],
    })
    expect(resolveEffectiveRank(phase, ctx)).toEqual({
      rank: 2,
      level: 'user-story',
      rule: 'C4',
      badges: [],
    })
  })

  it('maps workpackage under stream via C2b (1 feature, []), including cross-workspace parents', () => {
    const stream = makeItem('S-1', { role: 'stream', workspace: 'ws-a' })
    const wp = makeItem('WP-1', { role: 'workpackage', parentId: stream.id, workspace: 'ws-b' })
    expect(resolveEffectiveRank(wp, ctxOf(stream, wp))).toEqual({
      rank: 1,
      level: 'feature',
      rule: 'C2b',
      badges: [],
    })
  })

  it('throws on pending rules C2 (root WP), C3 (nested WP), and C6 (leaf under WP)', () => {
    const rootWp = makeItem('WP-1', { role: 'workpackage' })
    const nestedWp = makeItem('WP-2', { role: 'workpackage', parentId: rootWp.id })
    const leaf = makeItem('L-1', { parentId: rootWp.id })
    const ctx = ctxOf(rootWp, nestedWp, leaf)
    expect(() => resolveEffectiveRank(rootWp, ctx)).toThrow(/C2/)
    expect(() => resolveEffectiveRank(nestedWp, ctx)).toThrow(/C3/)
    expect(() => resolveEffectiveRank(leaf, ctx)).toThrow(/C6/)
  })
})

describe('resolveEffectiveRank — L1.2 settled rules (C5, C7) and unfiled', () => {
  it('maps leaf owning leaf via C5 (projeté under WP, projeté+hérité otherwise)', () => {
    const wp = makeItem('WP-1', { role: 'workpackage' })
    const wpParent = makeItem('L-1', { parentId: wp.id })
    const wpChild = makeItem('L-2', { parentId: wpParent.id })
    const rootParent = makeItem('L-3')
    const rootChild = makeItem('L-4', { parentId: rootParent.id })
    const ctx = buildRankContext({ items: ctxOf(wp, wpParent, wpChild, rootParent, rootChild).items })
    expect(resolveEffectiveRank(wpParent, ctx)).toEqual({
      rank: 2,
      level: 'user-story',
      rule: 'C5',
      badges: ['projeté'],
    })
    expect(resolveEffectiveRank(rootParent, ctx)).toEqual({
      rank: 2,
      level: 'user-story',
      rule: 'C5',
      badges: ['projeté', 'hérité'],
    })
  })

  it('maps terminal root leaf via C7 to virtual-unfiled and collects sorted unfiled IDs', () => {
    const wp = makeItem('WP-1', { role: 'workpackage' })
    const rB = makeItem('L-B')
    const rA = makeItem('L-A', { realization: 'done' })
    const rParent = makeItem('L-P')
    const rSub = makeItem('L-S', { parentId: rParent.id })
    const ctx = buildRankContext({ items: ctxOf(wp, rB, rA, rParent, rSub).items })
    expect(resolveEffectiveRank(rA, ctx)).toEqual({
      rank: 3,
      level: 'task',
      rule: 'C7',
      badges: ['hérité'],
      virtualGroup: VIRTUAL_UNFILED,
    })
    expect(collectUnfiledIds(ctx)).toEqual(['L-A', 'L-B'])
  })

  it('maps stream-leaf via C7 (2 user-story, saut hérité, no virtual node) invariant to reopening', () => {
    const s = makeItem('S-1', { role: 'stream' })
    const doneLeaf = makeItem('L-1', { parentId: s.id, realization: 'done' })
    const reopenedLeaf = makeItem('L-1', {
      parentId: s.id,
      realization: 'in-progress',
      reopenings: [{ from: 'done', motive: 'regression-observed', reason: 'recheck', at: '2026-01-01T00:00:00Z', by: 'owner' }],
    })
    const expected = { rank: 2, level: 'user-story', rule: 'C7', badges: ['saut hérité'] }
    expect(resolveEffectiveRank(doneLeaf, ctxOf(s, doneLeaf))).toEqual(expected)
    expect(resolveEffectiveRank(reopenedLeaf, ctxOf(s, reopenedLeaf))).toEqual(expected)
  })

  it('maps leaf under leaf or spec-phase via C7 to 3 task with no badges', () => {
    const wp = makeItem('WP-1', { role: 'workpackage' })
    const phase = makeItem('SP-1', { role: 'spec-phase', parentId: wp.id })
    const underPhase = makeItem('L-1', { parentId: phase.id })
    const leafParent = makeItem('L-2', { parentId: wp.id })
    const underLeaf = makeItem('L-3', { parentId: leafParent.id })
    const ctx = ctxOf(wp, phase, underPhase, leafParent, underLeaf)
    expect(resolveEffectiveRank(underPhase, ctx)).toEqual({ rank: 3, level: 'task', rule: 'C7', badges: [] })
    expect(resolveEffectiveRank(underLeaf, ctx)).toEqual({ rank: 3, level: 'task', rule: 'C7', badges: [] })
  })

  it('matches synthetic partial engram shape: 7 C1 + 41 C2b (0 badges) + 30 C7 saut hérité', () => {
    const items: ItemState[] = []
    for (let i = 1; i <= 7; i++) items.push(makeItem(`S-${i}`, { role: 'stream' }))
    for (let i = 1; i <= 41; i++) items.push(makeItem(`WP-${i}`, { role: 'workpackage', parentId: `S-${((i - 1) % 7) + 1}` }))
    for (let i = 1; i <= 30; i++) items.push(makeItem(`SL-${i}`, { parentId: `S-${((i - 1) % 7) + 1}`, realization: 'done' }))
    const ctx = buildRankContext({ items: ctxOf(...items).items })
    const res = items.map((it) => resolveEffectiveRank(it, ctx))
    expect(res.filter((r) => r.rule === 'C1')).toHaveLength(7)
    const c2b = res.filter((r) => r.rule === 'C2b')
    expect(c2b).toHaveLength(41)
    expect(c2b.every((r) => r.badges.length === 0)).toBe(true)
    const c7 = res.filter((r) => r.rule === 'C7')
    expect(c7).toHaveLength(30)
    expect(c7.every((r) => r.rank === 2 && r.badges[0] === 'saut hérité' && r.virtualGroup === undefined)).toBe(true)
    expect(collectUnfiledIds(ctx)).toEqual([])
  })
})
