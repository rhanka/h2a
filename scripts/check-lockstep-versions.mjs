#!/usr/bin/env node
// Keep npm from combining a published core with incompatible newer siblings.
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LOCKSTEP_PACKAGES = ['h2a', 'h2a-cli', 'h2a-runtime', 'track'];

export function checkLockstepVersions(root) {
  const packages = LOCKSTEP_PACKAGES.map(name => JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8')));
  const versions = Object.fromEntries(packages.map(pkg => [pkg.name, pkg.version]));
  const expected = packages[0].version;
  for (const [index, pkg] of packages.entries()) {
    if (pkg.name !== '@sentropic/' + LOCKSTEP_PACKAGES[index] || pkg.version !== expected) {
      throw new Error(`Lockstep package ${LOCKSTEP_PACKAGES[index]} must be @sentropic/${LOCKSTEP_PACKAGES[index]}@${expected}`);
    }
  }
  for (const pkg of packages) {
    for (const field of ['dependencies', 'peerDependencies']) {
      for (const [dep, requirement] of Object.entries(pkg[field] ?? {})) {
        if (Object.hasOwn(versions, dep) && requirement !== versions[dep]) {
          throw new Error(`${pkg.name} ${field}.${dep} must be exactly ${versions[dep]}, got ${requirement}`);
        }
      }
    }
  }
  if (existsSync(join(root, 'packages', 'cli', 'package.json'))) {
    const cli = JSON.parse(readFileSync(join(root, 'packages', 'cli', 'package.json'), 'utf8'));
    if (cli.name !== '@sentropic/cli' || cli.private === true || !cli.version) throw new Error('@sentropic/cli must be public with a valid version');
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      for (const [dep, req] of Object.entries(cli[field] ?? {})) {
        if (typeof req === 'string' && /^(?:workspace|file):/i.test(req)) throw new Error(`@sentropic/cli ${field}.${dep} uses forbidden protocol: ${req}`);
        if (Object.hasOwn(versions, dep) && req !== versions[dep]) throw new Error(`@sentropic/cli ${field}.${dep} must be exactly ${versions[dep]}, got ${req}`);
      }
    }
  }
  for (const rel of ['packages/h2a/.claude-plugin/plugin.json', 'packages/h2a/.codex-plugin/plugin.json']) {
    const manifestPath = join(root, rel);
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== expected) {
      throw new Error(`Plugin manifest ${rel} version must be ${expected}, got ${JSON.stringify(manifest.version)}`);
    }
  }
  return expected;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(`Exact lockstep packages verified: ${checkLockstepVersions(process.cwd())}`);
}
