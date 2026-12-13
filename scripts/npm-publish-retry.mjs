#!/usr/bin/env node
// #821: retry explicit Sigstore failures and block publish after an inconclusive version probe.
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const BACKOFF_SECONDS = [15, 30] // 2 retries = 3 tries at most
const TRANSIENT_RE = /^(?:npm (?:error|ERR!)[ \t]+(?:code[ \t]+)?)?TLOG_CREATE_ENTRY_ERROR\b|^(?:npm (?:error|ERR!)[ \t]+.*)?sigstore\b[^\r\n]*\b(?:HTTP(?:\/\d(?:\.\d)?)?[ \t]+|(?:status(?: code)?|error)[ \t]*[:=]?[ \t]*)5\d{2}\b/im

export const isTransientSigstoreError = (output) => TRANSIENT_RE.test(String(output ?? ''))

export function classifyViewResult({ status, output }) {
  if (status === 0) return 'present'
  const codes = [...String(output ?? '').matchAll(/^npm (?:error|ERR!)[ \t]+code[ \t]+(\S+)[ \t]*\r?$/gm)]
  return codes.length > 0 && codes.every(([, code]) => code === 'E404') ? 'absent' : 'indeterminate'
}

export const isVersionProbe = (args) => args[0] === 'view' && args[2] === 'version'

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
