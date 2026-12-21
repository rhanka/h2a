import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { buildPackagingPrototype } from '../../../../scripts/mh-l1-package-prototype.mjs';
import { digest } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire';
import { publishState } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';

export async function managedImage() {
  const dir = fs.mkdtempSync(join(tmpdir(), 'mh-l5-image-'));
  try {
    const managedRoot = join(dir, 'h2a-managed', String(process.getuid())), state = join(managedRoot, 'state');
    const images = join(managedRoot, 'images'), root = join(dir, 'store'), runtime = join(dir, 'run');
    for (const path of [images, state, root, runtime]) fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    const payload = await buildPackagingPrototype(join(dir, 'payload'), { buildId: 'fixture-mh-l5-source', managedRoot });
    const image = join(images, payload.manifestDigest.slice(7)); fs.renameSync(payload.root, image);
    const installation = { schemaVersion: 1, canonicalPrefix: dir, uid: process.getuid(), managedRoot,
      prefixId: digest({ canonicalPrefix: dir, uid: process.getuid() }) };
    publishState(join(managedRoot, 'installation.json'), installation, 'installation');
    const npmBin = join(dir, 'lib/node_modules/@sentropic/h2a/dist/bin.js');
    fs.mkdirSync(join(dir, 'bin'), { mode: 0o700 }); fs.mkdirSync(join(npmBin, '..'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(npmBin, '// test-only H4 router fixture\n', { mode: 0o600 }); fs.symlinkSync(npmBin, join(dir, 'bin/h2a'));
    const selection = { schemaVersion: 1, prefixId: installation.prefixId, canonicalPrefix: dir, uid: process.getuid(),
      selectionEpoch: 1, packageVersion: payload.manifest.packageVersion, buildId: payload.manifest.buildId,
      manifestDigest: payload.manifestDigest, entrypoint: 'dist/bin.js', previousSelectionReference: null, upgradeId: 'u' };
    const selectionPath = join(state, 'selected-build.json'); publishState(selectionPath, selection, 'selection');
    // Neutral spawn environment (mirrors runIsolatedPrecheck): the successor
    // is a verified closed-image entry, so the test spawn guard withholds
    // its preload instrumentation only when no owner configuration leaks
    // into the child. Inheriting the ambient HOME/XDG variables would fail
    // that recognition and the image loader policy would refuse the child.
    const environment = { PATH: process.env.PATH, LANG: 'C.UTF-8', H2A_ROOT: root, XDG_RUNTIME_DIR: runtime };
    for (const [name, leaf] of Object.entries({ HOME: 'home', XDG_CONFIG_HOME: 'config', XDG_STATE_HOME: 'state',
      XDG_DATA_HOME: 'data', XDG_CACHE_HOME: 'cache', TMPDIR: 'tmp' })) {
      environment[name] = join(dir, leaf); fs.mkdirSync(environment[name], { mode: 0o700 });
    }
    const children = [];
    return { dir, state, root, runtime, image, installation, payload, selection, selectionPath, children,
      startOptions: { directory: join(runtime, 'h2a-mcp-central'), root, installation, fallbackEntry: join(image, 'dist/bin.js'),
        environment, kind: 'controller', onSpawn: child => { child.closedForTest = once(child, 'close'); children.push(child); } },
      async close() {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.ref(); child.kill('SIGTERM'); await child.closedForTest; }
        fs.rmSync(dir, { recursive: true, force: true });
      } };
  } catch (error) { fs.rmSync(dir, { recursive: true, force: true }); throw error; }
}
