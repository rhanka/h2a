import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Server } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { installationFixture } from './helpers/mh-l6-installation.js';
import { managedImage } from './helpers/mh-l5-image.js';
import { digest } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire';
import { publishState, readState, replaceState } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state';
import { currentIdentity, ownerLiveness, prepareAuthority } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission';
import { launchCentral } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch';
import { runIsolatedPrecheck } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/precheck';
import { compensateCold } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/compensation';

test('M25 explicit compensation must start the verified pinned source image under new H4 epochs and a new real generation', async t => {
  const f = await managedImage();
  try {
    let startingSlot, polling = false, raced = false;
    const lstat = fs.lstatSync;
    const observation = t.mock.method(fs, 'lstatSync', (path, ...args) => {
      const current = lstat(path, ...args);
      if (typeof path !== 'string' || !path.startsWith(f.state + '/') || !path.endsWith('/startup-reservation.json')) return current;
      if (!polling) startingSlot = current;
      // The child has replaced the genuine STARTING inode. Return the old
      // snapshot once to model preemption between lstat and open in readState.
      if (polling && !raced && startingSlot && current.ino !== startingSlot.ino) {
        raced = true;
        return startingSlot;
      }
      return current;
    });
    const source = await launchCentral({ ...f.startOptions, onSpawn(child, scope) {
      f.startOptions.onSpawn(child, scope);
      polling = true;
    } });
    observation.mock.restore();
    assert.ok(raced, 'the reservation must be replaced during readiness polling');
    const g0 = source.marker;
    const sourceChild = f.children[0]; sourceChild.ref(); sourceChild.kill('SIGTERM'); await sourceChild.closedForTest;
    const directory = g0.stateDirectory, previousPath = join(directory, 'previous.json'), destination = join(directory, 'compensated.json');
    const frame = currentIdentity();
    const previous = { schemaVersion: 1, revision: 1, component: 'mcp', upgradeId: 'failed-upgrade', handoverId: 'failed-mcp', transactionEpoch: 1,
      mode: 'cold-stop', source: Object.fromEntries(['generation', 'publicationEpoch', 'processIdentity', 'packageVersion', 'buildId', 'manifestDigest'].map(k => [k, g0[k]])),
      target: { packageVersion: '0.98.8-fixture', buildId: 'failed', manifestDigest: digest('failed'), entrypoint: join(f.dir, 'failed.js') },
      coordinator: frame, controllerEpoch: 1, inventoryRevision: 1, state: 'SUCCESSOR_FAILED', barrierDeadline: null,
      precheckEvidenceDigest: digest('previous-precheck'), checkpointReferences: [], stepResults: {}, successorReservation: {
        attempts: 3, candidateIdentity: g0.processIdentity, selectionEpoch: 2, targetManifestDigest: digest('failed') } };
    publishState(previousPath, previous, 'componentTransaction');
    const controlPath = join(directory, 'component-control.json'), control = readState(controlPath, 'componentControl');
    replaceState(controlPath, { ...control.value, revision: control.value.revision + 1, activeTransaction: 'previous.json',
      transactionEpoch: 1, ownerState: 'CLOSED' }, 'componentControl', control);
    const selection = { ...f.selection, selectionEpoch: 3, upgradeId: 'compensation' };
    replaceState(f.selectionPath, selection, 'selection', readState(f.selectionPath, 'selection'));
    const target = { packageVersion: selection.packageVersion, buildId: selection.buildId, manifestDigest: selection.manifestDigest, entrypoint: join(f.image, selection.entrypoint) };
    const precheck = await runIsolatedPrecheck(f.installation, target, 3, directory);
    const upgradePath = join(f.state, 'compensation.json');
    const upgrade = { schemaVersion: 1, upgradeId: 'compensation', revision: 1, prefixId: f.installation.prefixId,
      canonicalPrefix: f.dir, uid: process.getuid(), requestedTarget: 'source', resolvedTarget: target.packageVersion, artifactDigests: {},
      targetManifestDigest: target.manifestDigest, origin: 'compensation', initiatorIdentity: frame, controllerIdentity: frame,
      controllerBuildId: 'test-h4-controller', controllerEpoch: 2, controllerAuthorityState: 'ACTIVE', delegationState: 'NONE',
      delegatedBuildId: null, delegationReceiptDigest: null, privateTicketReference: null, installationState: 'SELECTED', selectionEpoch: 3,
      previousSelectionReference: null, componentTransactions: {}, observations: {}, verification: {}, createdAt: Date.now(), updatedAt: Date.now() };
    publishState(upgradePath, upgrade, 'upgradeTransaction');
    const transaction = await compensateCold(previousPath, destination, upgradePath, f.installation, precheck);
    assert.equal(transaction.transactionEpoch, 2); assert.equal(transaction.controllerEpoch, 2);
    assert.equal(transaction.successorReservation.attempts, 0); assert.equal(transaction.target.manifestDigest, g0.manifestDigest);
    assert.deepEqual(await compensateCold(previousPath, destination, upgradePath, f.installation, precheck), transaction);
    const successor = await launchCentral(f.startOptions), g1 = successor.marker;
    assert.notEqual(g1.generation, g0.generation); assert.notEqual(g1.pid, g0.pid);
    assert.equal(g1.manifestDigest, g0.manifestDigest); assert.equal(g1.buildId, g0.buildId);
    assert.equal(g1.predecessorGeneration, g0.generation); assert.ok(g1.publicationEpoch.counter > g0.publicationEpoch.counter);
    assert.equal(readState(previousPath, 'componentTransaction').value.state, 'SUCCESSOR_FAILED');
    assert.equal(readState(destination, 'componentTransaction').value.state, 'READY');
    assert.equal(readState(destination, 'componentTransaction').value.successorReservation.attempts, 1);
    assert.equal(readState(controlPath, 'componentControl').value.sourceGeneration, g1.generation);
    assert.equal(f.children.length, 2); assert.equal(fs.existsSync(join(directory, 'operator-stop.json')), false);
    assert.equal(JSON.parse(fs.readFileSync(join(f.image, 'manifest.json'))).buildId, g0.buildId);
  } finally { await f.close(); }
});

test('launcher settles an exhausted successor that dies as preclaim is released', { timeout: 15_000 }, async t => {
  const f = installationFixture();
  let candidate;
  let finalizedBeforeRelease = false;
  const frame = currentIdentity();
  try {
    const home = f.layout.canonicalPrefix, root = join(home, 'store'), runtime = join(home, 'runtime');
    fs.mkdirSync(root, { mode: 0o700 });
    const directory = join(runtime, 'h2a-mcp-central');
    const authority = await prepareAuthority({ directory, root, physicalPrefix: home, frame });
    const { root: image, ...build } = f.image('fixture-successor', 1, 'setInterval(() => {}, 1000);');
    const target = { ...build, entrypoint: join(image, build.entrypoint) };
    const selection = { schemaVersion: 1, ...build, uid: process.getuid(),
      prefixId: f.layout.prefixId, canonicalPrefix: home, selectionEpoch: 1, previousSelectionReference: null,
      upgradeId: 'fixture-upgrade' };
    publishState(join(f.state, 'selected-build.json'), selection, 'selection');

    const sourceGeneration = randomUUID();
    const path = join(authority.stateDirectory, 'successor.json');
    publishState(path, { schemaVersion: 1, revision: 1, component: 'mcp', upgradeId: 'fixture-upgrade',
      handoverId: 'fixture-handover', transactionEpoch: 1, mode: 'cold-stop',
      source: { generation: sourceGeneration, publicationEpoch: { bootId: frame.bootId, counter: 1 },
        processIdentity: frame, packageVersion: '0.0.1-fixture', buildId: 'fixture-source', manifestDigest: digest('fixture-source') },
      target, coordinator: frame, controllerEpoch: 1, inventoryRevision: 1, state: 'STOPPED', barrierDeadline: null,
      precheckEvidenceDigest: digest('fixture-precheck'), checkpointReferences: [], stepResults: {},
      successorReservation: { attempts: 2, candidateIdentity: null, selectionEpoch: selection.selectionEpoch,
        targetManifestDigest: selection.manifestDigest } }, 'componentTransaction');
    publishState(join(authority.stateDirectory, 'component-control.json'), { schemaVersion: 1, revision: 1,
      activeTransaction: 'successor.json', transactionEpoch: 1, sourceGeneration, ownerIdentity: frame,
      ownerState: 'CLOSED', operatorStopCommitted: false, operatorStopped: false }, 'componentControl');

    const close = Server.prototype.close;
    t.mock.method(Server.prototype, 'close', function (callback) {
      if (!this.address()?.startsWith?.('\0h2a-mcp-')) return close.call(this, callback);
      if (candidate) {
        finalizedBeforeRelease = readState(path, 'componentTransaction').value.state === 'SUCCESSOR_FAILED';
        return close.call(this, callback);
      }
      const tx = readState(path, 'componentTransaction').value;
      assert.equal(tx.state, 'STARTING');
      assert.equal(tx.successorReservation.attempts, 3);
      candidate = tx.successorReservation.candidateIdentity;
      assert.equal(ownerLiveness({ processIdentity: candidate }, frame), 'alive');
      process.kill(candidate.pid, 'SIGSTOP');
      return close.call(this, async error => {
        try {
          if (error) throw error;
          process.kill(candidate.pid, 'SIGKILL');
          const deadline = Date.now() + 5_000;
          while (ownerLiveness({ processIdentity: candidate }, frame) !== 'dead' && Date.now() < deadline) await delay(5);
          assert.equal(ownerLiveness({ processIdentity: candidate }, frame), 'dead');
          callback();
        } catch (failure) { callback(failure); }
      });
    });
    await assert.rejects(launchCentral({ directory, root, installation: f.layout, kind: 'controller',
      environment: { HOME: home, XDG_RUNTIME_DIR: runtime, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: '0' },
      onSpawn: () => assert.fail('the dead candidate must never reach scope placement') }), /^Error: successor_startup_failed$/);
    const failed = readState(path, 'componentTransaction').value;
    assert.equal(failed.state, 'SUCCESSOR_FAILED');
    assert.equal(finalizedBeforeRelease, true, 'the second preclaim must still be held while settling the failure');
    assert.equal(failed.successorReservation.attempts, 3);
    assert.deepEqual(failed.stepResults['successor-attempt-3'].result, { reason: 'startup_failed' });
    assert.equal(fs.existsSync(join(directory, 'marker.json')), false);
  } finally {
    t.mock.restoreAll();
    if (candidate && ownerLiveness({ processIdentity: candidate }, frame) === 'alive') process.kill(candidate.pid, 'SIGKILL');
    f.close();
  }
});
