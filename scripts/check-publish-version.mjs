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
//                   publication is real, so an existing version is a
//                   REPUBLISH and must fail before any `npm publish` runs.
//                   A version that merely EXISTS while a newer release
//                   supersedes it is a no-op, reported as a warning: the
//                   backfill path exists for exactly that case.
//
// The registry is read with `npm view <pkg> versions --json`, so a version
// that exists but is not tagged `next` is still seen. Never a network call
// from the PR mode beyond that read, and no registry write anywhere.
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

/** The five published packages, in installable dependency order. */
export const PUBLISHED_PACKAGES = ['@sentropic/track', '@sentropic/h2a-runtime', '@sentropic/h2a', '@sentropic/h2a-cli', '@sentropic/focus']

export const MODES = ['pr', 'release']
export const OUTCOMES = ['not-published', 'published', 'superseded']

const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-([0-9A-Za-z.-]+))?$/

/** Semantic precedence of two release versions; prereleases sort below their base. */
export function compareVersions(left, right) {
  const parse = (version) => {
    const match = VERSION_RE.exec(version ?? '')
    if (!match) throw new Error(`invalid version: ${JSON.stringify(version)}`)
    return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[5] ? match[5].split('.') : [] }
  }
  const a = parse(left), b = parse(right)
  for (let i = 0; i < 3; i += 1) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] < b.numbers[i] ? -1 : 1
  if (a.pre.length === 0 || b.pre.length === 0) return a.pre.length === b.pre.length ? 0 : (a.pre.length === 0 ? 1 : -1)
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const numeric = /^\d+$/.test(a.pre[i]) && /^\d+$/.test(b.pre[i])
    return numeric ? (Number(a.pre[i]) < Number(b.pre[i]) ? -1 : 1) : (a.pre[i] < b.pre[i] ? -1 : 1)
  }
  return 0
}

/**
 * Classify ONE package against the versions the registry already holds.
 * `registryVersions` is the output of `npm view <pkg> versions --json`, or
 * null when the package is absent from the registry (npm exits non-zero).
 */
export function classifyPackage(name, version, registryVersions, { tag = 'next' } = {}) {
  if (!VERSION_RE.test(version ?? '')) throw new Error(`${name}: invalid version ${JSON.stringify(version)}`)
  const versions = Array.isArray(registryVersions) ? registryVersions : (registryVersions ? [registryVersions] : [])
  if (!versions.includes(version)) return { name, version, outcome: 'not-published' }
  const newer = versions.filter((other) => compareVersions(other, version) > 0).sort(compareVersions).pop()
  if (newer) return { name, version, outcome: 'superseded', supersededBy: newer, registryTag: tag }
  return { name, version, outcome: 'published', registryTag: tag }
}

/** A published version blocks only the real publication path, never a PR. */
export function blocksPublication(mode, details) {
  return mode === 'release' && details.outcome === 'published'
}

function report(mode, details, log) {
  const { name, version } = details
  if (details.outcome === 'not-published') {
    log(`${name}@${version}: not on the registry; this publication is new.`)
  } else if (mode === 'pr') {
    log(`::notice::${name}@${version} is already on the registry (dist-tag ${details.registryTag ?? 'next'}); an ordinary PR does not publish it, so this is informational — no version bump is required to pass this check.`)
  } else if (details.outcome === 'superseded') {
    log(`::warning::${name}@${version} is already on the registry but ${details.supersededBy} supersedes it; nothing to republish (idempotent release re-run or backfill).`)
  } else {
    log(`::error::${name}@${version} is already on the registry at the ${details.registryTag ?? 'next'} dist-tag; refusing to REPUBLISH an existing version. Bump the version and cut a new tag.`)
  }
}

/**
 * Run the guard. `viewVersions` and `log` are injected so tests never touch
 * the network; the CLI below supplies the real `npm view` call.
 */
export function checkPublishVersion({ mode, packages, viewVersions, log = console.log }) {
  if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join(', ')}`)
  if (!packages?.length) throw new Error('at least one package version is required')
  const results = packages.map(({ name, version }) => {
    const details = classifyPackage(name, version, viewVersions(name), { tag: version.includes('-') ? 'next' : 'latest' })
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

/** `npm view <pkg> versions --json`; null when the package is not published at all. */
export function registryVersions(name) {
  try {
    const raw = execFileSync('npm', ['view', name, 'versions', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return null
  }
}

function parseArgs(argv) {
  const args = { mode: undefined, packages: [] }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--mode') { args.mode = argv[index + 1]; index += 1 }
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

function main() {
  const { mode, packages } = parseArgs(process.argv.slice(2))
  const summary = checkPublishVersion({ mode, packages, viewVersions: registryVersions })
  process.exitCode = summary.failed ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main()
