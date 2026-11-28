/**
 * `track dossiers` — every decision dossier, grouped by workspace (git project).
 *
 * A pure READ over several journals and dossier files: it resolves no single `.track` store, never
 * appends, never creates a journal. `open` is the only verb with a side effect: it may write one
 * rendered HTML page under the Track state home and launch the system opener.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from 'node:path'

import {
  buildDossierIndex,
  DECISION_INDEX_SCHEMA,
  decisionIndexFileName,
  toDecisionIndexes,
  dossierIndexText,
  filterDossierIndex,
  findDossier,
  type DossierOpenTarget,
  type DossierStatus,
} from '../dossiers/index.js'
import { gitProjectRoot, identityDigest, isJournalIdentity } from '../journal/identity.js'
import { readJournalIndex } from '../journal/index-store.js'
import { ensurePrivateDirHardened, writeFileAtomicPrivate } from '../fs-private.js'
import { DomainError } from '../model/item.js'
import { trackStateHome } from '../state-home.js'

export const DOSSIERS_USAGE = `usage: track dossiers [--root <dir>]... [--workspace <name>] [--status awaiting|deferred|decided|unknown] [--restricted <text>]... [--all] [--format text|json|decision-index/v1 [--out-dir <dir>]]
       track dossiers open <key> [--root <dir>]... [--restricted <text>]... [--print]
       track dossiers render <decision-id> --workspace <id> [--track-dir <dir>]

Lists every decision dossier, grouped by workspace (git project): Track decisions, Focus dossier
files (dossier*.json, *.dossier.json and their HTML builds) and published artifact links recorded in Track. Dossiers that
await an answer come first. Read-only: no journal is written.

--root        directory to scan: itself and its direct children that are git checkouts (repeatable).
              Default: TRACK_DOSSIER_ROOTS, else the parent directory of the current project.
--project-dir infer a scan root from this project's main checkout (repeatable, used by the station).
--restricted  path fragment whose dossier files are counted and never opened (repeatable;
              TRACK_DOSSIERS_RESTRICTED holds a comma-separated default).
--all         list decided dossiers too (they are only counted by default).
--format decision-index/v1
              the shared per-workspace index; with --out-dir, one file per workspace
              (<workspace>.decision-index.json), else a JSON array on stdout. pagesUrl is null.
open <key>    open one dossier (file, artifact URL, or a page rendered from Track);
              --print prints the target and launches nothing.
render        print HTML for a Track decision. Historical decisions without a presentable Focus
              dossier display the recorded Track fields.
`

export interface DossiersCliIO {
  cwd: string
  out: (s: string) => void
  err: (s: string) => void
  env?: NodeJS.ProcessEnv
}

export interface DossiersCliDeps {
  renderDecisionHtml: (target: Extract<DossierOpenTarget, { kind: 'track-focus' }>) => Promise<{ code: number; html: string; err: string }>
  /** Clock at the CLI boundary. */
  now?: () => string
  /** Launch the system opener (injectable for tests). */
  launch?: (target: string) => boolean | Promise<boolean>
}

const STATUSES: readonly DossierStatus[] = ['awaiting', 'deferred', 'decided', 'unknown']

function takeRepeatable(args: string[], key: string): { values: string[]; rest: string[] } {
  const values: string[] = []
  const rest: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === `--${key}`) {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--')) throw new DomainError(`--${key} requires a value`)
      values.push(next)
      i += 1
      continue
    }
    rest.push(arg)
  }
  return { values, rest }
}

function takeValue(args: string[], key: string): { value?: string; rest: string[] } {
  const { values, rest } = takeRepeatable(args, key)
  if (values.length > 1) throw new DomainError(`--${key} is given once`)
  return values[0] !== undefined ? { value: values[0], rest } : { rest }
}

function takeBoolean(args: string[], key: string): { present: boolean; rest: string[] } {
  const rest = args.filter((arg) => arg !== `--${key}`)
  return { present: rest.length !== args.length, rest }
}

function discoveryScope(io: DossiersCliIO, roots: string[], projectDirs: string[]) {
  const env = io.env ?? process.env
  const configured = roots.length ? roots : (env['TRACK_DOSSIER_ROOTS'] ?? '').split(delimiter).map(s => s.trim()).filter(Boolean)
  if (configured.length) return { roots: configured.map(dir => resolve(io.cwd, dir)) }

  const projects = projectDirs.length ? projectDirs : [io.cwd]
  const parents = new Set<string>()
  for (const dir of projects) {
    const project = gitProjectRoot(resolve(io.cwd, dir))
    if (project !== undefined) parents.add(dirname(project))
  }
  if (!parents.size && !projectDirs.length) parents.add(io.cwd)

  const knownJournals = new Map<string, string[]>()
  for (const [id, entry] of Object.entries(readJournalIndex(env).identities)) {
    if (!id.startsWith('ws:') || !isJournalIdentity(id) || !entry || typeof entry.root !== 'string' || !isAbsolute(entry.root)) continue
    const paths = [join(trackStateHome(env), 'journals', identityDigest(id), '.track')]
    if (entry.reference?.path) paths.push(entry.reference.path)
    for (const copy of entry.copies ?? []) if (copy.path) paths.push(copy.path)
    knownJournals.set(entry.root, paths.filter(isAbsolute))
  }
  return { roots: [...parents], knownJournals }
}

function defaultRestricted(io: DossiersCliIO): string[] {
  return ((io.env ?? process.env)['TRACK_DOSSIERS_RESTRICTED'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/** The opener and its single argument; no shell ever parses the target. */
async function launchSystemOpener(target: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (platform === 'win32' && !/^https:\/\//i.test(target)) return false
  const command =
    platform === 'win32'
      ? { bin: win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', target] }
      : { bin: platform === 'darwin' ? 'open' : 'xdg-open', args: [target] }
  try {
    const child = spawn(command.bin, command.args, { detached: true, stdio: 'ignore', windowsHide: true, shell: false })
    return await new Promise<boolean>((done) => {
      child.once('error', () => done(false))
      child.once('spawn', () => { child.unref(); done(true) })
    })
  } catch {
    return false
  }
}

async function resolveOpenTarget(target: DossierOpenTarget, io: DossiersCliIO, deps: DossiersCliDeps): Promise<string> {
  if (target.kind === 'url') {
    const url = new URL(target.url)
    if (url.protocol !== 'https:' || url.username || url.password) throw new DomainError('a dossier URL must use https and contain no credentials')
    return url.href
  }
  if (target.kind === 'file') {
    if (!existsSync(target.path)) throw new DomainError(`dossier file is missing: ${target.path}`)
    return target.path
  }
  const rendered = await deps.renderDecisionHtml(target)
  if (rendered.code !== 0) throw new DomainError(`could not render decision ${target.decisionId}: ${rendered.err.trim() || `exit ${rendered.code}`}`)
  const dir = join(trackStateHome(io.env ?? process.env), 'dossiers')
  ensurePrivateDirHardened(dir)
  const file = join(dir, `${target.decisionId.replace(/[^A-Za-z0-9._-]/g, '_')}.html`)
  writeFileAtomicPrivate(file, rendered.html)
  return file
}

export function cmdDossiers(rawArgs: string[], io: DossiersCliIO, deps: DossiersCliDeps): number | Promise<number> {
  if (rawArgs.includes('--help')) {
    io.out(DOSSIERS_USAGE)
    return 0
  }
  let args = rawArgs
  const roots = takeRepeatable(args, 'root')
  args = roots.rest
  const projects = takeRepeatable(args, 'project-dir')
  args = projects.rest
  const restricted = takeRepeatable(args, 'restricted')
  args = restricted.rest
  const build = () =>
    buildDossierIndex({
      ...discoveryScope(io, roots.values, projects.values),
      restricted: [...defaultRestricted(io), ...restricted.values],
      now: (deps.now ?? (() => new Date().toISOString()))(),
    })

  if (args[0] === 'open') {
    const print = takeBoolean(args.slice(1), 'print')
    const unknown = print.rest.filter((arg) => arg.startsWith('--'))
    if (unknown.length > 0) throw new DomainError(`unsupported flag(s): ${unknown.join(', ')}`)
    const handle = print.rest[0]
    if (handle === undefined || print.rest.length !== 1) {
      io.err(DOSSIERS_USAGE)
      return 2
    }
    const found = findDossier(build(), handle)
    if (found === undefined) throw new DomainError(`unknown dossier "${handle}" (list the keys with: track dossiers --all)`)
    return resolveOpenTarget(found.dossier.open, io, deps).then(
      async (target) => {
        io.out(`${target}\n`)
        if (!print.present && !(await (deps.launch ?? launchSystemOpener)(target))) {
          io.err('track: no system opener could be started; open the target above by hand\n')
        }
        return 0
      },
      (error: unknown) => {
        io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`)
        return 1
      },
    )
  }

  const workspace = takeValue(args, 'workspace')
  args = workspace.rest
  const status = takeValue(args, 'status')
  args = status.rest
  const format = takeValue(args, 'format')
  args = format.rest
  const outDir = takeValue(args, 'out-dir')
  args = outDir.rest
  const all = takeBoolean(args, 'all')
  args = all.rest
  if (args.length > 0) throw new DomainError(`unexpected dossiers argument(s): ${args.join(' ')}`)
  if (status.value !== undefined && !(STATUSES as readonly string[]).includes(status.value)) {
    throw new DomainError(`--status must be one of: ${STATUSES.join('|')} (got "${status.value}")`)
  }
  const outputFormat = format.value ?? 'text'
  if (outputFormat !== 'text' && outputFormat !== 'json' && outputFormat !== DECISION_INDEX_SCHEMA) {
    throw new DomainError(`--format must be one of: text|json|${DECISION_INDEX_SCHEMA} (got "${outputFormat}")`)
  }
  if (outDir.value !== undefined && outputFormat !== DECISION_INDEX_SCHEMA) throw new DomainError(`--out-dir requires --format ${DECISION_INDEX_SCHEMA}`)
  const filter = {
    ...(workspace.value !== undefined ? { workspace: workspace.value } : {}),
    ...(status.value !== undefined ? { status: status.value as DossierStatus } : {}),
  }
  const index = build()
  if (outputFormat === DECISION_INDEX_SCHEMA) {
    const documents = toDecisionIndexes(filterDossierIndex(index, filter))
    if (outDir.value === undefined) {
      io.out(`${JSON.stringify(documents, null, 2)}\n`)
      return 0
    }
    const dir = resolve(io.cwd, outDir.value)
    mkdirSync(dir, { recursive: true })
    for (const document of documents) {
      const file = join(dir, decisionIndexFileName(document.workspace))
      writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`)
      io.out(`${file}\n`)
    }
    return 0
  }
  if (outputFormat === 'json') {
    io.out(`${JSON.stringify(filterDossierIndex(index, filter), null, 2)}\n`)
    return 0
  }
  io.out(dossierIndexText(index, { ...filter, all: all.present }))
  return 0
}
