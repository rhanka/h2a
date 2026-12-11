#!/usr/bin/env node
// "Would this publication REPUBLISH a version that is already on npm?"
//
// The answer means two different things, so this guard answers in two modes
// instead of one boolean:
//
//   --mode pr       An ordinary pull request. The checkout version equals the
//                   published `next` version most of the time (every open PR
//                   after a release), and that is EXPECTED, not a defect:
//                   npm never receives a PR build. Equality is reported as
//                   info (`::notice`) and never fails the check.
//   --mode release  The release path (tag push or backfill dispatch). The
//                   publication is real, so ANY version already on the
//                   registry is a REPUBLISH and must fail before any
//                   `npm publish` runs — including a version that a newer
//                   release supersedes, because the backfill path must not
//                   silently re-upload existing bytes.
//
// "Not published" is an affirmative answer from the registry (an explicit
// npm 404, or an empty version list). A network failure, an unreadable JSON
// body or any other npm error is UNKNOWN, and an unknown registry FAILS the
// release path: publishing on an unverified read is exactly the duplicated
// release this guard exists to prevent.
//
// The registry is read with `npm view <pkg> versions --json`, so a version
// that exists but is not tagged `next` is still seen. Never a network call
// from the PR mode beyond that read, and no registry write anywhere.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

/** The five published packages, in installable dependency order. */
export const PUBLISHED_PACKAGES = ['@sentropic/track', '@sentropic/h2a-runtime', '@sentropic/h2a', '@sentropic/h2a-cli', '@sentropic/focus']

export const MODES = ['pr', 'release']
export const OUTCOMES = ['not-published', 'published', 'superseded', 'unreadable']

const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-([0-9A-Za-z.-]+))?$/

const NUMERIC_IDENTIFIER_RE = /^\d+$/

/**
 * Sign of `left - right` for two non-negative decimal integer strings of any
 * length. `rc.9007199254740993` and `rc.9007199254740992` must not compare
 * equal (Number() would round them together), so compare by length and only
 * then lexically — never through Number.
 */
function compareNumericIdentifiers(left, right) {
  const a = left.replace(/^0+(?=\d)/, ''), b = right.replace(/^0+(?=\d)/, '')
  if (a.length !== b.length) return a.length < b.length ? -1 : 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

const isNumericIdentifier = (identifier) => NUMERIC_IDENTIFIER_RE.test(identifier)

/**
 * Semantic precedence of two versions (SemVer 2.0.0 §11); prereleases sort
 * below their base. Prerelease identifiers are compared pairwise:
 * numeric < alphanumeric, numeric compared as integers, alphanumeric as ASCII.
 */
export function compareVersions(left, right) {
  const parse = (version) => {
    const match = VERSION_RE.exec(version ?? '')
    if (!match) throw new Error(`invalid version: ${JSON.stringify(version)}`)
    return { numbers: [match[1], match[2], match[3]], pre: match[5] ? match[5].split('.') : [] }
  }
  const a = parse(left), b = parse(right)
  for (let i = 0; i < 3; i += 1) {
    const order = compareNumericIdentifiers(a.numbers[i], b.numbers[i])
    if (order !== 0) return order
  }
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : (a.pre.length === 0 ? 1 : -1)
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const aNumeric = isNumericIdentifier(a.pre[i]), bNumeric = isNumericIdentifier(b.pre[i])
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return aNumeric ? compareNumericIdentifiers(a.pre[i], b.pre[i]) : (a.pre[i] < b.pre[i] ? -1 : 1)
  }
  return 0
}

/**
 * Classify ONE package against the versions the registry already holds.
 *
 * `registry` is the structured result of the registry read, so the three
 * possible states stay distinguishable instead of collapsing into one falsy
 * value:
 *   { status: 'listed', versions: [...] }  the registry answered;
 *   { status: 'absent' }                    an explicit npm 404 / E404;
 *   { status: 'unreadable', reason }        network failure, bad JSON, any
 *                                           other npm error — NOT conclusive.
 *
 * An exact version present anywhere in the list is a REPUBLISH on the release
 * path, even when a newer version supersedes it: a backfill dispatch may not
 * silently republish bytes that are already on npm.
 */
export function classifyPackage(name, version, registry, { tag = 'next' } = {}) {
  if (!VERSION_RE.test(version ?? '')) throw new Error(`${name}: invalid version ${JSON.stringify(version)}`)
  // Tolerate a bare array / null (a version list, or nothing) so callers may
  // pass either the structured read or the list it holds.
  const read = Array.isArray(registry) ? { status: 'listed', versions: registry } : (registry ?? { status: 'absent' })
  const versions = read.versions ?? []
  if (read.status === 'unreadable') {
    return { name, version, outcome: 'unreadable', reason: read.reason ?? 'registry read failed', registryTag: tag }
  }
  if (read.status === 'absent' || versions.length === 0) return { name, version, outcome: 'not-published' }
  if (!versions.includes(version)) return { name, version, outcome: 'not-published' }
  const newer = versions.filter((other) => compareVersions(other, version) > 0).sort(compareVersions).pop()
  if (newer) return { name, version, outcome: 'superseded', supersededBy: newer, registryTag: tag }
  return { name, version, outcome: 'published', registryTag: tag }
}

/**
 * The single decision point. A version already on the registry — including one
 * a newer release supersedes — blocks the release path only: a PR publishes
 * nothing, so equality there stays informational. An UNREADABLE registry
 * blocks the release too, since an unproven "absent" would become a publish.
 */
export function blocksPublication(mode, details) {
  if (mode !== 'release') return false
  // #821: already on npm with the SAME bytes we would publish = resume, not republish.
  if (details.resumable) return false
  return details.outcome === 'published' || details.outcome === 'superseded' || details.outcome === 'unreadable'
}

function report(mode, details, log) {
  const { name, version } = details
  if (details.resumable && mode === 'release') return log(`${name}@${version}: already published with the expected integrity; the publish step will skip it (resume).`)
  if (details.outcome === 'not-published') {
    log(`${name}@${version}: not on the registry; this publication is new.`)
  } else if (details.outcome === 'unreadable') {
    const message = `${name}@${version}: the registry could not be read (${details.reason}); this is NOT evidence that the version is unpublished.`
    log(mode === 'release' ? `::error::${message} Refusing to publish on an unverified registry.` : `::warning::${message}`)
  } else if (mode === 'pr') {
    log(`::notice::${name}@${version} is already on the registry (dist-tag ${details.registryTag ?? 'next'}); an ordinary PR does not publish it, so this is informational — no version bump is required to pass this check.`)
  } else if (details.outcome === 'superseded') {
    log(`::error::${name}@${version} is already on the registry (${details.supersededBy} supersedes it); refusing to REPUBLISH an existing version, even from the backfill path.`)
  } else {
    log(`::error::${name}@${version} is already on the registry; refusing to REPUBLISH an existing version. Bump the version and cut a new tag.`)
  }
}

/**
 * Run the guard. `readRegistry` and `log` are injected so tests never touch
 * the network; the CLI below supplies the real `npm view` call.
 */
export function checkPublishVersion({ mode, packages, readRegistry, viewVersions, integrity, log = console.log }) {
  if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`)
  if (!packages?.length) throw new Error('at least one package version is required')
  const read = readRegistry ?? ((name) => ({ status: 'listed', versions: normalizeVersions(viewVersions(name)) }))
  const results = packages.map(({ name, version }) => {
    const details = classifyPackage(name, version, read(name), { tag: version.includes('-') ? 'next' : 'latest' })
    if (details.outcome === 'published' || details.outcome === 'superseded') {
      const { local, remote } = integrity?.({ name, version }) ?? {}
      if (local && local === remote) details.resumable = true
    }
    report(mode, details, log)
    return details
  })
  const blocking = results.filter((details) => blocksPublication(mode, details))
  const summary = {
    mode,
    outcomes: Object.fromEntries(OUTCOMES.map((outcome) => [outcome, results.filter((details) => details.outcome === outcome).length])),
    blocking: blocking.map(({ name, version }) => ({ name, version })),
    failed: blocking.length > 0,
  }
  log(`publish-version (${mode}): ${JSON.stringify(summary)}`)
  return summary
}

function normalizeVersions(read) {
  if (read == null) return []
  return Array.isArray(read) ? read : [read]
}

const NOT_FOUND_RE = /\bE404\b|404 Not Found/

/**
 * `npm view <pkg> versions --json`, reported as a structured read so absence
 * stays distinguishable from failure:
 *   exit 0 + JSON version list → { status: 'listed', versions }
 *   explicit npm 404 / E404    → { status: 'absent' }
 *   any other npm failure,     → { status: 'unreadable', reason }
 *   an empty body, or JSON
 *   that is not a version list
 */
export function readRegistryVersions(name) {
  let stdout
  try {
    stdout = execFileSync('npm', ['view', name, 'versions', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr = `${error?.stderr ?? ''}\n${error?.message ?? ''}`
    if (NOT_FOUND_RE.test(stderr)) return { status: 'absent' }
    return { status: 'unreadable', reason: stderr.split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? 'npm view failed' }
  }
  const raw = stdout.trim()
  if (!raw) return { status: 'absent' }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { status: 'unreadable', reason: `unparsable npm view JSON: ${error.message}` }
  }
  const versions = Array.isArray(parsed) ? parsed : [parsed]
  const invalid = versions.find((entry) => !VERSION_RE.test(String(entry)))
  if (invalid !== undefined) return { status: 'unreadable', reason: `npm view returned a non-version entry: ${JSON.stringify(invalid)}` }
  if (versions.length === 0) return { status: 'absent' }
  return { status: 'listed', versions: versions.map(String) }
}

function parseArgs(argv) {
  const args = { mode: undefined, packages: [], tarballDir: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--mode') { args.mode = argv[index + 1]; index += 1 }
    else if (argv[index] === '--tarball-dir') { args.tarballDir = argv[index + 1]; index += 1 }
    else if (argv[index] === '--package') {
      const spec = argv[index + 1] ?? ''
      const at = spec.lastIndexOf('@')
      if (at <= 0) throw new Error(`--package expects name@version, got ${JSON.stringify(spec)}`)
      args.packages.push({ name: spec.slice(0, at), version: spec.slice(at + 1) })
      index += 1
    } else throw new Error(`unknown argument: ${argv[index]}`)
  }
  return args
}

/** Local verified tarball integrity vs the registry's dist.integrity, for resume. */
export function tarballIntegrity(dir) {
  return ({ name, version }) => {
    try {
      const file = `${dir}/sentropic-${name.replace('@sentropic/', '')}-${version}.tgz`
      const local = 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64')
      const remote = execFileSync('npm', ['view', `${name}@${version}`, 'dist.integrity'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      return { local, remote }
    } catch { return {} }
  }
}

function main() {
  const { mode, packages, tarballDir } = parseArgs(process.argv.slice(2))
  const summary = checkPublishVersion({ mode, packages, readRegistry: readRegistryVersions, integrity: tarballDir ? tarballIntegrity(tarballDir) : undefined })
  process.exitCode = summary.failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
