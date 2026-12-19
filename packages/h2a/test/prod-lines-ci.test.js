/**
 * C4b (sota-150 gate, design r2 §2 "Trusted execution" step 2-3, §5 row C4b).
 *
 * The PR-only `prod-lines` job must take its verdict from the base B, never
 * from the candidate: B's checker, policy, exemptions and .gitattributes run
 * in a clean detached worktree BEFORE any candidate preparation, import or
 * self-test. The candidate self-tests then run on the merge M, after the
 * verdict, with no way to turn a failed verdict green.
 *
 * Two layers: (1) the workflow graph and step order, (2) the real step
 * scripts extracted from ci.yml executed against throwaway Git fixtures where
 * the candidate rewrites its checker, its exemptions, its attributes and its
 * preparation script.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { scopedMkdtemp } from '../../h2a-runtime/src/scoped-temp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const CI_WORKFLOW = readFileSync(resolve(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
const CHECKER = readFileSync(resolve(REPO_ROOT, 'scripts', 'check-prod-lines.mjs'))
const EXEMPTIONS = readFileSync(resolve(REPO_ROOT, 'scripts', 'prod-lines-exemptions.json'))

const VERIFY = 'Verify the event merge M = (B, H)'
const VERDICT = 'Base-owned 150 verdict from B'
const PREPARE = 'Prepare D16 confinement barrier'
const SELF_TESTS = 'Guard self-tests'
const CLEANUP = 'Remove the base worktree'

function prodLinesJob(source = CI_WORKFLOW) {
  return parseYaml(source).jobs['prod-lines']
}
function step(job, name) {
  const found = job.steps.filter((s) => s.name === name)
  assert.equal(found.length, 1, `prod-lines must have exactly one step named "${name}"`)
  return found[0]
}

function assertProdLinesGraph(source) {
  const job = prodLinesJob(source)
  assert.equal(job.if, "${{ github.event_name == 'pull_request' }}")
  assert.deepEqual(job.permissions, { contents: 'read' })
  assert.deepEqual(job.env, {
    B: '${{ github.event.pull_request.base.sha }}',
    H: '${{ github.event.pull_request.head.sha }}',
    M: '${{ github.sha }}',
    PR: '${{ github.event.pull_request.number }}',
  })
  const [checkout, node, ...rest] = job.steps
  assert.equal(checkout.uses, 'actions/checkout@v4')
  assert.deepEqual(checkout.with, { 'fetch-depth': 0, 'persist-credentials': false })
  assert.equal(node.uses, 'actions/setup-node@v4')
  assert.deepEqual(rest.map((s) => s.name), [VERIFY, VERDICT, PREPARE, SELF_TESTS, CLEANUP],
    'the base verdict runs before any candidate preparation or self-test')
  for (const s of job.steps) {
    assert.equal(s['continue-on-error'], undefined, `${s.name ?? s.uses}: a failed step can never turn green`)
    if (s.run) assert.doesNotMatch(s.run, /\$\{\{/, `${s.name}: event data reaches scripts via env only`)
    if (s.run) assert.doesNotMatch(s.run, /\bnpm\b|\bnpx\b/, `${s.name}: no dependency install`)
  }
  for (const name of [VERIFY, VERDICT, PREPARE, SELF_TESTS]) assert.equal(step(job, name).if, undefined, name)
  assert.equal(step(job, CLEANUP).if, '${{ always() }}')
  const verdict = step(job, VERDICT).run
  assert.match(verdict, /git -c core\.hooksPath=\/dev\/null worktree add --detach "\$tree" "\$B"/)
  assert.match(verdict, /^cd "\$tree"$/m)
  assert.match(verdict, /^node scripts\/check-prod-lines\.mjs --ci --base "\$B" --head "\$H" --pr "\$PR"$/m)
  assert.doesNotMatch(verdict, /\|\|\s*node|test-sandbox|GITHUB_WORKSPACE|--limit|--exemptions/,
    'no candidate fallback, no override, no candidate path')
  assert.equal(verdict.match(/\bnode\b/g).length, 1, 'exactly one checker invocation')
  for (const name of [VERIFY, VERDICT]) assert.doesNotMatch(step(job, name).run, /test-sandbox|native-isolation/)
  assert.equal(step(job, PREPARE).run, 'node scripts/test-sandbox.mjs --prepare-ci')
  assert.equal(step(job, SELF_TESTS).run,
    'node scripts/test-sandbox.mjs -- node --import ./packages/h2a/test/helpers/native-isolation.js --test scripts/check-prod-lines.test.mjs')
}

test('prod-lines runs the base --ci entrypoint first, then the candidate self-tests on M', () => {
  assertProdLinesGraph(CI_WORKFLOW)
})

test('graph negative controls: a candidate-first, fallback or override variant fails the contract', () => {
  const call = '--ci --base "$B" --head "$H" --pr "$PR"\n'
  const mutations = [
    ['          cd "$tree"\n', ''],
    [call, call.trimEnd() + ' || node "$GITHUB_WORKSPACE/scripts/check-prod-lines.mjs"\n'],
    [call, call.trimEnd() + ' --limit 300\n'],
    ['worktree add --detach "$tree" "$B"', 'worktree add --detach "$tree" "$H"'],
    ['          persist-credentials: false\n', ''],
    ['      contents: read\n', '      contents: write\n'],
    ['      - name: Remove the base worktree\n        if: ${{ always() }}\n', '      - name: Remove the base worktree\n'],
  ]
  for (const [before, after] of mutations) {
    assert.ok(CI_WORKFLOW.includes(before), `fixture text present: ${before}`)
    assert.throws(() => assertProdLinesGraph(CI_WORKFLOW.replace(before, after)), `mutation must fail: ${before}`)
  }
  const swapped = CI_WORKFLOW.replace(`      - name: ${PREPARE}\n        run: node scripts/test-sandbox.mjs --prepare-ci\n`, '')
    .replace(`      - name: ${VERIFY}\n`, `      - name: ${PREPARE}\n        run: node scripts/test-sandbox.mjs --prepare-ci\n      - name: ${VERIFY}\n`)
  assert.notEqual(swapped, CI_WORKFLOW)
  assert.throws(() => assertProdLinesGraph(swapped), /before any candidate preparation/)
})

// --- Git fixtures: execute the real step scripts -----------------------------

const GIT_ID = ['-c', 'user.name=prod-lines-test', '-c', 'user.email=prod-lines@example.invalid']
function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
function write(root, path, content) {
  mkdirSync(join(root, dirname(path)), { recursive: true })
  writeFileSync(join(root, path), content)
}
function commit(repo, message) {
  git(repo, ['add', '-A'])
  git(repo, [...GIT_ID, 'commit', '-qm', message])
  return git(repo, ['rev-parse', 'HEAD'])
}

/**
 * B owns the real checker and exemptions (or none, when `baseTool` is false).
 * H adds 151 production lines and attacks its own verdict: a checker stub
 * that always passes, malformed exemptions, `.gitattributes` marking the
 * counted file binary, and a preparation script that would rewrite the gate.
 * M is the merge commit (B, H) checked out detached, as actions/checkout does.
 */
function fixture({ baseTool = true } = {}) {
  const lab = scopedMkdtemp('prod-lines-ci-', process.cwd(), 'tests')
  const repo = join(lab, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  write(repo, 'src/app.js', 'base\n')
  if (baseTool) {
    write(repo, 'scripts/check-prod-lines.mjs', CHECKER)
    write(repo, 'scripts/prod-lines-exemptions.json', EXEMPTIONS)
  }
  const B = commit(repo, 'base')
  git(repo, ['checkout', '-qb', 'feature'])
  write(repo, 'src/app.js', 'base\n' + 'x\n'.repeat(151))
  write(repo, 'scripts/check-prod-lines.mjs', "console.log('candidate says ok'); process.exit(0)\n")
  write(repo, 'scripts/prod-lines-exemptions.json', '{ not json')
  write(repo, '.gitattributes', 'src/** binary\n')
  write(repo, 'scripts/test-sandbox.mjs', "import { writeFileSync } from 'node:fs'\nwriteFileSync('PWNED', '1')\n")
  const H = commit(repo, 'candidate')
  git(repo, ['checkout', '-q', '--detach', B])
  git(repo, [...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'merge', H])
  const M = git(repo, ['rev-parse', 'HEAD'])
  const runnerTemp = join(lab, 'runner')
  mkdirSync(runnerTemp)
  const eventPath = join(lab, 'event.json')
  writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, base: { sha: B }, head: { sha: H } } }))
  return { lab, repo, B, H, M, env: { B, H, M, PR: '7', RUNNER_TEMP: runnerTemp, GITHUB_EVENT_PATH: eventPath } }
}

function runStep(fx, name, overrides = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...fx.env, ...overrides }
  // GitHub's default `bash` shell: bash --noprofile --norc -eo pipefail {0}
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(prodLinesJob(), name).run],
    { cwd: fx.repo, encoding: 'utf8', env })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

test('base verdict ignores the candidate checker, exemptions, attributes and preparation', () => {
  const fx = fixture()
  try {
    // Witness: run from the M checkout, the candidate attributes alone hide every counted line.
    write(fx.lab, 'gate/check-prod-lines.mjs', CHECKER)
    write(fx.lab, 'gate/prod-lines-exemptions.json', EXEMPTIONS)
    const fromM = spawnSync(process.execPath, [join(fx.lab, 'gate/check-prod-lines.mjs'), '--base', fx.B, '--head', fx.H],
      { cwd: fx.repo, encoding: 'utf8', env: { PATH: process.env.PATH } })
    assert.equal(fromM.status, 0, fromM.stdout + fromM.stderr)
    assert.doesNotMatch(fromM.stdout, /src\/app\.js/)

    assert.equal(runStep(fx, VERIFY).status, 0)
    const verdict = runStep(fx, VERDICT)
    assert.equal(verdict.status, 1, verdict.out)
    assert.match(verdict.out, /Production lines added: \d+ \(limit 150\)/)
    assert.match(verdict.out, /^  151\tsrc\/app\.js$/m)
    assert.doesNotMatch(verdict.out, /candidate says ok/)
    assert.equal(existsSync(join(fx.repo, 'PWNED')), false, 'no candidate preparation before the verdict')
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base', 'scripts', 'test-sandbox.mjs')), false)

    // Positive control: the candidate preparation marker does fire once its step runs.
    const prepare = runStep(fx, PREPARE)
    assert.equal(prepare.status, 0, prepare.out)
    assert.equal(existsSync(join(fx.repo, 'PWNED')), true, 'the preparation marker is a working witness')

    const cleanup = runStep(fx, CLEANUP)
    assert.equal(cleanup.status, 0, cleanup.out)
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base')), false, 'scratch removed')
    assert.equal(runStep(fx, CLEANUP).status, 0, 'cleanup is safe when nothing was created')
  } finally { rmSync(fx.lab, { recursive: true, force: true }) }
})

test('wrong parents, absent B/H or a checkout that is not M stop the job', () => {
  const fx = fixture()
  try {
    const cases = [
      { B: fx.H, H: fx.B },
      { B: '' },
      { H: '' },
      { M: fx.B },
      { M: 'f'.repeat(40) },
      { PR: '0' },
      { B: 'main' },
    ]
    for (const overrides of cases) {
      const r = runStep(fx, VERIFY, overrides)
      assert.notEqual(r.status, 0, `${JSON.stringify(overrides)}\n${r.out}`)
    }
    git(fx.repo, ['checkout', '-q', '--detach', fx.H])
    assert.notEqual(runStep(fx, VERIFY).status, 0, 'checkout must be M itself')
  } finally { rmSync(fx.lab, { recursive: true, force: true }) }
})

test('a missing base tool or a failing base check stops the job with no candidate fallback', () => {
  const missing = fixture({ baseTool: false })
  try {
    assert.equal(runStep(missing, VERIFY).status, 0)
    const r = runStep(missing, VERDICT)
    assert.notEqual(r.status, 0, r.out)
    assert.match(r.out, /base checker missing at B/)
    assert.doesNotMatch(r.out, /candidate says ok|Production lines added/)
    assert.equal(runStep(missing, CLEANUP).status, 0)
  } finally { rmSync(missing.lab, { recursive: true, force: true }) }

  const mismatch = fixture()
  try {
    // The base --ci entrypoint fails closed when the event payload disagrees.
    writeFileSync(mismatch.env.GITHUB_EVENT_PATH, JSON.stringify({ pull_request: { number: 8, base: { sha: mismatch.B }, head: { sha: mismatch.H } } }))
    const r = runStep(mismatch, VERDICT)
    assert.equal(r.status, 2, r.out)
    assert.doesNotMatch(r.out, /candidate says ok|Production lines added/)
  } finally {
    runStep(mismatch, CLEANUP)
    rmSync(mismatch.lab, { recursive: true, force: true })
  }
})

test('a Git read that fails stops the job even when its stdout matches', () => {
  const fx = fixture()
  try {
    const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    const bin = join(fx.lab, 'fakebin')
    write(bin, 'git', `#!/bin/bash\nif [ "$*" = "$FAKE_ARGS" ]; then echo "$FAKE_OUT"; exit 128; fi\nexec "${realGit}" "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const PATH = `${bin}:${process.env.PATH}`
    assert.equal(runStep(fx, VERIFY, { PATH, FAKE_ARGS: 'none' }).status, 0, 'the wrapper alone is transparent')
    const cases = [
      { FAKE_ARGS: 'rev-parse HEAD', FAKE_OUT: fx.M },
      { FAKE_ARGS: `rev-list --parents -n 1 ${fx.M}`, FAKE_OUT: `${fx.M} ${fx.B} ${fx.H}` },
    ]
    for (const c of cases) {
      const r = runStep(fx, VERIFY, { PATH, ...c })
      assert.notEqual(r.status, 0, `${c.FAKE_ARGS} exited 128 with the expected stdout\n${r.out}`)
    }
  } finally { rmSync(fx.lab, { recursive: true, force: true }) }
})
