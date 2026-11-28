import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { readHead } from '../events/head.js'
import { EventStore } from '../events/store.js'
import { validate } from '../events/validate.js'
import { cmdEventsContains } from './events-contains.js'
import { cmdAdopt } from './adopt.js'
import { cmdCapture } from '../capture/cli.js'
import { readCaptureViewForIdentity } from '../capture/reader.js'
import { maskSecrets } from '../capture/secrets.js'
import { cmdInstallSkills } from './install-skills.js'
import { cmdDossiers } from './dossiers.js'
import { initTrackDir, resolveTrackDir, resolveTrackDirOrNull } from './resolve.js'
import { resolveJournalOfReference, type JournalReferenceResult } from './journal-reference.js'
import { cmdJournal } from './journal.js'
import { readWritePolicy } from '../write-policy.js'
import { resolveOwnerTablePolicyFile, trackStateHome } from '../state-home.js'
import { canonicalPath, identityOf, isInsideDir, isJournalIdentity, projectIdentity, tmpCeilingFor } from '../journal/identity.js'
import { deriveLabelFromIndex, readJournalIndex } from '../journal/index-store.js'
import type { EvidenceKind, RunResult } from '../model/acceptance.js'
import type { BlockerKind, BlockerScope, ResolutionRule } from '../model/blocker.js'
import type { DecisionKind, Dossier, DossierArtifact, Outcome } from '../model/decision.js'
import { assertItemLink, DomainError, type Disposition, type Gate, type ItemKind, type ItemRole, type Link, type Realization, type ReopenMotive, type ScopeDecl, type SpecStatus } from '../model/item.js'
import type { Bucket } from '../report/buckets.js'
import type { ItemReportStatus } from '../model/report-status.js'
import { displayText, formatRows, type Format } from '../report/format.js'
import { Track } from '../track.js'
import type { ActorId, Provenance } from '../events/types.js'
import {
  BLOCKER_KINDS,
  BLOCKER_SCOPES,
  DECISION_KINDS,
  DISPOSITIONS,
  EVIDENCE_KINDS,
  GATES,
  ITEM_KINDS,
  ITEM_ROLES,
  REALIZE_TARGETS,
  REOPEN_MOTIVE_VALUES,
  RESOLUTION_RULES,
  RESULTS,
  ROLE_CHANGE_TARGETS,
  SPEC_TARGETS,
  type WorkEvent,
} from '../ingest/contract.js'
import { ingest, type IngestContext } from '../ingest/ingest.js'
import { applyRestructurePlan, type RestructurePlan } from './restructure-apply.js'
import { TrackReader } from '../read/contract.js'
import { queryText, reportInline, reportText, resolveHandle, statusText, type ReportPeriodSelection } from '../read/commands.js'
import { auditOwnerTable, formatOwnerTableNoJournalMessage } from '../report/owner-table.js'
import { buildQualifiedOwnerTable, renderQualifiedOwnerTable } from '../report/owner-table-qualified.js'
import { STATUS_LEVELS } from '../report/status-by-level.js'
import { renderSnapshot } from '../report/snapshot.js'
import { VERSION } from '../version.js'
import { durableWorkspaceId } from '../workspace-id.js'
import { desyncFindings, evaluateDesync } from './desync.js'

export interface CliIO {
  cwd: string
  out: (s: string) => void
  err: (s: string) => void
  /** Optional process environment injection for adapter/config isolation in embedders and tests. */
  env?: NodeJS.ProcessEnv
  /** Optional stdin content injection for `--stdin` commands in tests. */
  stdin?: string
}

/**
 * A resolved CLI context: the caller's `io` plus the single `.track/events.jsonl` path resolved ONCE
 * (nearest-ancestor `.track`, or an explicit `--track-dir`/`TRACK_DIR`) — so every handler reads and
 * writes the SAME store and a subdir write can never land in a stray sidecar. `io.cwd` is still used
 * for git/actor and relative file resolution; `eventsPath` is the source of truth for the log.
 */
interface Ctx {
  io: CliIO
  eventsPath: string
  writerTokenFile?: string | undefined
}

type Flags = Record<string, string | true>

const USAGE = `usage: track <command>
  --help | help
  global read/store override: --track-dir <directory-containing-events.jsonl> (or TRACK_DIR)
    may appear before or after the command; it redirects reads AND writes to that directory
  global write-policy token: --writer-token-file <path> (or TRACK_WRITER_TOKEN)
    may appear before or after the command; presents the exclusive writer token
  --version | -v
  init
  journal which [--format json|text] | designate <dir> [--by <name>] | attach --to <dir> | declare-writer --holder <name> [--token-file <path>] | takeover --holder <name> --reason <text> [--token-file <path>] | release | status [--format json|text]
  capture add|register|status|list|remind|classify|inscribe|acknowledge ...
  item new --kind <feature|bug|chore> --title <t> --workspace <w> [--body <b>] [--parent <id>] [--role <workpackage|spec-phase|stream>] [--accountable <a>] [--responsible <a,a>] [--link <kind=locator>] (repeatable --link; trim actor IDs; blank responsible members are dropped)
  item link <itemId> --kind <kind> --locator <locator> [--reason <text>] [--client-token <t>] (attach one link/pin to an existing item; kind spec-exempt requires --reason)
  item reparent <itemId> [--parent <pid>] [--detach]
  item set-raci <itemId> [--accountable <a>] [--responsible <a,a>] [--client-token <t>] (trimmed blank members are rejected, unlike item new)
  item set-role <itemId> <workpackage|stream>
  item report-set <itemId> --json <report-metadata-json> (full replacement; {} clears metadata)
  item scope-declare <itemId> [--allowed <glob,glob>] [--forbidden <...>] [--conditional <...>] [--scope <json>]
  item spec-amend <itemId> --base-hash <h> --result-hash <h> --patch <json> [--decision-id <id>] [--live-doc-ref <r>] [--proposal-ref <r>] [--summary <s>] [--client-token <t>]
  item spec <itemId> <to-specify|specified>
  item realize <itemId> <in-progress|done|cancelled>
  item reopen <itemId> --motive <closed-without-owner-uat|regression-observed> --reason <r> [--client-token <t>]
  item assign-code <itemId> --code <c> [--client-token <t>]
  item show <itemId>
  item ls [--workspace <w>] [--kind <feature|bug|chore>] [--format json|text|md]
  demand raise (--text <text> | --stdin) [--title <t>] [--type <feature|defect|chore>] [--workspace <w>] [--source <human|agent|h2a|import|external>] [--key <k>]
  demand number <demandId> --number <n> [--summary <s>] [--requested-stage <stage>]
  demand summary <demandId> --summary <s> [--requested-stage <stage>]
  demand archive <demandId> --decision-id <id> --reason <r>
  demand eta <demandId> --target-stage <stage> (--when <date> --source <measured|committed|unknown> | --delivered) [--target-label <l>] [--by <actor>] [--reason <r>] [--rebaseline-decision <id>]
  decision new --kind <orientation|commitment> --title <t> --workspace <w> --targets <id,id> --context <c> --options-json <json> --recommendation <optionId> --rationale <r> [--accountable <a>] [--engagement-ref <e>]
  decision ls [--workspace <w>] [--outcome <pending|go|no-go|deferred>] [--format json|text|md] [--commit <sha>]
  decision number (<decisionId> | --all-unnumbered)
  decision outcome <decisionId> deferred
  decision select <decisionId> <optionId> [--outcome <go|no-go>]
  decision dossier <decisionId> [--context <c>] [--options-json <json> --recommendation <optionId> --rationale <r>]
  decision disposition <itemId> <orientation|commitment> <required|skipped|not-applicable>
  decision add-artifact <decisionId> --kind <h2a-decision-dossier|rendered-view|mockup> [--negotiation-ref <n>] [--dossier-hash <h>] [--view-ref <v>] [--source-dossier-hash <h>] [--label <l>] [--client-token <t>]
  blocker raise --target <id> --kind <decision|dependency> [--ref <id>] [--reason <r>] [--rule <linked-done|linked-accepted|manual>] [--scope <intra|extra>] [--engagement-ref <e>] [--owner <actor>]
  blocker resolve <blockerId>
  blocker resolve-external --engagement-ref <e>
  accept criterion <itemId> --statement <s>
  accept link <criterionId> --kind <unit|integration|e2e|manual> --locator <l>
  accept run <evidenceId> --result <pass|fail> [--commit <c>] [--env <e>] [--runner <r>]
  accept run --from <report> --format <junit|json> [--commit <c>] [--env <e>] [--runner <r>]
  accept waive <criterionId> --reason <r>
  consolidate --items <id,id> --commit <mergeCommit> [--client-token <t>]
  priority assess <itemId> --ubv <n> --tc <n> --rr <n> --js <n>
  report [--status-table] [--scope <container-id|code|label>] [--since <sha|YYYY-MM-DD> [--until <sha|YYYY-MM-DD>]|--period <today|week|month|all|last-week|last-day>] [--decisions] [--require-accepted] [--active-roster] [--wp|--flat] [--inline] [--width <n>] [--level <spec|plan|wp|lot|task>] [--raw] [--resolve <handle>] [--sub-wp] [--lang <bcp47>] [--format json|text|md] [--commit <sha>] [--now <iso>]
  snapshot [--require-accepted] [--format json|text|md] [--commit <sha>]
  export-graph [--repo-key <repo:key>] [--source-id <id>] [--observed-at <iso>]
  query [--kind <k>] [--role <workpackage|spec-phase|stream>] [--workspace <w>] [--bucket <AWAITED|DROPPED|DONE|TO-DO>] [--realization <r>] [--acceptance <a>] [--format json|text|md] [--commit <sha>]
  workspace-activity --workspace <id> [--baseline-commit <sha>] [--now <iso>] [--idle-ms <ms>] [--format json|text]
  scope validate --workspace <id> [--baseline-commit <sha>] [--content <path>] [--locator <l>] [--claimed-item <id>] [--infer-delivered-out-of-scope] [--format json|text]
  validate [--commit <sha>]
  reseal
  events-contains --base <log> --candidate <log> [--format json|text]
  audit [--format json|text]
  focus <decision-id> --workspace <w> [--format terminal|md|html|json] [--baseline-commit <sha>]
  branch import <BRANCH.md> [--commit <sha>]
  adopt plan [--out <file>] [--now <iso>] [--commit <sha>] [--policy <path>]
  adopt apply <plan.json> [--writer-token-file <path>] [--now <iso>] [--commit <sha>] [--policy <path>]
  restructure apply --plan <plan.json>
  ingest <file.jsonl> --workspace <w>
  install-skills --host <claude|codex|gemini|agy|all> [--scope user|project] [--force]
  workspace-id [--cwd <path>]
  dossiers [--root <dir>]... [--workspace <name>] [--status awaiting|deferred|decided|unknown] [--restricted <text>]... [--all] [--format text|json|decision-index/v1 [--out-dir <dir>]] | open <key> [--print] (every decision dossier, grouped by git project; read-only; dossiers --help for details)
`

// Write enums (ITEM_KINDS, SPEC_TARGETS, REALIZE_TARGETS, DECISION_KINDS, GATES, DISPOSITIONS,
// BLOCKER_KINDS, RESOLUTION_RULES, EVIDENCE_KINDS, RESULTS) are sourced from the ingest contract — the
// SINGLE source, so the CLI's `oneOf` checks and the WorkEvent mapper cannot diverge on accepted values.
// (`linked-accepted` openness is DERIVED at report/query time vs `--commit`, v2.2a hybrid-A; see
// src/report/blocker-status.ts.) Only CLI/read-projection enums stay local:
const REALIZATIONS = ['to-do', 'in-progress', 'done', 'cancelled', 'rejected'] as const
const FROM_FORMATS = ['junit', 'json'] as const
const BUCKETS_ARG = ['AWAITED', 'DROPPED', 'DONE', 'TO-DO'] as const
const DECISION_OUTCOMES = ['pending', 'go', 'no-go', 'deferred'] as const
// `n/a` is decision-only; `query` projects non-decision rows, so it would never match.
const ACCEPTANCES = ['fail', 'waived', 'unknown', 'stale', 'pass'] as const
// The DossierArtifact discriminator (M5 §3.1). CLI-local: the union SHAPE is validated fail-closed in the
// facade (`assertDossierArtifact`); this only gates the surface flag so an unknown --kind fails at the
// CLI boundary rather than assembling a half-built artifact.
const DOSSIER_ARTIFACT_KINDS = ['h2a-decision-dossier', 'rendered-view', 'mockup'] as const

function eventsPathOf(trackDir: string): string {
  return join(trackDir, 'events.jsonl')
}
function store(ctx: Ctx): EventStore {
  return new EventStore(ctx.eventsPath, {
    ...(ctx.writerTokenFile !== undefined ? { writerTokenFile: ctx.writerTokenFile } : {}),
    ...(ctx.io.env !== undefined ? { env: ctx.io.env } : {}),
  })
}
function gitHead(cwd: string): string {
  try {
    // stdio: silence git's own stderr (off-repo, rev-parse fails — we fall back to 'HEAD').
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return 'HEAD'
  }
}

/**
 * CLI-boundary normalization for `--commit <c>`. The acceptance baseline is compared LITERALLY in
 * `src/accept/status.ts` (a recorded run's `commit` must equal the report's `baselineCommit`), so the
 * two ends must agree on the SAME string. The omitted default already resolves HEAD via `gitHead`,
 * but an EXPLICIT `--commit HEAD` (or a branch / short SHA) used to reach the compare verbatim — never
 * matching a run recorded under the resolved 40-char SHA → criterion `stale`, item never accepts.
 *
 * So: undefined → `gitHead(cwd)` (current HEAD SHA, same as the default). Otherwise `git rev-parse <c>`
 * resolves `HEAD`, symbolic refs, and short SHAs to the full SHA; a full SHA passes through unchanged.
 * If rev-parse fails (not a git repo / bad ref) we return `c` VERBATIM — never crash, and preserve the
 * pre-existing behavior for non-git dirs and odd literal tokens (e.g. test fixtures like `c1`).
 */
function resolveCommit(cwd: string, c: string | undefined): string {
  if (c === undefined) return gitHead(cwd)
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${c}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return c
  }
}

interface ReportBoundary {
  at: string
  ref: string | null
}

/** A calendar date is a local civil day at the CLI boundary, then emitted as an absolute instant. */
function resolveReportDate(raw: string, upper: boolean): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const value = new Date(year, month - 1, day, upper ? 23 : 0, upper ? 59 : 0, upper ? 59 : 0, upper ? 999 : 0)
  if (value.getFullYear() !== year || value.getMonth() !== month - 1 || value.getDate() !== day) return undefined
  return value.toISOString()
}

/** Resolve a date or commit selector strictly: period bounds must never silently degrade into a literal. */
function resolveReportBoundary(cwd: string, raw: string, flag: '--since' | '--until'): ReportBoundary {
  const date = resolveReportDate(raw, flag === '--until')
  if (date !== undefined) return { at: date, ref: null }
  try {
    const ref = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${raw}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const at = execFileSync('git', ['show', '-s', '--format=%cI', ref], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (Number.isNaN(Date.parse(at))) throw new Error('invalid committer date')
    return { at, ref }
  } catch {
    throw new DomainError(`${flag} must be a YYYY-MM-DD date or a resolvable commit`)
  }
}

function localDayStart(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate())
}

function localDayEnd(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 23, 59, 59, 999)
}

function namedReportPeriod(raw: string, now: string): ReportPeriodSelection {
  const clock = new Date(now)
  if (Number.isNaN(clock.getTime())) throw new DomainError('--now must be an ISO timestamp')
  // Amendment D4 — rolling windows: exact instant bounds off the single
  // captured report time (no calendar rounding), printed with time and offset.
  if (raw === 'last-week' || raw === 'last-day') {
    const spanMs = raw === 'last-week' ? 7 * 86_400_000 : 86_400_000
    return {
      requested: raw,
      from: new Date(clock.getTime() - spanMs).toISOString(),
      to: clock.toISOString(),
      fromRef: null,
      toRef: null,
    }
  }
  if (raw === 'all') return { requested: raw, fromRef: null, toRef: null }
  let from: Date
  let to: Date
  if (raw === 'today') {
    from = localDayStart(clock)
    to = localDayEnd(clock)
  } else if (raw === 'week') {
    const start = localDayStart(clock)
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7)) // Monday, in local time
    from = start
    to = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999)
  } else {
    from = new Date(clock.getFullYear(), clock.getMonth(), 1)
    to = new Date(clock.getFullYear(), clock.getMonth() + 1, 0, 23, 59, 59, 999)
  }
  return { requested: raw, from: from.toISOString(), to: to.toISOString(), fromRef: null, toRef: null }
}

function resolveReportPeriod(flags: Flags, cwd: string, now: string, defaultNamed?: string): ReportPeriodSelection | undefined {
  const since = opt(flags, 'since')
  const until = opt(flags, 'until')
  // Amendment D4 — a status-table request without an explicit selector uses
  // `last-week`; an explicit user period always wins.
  const explicitPeriod = opt(flags, 'period')
  const named = explicitPeriod ?? (since !== undefined || until !== undefined ? undefined : defaultNamed)
  if (since !== undefined && named !== undefined) throw new DomainError('--since and --period are mutually exclusive')
  if (until !== undefined && since === undefined) throw new DomainError('--until requires --since')
  if (named !== undefined) {
    return namedReportPeriod(oneOf(named, ['today', 'week', 'month', 'all', 'last-week', 'last-day'], '--period'), now)
  }
  if (since === undefined) return undefined
  const lower = resolveReportBoundary(cwd, since, '--since')
  const upper = until === undefined ? undefined : resolveReportBoundary(cwd, until, '--until')
  if (upper !== undefined && Date.parse(lower.at) > Date.parse(upper.at)) {
    throw new DomainError('--since must not be after --until')
  }
  return {
    requested: until === undefined ? since : `${since}..${until}`,
    from: lower.at,
    ...(upper !== undefined ? { to: upper.at } : {}),
    fromRef: lower.ref,
    toRef: upper?.ref ?? null,
  }
}

function remoteKeyFromUrl(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '')
  const sshUrl = trimmed.match(/^ssh:\/\/(?:[^@]+@)?([^/\s]+)(\/.+)$/i)
  if (sshUrl) {
    const host = sshUrl[1] ?? ''
    const path = (sshUrl[2] ?? '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (host && path) return `${host}/${path}`
  }
  const https = trimmed.match(/^https?:\/\/([^/\s]+)(\/.+)$/i)
  if (https) {
    const host = https[1] ?? ''
    const path = (https[2] ?? '').replace(/^\/+/, '').replace(/\/+$/, '')
    if (host && path) return `${host}/${path}`
  }
  const scp = trimmed.match(/^(?:[^@]+@)?([^:/\s]+):(?!\/\/)(.+)$/)
  if (scp) {
    const host = scp[1] ?? ''
    const path = (scp[2] ?? '').replace(/^\/+/, '').replace(/\/+$/, '').replace(/:/g, '/')
    if (host && path) return `${host}/${path}`
  }
  return undefined
}

function graphRepoKey(cwd: string): string {
  let root = cwd
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    root = cwd
  }
  try {
    const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const key = remoteKeyFromUrl(remoteUrl)
    if (key !== undefined) return `repo:${key}`
  } catch {
    /* fall through to local key */
  }
  const absRoot = resolve(root)
  const name = basename(absRoot)
  const hash = createHash('sha256').update(absRoot).digest('hex').slice(0, 8)
  return `repo:local/${name}@${hash}`
}

// D3: CLI writes are attributed to the LOCAL USER (never the reserved `'system'`), with `cli`
// provenance — so the immutable log honestly distinguishes a human-CLI write from an agent one.
const CLI_PROV: Provenance = { transport: 'cli', proposed: false, auth: 'local-user' }

function cliActor(cwd: string): ActorId {
  try {
    const email = execFileSync('git', ['config', 'user.email'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (email) return `human:${email}`
  } catch {
    /* not a repo / git absent — fall through */
  }
  const user = process.env['USER'] ?? process.env['USERNAME']
  return user ? `human:${user}` : 'cli:unknown'
}

/** A writer Track for CLI commands — attributed to the local user with `cli` provenance (D3). */
function writeTrack(ctx: Ctx): Track {
  return new Track(store(ctx), { by: cliActor(ctx.io.cwd), prov: CLI_PROV })
}

function parseFlags(args: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function req(flags: Flags, key: string): string {
  const v = flags[key]
  if (typeof v !== 'string') throw new DomainError(`missing required --${key}`)
  return v
}
function opt(flags: Flags, key: string): string | undefined {
  const v = flags[key]
  return typeof v === 'string' ? v : undefined
}
function num(flags: Flags, key: string): number {
  const n = Number(req(flags, key))
  if (Number.isNaN(n)) throw new DomainError(`--${key} must be a number`)
  return n
}

function dossierOptions(raw: string): Dossier['options'] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new DomainError('--options-json must be a JSON array of existing Option objects')
  }
  if (!Array.isArray(parsed)) {
    throw new DomainError('--options-json must be a JSON array of existing Option objects')
  }
  return parsed as Dossier['options']
}
/** Validate a positional/flag against an allowed enum (CLI-boundary input validation). */
function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], name: string): T {
  if (value === undefined || !(allowed as readonly string[]).includes(value)) {
    throw new DomainError(`${name} must be one of: ${allowed.join('|')} (got ${value === undefined ? '<none>' : `"${value}"`})`)
  }
  return value as T
}
function fmt(flags: Flags): Format {
  return oneOf(opt(flags, 'format') ?? 'text', ['json', 'text', 'md'], '--format')
}

function assertBooleanFlag(flags: Flags, key: string): boolean {
  const value = flags[key]
  if (value === undefined) return false
  if (value !== true) throw new DomainError(`--${key} does not accept a value`)
  return true
}

function assertOnlyFlags(flags: Flags, allowed: readonly string[]): void {
  const allow = new Set(allowed)
  const unknown = Object.keys(flags).filter((key) => !allow.has(key)).sort()
  if (unknown.length > 0) throw new DomainError(`unsupported flag(s): ${unknown.map((key) => `--${key}`).join(', ')}`)
}

function assertValueFlag(flags: Flags, name: string): void {
  if (flags[name] === true) throw new DomainError(`--${name} requires a value`)
}

/**
 * Pull a global `--track-dir <path>` out of argv BEFORE per-command parsing, so it works regardless
 * of where the user places it. Returns the value (if any) and the argv with that flag removed.
 */
function extractTrackDirFlag(argv: string[]): { trackDirFlag?: string; rest: string[] } {
  const rest: string[] = []
  let trackDirFlag: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--track-dir') {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        trackDirFlag = next
        i++
        continue
      }
    }
    rest.push(a)
  }
  return trackDirFlag !== undefined ? { trackDirFlag, rest } : { rest }
}

/**
 * Pull a global `--writer-token-file <path>` out of argv BEFORE per-command parsing (plan/07 Lot 3),
 * mirroring `extractTrackDirFlag`. Fails closed when `--writer-token-file` is passed without a path.
 */
function extractWriterTokenFileFlag(
  argv: string[],
  cwd: string,
): { writerTokenFile?: string; rest: string[] } {
  const rest: string[] = []
  let writerTokenFile: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--writer-token-file') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new DomainError('--writer-token-file requires a path')
      }
      writerTokenFile = isAbsolute(next) ? next : resolve(cwd, next)
      i++
      continue
    }
    rest.push(a)
  }
  return writerTokenFile !== undefined ? { writerTokenFile, rest } : { rest }
}

/**
 * Request-lifecycle Part 1 (Lot L2) — pull a REPEATABLE value flag's occurrences out of argv.
 * `parseFlags` keeps only the LAST occurrence of a repeated key, so `item new --link a --link b`
 * needs the pairs extracted BEFORE the standard single-value parse. Fail-closed on a missing value.
 */
function extractRepeatableFlag(args: string[], key: string): { values: string[]; rest: string[] } {
  const values: string[] = []
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === `--${key}`) {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new DomainError(`--${key} requires a value`)
      }
      values.push(next)
      i++
      continue
    }
    rest.push(a)
  }
  return { values, rest }
}

const REPORT_USAGE = `usage: track report [--owner-table [--strict]] [--status-table] [--scope <container-id|code|label>] [--since <sha|YYYY-MM-DD> [--until <sha|YYYY-MM-DD>] | --period <today|week|month|all|last-week|last-day>] [--raw] [--wp] [--flat] [--inline|--width <40..240>] [--decisions] [--active-roster] [--require-accepted] [--resolve <handle>] [--commit <sha>] [--now <iso>] [--sub-wp] [--lang <bcp47>] [--format json|text|md] [--track-dir <directory-containing-events.jsonl>]

--owner-table is the default owner report: it renders the qualified owner status table with its declared scope header, 8-column table, unnumbered demands to attach, and pending decisions; --strict restores the all-or-nothing refusal on any per-element gap.

--status-table selects the validated four-section report: À-FAIRE carries WP · av. · étape · statut · à faire · bloqué · prochaine action over a rolling last-week window by default (an explicit period always wins). Stage/status are neutral codes over recorded evidence; missing information is flagged, never colored. It preserves DÉCISIONS and supports scoped Markdown.

--scope selects one exact role-container by its id, durable assigned code, or current derived label. The selected container and all descendants are rendered through the same four-section report; unknown or ambiguous selectors fail loudly.

--resolve <handle> resolves a report handle (a positional [n.m] row handle, or a D#/Q# dossier number) back to its item id. It is the one command the report documents for acting on a row without printing a ULID in a column. Handles are positional and per-report: resolve them against the same log and baseline the report was rendered from.

Rebind the exact rendering context with --scope/--period/--since/--until/--now/--sub-wp (a status-table resolve without a selector uses last-week, like the report). The report header prints the bound command. --expect-events <n> and --expect-head <sha> pin the journal revision the report was rendered from; a moved journal is refused rather than resolved against the wrong rows.

--sub-wp lists sub-WP rows beside their parent. Without it, sub-levels are aggregated into their parent on a long window (>= 14 days) and listed on a short one — the WP is the reading unit of a long report.

--now <iso> pins the clock used by a named period and, without a selector, the whole-log upper bound. Without it, whole-log and --since reports stop at the journal head.

--since accepts a local YYYY-MM-DD date or a git commit (using its committer date); --until closes a --since range. --period today|week|month|all|last-week|last-day is the named alternative ('week' stays the current calendar week; last-week/last-day are rolling 7 days/24 h off a single captured report time). --since and --period are mutually exclusive. A selected period changes FAIT only: À-FAIRE remains the full current open-work projection. A status-table request without an explicit selector uses last-week; an explicit user period always wins.

--lang <bcp47> selects the human labels of the new stage/status surface from a per-language lexicon (any tag is accepted; an unprepared language renders the neutral codes). It changes no ids, order, period, percentages, handles, or selectable options. Machine codes, ids and evidence locators stay intact.

--track-dir is a global override and may appear before or after the command. It selects the directory that contains events.jsonl; it is especially useful for a read-only fixture. TRACK_DIR is the environment equivalent.
`

export function runCli(rawArgv: string[], io: CliIO): number | Promise<number> {
  const { trackDirFlag, rest: argvAfterTrackDir } = extractTrackDirFlag(rawArgv)
  let writerTokenFile: string | undefined
  let argv: string[]
  try {
    const extracted = extractWriterTokenFileFlag(argvAfterTrackDir, io.cwd)
    writerTokenFile = extracted.writerTokenFile
    argv = extracted.rest
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    io.err(`error: ${maskSecrets(rawMsg).text}\n`)
    return 1
  }
  const cmd = argv[0]
  const rest = argv.slice(1)
  if (cmd === '--help' || cmd === 'help' || cmd === undefined) {
    io.out(USAGE)
    return 0
  }
  if (cmd === 'report' && rest.length === 1 && rest[0] === '--help') {
    io.out(REPORT_USAGE)
    return 0
  }
  const trackDirEnv = (io.env ?? process.env)['TRACK_DIR']
  const resolveOpts = {
    cwd: io.cwd,
    ...(trackDirFlag !== undefined ? { flag: trackDirFlag } : {}),
    ...(trackDirEnv !== undefined ? { env: trackDirEnv } : {}),
  }
  try {
    // `decision ls` is an inspection surface, not a write verb. Route it through the same serve-empty
    // read path as report/query so it never creates a sidecar and can be used by a fresh reporting agent.
    if (cmd === 'decision' && rest[0] === 'ls') {
      const trackDir = resolveTrackDirOrNull(resolveOpts)
      if (trackDir === null) {
        io.err(
          `track: no .track resolved from ${io.cwd}. Run \`track init\` to create one ` +
            `(the ONLY command that does), or pass --track-dir / TRACK_DIR. Serving an empty view.\n`,
        )
      }
      return cmdDecisionLs(rest, {
        io,
        eventsPath: trackDir !== null ? eventsPathOf(trackDir) : eventsPathOf(join(resolve(io.cwd), '.track')),
        writerTokenFile,
      })
    }
    // `demand raise` and `decision number` resolve their journal via `resolveJournalOfReference`
    // (spec DS-6: main checkout from a linked worktree, temp-root ceiling included, never falling
    // back to `resolveTrackDir`).
    if (cmd === 'demand' && rest[0] === 'raise') {
      const ref = resolveJournalOfReference({ ...resolveOpts, processEnv: io.env ?? process.env })
      if (ref.trackDir === null) {
        throw new DomainError(formatOwnerTableNoJournalMessage(io.cwd, ref.reason))
      }
      return cmdDemandRaise(rest.slice(1), { io, eventsPath: eventsPathOf(ref.trackDir), writerTokenFile })
    }
    if (cmd === 'decision' && rest[0] === 'number') {
      const ref = resolveJournalOfReference({ ...resolveOpts, processEnv: io.env ?? process.env })
      if (ref.trackDir === null) {
        throw new DomainError(formatOwnerTableNoJournalMessage(io.cwd, ref.reason))
      }
      return cmdDecisionNumber(rest.slice(1), { io, eventsPath: eventsPathOf(ref.trackDir), writerTokenFile })
    }
    switch (cmd) {
      case '--version':
      case '-v':
      case 'version':
        io.out(`${VERSION}\n`)
        return 0
      case 'init': {
        // The ONLY command that creates a `.track` — at cwd/.track (or an explicit override).
        const dir = initTrackDir(resolveOpts)
        mkdirSync(dir, { recursive: true })
        io.out(`Initialized .track/ in ${dirname(dir)}\n`)
        return 0
      }
      case 'install-skills':
        // Deploys the in-repo `skills/` bundle onto a host agent's native location ON DEMAND. It
        // touches no `.track` store, so it dispatches alongside `init` (before store resolution).
        return cmdInstallSkills(rest, io)
      case 'workspace-id':
        // Prints the durable, multi-worktree workspace id (WP4) for the repo at `--cwd` (default
        // io.cwd). A PURE read of git metadata — touches no `.track` store, so it dispatches here
        // alongside `init`/`install-skills`, before store resolution.
        return cmdWorkspaceId(rest, io)
      case 'dossiers':
        // The panel already knows the selected decision's journal. Render it without another scan.
        if (rest[0] === 'render' && !rest.includes('--help')) {
          const trackDir = resolveTrackDirOrNull(resolveOpts)
          if (trackDir === null) {
            io.err('error: no Track journal for the selected decision\n')
            return 3
          }
          return cmdFocus([...rest.slice(1), '--format', 'html'], { io, eventsPath: eventsPathOf(trackDir) }, 'track-record')
        }
        return cmdDossiers(rest, io, {
          renderDecisionHtml: async (target) => {
            const out: string[] = []
            const err: string[] = []
            const code = await cmdFocus(
              [target.decisionId, '--workspace', target.workspace, '--format', 'html'],
              {
                io: { cwd: dirname(target.trackDir), out: (s) => out.push(s), err: (s) => err.push(s), ...(io.env !== undefined ? { env: io.env } : {}) },
                eventsPath: eventsPathOf(target.trackDir),
              },
              'track-record',
            )
            return { code, html: out.join(''), err: err.join('') }
          },
        })
      case 'events-contains':
        // PURE record-only event-id containment (DESIGN Lot B, B0b) over two EXPLICIT `.track` log
        // PATHS. Git-free AND store-free: it never resolves a `.track` dir (the paths are supplied),
        // so it dispatches here alongside install-skills/workspace-id, before store resolution.
        return cmdEventsContains(rest, io)
      case 'adopt':
        return cmdAdopt(rest, io, resolveOpts, resolveCommit, cliActor, writerTokenFile)
      case 'journal':
        // Journal of reference inspection, designation/attachment (lot 4a), and write policy (lot 3a).
        return cmdJournal(rest, io, { ...resolveOpts, processEnv: io.env ?? process.env }, writerTokenFile)
      case 'capture':
        // Capture queue, registry, classification, inscription, and acknowledgement (lot 3a).
        return cmdCapture(rest, io, { ...resolveOpts, processEnv: io.env ?? process.env }, cliActor, writerTokenFile)
      // READ commands SERVE-EMPTY (launch/serve alignment): they resolve via the non-throwing
      // `resolveTrackDirOrNull`, so an unadopted repo yields rc=0 + an honest-empty view + a stderr
      // `track init` hint, never a boot crash. NEVER creates. A bad EXPLICIT override still throws
      // (user error → the outer catch → rc=1). The reader over a nonexistent log already reads empty.
      case 'report': {
        if (rest.includes('--owner-table')) {
          const ref = resolveJournalOfReference({ ...resolveOpts, processEnv: io.env ?? process.env })
          const ctx: Ctx = {
            io,
            eventsPath:
              ref.trackDir !== null
                ? eventsPathOf(ref.trackDir)
                : eventsPathOf(join(resolve(io.cwd), '.track')),
          }
          return cmdReport(rest, ctx, ref.trackDir === null, ref)
        }
        const trackDir = resolveTrackDirOrNull(resolveOpts)
        const ctx: Ctx = {
          io,
          eventsPath: trackDir !== null ? eventsPathOf(trackDir) : eventsPathOf(join(resolve(io.cwd), '.track')),
        }
        return cmdReport(rest, ctx, trackDir === null)
      }
      case 'snapshot':
      case 'export-graph':
      case 'query':
      case 'validate':
      case 'scope':
      case 'focus':
      case 'audit':
      case 'workspace-activity': {
        const trackDir = resolveTrackDirOrNull(resolveOpts)
        if (trackDir === null) {
          io.err(
            `track: no .track resolved from ${io.cwd}. Run \`track init\` to create one ` +
              `(the ONLY command that does), or pass --track-dir / TRACK_DIR. Serving an empty view.\n`,
          )
        }
        // null ⇒ bind a NONEXISTENT cwd/.track/events.jsonl: reads return empty, and no write occurs
        // (reads never create), so nothing is materialized on disk.
        const ctx: Ctx = {
          io,
          eventsPath: trackDir !== null ? eventsPathOf(trackDir) : eventsPathOf(join(resolve(io.cwd), '.track')),
        }
        switch (cmd) {
          case 'snapshot':
            return cmdSnapshot(rest, ctx)
          case 'export-graph':
            return cmdExportGraph(rest, ctx)
          case 'query':
            return cmdQuery(rest, ctx)
          case 'validate':
            return cmdValidate(rest, ctx, trackDir === null)
          case 'scope':
            return cmdScope(rest, ctx)
          case 'focus':
            // The ONLY async command (dynamic `import('../focus-vendor/index.js')`); it returns a Promise<number>
            // and OWNS its full error→rc map internally (the outer sync try/catch can't see async
            // rejections). `runCli` returns `number | Promise<number>`; `bin.ts` awaits it.
            return cmdFocus(rest, ctx)
          case 'workspace-activity':
            return cmdWorkspaceActivity(rest, ctx)
          case 'audit':
            return cmdAudit(rest, ctx)
        }
        io.err(USAGE)
        return 2
      }
      // Every MUTATING command resolves the nearest-ancestor `.track` and FAILS LOUD if none exists. The
      // USAGE/rc=2 branch for an UNKNOWN command is reached BEFORE resolution (a typo must not be masked
      // by a "no .track" error), so `resolveTrackDir` runs only for a recognized command.
      case 'item':
      case 'demand':
      case 'decision':
      case 'blocker':
      case 'accept':
      case 'consolidate':
      case 'priority':
      case 'branch':
      case 'restructure':
      case 'ingest':
      case 'reseal': {
        const ctx: Ctx = { io, eventsPath: eventsPathOf(resolveTrackDir(resolveOpts)), writerTokenFile }
        switch (cmd) {
          case 'item':
            return cmdItem(rest, ctx)
          case 'demand':
            return cmdDemand(rest, ctx)
          case 'restructure':
            return cmdRestructure(rest, ctx)
          case 'decision':
            return cmdDecision(rest, ctx)
          case 'blocker':
            return cmdBlocker(rest, ctx)
          case 'accept':
            return cmdAccept(rest, ctx)
          case 'consolidate':
            return cmdConsolidate(rest, ctx)
          case 'priority':
            return cmdPriority(rest, ctx)
          case 'branch':
            return cmdBranch(rest, ctx)
          case 'ingest':
            return cmdIngest(rest, ctx)
          case 'reseal':
            // Mutating like the group it dispatches in (it rewrites the log + head under the lock);
            // unlike a read, it must NOT serve-empty — resealing a nonexistent store is a user error.
            return cmdReseal(rest, ctx)
        }
        // unreachable — the outer case list and this inner switch are identical
        io.err(USAGE)
        return 2
      }
      default:
        io.err(USAGE)
        return 2
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    io.err(`error: ${maskSecrets(rawMsg).text}\n`)
    return 1
  }
}

function rowsOut(rows: unknown[], format: Format, io: CliIO): void {
  io.out(format === 'json' ? `${JSON.stringify(rows, null, 2)}\n` : formatRows(rows as never, format))
}

/**
 * `track workspace-id [--cwd <path>]` — print the durable, machine- & path-independent workspace id
 * (WP4) for the git repo at `--cwd` (default the CLI cwd). On a git repo it prints `ws:<sha256>` (rc=0);
 * a non-git dir is out of scope, so it prints an honest stderr line + rc=1 (no machine+path fallback).
 * Touches no `.track` store.
 */
function cmdWorkspaceId(args: string[], io: CliIO): number {
  const { flags } = parseFlags(args)
  const target = opt(flags, 'cwd') ?? io.cwd
  const cwd = isAbsolute(target) ? target : resolve(io.cwd, target)
  const id = durableWorkspaceId(cwd)
  if (id === undefined) {
    io.err(`track: not a git repo — no durable workspace id (${cwd})\n`)
    return 1
  }
  io.out(`${id}\n`)
  return 0
}

function cmdItem(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'report-set') {
    assertOnlyFlags(flags, ['json'])
    assertValueFlag(flags, 'json')
    if (positional.length !== 1) throw new DomainError('item report-set requires one itemId')
    let value: unknown
    try { value = JSON.parse(req(flags, 'json')) } catch { throw new DomainError('--json must be valid JSON') }
    track.setReportStatus(positional[0]!, value as ItemReportStatus)
    io.out('ok\n')
    return 0
  }
  if (sub === 'eta') {
    assertOnlyFlags(flags, ['target-stage', 'target-label', 'when', 'source', 'by', 'reason', 'rebaseline-decision', 'delivered'])
    if (positional.length !== 1) throw new DomainError('item eta requires one itemId')
    const delivered = assertBooleanFlag(flags, 'delivered')
    track.setItemEta(positional[0]!, {
      targetStage: req(flags, 'target-stage') as never,
      ...(delivered
        ? {
            delivered: true,
            ...(opt(flags, 'when') !== undefined ? { when: req(flags, 'when') } : {}),
            ...(opt(flags, 'source') !== undefined ? { source: req(flags, 'source') as never } : {}),
          }
        : {
            when: req(flags, 'when'),
            source: req(flags, 'source') as never,
          }),
      ...(opt(flags, 'target-label') !== undefined ? { targetLabel: req(flags, 'target-label') } : {}),
      ...(opt(flags, 'by') !== undefined ? { by: req(flags, 'by') } : {}),
      ...(opt(flags, 'reason') !== undefined ? { reason: req(flags, 'reason') } : {}),
      ...(opt(flags, 'rebaseline-decision') !== undefined ? { rebaselineDecisionId: req(flags, 'rebaseline-decision') } : {}),
    })
    io.out('ok\n')
    return 0
  }
  if (sub === 'new') {
    // Request-lifecycle Part 1 (Lot L2) — `--link <kind=locator>` is REPEATABLE (parseFlags keeps only
    // the LAST occurrence), so the pairs are pulled out of raw argv before the standard parse; each is
    // validated fail-closed (assertItemLink — a kind:'spec-exempt' needs its reason, which the
    // `<kind>=<locator>` grammar cannot carry: use `item link` for that).
    const { values: linkValues, rest } = extractRepeatableFlag(args.slice(1), 'link')
    const { flags: newFlags } = parseFlags(rest)
    const links = linkValues.map((raw): Link => {
      const eq = raw.indexOf('=')
      if (eq <= 0) throw new DomainError(`item new: --link must be <kind>=<locator> (got "${raw}")`)
      return assertItemLink({ kind: raw.slice(0, eq), locator: raw.slice(eq + 1) })
    })
    const id = track.createItem({
      kind: oneOf(req(newFlags, 'kind'), ITEM_KINDS, '--kind') as ItemKind,
      title: req(newFlags, 'title'),
      workspace: req(newFlags, 'workspace'),
      ...(opt(newFlags, 'body') !== undefined ? { body: req(newFlags, 'body') } : {}),
      ...(opt(newFlags, 'parent') !== undefined ? { parentId: req(newFlags, 'parent') } : {}),
      ...(opt(newFlags, 'role') !== undefined ? { role: oneOf(req(newFlags, 'role'), ITEM_ROLES, '--role') as ItemRole } : {}),
      ...(opt(newFlags, 'accountable') !== undefined ? { accountable: req(newFlags, 'accountable') } : {}),
      ...(opt(newFlags, 'responsible') !== undefined
        ? { responsible: req(newFlags, 'responsible').split(',').map((s) => s.trim()).filter(Boolean) }
        : {}),
      ...(opt(newFlags, 'engagement-ref') !== undefined ? { engagementRef: req(newFlags, 'engagement-ref') } : {}),
      ...(links.length > 0 ? { links } : {}),
    })
    io.out(`${id}\n`)
    return 0
  }
  if (sub === 'link') {
    // Request-lifecycle Part 1 (Lot L2) — attach ONE link (a spec pin, a REASONED spec-exempt, delivery
    // evidence, a cross-repo item, …) to an EXISTING item. The link shape is validated fail-closed in the
    // facade (assertItemLink — kind:'spec-exempt' requires --reason). `--client-token` gives append-once
    // idempotency at the CLI boundary (mirrors assign-code/reopen): a retried delivery reads as the
    // no-op it is.
    const itemId = positional[0]!
    const clientToken = opt(flags, 'client-token')
    if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    const reason = opt(flags, 'reason')
    track.addItemLink(
      itemId,
      {
        kind: req(flags, 'kind'),
        locator: req(flags, 'locator'),
        ...(reason !== undefined ? { reason } : {}),
      },
      clientToken,
    )
    io.out('ok\n')
    return 0
  }
  if (sub === 'reparent') {
    // `--parent <pid>` moves; `--detach` (or neither) detaches to root (Workpackages §2).
    const detach = flags['detach'] === true
    const parent = opt(flags, 'parent')
    if (parent !== undefined && detach) {
      throw new DomainError('item reparent: use --parent <pid> OR --detach, not both')
    }
    track.reparentItem(positional[0]!, detach ? undefined : parent)
    io.out('ok\n')
    return 0
  }
  if (sub === 'set-raci') {
    const accountable = opt(flags, 'accountable')
    const responsible = opt(flags, 'responsible')
    if (accountable === undefined && responsible === undefined) {
      throw new DomainError('item set-raci requires --accountable and/or --responsible')
    }
    const clientToken = opt(flags, 'client-token')
    if (clientToken !== undefined && store(ctx).readAll().some((event) => event.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    track.setRaci(positional[0]!, {
      ...(accountable !== undefined ? { accountable } : {}),
      ...(responsible !== undefined
        ? { responsible: responsible.split(',').map((s) => s.trim()) }
        : {}),
    }, clientToken)
    io.out('ok\n')
    return 0
  }
  if (sub === 'scope-declare') {
    // Scope §B(a) — declare INERT path-scope globs on a WP/spec-phase. A comma-separated glob list per
    // axis (`--allowed`/`--forbidden`/`--conditional`), OR a `--scope <json>` object; the two are
    // mutually exclusive. The facade validates the shape fail-closed (assertScopeDecl) and rejects a
    // non-role item. track STORES globs, NEVER matches them.
    const globs = (v: string | undefined): string[] | undefined =>
      v === undefined ? undefined : v.split(',').map((s) => s.trim()).filter(Boolean)
    const jsonInput = opt(flags, 'scope')
    let scope: ScopeDecl
    if (jsonInput !== undefined) {
      if (opt(flags, 'allowed') !== undefined || opt(flags, 'forbidden') !== undefined || opt(flags, 'conditional') !== undefined) {
        throw new DomainError('item scope-declare: use --scope <json> OR --allowed/--forbidden/--conditional, not both')
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(jsonInput)
      } catch {
        throw new DomainError('item scope-declare: --scope must be valid JSON')
      }
      scope = parsed as ScopeDecl
    } else {
      const allowed = globs(opt(flags, 'allowed'))
      const forbidden = globs(opt(flags, 'forbidden'))
      const conditional = globs(opt(flags, 'conditional'))
      scope = {
        ...(allowed !== undefined ? { allowed } : {}),
        ...(forbidden !== undefined ? { forbidden } : {}),
        ...(conditional !== undefined ? { conditional } : {}),
      }
    }
    track.declareScope(positional[0]!, scope)
    io.out('ok\n')
    return 0
  }
  if (sub === 'spec-amend') {
    // M5 (canevas) — record ONE owner-approved LIVE spec amendment (a verbatim JsonPatch + opaque
    // baseHash/resultHash integrity tags) on the existing item aggregate. `--patch <json>` is a JsonPatch
    // array (parsed here only to JSON, NEVER applied/validated by track); `amendSpec` validates the shape
    // fail-closed (assertSpecAmend). `--client-token` gives append-once idempotency. track records the
    // amendment, NEVER mutates a spec field destructively (the amendment trace IS the value).
    const itemId = positional[0]!
    let patch: unknown
    try {
      patch = JSON.parse(req(flags, 'patch'))
    } catch {
      throw new DomainError('item spec-amend: --patch must be valid JSON (a JsonPatch array)')
    }
    const decisionId = opt(flags, 'decision-id')
    const liveDocRef = opt(flags, 'live-doc-ref')
    const proposalRef = opt(flags, 'proposal-ref')
    const summary = opt(flags, 'summary')
    const amend = {
      itemId,
      baseHash: req(flags, 'base-hash'),
      resultHash: req(flags, 'result-hash'),
      patch: patch as never,
      ...(decisionId !== undefined ? { decisionId } : {}),
      ...(liveDocRef !== undefined ? { liveDocRef } : {}),
      ...(proposalRef !== undefined ? { proposalRef } : {}),
      ...(summary !== undefined ? { summary } : {}),
    }
    const clientToken = opt(flags, 'client-token')
    // Idempotency (v2.3c) at the CLI boundary (mirrors `decision add-artifact`): the facade stamps the token
    // but does not itself dedup, so a retried --client-token is skipped HERE or it would append twice.
    if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    track.amendSpec(itemId, amend, clientToken)
    io.out('ok\n')
    return 0
  }
  if (sub === 'set-role') {
    // A2 — BOUNDED container↔container role mutation (workpackage↔stream). `setRole` re-checks the item is a
    // mutable container AND re-runs the whole-neighborhood nesting invariant fail-closed before any append.
    track.setRole(positional[0]!, oneOf(positional[1], ROLE_CHANGE_TARGETS, 'set-role') as ItemRole)
    io.out('ok\n')
    return 0
  }
  if (sub === 'spec') {
    track.setSpec(positional[0]!, oneOf(positional[1], SPEC_TARGETS, 'spec') as SpecStatus)
    io.out('ok\n')
    return 0
  }
  if (sub === 'realize') {
    track.setRealization(positional[0]!, oneOf(positional[1], REALIZE_TARGETS, 'realize') as Realization)
    io.out('ok\n')
    return 0
  }
  if (sub === 'reopen') {
    // Regression expression — reopen a terminally-closed item (done/cancelled → in-progress) WITH its motive.
    // Deliberately a SEPARATE verb from `item realize`, which keeps done/cancelled terminal. `--client-token`
    // gives append-once idempotency at the CLI boundary (mirrors `assign-code`/`spec-amend`): without it a
    // retry would hit "not closed" — the item is already reopened — instead of reading as the no-op it is.
    const itemId = positional[0]!
    const motive = oneOf(req(flags, 'motive'), REOPEN_MOTIVE_VALUES, '--motive') as ReopenMotive
    const reason = req(flags, 'reason')
    const clientToken = opt(flags, 'client-token')
    if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    track.reopenItem(itemId, { motive, reason }, clientToken)
    io.out(`reopened ${itemId} (${motive})\n`)
    return 0
  }
  if (sub === 'assign-code') {
    // A1 (wp-codes) — assign a durable, re-assignable display `code` to a workpackage/spec-phase (the
    // canonical write; `assignCode` enforces roster-global uniqueness, re-asserted under the lock).
    // `--client-token` gives append-once idempotency (mirrors `spec-amend`'s CLI-boundary dedup).
    const itemId = positional[0]!
    const code = req(flags, 'code')
    const clientToken = opt(flags, 'client-token')
    if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    track.assignCode(itemId, code, clientToken)
    io.out(`assigned code "${code}" to ${itemId}\n`)
    return 0
  }
  if (sub === 'show') {
    io.out(`${JSON.stringify(track.state().items.get(positional[0]!) ?? null, null, 2)}\n`)
    return 0
  }
  if (sub === 'ls') {
    const rows = track.query(
      {
        ...(opt(flags, 'kind') !== undefined ? { kind: oneOf(req(flags, 'kind'), ITEM_KINDS, '--kind') } : {}),
        ...(opt(flags, 'workspace') !== undefined ? { workspace: req(flags, 'workspace') } : {}),
      },
      { baselineCommit: resolveCommit(io.cwd, opt(flags, 'commit')) },
    )
    rowsOut(rows, fmt(flags), io)
    return 0
  }
  io.err('usage: track item <new|link|reparent|report-set|set-raci|set-role|scope-declare|spec-amend|spec|realize|assign-code|show|ls>\n')
  return 2
}

/**
 * DESIGN R4 — `track audit [--format json|text]`: the deterministic structural findings (read-only). Serves
 * empty on an unadopted repo (the reader over a nonexistent log reads empty).
 */
function cmdAudit(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  const findings = new TrackReader(ctx.eventsPath).audit()
  if ((opt(flags, 'format') ?? 'text') === 'json') {
    io.out(`${JSON.stringify(findings, null, 2)}\n`)
    return 0
  }
  if (findings.length === 0) {
    io.out('no findings\n')
    return 0
  }
  for (const f of findings) {
    const subject = f.itemId ?? f.wpRootId ?? (f.itemIds !== undefined ? f.itemIds.join(',') : f.workspace) ?? ''
    io.out(`[${f.severity}] ${f.kind} ${subject}: ${f.detail}\n`)
  }
  return 0
}

/**
 * DESIGN R5 — `track restructure apply --plan <plan.json>`: apply a RATIFIED restructuring plan (the only
 * caller that opens an `item.restructure`-granting channel). Append-only + idempotent (clientToken dedup);
 * the post-apply intention/closure/orphan GATE throws a DomainError (→ rc=1) on any violation.
 */
function cmdRestructure(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { flags } = parseFlags(args.slice(1))
  if (sub !== 'apply') {
    io.err('usage: track restructure apply --plan <plan.json>\n')
    return 2
  }
  const planFile = req(flags, 'plan')
  const raw = readFileSync(isAbsolute(planFile) ? planFile : join(io.cwd, planFile), 'utf8')
  let plan: RestructurePlan
  try {
    plan = JSON.parse(raw) as RestructurePlan
  } catch {
    throw new DomainError('restructure apply: --plan must be a valid JSON plan file')
  }
  const res = applyRestructurePlan(ctx.eventsPath, plan, {
    by: cliActor(io.cwd),
    ...(ctx.writerTokenFile !== undefined ? { writerTokenFile: ctx.writerTokenFile } : {}),
    ...(io.env !== undefined ? { env: io.env } : {}),
  })
  io.out(`applied ${res.applied} edge(s) of ${res.edges} (${res.alreadyApplied} already applied) [plan ${res.planHash}]\n`)
  return 0
}

function cmdDecisionNumber(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { positional, flags } = parseFlags(args)
  assertOnlyFlags(flags, ['all-unnumbered'])
  const allUnnumbered = assertBooleanFlag(flags, 'all-unnumbered')
  if (allUnnumbered && positional.length > 0) {
    throw new DomainError('decision number: --all-unnumbered does not accept a <decisionId> argument')
  }
  if (!allUnnumbered && positional.length !== 1) {
    io.err('usage: track decision number (<decisionId> | --all-unnumbered)\n')
    return 2
  }
  const track = writeTrack(ctx)
  if (allUnnumbered) {
    const numbered = track.numberAllUnnumberedDecisions()
    if (numbered.length === 0) {
      io.out('no-op: 0 unnumbered structured decision(s)\n')
      return 0
    }
    for (const entry of numbered) {
      io.out(`${entry.decisionId} D${entry.number}\n`)
    }
    return 0
  }
  const result = track.numberDecision(positional[0]!)
  io.out(`${result.decisionId} D${result.number}\n`)
  return 0
}

function cmdDecision(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'new') {
    const id = track.createDecision({
      decisionKind: oneOf(req(flags, 'kind'), DECISION_KINDS, '--kind') as DecisionKind,
      title: req(flags, 'title'),
      workspace: req(flags, 'workspace'),
      targets: req(flags, 'targets').split(',').map((s) => s.trim()).filter(Boolean),
      dossier: {
        context: req(flags, 'context'),
        options: dossierOptions(req(flags, 'options-json')),
        qa: [],
        recommendation: { optionId: req(flags, 'recommendation'), rationale: req(flags, 'rationale') },
      },
      ...(opt(flags, 'accountable') !== undefined ? { accountable: req(flags, 'accountable') } : {}),
      ...(opt(flags, 'engagement-ref') !== undefined ? { engagementRef: req(flags, 'engagement-ref') } : {}),
    })
    io.out(`${id}\n`)
    return 0
  }
  if (sub === 'outcome') {
    track.setOutcome(positional[0]!, oneOf(positional[1], ['deferred'], 'outcome') as Outcome)
    io.out('ok\n')
    return 0
  }
  if (sub === 'dossier') {
    // Merge: a context-only edit preserves a structured dossier. A legacy dossier must provide the
    // full options/recommendation triplet here; the facade validates it fail-closed.
    const current = track.state().decisions.get(positional[0]!)?.dossier
    if (current === undefined) throw new DomainError(`unknown decision ${positional[0]!}`)
    const optionJson = opt(flags, 'options-json')
    const recommendation = opt(flags, 'recommendation')
    const rationale = opt(flags, 'rationale')
    if ((recommendation === undefined) !== (rationale === undefined)) {
      throw new DomainError('--recommendation and --rationale must be supplied together')
    }
    if (optionJson !== undefined && recommendation === undefined && current.recommendation === undefined) {
      throw new DomainError('migrating a legacy dossier requires --recommendation and --rationale')
    }
    track.reviseDossier(positional[0]!, {
      ...current,
      context: opt(flags, 'context') ?? current.context,
      ...(optionJson !== undefined ? { options: dossierOptions(optionJson) } : {}),
      ...(recommendation !== undefined ? { recommendation: { optionId: recommendation, rationale: rationale! } } : {}),
    })
    io.out('ok\n')
    return 0
  }
  if (sub === 'select') {
    const outcome = opt(flags, 'outcome')
    track.selectDecisionOption(
      positional[0]!,
      positional[1]!,
      outcome === undefined ? 'go' : oneOf(outcome, ['go', 'no-go'], '--outcome') as 'go' | 'no-go',
    )
    io.out('ok\n')
    return 0
  }
  if (sub === 'disposition') {
    track.setDisposition(
      positional[0]!,
      oneOf(positional[1], GATES, 'gate') as Gate,
      oneOf(positional[2], DISPOSITIONS, 'disposition') as Exclude<Disposition, 'completed'>,
    )
    io.out('ok\n')
    return 0
  }
  if (sub === 'add-artifact') {
    // Append ONE record-only DossierArtifact (M5 §3.2) — a pointer to an h2a decision dossier / rendered
    // view / mockup. The CLI assembles the discriminated branch from flags by --kind; `addDecisionArtifact`
    // validates fail-closed (assertDossierArtifact), so a malformed union throws → rc=1. `--client-token`
    // gives append-once idempotency. The CLI relays comprehension[] only via the ingest seam, never here:
    // a local human deciding in chat is NOT a signed h2a attestation, so the CLI does not fake one.
    const decisionId = positional[0]!
    const kind = oneOf(opt(flags, 'kind'), DOSSIER_ARTIFACT_KINDS, '--kind')
    // Assemble the discriminated branch from flags by --kind, but DON'T pre-validate the branch-specific
    // fields here: `assertDossierArtifact` (inside addDecisionArtifact) is the SINGLE fail-closed authority
    // for the union (it owns the exact "requires a dossierHash"/"requires a viewRef" wording), so a missing
    // field surfaces the union error verbatim — CLI/facade/ingest stay in lockstep. `as DossierArtifact` is
    // the assembly cast; the runtime check is the validator's.
    const artifact = {
      kind,
      ...(opt(flags, 'negotiation-ref') !== undefined ? { negotiationRef: opt(flags, 'negotiation-ref') } : {}),
      ...(opt(flags, 'dossier-hash') !== undefined ? { dossierHash: opt(flags, 'dossier-hash') } : {}),
      ...(opt(flags, 'view-ref') !== undefined ? { viewRef: opt(flags, 'view-ref') } : {}),
      ...(opt(flags, 'source-dossier-hash') !== undefined ? { sourceDossierHash: opt(flags, 'source-dossier-hash') } : {}),
      ...(opt(flags, 'label') !== undefined ? { label: opt(flags, 'label') } : {}),
    } as DossierArtifact
    const clientToken = opt(flags, 'client-token')
    // Idempotency (v2.3c) at the CLI boundary: the facade stamps the token onto the event but does NOT
    // itself dedup (that is the ingest seam's job; the CLI is the local primary writer). So a retried
    // `--client-token` must be skipped HERE, or it would append twice. Mirror the seam: if any prior event
    // already carries this token, it landed — no-op, rc=0. Touches no contract and no write guard.
    if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
      io.out('no-op: client-token already applied\n')
      return 0
    }
    track.addDecisionArtifact(decisionId, artifact, clientToken)
    io.out('ok\n')
    return 0
  }
  io.err('usage: track decision <new|ls|number|outcome|select|dossier|disposition|add-artifact>\n')
  return 2
}

function cmdBlocker(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'raise') {
    const rawOwner = opt(flags, 'owner')
    const owner = rawOwner?.trim()
    if (rawOwner !== undefined && owner === '') {
      throw new DomainError('blocker raise: --owner must be a non-empty actor')
    }
    const id = track.openBlocker({
      targetId: req(flags, 'target'),
      kind: oneOf(req(flags, 'kind'), BLOCKER_KINDS, '--kind') as BlockerKind,
      ...(opt(flags, 'ref') !== undefined ? { ref: req(flags, 'ref') } : {}),
      reason: opt(flags, 'reason') ?? '',
      ...(opt(flags, 'rule') !== undefined
        ? { resolutionRule: oneOf(req(flags, 'rule'), RESOLUTION_RULES, '--rule') as ResolutionRule }
        : {}),
      ...(opt(flags, 'scope') !== undefined
        ? { scope: oneOf(req(flags, 'scope'), BLOCKER_SCOPES, '--scope') as BlockerScope }
        : {}),
      ...(opt(flags, 'engagement-ref') !== undefined ? { engagementRef: req(flags, 'engagement-ref') } : {}),
      ...(owner !== undefined ? { owner } : {}),
    })
    io.out(`${id}\n`)
    return 0
  }
  if (sub === 'resolve') {
    track.resolveBlocker(positional[0]!)
    io.out('ok\n')
    return 0
  }
  if (sub === 'resolve-external') {
    // A local CLI human is the trust root — explicitly unscoped (resolves the engagement's deps everywhere).
    // WHITELISTED no-op: 0 matches is a genuine no-op (nothing to resolve / idempotent retry) and is the
    // ONLY case where this command persists nothing — say so explicitly rather than implying a write.
    const ids = track.resolveExternalDependency(req(flags, 'engagement-ref'), 'all-workspaces')
    io.out(
      ids.length === 0
        ? `no-op: 0 external dependency blocker(s) matched\n`
        : `resolved ${ids.length} external dependency blocker(s)\n`,
    )
    return 0
  }
  io.err('usage: track blocker <raise|resolve|resolve-external>\n')
  return 2
}

function cmdAccept(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'criterion') {
    io.out(`${track.addCriterion(positional[0]!, req(flags, 'statement'))}\n`)
    return 0
  }
  if (sub === 'link') {
    io.out(
      `${track.linkEvidence(positional[0]!, oneOf(req(flags, 'kind'), EVIDENCE_KINDS, '--kind') as EvidenceKind, req(flags, 'locator'))}\n`,
    )
    return 0
  }
  if (sub === 'run') {
    const commit = resolveCommit(io.cwd, opt(flags, 'commit'))
    const env = opt(flags, 'env') ?? 'ci'
    const runner = opt(flags, 'runner') ?? 'cli'
    const from = opt(flags, 'from')
    if (from !== undefined) {
      const content = readFileSync(isAbsolute(from) ? from : join(io.cwd, from), 'utf8')
      const format = oneOf(req(flags, 'format'), FROM_FORMATS, '--format')
      // WHITELISTED no-op: an idempotent re-ingest (every asserted result already latest in the log)
      // records nothing — say "no-op" rather than "ingested 0 run(s)", which reads like a silent write.
      const n = track.ingestRuns(content, format, { commit, env, runner })
      io.out(n === 0 ? `no-op: 0 run(s) ingested (already current)\n` : `ingested ${n} run(s)\n`)
      return 0
    }
    track.recordRun(positional[0]!, {
      commit,
      env,
      runner,
      result: oneOf(req(flags, 'result'), RESULTS, '--result') as RunResult,
    })
    io.out('ok\n')
    return 0
  }
  if (sub === 'waive') {
    track.waive(positional[0]!, req(flags, 'reason'))
    io.out('ok\n')
    return 0
  }
  io.err('usage: track accept <criterion|link|run|waive>\n')
  return 2
}

/**
 * `track consolidate --items <id,id> --commit <mergeCommit> [--client-token <t>]` — the squash/rebase HEAL
 * (acceptance-freshness lifecycle). The `--items` are CALLER-AUTHORITATIVE (track has no branch→item link);
 * for each done item it appends `realization.anchored{reason:'consolidate'}` + re-stamps its pass runs at the
 * resolved merge commit (append-only; no mutation). `--client-token` gives append-once idempotency.
 */
function cmdConsolidate(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  const track = writeTrack(ctx)
  const items = req(flags, 'items')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (items.length === 0) throw new DomainError('consolidate: --items must list at least one itemId')
  const commit = resolveCommit(io.cwd, req(flags, 'commit'))
  const clientToken = opt(flags, 'client-token')
  // Mirror the seam idempotency: a retried --client-token must be skipped HERE (the consolidate batch is
  // also deduped under the store lock, but the explicit pre-check gives an honest "no-op" line).
  if (clientToken !== undefined && store(ctx).readAll().some((e) => e.clientToken === clientToken)) {
    io.out('no-op: client-token already applied\n')
    return 0
  }
  track.consolidate(items, commit, clientToken)
  io.out('ok\n')
  return 0
}

function cmdPriority(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'assess') {
    const a = track.assessPriority(positional[0]!, {
      userBusinessValue: num(flags, 'ubv'),
      timeCriticality: num(flags, 'tc'),
      riskReductionOpportunityEnablement: num(flags, 'rr'),
      jobSize: num(flags, 'js'),
    })
    io.out(`wsjf score ${a.score}\n`)
    return 0
  }
  io.err('usage: track priority assess <itemId> --ubv --tc --rr --js\n')
  return 2
}

const DEMAND_TYPES = ['feature', 'defect', 'chore'] as const
const DEMAND_SOURCE_KINDS = ['human', 'agent', 'h2a', 'import', 'external'] as const

function cmdDemandRaise(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { positional, flags } = parseFlags(args)
  if (positional.length > 0) {
    throw new DomainError(`demand raise: unexpected positional argument(s): ${positional.join(' ')}`)
  }
  assertOnlyFlags(flags, ['text', 'stdin', 'title', 'type', 'workspace', 'source', 'key'])
  for (const name of ['text', 'title', 'type', 'workspace', 'source', 'key']) assertValueFlag(flags, name)
  const useStdin = assertBooleanFlag(flags, 'stdin')
  const textFlag = opt(flags, 'text')
  if (useStdin && textFlag !== undefined) {
    throw new DomainError('demand raise: --text and --stdin are mutually exclusive')
  }
  if (!useStdin && textFlag === undefined) {
    throw new DomainError('demand raise: requires --text <text> or --stdin')
  }
  const rawText = useStdin ? (io.stdin ?? readFileSync(0, 'utf8')).replace(/\r?\n$/u, '') : textFlag!
  if (rawText.trim().length === 0) {
    throw new DomainError('demand raise: text must be non-empty')
  }
  const title = opt(flags, 'title')
  if (title !== undefined && title.trim().length === 0) {
    throw new DomainError('demand raise: --title must be non-empty')
  }
  const type = oneOf(opt(flags, 'type') ?? 'feature', DEMAND_TYPES, '--type')
  const sourceKind = oneOf(opt(flags, 'source') ?? 'human', DEMAND_SOURCE_KINDS, '--source')
  const workspace = opt(flags, 'workspace') ?? projectIdentity(io.cwd)
  if (workspace === undefined || workspace.trim().length === 0) {
    throw new DomainError('demand raise: --workspace is required outside a git repository')
  }
  const key = opt(flags, 'key')
  if (key !== undefined && key.trim().length === 0) {
    throw new DomainError('demand raise: --key must be non-empty')
  }

  const track = writeTrack(ctx)
  const result = track.raiseNumberedDemand({
    type,
    raw: {
      text: rawText,
      ...(title !== undefined ? { title: title.trim() } : {}),
    },
    source: { kind: sourceKind },
    workspace: workspace.trim(),
    ...(title !== undefined ? { summary: title.trim() } : {}),
    ...(key !== undefined ? { key: key.trim() } : {}),
  })
  io.out(`${result.demandId} #${result.number}\n`)
  return 0
}

function cmdDemand(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const sub = args[0]
  const { positional, flags } = parseFlags(args.slice(1))
  const track = writeTrack(ctx)
  if (sub === 'number') {
    const demandId = positional[0]
    if (demandId === undefined) throw new DomainError('demand number requires <demandId>')
    assertOnlyFlags(flags, ['number', 'summary', 'requested-stage'])
    track.numberDemand(demandId, num(flags, 'number'))
    if (opt(flags, 'summary') !== undefined) {
      track.updateDemandOwnerSummary(demandId, {
        summary: req(flags, 'summary'),
        ...(opt(flags, 'requested-stage') !== undefined ? { requestedStage: req(flags, 'requested-stage') as never } : {}),
      })
    }
    io.out('ok\n')
    return 0
  }
  if (sub === 'summary') {
    const demandId = positional[0]
    if (demandId === undefined) throw new DomainError('demand summary requires <demandId>')
    assertOnlyFlags(flags, ['summary', 'requested-stage'])
    track.updateDemandOwnerSummary(demandId, {
      summary: req(flags, 'summary'),
      ...(opt(flags, 'requested-stage') !== undefined ? { requestedStage: req(flags, 'requested-stage') as never } : {}),
    })
    io.out('ok\n')
    return 0
  }
  if (sub === 'archive') {
    const demandId = positional[0]
    if (demandId === undefined) throw new DomainError('demand archive requires <demandId>')
    assertOnlyFlags(flags, ['decision-id', 'reason'])
    track.archiveDemand(demandId, {
      decisionId: req(flags, 'decision-id'),
      reason: req(flags, 'reason'),
    })
    io.out('ok\n')
    return 0
  }
  if (sub === 'eta') {
    const demandId = positional[0]
    if (demandId === undefined) throw new DomainError('demand eta requires <demandId>')
    assertOnlyFlags(flags, ['target-stage', 'target-label', 'when', 'source', 'by', 'reason', 'rebaseline-decision', 'delivered'])
    const delivered = assertBooleanFlag(flags, 'delivered')
    track.setDemandEta(demandId, {
      targetStage: req(flags, 'target-stage') as never,
      ...(delivered
        ? {
            delivered: true,
            ...(opt(flags, 'when') !== undefined ? { when: req(flags, 'when') } : {}),
            ...(opt(flags, 'source') !== undefined ? { source: req(flags, 'source') as never } : {}),
          }
        : {
            when: req(flags, 'when'),
            source: req(flags, 'source') as never,
          }),
      ...(opt(flags, 'target-label') !== undefined ? { targetLabel: req(flags, 'target-label') } : {}),
      ...(opt(flags, 'by') !== undefined ? { by: req(flags, 'by') } : {}),
      ...(opt(flags, 'reason') !== undefined ? { reason: req(flags, 'reason') } : {}),
      ...(opt(flags, 'rebaseline-decision') !== undefined ? { rebaselineDecisionId: req(flags, 'rebaseline-decision') } : {}),
    })
    io.out('ok\n')
    return 0
  }
  io.err('usage: track demand <raise|number|summary|archive|eta> ...\n')
  return 2
}

function cmdReport(
  args: string[],
  ctx: Ctx,
  noTrackDir = false,
  journalRef?: JournalReferenceResult,
): number {
  const { io } = ctx
  const { positional, flags } = parseFlags(args)
  if (positional.length > 0) throw new DomainError(`unexpected report argument(s): ${positional.join(' ')}`)
  for (const name of ['commit', 'format', 'level', 'width', 'resolve', 'now', 'scope', 'since', 'until', 'period', 'lang', 'policy']) assertValueFlag(flags, name)
  const scope = opt(flags, 'scope')
  const ownerTable = assertBooleanFlag(flags, 'owner-table')
  const strict = assertBooleanFlag(flags, 'strict')
  const statusTable = assertBooleanFlag(flags, 'status-table')
  if (strict && !ownerTable) {
    throw new DomainError('--strict is only valid with --owner-table')
  }
  if (ownerTable && statusTable) {
    throw new DomainError('--owner-table and --status-table are mutually exclusive')
  }
  if (statusTable && ['flat', 'inline', 'width', 'raw', 'level', 'active-roster'].some(k => flags[k] !== undefined)) {
    throw new DomainError('--status-table rejects --flat/--inline/--width/--raw/--level/--active-roster')
  }
  if (ownerTable && ['flat', 'inline', 'width', 'raw', 'level', 'active-roster', 'wp', 'scope', 'since', 'until', 'period', 'sub-wp', 'lang', 'resolve', 'require-accepted'].some(k => flags[k] !== undefined)) {
    throw new DomainError('--owner-table rejects legacy conductor/filter flags')
  }
  if (noTrackDir && !ownerTable) {
    io.err(
      `track: no .track resolved from ${io.cwd}. Run \`track init\` to create one ` +
        `(the ONLY command that does), or pass --track-dir / TRACK_DIR. Serving an empty view.\n`,
    )
  }
  // Criterion 10b — the one documented command that turns a short report handle back into an item.
  if (opt(flags, 'resolve') !== undefined) {
    // Amendment D4/D13 — `--resolve` rebinds the exact rendering context
    // (period, clock, sub-WP, scope, baseline) and refuses a journal revision
    // that moved since the report was rendered.
    assertOnlyFlags(flags, ['resolve', 'scope', 'commit', 'require-accepted', 'status-table', 'since', 'until', 'period', 'now', 'sub-wp', 'expect-events', 'expect-head'])
    for (const name of ['now', 'since', 'until', 'period', 'expect-head']) assertValueFlag(flags, name)
    const resolveClock = opt(flags, 'now') ?? new Date().toISOString()
    if (Number.isNaN(new Date(resolveClock).getTime())) throw new DomainError('--now must be an ISO timestamp')
    const resolvePeriod = resolveReportPeriod(flags, io.cwd, resolveClock, statusTable ? 'last-week' : undefined)
    const expectEventsRaw = opt(flags, 'expect-events')
    if (expectEventsRaw !== undefined && !/^\d+$/u.test(expectEventsRaw)) {
      throw new DomainError('--expect-events must be a non-negative integer')
    }
    const expectHead = opt(flags, 'expect-head')
    io.out(
      resolveHandle(
        new TrackReader(ctx.eventsPath),
        {
          baselineCommit: resolveCommit(io.cwd, opt(flags, 'commit')),
          requireAccepted: assertBooleanFlag(flags, 'require-accepted'),
        },
        req(flags, 'resolve'),
        scope,
        statusTable,
        {
          ...(resolvePeriod !== undefined ? { periodSelection: resolvePeriod } : {}),
          ...(opt(flags, 'now') !== undefined ? { now: opt(flags, 'now')! } : {}),
          ...(assertBooleanFlag(flags, 'sub-wp') ? { subWp: true as const } : {}),
          ...(expectEventsRaw !== undefined || expectHead !== undefined
            ? {
              expectedRevision: {
                ...(expectEventsRaw !== undefined ? { events: Number(expectEventsRaw) } : {}),
                ...(expectHead !== undefined ? { head: expectHead } : {}),
              },
            }
            : {}),
        },
      ),
    )
    return 0
  }
  const raw = assertBooleanFlag(flags, 'raw')
  if (raw) {
    assertOnlyFlags(flags, ['raw', 'commit', 'require-accepted', 'format'])
    return emitSnapshot(flags, ctx, true)
  }
  // Scope §A/§B — `--level <spec|plan|wp|lot|task>` switches to the status(level) projection.
  // Otherwise the WP/table conductor is the default; `--flat` is the legacy opt-out.
  if (opt(flags, 'level') !== undefined) {
    assertOnlyFlags(flags, ['level', 'commit', 'require-accepted', 'format'])
    assertBooleanFlag(flags, 'require-accepted')
    io.out(
      statusText(
        new TrackReader(ctx.eventsPath),
        oneOf(req(flags, 'level'), STATUS_LEVELS, '--level'),
        {
          baselineCommit: resolveCommit(io.cwd, opt(flags, 'commit')),
          requireAccepted: assertBooleanFlag(flags, 'require-accepted'),
        },
        fmt(flags),
      ),
    )
    return 0
  }
  assertOnlyFlags(flags, [
    'commit', 'require-accepted', 'decisions', 'active-roster', 'wp', 'flat', 'inline', 'width', 'format', 'now',
    'sub-wp', 'scope', 'since', 'until', 'period', 'status-table', 'owner-table', 'strict', 'lang', 'policy',
  ])
  const rawFormat = opt(flags, 'format')
  if (rawFormat !== undefined && !['json', 'text', 'md'].includes(rawFormat)) {
    throw new DomainError('--format must be one of: json|text|md')
  }
  const widthArg = opt(flags, 'width')
  const inlineFlag = assertBooleanFlag(flags, 'inline')
  const inline = inlineFlag || widthArg !== undefined
  const format = oneOf(rawFormat ?? 'text', ['json', 'text', 'md'], '--format')
  if (inline && format !== 'text') throw new DomainError('--inline/--width accepts no --format, or --format text')
  const requireAccepted = assertBooleanFlag(flags, 'require-accepted')
  const requestedDecisions = assertBooleanFlag(flags, 'decisions')
  const activeRoster = assertBooleanFlag(flags, 'active-roster')
  const wp = assertBooleanFlag(flags, 'wp')
  const flat = assertBooleanFlag(flags, 'flat')
  if (wp && flat) throw new DomainError('--wp and --flat are mutually exclusive')
  if (format === 'json' && flat) throw new DomainError('--flat is only meaningful for text or md reports')
  if (scope !== undefined && flat) throw new DomainError('--scope requires the four-section conductor and rejects --flat')
  if (scope !== undefined && activeRoster) throw new DomainError('--scope includes the complete subtree and rejects --active-roster')
  let width: number | undefined
  if (widthArg !== undefined) {
    if (!/^\d+$/u.test(widthArg)) throw new DomainError('--width must be an integer in [40,240]')
    width = Number(widthArg)
    if (width < 40 || width > 240) throw new DomainError('--width must be an integer in [40,240]')
  }
  if (scope !== undefined && inline) throw new DomainError('--scope preserves the validated report shape and rejects --inline/--width')
  // Amendment D1 — one projection: `--scope` keeps the owner text report and
  // JSON projection contract on every route (the withdrawn view's scoped
  // Markdown went with that view).
  if (scope !== undefined && format === 'md') {
    throw new DomainError('--scope currently supports the owner text report and JSON projection only')
  }
  // Every format is a deterministic read over the folded log. The default human view is
  // the conductor; --flat explicitly requests the legacy bucket projection. JSON preserves
  // its established flat machine contract unless --wp is explicit, so --flat is rejected there
  // instead of being silently accepted as a no-op. Contextual prose remains advisory agent work;
  // no report format invokes an adapter, gateway, subprocess, or model.
  const options = {
    baselineCommit: resolveCommit(io.cwd, opt(flags, 'commit')),
    requireAccepted,
    // The owner-facing conductor always classifies decision dossiers. JSON keeps its
    // established opt-in decision payload, while --flat retains the legacy opt-in.
    decisions: statusTable || scope !== undefined || requestedDecisions || (!flat && format !== 'json'),
    wpTree: statusTable || scope !== undefined || wp || (!flat && format !== 'json'),
    activeRoster,
  }
  // Criterion 21 — with no selector the report runs from the first event to the journal head; an injected
  // clock is an explicit reproducible upper bound. Named calendar periods use the wall clock only to turn
  // `today`/`week`/`month` into absolute local-time bounds, while the library itself remains clockless.
  const nowArg = opt(flags, 'now')
  if (nowArg !== undefined && Number.isNaN(new Date(nowArg).getTime())) {
    throw new DomainError('--now must be an ISO timestamp')
  }
  const periodClock = nowArg ?? new Date().toISOString()
  const period = resolveReportPeriod(flags, io.cwd, periodClock, statusTable ? 'last-week' : undefined)
  // Criterion 25 — the EXPLICIT owner request for sub-WP rows. Without it the reading unit follows the
  // window: the WP on a long one, the sub-level on a short one.
  const subWp = assertBooleanFlag(flags, 'sub-wp')
  // Amendment D10 — open `--lang <bcp47>` label selection for the new
  // stage/status surface. Any tag is accepted (an unprepared language renders
  // the neutral codes); only the shape is validated here.
  const lang = opt(flags, 'lang')
  if (lang !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u.test(lang)) {
    throw new DomainError('--lang must be a BCP47 tag (e.g. fr, es-MX, ja, ar)')
  }
  const reader = new TrackReader(ctx.eventsPath)
  if (ownerTable) {
    const procEnv = io.env ?? process.env
    const ceiling = tmpCeilingFor(io.cwd)
    const stateHome = trackStateHome(procEnv)
    const indexAllowed =
      ceiling === undefined ||
      isInsideDir(resolve(stateHome), resolve(ceiling)) ||
      isInsideDir(canonicalPath(stateHome), canonicalPath(ceiling))
    const captureView =
      indexAllowed && journalRef !== undefined
        ? readCaptureViewForIdentity(journalRef.identity, { env: procEnv, now: periodClock })
        : undefined

    if (noTrackDir) {
      // DS-2 (spec §4 G4, §5, §7.1): active capture without a journal is a readable source —
      // render header, captured-not-inscribed section and partial-scope sentence, exit 0, write nothing.
      if (journalRef?.captureActive === true && captureView !== undefined) {
        const resolvedPolicy = resolveOwnerTablePolicyFile({
          flagPolicyPath: opt(flags, 'policy'),
          env: procEnv,
        })
        const policyFound =
          resolvedPolicy.policyPath !== undefined && existsSync(resolvedPolicy.policyPath)
        const emptyView = {
          kind: 'owner-table-report' as const,
          rows: [],
          decisions: [],
          replyLine: '',
          registeredNumbers: [],
          archivedNumbers: [],
          ...(resolvedPolicy.policyPath !== undefined ? { policyPath: resolvedPolicy.policyPath } : {}),
          statePolicyPath: resolvedPolicy.statePolicyPath,
        }
        const qualified = buildQualifiedOwnerTable(emptyView, {
          now: periodClock,
          mode: strict ? 'strict' : 'default',
          policyFound,
          captureView,
          header: {
            label: journalRef.label,
            resolution: journalRef.resolution ?? 'dossier',
            noJournal: true,
          },
          ...(resolvedPolicy.policyPath !== undefined ? { policyPath: resolvedPolicy.policyPath } : {}),
          statePolicyPath: resolvedPolicy.statePolicyPath,
        })
        io.out(renderQualifiedOwnerTable(qualified, format))
        return 0
      }
      throw new DomainError(formatOwnerTableNoJournalMessage(io.cwd, journalRef?.reason))
    }
    const resolvedPolicy = resolveOwnerTablePolicyFile({
      flagPolicyPath: opt(flags, 'policy'),
      trackDir: dirname(ctx.eventsPath),
      env: procEnv,
    })
    const ownerOpts = {
      baselineCommit: options.baselineCommit,
      now: periodClock,
      ...(resolvedPolicy.defaultPolicyPath !== undefined
        ? { defaultPolicyPath: resolvedPolicy.defaultPolicyPath }
        : {}),
      statePolicyPath: resolvedPolicy.statePolicyPath,
      ...(resolvedPolicy.policyPath !== undefined ? { policyPath: resolvedPolicy.policyPath } : {}),
    }
    const tableCtx = reader.ownerTableContext(ownerOpts)
    if (strict) {
      const audit = auditOwnerTable(tableCtx.view, ownerOpts)
      for (const notice of audit.notices ?? []) {
        io.err(`Notice: ${notice}\n`)
      }
    }
    const journalIndex = indexAllowed ? readJournalIndex(procEnv) : { version: 1 as const, identities: {} }
    const isOffRepo = journalRef?.resolution === 'journal hors dépôt'
    const desyncEval = evaluateDesync(tableCtx.state, reader.journalProjectDir(), {
      index: journalIndex,
      env: procEnv,
      offRepo: isOffRepo,
      fallbackRoot: journalRef?.identityRoot ?? null,
    })
    const writePolicy = readWritePolicy(ctx.eventsPath)

    // Origin labels for rows raised from an identity different from the journal's own identity (lot 4a).
    const journalOwnIdentity =
      journalRef?.conductorIdentity ??
      (isOffRepo
        ? journalRef?.identity
        : journalRef?.trackDir !== null && journalRef?.trackDir !== undefined
          ? identityOf(reader.journalProjectDir()).id
          : journalRef?.identity)
    const rowOriginLabels = new Map<string, string>()
    for (const row of tableCtx.view.rows) {
      const ws =
        tableCtx.state.demands.get(row.id)?.workspace ??
        tableCtx.state.items.get(row.id)?.workspace ??
        (row.parentDemandId !== undefined
          ? tableCtx.state.demands.get(row.parentDemandId)?.workspace
          : undefined)
      if (
        ws !== undefined &&
        isJournalIdentity(ws) &&
        journalOwnIdentity !== undefined &&
        ws !== journalOwnIdentity
      ) {
        const shortLabel = deriveLabelFromIndex(ws, journalIndex) ?? 'journal'
        rowOriginLabels.set(row.id, shortLabel)
      }
    }

    const qualified = buildQualifiedOwnerTable(tableCtx.view, {
      ...ownerOpts,
      mode: strict ? 'strict' : 'default',
      policyFound: tableCtx.policyFound,
      desyncFindings: desyncEval.findings,
      unverifiedDocsCount: desyncEval.unverifiedCount,
      unassignedJournal:
        journalRef !== undefined && !journalRef.designated && journalRef.knownCopies > 1,
      rowOriginLabels,
      writePolicy: { mode: writePolicy.mode, holder: writePolicy.holder },
      ...(captureView !== undefined ? { captureView } : {}),
      header: {
        ...(journalRef?.label !== undefined ? { label: journalRef.label } : {}),
        resolution: journalRef?.resolution ?? 'dossier',
        localOnlyEventCount: journalRef?.localOnlyEventCount ?? 0,
        ...(tableCtx.lastEventAt !== undefined ? { lastEventAt: tableCtx.lastEventAt } : {}),
      },
    })
    io.out(renderQualifiedOwnerTable(qualified, format))
    return 0
  }
  if (inline) {
    io.out(reportInline(reader, options, width === undefined ? {} : { width }, nowArg, period))
  } else {
    io.out(reportText(reader, options, format, nowArg, subWp, scope, period, statusTable, lang))
  }
  return 0
}

function emitSnapshot(flags: Flags, ctx: Ctx, allowRaw: boolean): number {
  const { io } = ctx
  assertOnlyFlags(flags, allowRaw ? ['raw', 'commit', 'require-accepted', 'format'] : ['commit', 'require-accepted', 'format'])
  const format = oneOf(opt(flags, 'format') ?? 'json', ['json', 'text', 'md'], '--format')
  const baselineInput = opt(flags, 'commit') ?? 'HEAD'
  const resolvedCommit = resolveCommit(io.cwd, baselineInput)
  const reader = new TrackReader(ctx.eventsPath)
  io.out(
    renderSnapshot(
      reader.snapshot({
        baselineInput,
        resolvedCommit,
        requireAccepted: assertBooleanFlag(flags, 'require-accepted'),
      }),
      format,
    ),
  )
  return 0
}

function cmdSnapshot(args: string[], ctx: Ctx): number {
  const { positional, flags } = parseFlags(args)
  if (positional.length > 0) throw new DomainError(`unexpected snapshot argument(s): ${positional.join(' ')}`)
  for (const name of ['commit', 'format']) assertValueFlag(flags, name)
  return emitSnapshot(flags, ctx, false)
}

function cmdExportGraph(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  const reader = new TrackReader(ctx.eventsPath)
  const fragment = reader.graphExport({
    repoKey: opt(flags, 'repo-key') ?? graphRepoKey(io.cwd),
    sourceId: opt(flags, 'source-id') ?? durableWorkspaceId(io.cwd) ?? 'track',
    observedAt: opt(flags, 'observed-at') ?? new Date().toISOString(),
  })
  io.out(`${JSON.stringify(fragment, null, 2)}\n`)
  return 0
}

function cmdQuery(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  const reader = new TrackReader(ctx.eventsPath)
  io.out(
    queryText(
      reader,
      {
      ...(opt(flags, 'kind') !== undefined ? { kind: oneOf(req(flags, 'kind'), ITEM_KINDS, '--kind') } : {}),
      ...(opt(flags, 'role') !== undefined ? { role: oneOf(req(flags, 'role'), ITEM_ROLES, '--role') as ItemRole } : {}),
      ...(opt(flags, 'workspace') !== undefined ? { workspace: req(flags, 'workspace') } : {}),
      ...(opt(flags, 'bucket') !== undefined ? { bucket: oneOf(req(flags, 'bucket'), BUCKETS_ARG, '--bucket') as Bucket } : {}),
      ...(opt(flags, 'realization') !== undefined
        ? { realization: oneOf(req(flags, 'realization'), REALIZATIONS, '--realization') as Realization }
        : {}),
      ...(opt(flags, 'acceptance') !== undefined
        ? { acceptance: oneOf(req(flags, 'acceptance'), ACCEPTANCES, '--acceptance') as never }
        : {}),
      },
      { baselineCommit: resolveCommit(io.cwd, opt(flags, 'commit')) },
      fmt(flags),
    ),
  )
  return 0
}

/**
 * List decision dossiers without a renderer cap. `structure` makes the prose-only migration state explicit;
 * only a structured dossier has durable alternatives + a durable recommendation to render as a choice.
 */
function cmdDecisionLs(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { positional, flags } = parseFlags(args.slice(1))
  if (positional.length > 0) throw new DomainError(`unexpected decision ls argument(s): ${positional.join(' ')}`)
  assertOnlyFlags(flags, ['workspace', 'outcome', 'format', 'commit'])
  for (const name of ['workspace', 'outcome', 'format', 'commit']) assertValueFlag(flags, name)
  const format = fmt(flags)
  const baselineCommit = resolveCommit(io.cwd, opt(flags, 'commit'))
  const reader = new TrackReader(ctx.eventsPath)
  const workspace = opt(flags, 'workspace')
  const outcome = opt(flags, 'outcome') !== undefined ? oneOf(req(flags, 'outcome'), DECISION_OUTCOMES, '--outcome') : undefined
  const rows = reader.decisionDossiers({ baselineCommit })
    .filter((decision) => (workspace === undefined || decision.workspace === workspace) && (outcome === undefined || decision.outcome === outcome))
    .map(({ dossier, ...decision }) => ({
      ...decision,
      options: dossier.options,
      ...(dossier.recommendation !== undefined ? { recommendation: dossier.recommendation } : {}),
    }))
  if (format === 'json') {
    io.out(`${JSON.stringify(rows, null, 2)}\n`)
    return 0
  }
  const lines = rows.map((decision) => {
    const safe = (value: string): string => displayText(value, format)
    const recommendation = safe(decision.recommendation?.optionId ?? '-')
    const line = `${safe(decision.id)} · ${safe(decision.workspace)} · ${safe(decision.outcome)} · ${safe(decision.structure ?? 'unstructured')} · options:${decision.options.length} · recommendation:${recommendation} — ${safe(decision.title)}`
    return format === 'md' ? `- ${line}` : line
  })
  io.out(lines.length > 0 ? `${lines.join('\n')}\n` : '')
  return 0
}

/**
 * `track workspace-activity --workspace <id> [--baseline-commit <sha>] [--now <iso>] [--idle-ms <ms>]
 * [--format json|text]` — a poll surface over the shipped, CLOCKLESS `TrackReader.workspaceActivity`
 * (0.10.4). h2a is itself an MCP stdio server, so it can't be a client of track's MCP — it shells out
 * to this verb to poll one workspace for conductor-launch gating. A pure READ (no append); routed
 * through the serve-empty path so an unadopted repo yields honest-empty + rc=0, never a crash.
 *
 * `--baseline-commit` resolves via `resolveCommit` (so `--baseline-commit HEAD` works post-0.10.8); the
 * omitted default is the current HEAD SHA. `--now` defaults to the system clock READ AT THE CLI BOUNDARY
 * — the library stays clockless (same pattern as `report` resolving git HEAD at the boundary). `--idle-ms`
 * is omitted unless passed, so the method's own 24h default applies.
 */
function cmdWorkspaceActivity(args: string[], ctx: Ctx): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  const workspace = opt(flags, 'workspace')
  if (workspace === undefined) {
    io.err('usage: track workspace-activity --workspace <id> [--baseline-commit <sha>] [--now <iso>] [--idle-ms <ms>] [--format json|text]\n')
    return 2
  }
  const format = oneOf(opt(flags, 'format') ?? 'text', ['json', 'text'], '--format')
  const reader = new TrackReader(ctx.eventsPath)
  const activity = reader.workspaceActivity(workspace, {
    baselineCommit: resolveCommit(io.cwd, opt(flags, 'baseline-commit')),
    now: opt(flags, 'now') ?? new Date().toISOString(),
    ...(opt(flags, 'idle-ms') !== undefined ? { idleMs: num(flags, 'idle-ms') } : {}),
  })
  if (format === 'json') {
    io.out(`${JSON.stringify(activity)}\n`)
    return 0
  }
  // text: a readable summary — `pending: N`, each pending item, each stalled item, then `latestEventAt`.
  const lines = [`pending: ${activity.pending}`]
  for (const p of activity.pendingItems ?? []) lines.push(`pending-item ${p.bucket} ${p.id} ${p.title} [${p.realization}]`)
  for (const s of activity.stalled) lines.push(`${s.reason} ${s.id} ${s.title} (since ${s.since})`)
  lines.push(`latestEventAt: ${activity.latestEventAt ?? '-'}`)
  io.out(`${lines.join('\n')}\n`)
  return 0
}

/**
 * Minimal HTML entity escape for the focus HTML render hook — escapes the five XML-significant chars so
 * markdown prose injected into the document can't break out of its `<pre>` wrapper. focus's own
 * `defaultHtmlHooks` are NOT exported, so track supplies its own (no markdown/sanitizer lib in core).
 */
function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Render hooks the focus HTML renderer requires (focus carries NO marked/DOMPurify, and its
 * `defaultHtmlHooks` is not exported). `renderMarkdown` emits prose verbatim inside an escaped
 * `<pre>` (no markdown engine in track core); `sanitizeHtml` is identity — track's HTML is for a
 * trusted local-CLI surface, not untrusted network output. An L4/web host would supply real hooks.
 */
const HTML_HOOKS = {
  renderMarkdown: (md: string): string => `<pre class="focus-md-raw">${htmlEscape(md)}</pre>`,
  sanitizeHtml: (h: string): string => h,
}

/**
 * `track focus <decision-id> --workspace <w> [--format terminal|md|html|json] [--baseline-commit <sha>]` —
 * a READ-ONLY render of a track decision as a focus DecisionDossierDocument (focus@0.3.0 is itself
 * read-only). track resolves the store THE TRACK WAY (`ctx.eventsPath` — NO `--events-path`; track owns
 * store resolution via `--track-dir`/`TRACK_DIR`/ancestor-walk) and the baseline commit via `resolveCommit`,
 * then calls focus's `readDecisionDossier(eventsPath, {workspace, baselineCommit, decisionId}, readAt)` and
 * dispatches the render-core (terminal/md/html) or the JSON serialization (U-19). It is the HOME of Focus
 * (`stp focus` is a shortcut alias).
 *
 * ASYNC (the only such command): `../focus-vendor/index.js` is an `integrated dependency` consumed via dynamic
 * `import()`, so track's CORE stays publishable with ZERO knowledge of focus and `track focus` is an
 * additive, opt-in capability. A MODULE_NOT_FOUND (focus not installed) maps to rc=1 + an install hint.
 *
 * Error map (preserves focus's scriptable exit codes): missing decision-id/--workspace → 2 + usage;
 * `DecisionNotFoundError` → 3; `TrackContractMismatchError` → 4; focus-not-installed → 1 + hint; other → 1.
 */
async function cmdFocus(args: string[], ctx: Ctx, fallback?: 'track-record'): Promise<number> {
  const { io } = ctx
  const FOCUS_USAGE = 'usage: track focus <decision-id> --workspace <w> [--format terminal|md|html|json] [--baseline-commit <sha>]\n'
  const { positional, flags } = parseFlags(args)
  try {
    assertOnlyFlags(flags, ['workspace', 'format', 'baseline-commit'])
    for (const name of ['workspace', 'format', 'baseline-commit']) assertValueFlag(flags, name)
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  // decision-id is positional + REQUIRED; --workspace is a REQUIRED flag (both gate at the CLI boundary
  // with rc=2 + usage, never reaching focus). Validate BEFORE the dynamic import so a usage error is
  // independent of whether focus is installed.
  const decisionId = positional[0]
  const workspace = opt(flags, 'workspace')
  if (decisionId === undefined || workspace === undefined) {
    io.err(FOCUS_USAGE)
    return 2
  }
  // `--format` is validated via the shared `oneOf` (CLI-boundary input check) BEFORE the import too, so a
  // bad format fails fast as a usage error rather than a render error.
  let format: 'terminal' | 'md' | 'html' | 'json'
  try {
    format = oneOf(opt(flags, 'format') ?? 'terminal', ['terminal', 'md', 'html', 'json'], '--format')
  } catch (error) {
    io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  const baselineCommit = resolveCommit(io.cwd, opt(flags, 'baseline-commit'))
  const decision = new TrackReader(ctx.eventsPath)
    .decisionDossiers({ baselineCommit })
    .find((candidate) => candidate.id === decisionId)
  if (decision !== undefined && decision.workspace !== workspace) {
    io.err(`error: decision ${decisionId} belongs to workspace ${decision.workspace}, not ${workspace}\n`)
    return 3
  }

  // Load the focus render binding + core. focus is an integrated dependency → a MODULE_NOT_FOUND means the
  // integrated focus renderer is unavailable: map it to rc=1 + a helpful hint (NOT a stack trace).
  let focusTrack: typeof import('../focus-vendor/track/index.js')
  let core: typeof import('../focus-vendor/index.js')
  let validation: typeof import('../focus-vendor/validation/index.js')
  try {
    focusTrack = await import('../focus-vendor/track/index.js')
    core = await import('../focus-vendor/index.js')
    validation = await import('../focus-vendor/validation/index.js')
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      io.err('error: rendering requires ../focus-vendor/index.js — run `npm i ../focus-vendor/index.js`\n')
      return 1
    }
    io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }

  try {
    // PURE / read-only / clockless: `readAt` is supplied at the CLI boundary (track holds no clock), the
    // baseline commit resolves HEAD/refs/short-SHA → 40-char, and `ctx.eventsPath` is the single store.
    const doc = focusTrack.readDecisionDossier(
      ctx.eventsPath,
      { workspace, baselineCommit, decisionId },
      new Date().toISOString(),
    )
    // U-19: the JSON surface has no renderer, so it validates the doc through the SAME presentation
    // gate (readability included) via the vendored union validator (`v1 | v2` — Track's dossier
    // model stores v1 fields today, so the serialized document carries no `schemaVersion`), then
    // emits the validated document verbatim.
    if (format === 'json') {
      const validated = validation.assertDecisionDossierForPresentation(doc)
      io.out(`${JSON.stringify(validated, null, 2)}\n`)
      return 0
    }
    const rendered =
      format === 'md' ? core.renderMd(doc) : format === 'html' ? core.renderHtml(doc, HTML_HOOKS) : core.renderTerminal(doc)
    io.out(rendered.endsWith('\n') ? rendered : `${rendered}\n`)
    return 0
  } catch (error) {
    if (fallback === 'track-record' && decision !== undefined && error instanceof validation.DecisionDossierValidationError) {
      const title = htmlEscape(decision.title)
      const record = htmlEscape(JSON.stringify({
        id: decision.id, workspace: decision.workspace, title: decision.title, outcome: decision.outcome, dossier: decision.dossier,
      }, null, 2))
      io.out(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>\n` +
        `<body><h1>${title}</h1><p>Track decision record</p><pre style="white-space:pre-wrap">${record}</pre></body></html>\n`)
      return 0
    }
    // Preserve focus's scriptable exit codes for a missing decision or an incompatible read contract.
    if (error instanceof focusTrack.DecisionNotFoundError) {
      io.err(`error: ${error.message}\n`)
      return 3
    }
    if (error instanceof focusTrack.TrackContractMismatchError) {
      io.err(`error: ${error.message}\n`)
      return 4
    }
    io.err(`error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

/**
 * `track scope validate --workspace <id> --baseline-commit <sha> [--content <path>] [--locator <l>]
 * [--claimed-item <id>] [--infer-delivered-out-of-scope] [--format json|text]` — Scope §B(b). A PURE,
 * read-only, fail-closed, ADVISORY validation over `TrackReader.scopeValidate`. Routed through the
 * serve-empty read path. The rc is ADVISORY: 0 even on semantic findings (it is NOT a commit gate);
 * non-zero ONLY when the sidecar is stale (fail-closed) or an error is thrown. `--content` is a FILE
 * path read at the CLI boundary (the library takes the content string); `--baseline-commit` resolves
 * via resolveCommit (so HEAD/refs work).
 */
function cmdScope(args: string[], ctx: Ctx): number {
  const { io } = ctx
  if (args[0] !== 'validate') {
    io.err('usage: track scope validate --workspace <id> --baseline-commit <sha> [--content <path>] [--locator <l>] [--claimed-item <id>] [--infer-delivered-out-of-scope] [--format json|text]\n')
    return 2
  }
  const { flags } = parseFlags(args.slice(1))
  const workspace = opt(flags, 'workspace')
  if (workspace === undefined) {
    io.err('usage: track scope validate --workspace <id> --baseline-commit <sha> [--content <path>] [--locator <l>] [--claimed-item <id>] [--infer-delivered-out-of-scope] [--format json|text]\n')
    return 2
  }
  const format = oneOf(opt(flags, 'format') ?? 'text', ['json', 'text'], '--format')
  const contentPath = opt(flags, 'content')
  const content = contentPath !== undefined ? readFileSync(isAbsolute(contentPath) ? contentPath : join(io.cwd, contentPath), 'utf8') : undefined
  const reader = new TrackReader(ctx.eventsPath)
  const result = reader.scopeValidate({
    workspace,
    baselineCommit: resolveCommit(io.cwd, opt(flags, 'baseline-commit')),
    ...(content !== undefined ? { content } : {}),
    ...(opt(flags, 'locator') !== undefined ? { locator: req(flags, 'locator') } : {}),
    ...(opt(flags, 'claimed-item') !== undefined ? { claimedItemId: req(flags, 'claimed-item') } : {}),
    ...(flags['infer-delivered-out-of-scope'] === true ? { inferDeliveredOutOfScope: true } : {}),
  })
  if (format === 'json') {
    io.out(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    const lines = [`status: ${result.status}`]
    for (const w of result.perWp) {
      const ev = w.evidenceStatus !== undefined ? ` evidence:${w.evidenceStatus}` : ''
      lines.push(`${w.label} ${w.wpId} ${w.declared ? 'declared' : 'undeclared'} ${w.semanticStatus}${ev}`)
    }
    for (const f of result.findings) lines.push(`finding: ${f.code}${f.wpId !== undefined ? ` (${f.wpId})` : ''} — ${f.message}`)
    io.out(`${lines.join('\n')}\n`)
  }
  // ADVISORY rc: a stale sidecar is fail-closed (rc=1); semantic findings are advisory (rc=0).
  return result.status === 'stale' ? 1 : 0
}

function cmdValidate(args: string[], ctx: Ctx, noStore = false): number {
  const { io } = ctx
  const { flags } = parseFlags(args)
  void flags
  const s = store(ctx)
  let events
  try {
    events = s.readAll()
  } catch (error) {
    io.out(`INVALID: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  // Serve-empty: no `.track` resolved ⇒ an absent store is an INTEGRAL empty stream (ok:true), with a
  // no-store warning already on stderr (rc=0). A MALFORMED *existing* log still fails-closed above (rc=1).
  if (noStore) {
    io.out(`OK: no .track store — 0 events, integral empty stream\n`)
    return 0
  }
  const integrity = validate(events, readHead(ctx.eventsPath))
  const trackDir = dirname(ctx.eventsPath)
  const journalFolder = basename(trackDir) === '.track' ? dirname(trackDir) : trackDir
  const desync = desyncFindings(new Track(s).state(), journalFolder, { env: io.env ?? process.env })
  const findings = [...integrity.findings.map((f) => ({ ...f })), ...desync]
  if (findings.length === 0) {
    io.out(`OK: ${events.length} events, integrity + desync clean\n`)
    return 0
  }
  io.out(`INVALID: ${integrity.findings.length} integrity + ${desync.length} desync finding(s)\n`)
  io.out(`${JSON.stringify(findings, null, 2)}\n`)
  return 1
}

/**
 * `track reseal` (Lot L3, spec §1.3) — re-chain a union-merged `.track/events.jsonl` in place.
 * `.gitattributes` pins `merge=union`, so a merge of two branches that each appended disjoint events
 * keeps BOTH suffixes — but the union-merged log carries a broken positional `prevHash` chain, which
 * makes the store fail-closed on the next append. `reseal` recomputes ONLY the integrity frame
 * (`seq`, `prevHash`) of every event: `id` and `contentHash` (the hash of the frame-free `EventCore`)
 * are preserved verbatim, so `events-contains` containment over ids survives a reseal. Fail-closed
 * (`IntegrityError` → rc=1, log untouched): a tampered core (`content-hash`), a duplicate id with
 * divergent content (`duplicate-event-id`), or any `validate` finding the re-chain cannot repair
 * (e.g. a command batch interleaved across the merge seam, `batch-noncontiguous`).
 */
function cmdReseal(args: string[], ctx: Ctx): number {
  const { io } = ctx
  if (args.length > 0) {
    io.err('usage: track reseal\n')
    return 2
  }
  const result = store(ctx).reseal()
  io.out(
    `resealed ${result.events} events (${result.resealed} frames updated, ` +
      `${result.deduplicated} duplicates collapsed)\n`,
  )
  return 0
}

function cmdBranch(args: string[], ctx: Ctx): number {
  const { io } = ctx
  if (args[0] !== 'import') {
    io.err('usage: track branch import <BRANCH.md> [--commit <sha>]\n')
    return 2
  }
  const { positional, flags } = parseFlags(args.slice(1))
  const file = positional[0]
  if (file === undefined) {
    io.err('usage: track branch import <BRANCH.md> [--commit <sha>]\n')
    return 2
  }
  const content = readFileSync(isAbsolute(file) ? file : join(io.cwd, file), 'utf8')
  const track = writeTrack(ctx)
  const result = track.importBranch(content, {
    locator: file,
    fileSlug: basename(file).replace(/\.md$/, ''),
    commit: resolveCommit(io.cwd, opt(flags, 'commit')),
  })
  io.out(`Imported ${result.branchSlug}: ${result.created} created, ${result.updated} updated\n`)
  return 0
}

/**
 * `track ingest <file.jsonl> --workspace <w>` — apply a neutral WorkEvent stream (M2b channel ①). A
 * local-user channel pinned to one workspace; provenance is `transport:'import'` to keep batch ingest
 * distinguishable from interactive CLI writes in the audit log. Same shape as `branch import` /
 * `accept run --from`: a local-file adapter, not a network transport.
 */
function cmdIngest(args: string[], cliCtx: Ctx): number {
  const { io } = cliCtx
  const { positional, flags } = parseFlags(args)
  const file = positional[0]
  if (file === undefined) {
    io.err('usage: track ingest <file.jsonl> --workspace <w>\n')
    return 2
  }
  const workspace = req(flags, 'workspace')
  const raw = readFileSync(isAbsolute(file) ? file : join(io.cwd, file), 'utf8')
  const events: WorkEvent[] = []
  raw.split('\n').forEach((line, i) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    try {
      events.push(JSON.parse(trimmed) as WorkEvent)
    } catch {
      throw new DomainError(`ingest: malformed JSON on line ${i + 1}`)
    }
  })
  const ctx: IngestContext = {
    by: cliActor(io.cwd),
    workspace,
    prov: { transport: 'import', proposed: false, auth: 'local-user' },
  }
  const s = store(cliCtx)
  // `ingest().count` is the INPUT length, not the persisted count (a dedup'd WorkEvent is skipped, not
  // appended). To classify a genuine no-op we compare the persisted log length before/after: if nothing
  // new landed, EVERY event was a dedup'd retry — say "no-op" explicitly (WHITELISTED), never imply a write.
  const before = s.readAll().length
  const result = ingest(events, ctx, s)
  const after = s.readAll().length
  if (after === before) {
    io.out('no-op: 0 event(s) ingested (already applied)\n')
    return 0
  }
  for (const id of result.ids) io.out(`${id ?? '-'}\n`)
  return 0
}
