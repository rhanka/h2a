import { describe, expect, it } from 'vitest'

import { WORK_LEVELS, type ItemState, type WorkLevel, type WorkRank } from '../model/index.js'
import { resolveEffectiveRank, type RankContext } from './rank.js'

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
