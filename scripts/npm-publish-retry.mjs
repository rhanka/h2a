#!/usr/bin/env node
// npm shim for the release publish job (#821).
//  - `npm publish` is retried with bounded backoff (max 3 tries) when sigstore /
//    the transparency log answers a transient error (TLOG_CREATE_ENTRY_ERROR,
//    5xx); every other failure passes straight through with npm's exit status.
//  - `npm view <spec> version` is the workflow's "already published?" probe. Only
//    a genuine E404 means absent; any other failure (network, 5xx, auth) is
//    INDETERMINATE: it is reported, recorded in a marker file, and every later
//    `npm publish` refuses to run, so an unreadable registry never leads to a
//    republish attempt.
// Usage: node npm-publish-retry.mjs <real-npm> <npm args...>
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const BACKOFF_SECONDS = [15, 30] // 2 retries = 3 tries at most
const TRANSIENT_RE = /TLOG_CREATE_ENTRY_ERROR|error creating tlog entry|transparency log|sigstore.*\b5\d\d\b/i

export const isTransientSigstoreError = (output) => TRANSIENT_RE.test(String(output ?? ''))

/** `{status, output}` of `npm view <spec> version` -> 'present' | 'absent' | 'indeterminate'. */
export function classifyViewResult({ status, output }) {
  if (status === 0) return 'present'
  return /\bE404\b|code E404|404 Not Found/i.test(String(output ?? '')) ? 'absent' : 'indeterminate'
}

export const isVersionProbe = (args) => args[0] === 'view' && args[2] === 'version'

/** `attempt()` -> { status, output }. Returns the final exit status. */
export async function runWithRetry(attempt, { delays = BACKOFF_SECONDS, sleep = (s) => new Promise((r) => setTimeout(r, s * 1000)), log = console.error } = {}) {
  for (let index = 0; ; index += 1) {
    const { status, output } = attempt()
    if (status === 0) return 0
    if (!isTransientSigstoreError(output) || index >= delays.length) return status || 1
    log(`::warning::transient sigstore/transparency-log error; retrying in ${delays[index]}s (retry ${index + 1}/${delays.length})`)
    await sleep(delays[index])
  }
}

const markerPath = () => process.env.NPM_SHIM_MARKER ?? join(process.env.RUNNER_TEMP ?? tmpdir(), 'npm-view-indeterminate')

function runNpm(realNpm, args) {
  const result = spawnSync(realNpm, args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] })
  process.stdout.write(result.stdout ?? '')
  process.stderr.write(result.stderr ?? '')
  return { status: result.status ?? 1, output: `${result.stdout}\n${result.stderr}` }
}

async function main() {
  const [realNpm, ...args] = process.argv.slice(2)
  if (isVersionProbe(args)) {
    const result = runNpm(realNpm, args)
    if (classifyViewResult(result) === 'indeterminate') {
      writeFileSync(markerPath(), `${args[1]}\n`)
      console.error(`::error::npm view ${args[1]} failed without a 404: registry state is unknown, no publish will be attempted.`)
    }
    process.exit(result.status)
  }
  if (args[0] !== 'publish') process.exit(spawnSync(realNpm, args, { stdio: 'inherit' }).status ?? 1)
  if (existsSync(markerPath())) {
    console.error('::error::refusing to publish: a previous `npm view` was indeterminate (not a 404), so the package may already exist.')
    process.exit(1)
  }
  process.exitCode = await runWithRetry(() => runNpm(realNpm, args))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
