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
import { createHash } from 'node:crypto'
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
const DIFF_READER = readFileSync(resolve(REPO_ROOT, 'scripts', 'prod-lines-diff.mjs'))
const EXEMPTIONS = readFileSync(resolve(REPO_ROOT, 'scripts', 'prod-lines-exemptions.json'))
const POLICY = readFileSync(resolve(REPO_ROOT, 'scripts', 'prod-lines-policy.mjs'), 'utf8')
/** G3: the base policy module pins the Git blob of the exemptions it ships beside the checker. */
function pinnedPolicy(text) {
  const blob = createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
  return POLICY.replace(/EXEMPTIONS_BLOB = '[0-9a-f]{40}'/, `EXEMPTIONS_BLOB = '${blob}'`)
}

const VERIFY = 'Verify the event merge M = (B, H)'
const VERDICT = 'Base-owned 150 verdict from B'
const PREPARE = 'Prepare D16 confinement barrier'
const SELF_TESTS = 'Guard self-tests'
const CLEANUP = 'Remove the base worktree'

// r3 amendment (DESIGN-r3-amendment.md): B is derived from the event merge M's
// first parent, never from pull_request.base.sha (E, audit-only), and must be
// on the base repository's fetched main tip T. r4 (DESIGN-r4-amendment.md, event
// routing): exact base `main` and an exact lowercase allowlist of the event action,
// passed via env, before exporting B. Pinned verbatim.
const VERIFY_SCRIPT = `set -eo pipefail
[ "$GITHUB_EVENT_NAME" = pull_request ] && [ "$GITHUB_BASE_REF" = main ] || exit 2
case "$ACTION" in opened|synchronize|reopened|edited) ;; *) exit 2 ;; esac
[[ -n $BASE_REPO && $BASE_REPO == "$GITHUB_REPOSITORY" ]] || exit 2
[[ $PR =~ ^[1-9][0-9]*$ && $GITHUB_REF == "refs/pull/$PR/merge" ]] || exit 2
for sha in "$E" "$H" "$M"; do
  [[ $sha =~ ^[0-9a-f]{40}$ ]] || exit 2
done
head=$(git rev-parse HEAD) || exit 2
[[ $head == "$M" && $M == "$GITHUB_SHA" ]] || exit 2
parents=$(git rev-list --parents -n 1 "$M") || exit 2
[[ $parents =~ ^"$M "([0-9a-f]{40})" $H"$ ]] || exit 2
B=\${BASH_REMATCH[1]}
[[ $B != "$H" ]] || exit 2
git cat-file -e "$H^{commit}" || exit 2
T=$(git show-ref --verify --hash refs/remotes/origin/main) || exit 2
[[ $T =~ ^[0-9a-f]{40}$ ]] || exit 2
git merge-base --is-ancestor "$B" "$T" || exit 2
printf 'E=%s B=%s H=%s M=%s T=%s\\n' "$E" "$B" "$H" "$M" "$T"
printf 'B=%s\\n' "$B" >> "$GITHUB_ENV" || exit 2
`
const VERDICT_SCRIPT = `set -eo pipefail
first=$(git rev-parse --verify "$GITHUB_SHA^1") || exit 2
[[ $B =~ ^[0-9a-f]{40}$ && $B == "$first" && -n $RUNNER_TEMP ]] || exit 2
tree="$RUNNER_TEMP/prod-lines-base"
git -c core.hooksPath=/dev/null worktree add --detach "$tree" "$B" || exit 2
cd "$tree" || exit 2
[[ -f scripts/check-prod-lines.mjs ]] || {
  echo "::error::base checker missing at B"
  exit 2
}
node scripts/check-prod-lines.mjs --ci --base "$B" --head "$H" --pr "$PR"
`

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
  // Read-only contents inherited from the workflow; a job-level block is a C1a escalation.
  assert.deepEqual(parseYaml(source).permissions, { contents: 'read' })
  assert.equal(job.permissions, undefined)
  assert.deepEqual(job.env, {
    E: '${{ github.event.pull_request.base.sha }}',
    BASE_REPO: '${{ github.event.pull_request.base.repo.full_name }}',
    H: '${{ github.event.pull_request.head.sha }}',
    M: '${{ github.sha }}',
    PR: '${{ github.event.pull_request.number }}',
    ACTION: '${{ github.event.action }}',
  }, 'r4: the event action reaches the guard via env only')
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
  assert.equal(step(job, VERIFY).run, VERIFY_SCRIPT, 'verification step is the r3 amendment script')
  assert.equal(step(job, VERDICT).run, VERDICT_SCRIPT, 'verdict step is the r3 amendment script')
  const verdict = step(job, VERDICT).run
  assert.match(verdict, /git -c core\.hooksPath=\/dev\/null worktree add --detach "\$tree" "\$B"/)
  assert.match(verdict, /^cd "\$tree" \|\| exit 2$/m)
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
    ['          cd "$tree" || exit 2\n', ''],
    ['          git merge-base --is-ancestor "$B" "$T" || exit 2\n', ''],
    ['          [[ $B != "$H" ]] || exit 2\n', ''],
    ['          [[ $head == "$M" && $M == "$GITHUB_SHA" ]] || exit 2\n', '          [[ $head == "$M" ]] || exit 2\n'],
    ['[[ $B =~ ^[0-9a-f]{40}$ && $B == "$first" && -n $RUNNER_TEMP ]]', '[[ $B =~ ^[0-9a-f]{40}$ && -n $RUNNER_TEMP ]]'],
    ['      E: ${{ github.event.pull_request.base.sha }}\n', '      B: ${{ github.event.pull_request.base.sha }}\n'],
    ['          case "$ACTION" in opened|synchronize|reopened|edited) ;; *) exit 2 ;; esac\n', ''],
    ['opened|synchronize|reopened|edited) ;;', 'opened|synchronize|reopened|edited|labeled) ;;'],
    ['      ACTION: ${{ github.event.action }}\n', ''],
    [call, call.trimEnd() + ' || node "$GITHUB_WORKSPACE/scripts/check-prod-lines.mjs"\n'],
    [call, call.trimEnd() + ' --limit 300\n'],
    ['worktree add --detach "$tree" "$B"', 'worktree add --detach "$tree" "$H"'],
    ['          persist-credentials: false\n', ''],
    ['permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'],
    ['    timeout-minutes: 5\n    env:\n      E:', '    timeout-minutes: 5\n    permissions:\n      contents: read\n    env:\n      E:'],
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
const REPO = 'example-org/fixture-repo'
function git(cwd, args, input) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input })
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
/** A commit object with an arbitrary (possibly duplicate) parent list, as a forged merge. */
function forgeMerge(repo, parents, tree = 'HEAD') {
  const treeSha = git(repo, ['rev-parse', `${tree}^{tree}`])
  const body = [`tree ${treeSha}`, ...parents.map((p) => `parent ${p}`),
    'author f <f@example.invalid> 0 +0000', 'committer f <f@example.invalid> 0 +0000', '', 'forged', ''].join('\n')
  return git(repo, ['hash-object', '--literally', '-t', 'commit', '-w', '--stdin'], body)
}
function exemptions(entries) {
  return JSON.stringify({ exemptions: entries }, null, 2) + '\n'
}

function labFor(prefix) {
  const lab = scopedMkdtemp(prefix, process.cwd(), 'tests')
  const repo = join(lab, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  return { lab, repo }
}
/**
 * Runner state around a checkout of M: refs/remotes/origin/main = T (the base
 * repository's main, fetched by actions/checkout), the event payload and the
 * runner variables. E is audit-only.
 */
function runner(lab, repo, { E, B, H, M, T }) {
  git(repo, ['update-ref', 'refs/remotes/origin/main', T])
  git(repo, ['checkout', '-q', '--detach', M])
  const runnerTemp = join(lab, 'runner')
  mkdirSync(runnerTemp)
  const eventPath = join(lab, 'event.json')
  writeFileSync(eventPath, JSON.stringify({
    pull_request: { number: 7, base: { sha: E, ref: 'main', repo: { full_name: REPO } }, head: { sha: H } },
  }))
  const env = {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main', GITHUB_REPOSITORY: REPO, BASE_REPO: REPO,
    GITHUB_REF: 'refs/pull/7/merge', GITHUB_SHA: M, GITHUB_EVENT_PATH: eventPath,
    GITHUB_ENV: join(lab, 'github-env'), RUNNER_TEMP: runnerTemp, E, H, M, PR: '7', ACTION: 'opened',
  }
  writeFileSync(env.GITHUB_ENV, '')
  return { lab, repo, E, B, H, M, T, env }
}

/**
 * E = B = T: B owns the real checker and exemptions (or none, when `baseTool`
 * is false). H adds 151 production lines and attacks its own verdict: a
 * checker stub that always passes, malformed exemptions, `.gitattributes`
 * marking the counted file binary, and a preparation script that would
 * rewrite the gate. M is the merge commit (B, H) checked out detached, as
 * actions/checkout does.
 */
function fixture({ baseTool = true } = {}) {
  const { lab, repo } = labFor('prod-lines-ci-')
  write(repo, 'src/app.js', 'base\n')
  if (baseTool) {
    write(repo, 'scripts/check-prod-lines.mjs', CHECKER)
    write(repo, 'scripts/prod-lines-diff.mjs', DIFF_READER)
    write(repo, 'scripts/prod-lines-exemptions.json', EXEMPTIONS)
    write(repo, 'scripts/prod-lines-policy.mjs', POLICY)
  }
  const B = commit(repo, 'base')
  git(repo, ['checkout', '-qb', 'feature'])
  write(repo, 'src/app.js', 'base\n' + 'x\n'.repeat(151))
  write(repo, 'scripts/check-prod-lines.mjs', "console.log('candidate says ok'); process.exit(0)\n")
  write(repo, 'scripts/prod-lines-diff.mjs', 'export const readNumstatZ = () => []\n')
  write(repo, 'scripts/prod-lines-exemptions.json', '{ not json')
  write(repo, '.gitattributes', 'src/** binary\n')
  write(repo, 'scripts/test-sandbox.mjs', "import { writeFileSync } from 'node:fs'\nwriteFileSync('PWNED', '1')\n")
  const H = commit(repo, 'candidate')
  git(repo, ['checkout', '-q', '--detach', B])
  git(repo, [...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'merge', H])
  const M = git(repo, ['rev-parse', 'HEAD'])
  return runner(lab, repo, { E: B, B, H, M, T: B })
}

/**
 * Main moved under the PR. H (151 lines on src/app.js) branches at the fork.
 * Three main commits E, B and T each carry a distinct policy; only B's
 * exemption covers H. `moved`: fork = E -> B -> T (E is the stale event base).
 * `stale`: fork -> B -> E -> T (B is an older main commit than E). `same`:
 * fork -> B with E = B = T and `lines` production lines. `exempt: false` keeps
 * the distinct policies but gives B no exemption, so only the 150 limit applies.
 */
function policyFixture(shape, lines = 151, { exempt = true } = {}) {
  const { lab, repo } = labFor('prod-lines-r3-')
  write(repo, 'scripts/check-prod-lines.mjs', CHECKER)
  write(repo, 'scripts/prod-lines-diff.mjs', DIFF_READER)
  write(repo, 'scripts/prod-lines-exemptions.json', exemptions([]))
  write(repo, 'scripts/prod-lines-policy.mjs', pinnedPolicy(exemptions([])))
  write(repo, 'src/app.js', 'base\n')
  const fork = commit(repo, 'fork')
  git(repo, ['checkout', '-qb', 'feature'])
  write(repo, 'src/app.js', 'base\n' + 'x\n'.repeat(lines))
  const H = commit(repo, 'candidate')
  git(repo, ['checkout', '-q', 'main'])
  const policy = (lot, ceiling) => {
    const text = exemptions(ceiling ? [{
      pr: 7, lot, headSha: H, paths: ['src/app.js'], ceiling, review: `${lot} fixture review`,
    }] : [])
    write(repo, 'scripts/prod-lines-exemptions.json', text)
    write(repo, 'scripts/prod-lines-policy.mjs', pinnedPolicy(text))
    write(repo, 'POLICY', `${lot}\n`)
    return commit(repo, lot)
  }
  const shas = {}
  if (shape === 'moved') {
    shas.E = fork
    shas.B = policy('B-policy', exempt ? 200 : 0)
    shas.T = policy('T-policy', 0)
  } else if (shape === 'stale') {
    shas.B = policy('B-policy', 200)
    shas.E = policy('E-policy', 0)
    shas.T = policy('T-policy', 0)
  } else {
    shas.B = shas.E = shas.T = policy('B-policy', 0)
  }
  git(repo, ['checkout', '-q', '--detach', shas.B])
  git(repo, [...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'merge', H])
  const M = git(repo, ['rev-parse', 'HEAD'])
  git(repo, ['checkout', '-q', 'main'])
  return runner(lab, repo, { ...shas, H, M })
}

function runStep(fx, name, overrides = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...fx.env, ...overrides }
  // GitHub's default `bash` shell: bash --noprofile --norc -eo pipefail {0}
  const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step(prodLinesJob(), name).run],
    { cwd: fx.repo, encoding: 'utf8', env })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}
/** The runner's GITHUB_ENV handoff: KEY=VALUE lines appended by earlier steps. */
function handoff(fx) {
  const lines = readFileSync(fx.env.GITHUB_ENV, 'utf8').split('\n').filter(Boolean)
  return Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
}
/**
 * The job-level env as the runner binds it from the workflow under test: each
 * `${{ github... }}` expression of prod-lines.env resolved against the fixture.
 */
function jobEnv(fx, source = CI_WORKFLOW) {
  const values = {
    '${{ github.event.pull_request.base.sha }}': fx.E,
    '${{ github.event.pull_request.base.repo.full_name }}': REPO,
    '${{ github.event.pull_request.head.sha }}': fx.H,
    '${{ github.sha }}': fx.M,
    '${{ github.event.pull_request.number }}': '7',
    '${{ github.event.action }}': 'opened',
  }
  return Object.fromEntries(Object.entries(prodLinesJob(source).env).map(([k, expr]) => {
    assert.ok(expr in values, `unbound job env ${k}: ${expr}`)
    return [k, values[expr]]
  }))
}
/** VERIFY, then VERDICT with the exported B, as the runner chains them. */
function verifyThenVerdict(fx) {
  const verify = runStep(fx, VERIFY)
  assert.equal(verify.status, 0, verify.out)
  const exported = handoff(fx)
  assert.deepEqual(exported, { B: fx.B }, 'VERIFY exports exactly B = first parent of M')
  return runStep(fx, VERDICT, exported)
}
function cleanup(fx) {
  runStep(fx, CLEANUP)
  rmSync(fx.lab, { recursive: true, force: true })
}

test('base verdict ignores the candidate checker, exemptions, attributes and preparation', () => {
  const fx = fixture()
  try {
    // Witness: run from the M checkout, the candidate attributes alone hide every counted line.
    write(fx.lab, 'gate/check-prod-lines.mjs', CHECKER)
    write(fx.lab, 'gate/prod-lines-diff.mjs', DIFF_READER)
    write(fx.lab, 'gate/prod-lines-exemptions.json', EXEMPTIONS)
    write(fx.lab, 'gate/prod-lines-policy.mjs', POLICY)
    const fromM = spawnSync(process.execPath, [join(fx.lab, 'gate/check-prod-lines.mjs'), '--base', fx.B, '--head', fx.H],
      { cwd: fx.repo, encoding: 'utf8', env: { PATH: process.env.PATH } })
    assert.equal(fromM.status, 0, fromM.stdout + fromM.stderr)
    assert.doesNotMatch(fromM.stdout, /src\/app\.js/)

    const verdict = verifyThenVerdict(fx)
    assert.equal(verdict.status, 0, verdict.out)
    assert.match(verdict.out, /Production lines added: \d+ \(limit 150\)/)
    assert.match(verdict.out, /^  151\tsrc\/app\.js$/m)
    assert.match(verdict.out, /::warning::Commit [0-9a-f]{12} adds \d+ production lines \(limit 150, \+\d+\)/)
    assert.doesNotMatch(verdict.out, /candidate says ok/)
    assert.equal(existsSync(join(fx.repo, 'PWNED')), false, 'no candidate preparation before the verdict')
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base', 'scripts', 'test-sandbox.mjs')), false)

    // Positive control: the candidate preparation marker does fire once its step runs.
    const prepare = runStep(fx, PREPARE)
    assert.equal(prepare.status, 0, prepare.out)
    assert.equal(existsSync(join(fx.repo, 'PWNED')), true, 'the preparation marker is a working witness')

    const clean = runStep(fx, CLEANUP)
    assert.equal(clean.status, 0, clean.out)
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base')), false, 'scratch removed')
    assert.equal(runStep(fx, CLEANUP).status, 0, 'cleanup is safe when nothing was created')
  } finally { rmSync(fx.lab, { recursive: true, force: true }) }
})

test('E = B = T passes at 150 and warns (non-blocking) at 151 through the GITHUB_ENV handoff', () => {
  for (const [lines, warns] of [[150, false], [151, true]]) {
    const fx = policyFixture('same', lines)
    try {
      const verdict = verifyThenVerdict(fx)
      assert.equal(verdict.status, 0, verdict.out)
      assert.match(verdict.out, new RegExp(`Production lines added: ${lines} \\(limit 150\\)`))
      if (warns) assert.match(verdict.out, /::warning::Commit [0-9a-f]{12} adds 151 production lines/)
      else assert.doesNotMatch(verdict.out, /::warning::/)
    } finally { cleanup(fx) }
  }
})

test('moved main E -> B -> T passes at 150 without an exemption and warns (non-blocking) at 151 through the GITHUB_ENV handoff', () => {
  for (const [lines, warns] of [[150, false], [151, true]]) {
    const fx = policyFixture('moved', lines, { exempt: false })
    try {
      assert.notEqual(fx.E, fx.B)
      assert.notEqual(fx.B, fx.T)
      assert.equal(git(fx.repo, ['merge-base', fx.H, fx.T]), fx.E, 'H branches at E')
      assert.deepEqual(git(fx.repo, ['rev-list', '--parents', '-n', '1', fx.M]).split(' '), [fx.M, fx.B, fx.H])
      const base = { ...jobEnv(fx), PATH: process.env.PATH }
      const verify = runStep(fx, VERIFY, base)
      assert.equal(verify.status, 0, `${lines}: ${verify.out}`)
      assert.deepEqual(handoff(fx), { B: fx.B }, 'VERIFY exports exactly B = first parent of M')
      const verdict = runStep(fx, VERDICT, { ...base, ...handoff(fx) })
      assert.equal(verdict.status, 0, verdict.out)
      assert.match(verdict.out, new RegExp(`Production lines added: ${lines} \\(limit 150\\)`))
      assert.doesNotMatch(verdict.out, /Exemption applied|fixture review/, 'no exemption consumed')
      if (warns) assert.match(verdict.out, /::warning::Commit [0-9a-f]{12} adds 151 production lines/)
      else assert.doesNotMatch(verdict.out, /::warning::/)
      const tree = join(fx.env.RUNNER_TEMP, 'prod-lines-base')
      assert.equal(readFileSync(join(tree, 'POLICY'), 'utf8'), 'B-policy\n', 'B owns the verdict')
      assert.deepEqual(JSON.parse(readFileSync(join(tree, 'scripts/prod-lines-exemptions.json'), 'utf8')), { exemptions: [] })
    } finally { cleanup(fx) }
  }
})

for (const shape of ['moved', 'stale']) {
  test(`${shape} main: B is M's first parent, not E, and B's policy wins over E's and T's`, () => {
    const fx = policyFixture(shape)
    try {
      assert.notEqual(fx.E, fx.B)
      assert.notEqual(fx.B, fx.T)
      const verify = runStep(fx, VERIFY)
      assert.equal(verify.status, 0, verify.out)
      assert.match(verify.out, new RegExp(`E=${fx.E} B=${fx.B} H=${fx.H} M=${fx.M} T=${fx.T}`))
      const verdict = runStep(fx, VERDICT, handoff(fx))
      assert.equal(verdict.status, 0, verdict.out)
      assert.match(verdict.out, /Exemption applied: .*B-policy fixture review/)
      assert.equal(readFileSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base', 'POLICY'), 'utf8'), 'B-policy\n')
      // Counter-witness: E's and T's policies alone would warn without applying B's exemption.
      for (const other of [fx.E, fx.T]) {
        const tree = join(fx.lab, `policy-${other}`)
        git(fx.repo, ['worktree', 'add', '-q', '--detach', tree, other])
        const r = spawnSync(process.execPath, ['scripts/check-prod-lines.mjs', '--base', fx.B, '--head', fx.H, '--pr', '7'],
          { cwd: tree, encoding: 'utf8', env: { PATH: process.env.PATH } })
        assert.equal(r.status, 0, `${other}: ${r.stdout}${r.stderr}`)
        assert.doesNotMatch(r.stdout, /Exemption applied:/)
        assert.match(r.stderr, /::warning::Commit /)
      }
      // CLI substitution of E or T for B is refused by the verdict step.
      for (const sub of [fx.E, fx.T]) {
        const r = runStep(fx, VERDICT, { B: sub })
        assert.equal(r.status, 2, `B=${sub}\n${r.out}`)
        assert.doesNotMatch(r.out, /Production lines added/)
      }
    } finally { cleanup(fx) }
  })
}

test('a wrong checkout, SHA, repo, ref, event or malformed input exits 2 before any export', () => {
  const fx = policyFixture('moved')
  try {
    const cases = [
      { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_EVENT_NAME: '' },
      { GITHUB_BASE_REF: 'release' }, { GITHUB_BASE_REF: '' }, { GITHUB_BASE_REF: 'MAIN' }, { GITHUB_BASE_REF: 'Main' },
      { ACTION: 'EDITED' }, { ACTION: 'Opened' }, { ACTION: 'labeled' }, { ACTION: '' }, { ACTION: undefined },
      { ACTION: 'edited ' }, { ACTION: 'opened|edited' }, { ACTION: '*' },
      { BASE_REPO: '' }, { BASE_REPO: 'example-org/fork' }, { GITHUB_REPOSITORY: 'example-org/fork' },
      { GITHUB_REF: 'refs/pull/8/merge' }, { GITHUB_REF: 'refs/heads/main' }, { GITHUB_REF: '' },
      { PR: '0' }, { PR: '07' }, { PR: '' }, { PR: '7 ' },
      { E: '' }, { E: 'main' }, { E: fx.E.toUpperCase() }, { H: '' }, { H: 'f'.repeat(39) },
      { M: fx.B, GITHUB_SHA: fx.B }, { M: 'f'.repeat(40), GITHUB_SHA: 'f'.repeat(40) },
      { GITHUB_SHA: fx.B }, { GITHUB_SHA: '' }, { M: fx.B },
      { H: fx.B }, { H: fx.T },
      { H: 'f'.repeat(40) },
    ]
    for (const overrides of cases) {
      const r = runStep(fx, VERIFY, overrides)
      assert.equal(r.status, 2, `${JSON.stringify(overrides)}\n${r.out}`)
      assert.equal(readFileSync(fx.env.GITHUB_ENV, 'utf8'), '', `${JSON.stringify(overrides)}: nothing exported`)
    }
    // r4: each of the four lowercase activity types passes the exact allowlist.
    for (const ACTION of ['opened', 'synchronize', 'reopened', 'edited']) {
      const r = runStep(fx, VERIFY, { ACTION })
      assert.equal(r.status, 0, `${ACTION}\n${r.out}`)
      assert.deepEqual(handoff(fx), { B: fx.B }, `${ACTION}: exports B`)
      writeFileSync(fx.env.GITHUB_ENV, '')
    }
    git(fx.repo, ['checkout', '-q', '--detach', fx.H])
    assert.equal(runStep(fx, VERIFY).status, 2, 'checkout must be M itself')
    git(fx.repo, ['checkout', '-q', '--detach', fx.M])
    assert.equal(runStep(fx, VERIFY, { GITHUB_ENV: join(fx.lab, 'absent', 'env') }).status, 2, 'export failure')
    assert.equal(readFileSync(fx.env.GITHUB_ENV, 'utf8'), '')
  } finally { cleanup(fx) }
})

test('missing or divergent main, forged or misordered parents exit 2 before any export', () => {
  const fx = policyFixture('moved')
  try {
    git(fx.repo, ['checkout', '-q', '-b', 'side', fx.E])
    write(fx.repo, 'side.txt', 'off main\n')
    const X = commit(fx.repo, 'off-main')
    const shapes = {
      'forged off-main first parent': [X, fx.H],
      'wrong second parent': [fx.B, X],
      'reversed parents': [fx.H, fx.B],
      'missing second parent': [fx.B],
      'missing first parent': [fx.H],
      'duplicate parents': [fx.H, fx.H],
      'duplicate first parent': [fx.B, fx.B, fx.H],
      'extra parent': [fx.B, fx.H, X],
    }
    for (const [label, parents] of Object.entries(shapes)) {
      const forged = forgeMerge(fx.repo, parents, fx.M)
      git(fx.repo, ['checkout', '-q', '--detach', forged])
      const r = runStep(fx, VERIFY, { M: forged, GITHUB_SHA: forged })
      assert.equal(r.status, 2, `${label}\n${r.out}`)
      assert.equal(readFileSync(fx.env.GITHUB_ENV, 'utf8'), '', `${label}: nothing exported`)
    }
    // The off-main witness: the same forged first parent passes once T is moved onto it.
    const offMain = forgeMerge(fx.repo, [X, fx.H], fx.M)
    git(fx.repo, ['checkout', '-q', '--detach', offMain])
    git(fx.repo, ['update-ref', 'refs/remotes/origin/main', X])
    assert.equal(runStep(fx, VERIFY, { M: offMain, GITHUB_SHA: offMain }).status, 0, 'ancestry is the only refusal')
    writeFileSync(fx.env.GITHUB_ENV, '')

    git(fx.repo, ['checkout', '-q', '--detach', fx.M])
    git(fx.repo, ['update-ref', 'refs/remotes/origin/main', X])
    assert.equal(runStep(fx, VERIFY).status, 2, 'divergent main: B is not an ancestor of T')
    git(fx.repo, ['update-ref', '-d', 'refs/remotes/origin/main'])
    assert.equal(runStep(fx, VERIFY).status, 2, 'missing main')
    assert.equal(readFileSync(fx.env.GITHUB_ENV, 'utf8'), '')
  } finally { cleanup(fx) }
})

test('an altered handoff, a missing checker or a payload mismatch stops the verdict with no fallback', () => {
  const fx = policyFixture('moved')
  try {
    for (const B of ['', 'main', fx.B.slice(0, 39), fx.B.toUpperCase(), fx.E, fx.T, fx.H, fx.M]) {
      const r = runStep(fx, VERDICT, { B })
      assert.equal(r.status, 2, `B=${B}\n${r.out}`)
      assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base')), false, `B=${B}: no worktree`)
    }
    assert.equal(runStep(fx, VERDICT, { B: fx.B, RUNNER_TEMP: '' }).status, 2, 'RUNNER_TEMP required')
    assert.equal(runStep(fx, VERDICT, { B: fx.B, GITHUB_SHA: fx.H }).status, 2, 'first parent of GITHUB_SHA')
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base')), false)
  } finally { cleanup(fx) }

  const missing = fixture({ baseTool: false })
  try {
    const r = verifyThenVerdict(missing)
    assert.equal(r.status, 2, r.out)
    assert.match(r.out, /base checker missing at B/)
    assert.doesNotMatch(r.out, /candidate says ok|Production lines added/)
    assert.equal(runStep(missing, CLEANUP).status, 0)
  } finally { rmSync(missing.lab, { recursive: true, force: true }) }

  for (const pullRequest of [{ number: 8 }, { head: 'e'.repeat(40) }]) {
    const fx2 = fixture()
    try {
      // The base --ci entrypoint fails closed when the event payload disagrees.
      const event = JSON.parse(readFileSync(fx2.env.GITHUB_EVENT_PATH, 'utf8'))
      if (pullRequest.number) event.pull_request.number = pullRequest.number
      if (pullRequest.head) event.pull_request.head.sha = pullRequest.head
      writeFileSync(fx2.env.GITHUB_EVENT_PATH, JSON.stringify(event))
      const r = verifyThenVerdict(fx2)
      assert.equal(r.status, 2, r.out)
      assert.doesNotMatch(r.out, /candidate says ok|Production lines added/)
    } finally { cleanup(fx2) }
  }
})

test('a Git read that fails stops the job even when its stdout matches', () => {
  const fx = policyFixture('moved')
  try {
    const realGit = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
    const bin = join(fx.lab, 'fakebin')
    write(bin, 'git', `#!/bin/bash\nif [ "$*" = "$FAKE_ARGS" ]; then echo "$FAKE_OUT"; exit 128; fi\nexec "${realGit}" "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const PATH = `${bin}:${process.env.PATH}`
    assert.equal(runStep(fx, VERIFY, { PATH, FAKE_ARGS: 'none' }).status, 0, 'the wrapper alone is transparent')
    writeFileSync(fx.env.GITHUB_ENV, '')
    const cases = [
      { FAKE_ARGS: 'rev-parse HEAD', FAKE_OUT: fx.M },
      { FAKE_ARGS: `rev-list --parents -n 1 ${fx.M}`, FAKE_OUT: `${fx.M} ${fx.B} ${fx.H}` },
      { FAKE_ARGS: `cat-file -e ${fx.H}^{commit}`, FAKE_OUT: '' },
      { FAKE_ARGS: 'show-ref --verify --hash refs/remotes/origin/main', FAKE_OUT: fx.T },
      { FAKE_ARGS: `merge-base --is-ancestor ${fx.B} ${fx.T}`, FAKE_OUT: '' },
    ]
    for (const c of cases) {
      const r = runStep(fx, VERIFY, { PATH, ...c })
      assert.equal(r.status, 2, `${c.FAKE_ARGS} exited 128 with the expected stdout\n${r.out}`)
      assert.equal(readFileSync(fx.env.GITHUB_ENV, 'utf8'), '', `${c.FAKE_ARGS}: nothing exported`)
    }
    const r = runStep(fx, VERDICT, { PATH, B: fx.B, FAKE_ARGS: `rev-parse --verify ${fx.M}^1`, FAKE_OUT: fx.B })
    assert.equal(r.status, 2, r.out)
    assert.equal(existsSync(join(fx.env.RUNNER_TEMP, 'prod-lines-base')), false)
  } finally { cleanup(fx) }
})
