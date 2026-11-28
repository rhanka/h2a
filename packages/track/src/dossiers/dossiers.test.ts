import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runCli, type CliIO } from '../cli/index.js'
import { EventStore } from '../events/store.js'
import { buildDossierIndex, dossierIndexText, findDossier, type CheckoutFacts } from './index.js'

let root: string
let facts: Record<string, CheckoutFacts>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'track-dossiers-'))
  facts = {}
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A checkout: `.git/HEAD` on disk, git facts injected (no git process in the unit tests). */
function checkout(name: string, f: CheckoutFacts): string {
  const dir = join(root, name)
  mkdirSync(join(dir, '.git'), { recursive: true })
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  facts[dir] = f
  return dir
}

function put(path: string, content: string, day = 1): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  const at = new Date(Date.UTC(2026, 10, day))
  utimesSync(path, at, at)
}

let seq = 0
function event(dir: string, type: string, aggregate: string, aggregateId: string, at: string, payload: unknown): void {
  mkdirSync(join(dir, '.track'), { recursive: true })
  seq += 1
  new EventStore(join(dir, '.track', 'events.jsonl')).appendCommand([
    { id: `e-${seq}`, type, aggregate, aggregateId, at, by: 'fixture', payload } as never,
  ])
}

function decision(dir: string, id: string, title: string, at: string, qa: Array<{ id: string; question: string; answer?: string }> = []): void {
  event(dir, 'decision.created', 'decision', id, at, {
    decisionKind: 'commitment',
    title,
    workspace: 'ws:test',
    targets: [],
    dossier: {
      context: 'context',
      options: [
        { id: 'a', title: 'A', summary: 'first' },
        { id: 'b', title: 'B', summary: 'second' },
      ],
      recommendation: { optionId: 'a', rationale: 'because' },
      qa,
    },
  })
}

function focus(ref: string, title: string, states: string[], hash = `sha256:${ref}`): string {
  return JSON.stringify({
    schemaVersion: 2,
    ref,
    title,
    hash,
    sections: [
      { kind: 'prose', id: 'p', markdown: 'text' },
      ...states.map((state, index) => ({ kind: 'question', id: `q${index}`, question: 'Q?', state })),
    ],
  })
}

function index(restricted: string[] = []) {
  return buildDossierIndex({
    roots: [root],
    restricted,
    now: '2026-11-28T00:00:00.000Z',
    checkoutFacts: (dir) => facts[dir] ?? { rootCommits: [] },
  })
}

describe('dossier index — workspaces', () => {
  it('groups clones that share a root commit, an origin, or a local-path origin', () => {
    const main = checkout('radar', { rootCommits: ['c1', 'c2'], origin: 'https://example.test/acme/radar.git' })
    const clone = checkout('radar-fix-12', { rootCommits: ['c2'], origin: 'https://example.test/acme/radar.git' })
    const cloneOfClone = checkout('radar-review', { rootCommits: ['c9'], origin: clone })
    const other = checkout('other', { rootCommits: ['z1'] })
    for (const dir of [main, clone, cloneOfClone, other]) put(join(dir, 'tmp', 'x', 'dossier.html'), `<title>${dir === other ? 'Other' : 'Radar'} dossier</title>`)

    const result = index()
    expect(result.workspaces.map((w) => [w.name, w.checkouts.length])).toEqual([
      ['other', 1],
      ['radar', 3],
    ])
    // The same committed file in three clones is ONE dossier.
    expect(result.workspaces.find((w) => w.name === 'radar')!.dossiers).toHaveLength(1)
  })

  it('does not take an empty `.git` sentinel for a nested checkout, and prunes a real one', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    mkdirSync(join(dir, 'scratch', '.git'), { recursive: true })
    put(join(dir, 'scratch', 'topic', 'dossier.html'), '<title>Kept</title>')
    mkdirSync(join(dir, 'tmp', 'wt'), { recursive: true })
    writeFileSync(join(dir, 'tmp', 'wt', '.git'), 'gitdir: /elsewhere\n')
    put(join(dir, 'tmp', 'wt', 'docs', 'dossier.html'), '<title>Pruned copy</title>')
    put(join(dir, 'node_modules', 'pkg', 'dossier.html'), '<title>Vendored</title>')

    expect(index().workspaces[0]!.dossiers.map((d) => d.title)).toEqual(['Kept'])
  })
})

describe('dossier index — Track decisions', () => {
  it('maps outcomes to statuses, counts open questions and picks the open target', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    decision(dir, 'D-PENDING', 'Pending one', '2026-11-20T00:00:00.000Z', [
      { id: 'q1', question: 'Open?' },
      { id: 'q2', question: 'Closed?', answer: 'yes' },
    ])
    decision(dir, 'D-GO', 'Settled one', '2026-11-01T00:00:00.000Z')
    event(dir, 'decision.outcome', 'decision', 'D-GO', '2026-11-02T00:00:00.000Z', { to: 'go' })
    decision(dir, 'D-LATER', 'Postponed one', '2026-11-03T00:00:00.000Z')
    event(dir, 'decision.outcome', 'decision', 'D-LATER', '2026-11-04T00:00:00.000Z', { to: 'deferred' })
    event(dir, 'decision.artifact-added', 'decision', 'D-LATER', '2026-11-05T00:00:00.000Z', {
      artifact: { kind: 'rendered-view', viewRef: 'https://claude.ai/artifact/AbC123' },
    })

    const dossiers = index().workspaces[0]!.dossiers
    expect(dossiers.map((d) => [d.key, d.status, d.openQuestions])).toEqual([
      ['track:D-PENDING', 'awaiting', 1],
      ['track:D-LATER', 'deferred', 0],
      ['track:D-GO', 'decided', 0],
    ])
    expect(dossiers[0]!.open).toEqual({ kind: 'track-focus', trackDir: join(dir, '.track'), decisionId: 'D-PENDING', workspace: 'ws:test' })
    expect(dossiers[1]!.open).toEqual({ kind: 'url', url: 'https://claude.ai/artifact/AbC123' })
    expect(dossiers[1]!.date).toBe('2026-11-05T00:00:00.000Z')
  })

  it('keeps the most complete copy of a decision across clones', () => {
    const stale = checkout('proj-old', { rootCommits: ['c1'] })
    const fresh = checkout('proj', { rootCommits: ['c1'] })
    decision(stale, 'D1', 'Choice', '2026-11-01T00:00:00.000Z')
    decision(fresh, 'D1', 'Choice', '2026-11-01T00:00:00.000Z')
    event(fresh, 'decision.outcome', 'decision', 'D1', '2026-11-02T00:00:00.000Z', { to: 'go' })

    const workspace = index().workspaces[0]!
    expect(workspace.journals).toBe(2)
    expect(workspace.dossiers.map((d) => [d.key, d.status])).toEqual([['track:D1', 'decided']])
  })

  it('lists a published artifact URL carried by an item, and reports an unreadable journal', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    event(dir, 'item.created', 'item', 'I1', '2026-11-06T00:00:00.000Z', {
      kind: 'feature',
      title: 'Memory dossier',
      workspace: 'ws:test',
      body: 'published at https://claude.ai/artifact/XyZ987 for the owner',
    })
    const broken = checkout('broken', { rootCommits: ['b1'] })
    mkdirSync(join(broken, '.track'), { recursive: true })
    writeFileSync(join(broken, '.track', 'events.jsonl'), '{not json\n')

    const result = index()
    const proj = result.workspaces.find((w) => w.name === 'proj')!
    expect(proj.dossiers).toMatchObject([
      { key: 'artifact:XyZ987', source: 'artifact-link', title: 'Memory dossier', status: 'unknown', openQuestions: null, open: { kind: 'url', url: 'https://claude.ai/artifact/XyZ987' } },
    ])
    const degraded = result.workspaces.find((w) => w.name === 'broken')!
    expect(degraded.dossiers).toEqual([])
    expect(degraded.degraded[0]!.path).toBe(join(broken, '.track'))
  })
})

describe('dossier index — files', () => {
  it('folds the revisions of a Focus dossier and opens the newest build', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    put(join(dir, 'tmp', 'topic', 'dossier-r3', 'dossier.json'), focus('decision:topic-r3', 'Topic r3', ['open', 'open']), 3)
    put(join(dir, 'tmp', 'topic', 'dossier-r14', 'dossier.json'), focus('decision:topic-r14', 'Topic r14', ['open', 'answered']), 14)
    put(join(dir, 'tmp', 'topic', 'dossier-r14', 'dossier.html'), '<title>build</title>', 14)
    put(join(dir, 'tmp', 'done', 'dossier.json'), focus('decision:done', 'All answered', ['answered', 'validated']), 5)
    put(join(dir, 'tmp', 'done', 'dist', 'page.html'), '<title>build</title>', 5)
    put(join(dir, 'tmp', 'report', 'dossier.json'), JSON.stringify({ ref: 'rapport:x', title: 'A report', sections: [{ kind: 'prose' }] }), 6)
    put(join(dir, 'tmp', 'kit', 'dossier.template.json'), focus('decision:template', 'Template', ['open']), 7)
    put(join(dir, 'tmp', 'other', 'dossier.json'), '{"name":"not a focus document"}', 8)

    expect(index().workspaces[0]!.dossiers).toMatchObject([
      {
        key: 'focus:proj:decision:topic',
        source: 'focus-file',
        title: 'Topic r14',
        status: 'awaiting',
        openQuestions: 1,
        revisions: 2,
        date: '2026-11-14T00:00:00.000Z',
        open: { kind: 'file', path: join(dir, 'tmp', 'topic', 'dossier-r14', 'dossier.html') },
      },
      { key: 'focus:proj:decision:done', status: 'decided', openQuestions: 0, open: { kind: 'file', path: join(dir, 'tmp', 'done', 'dist', 'page.html') } },
    ])
  })

  it('lists a bare HTML dossier once per family, with its page title', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    put(join(dir, '.tmp', 'ci', 'dossier-ci.html'), '<html><head><title>CI &amp; seats &#39;v1&#39;</title></head></html>', 1)
    put(join(dir, '.tmp', 'ci', 'dossier-ci-v2.html'), '<title>CI — selection</title>', 2)
    put(join(dir, '.tmp', 'ci', 'dossier-ci-v3.html'), '<title>CI — selection</title>', 3)

    expect(index().workspaces[0]!.dossiers).toMatchObject([
      { key: 'html:proj:.tmp/ci/dossier-ci', source: 'html-file', title: 'CI — selection', status: 'unknown', openQuestions: null, revisions: 3 },
    ])
  })

  it('counts restricted files without opening them', () => {
    const dir = checkout('client-acme', { rootCommits: ['c1'] })
    put(join(dir, 'tmp', 'a', 'dossier.json'), 'this is not even JSON: reading it would throw')
    put(join(dir, 'tmp', 'b', 'dossier.html'), '<title>Secret title</title>')
    decision(dir, 'D1', 'Title recorded in Track', '2026-11-01T00:00:00.000Z')

    const result = index(['ACME'])
    expect(result.restrictedFiles).toBe(2)
    expect(result.workspaces[0]!.restrictedFiles).toBe(2)
    expect(result.workspaces[0]!.dossiers.map((d) => d.title)).toEqual(['Title recorded in Track'])
    expect(JSON.stringify(result)).not.toContain('Secret title')
  })

  it('merges a Focus build into the Track decision that recorded its hash', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    decision(dir, 'D1', 'Recorded choice', '2026-11-01T00:00:00.000Z')
    event(dir, 'decision.artifact-added', 'decision', 'D1', '2026-11-02T00:00:00.000Z', {
      artifact: { kind: 'rendered-view', viewRef: 'https://claude.ai/artifact/Pub1', sourceDossierHash: 'sha256:same' },
    })
    event(dir, 'decision.outcome', 'decision', 'D1', '2026-11-03T00:00:00.000Z', { to: 'go' })
    put(join(dir, 'tmp', 't', 'dossier.json'), focus('decision:t', 'File title', ['open'], 'sha256:same'), 2)
    put(join(dir, 'tmp', 't', 'dossier.html'), '<title>build</title>', 2)

    expect(index().workspaces[0]!.dossiers).toMatchObject([
      { key: 'track:D1', title: 'Recorded choice', status: 'decided', open: { kind: 'file', path: join(dir, 'tmp', 't', 'dossier.html') } },
    ])
  })

  it('links a named Focus source by its exact bytes and opens the matching HTML', () => {
    const dir = checkout('proj', { rootCommits: ['c1'] })
    const source = focus('decision:layout', 'Layout dossier', ['open', 'open'], 'draft:layout')
    const build = join(dir, 'docs', 'layout.dossier.html')
    put(join(dir, 'docs', 'layout.dossier.json'), source)
    put(build, '<title>Layout</title>')
    put(join(dir, 'docs', 'other.dossier.html'), '<title>A separate dossier</title>', 10)
    decision(dir, 'D1', 'Choose the layout', '2026-11-01T00:00:00.000Z')
    event(dir, 'decision.artifact-added', 'decision', 'D1', '2026-11-02T00:00:00.000Z', {
      artifact: { kind: 'rendered-view', viewRef: 'docs/layout.dossier.html', sourceDossierHash: `sha256:${createHash('sha256').update(source).digest('hex')}` },
    })

    expect(index().workspaces[0]!.dossiers).toMatchObject([
      { key: 'track:D1', openQuestions: 2, revisions: 1, open: { kind: 'file', path: build } },
      { title: 'A separate dossier', source: 'html-file' },
    ])
  })
})

describe('dossier index — order, text and CLI', () => {
  function seed(): { waiting: string; quiet: string } {
    const quiet = checkout('quiet', { rootCommits: ['q1'] })
    decision(quiet, 'Q1', 'Old settled choice', '2026-11-27T00:00:00.000Z')
    event(quiet, 'decision.outcome', 'decision', 'Q1', '2026-11-27T01:00:00.000Z', { to: 'go' })
    const waiting = checkout('waiting', { rootCommits: ['w1'] })
    decision(waiting, 'W1', 'Needs the owner', '2026-11-10T00:00:00.000Z')
    put(join(waiting, 'tmp', 't', 'dossier.json'), focus('decision:t', 'Newer file dossier', ['open']), 20)
    return { waiting, quiet }
  }

  function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = []
    const err: string[] = []
    const io: CliIO = { cwd: root, out: (s) => out.push(s), err: (s) => err.push(s), env: { TRACK_STATE_HOME: join(root, '.state') } }
    return Promise.resolve(runCli(args, io)).then((code) => ({ code, out: out.join(''), err: err.join('') }))
  }

  it('puts workspaces and dossiers that await an answer first', () => {
    seed()
    const result = index()
    expect(result.workspaces.map((w) => w.name)).toEqual(['waiting', 'quiet'])
    expect(result.workspaces[0]!.dossiers.map((d) => d.title)).toEqual(['Newer file dossier', 'Needs the owner'])
    expect(result.counts).toEqual({ total: 3, awaiting: 2, deferred: 0, decided: 1, unknown: 0 })
    expect(findDossier(result, 'W1')?.dossier.key).toBe('track:W1')

    const text = dossierIndexText(result)
    expect(text).toContain('Decision dossiers: 3 in 2 workspace(s) — 2 awaiting, 0 deferred, 0 unknown, 1 decided')
    expect(text).toContain('waiting — 2 awaiting / 2')
    expect(text).toContain('  1 decided (--all lists them)')
    expect(text).not.toContain('Old settled choice')
    expect(dossierIndexText(result, { all: true })).toContain('[decided go] 2026-11-27 · open questions: 0 · Old settled choice')
  })

  it('serves the same index through `track dossiers`, and never writes a journal', async () => {
    const { waiting, quiet } = seed()
    const journals = [waiting, quiet].map((dir) => join(dir, '.track', 'events.jsonl'))
    const before = journals.map((path) => readFileSync(path, 'utf8'))

    const text = await cli(['dossiers', '--root', root])
    expect(text.code).toBe(0)
    expect(text.out).toContain('[awaiting] 2026-11-20 · open questions: 1 · Newer file dossier')

    const json = await cli(['dossiers', '--root', root, '--status', 'awaiting', '--format', 'json'])
    const parsed = JSON.parse(json.out) as { schema: string; workspaces: Array<{ name: string; dossiers: unknown[] }> }
    expect(parsed.schema).toBe('track.dossiers.v1')
    expect(parsed.workspaces.map((w) => [w.name, w.dossiers.length])).toEqual([['waiting', 2]])

    const file = await cli(['dossiers', 'open', 'focus:waiting:decision:t', '--root', root, '--print'])
    expect(file).toMatchObject({ code: 0, out: `${join(waiting, 'tmp', 't', 'dossier.json')}\n` })

    // Historical records still open even when Focus requires fields they did not record.
    const rendered = await cli(['dossiers', 'open', 'W1', '--root', root, '--print'])
    expect(rendered.err).toBe('')
    expect(rendered.code).toBe(0)
    const page = rendered.out.trim()
    expect(page).toBe(join(root, '.state', 'dossiers', 'W1.html'))
    expect(readFileSync(page, 'utf8')).toContain('Needs the owner')
    expect(readFileSync(page, 'utf8')).toContain('Track decision record')
    const wrongWorkspace = await cli(['dossiers', 'render', 'W1', '--workspace', 'another', '--track-dir', join(waiting, '.track')])
    expect(wrongWorkspace.code).toBe(3)
    expect(wrongWorkspace.out).toBe('')

    expect((await cli(['dossiers', 'open', 'nope', '--root', root, '--print'])).code).toBe(1)
    expect((await cli(['dossiers', '--status', 'bogus', '--root', root])).code).toBe(1)
    expect(journals.map((path) => readFileSync(path, 'utf8'))).toEqual(before)
  })
})

describe('decision-index/v1 export', () => {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

  /** Hand-written check of the shared schema: exact keys, types and enums. */
  function assertDecisionIndexV1(doc: unknown): void {
    const d = doc as { schema: unknown; workspace: unknown; generatedAt: unknown; entries: unknown }
    expect(Object.keys(d).sort()).toEqual(['entries', 'generatedAt', 'schema', 'workspace'])
    expect(d.schema).toBe('decision-index/v1')
    expect(typeof d.workspace).toBe('string')
    expect(d.generatedAt).toMatch(ISO)
    expect(Array.isArray(d.entries)).toBe(true)
    type Entry = Record<'dossierId' | 'title' | 'status' | 'trackDecisionIds' | 'sha256' | 'localPath' | 'pagesUrl' | 'updatedAt', unknown>
    for (const entry of d.entries as Entry[]) {
      expect(Object.keys(entry).sort()).toEqual(['dossierId', 'localPath', 'pagesUrl', 'sha256', 'status', 'title', 'trackDecisionIds', 'updatedAt'])
      expect(typeof entry.dossierId).toBe('string')
      expect(typeof entry.title).toBe('string')
      expect(['pending', 'decided', 'archived']).toContain(entry.status)
      expect(Array.isArray(entry.trackDecisionIds)).toBe(true)
      for (const id of entry.trackDecisionIds as unknown[]) expect(typeof id).toBe('string')
      if (entry.sha256 !== null) expect(entry.sha256).toMatch(/^sha256:[0-9a-f]{64}$/)
      if (entry.localPath !== null) expect(typeof entry.localPath).toBe('string')
      expect(entry.pagesUrl).toBeNull()
      expect(entry.updatedAt).toMatch(ISO)
    }
  }

  it('writes one schema-valid file per workspace and publishes nothing', async () => {
    const a = checkout('alpha', { rootCommits: ['a1'] })
    decision(a, 'A1', 'Open choice', '2026-11-10T00:00:00.000Z')
    decision(a, 'A2', 'Closed choice', '2026-11-11T00:00:00.000Z')
    event(a, 'decision.outcome', 'decision', 'A2', '2026-11-12T00:00:00.000Z', { to: 'go' })
    put(join(a, 'tmp', 't', 'dossier.json'), focus('decision:t', 'File dossier', ['open']), 20)
    put(join(a, 'tmp', 't', 'dossier.html'), '<title>build</title>', 20)
    const b = checkout('beta', { rootCommits: ['b1'] })
    put(join(b, 'docs', 'dossier.html'), '<title>Beta dossier</title>', 5)

    const out: string[] = []
    const io: CliIO = { cwd: root, out: (s) => out.push(s), err: () => {} }
    const outDir = join(root, 'export')
    expect(await runCli(['dossiers', '--root', root, '--format', 'decision-index/v1', '--out-dir', outDir], io)).toBe(0)
    const files = out.join('').trim().split('\n')
    expect(files.sort()).toEqual([join(outDir, 'alpha.decision-index.json'), join(outDir, 'beta.decision-index.json')])

    const alpha = JSON.parse(readFileSync(join(outDir, 'alpha.decision-index.json'), 'utf8'))
    const beta = JSON.parse(readFileSync(join(outDir, 'beta.decision-index.json'), 'utf8'))
    assertDecisionIndexV1(alpha)
    assertDecisionIndexV1(beta)
    expect(alpha.workspace).toBe('alpha')
    expect(alpha.entries.map((e: { dossierId: string; status: string; trackDecisionIds: string[] }) => [e.dossierId, e.status, e.trackDecisionIds])).toEqual([
      ['focus:alpha:decision:t', 'pending', []],
      ['track:A1', 'pending', ['A1']],
      ['track:A2', 'decided', ['A2']],
    ])
    const fileEntry = alpha.entries[0]
    expect(fileEntry.localPath).toBe(join(a, 'tmp', 't', 'dossier.html'))
    expect(fileEntry.sha256).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(alpha.entries[1]).toMatchObject({ localPath: null, sha256: null })

    // Without --out-dir the same documents go to stdout; --out-dir needs the format.
    out.length = 0
    expect(await runCli(['dossiers', '--root', root, '--format', 'decision-index/v1'], io)).toBe(0)
    const printed = JSON.parse(out.join('')) as unknown[]
    expect(printed).toHaveLength(2)
    printed.forEach(assertDecisionIndexV1)
    expect(await runCli(['dossiers', '--root', root, '--out-dir', outDir], io)).toBe(1)
  })
})
