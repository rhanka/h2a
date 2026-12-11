#!/usr/bin/env node
// npm shim for the release publish job (#821). `npm publish` is retried with
// bounded backoff when sigstore / the transparency log answers a transient
// error (TLOG_CREATE_ENTRY_ERROR, 5xx); every other npm command and every
// other failure passes straight through with npm's own exit status.
// Usage: node npm-publish-retry.mjs <real-npm> <npm args...>
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

export const BACKOFF_SECONDS = [15, 30, 60, 120, 240]
const TRANSIENT_RE = /TLOG_CREATE_ENTRY_ERROR|error creating tlog entry|transparency log|sigstore.*\b5\d\d\b/i

export const isTransientSigstoreError = (output) => TRANSIENT_RE.test(String(output ?? ''))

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

async function main() {
  const [realNpm, ...args] = process.argv.slice(2)
  if (args[0] !== 'publish') process.exit(spawnSync(realNpm, args, { stdio: 'inherit' }).status ?? 1)
  process.exitCode = await runWithRetry(() => {
    const result = spawnSync(realNpm, args, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'pipe'] })
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    return { status: result.status ?? 1, output: `${result.stdout}\n${result.stderr}` }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
