import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire';
import { publishState, readState, replaceState } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import { authenticatedHttpRequest } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http';
import { importImageRuntime } from './helpers/image-runtime.js';
import { currentIdentity } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';

test('nominal image should precheck in isolation, cold-stop G0 and start one reserved successor', async () => {
  const { buildPackagingPrototype } = await import('../../../scripts/mh-l1-package-prototype.mjs');
  const { launchCentral } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch');
  const { runIsolatedPrecheck } = await import('@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/precheck');
  const dir = fs.mkdtempSync(join(tmpdir(), 'mh-l2-image-'));
  let source, successor;
  const children = [];
  try {
    const managedRoot = join(dir, 'h2a-managed', String(process.getuid()));
    const images = join(managedRoot, 'images'), state = join(managedRoot, 'state'), root = join(dir, 'store'), runtime = join(dir, 'run');
    for (const path of [images, state, root, runtime]) fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    const payload = await buildPackagingPrototype(join(dir, 'payload'), { buildId: 'fixture-l2-source', managedRoot });
    const image = join(images, payload.manifestDigest.slice(7)); fs.renameSync(payload.root, image);
    const installation = { schemaVersion: 1, canonicalPrefix: dir, uid: process.getuid(), managedRoot,
      prefixId: digest({ canonicalPrefix: dir, uid: process.getuid() }) };
    publishState(join(managedRoot, 'installation.json'), installation, 'installation');
    const npmBin = join(dir, 'lib', 'node_modules', '@sentropic', 'h2a', 'dist', 'bin.js');
    fs.mkdirSync(join(dir, 'bin'), { mode: 0o700 }); fs.mkdirSync(join(npmBin, '..'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(npmBin, '// npm router fixture; MH-L6 owns installation\n', { mode: 0o600 });
    fs.symlinkSync(npmBin, join(dir, 'bin', 'h2a'));
    let selection = { schemaVersion: 1, prefixId: installation.prefixId, canonicalPrefix: dir, uid: process.getuid(),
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
    const directory = join(runtime, 'h2a-mcp-central');
    const startOptions = { directory, root, installation, fallbackEntry: join(image, 'dist/bin.js'), environment, kind: 'controller', onSpawn: child => children.push(child) };
    // L4 requires maintained writer-closure evidence. The source is a real
    // packaged factory in this test's own process; the successor still uses
    // the registered production starter. No production guard is patched.
    const { startCentralMcpServer } = await importImageRuntime(image, 'runtime/mcp-central.js');
    const serving = await startCentralMcpServer({ root, runtimeBase: runtime, writerProof: {
      evidenceDigest: payload.manifestDigest, verify: () => 'qualified'
    } });
    source = { ...serving, spawnedPid: process.pid, marker: JSON.parse(fs.readFileSync(serving.markerPath, 'utf8')) };
    assert.ok(source.spawnedPid > 0);
    const markerPath = join(directory, 'marker.json'), m = source.marker;
    const durableDirectory = m.stateDirectory;
    assert.ok(durableDirectory.startsWith(join(managedRoot, 'state', 'mcp')));
    const target = { packageVersion: selection.packageVersion, buildId: selection.buildId, manifestDigest: selection.manifestDigest,
      entrypoint: join(image, selection.entrypoint) };
    selection = { ...selection, selectionEpoch: 2 };
    const old = readState(selectionPath, 'selection');
    replaceState(selectionPath, selection, 'selection', old);
    const evidence = await runIsolatedPrecheck(installation, target, 2, durableDirectory);
    const precheck = readState(join(durableDirectory, `precheck-${evidence.slice(7)}.json`), 'precheckEvidence');
    assert.equal(precheck.value.cleanupVerified, true);
    assert.notEqual(precheck.value.trialIdentity.pid, source.spawnedPid);
    assert.equal(JSON.parse(fs.readFileSync(markerPath)).generation, m.generation);
    const coordinator = currentIdentity();
    const call = async (operation, body, expectedStatus = 200) => {
      const step = { protocolVersion: 1, mode: 'cold-stop', upgradeId: 'u', handoverId: 'h', transactionEpoch: 1,
        expectedGeneration: m.generation, expectedPublicationEpoch: m.publicationEpoch, inventoryRevision: 1,
        stepId: operation, payloadDigest: digest(body) };
      const response = await authenticatedHttpRequest(markerPath, m, new URL(`/_h2a-central/admin/${operation}`, m.endpoint),
        { method: 'POST', body: JSON.stringify({ step, payload: body, coordinator }) });
      const result = await response.json(); assert.equal(response.status, expectedStatus, JSON.stringify(result)); return result;
    };
    const refused = await call('reserve', { target, selectionEpoch: 2, precheckEvidenceDigest: `sha256:${'f'.repeat(64)}` }, 409);
    assert.equal(refused.error, 'precheck_evidence_mismatch');
    await call('reserve', { target, selectionEpoch: 2, precheckEvidenceDigest: evidence });
    const pinsDirectory = join(managedRoot, 'state', 'pins');
    const pins = fs.readdirSync(pinsDirectory); assert.equal(pins.length, 1);
    const barrier = await call('barrier', { deadline: Date.now()+10000 });
    await call('freeze', {});
    const checkpoint = await call('checkpoint', {});
    assert.equal(readState(join(durableDirectory, checkpoint.references[0]), 'emptyCheckpoint').value.emptyAttachments, true);
    const drain = await call('drain-status', {});
    assert.equal(drain.complete, true);
    await call('commit-stop', { sourceGeneration: m.generation, sourceProcessIdentity: m.processIdentity,
      barrierId: barrier.barrierId, expectedDrainRevision: drain.revision, expectedInventoryRevision: 1,
      targetBuildId: target.buildId, targetManifestDigest: target.manifestDigest, targetEntrypoint: target.entrypoint,
      selectionEpoch: 2, precheckEvidenceDigest: evidence });
    const deadline = Date.now()+3000;
    while (fs.existsSync(markerPath) && Date.now()<deadline) await new Promise(r=>setTimeout(r,20));
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(fs.existsSync(join(durableDirectory, 'operator-stop.json')), false);
    successor = await launchCentral(startOptions);
    assert.notEqual(successor.marker.generation, m.generation);
    assert.equal(successor.marker.predecessorGeneration, m.generation);
    const control = readState(join(durableDirectory, 'component-control.json'), 'componentControl');
    assert.equal(control.value.sourceGeneration, successor.marker.generation);
    const transactions = fs.readdirSync(durableDirectory).filter(p=>p.startsWith('transaction-'));
    const transaction = readState(join(durableDirectory, transactions[0]), 'componentTransaction').value;
    assert.equal(transaction.state, 'READY');
    assert.equal(transaction.successorReservation.attempts, 1);
    assert.equal(readState(join(pinsDirectory, pins[0]), 'imagePin').value.sourceManifestDigest, m.manifestDigest);
    const backup = join(runtime, 'rendezvous-backup');
    fs.renameSync(directory, backup);
    assert.equal(readState(join(durableDirectory, transactions[0]), 'componentTransaction').value.successorReservation.attempts, 1);
    await assert.rejects(launchCentral(startOptions), /owner_alive/);
    assert.equal(children.length, 1);
    fs.rmSync(directory, { recursive: true, force: true }); fs.renameSync(backup, directory);
  } finally {
    if (source?.kind === 'started') await source.stop();
    // PIDs were created by launchCentral above; no pattern or unrelated PID.
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.ref(); const ended = new Promise(resolve => child.once('close', resolve)); child.kill('SIGTERM'); await ended;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
