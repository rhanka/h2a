#!/usr/bin/env node
import { scopedMkdtemp } from "../packages/h2a-runtime/src/scoped-temp.mjs";
// CI-only release preparation and promotion proof. No registry writes here.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { checkLockstepVersions } from './check-lockstep-versions.mjs'
import { checkPluginContentVersionBump, checkPluginManifestSync } from './check-plugin-version.mjs'

const names = ['track', 'h2a-runtime', 'h2a', 'h2a-cli']
const triple = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
const command = (bin, args) => execFileSync(bin, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim()
const tree = () => command('git', ['rev-parse', 'HEAD^{tree}'])

// Published, but never offered through `next`: release.yml gives these versions the tag `hold`.
const heldReleases = new Set(['0.98.13-rc.29'])
export const candidateTag = releaseVersion => heldReleases.has(releaseVersion) ? 'hold' : 'next'

export function packageVersionsFor(releaseVersion, focusBase, cliBase = '0.6.0') {
  return {
    ...Object.fromEntries(names.map(name => ['@sentropic/' + name, releaseVersion])),
    '@sentropic/focus': focusBase + releaseVersion.slice(releaseVersion.split('-')[0].length),
    '@sentropic/cli': cliBase + releaseVersion.slice(releaseVersion.split('-')[0].length),
  }
}

export function validateLockstepForTag(currentLockstep, targetVersion) {
  const targetBase = targetVersion.split('-')[0]
  const targetIsRc = targetVersion !== targetBase
  const validLockstepRc = new RegExp(`^${triple}-rc\\.(0|[1-9]\\d*)$`).test(currentLockstep)
  if (currentLockstep !== targetBase && !(targetIsRc && validLockstepRc && currentLockstep.split('-')[0] === targetBase)) {
    throw new Error('tag base must match the lockstep release train')
  }
  if (targetIsRc && validLockstepRc) {
    const lockstepRc = Number(currentLockstep.slice(targetBase.length + 4))
    const tagRc = Number(targetVersion.slice(targetBase.length + 4))
    if (tagRc < lockstepRc) {
      throw new Error(`RC tag ${targetVersion} cannot precede lockstep release train ${currentLockstep}`)
    }
  }
}

function initReleaseContext() {
  const tag = process.env.BACKFILL_VERSION ? `v${process.env.BACKFILL_VERSION}` : process.env.GITHUB_REF?.replace(/^refs\/tags\//, '')
  if (process.env.GITHUB_ACTIONS !== 'true' || !new RegExp(`^v${triple}(-rc\\.(0|[1-9]\\d*))?$`).test(tag ?? '')) {
    throw new Error('release-candidate requires GitHub Actions and a vX.Y.Z or vX.Y.Z-rc.N tag')
  }
  const version = tag.slice(1), base = version.split('-')[0], rc = version !== base
  const repository = process.env.GITHUB_REPOSITORY
  // Focus joins the release wave, but keeps its own stable version in Git.
  const focusPath = 'packages/focus/package.json'
  const focus = JSON.parse(readFileSync(focusPath, 'utf8'))
  if (focus.name !== '@sentropic/focus' || !new RegExp(`^${triple}(-rc\\.(0|[1-9]\\d*))?$`).test(focus.version)) {
    throw new Error('focus must have its own valid release version')
  }
  const focusBase = focus.version.split('-')[0]
  const cli = JSON.parse(readFileSync('packages/cli/package.json', 'utf8'))
  if (cli.name !== '@sentropic/cli' || !new RegExp(`^${triple}(-rc\\.(0|[1-9]\\d*))?$`).test(cli.version)) throw new Error('cli must have its own valid release version')
  const cliBase = cli.version.split('-')[0], packages = packageVersionsFor(version, focusBase, cliBase)
  return { tag, version, base, rc, repository, focus, focusBase, cli, cliBase, packages }
}

const versionedAllowlist = new Set([
  'package.json',
  'package-lock.json',
  'packages/h2a/package.json',
  'packages/h2a-cli/package.json',
  'packages/h2a-runtime/package.json',
  'packages/track/package.json',
  'packages/cli/package.json',
  'packages/h2a/.claude-plugin/plugin.json',
  'packages/h2a/.codex-plugin/plugin.json',
  'packages/h2a/registry/entries.v1.json',
  'packages/track/registry/entries.v1.json',
  'packages/h2a/src/registry/shipped-entry-digests.ts',
  'packages/h2a/src/registry/bridge-lock.ts',
  'packages/h2a/src/registry/prior-shipped-entry-digests.ts',
  'packages/h2a/src/runtime/mcp-central-descriptor.js',
  'scripts/smoke-artifact.mjs'
])

export function appendPriorShippedDigestsContent(tsContent, records) {
  if (!Array.isArray(records) || records.length === 0) return tsContent
  const mapHeader = 'export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map(['
  const startIdx = tsContent.indexOf(mapHeader)
  if (startIdx === -1) return null
  const bodyStart = startIdx + mapHeader.length
  const endMarker = '\n]);'
  const endIdx = tsContent.indexOf(endMarker, bodyStart)
  if (endIdx === -1) return null
  let body = tsContent.slice(bodyStart, endIdx)
  for (const rec of records) {
    if (body.includes(JSON.stringify(rec.digest))) continue
    const entryLine = `  [${JSON.stringify(rec.digest)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)} }]`
    const sectionMatch = new RegExp(`^([ \\t]*// ${rec.id.replaceAll('.', '\\.')}\\b[^\\n]*)$`, 'm').exec(body)
    if (sectionMatch) {
      const insertAt = sectionMatch.index + sectionMatch[0].length
      const after = body.slice(insertAt)
      const needsComma = /\n\s*\[/.test(after)
      body = `${body.slice(0, insertAt)}\n${entryLine}${needsComma ? ',' : ''}${after}`
    } else {
      const hasEntries = /^\s*\[/m.test(body)
      body = `\n${entryLine}${hasEntries ? ',' : ''}${body}`
    }
  }
  return `${tsContent.slice(0, bodyStart)}${body}${tsContent.slice(endIdx)}`
}

export function canonicalJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  throw new Error(`non-JSON value of type ${typeof value}`)
}

function updateShippedEntriesForVersion(releaseVersion) {
  const specs = [
    ['packages/h2a/registry/entries.v1.json', releaseVersion],
    ['packages/track/registry/entries.v1.json', releaseVersion]
  ]
  const records = []
  for (const [rel, ver] of specs) {
    if (!existsSync(rel)) continue
    const wrapper = JSON.parse(readFileSync(rel, 'utf8'))
    const entry = wrapper?.entries?.[0]
    if (!entry?.publisher) continue
    entry.publisher.packageVersion = ver
    writeFileSync(rel, JSON.stringify(wrapper, null, 2) + '\n')
    records.push({
      id: entry.id,
      packageName: entry.publisher.packageName,
      packageVersion: ver,
      digest: createHash('sha256').update(canonicalJson(entry), 'utf8').digest('hex')
    })
  }
  if (records.length === 2) {
    const tsPath = 'packages/h2a/src/registry/shipped-entry-digests.ts'
    // C4: a missing current table must fail the release, never skip silently.
    if (!existsSync(tsPath)) {
      throw new Error(`${tsPath} is missing; run node scripts/generate-registry-entries.mjs so the shipped-entry digest table exists before publishing. Refusing to skip silently.`)
    }
    const tsOut =
      '// Generated by scripts/generate-registry-entries.mjs — do not edit by hand.\n' +
      'export interface ShippedEntryDigestRecord {\n' +
      '  readonly id: string;\n' +
      '  readonly packageName: string;\n' +
      '  readonly packageVersion: string;\n' +
      '  readonly digest: string;\n' +
      '}\n\n' +
      'export const CURRENT_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, ShippedEntryDigestRecord> = new Map([\n' +
      records
        .map(
          (rec) =>
            `  [${JSON.stringify(rec.id)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)}, digest: ${JSON.stringify(rec.digest)} }]`
        )
        .join(',\n') +
      '\n]);\n'
    writeFileSync(tsPath, tsOut)
    const jsPath = 'packages/h2a/dist/registry/shipped-entry-digests.js'
    if (existsSync(jsPath)) {
      const jsOut =
        '// Generated by scripts/generate-registry-entries.mjs — do not edit by hand.\n' +
        'export const CURRENT_SHIPPED_ENTRY_DIGESTS = new Map([\n' +
        records
          .map(
            (rec) =>
              `  [${JSON.stringify(rec.id)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)}, digest: ${JSON.stringify(rec.digest)} }]`
          )
          .join(',\n') +
        '\n]);\n'
      writeFileSync(jsPath, jsOut)
    }
  }
}

function prepare(ctx) {
  const { tag, version, rc, focus, focusBase, cli, cliBase, packages } = ctx
  const currentLockstep = checkLockstepVersions(process.cwd())
  validateLockstepForTag(currentLockstep, version)
  const smokePath = 'scripts/smoke-artifact.mjs'
  const smoke = readFileSync(smokePath, 'utf8')
  const lockstepPin = `const PINNED_RUNTIME_VERSION = '${currentLockstep}'`
  const versionPin = `const PINNED_RUNTIME_VERSION = '${version}'`
  const hasLockstepPin = smoke.split(lockstepPin).length === 2
  if (!hasLockstepPin) {
    throw new Error('smoke pin must match the release train exactly once')
  }
  const focusPin = `const PINNED_FOCUS_VERSION = '${focusBase}'`
  const focusRcPin = `const PINNED_FOCUS_VERSION = '${packages['@sentropic/focus']}'`
  if (smoke.split(focusPin).length !== 2 && !(rc && smoke.split(focusRcPin).length === 2)) {
    throw new Error('smoke focus pin must match the focus train exactly once')
  }
  if (focus.version !== focusBase) throw new Error('focus must keep its stable version in the source checkout')
  const cliPin = `const PINNED_CLI_VERSION = '${cliBase}'`, cliRcPin = `const PINNED_CLI_VERSION = '${packages['@sentropic/cli']}'`
  if (smoke.split(cliPin).length !== 2 && !(rc && smoke.split(cliRcPin).length === 2)) throw new Error('smoke cli pin must match the cli train exactly once')
  if (cli.version !== cliBase) throw new Error('cli must keep its stable version in the source checkout')
  const pluginManifestRels = ['packages/h2a/.claude-plugin/plugin.json', 'packages/h2a/.codex-plugin/plugin.json']
  const hasPluginManifests = pluginManifestRels.some((rel) => existsSync(rel))
  // Check plugin content bump BEFORE CI workspace stamps manifests so unbumped RC tags cannot mask stale git plugin.json.
  // Unpacked L0 lab copies (cleanse-artifact.mjs) strip `.git` and omit GITHUB_RUN_ID; enforce manifest sync there.
  if (hasPluginManifests) {
    if (existsSync('.git') || process.env.GITHUB_RUN_ID) checkPluginContentVersionBump(process.cwd())
    else checkPluginManifestSync(process.cwd())
  }
  if (rc) {
    for (const name of [...names, 'focus', 'cli']) {
      const path = join('packages', name, 'package.json'), manifest = JSON.parse(readFileSync(path, 'utf8'))
      manifest.version = packages[manifest.name]
      for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
        for (const dep of Object.keys(manifest[field] ?? {})) if (Object.hasOwn(packages, dep)) manifest[field][dep] = packages[dep]
      }
      writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
    }
    if (hasPluginManifests) {
      for (const pluginRel of pluginManifestRels) {
        if (!existsSync(pluginRel)) throw new Error(`missing plugin manifest: ${pluginRel}`)
        const pluginManifest = JSON.parse(readFileSync(pluginRel, 'utf8'))
        pluginManifest.version = packages['@sentropic/h2a']
        writeFileSync(pluginRel, JSON.stringify(pluginManifest, null, 2) + '\n')
      }
    }
    updateShippedEntriesForVersion(version)
    for (const descriptorPath of [
      'packages/h2a/src/runtime/mcp-central-descriptor.js',
      'packages/h2a/dist/runtime/mcp-central-descriptor.js'
    ]) {
      if (!existsSync(descriptorPath)) continue
      const raw = readFileSync(descriptorPath, 'utf8')
      const updated = raw.replace(
        /^export const embeddedPackageVersion = ["'][^"']*["'];$/m,
        `export const embeddedPackageVersion = ${JSON.stringify(version)};`
      )
      if (updated !== raw) writeFileSync(descriptorPath, updated)
    }
    let nextSmoke = smoke
    if (lockstepPin !== versionPin) nextSmoke = nextSmoke.replace(lockstepPin, versionPin)
    if (nextSmoke.includes(focusPin)) nextSmoke = nextSmoke.replace(focusPin, focusRcPin)
    if (nextSmoke.includes(cliPin)) nextSmoke = nextSmoke.replace(cliPin, cliRcPin)
    writeFileSync(smokePath, nextSmoke)
  }
  appendFileSync(process.env.GITHUB_ENV, `RELEASE_VERSION=${version}\nRELEASE_TAG=${tag}\nFOCUS_RELEASE_VERSION=${packages['@sentropic/focus']}\nCLI_RELEASE_VERSION=${packages['@sentropic/cli']}\n`)
  console.log(`Prepared ${version}; registry tag: ${rc ? candidateTag(version) : 'latest/backfill'}`)
}

function context(ctx) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(ctx.repository ?? '') ||
      !/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ID ?? '') ||
      !/^[1-9]\d*$/.test(process.env.GITHUB_RUN_ATTEMPT ?? '')) throw new Error('missing CI repository/run identity')
}

function attest(ctx) {
  const { version, rc, repository, packages } = ctx
  context(ctx)
  if (rc) {
    if (process.env.RC_SMOKE_PASSED !== 'true') throw new Error('RC post-publish install smoke must actually pass before attestation')
    const tag = candidateTag(version)
    for (const [name, packageVersion] of Object.entries(packages)) {
      if (JSON.parse(command('npm', ['view', name, 'dist-tags.' + tag, '--json'])) !== packageVersion) {
        throw new Error(`${name}: ${tag} must point to ${packageVersion} before attestation`)
      }
      // An idempotent skip must not certify bytes published from another tree.
      const bytes = readFileSync(join('dist-tarballs', `sentropic-${name.slice('@sentropic/'.length)}-${packageVersion}.tgz`))
      const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
      if (JSON.parse(command('npm', ['view', `${name}@${packageVersion}`, 'dist.integrity', '--json'])) !== integrity) {
        throw new Error(`${name}: registry integrity differs from the verify-built RC tarball`)
      }
    }
  }
  const record = { schema: 1, kind: rc ? 'rc' : 'stable', repository,
    runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT,
    version, sourceSha: command('git', ['rev-parse', 'HEAD']), sourceTree: tree(),
    registryTag: rc ? candidateTag(version) : 'latest/backfill', smokePassed: process.env.RC_SMOKE_PASSED === 'true', packages }
  mkdirSync('release-attestation', { recursive: true })
  writeFileSync('release-attestation/attestation.json', JSON.stringify(record, null, 2) + '\n')
  console.log(`Recorded ${record.kind} attestation for run ${record.runId}, tree ${record.sourceTree}`)
}

export function applyVersionOnlyDelta(rel, rcBytes, candidateVer, targetVer, options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const resolvedFocusBase = options.focusBase ?? JSON.parse(readFileSync(join(cwd, 'packages/focus/package.json'), 'utf8')).version.split('-')[0]
  if (rel === 'scripts/smoke-artifact.mjs') {
    const cliBase = options.cliBase ?? (existsSync(join(cwd, 'packages/cli/package.json')) ? JSON.parse(readFileSync(join(cwd, 'packages/cli/package.json'), 'utf8')).version.split('-')[0] : '0.6.0')
    const cand = packageVersionsFor(candidateVer, resolvedFocusBase, cliBase), targ = packageVersionsFor(targetVer, resolvedFocusBase, cliBase)
    return rcBytes
      .replace(`const PINNED_RUNTIME_VERSION = '${candidateVer}'`, `const PINNED_RUNTIME_VERSION = '${targetVer}'`)
      .replace(`const PINNED_FOCUS_VERSION = '${cand['@sentropic/focus']}'`, `const PINNED_FOCUS_VERSION = '${targ['@sentropic/focus']}'`)
      .replace(`const PINNED_CLI_VERSION = '${cand['@sentropic/cli']}'`, `const PINNED_CLI_VERSION = '${targ['@sentropic/cli']}'`)
  }
  if (rel === 'packages/h2a/.claude-plugin/plugin.json' || rel === 'packages/h2a/.codex-plugin/plugin.json') {
    const parsed = JSON.parse(rcBytes)
    parsed.version = targetVer
    return JSON.stringify(parsed, null, 2) + '\n'
  }
  if (rel.endsWith('entries.v1.json')) {
    const parsed = JSON.parse(rcBytes)
    if (parsed?.entries?.[0]?.publisher) parsed.entries[0].publisher.packageVersion = targetVer
    return JSON.stringify(parsed, null, 2) + '\n'
  }
  if (rel === 'packages/h2a/src/registry/shipped-entry-digests.ts') {
    const records = []
    for (const entryRel of ['packages/h2a/registry/entries.v1.json', 'packages/track/registry/entries.v1.json']) {
      const abs = join(cwd, entryRel)
      if (!existsSync(abs)) return null
      const entry = JSON.parse(readFileSync(abs, 'utf8'))?.entries?.[0]
      if (!entry?.publisher) return null
      records.push({
        id: entry.id,
        packageName: entry.publisher.packageName,
        packageVersion: entry.publisher.packageVersion,
        digest: createHash('sha256').update(canonicalJson(entry), 'utf8').digest('hex')
      })
    }
    return (
      '// Generated by scripts/generate-registry-entries.mjs — do not edit by hand.\n' +
      'export interface ShippedEntryDigestRecord {\n' +
      '  readonly id: string;\n' +
      '  readonly packageName: string;\n' +
      '  readonly packageVersion: string;\n' +
      '  readonly digest: string;\n' +
      '}\n\n' +
      'export const CURRENT_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, ShippedEntryDigestRecord> = new Map([\n' +
      records
        .map(
          (rec) =>
            `  [${JSON.stringify(rec.id)}, { id: ${JSON.stringify(rec.id)}, packageName: ${JSON.stringify(rec.packageName)}, packageVersion: ${JSON.stringify(rec.packageVersion)}, digest: ${JSON.stringify(rec.digest)} }]`
        )
        .join(',\n') +
      '\n]);\n'
    )
  }
  if (rel === 'packages/h2a/src/runtime/mcp-central-descriptor.js') {
    const re = /^export const embeddedPackageVersion = "[^"]*";$/gm
    const matches = rcBytes.match(re)
    if (!matches || matches.length !== 1) return null
    if (matches[0] !== `export const embeddedPackageVersion = ${JSON.stringify(candidateVer)};`) return null
    return rcBytes.replace(
      /^export const embeddedPackageVersion = "[^"]*";$/m,
      `export const embeddedPackageVersion = ${JSON.stringify(targetVer)};`
    )
  }
  // C4: on the thin host the prior table lives in its own file; pre-thin
  // trees keep it inside bridge-lock.ts. Both take the same delta.
  if (rel === 'packages/h2a/src/registry/bridge-lock.ts' || rel === 'packages/h2a/src/registry/prior-shipped-entry-digests.ts') {
    const priorRecords = []
    for (const entryRel of ['packages/h2a/registry/entries.v1.json', 'packages/track/registry/entries.v1.json']) {
      const abs = join(cwd, entryRel)
      if (!existsSync(abs)) return null
      const entry = JSON.parse(readFileSync(abs, 'utf8'))?.entries?.[0]
      if (!entry?.publisher) return null
      entry.publisher.packageVersion = candidateVer
      priorRecords.push({
        id: entry.id,
        packageName: entry.publisher.packageName,
        packageVersion: candidateVer,
        digest: createHash('sha256').update(canonicalJson(entry), 'utf8').digest('hex')
      })
    }
    return appendPriorShippedDigestsContent(rcBytes, priorRecords)
  }
  if (rel.endsWith('package.json')) {
    const parsed = JSON.parse(rcBytes)
    if (rel !== 'packages/cli/package.json') parsed.version = targetVer
    for (const field of ['dependencies', 'peerDependencies']) {
      for (const dep of ['@sentropic/h2a', '@sentropic/h2a-cli', '@sentropic/track', '@sentropic/h2a-runtime']) {
        if (parsed[field] && Object.hasOwn(parsed[field], dep)) parsed[field][dep] = targetVer
      }
    }
    return JSON.stringify(parsed, null, 2) + '\n'
  }
  if (rel === 'package-lock.json') {
    const parsed = JSON.parse(rcBytes)
    parsed.version = targetVer
    for (const key of ['', 'packages/h2a', 'packages/h2a-cli', 'packages/h2a-runtime', 'packages/track', 'packages/cli']) {
      const pkg = parsed.packages?.[key]
      if (!pkg) continue
      if (key !== 'packages/cli') pkg.version = targetVer
      for (const field of ['dependencies', 'peerDependencies']) {
        for (const dep of ['@sentropic/h2a', '@sentropic/h2a-cli', '@sentropic/track', '@sentropic/h2a-runtime']) {
          if (pkg[field] && Object.hasOwn(pkg[field], dep)) pkg[field][dep] = targetVer
        }
      }
    }
    return JSON.stringify(parsed, null, 2) + '\n'
  }
  return null
}

function isVersionManifestOnlyPromotion(api, runHeadSha, headSha, candidateVer, targetVer, ctx) {
  try {
    const cmp = api(`repos/${ctx.repository}/compare/${runHeadSha}...${headSha}`)
    if (!cmp || (cmp.status !== 'ahead' && cmp.status !== 'identical')) return false
    if (!Array.isArray(cmp.files) || cmp.files.length === 0) return false
    for (const file of cmp.files) {
      if (file.status !== 'modified' || !versionedAllowlist.has(file.filename)) return false
      const rcBlob = api(`repos/${ctx.repository}/contents/${file.filename}?ref=${runHeadSha}`)
      if (!rcBlob || typeof rcBlob.content !== 'string') return false
      const rcText = Buffer.from(rcBlob.content, 'base64').toString('utf8')
      const transformed = applyVersionOnlyDelta(file.filename, rcText, candidateVer, targetVer, { focusBase: ctx.focusBase, cliBase: ctx.cliBase })
      if (transformed === null || !existsSync(file.filename) || readFileSync(file.filename, 'utf8') !== transformed) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function requireRc(ctx) {
  const { base, rc, repository, focusBase, cliBase } = ctx
  if (rc) { console.log('RC publication does not require an earlier candidate'); return }
  context(ctx)
  const sourceTree = tree()
  const headSha = command('git', ['rev-parse', 'HEAD'])
  // Repository-scoped workflow API, not caller-supplied files or PR artifacts.
  // Paginate so an unrelated later release cannot hide a still-valid proof.
  const api = path => JSON.parse(command('gh', ['api', path]))
  const pages = path => JSON.parse(command('gh', ['api', '--paginate', '--slurp', path]))
  const runs = pages(`repos/${repository}/actions/workflows/release.yml/runs?event=push&status=success&per_page=100`).flatMap(page => page.workflow_runs)
  for (const run of runs) {
    const candidate = run.head_branch?.replace(/^v/, '')
    if (run.event !== 'push' || run.status !== 'completed' || run.conclusion !== 'success' ||
        run.path !== '.github/workflows/release.yml' || run.head_repository?.full_name !== repository ||
        run.head_branch !== `v${candidate}` ||
        !new RegExp(`^${base.replaceAll('.', '\\.')}\\-rc\\.(0|[1-9]\\d*)$`).test(candidate ?? '') ||
        !/^[1-9]\d*$/.test(String(run.id)) || !/^[1-9]\d*$/.test(String(run.run_attempt)) ||
        !/^[a-f0-9]{40}$/.test(run.head_sha ?? '')) continue
    const artifacts = pages(`repos/${repository}/actions/runs/${run.id}/artifacts?per_page=100`).flatMap(page => page.artifacts)
      .filter(artifact => artifact.name === `release-attestation-${run.run_attempt}` && artifact.expired === false &&
        artifact.workflow_run?.id === run.id && artifact.workflow_run?.head_sha === run.head_sha)
    if (artifacts.length !== 1) continue
    const dir = scopedMkdtemp('release-rc-proof-', process.cwd(), "tools")
    try {
      command('gh', ['run', 'download', String(run.id), '--repo', repository,
        '--name', artifacts[0].name, '--dir', dir])
      const record = JSON.parse(readFileSync(join(dir, 'attestation.json'), 'utf8'))
      const rcTreeSha = api(`repos/${repository}/git/commits/${run.head_sha}`).tree?.sha
      const treeMatched = rcTreeSha === sourceTree ||
        isVersionManifestOnlyPromotion(api, run.head_sha, headSha, candidate, base, ctx)
      const expected = { schema: 1, kind: 'rc', repository, runId: String(run.id), runAttempt: String(run.run_attempt),
        version: candidate, sourceSha: run.head_sha, sourceTree: record?.sourceTree, registryTag: 'next', smokePassed: true,
        packages: packageVersionsFor(candidate, focusBase, cliBase) }
      if (!treeMatched || !rcTreeSha || record?.sourceTree !== rcTreeSha || !isDeepStrictEqual(record, expected)) continue
      console.log(`Accepted RC run ${run.id}: ${candidate}, RC tree ${rcTreeSha}${rcTreeSha === sourceTree ? '' : ` -> stable ${sourceTree} (version-manifest-only promotion)`}`)
      return
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  throw new Error(`No successful RC attestation for ${base} with source tree ${sourceTree}; refusing stable publication (including backfills)`)
}

function main(subcommand) {
  const ctx = initReleaseContext()
  switch (subcommand) {
    case 'prepare': prepare(ctx); break
    case 'attest': attest(ctx); break
    case 'require-rc': requireRc(ctx); break
    default: throw new Error('expected prepare, require-rc or attest')
  }
}

function isInvokedAsScript() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  }
}

if (isInvokedAsScript()) {
  main(process.argv[2])
}
