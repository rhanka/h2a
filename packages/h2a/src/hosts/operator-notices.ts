import { existsSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveHostConfigRoot, type ConfigurableHost } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/host-config-root';
import { currentCliVersion } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/upgrade/index';
import { detectDirectHost } from './installation-doctor.js';
import { NATIVE_HOSTS, nativeRoot, stateRoot, type NativeHost } from './native-paths.js';
import { nativeHostDetected } from './native-inspection.js';
import { digest, findNativeManifest, snapshot } from './native-files.js';
import { directHostArtifacts, preserveDirectArtifactCommand } from './native-skills.js';
import { inspectPreservedDirectArtifact, readPreservedArtifacts } from './preserved-artifacts.js';

const HOSTS = ['claude', 'codex', ...NATIVE_HOSTS] as const;
const HOST_LABEL = { claude: 'Claude', codex: 'Codex', vibe: 'Vibe', muse: 'Muse', agy: 'agy' };

interface HostDrift {
  readonly repairable: Set<string>;
  readonly modified: Map<string, string>;
  readonly warnings: Set<string>;
  manifestVersionDrift: boolean;
}

function inspectDirectDrift(host: ConfigurableHost, home: string, version: string, drift: HostDrift): void {
  const { detected, warnings } = detectDirectHost(host, home);
  for (const warning of warnings) drift.warnings.add(warning);
  if (!detected) return;
  const root = resolveHostConfigRoot(host, home);
  const rootEntry = lstatSync(root, { throwIfNoEntry: false });
  if (!rootEntry) return;
  if (!rootEntry.isDirectory()) throw new Error(`host root is not a directory: ${root}`);
  const state = readPreservedArtifacts(host, root);
  if (state.error) drift.warnings.add(`${state.path}: ${state.error}`);
  for (const artifact of directHostArtifacts(host, root, version)) {
    const { path, skillTarget } = artifact;
    try {
      const { status } = inspectPreservedDirectArtifact(root, artifact, state);
      const missingSkill = status === 'missing' && path === skillTarget && existsSync(dirname(path));
      if (status === 'locally-modified') {
        drift.modified.set(path, preserveDirectArtifactCommand(host, root, path));
      } else if (status === 'historical' || missingSkill) {
        drift.repairable.add(path);
      }
    } catch (error) {
      drift.warnings.add((error as Error).message);
    }
  }
}

function inspectNativeDrift(host: NativeHost, home: string, version: string, drift: HostDrift): void {
  const root = nativeRoot(host, home);
  if (!nativeHostDetected(host, root)) return;
  const state = stateRoot(host, root);
  const manifest = host === 'agy'
    ? findNativeManifest(state, 'gemini-commands', root, 'shared-owner.json')
    : findNativeManifest(state, host, root);
  if (!manifest) throw new Error(`native manifest missing under ${state}`);
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new Error(`invalid native manifest version under ${state}`);
  }
  drift.manifestVersionDrift = manifest.version !== version;
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (!entry.selected) continue;
    try {
      const installed = snapshot(join(root, path));
      if (!installed || digest(installed.bytes) !== entry.sha256) drift.repairable.add(path);
    } catch (error) {
      drift.warnings.add((error as Error).message);
    }
  }
}

// Refresh outside tool calls; h2a_identity_status remains an in-memory read.
export function captureHostOperatorNotices(): string[] {
  const notices: string[] = [];
  const version = currentCliVersion();
  const home = homedir();
  for (const host of HOSTS) {
    const drift: HostDrift = {
      repairable: new Set(), modified: new Map(), warnings: new Set(), manifestVersionDrift: false
    };
    try {
      if (host === 'claude' || host === 'codex') inspectDirectDrift(host, home, version, drift);
      else inspectNativeDrift(host, home, version, drift);
    } catch (error) {
      drift.warnings.add((error as Error).message);
    }
    const lines: string[] = [];
    const label = HOST_LABEL[host];
    for (const path of drift.modified.keys()) drift.repairable.delete(path);
    const repairable = drift.repairable.size + Number(drift.manifestVersionDrift);
    const count = drift.modified.size + repairable;
    if (count > 0) {
      const component = count === 1 ? 'component' : 'components';
      const description = repairable && drift.modified.size
        ? `${component} need attention`
        : repairable ? `${component} to refresh` : `locally modified ${component}`;
      lines.push(`${label} — ${count} ${description}.`);
      lines.push(...[...drift.modified.values()].sort());
      if (repairable) lines.push(`h2a doctor --repair --host ${host}`);
    }
    if (drift.warnings.size > 0) {
      lines.push(`${label} — inspection warning.`, ...drift.warnings);
      lines.push(`h2a doctor --repair --dry-run --host ${host}`);
    }
    if (lines.length > 0) notices.push(lines.join('\n'));
  }
  return notices;
}
