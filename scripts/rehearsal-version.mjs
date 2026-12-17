#!/usr/bin/env node
// CI workspace only. Never call release.mjs or change the release versioning path.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { GITHUB_ACTIONS, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env
if (GITHUB_ACTIONS !== 'true' || !/^[1-9]\d*$/.test(GITHUB_RUN_ID ?? '') ||
    !/^[1-9]\d*$/.test(GITHUB_RUN_ATTEMPT ?? '')) {
  throw new Error('rehearsal-version requires GitHub Actions and positive numeric run identifiers')
}

const names = ['track', 'h2a-runtime', 'h2a', 'h2a-cli']
const manifests = names.map((name) => {
  const path = join('packages', name, 'package.json')
  return { path, manifest: JSON.parse(readFileSync(path, 'utf8')) }
})
const base = manifests[0].manifest.version
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/.test(base)) {
  throw new Error(`expected an X.Y.Z or X.Y.Z-rc.N release train, got ${base}`)
}
for (const [i, { manifest }] of manifests.entries()) {
  if (manifest.name !== `@sentropic/${names[i]}` || manifest.version !== base) {
    throw new Error(`published package name/version drift: ${manifest.name}@${manifest.version}`)
  }
}
const version = `${base}-rehearsal.${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT}`
const focusPath = 'packages/focus/package.json'
const focus = JSON.parse(readFileSync(focusPath, 'utf8'))
if (focus.name !== '@sentropic/focus' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(focus.version)) {
  throw new Error('expected an independent stable focus version')
}
const focusVersion = `${focus.version}-rehearsal.${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT}`
const cli = JSON.parse(readFileSync('packages/cli/package.json', 'utf8'))
if (cli.name !== '@sentropic/cli' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(cli.version)) throw new Error('expected an independent stable cli version')
const cliVersion = `${cli.version}-rehearsal.${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT}`
manifests.push({ path: focusPath, manifest: focus }, { path: 'packages/cli/package.json', manifest: cli })
const smokePath = 'scripts/smoke-artifact.mjs'
const smoke = readFileSync(smokePath, 'utf8')
const pin = `const PINNED_RUNTIME_VERSION = '${base}'`
if (smoke.split(pin).length !== 2) throw new Error('smoke pin must match the release train exactly once')
const focusPin = `const PINNED_FOCUS_VERSION = '${focus.version}'`
if (smoke.split(focusPin).length !== 2) throw new Error('smoke focus pin must match the focus version exactly once')
const cliPin = `const PINNED_CLI_VERSION = '${cli.version}'`
if (smoke.split(cliPin).length !== 2) throw new Error('smoke cli pin must match the cli version exactly once')

const internal = new Map(manifests.map(({ manifest }) => [manifest.name,
  manifest.name === '@sentropic/focus' ? focusVersion : manifest.name === '@sentropic/cli' ? cliVersion : version]))
for (const { path, manifest } of manifests) {
  manifest.version = internal.get(manifest.name)
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    for (const name of Object.keys(manifest[field] ?? {})) {
      // Exact pins prevent a stable registry version from satisfying the smoke install.
      if (internal.has(name)) manifest[field][name] = internal.get(name)
    }
  }
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
}
for (const pluginRel of ['packages/h2a/.claude-plugin/plugin.json', 'packages/h2a/.codex-plugin/plugin.json']) {
  if (!existsSync(pluginRel)) continue
  const pluginManifest = JSON.parse(readFileSync(pluginRel, 'utf8'))
  pluginManifest.version = version
  writeFileSync(pluginRel, JSON.stringify(pluginManifest, null, 2) + '\n')
}
// Keep the independent literal proof; only its CI copy changes, never the release smoke.
writeFileSync(smokePath, smoke.replace(pin, `const PINNED_RUNTIME_VERSION = '${version}'`).replace(focusPin, `const PINNED_FOCUS_VERSION = '${focusVersion}'`).replace(cliPin, `const PINNED_CLI_VERSION = '${cliVersion}'`))
console.log(`rehearsal-version: stamped ${names.join(', ')} and smoke pin with ${version}; focus with ${focusVersion}; cli with ${cliVersion}`)
