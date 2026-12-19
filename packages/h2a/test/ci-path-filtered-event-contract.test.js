// Event-contract tests for the four path-filtered companion workflows
// (sota-150 gate, increment C2b): docker.yml, native-namespace-qualification.yml,
// native-recovery.yml and test-muse-m0.yml.
//
// A base edit into main (retarget) or an ambiguous edit targeting main must run
// the same jobs a push of the PR head would run, without an empty push. A
// title/body-only edit, or any edit of a PR that does not target main, must run
// no job and must never join or cancel a ref-keyed concurrency group. Path
// filters, non-edit PR targets, tags, release calls, dispatch and granted
// permissions stay exactly as they were.
//
// GitHub expressions compare strings case-insensitively, so the exact-`main`
// decision lives in a shell step of an `edit-gate` job (values passed by env);
// companion jobs need it, and docker keys its job-level group on its output.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = resolve(HERE, '..', '..', '..', '.github', 'workflows');
const read = (name) => readFileSync(resolve(WORKFLOWS_DIR, name), 'utf8');

const DEFAULT_PR_TYPES = ['opened', 'synchronize', 'reopened'];
const REQUIRED_PR_TYPES = ['opened', 'synchronize', 'reopened', 'edited'];

// Pinned pre-C2b trigger, permission and job inventory: C2b may add the edited
// type, the edit-gate job and job guards only.
const CONTRACT = {
  'docker.yml': {
    paths: ['Dockerfile', 'apps/control-plane/Dockerfile', '.github/workflows/docker.yml'],
    permissions: { contents: 'read', packages: 'write' },
    otherTriggers: { push: { tags: ['v*.*.*'] }, workflow_dispatch: null },
    prJobs: ['edit-gate', 'build-and-smoke'],
    gateJobs: ['edit-gate'],
    jobs: ['edit-gate', 'build-and-smoke', 'build-and-push'],
    refGroup: true,
  },
  'native-namespace-qualification.yml': {
    paths: [
      'packages/h2a-runtime/src/native-terminal/**',
      'packages/h2a-runtime/qualification/**',
      'packages/h2a-runtime/src/proc-identity*',
      'packages/h2a-runtime/src/registry.ts',
      'packages/h2a/test/helpers/native-isolation.js',
      'packages/h2a/test/helpers/native-isolation-core.js',
      'scripts/run-namespace-qualification.mjs',
      'scripts/test-host-qualification.mjs',
      '.github/workflows/native-namespace-qualification.yml',
    ],
    permissions: { contents: 'read' },
    otherTriggers: { workflow_dispatch: null },
    prJobs: ['edit-gate', 'native-namespaces'],
    gateJobs: ['edit-gate'],
    jobs: ['edit-gate', 'native-namespaces'],
  },
  'native-recovery.yml': {
    paths: [
      'packages/h2a-runtime/src/native-terminal/**',
      'packages/h2a/test/*startup*',
      'packages/h2a/test/native-host-crash-recovery.test.js',
      'packages/h2a/test/helpers/restart-lab.js',
      'scripts/owner-lab/**',
      '.github/workflows/native-recovery.yml',
    ],
    permissions: { contents: 'read' },
    otherTriggers: {
      workflow_call: { inputs: { ref: { required: true, type: 'string' } } },
      workflow_dispatch: null,
    },
    prJobs: ['edit-gate', 'startup-matrix', 'effective-cgroups'],
    gateJobs: ['edit-gate'],
    jobs: ['edit-gate', 'startup-matrix', 'effective-cgroups'],
  },
  'test-muse-m0.yml': {
    paths: ['packages/h2a/test/muse-m0/**', '.github/workflows/test-muse-m0.yml', 'scripts/test-sandbox*.mjs'],
    permissions: { contents: 'read' },
    otherTriggers: { workflow_dispatch: null },
    prJobs: ['edit-gate', 'offline'],
    gateJobs: ['edit-gate'],
    jobs: ['edit-gate', 'offline'],
  },
};

// Minimal GitHub Actions expression evaluator: literals, context lookup, !, ==,
// !=, &&, ||, grouping, format(), startsWith(), always()/success().
const truthy = (v) => v !== false && v !== null && v !== undefined && v !== 0 && v !== '' && !Number.isNaN(v);
function ghaEqual(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function tokenize(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'") {
      let str = '';
      i++;
      while (i < input.length) {
        if (input[i] === "'" && input[i + 1] === "'") { str += "'"; i += 2; continue; }
        if (input[i] === "'") { i++; break; }
        str += input[i++];
      }
      tokens.push({ type: 'string', value: str });
      continue;
    }
    const two = input.slice(i, i + 2);
    if (['&&', '||', '==', '!='].includes(two)) { tokens.push({ type: 'op', value: two }); i += 2; continue; }
    if ('!(),.'.includes(ch)) { tokens.push({ type: ch, value: ch }); i++; continue; }
    if (/[0-9]/.test(ch)) {
      let num = '';
      while (i < input.length && /[0-9.]/.test(input[i])) num += input[i++];
      tokens.push({ type: 'number', value: Number(num) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = '';
      while (i < input.length && /[A-Za-z0-9_-]/.test(input[i])) ident += input[i++];
      tokens.push({ type: 'ident', value: ident });
      continue;
    }
    throw new Error(`Unsupported token at ${i}: ${input.slice(i, i + 20)}`);
  }
  return tokens;
}

function evaluate(expr, contexts) {
  const tokens = tokenize(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = (type) => {
    const tok = tokens[pos++];
    if (type && (!tok || tok.type !== type)) throw new Error(`Expected ${type} in ${expr}`);
    return tok;
  };
  const isOp = (v) => peek()?.type === 'op' && peek().value === v;
  function or() {
    let left = and();
    while (isOp('||')) { consume(); const right = and(); left = truthy(left) ? left : right; }
    return left;
  }
  function and() {
    let left = eq();
    while (isOp('&&')) { consume(); const right = eq(); left = truthy(left) ? right : left; }
    return left;
  }
  function eq() {
    let left = unary();
    while (isOp('==') || isOp('!=')) {
      const op = consume().value;
      const right = unary();
      left = op === '==' ? ghaEqual(left, right) : !ghaEqual(left, right);
    }
    return left;
  }
  function unary() {
    if (peek()?.type === '!') { consume(); return !truthy(unary()); }
    return primary();
  }
  function primary() {
    const tok = consume();
    if (!tok) throw new Error(`Unexpected end of ${expr}`);
    if (tok.type === '(') { const v = or(); consume(')'); return v; }
    if (tok.type === 'string' || tok.type === 'number') return tok.value;
    if (tok.type !== 'ident') throw new Error(`Unexpected ${tok.type} in ${expr}`);
    if (tok.value === 'true') return true;
    if (tok.value === 'false') return false;
    if (tok.value === 'null') return null;
    if (peek()?.type === '(') {
      consume('(');
      const args = [];
      if (peek()?.type !== ')') {
        args.push(or());
        while (peek()?.type === ',') { consume(','); args.push(or()); }
      }
      consume(')');
      const fn = tok.value.toLowerCase();
      if (fn === 'format') {
        const [template, ...rest] = args;
        return String(template).replace(/\{(\d+)\}/g, (_, n) => (rest[Number(n)] ?? '').toString());
      }
      if (fn === 'startswith') return String(args[0] ?? '').toLowerCase().startsWith(String(args[1] ?? '').toLowerCase());
      if (fn === 'always' || fn === 'success') return true;
      throw new Error(`Unsupported function ${tok.value}`);
    }
    let cur = Object.hasOwn(contexts, tok.value) ? contexts[tok.value] : null;
    while (peek()?.type === '.') {
      consume('.');
      const prop = consume('ident').value;
      cur = cur && typeof cur === 'object' && Object.hasOwn(cur, prop) ? cur[prop] : null;
    }
    return cur;
  }
  const result = or();
  assert.equal(pos, tokens.length, `Trailing tokens in ${expr}`);
  return result;
}

function field(raw, contexts) {
  if (typeof raw !== 'string') return raw;
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(raw.trim());
  if (whole && !whole[1].includes('${{')) return evaluate(whole[1], contexts);
  return raw.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner) => (evaluate(inner, contexts) ?? '').toString());
}

const jobEnabled = (job, contexts) =>
  job.if === undefined || truthy(field(String(job.if).includes('${{') ? job.if : `\${{ ${job.if} }}`, contexts));

// Runs the id'd shell steps of a job that declares outputs (the edit gate),
// exactly as bash would, with env values rendered from expressions.
const SCRATCH = mkdtempSync(join(tmpdir(), 'c2b-gate-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function jobOutputs(job, contexts) {
  if (!job.outputs) return {};
  const steps = {};
  for (const step of job.steps ?? []) {
    if (!step.id || typeof step.run !== 'string') continue;
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, String(field(v, contexts) ?? '')]));
    const outFile = join(SCRATCH, 'GITHUB_OUTPUT');
    writeFileSync(outFile, '');
    const out = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run],
      { env: { ...env, PATH: process.env.PATH, GITHUB_OUTPUT: outFile }, encoding: 'utf8' });
    assert.equal(out.status, 0, `step ${step.id} failed: ${out.stderr}`);
    const outputs = Object.fromEntries(readFileSync(outFile, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    steps[step.id] = { outputs };
  }
  return Object.fromEntries(Object.entries(job.outputs).map(([k, v]) => [k, String(field(v, { ...contexts, steps }) ?? '')]));
}

// Paths filters are not simulated here: every PR fixture is a PR whose diff
// matches the filter, and the filter list itself is pinned above.
function triggered(workflow, github) {
  const on = workflow.on ?? {};
  if (github.event_name !== 'pull_request') return true;
  const pr = on.pull_request;
  if (!pr) return false;
  const types = Array.isArray(pr.types) ? pr.types : DEFAULT_PR_TYPES;
  if (!types.includes(github.event.action)) return false;
  return !Array.isArray(pr.branches) || pr.branches.includes(github.event.pull_request.base.ref);
}

// Returns the ran job ids and the needs context, or null if not triggered.
function simulate(workflow, github) {
  if (!triggered(workflow, github)) return null;
  const needs = {};
  const ran = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const deps = [job.needs ?? []].flat();
    const ctx = { github, inputs: {}, needs: Object.fromEntries(deps.map((d) => [d, needs[d]])) };
    if (deps.every((d) => needs[d]?.result === 'success') && jobEnabled(job, ctx)) {
      needs[id] = { result: 'success', outputs: jobOutputs(job, ctx) };
      ran.push(id);
    } else needs[id] = { result: 'skipped', outputs: {} };
  }
  return { ran, needs };
}
const scheduled = (workflow, github) => simulate(workflow, github)?.ran ?? null;

function pr({ action = 'opened', baseRef = 'main', changes, number = 1148, runId = '50423800875' } = {}) {
  const event = { action, pull_request: { number, base: { ref: baseRef, sha: '1'.repeat(40) }, head: { sha: 'a'.repeat(40) } } };
  if (changes !== undefined) event.changes = changes;
  return { event_name: 'pull_request', ref: `refs/pull/${number}/merge`, run_id: runId, sha: 'c'.repeat(40), event };
}

const RETARGET = { base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: '2'.repeat(40) } } };
const QUALIFYING = [
  ['opened to main', pr()],
  ['reopened to main', pr({ action: 'reopened' })],
  ['synchronize to main', pr({ action: 'synchronize' })],
  ['opened to a feature base (unchanged non-edit target)', pr({ baseRef: 'feat/parent' })],
  ['synchronize to a feature base (unchanged non-edit target)', pr({ action: 'synchronize', baseRef: 'feat/parent' })],
  ['edited base into main, unchanged head', pr({ action: 'edited', changes: RETARGET })],
  ['edited base+title into main', pr({ action: 'edited', changes: { ...RETARGET, title: { from: 'old' } } })],
  ['edited base+body into main', pr({ action: 'edited', changes: { ...RETARGET, body: { from: 'old' } } })],
  ['ambiguous edit to main (no changes)', pr({ action: 'edited' })],
  ['ambiguous edit to main (empty changes)', pr({ action: 'edited', changes: {} })],
  ['ambiguous edit to main (unknown key)', pr({ action: 'edited', changes: { other: { from: 'x' } } })],
];
const NONQUALIFYING = [
  ['title-only edit to main', pr({ action: 'edited', changes: { title: { from: 'old' } }, runId: '7001' })],
  ['body-only edit to main', pr({ action: 'edited', changes: { body: { from: null } }, runId: '7002' })],
  ['title+body edit to main', pr({ action: 'edited', changes: { title: { from: 'a' }, body: { from: 'b' } }, runId: '7003' })],
  ['title edit on a feature base', pr({ action: 'edited', baseRef: 'feat/parent', changes: { title: { from: 'a' } }, runId: '7004' })],
  ['ambiguous edit on a feature base', pr({ action: 'edited', baseRef: 'feat/parent', runId: '7005' })],
  ['edited away from main', pr({ action: 'edited', baseRef: 'feat/other', changes: { base: { ref: { from: 'main' } } }, runId: '7006' })],
  // Expressions would treat MAIN as main; the base guard must be exact.
  ['retarget to MAIN (distinct base, case only)', pr({ action: 'edited', baseRef: 'MAIN', changes: RETARGET, runId: '7007' })],
  ['ambiguous edit on MAIN', pr({ action: 'edited', baseRef: 'MAIN', runId: '7008' })],
];

function assertC2bContract(name, source) {
  const spec = CONTRACT[name];
  const wf = YAML.parse(source);
  const on = wf.on ?? {};
  assert.equal(on.pull_request_target, undefined, `${name}: pull_request_target is forbidden`);
  assert.deepEqual(Object.keys(on).sort(), ['pull_request', ...Object.keys(spec.otherTriggers)].sort(), `${name}: triggers`);
  for (const [key, value] of Object.entries(spec.otherTriggers)) assert.deepEqual(on[key], value, `${name}: ${key} preserved`);
  assert.deepEqual(on.pull_request, { types: REQUIRED_PR_TYPES, paths: spec.paths },
    `${name}: pull_request adds edited, keeps its path filter and no branch filter`);
  assert.deepEqual(wf.permissions, spec.permissions, `${name}: granted permissions preserved`);
  assert.deepEqual(Object.keys(wf.jobs), spec.jobs, `${name}: job inventory preserved`);
  for (const [id, job] of Object.entries(wf.jobs)) {
    assert.ok(job.permissions === undefined || (id === 'edit-gate' && Object.keys(job.permissions).length === 0), `${name}/${id}: no escalation`);
  }

  for (const [label, github] of QUALIFYING) {
    assert.deepEqual(scheduled(wf, github), spec.prJobs, `${name} ${label}: runs the PR jobs`);
  }
  for (const [label, github] of NONQUALIFYING) {
    const jobs = scheduled(wf, github);
    assert.ok(jobs === null || jobs.every((id) => spec.gateJobs.includes(id)), `${name} ${label}: runs no companion job (got ${jobs})`);
  }

  if (spec.refGroup) {
    assert.equal(wf.concurrency, undefined, `${name}: no workflow-level group (it cannot see the exact gate)`);
    const at = (job, github) => ({ github, needs: Object.fromEntries([wf.jobs[job].needs ?? []].flat().map((d) => [d, simulate(wf, github).needs[d]])) });
    const group = (github, job = 'build-and-smoke') => field(wf.jobs[job].concurrency.group, at(job, github));
    const cancel = (github, job = 'build-and-smoke') => truthy(field(String(wf.jobs[job].concurrency['cancel-in-progress']), at(job, github)));
    for (const [label, github] of QUALIFYING) {
      assert.equal(group(github), `docker-${github.ref}`, `${name} ${label}: ref group preserved`);
      assert.equal(cancel(github), true, `${name} ${label}: supersedes obsolete runs`);
    }
    for (const [label, github] of NONQUALIFYING) {
      assert.equal(group(github), `docker-run-${github.run_id}`, `${name} ${label}: isolated run-ID group`);
      assert.equal(cancel(github), false, `${name} ${label}: never cancels`);
    }
    const tag = { event_name: 'push', ref: 'refs/tags/v1.2.3', run_id: '8001', event: {} };
    assert.equal(group(tag, 'build-and-push'), 'docker-refs/tags/v1.2.3');
    assert.equal(cancel(tag, 'build-and-push'), true);
    assert.deepEqual(scheduled(wf, tag), ['build-and-push'], 'tag push still builds and pushes only');
    const dispatch = { event_name: 'workflow_dispatch', ref: 'refs/heads/main', run_id: '8002', event: {} };
    assert.equal(group(dispatch, 'build-and-push'), 'docker-refs/heads/main');
  } else {
    assert.equal(wf.concurrency, undefined, `${name}: no cancellation group to share with edits`);
    for (const event_name of ['workflow_dispatch', 'push']) {
      // push models a workflow_call from release.yml on a tag push.
      const github = { event_name, ref: 'refs/tags/v1.2.3', run_id: '8003', event: {} };
      assert.deepEqual(scheduled(wf, github), spec.jobs, `${name}: ${event_name} keeps every job`);
    }
  }
}

for (const name of Object.keys(CONTRACT)) {
  test(`C2b: ${name} qualifies retargets into main and isolates metadata edits`, () => {
    assertC2bContract(name, read(name));
  });
}

test('C2b negative controls: each loosening or tightening of the event contract fails', () => {
  const guard = "    if: needs.edit-gate.outputs.run == 'true'\n";
  const mutations = [
    ['docker.yml', 'drop edited type', (s) => s.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]')],
    ['test-muse-m0.yml', 'drop edited type', (s) => s.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]')],
    ['native-namespace-qualification.yml', 'add a main branch filter', (s) => s.replace('  pull_request:\n', '  pull_request:\n    branches: [main]\n')],
    ['native-recovery.yml', 'drop a path', (s) => s.replace("      - 'scripts/owner-lab/**'\n", '')],
    ['native-recovery.yml', 'unguard effective-cgroups', (s) => s.replace(/(effective-cgroups:\n {4}needs: edit-gate\n) {4}if: .*\n/, '$1')],
    ['native-namespace-qualification.yml', 'unguard the job', (s) => s.replace(guard, '\n')],
    ['test-muse-m0.yml', 'unguard the job', (s) => s.replace(guard, '\n')],
    ['docker.yml', 'treat base+title edits as metadata', (s) => s.replace('[ "$HAS_BASE" != true ] && ', '')],
    ['docker.yml', 'treat ambiguous edits as metadata', (s) => s.replace(' && [ "$HAS_META" = true ]', '')],
    ['native-recovery.yml', 'qualify edits away from main', (s) => s.replace('[ "$BASE" != main ] || ', '')],
    ['test-muse-m0.yml', 'compare the base case-insensitively', (s) => s.replace('[ "$BASE" != main ]', '[ "${BASE,,}" != main ]')],
    ['docker.yml', 'guard in an expression again', (s) => s.replace("if: needs.edit-gate.outputs.run == 'true'", "if: github.event.pull_request.base.ref == 'main'")],
    ['docker.yml', 'cancel on every event', (s) => s.replace(/cancel-in-progress: \$\{\{.*\n/, 'cancel-in-progress: true\n')],
    ['docker.yml', 'static ref group', (s) => s.replace(/group: docker-\$\{\{ needs.*\n/, 'group: docker-${{ github.ref }}\n')],
    ['docker.yml', 'escalate permissions', (s) => s.replace('  packages: write', '  packages: write\n  pull-requests: write')],
    ['docker.yml', 'switch to pull_request_target', (s) => s.replace('  pull_request:\n', '  pull_request_target:\n')],
  ];
  for (const [name, label, mutate] of mutations) {
    const source = read(name);
    const mutated = mutate(source);
    assert.notEqual(mutated, source, `negative control "${name}: ${label}" must mutate the workflow`);
    assert.throws(() => assertC2bContract(name, mutated), `negative control "${name}: ${label}" must fail`);
  }
});
