/**
 * Tests for scripts/ci-node-shards.mjs — the duration-balanced Node shard
 * partition behind the CI node-shard matrix.
 *
 * WHY THIS FILE EXISTS. The Node suite ran as three sequential buckets inside
 * one job (~781 s serial on Node 22). Sharding it across jobs only saves wall
 * time if every file runs in exactly one shard: a dropped file is an unproved
 * suite reported as green, a duplicated file double-counts and can mask a
 * hole. The partition below is pure and deterministic so producers and the
 * aggregate consumer agree without exchanging lists; the aggregate inventory
 * (verifyExecutionReport over the merged shard reports) proves exactly-once.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { parse as parseYaml } from 'yaml'
import { discoverTestFiles } from '../../../scripts/run-tests.mjs'
import { M17_FILE } from '../../../scripts/m17-ci-evidence.mjs'
import { BULK_FILES } from '../../../scripts/bulk-ci-evidence.mjs'
import { SHARD_COUNT, SHARD_DIR_ENV, loadShardDurations, partitionNodeFilesByDuration, verifyShardEnvelope, loadNodeShardReports, shardContext } from '../../../scripts/ci-node-shards.mjs'
// C1b (sota-150 gate): the FULL guard every ci.yml job repeats; META is a title/body-only edit.
const META = "github.event_name == 'pull_request' && github.event.action == 'edited' && !github.event.changes.base"
  + ' && (github.event.changes.title != null || github.event.changes.body != null)'
const ALWAYS_FULL = '${{ always() && !(' + META + ') }}'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const CI_WORKFLOW = readFileSync(resolve(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')

test('shard partition covers every discovered file exactly once and is deterministic', () => {
  const files = discoverTestFiles()
  assert.ok(files.length > 0)
  const durations = loadShardDurations(REPO_ROOT)
  const first = partitionNodeFilesByDuration(files, durations)
  assert.equal(first.length, SHARD_COUNT)
  assert.deepEqual(first.map((shard) => shard.index), [0, 1, 2, 3])
  for (const shard of first) assert.ok(shard.files.length > 0, `shard ${shard.index} must not be empty`)
  const union = first.flatMap((shard) => shard.files).sort()
  assert.deepEqual(union, [...files].sort())
  assert.equal(new Set(union).size, files.length, 'a duplicated file would double-count its evidence')
  for (let i = 0; i < first.length; i++) {
    for (let j = i + 1; j < first.length; j++) {
      assert.ok(first[i].files.every((file) => !first[j].files.includes(file)), `shards ${i}/${j} must be disjoint`)
    }
  }
  const second = partitionNodeFilesByDuration([...files].reverse(), durations)
  assert.deepEqual(second, first, 'input order must not move files between shards')
})

test('shard partition balances by measured duration: spread within one heaviest file', () => {
  const files = discoverTestFiles()
  const durations = loadShardDurations(REPO_ROOT)
  const shards = partitionNodeFilesByDuration(files, durations)
  const totals = shards.map((shard) => shard.seconds)
  const heaviest = Math.max(...files.map((file) => durations.seconds.get(file) ?? durations.defaultSeconds))
  assert.ok(Math.max(...totals) - Math.min(...totals) <= heaviest,
    `shard load spread must stay within one heaviest file (${heaviest}s): ${totals.map((s) => s.toFixed(1)).join(', ')}`)
})

test('shard durations are fresh: every key exists in discovery, every weight positive', () => {
  const durations = loadShardDurations(REPO_ROOT)
  assert.ok(durations.defaultSeconds > 0)
  const discovered = new Set(discoverTestFiles())
  for (const file of durations.seconds.keys()) {
    assert.ok(discovered.has(file), `stale duration entry (file no longer discovered): ${file}`)
  }
})

// ci-shard3 report §2/§4: on a 4-vCPU runner pty-native-wake-ownership
// flaked while co-scheduled with the heaviest native files. Its weight must
// keep it out of their shard on the CI inventory (discovery minus the M17 and
// bulk files imported from their qualification jobs). LPT places files in
// descending weight order, so default-weight additions never move these.
const PTY_WAKE = 'packages/h2a/test/pty-native-wake-ownership.test.js'
const PTY_WAKE_NEIGHBOURS = ['native-inventory-absence', 'central-unmanaged-handover', 'workspace-scope-hosts']
  .map((name) => `packages/h2a/test/${name}.test.js`)

function ciShardInventory() {
  const companions = new Set([M17_FILE, ...BULK_FILES])
  return discoverTestFiles().filter((file) => !companions.has(file))
}

function ptyWakeNeighbours(durations) {
  const shard = partitionNodeFilesByDuration(ciShardInventory(), durations).find((candidate) => candidate.files.includes(PTY_WAKE))
  return PTY_WAKE_NEIGHBOURS.filter((file) => shard.files.includes(file))
}

test('shard durations keep pty-native-wake-ownership away from the heavy native files', () => {
  const inventory = ciShardInventory()
  for (const file of [PTY_WAKE, ...PTY_WAKE_NEIGHBOURS]) assert.ok(inventory.includes(file), `${file} must stay in the shard inventory`)
  assert.deepEqual(ptyWakeNeighbours(loadShardDurations(REPO_ROOT)), [],
    'pty-native-wake-ownership must not share a shard with native-inventory-absence, central-unmanaged-handover or workspace-scope-hosts')
})

// REVIEW-1169b: shard 3 co-scheduled four of the seven tracked heavy native
// files (ci-shard3 report §2) while other shards held one, two and zero. On
// the CI inventory no shard may hold more than two of them.
const TRACKED_HEAVY = [PTY_WAKE, ...PTY_WAKE_NEIGHBOURS, ...['mh-l6-entrypoints', 'mh-l2-image', 'mcp-central-cpu']
  .map((name) => `packages/h2a/test/${name}.test.js`)]

test('shard durations spread the tracked heavy native files at most two per shard', () => {
  const inventory = ciShardInventory()
  for (const file of TRACKED_HEAVY) assert.ok(inventory.includes(file), `${file} must stay in the shard inventory`)
  const shards = partitionNodeFilesByDuration(inventory, loadShardDurations(REPO_ROOT))
    .map((shard) => shard.files.filter((file) => TRACKED_HEAVY.includes(file)))
  assert.ok(shards.every((heavy) => heavy.length <= 2), `tracked heavy files per shard: ${JSON.stringify(shards)}`)
})

function assertShardGraph(source) {
  const { jobs } = parseYaml(source)
  const producer = jobs['node-shard']
  assert.ok(producer, 'the Node suite must have an independently failing shard producer')
  assert.equal(producer['runs-on'], 'ubuntu-24.04') // pinned with the ci.yml runner pin — TODO(migrate-26.04), Track: 01M6VTPX93E083FX480N9MF5FY
  assert.equal(producer['timeout-minutes'], 20)
  assert.equal(producer.strategy['fail-fast'], false)
  assert.deepEqual(producer.strategy.matrix.node, ['22', '24'])
  assert.deepEqual(producer.strategy.matrix.shard, [0, 1, 2, 3])
  assert.equal(producer.strategy.matrix.shard.length, SHARD_COUNT, 'matrix width and partition count must agree')
  assert.deepEqual(producer.needs, ['m17-qualification', 'bulk-qualification'])
  assert.equal(producer.if, ALWAYS_FULL) // C1b: always() && FULL
  const runOf = (name) => producer.steps.find((step) => step.name === name)?.run
  assert.equal(runOf('Require both complete M17 qualifications'), 'test "$M17_RESULT" = success')
  assert.equal(runOf('Require both complete bulk qualifications'), 'test "$BULK_RESULT" = success')
  assert.ok(producer.steps.some((step) => step.run === 'npm run build'), 'shards execute compiled output')
  assert.ok(producer.steps.some((step) => String(step.run).includes('scripts/run-node-shard.mjs')),
    'shards execute the shard runner, never the full gate entrypoint')
  assert.ok(!producer.steps.some((step) => String(step.run ?? '').includes('run-test-gates.mjs')),
    'a shard running the full gate would duplicate every suite')
  for (const step of producer.steps) {
    if (step.name === 'Clean the disposable TMPDIR') continue
    assert.equal(step.if, undefined, 'producer preparation, run and upload use default success()');
    assert.equal(step['continue-on-error'], undefined)
  }
  const upload = producer.steps.find((step) => step.uses === 'actions/upload-artifact@v4')
  assert.deepEqual(upload.with, { name: 'node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard${{ matrix.shard }}',
    path: 'tmp/node-shard/node-shard-${{ matrix.shard }}.json', 'if-no-files-found': 'error', overwrite: true, 'retention-days': 7 })
  const consumer = jobs['build-and-test']
  // C3: the build legs alone also bind the base-owned 150 verdict.
  assert.deepEqual(consumer.needs, ['m17-qualification', 'bulk-qualification', 'node-shard', 'prod-lines'])
  assert.equal(consumer.if, ALWAYS_FULL)
  const gate = consumer.steps.find((step) => step.name === 'Require all node shards complete')
  assert.deepEqual(gate, { name: 'Require all node shards complete',
    env: { SHARDS_RESULT: '${{ needs.node-shard.result }}' }, run: 'test "$SHARDS_RESULT" = success' })
  for (let index = 0; index < SHARD_COUNT; index++) {
    assert.ok(consumer.steps.some((step) => step.uses === 'actions/download-artifact@v4' &&
      step.with.name === 'node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard' + index &&
      step.with.path === 'tmp/node-shards'), `build-and-test must download shard ${index} (a missing shard fails the job)`)
  }
  assert.ok(consumer.steps.some((step) => step.env?.[SHARD_DIR_ENV] === '${{ github.workspace }}/tmp/node-shards'),
    'the aggregate must observe the shard evidence directory')
  const trust = jobs['npm-test-trust-root']
  assert.deepEqual(trust.needs, ['m17-qualification', 'bulk-qualification', 'node-shard'],
    'the trust root requires the same verified shards as the aggregate')
}

test('CI shards the Node suite across a duration-balanced matrix with a fail-closed aggregate', () => {
  assertShardGraph(CI_WORKFLOW)
})

test('CI shard negative controls reject skipped-green producers and missing shard evidence', () => {
  for (const [before, after] of [
    ['needs: [m17-qualification, bulk-qualification, node-shard]', 'needs: [m17-qualification, bulk-qualification]'],
    ['needs: [m17-qualification, bulk-qualification, node-shard, prod-lines]', 'needs: [m17-qualification, bulk-qualification, prod-lines]'],
    ['needs: [m17-qualification, bulk-qualification, node-shard, prod-lines]', 'needs: [m17-qualification, bulk-qualification, node-shard]'],
    ['run: node scripts/test-sandbox.mjs -- node scripts/run-node-shard.mjs --shard=${{ matrix.shard }}', 'run: node scripts/run-test-gates.mjs'],
    ['run: test "$M17_RESULT" = success\n      - name: Require both complete bulk qualifications\n        env:\n          BULK_RESULT: ${{ needs.bulk-qualification.result }}\n        run: test "$BULK_RESULT" = success\n      - uses: actions/checkout@v4',
      'run: true\n      - name: Require both complete bulk qualifications\n        env:\n          BULK_RESULT: ${{ needs.bulk-qualification.result }}\n        run: test "$BULK_RESULT" = success\n      - uses: actions/checkout@v4'],
    ['run: test "$BULK_RESULT" = success\n      - uses: actions/checkout@v4', 'run: true\n      - uses: actions/checkout@v4'],
    ['run: test "$SHARDS_RESULT" = success', 'run: true'],
    ['needs.node-shard.result', 'needs.node-shard.outputs.optional'],
    ['shard: [0, 1, 2, 3]', 'shard: [0, 1, 2]'],
    ['name: node-shard-${{ github.run_id }}-node${{ matrix.node }}-shard${{ matrix.shard }}', 'name: node-shard-last-success'],
    ['tmp/node-shard/node-shard-${{ matrix.shard }}.json', 'tmp/node-shard/shard.json'],
    ['path: tmp/node-shard/node-shard-${{ matrix.shard }}.json\n          if-no-files-found: error', 'path: tmp/node-shard/node-shard-${{ matrix.shard }}.json\n          if-no-files-found: warn'],
    ['H2A_TEST_NODE_SHARD_DIR:', 'OPTIONAL_SHARD_DIR:'],
    ['      - name: Require all node shards complete\n', '      - name: Require all node shards complete\n        if: false\n'],
  ]) {
    assert.ok(CI_WORKFLOW.includes(before), before)
    assert.throws(() => assertShardGraph(CI_WORKFLOW.replaceAll(before, after)), before)
  }
})

function envelopeFor(context, index, names, report) {
  return { schema: 1, context: { ...context, shard: index, shards: SHARD_COUNT },
    report: report ?? { success: true, testResults: names.map((name) => ({ name })) } }
}

test('shard envelope admits the exact partition and rejects stale, foreign or partial evidence', () => {
  const context = { repository: 'rhanka/h2a', workflow: 'ci', runId: '1', attempt: '1', sha: 'a'.repeat(40), node: 'v22.23.4' }
  // Production evidence rows carry absolute suite identities (identityPath);
  // the partition speaks repo-relative paths. Both spellings of the same
  // file must verify; a different file must not.
  const files = ['packages/h2a/test/a.test.js', 'packages/h2a/test/b.test.js']
  const absolute = files.map((file) => resolve(REPO_ROOT, file))
  const expected = { context, index: 0, files, root: REPO_ROOT }
  assert.equal(verifyShardEnvelope(envelopeFor(context, 0, absolute), expected).success, true)
  assert.equal(verifyShardEnvelope(envelopeFor(context, 0, files), expected).success, true)
  const earlier = envelopeFor({ ...context, attempt: '0' }, 0, absolute)
  assert.throws(() => verifyShardEnvelope(earlier, expected), /attempt/)
  for (const [name, mutate] of Object.entries({
    'wrong index': (value) => { value.context.shard = 1 },
    'wrong shard count': (value) => { value.context.shards = 2 },
    'foreign run': (value) => { value.context.runId = '2' },
    'foreign checkout': (value) => { value.context.sha = 'b'.repeat(40) },
    'failed report': (value) => { value.report.success = false },
    'missing file': (value) => { value.report.testResults.pop() },
    'foreign file': (value) => { value.report.testResults.push({ name: resolve(REPO_ROOT, 'packages/h2a/test/c.test.js') }) },
    'duplicate file': (value) => { value.report.testResults.push(structuredClone(value.report.testResults[0])) },
    'unknown envelope field': (value) => { value.optional = true },
  })) {
    const value = envelopeFor(context, 0, absolute)
    mutate(value)
    assert.throws(() => verifyShardEnvelope(value, expected), name)
  }
})

test('shard loader dry-run aggregates the entire discovered Node inventory exactly once', (t) => {
  // Synthetic envelopes exercise aggregation, not test execution. Real CI
  // additionally verifies every assertion and the M17/bulk execution proofs.
  const discovered = discoverTestFiles()
  const companionFiles = [M17_FILE, ...BULK_FILES]
  const files = discovered.filter(file => !companionFiles.includes(file))
  assert.deepEqual(loadNodeShardReports(files, REPO_ROOT, {}), { local: files, reports: [] })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'rhanka/h2a', GITHUB_WORKFLOW: 'ci',
    GITHUB_RUN_ID: '424242', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: head }
  const durations = loadShardDurations(REPO_ROOT)
  const expected = partitionNodeFilesByDuration(files, durations)
  const dir = mkdtempSync(join(tmpdir(), 'node-shard-reports-'))
  try {
    for (const shard of expected) {
      writeFileSync(join(dir, `node-shard-${shard.index}.json`),
        JSON.stringify(envelopeFor(shardContext(REPO_ROOT, env, shard.index), shard.index,
          shard.files.map((file) => resolve(REPO_ROOT, file)))))
    }
    const loaded = loadNodeShardReports(files, REPO_ROOT, { ...env, [SHARD_DIR_ENV]: dir })
    assert.deepEqual(loaded.local, [])
    assert.equal(loaded.reports.length, SHARD_COUNT)
    assert.deepEqual(loaded.reports.flatMap((report) => report.testResults.map((row) => row.name)).sort(),
      files.map((file) => resolve(REPO_ROOT, file)).sort())
    const combined = [...loaded.reports.flatMap(report => report.testResults.map(row => row.name)),
      ...companionFiles.map(file => resolve(REPO_ROOT, file))]
    assert.deepEqual(combined.sort(), discovered.map(file => resolve(REPO_ROOT, file)).sort())
    assert.equal(new Set(combined).size, discovered.length)
    t.diagnostic(`dry-run: ${expected.map(shard => shard.files.length).join(' + ')} shard files + ` +
      `${companionFiles.length} M17/bulk files = ${discovered.length} discovered Node files, exactly once`)
    rmSync(join(dir, 'node-shard-0.json'))
    assert.throws(() => loadNodeShardReports(files, REPO_ROOT, { ...env, [SHARD_DIR_ENV]: dir }), /node-shard-0\.json/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
