#!/usr/bin/env node
// MR-07 (INV-3): every predecessor of the candidate on latest/next inside the window (last 14 days,
// latest/next carriers, N-1) must have its entry digest, recomputed from its integrity-verified
// tarball, in the candidate h2a tarball allow-list. --tarballs <dir> [--now ISO] [--days N]; exit 0/1/2.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { compareVersions } from './check-publish-version.mjs'
import { canonicalJsonValue } from './release.mjs'

export const GATED_PACKAGES = ['@sentropic/h2a', '@sentropic/track']
const ENTRIES_PATH = 'package/registry/entries.v1.json'

/** One regular file from a gzipped ustar archive, or null. */
export function readTarFile(tgz, wanted) {
  const tar = gunzipSync(tgz)
  for (let at = 0; at + 512 <= tar.length;) {
    const field = (start, length) => tar.subarray(at + start, at + start + length).toString('utf8').replace(/\0.*$/s, '')
    const name = field(0, 100)
    if (!name) return null
    const size = Number.parseInt(field(124, 12).trim() || '0', 8)
    const prefix = field(257, 6) === 'ustar' ? field(345, 155) : ''
    if ((prefix ? `${prefix}/${name}` : name) === wanted && '0\0'.includes(field(156, 1) || '0')) {
      return Buffer.from(tar.subarray(at + 512, at + 512 + size))
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return null
}

export const verifyIntegrity = (bytes, integrity) =>
  String(integrity ?? '').split(/\s+/).includes(`sha512-${createHash('sha512').update(bytes).digest('base64')}`)

/** sha256 of the canonical first registry entry, as scripts/release.mjs derives it. */
export const entryDigest = (text) => createHash('sha256').update(canonicalJsonValue(JSON.parse(text).entries[0]), 'utf8').digest('hex')

/** The digests inside the PRIOR_SHIPPED_ENTRY_DIGESTS map of a prior-table source (.ts or .js). */
export function allowListDigests(source) {
  const start = source.indexOf('PRIOR_SHIPPED_ENTRY_DIGESTS')
  const end = start < 0 ? -1 : source.indexOf('\n]);', start)
  if (end < 0) throw new Error('allow-list PRIOR_SHIPPED_ENTRY_DIGESTS not found in the candidate prior-digest table')
  return new Set([...source.slice(start, end).matchAll(/"([0-9a-f]{64})"/g)].map((match) => match[1]))
}

/** Published predecessors of `candidate` inside the compatibility window, ascending. */
export function windowVersions(packument, candidate, { now, days = 14 }) {
  const before = Object.keys(packument.versions ?? {}).filter((v) => compareVersions(v, candidate) < 0).sort(compareVersions)
  const tags = packument['dist-tags'] ?? {}, since = now.getTime() - days * 86_400_000
  return before.filter((v) => v === before.at(-1) || v === tags.latest || v === tags.next || Date.parse(packument.time?.[v]) >= since)
}

export async function checkPredecessorDigests({ candidate, allowed, readPackument, fetchTarball, now, days = 14, log = console.log }) {
  const missing = [], unverified = []
  let checked = 0
  for (const name of GATED_PACKAGES) {
    const packument = await readPackument(name)
    for (const version of windowVersions(packument, candidate, { now, days })) {
      checked += 1
      const dist = packument.versions[version].dist ?? {}
      const bytes = await fetchTarball(dist.tarball)
      const text = bytes && verifyIntegrity(bytes, dist.integrity) ? readTarFile(bytes, ENTRIES_PATH) : null
      const digest = text && entryDigest(text.toString('utf8'))
      if (!text) { unverified.push({ name, version }); log(`::error::${name}@${version} failed integrity or has no ${ENTRIES_PATH}; refusing an unverified predecessor.`) }
      else if (!allowed.has(digest)) { missing.push({ name, version, digest }); log(`::error::${name}@${version} digest ${digest} is missing from PRIOR_SHIPPED_ENTRY_DIGESTS of ${candidate}; bridges pinned on it would be refused (INV-3).`) }
    }
  }
  const summary = { candidate, checked, missing, unverified, failed: missing.length + unverified.length > 0 }
  log(`predecessor-digests: ${JSON.stringify({ candidate, checked, missing: missing.length, unverified: unverified.length, failed: summary.failed })}`)
  return summary
}

async function readUrl(url, kind) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`registry ${kind} read failed: ${url} (${response.status})`)
  return kind === 'json' ? response.json() : Buffer.from(await response.arrayBuffer())
}

async function main(argv) {
  const args = Object.fromEntries(argv.flatMap((token, i) => (token.startsWith('--') ? [[token.slice(2), argv[i + 1]]] : [])))
  if (!args.tarballs) throw new Error('--tarballs <dir> is required')
  const h2a = readdirSync(args.tarballs).filter((file) => file.endsWith('.tgz')).map((file) => readFileSync(join(args.tarballs, file)))
    .find((tgz) => JSON.parse(readTarFile(tgz, 'package/package.json') ?? '{}').name === '@sentropic/h2a')
  if (!h2a) throw new Error(`no @sentropic/h2a tarball in ${args.tarballs}`)
  const registry = (process.env.npm_config_registry || 'https://registry.npmjs.org/').replace(/\/?$/, '/')
  const summary = await checkPredecessorDigests({
    candidate: JSON.parse(readTarFile(h2a, 'package/package.json')).version,
    // C2: the thin package carries the prior table in its own file;
    // pre-thin tarballs keep it inside bridge-lock.js, read as fallback.
    allowed: allowListDigests(String(
      readTarFile(h2a, 'package/dist/registry/prior-shipped-entry-digests.js')
      ?? readTarFile(h2a, 'package/dist/registry/bridge-lock.js')
      ?? '')),
    readPackument: (name) => readUrl(`${registry}${name.replace('/', '%2f')}`, 'json'),
    fetchTarball: (url) => readUrl(url, 'bytes').catch(() => null),
    now: args.now ? new Date(args.now) : new Date(),
    days: args.days ? Number(args.days) : 14,
  })
  return summary.failed ? 1 : 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error) => {
    console.error(`::error::predecessor-digests: ${error.message}`)
    process.exitCode = 2
  })
}
