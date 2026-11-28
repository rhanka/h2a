/**
 * Decision-dossier index: every decision dossier of every git project under a set of root
 * directories, grouped by workspace (git project).
 *
 * Three sources, one list:
 *  - Track decisions, folded from each `.track/events.jsonl` with Track's own fold;
 *  - Focus dossier files (`dossier*.json` holding a Focus document) and bare `dossier*.html` builds;
 *  - published artifact URLs recorded in Track events.
 *
 * STRICTLY READ-ONLY: it reads journals and files, and runs two read-only git queries per
 * checkout. It never appends to a journal, never creates a `.track`, never writes a file.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

import { EventStore } from '../events/store.js'
import type { TrackEvent } from '../events/types.js'
import { fold } from '../state/fold.js'

export const DOSSIER_INDEX_SCHEMA = 'track.dossiers.v1' as const

/** `awaiting` = the owner still has to answer; `unknown` = the source records no status. */
export type DossierStatus = 'awaiting' | 'deferred' | 'decided' | 'unknown'
export type DossierSource = 'track' | 'focus-file' | 'html-file' | 'artifact-link'

export type DossierOpenTarget =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string }
  /** No stored view: the reader renders one with `track focus <id> --workspace <w> --format html`. */
  | { kind: 'track-focus'; trackDir: string; decisionId: string; workspace: string }

export interface DossierEntry {
  /** Stable handle accepted by `track dossiers open`. */
  key: string
  source: DossierSource
  title: string
  status: DossierStatus
  /** Recorded Track outcome, when the source is a Track decision. */
  outcome?: 'pending' | 'go' | 'no-go' | 'deferred'
  /** ISO timestamp of the last recorded change (Track event, or file modification time). */
  date: string
  /** `null` when the source cannot tell (a bare HTML build, an artifact URL). */
  openQuestions: number | null
  open: DossierOpenTarget
  /** Owner-facing decision number (`D<n>`), when Track assigned one. */
  number?: number
  /** Count of file revisions folded into this row (file sources). */
  revisions?: number
  /** Where the row was read from: a journal directory or a dossier file. */
  origin: string
}

export interface DossierDegraded {
  path: string
  reason: string
}

export interface DossierCounts {
  total: number
  awaiting: number
  deferred: number
  decided: number
  unknown: number
}

export interface DossierWorkspace {
  name: string
  /** Every checkout (clone or linked worktree) grouped under this project. */
  checkouts: string[]
  /** Count of Track journals read for this project. */
  journals: number
  counts: DossierCounts
  /** Dossier files under a restricted path: counted, never opened. */
  restrictedFiles: number
  degraded: DossierDegraded[]
  dossiers: DossierEntry[]
}

export interface DossierIndex {
  schema: typeof DOSSIER_INDEX_SCHEMA
  generatedAt: string
  roots: string[]
  counts: DossierCounts
  restrictedFiles: number
  workspaces: DossierWorkspace[]
}

export interface CheckoutFacts {
  /** Sorted root commits of HEAD; empty when unknown. */
  rootCommits: string[]
  /** `remote.origin.url`, when set. */
  origin?: string
}

export interface DossierIndexOptions {
  /** Directories to scan: each one, and its direct children, when they hold a `.git` entry. */
  roots: readonly string[]
  /** Registered project checkouts and their known journals, including off-repository stores. */
  knownJournals?: ReadonlyMap<string, readonly string[]>
  /** Case-insensitive path fragments: matching dossier files are counted and never opened. */
  restricted?: readonly string[]
  /** Clock injected at the boundary (the library stays clockless). */
  now?: string
  /** Git facts of one checkout (injectable for tests; the default runs two read-only git queries). */
  checkoutFacts?: (dir: string) => CheckoutFacts
  /** Maximum directory depth walked below a checkout (default 8). */
  maxDepth?: number
}

const DEFAULT_MAX_DEPTH = 8
const MAX_JSON_BYTES = 16 * 1024 * 1024
const HTML_HEAD_BYTES = 64 * 1024
const PRUNED_DIRS = new Set([
  'node_modules',
  '.git',
  '.track',
  '.cache',
  '.venv',
  '.next',
  '.turbo',
  '.pnpm-store',
  '.test-scratch',
  'fixtures',
  '__fixtures__',
  'packages',
])
const DOSSIER_FILE_RE = /^(?:dossier.*|.+\.dossier)\.(json|html)$/i
const TEMPLATE_RE = /\.(template|orig)\./i
/** Trailing revision marker of a Focus ref or a file stem: `-r14`, `.v6`, `-rev3`, `-r5g`, `-v0.9.1`. */
const REVISION_SUFFIX_RE = /[-.:_](?:rev|r|v)\d+(?:\.\d+)*[a-z]?$/i
const ARTIFACT_URL_RE = /https:\/\/claude\.ai\/(?:[a-z]+\/)*artifacts?\/[A-Za-z0-9-]+/g
const STATUS_ORDER: Record<DossierStatus, number> = { awaiting: 0, deferred: 1, unknown: 2, decided: 3 }

function defaultCheckoutFacts(dir: string): CheckoutFacts {
  const git = (args: string[]): string | undefined => {
    try {
      return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return undefined
    }
  }
  const roots = (git(['rev-list', '--max-parents=0', 'HEAD']) ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort()
  const origin = git(['config', '--get', 'remote.origin.url'])
  return { rootCommits: roots, ...(origin !== undefined && origin !== '' ? { origin } : {}) }
}

/**
 * True for a real checkout: `.git` is a file (linked worktree) or a directory holding `HEAD`. An EMPTY
 * `.git` directory is a sentinel some scratch folders use to stop tools walking up; it is not a checkout.
 */
function hasGitEntry(dir: string): boolean {
  try {
    const st = statSync(join(dir, '.git'))
    return st.isFile() || (st.isDirectory() && existsSync(join(dir, '.git', 'HEAD')))
  } catch {
    return false
  }
}

/** Each root that is a checkout, plus each direct child of a root that is one. Sorted, de-duplicated. */
export function discoverCheckouts(roots: readonly string[]): string[] {
  const found = new Set<string>()
  for (const raw of roots) {
    const root = resolve(raw)
    if (hasGitEntry(root)) found.add(root)
    let children: Dirent[]
    try {
      children = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory()) continue
      const dir = join(root, child.name)
      if (hasGitEntry(dir)) found.add(dir)
    }
  }
  return [...found].sort()
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').replace(/\.git$/, '')
}

interface Group {
  name: string
  checkouts: string[]
}

/**
 * Group checkouts into projects: two checkouts are the same project when they share a root commit or
 * the same origin. An origin that is a local path points at another checkout and joins its project.
 */
function groupCheckouts(checkouts: readonly string[], factsOf: (dir: string) => CheckoutFacts): Group[] {
  const parent = new Map<string, string>()
  const find = (node: string): string => {
    let cur = node
    while (parent.get(cur) !== cur) {
      const next = parent.get(cur)!
      parent.set(cur, parent.get(next)!)
      cur = parent.get(cur)!
    }
    return cur
  }
  const union = (a: string, b: string): void => {
    for (const node of [a, b]) if (!parent.has(node)) parent.set(node, node)
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  const known = new Set(checkouts)
  const origins = new Map<string, string>()
  for (const dir of checkouts) {
    const node = `dir:${dir}`
    if (!parent.has(node)) parent.set(node, node)
    const facts = factsOf(dir)
    for (const commit of facts.rootCommits) union(node, `commit:${commit}`)
    if (facts.origin === undefined) continue
    const origin = normalizeOrigin(facts.origin)
    const local = /^(?:\/|\.\.?\/)/.test(origin) ? resolve(dir, origin) : undefined
    if (local !== undefined && known.has(local)) {
      union(node, `dir:${local}`)
    } else {
      union(node, `origin:${origin}`)
      origins.set(dir, origin)
    }
  }
  const byRoot = new Map<string, string[]>()
  for (const dir of checkouts) {
    const root = find(`dir:${dir}`)
    const list = byRoot.get(root) ?? []
    list.push(dir)
    byRoot.set(root, list)
  }
  const groups: Group[] = []
  for (const dirs of byRoot.values()) {
    dirs.sort()
    const origin = dirs.map((dir) => origins.get(dir)).find((value) => value !== undefined)
    // The shortest directory name is the main checkout by convention (`radar` before `radar-fix-12`).
    const shortest = [...dirs].sort((a, b) => basename(a).length - basename(b).length || a.localeCompare(b))[0]!
    groups.push({ name: origin !== undefined ? basename(origin) : basename(shortest), checkouts: dirs })
  }
  return groups
}

function isRestricted(path: string, restricted: readonly string[]): boolean {
  const lowered = path.toLowerCase()
  return restricted.some((fragment) => fragment.trim() !== '' && lowered.includes(fragment.trim().toLowerCase()))
}

interface FoundFile {
  path: string
  /** Path relative to its checkout — the same value in every clone of a committed file. */
  rel: string
  mtimeMs: number
  size: number
}

/** Bounded walk of one checkout: `dossier*.json|html`, nested checkouts and vendored trees pruned. */
function walkDossierFiles(checkout: string, maxDepth: number): FoundFile[] {
  const out: FoundFile[] = []
  const stack: Array<{ dir: string; depth: number }> = [{ dir: checkout, depth: 0 }]
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    // A directory with its own `.git` below the checkout is another checkout (a linked worktree or a
    // nested clone): its files are that checkout's, and mostly copies of committed files.
    if (depth > 0 && entries.some((entry) => entry.name === '.git') && hasGitEntry(dir)) continue
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (PRUNED_DIRS.has(entry.name) || depth >= maxDepth) continue
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!entry.isFile() || !DOSSIER_FILE_RE.test(entry.name) || TEMPLATE_RE.test(entry.name)) continue
      try {
        const st = statSync(full)
        out.push({ path: full, rel: relative(checkout, full), mtimeMs: st.mtimeMs, size: st.size })
      } catch {
        // Vanished between readdir and stat: not a dossier any more.
      }
    }
  }
  return out
}

function readHead(path: string, maxBytes: number): string {
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes)
    const read = readSync(fd, buffer, 0, maxBytes, 0)
    return buffer.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) return String.fromCodePoint(Number.parseInt(body.slice(2), 16))
    if (body.startsWith('#')) return String.fromCodePoint(Number.parseInt(body.slice(1), 10))
    return ENTITIES[body.toLowerCase()] ?? match
  })
}

/** One line, no control characters: a title is printed in a terminal and in a panel row. */
function cleanTitle(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function htmlTitle(path: string): string | undefined {
  try {
    const match = /<title[^>]*>([^<]*)<\/title>/i.exec(readHead(path, HTML_HEAD_BYTES))
    const title = match?.[1] !== undefined ? cleanTitle(decodeEntities(match[1])) : ''
    return title !== '' ? title : undefined
  } catch {
    return undefined
  }
}

interface FocusFacts {
  ref: string
  title: string
  hash?: string
  sourceHash: string
  questions: number
  open: number
  decisionShaped: boolean
}

/** The Focus facts of a `dossier*.json`, or `undefined` when the file is not a Focus document. */
function readFocusFacts(file: FoundFile): FocusFacts | undefined {
  if (file.size > MAX_JSON_BYTES) return undefined
  let doc: unknown
  let bytes: Buffer
  try {
    bytes = readFileSync(file.path)
    doc = JSON.parse(bytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof doc !== 'object' || doc === null) return undefined
  const { ref, title, hash, sections } = doc as { ref?: unknown; title?: unknown; hash?: unknown; sections?: unknown }
  if (typeof ref !== 'string' || ref === '' || !Array.isArray(sections)) return undefined
  const kinds = sections.map((section) =>
    typeof section === 'object' && section !== null ? (section as { kind?: unknown; state?: unknown }) : {},
  )
  const questions = kinds.filter((section) => section.kind === 'question')
  return {
    ref,
    title: cleanTitle(typeof title === 'string' && title.trim() !== '' ? title : ref),
    ...(typeof hash === 'string' && hash !== '' ? { hash } : {}),
    sourceHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    questions: questions.length,
    open: questions.filter((section) => section.state === 'open').length,
    decisionShaped: kinds.some((section) => section.kind === 'question' || section.kind === 'optionSet' || section.kind === 'outcome'),
  }
}

/** Apply restrictions to recorded views and derived builds as well as discovered sources. */
function readableDossierFile(path: string, restricted: readonly string[]): boolean {
  if (isRestricted(path, restricted)) return false
  try {
    return lstatSync(path).isFile() && !isRestricted(realpathSync(path), restricted)
  } catch {
    return false
  }
}

/** Prefer the matching HTML build. A different dossier in the same directory keeps its own row. */
function focusBuildFor(jsonPath: string, restricted: readonly string[]): string {
  const dir = dirname(jsonPath)
  const htmlName = basename(jsonPath).replace(/\.json$/i, '.html')
  for (const candidateDir of [dir, join(dir, 'dist'), join(dir, 'html'), join(dir, 'build')]) {
    const names = [htmlName]
    if (candidateDir !== dir && htmlName.toLowerCase() === 'dossier.html') names.push('index.html', 'page.html')
    for (const name of names) {
      const path = join(candidateDir, name)
      if (readableDossierFile(path, restricted)) return path
    }
  }
  return jsonPath
}

function stripRevision(value: string): string {
  let current = value
  for (;;) {
    const next = current.replace(REVISION_SUFFIX_RE, '')
    if (next === current || next === '') return current
    current = next
  }
}

interface TrackRead {
  entries: DossierEntry[]
  /** Event count per decision id: the richest copy of a decision wins across clones. */
  weight: Map<string, number>
  /** `sourceDossierHash` of a recorded artifact → decision id. */
  hashToDecision: Map<string, string>
}

function artifactUrlsOf(event: TrackEvent): string[] {
  const text = JSON.stringify(event.payload ?? null)
  return text.includes('claude.ai/') ? [...new Set(text.match(ARTIFACT_URL_RE) ?? [])] : []
}

/** Fold one journal into dossier rows. Throws on an unreadable journal (the caller records it). */
function readTrackJournal(trackDir: string, checkout: string, restricted: readonly string[]): TrackRead {
  const events = new EventStore(join(trackDir, 'events.jsonl')).readAll()
  const state = fold(events)
  const first = new Map<string, string>()
  const last = new Map<string, string>()
  const weight = new Map<string, number>()
  const decisionUrls = new Map<string, string[]>()
  const looseUrls = new Map<string, { at: string; aggregateId: string }>()
  for (const event of events) {
    const urls = artifactUrlsOf(event)
    if (event.aggregate === 'decision') {
      if (!first.has(event.aggregateId)) first.set(event.aggregateId, event.at)
      last.set(event.aggregateId, event.at)
      weight.set(event.aggregateId, (weight.get(event.aggregateId) ?? 0) + 1)
      if (urls.length > 0) decisionUrls.set(event.aggregateId, [...(decisionUrls.get(event.aggregateId) ?? []), ...urls])
      continue
    }
    for (const url of urls) looseUrls.set(url, { at: event.at, aggregateId: event.aggregateId })
  }

  const entries: DossierEntry[] = []
  const hashToDecision = new Map<string, string>()
  const attached = new Set<string>()
  for (const decision of state.decisions.values()) {
    const artifacts = decision.dossier.artifacts ?? []
    let view: string | undefined
    for (const artifact of artifacts) {
      if (artifact.kind === 'h2a-decision-dossier') continue
      if (artifact.kind === 'rendered-view' && artifact.sourceDossierHash !== undefined) hashToDecision.set(artifact.sourceDossierHash, decision.id)
      // The LAST recorded view is the current one (a republished dossier appends a new link).
      if (artifact.viewRef.trim() !== '') view = artifact.viewRef.trim()
    }
    view ??= decisionUrls.get(decision.id)?.at(-1)
    for (const url of decisionUrls.get(decision.id) ?? []) attached.add(url)
    let open: DossierOpenTarget = { kind: 'track-focus', trackDir, decisionId: decision.id, workspace: decision.workspace }
    if (view !== undefined) {
      if (/^https?:\/\//i.test(view)) open = { kind: 'url', url: view }
      else {
        const path = resolve(checkout, view)
        if (/\.(?:html?|json|md|markdown|pdf)$/i.test(path) && readableDossierFile(path, restricted)) open = { kind: 'file', path }
      }
    }
    const status: DossierStatus = decision.outcome === 'pending' ? 'awaiting' : decision.outcome === 'deferred' ? 'deferred' : 'decided'
    entries.push({
      key: `track:${decision.id}`,
      source: 'track',
      title: cleanTitle(decision.title),
      status,
      outcome: decision.outcome,
      date: last.get(decision.id) ?? first.get(decision.id) ?? '',
      openQuestions: decision.dossier.qa.filter((entry) => entry.answer === undefined || entry.answer.trim() === '').length,
      open,
      ...(decision.ownerNumber !== undefined ? { number: decision.ownerNumber } : {}),
      origin: trackDir,
    })
  }
  for (const [url, seen] of looseUrls) {
    if (attached.has(url)) continue
    const carrier = state.items.get(seen.aggregateId)?.title ?? state.decisions.get(seen.aggregateId)?.title
    entries.push({
      key: `artifact:${url.slice(url.lastIndexOf('/') + 1)}`,
      source: 'artifact-link',
      title: cleanTitle(carrier ?? url),
      status: 'unknown',
      date: seen.at,
      openQuestions: null,
      open: { kind: 'url', url },
      origin: trackDir,
    })
  }
  return { entries, weight, hashToDecision }
}

function countsOf(dossiers: readonly DossierEntry[]): DossierCounts {
  const counts: DossierCounts = { total: dossiers.length, awaiting: 0, deferred: 0, decided: 0, unknown: 0 }
  for (const dossier of dossiers) counts[dossier.status] += 1
  return counts
}

function compareEntries(a: DossierEntry, b: DossierEntry): number {
  return STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || b.date.localeCompare(a.date) || a.title.localeCompare(b.title)
}

function titleKey(title: string): string {
  return title.toLowerCase().replace(/\s+/g, ' ').trim()
}

function buildWorkspace(group: Group, restricted: readonly string[], maxDepth: number, knownJournals?: DossierIndexOptions['knownJournals']): DossierWorkspace {
  const degraded: DossierDegraded[] = []
  const byKey = new Map<string, { entry: DossierEntry; weight: number }>()
  const hashToDecision = new Map<string, string>()
  let journals = 0

  const journalCheckouts = new Map<string, string>()
  for (const checkout of group.checkouts) journalCheckouts.set(join(checkout, '.track'), checkout)
  for (const checkout of group.checkouts) {
    for (const path of knownJournals?.get(checkout) ?? []) {
      if (!journalCheckouts.has(path)) journalCheckouts.set(path, checkout)
    }
  }
  for (const [trackDir, checkout] of journalCheckouts) {
    if (!existsSync(join(trackDir, 'events.jsonl'))) continue
    journals += 1
    let read: TrackRead
    try {
      read = readTrackJournal(trackDir, checkout, restricted)
    } catch (error) {
      degraded.push({ path: trackDir, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    for (const [hash, id] of read.hashToDecision) hashToDecision.set(hash, id)
    for (const entry of read.entries) {
      const weight = entry.source === 'track' ? (read.weight.get(entry.key.slice('track:'.length)) ?? 0) : 0
      const existing = byKey.get(entry.key)
      // A clone carries a stale copy of the journal: the copy with the most events on this decision
      // (then the latest change) is the current one.
      if (existing === undefined || weight > existing.weight || (weight === existing.weight && entry.date > existing.entry.date)) {
        byKey.set(entry.key, { entry, weight })
      }
    }
  }

  let restrictedFiles = 0
  // The same committed file exists in every clone: one row per relative path, newest copy.
  const files = new Map<string, FoundFile>()
  for (const checkout of group.checkouts) {
    for (const file of walkDossierFiles(checkout, maxDepth)) {
      if (isRestricted(file.path, restricted) || !readableDossierFile(file.path, restricted)) {
        restrictedFiles += 1
        continue
      }
      const existing = files.get(file.rel)
      if (existing === undefined || file.mtimeMs > existing.mtimeMs) files.set(file.rel, file)
    }
  }

  const focusStems = new Set<string>()
  const focusFamilies = new Map<string, Array<{ file: FoundFile; facts: FocusFacts }>>()
  for (const file of files.values()) {
    if (!/\.json$/i.test(file.path)) continue
    const facts = readFocusFacts(file)
    if (facts === undefined) continue
    focusStems.add(stripRevision(file.rel.replace(/\.json$/i, '')))
    if (!facts.decisionShaped) continue
    const family = stripRevision(facts.ref)
    focusFamilies.set(family, [...(focusFamilies.get(family) ?? []), { file, facts }])
  }

  const fileEntries: DossierEntry[] = []
  for (const [family, members] of focusFamilies) {
    members.sort((a, b) => b.file.mtimeMs - a.file.mtimeMs)
    const { file, facts } = members[0]!
    const linked = hashToDecision.get(facts.sourceHash) ?? (facts.hash !== undefined ? hashToDecision.get(facts.hash) : undefined)
    const decision = linked !== undefined ? byKey.get(`track:${linked}`) : undefined
    if (decision !== undefined) {
      // Track recorded this very build: the row is the Track decision, opened on the local file.
      decision.entry = { ...decision.entry, open: { kind: 'file', path: focusBuildFor(file.path, restricted) }, openQuestions: facts.open, revisions: members.length }
      continue
    }
    fileEntries.push({
      key: `focus:${group.name}:${family}`,
      source: 'focus-file',
      title: facts.title,
      status: facts.open > 0 ? 'awaiting' : facts.questions > 0 ? 'decided' : 'unknown',
      date: new Date(file.mtimeMs).toISOString(),
      openQuestions: facts.open,
      open: { kind: 'file', path: focusBuildFor(file.path, restricted) },
      revisions: members.length,
      origin: file.path,
    })
  }

  const htmlFamilies = new Map<string, FoundFile[]>()
  for (const file of files.values()) {
    if (!/\.html$/i.test(file.path)) continue
    const relDir = dirname(file.rel)
    const stem = stripRevision(basename(file.rel).replace(/\.html$/i, '').replace(/[-.](?:fr|en)$/i, ''))
    if (focusStems.has(join(relDir, stem))) continue
    if (/^(?:dist|html|build)(?:[-.].*)?$/i.test(basename(relDir)) && focusStems.has(join(dirname(relDir), stem))) continue
    const family = `${stripRevision(relDir)}${sep}${stem}`
    htmlFamilies.set(family, [...(htmlFamilies.get(family) ?? []), file])
  }
  for (const [family, members] of htmlFamilies) {
    members.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const file = members[0]!
    fileEntries.push({
      key: `html:${group.name}:${family.split(sep).join('/')}`,
      source: 'html-file',
      title: htmlTitle(file.path) ?? file.rel,
      status: 'unknown',
      date: new Date(file.mtimeMs).toISOString(),
      openQuestions: null,
      open: { kind: 'file', path: file.path },
      revisions: members.length,
      origin: file.path,
    })
  }

  // The same dossier is often built twice under two names: one row per title, the newest build wins and
  // a Focus source wins over a bare HTML build.
  const byTitle = new Map<string, DossierEntry>()
  for (const entry of fileEntries.sort((a, b) => b.date.localeCompare(a.date))) {
    const key = titleKey(entry.title)
    const existing = byTitle.get(key)
    if (existing === undefined) {
      byTitle.set(key, entry)
      continue
    }
    const merged = existing.source === 'html-file' && entry.source === 'focus-file' ? entry : existing
    byTitle.set(key, { ...merged, revisions: (existing.revisions ?? 1) + (entry.revisions ?? 1) })
  }

  const dossiers = [...[...byKey.values()].map((value) => value.entry), ...byTitle.values()].sort(compareEntries)
  return {
    name: group.name,
    checkouts: group.checkouts,
    journals,
    counts: countsOf(dossiers),
    restrictedFiles,
    degraded,
    dossiers,
  }
}

/** Build the whole index. Workspaces with a dossier awaiting an answer come first. */
export function buildDossierIndex(options: DossierIndexOptions): DossierIndex {
  const roots = options.roots.map((root) => resolve(root))
  const restricted = options.restricted ?? []
  const facts = new Map<string, CheckoutFacts>()
  const factsOf = (dir: string): CheckoutFacts => {
    let value = facts.get(dir)
    if (value === undefined) {
      value = (options.checkoutFacts ?? defaultCheckoutFacts)(dir)
      facts.set(dir, value)
    }
    return value
  }
  const checkouts = new Set(discoverCheckouts(roots))
  for (const [root, journals] of options.knownJournals ?? []) {
    for (const dir of [root, ...journals.map(path => dirname(path))]) {
      if (hasGitEntry(dir)) checkouts.add(dir)
    }
  }
  const groups = groupCheckouts([...checkouts].sort(), factsOf)
  const workspaces = groups
    .map((group) => buildWorkspace(group, restricted, options.maxDepth ?? DEFAULT_MAX_DEPTH, options.knownJournals))
    .filter((workspace) => workspace.dossiers.length > 0 || workspace.restrictedFiles > 0 || workspace.degraded.length > 0)
    .sort(
      (a, b) =>
        Number(b.counts.awaiting > 0) - Number(a.counts.awaiting > 0) ||
        (b.dossiers[0]?.date ?? '').localeCompare(a.dossiers[0]?.date ?? '') ||
        a.name.localeCompare(b.name),
    )
  const counts: DossierCounts = { total: 0, awaiting: 0, deferred: 0, decided: 0, unknown: 0 }
  let restrictedFiles = 0
  for (const workspace of workspaces) {
    restrictedFiles += workspace.restrictedFiles
    for (const field of ['total', 'awaiting', 'deferred', 'decided', 'unknown'] as const) counts[field] += workspace.counts[field]
  }
  return {
    schema: DOSSIER_INDEX_SCHEMA,
    generatedAt: options.now ?? '',
    roots,
    counts,
    restrictedFiles,
    workspaces,
  }
}

/** Resolve an `open` handle: an exact key, or a bare Track decision id. */
export function findDossier(index: DossierIndex, handle: string): { workspace: DossierWorkspace; dossier: DossierEntry } | undefined {
  for (const workspace of index.workspaces) {
    const dossier = workspace.dossiers.find((entry) => entry.key === handle || entry.key === `track:${handle}`)
    if (dossier !== undefined) return { workspace, dossier }
  }
  return undefined
}

function statusLabel(entry: DossierEntry): string {
  if (entry.status === 'decided' && entry.outcome !== undefined) return `decided ${entry.outcome}`
  return entry.status
}

function targetLabel(target: DossierOpenTarget): string {
  if (target.kind === 'file') return target.path
  if (target.kind === 'url') return target.url
  return `track focus ${target.decisionId} --workspace ${target.workspace} --format html --track-dir ${target.trackDir}`
}

export interface DossierTextOptions {
  /** List decided dossiers too (default: counted only). */
  all?: boolean
  workspace?: string
  status?: DossierStatus
}

/** Select workspaces and statuses of an index (the JSON and the text output share this filter). */
export function filterDossierIndex(index: DossierIndex, options: Pick<DossierTextOptions, 'workspace' | 'status'>): DossierIndex {
  const workspaces = index.workspaces
    .filter((workspace) => options.workspace === undefined || workspace.name === options.workspace)
    .map((workspace) => {
      if (options.status === undefined) return workspace
      const dossiers = workspace.dossiers.filter((entry) => entry.status === options.status)
      return { ...workspace, dossiers, counts: countsOf(dossiers) }
    })
    .filter((workspace) => workspace.dossiers.length > 0 || (options.status === undefined && (workspace.restrictedFiles > 0 || workspace.degraded.length > 0)))
  const counts: DossierCounts = { total: 0, awaiting: 0, deferred: 0, decided: 0, unknown: 0 }
  for (const workspace of workspaces) {
    for (const field of ['total', 'awaiting', 'deferred', 'decided', 'unknown'] as const) counts[field] += workspace.counts[field]
  }
  return { ...index, workspaces, counts, restrictedFiles: workspaces.reduce((sum, workspace) => sum + workspace.restrictedFiles, 0) }
}

/** Plain-text listing: one block per workspace, dossiers awaiting an answer first. */
export function dossierIndexText(index: DossierIndex, options: DossierTextOptions = {}): string {
  const view = filterDossierIndex(index, options)
  const lines: string[] = []
  const { counts } = view
  lines.push(
    `Decision dossiers: ${counts.total} in ${view.workspaces.length} workspace(s) — ` +
      `${counts.awaiting} awaiting, ${counts.deferred} deferred, ${counts.unknown} unknown, ${counts.decided} decided`,
  )
  for (const workspace of view.workspaces) {
    lines.push('')
    lines.push(`${workspace.name} — ${workspace.counts.awaiting} awaiting / ${workspace.counts.total}`)
    const listed = options.all === true || options.status === 'decided' ? workspace.dossiers : workspace.dossiers.filter((entry) => entry.status !== 'decided')
    for (const entry of listed) {
      const questions = entry.openQuestions === null ? 'questions: unknown' : `open questions: ${entry.openQuestions}`
      const number = entry.number !== undefined ? `D${entry.number} ` : ''
      const revisions = entry.revisions !== undefined && entry.revisions > 1 ? ` · ${entry.revisions} revisions` : ''
      lines.push(`  [${statusLabel(entry)}] ${entry.date.slice(0, 10) || '----------'} · ${questions} · ${number}${entry.title}`)
      lines.push(`      ${entry.key}${revisions}`)
      lines.push(`      ${targetLabel(entry.open)}`)
    }
    const hidden = workspace.dossiers.length - listed.length
    if (hidden > 0) lines.push(`  ${hidden} decided (--all lists them)`)
    if (workspace.restrictedFiles > 0) lines.push(`  ${workspace.restrictedFiles} dossier file(s) under a restricted path: counted, not opened`)
    for (const entry of workspace.degraded) lines.push(`  unreadable journal ${entry.path}: ${entry.reason}`)
  }
  return `${lines.join('\n')}\n`
}

export const DECISION_INDEX_SCHEMA = 'decision-index/v1' as const

/** `archived` is reserved for a dossier withdrawn from the index; this producer does not emit it yet. */
export type DecisionIndexStatus = 'pending' | 'decided' | 'archived'

export interface DecisionIndexEntry {
  dossierId: string
  title: string
  status: DecisionIndexStatus
  /** Track decisions this dossier settles (empty for a file with no Track record). */
  trackDecisionIds: string[]
  /** `sha256:<hex>` of the local file, or `null` when the dossier has no local file. */
  sha256: string | null
  localPath: string | null
  /** Published pages URL; `null` until pages publication exists. */
  pagesUrl: string | null
  updatedAt: string
}

/** The shared per-workspace index (`decision-index/v1`), the common source of the local hub and of pages. */
export interface DecisionIndexV1 {
  schema: typeof DECISION_INDEX_SCHEMA
  workspace: string
  generatedAt: string
  entries: DecisionIndexEntry[]
}

function fileSha256(path: string): string | null {
  try {
    return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
  } catch {
    return null
  }
}

/**
 * Project the dossier index to one `decision-index/v1` document per workspace. `decided` stays
 * `decided`; every other status (`awaiting`, `deferred`, `unknown`) is `pending`: nothing records a
 * settlement. `pagesUrl` is always `null`: this producer publishes nothing.
 */
export function toDecisionIndexes(index: DossierIndex): DecisionIndexV1[] {
  return index.workspaces.map((workspace) => ({
    schema: DECISION_INDEX_SCHEMA,
    workspace: workspace.name,
    generatedAt: index.generatedAt,
    entries: workspace.dossiers.map((dossier) => {
      const localPath = dossier.open.kind === 'file' ? dossier.open.path : null
      return {
        dossierId: dossier.key,
        title: dossier.title,
        status: dossier.status === 'decided' ? 'decided' : 'pending',
        trackDecisionIds: dossier.source === 'track' ? [dossier.key.slice('track:'.length)] : [],
        sha256: localPath !== null ? fileSha256(localPath) : null,
        localPath,
        pagesUrl: null,
        updatedAt: dossier.date,
      }
    }),
  }))
}

/** File name of one workspace index: the workspace name, reduced to a safe file stem. */
export function decisionIndexFileName(workspace: string): string {
  return `${workspace.replace(/[^A-Za-z0-9._-]+/g, '_') || 'workspace'}.decision-index.json`
}
