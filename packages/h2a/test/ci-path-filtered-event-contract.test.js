// Event-contract tests for the four path-filtered companion workflows
// (sota-150 gate, increment C2b, design r2 §§1/5 as amended by r4): docker.yml,
// native-namespace-qualification.yml, native-recovery.yml and test-muse-m0.yml.
//
// A base edit into main (retarget) or an ambiguous edit targeting exactly
// `main` runs the jobs a push of the PR head would run. A title/body-only edit
// (META), or any edit whose base is not exactly `main` (`MAIN`, `Main`, a
// feature base), runs no companion job. GitHub expressions compare strings
// case-insensitively, so the decision lives in the shell step of an `edit-gate`
// job on env-passed values, with an exact action allowlist; on PRs it fails
// closed (exit 2) on a missing identity or an unknown action (`EDITED`).
//
// Supersession (r4): every PR run is isolated at workflow entry in
// `${{ github.workflow }}-run-${{ github.run_id }}` without cancellation, no job
// carries a group, and docker keeps its original ref group with cancellation for
// non-PR events only. Ungrouped workflows stay ungrouped. The newest qualifying
// event is chosen by the r2 conductor; this file replays a reference model of it
// on the workflows' real gate outputs (hosted replay is a source-gap).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS_DIR = resolve(HERE, '..', '..', '..', '.github', 'workflows');
const read = (name) => readFileSync(resolve(WORKFLOWS_DIR, name), 'utf8');

const DEFAULT_PR_TYPES = ['opened', 'synchronize', 'reopened'];
const REQUIRED_PR_TYPES = ['opened', 'synchronize', 'reopened', 'edited'];

// Pinned pre-C2b triggers, permissions and jobs, plus one path hit and one
// path miss per workflow. C2b may add the edited type, the edit-gate job, job
// guards and docker's PR isolation only.
const CONTRACT = {
  'docker.yml': {
    paths: ['Dockerfile', 'apps/control-plane/Dockerfile', '.github/workflows/docker.yml'],
    hit: 'apps/control-plane/Dockerfile',
    miss: 'apps/control-plane/src/Dockerfile.md',
    permissions: { contents: 'read', packages: 'write' },
    otherTriggers: { push: { tags: ['v*.*.*'] }, workflow_dispatch: null },
    prJobs: ['edit-gate', 'build-and-smoke'],
    jobs: ['edit-gate', 'build-and-smoke', 'build-and-push'],
    refGroup: 'docker',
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
    hit: 'packages/h2a-runtime/src/proc-identity-linux.ts',
    miss: 'packages/h2a-runtime/src/registry.test.ts',
    permissions: { contents: 'read' },
    otherTriggers: { workflow_dispatch: null },
    prJobs: ['edit-gate', 'native-namespaces'],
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
    hit: 'scripts/owner-lab/fixtures/lab.sh',
    miss: 'packages/h2a/test/helpers/startup.js',
    permissions: { contents: 'read' },
    otherTriggers: {
      workflow_call: { inputs: { ref: { required: true, type: 'string' } } },
      workflow_dispatch: null,
    },
    prJobs: ['edit-gate', 'startup-matrix', 'effective-cgroups'],
    jobs: ['edit-gate', 'startup-matrix', 'effective-cgroups'],
    releaseCaller: true,
  },
  'test-muse-m0.yml': {
    paths: ['packages/h2a/test/muse-m0/**', '.github/workflows/test-muse-m0.yml', 'scripts/test-sandbox*.mjs'],
    hit: 'scripts/test-sandbox-linux.mjs',
    miss: 'scripts/test-sandbox.sh',
    permissions: { contents: 'read' },
    otherTriggers: { workflow_dispatch: null },
    prJobs: ['edit-gate', 'offline'],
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

// Runs the id'd shell steps of a job that declares outputs (the edit gate) in
// bash, with env values rendered from expressions in their original casing.
const SCRATCH = mkdtempSync(join(tmpdir(), 'c2b-gate-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function runShell(script, env) {
  const outFile = join(SCRATCH, 'GITHUB_OUTPUT');
  writeFileSync(outFile, '');
  const out = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script],
    { cwd: resolve(HERE, '..', '..', '..'), env: { ...env, PATH: process.env.PATH, GITHUB_OUTPUT: outFile }, encoding: 'utf8' });
  const outputs = Object.fromEntries(readFileSync(outFile, 'utf8').split('\n').filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: out.status, outputs };
}
function runJob(job, contexts) {
  const steps = {};
  for (const step of job.steps ?? []) {
    if (!step.id || typeof step.run !== 'string') continue;
    const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, String(field(v, contexts) ?? '')]));
    const out = runShell(step.run, env);
    if (out.status !== 0) return { result: 'failure', outputs: {}, status: out.status };
    steps[step.id] = { outputs: out.outputs };
  }
  const outputs = Object.fromEntries(Object.entries(job.outputs ?? {}).map(([k, v]) => [k, String(field(v, { ...contexts, steps }) ?? '')]));
  return { result: 'success', outputs };
}

// Hosted filter casing is a source-gap, so activity types and branches are
// matched case-insensitively here (a false trigger must still not qualify).
const fold = (list, v) => list.some((x) => typeof v === 'string' && x.toLowerCase() === v.toLowerCase());
function triggered(workflow, github) {
  const on = workflow.on ?? {};
  if (github.event_name !== 'pull_request') return true;
  const pr = on.pull_request;
  if (!pr) return false;
  if (!fold(Array.isArray(pr.types) ? pr.types : DEFAULT_PR_TYPES, github.event.action)) return false;
  if (Array.isArray(pr.branches) && !fold(pr.branches, github.event.pull_request.base.ref)) return false;
  return !Array.isArray(pr.paths) || github.files.some((f) => pr.paths.some((p) => matchesGlob(f, p)));
}

// Returns the ran job ids and the needs context, or null if not triggered.
function simulate(workflow, input) {
  const github = { ...input, workflow: workflow.name };
  if (!triggered(workflow, github)) return null;
  const needs = {};
  const ran = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const deps = [job.needs ?? []].flat();
    const ctx = { github, inputs: github.inputs ?? {}, needs: Object.fromEntries(deps.map((d) => [d, needs[d]])) };
    const depsOk = String(job.if ?? '').includes('always()') || deps.every((d) => needs[d]?.result === 'success');
    if (depsOk && jobEnabled(job, ctx)) {
      needs[id] = runJob(job, ctx);
      ran.push(id);
    } else needs[id] = { result: 'skipped', outputs: {} };
  }
  return { ran, needs, github };
}
// Companion jobs that would start (the classifier itself is not a companion).
const companions = (workflow, github) => {
  const sim = simulate(workflow, github);
  return sim && sim.ran.filter((id) => id !== 'edit-gate');
};

function pr({ action = 'opened', baseRef = 'main', baseSha = '1'.repeat(40), merge = 'c'.repeat(40), changes, number = 1148, runId = '50423800875', runNumber, files } = {}) {
  const event = { action, pull_request: { number, base: { ref: baseRef, sha: baseSha }, head: { sha: 'a'.repeat(40) } } };
  if (changes !== undefined) event.changes = changes;
  return { event_name: 'pull_request', ref: `refs/pull/${number}/merge`, run_id: runId, run_attempt: 1, run_number: runNumber ?? Number(runId.slice(-4)), sha: merge, event, files };
}

const RETARGET = { base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: '2'.repeat(40) } } };
const FROM_MAIN = { base: { ref: { from: 'main' }, sha: { from: '2'.repeat(40) } } };
const QUALIFYING = [
  ['opened to main', pr()],
  ['reopened to main', pr({ action: 'reopened' })],
  ['synchronize to main', pr({ action: 'synchronize' })],
  ['opened to a feature base (unchanged non-edit target)', pr({ baseRef: 'feat/parent' })],
  ['synchronize to a feature base (unchanged non-edit target)', pr({ action: 'synchronize', baseRef: 'feat/parent' })],
  ['edited base into main, unchanged head', pr({ action: 'edited', changes: RETARGET })],
  ['edited base+title into main', pr({ action: 'edited', changes: { ...RETARGET, title: { from: 'old' } } })],
  ['edited base+body into main', pr({ action: 'edited', changes: { ...RETARGET, body: { from: 'old' } } })],
  ['retarget MAIN -> main plus title', pr({ action: 'edited', changes: { base: { ref: { from: 'MAIN' } }, title: { from: 'old' } } })],
  ['ambiguous edit to main (no changes)', pr({ action: 'edited' })],
  ['ambiguous edit to main (empty changes)', pr({ action: 'edited', changes: {} })],
  ['ambiguous edit to main (unknown key)', pr({ action: 'edited', changes: { other: { from: 'x' } } })],
];
// The gate succeeds with run=false: only the classifier starts.
const NONQUALIFYING = [
  ['title-only edit to main', pr({ action: 'edited', changes: { title: { from: 'old' } }, runId: '7001' })],
  ['body-only edit to main', pr({ action: 'edited', changes: { body: { from: null } }, runId: '7002' })],
  ['title+body edit to main', pr({ action: 'edited', changes: { title: { from: 'a' }, body: { from: 'b' } }, runId: '7003' })],
  ['title edit on a feature base', pr({ action: 'edited', baseRef: 'feat/parent', changes: { title: { from: 'a' } }, runId: '7004' })],
  ['ambiguous edit on a feature base', pr({ action: 'edited', baseRef: 'feat/parent', runId: '7005' })],
  ['edited away from main', pr({ action: 'edited', baseRef: 'feat/other', changes: FROM_MAIN, runId: '7006' })],
  ['retarget to MAIN', pr({ action: 'edited', baseRef: 'MAIN', changes: RETARGET, runId: '7007' })],
  ['ambiguous edit on MAIN', pr({ action: 'edited', baseRef: 'MAIN', runId: '7008' })],
  ['retarget to Main', pr({ action: 'edited', baseRef: 'Main', changes: FROM_MAIN, runId: '7009' })],
  ['ambiguous edit on Main', pr({ action: 'edited', baseRef: 'Main', runId: '7010' })],
];
// The gate exits 2 (fail closed): no companion job, even under a folded trigger.
const FAIL_CLOSED = [
  ['EDITED retarget into main', pr({ action: 'EDITED', changes: RETARGET, runId: '7101' })],
  ['Edited ambiguous edit on main', pr({ action: 'Edited', runId: '7102' })],
  ['OPENED to main', pr({ action: 'OPENED', runId: '7103' })],
  ['opened with a missing base', pr({ baseRef: '', runId: '7104' })],
];

const gateStep = (wf) => wf.jobs['edit-gate'].steps.find((s) => s.id === 'gate');
// Direct guard cases (env as GitHub would pass it, original casing).
const GUARD = [
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'main', HAS_BASE: 'true', HAS_META: 'false' }, 0, 'true'],
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'main', HAS_BASE: 'true', HAS_META: 'true' }, 0, 'true'],
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'main', HAS_BASE: 'false', HAS_META: 'false' }, 0, 'true'],
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'main', HAS_BASE: 'false', HAS_META: 'true' }, 0, 'false'],
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'MAIN', HAS_BASE: 'true', HAS_META: 'false' }, 0, 'false'],
  [{ EVENT: 'pull_request', ACTION: 'edited', BASE: 'Main', HAS_BASE: 'false', HAS_META: 'false' }, 0, 'false'],
  [{ EVENT: 'pull_request', ACTION: 'synchronize', BASE: 'feat/parent', HAS_BASE: 'false', HAS_META: 'false' }, 0, 'true'],
  [{ EVENT: 'pull_request', ACTION: 'EDITED', BASE: 'main', HAS_BASE: 'true', HAS_META: 'false' }, 2],
  [{ EVENT: 'pull_request', ACTION: 'labeled', BASE: 'main', HAS_BASE: 'false', HAS_META: 'false' }, 2],
  [{ EVENT: 'pull_request', ACTION: '', BASE: 'main', HAS_BASE: 'false', HAS_META: 'false' }, 2],
  [{ EVENT: 'pull_request', ACTION: 'opened', BASE: '', HAS_BASE: 'false', HAS_META: 'false' }, 2],
  [{ EVENT: '', ACTION: '', BASE: '', HAS_BASE: 'false', HAS_META: 'false' }, 2],
  [{ EVENT: 'push', ACTION: '', BASE: '', HAS_BASE: 'false', HAS_META: 'false' }, 0, 'true'],
  [{ EVENT: 'workflow_dispatch', ACTION: '', BASE: '', HAS_BASE: 'false', HAS_META: 'false' }, 0, 'true'],
];

// Concurrency keys a run acquires: its workflow group at entry, then any job
// group once that job is admitted (after its needs complete).
function acquisitions(wf, github) {
  const sim = simulate(wf, github);
  const out = [];
  const key = (c, ctx) => c && { group: String(field(c.group, ctx)), cancel: truthy(field(String(c['cancel-in-progress'] ?? false), ctx)) };
  if (wf.concurrency) out.push({ phase: 'entry', ...key(wf.concurrency, { github: sim.github }) });
  for (const id of sim?.ran ?? []) {
    const job = wf.jobs[id];
    const ctx = { github: sim.github, needs: Object.fromEntries([job.needs ?? []].flat().map((d) => [d, sim.needs[d]])) };
    if (job.concurrency) out.push({ phase: id, ...key(job.concurrency, ctx) });
  }
  return out;
}
// GitHub concurrency, with the holder state explicit: an arrival in a group
// evicts a pending holder even without cancellation, cancels a running holder
// under cancel-in-progress, and otherwise waits behind it (no loss).
function contend(steps, state) {
  const held = new Map();
  const lost = [];
  for (const { run, group, cancel } of steps) {
    const prev = held.get(group);
    if (prev && prev !== run && (state === 'pending' || cancel)) lost.push({ run: prev, by: run, group, state });
    if (!prev || prev === run || state === 'pending' || cancel) held.set(group, run);
  }
  return lost;
}

// Reference model of the r2 conductor (r4): per PR, select the last applicable
// event first, by its payload alone: a non-edit event, or an edit that changes
// the base or is ambiguous. META leaves the selection unchanged; retries (same
// run ID) are not events and only rebind the attempt. Then check that event's
// own evidence: a selection whose base is not exactly `main` is ineligible
// (null); missing, pending, failed or stale (another merge SHA) evidence holds,
// even if an older event is green. Run numbers that disagree with event order
// hold. Eligibility binds run ID, attempt, base SHA, H and merge M.
function eligible(wf, history) {
  let pick = null;
  const seen = new Map();
  let last = -Infinity;
  for (const g of history) {
    const prior = seen.get(g.run_id);
    if (prior) { if (pick === prior.g) pick = prior.g = { ...prior.g, ...g }; continue; }
    if (g.run_number <= last) return 'hold';
    last = g.run_number;
    const c = g.event.changes;
    const meta = g.event.action === 'edited' && !c?.base && Boolean(c?.title || c?.body);
    seen.set(g.run_id, { g });
    if (!meta) pick = g;
  }
  if (!pick) return null;
  if (pick.event.pull_request.base.ref !== 'main') return null;
  if (pick.evidence === 'missing' || pick.evidence === 'pending') return 'hold';
  if ((pick.evidenceSha ?? pick.sha) !== pick.sha) return 'hold';
  const gate = simulate(wf, pick)?.needs['edit-gate'];
  if (pick.evidence === 'failure' || gate?.result !== 'success' || gate.outputs.run !== 'true') return 'hold';
  return { run_id: pick.run_id, run_attempt: pick.run_attempt, base: pick.event.pull_request.base.sha, head: pick.event.pull_request.head.sha, merge: pick.sha };
}

// Docker replay (r4): a feature-base open, then a retarget into main at the same
// H with distinct base and merge SHAs. Pending and running replays, in order and
// with the older gate completing last; then conductor eligibility.
function assertReplay(name, wf, withFiles) {
  const H = 'a'.repeat(40);
  const feature = withFiles(pr({ baseRef: 'feat/parent', baseSha: '3'.repeat(40), merge: 'e'.repeat(40), runId: '9001' }));
  const retarget = withFiles(pr({ action: 'edited', changes: RETARGET, baseSha: '1'.repeat(40), merge: 'f'.repeat(40), runId: '9002' }));
  const M = { run_id: '9002', run_attempt: 1, base: '1'.repeat(40), head: H, merge: 'f'.repeat(40) };
  const tagged = (g) => acquisitions(wf, g).map((a) => ({ run: g.run_id, ...a }));
  const [a, b] = [tagged(feature), tagged(retarget)];
  const late = (xs) => xs.filter((x) => x.phase !== 'entry');
  const entry = (xs) => xs.filter((x) => x.phase === 'entry');
  const replays = ['pending', 'running'].flatMap((state) => [['in order', [...a, ...b]], ['older gate last', [...entry(a), ...entry(b), ...late(b), ...late(a)]]]
    .map(([label, order]) => [`${label}, newer ${state}`, contend(order, state)]));
  for (const [label, lost] of replays) assert.deepEqual(lost.filter((l) => l.run === '9002'), [], `${name} ${label}: run 9002 is neither evicted nor cancelled`);
  for (const [label, lost] of replays) assert.deepEqual(lost, [], `${name} ${label}: no eviction or cancellation`);
  const meta = withFiles(pr({ action: 'edited', changes: { title: { from: 'x' } }, merge: 'f'.repeat(40), runId: '9003' }));
  const away = withFiles(pr({ action: 'edited', baseRef: 'feat/other', changes: FROM_MAIN, baseSha: '4'.repeat(40), merge: '5'.repeat(40), runId: '9004' }));
  const sync = withFiles(pr({ action: 'synchronize', merge: '6'.repeat(40), runId: '9005' }));
  assert.notEqual(feature.sha, retarget.sha, 'distinct synthetic merge SHAs');
  assert.deepEqual(eligible(wf, [feature, retarget]), M, `${name}: only the new merge M of run 9002 is eligible`);
  assert.deepEqual(eligible(wf, [feature, retarget, meta]), M, `${name}: META keeps M`);
  assert.deepEqual(eligible(wf, [feature, retarget, { ...feature, run_attempt: 2 }]), M, `${name}: retrying the old run does not advance it`);
  assert.deepEqual(eligible(wf, [feature, retarget, { ...retarget, run_attempt: 2 }]), { ...M, run_attempt: 2 }, `${name}: a retry of M rebinds its attempt`);
  assert.equal(eligible(wf, [feature, retarget, { ...retarget, run_attempt: 2, evidence: 'pending' }]), 'hold', `${name}: a pending retry of M holds`);
  assert.equal(eligible(wf, [feature, retarget, meta, away]), null, `${name}: leaving main clears eligibility`);
  assert.equal(eligible(wf, [retarget, { ...feature, run_number: 9006 }]), null, `${name}: a feature-base event clears it`);
  assert.equal(eligible(wf, [feature, { ...retarget, run_number: 9000 }]), 'hold', `${name}: run numbers out of order hold`);
  assert.equal(eligible(wf, [feature, { ...retarget, evidence: 'pending' }]), 'hold', `${name}: pending evidence for M holds`);
  assert.equal(eligible(wf, [feature, { ...retarget, evidence: 'missing' }]), 'hold', `${name}: missing evidence for M holds`);
  assert.equal(eligible(wf, [feature, { ...retarget, evidenceSha: feature.sha }]), 'hold', `${name}: stale evidence from the old merge holds`);
  for (const evidence of ['failure', 'pending', 'missing']) {
    assert.equal(eligible(wf, [feature, retarget, { ...sync, evidence }]), 'hold', `${name}: ${evidence} newer event holds, no fallback to the older green M`);
  }
  assert.deepEqual(eligible(wf, [feature, retarget, sync]), { ...M, run_id: '9005', merge: '6'.repeat(40) }, `${name}: a green newer event replaces M`);
}

function assertReleaseCaller(source = read('release.yml')) {
  const release = YAML.parse(source);
  assert.deepEqual(release.jobs['native-recovery'], {
    needs: 'resolve-release-sha',
    uses: './.github/workflows/native-recovery.yml',
    with: { ref: '${{ needs.resolve-release-sha.outputs.release-sha }}' },
  }, 'release.yml calls native recovery with the resolved release SHA');
}

function assertC2bContract(name, source) {
  const spec = CONTRACT[name];
  const wf = YAML.parse(source);
  const withFiles = (github) => ({ ...github, files: github.files ?? [spec.hit] });

  // Behavior first.
  for (const [label, github] of QUALIFYING) {
    assert.deepEqual(simulate(wf, withFiles(github))?.ran, spec.prJobs, `${name} ${label}: runs the PR jobs`);
  }
  for (const [label, github] of NONQUALIFYING) {
    const sim = simulate(wf, withFiles(github));
    assert.deepEqual(sim?.ran, ['edit-gate'], `${name} ${label}: only the classifier runs`);
    assert.equal(sim.needs['edit-gate'].outputs.run, 'false', `${name} ${label}: run=false`);
  }
  for (const [label, github] of FAIL_CLOSED) {
    const sim = simulate(wf, withFiles(github));
    assert.equal(sim?.needs['edit-gate'].result, 'failure', `${name} ${label}: classifier fails closed`);
    assert.deepEqual(companions(wf, withFiles(github)), [], `${name} ${label}: no companion job`);
  }
  for (const [env, status, run] of GUARD) {
    const out = runShell(gateStep(wf).run, env);
    assert.equal(out.status, status, `${name} guard ${JSON.stringify(env)}: exit ${status}`);
    if (status === 0) assert.deepEqual(out.outputs, { run }, `${name} guard ${JSON.stringify(env)}: run=${run}`);
  }
  assert.equal(simulate(wf, pr({ files: [spec.miss] })), null, `${name}: a path miss does not trigger`);
  assert.deepEqual(simulate(wf, pr({ files: [spec.miss, spec.hit] }))?.ran, spec.prJobs, `${name}: any path hit triggers`);

  for (const [label, github] of [['retarget path miss', pr({ action: 'edited', changes: RETARGET, files: [spec.miss] })]]) {
    assert.equal(simulate(wf, github), null, `${name} ${label}: does not trigger`);
  }
  assert.deepEqual(simulate(wf, pr({ action: 'edited', changes: RETARGET, files: [spec.miss, spec.hit] }))?.ran, spec.prJobs, `${name}: a retarget path hit triggers`);

  // Supersession behavior: replay first, then PR isolation at entry.
  if (spec.refGroup) assertReplay(name, wf, withFiles);
  for (const [label, github] of [...QUALIFYING, ...NONQUALIFYING, ...FAIL_CLOSED]) {
    const keys = acquisitions(wf, withFiles(github));
    const want = spec.refGroup ? [{ phase: 'entry', group: `${wf.name}-run-${github.run_id}`, cancel: false }] : [];
    assert.deepEqual(keys, want, `${name} ${label}: PR isolation`);
  }
  if (spec.refGroup) {
    for (const [label, g] of [['tag push', { event_name: 'push', ref: 'refs/tags/v1.2.3', run_id: '8001', event: {} }],
      ['dispatch', { event_name: 'workflow_dispatch', ref: 'refs/heads/main', run_id: '8002', event: {} }]]) {
      assert.deepEqual(acquisitions(wf, g), [{ phase: 'entry', group: `${spec.refGroup}-${g.ref}`, cancel: true }], `${name} ${label}: original ref group`);
    }
    assert.deepEqual(companions(wf, { event_name: 'push', ref: 'refs/tags/v1.2.3', run_id: '8001', event: {} }), ['build-and-push'], 'tag push builds and pushes only');
    assert.deepEqual(companions(wf, { event_name: 'workflow_dispatch', ref: 'refs/tags/v1.2.3', run_id: '8003', event: {} }), ['build-and-push'], 'dispatch on a tag builds and pushes');
    assert.deepEqual(companions(wf, { event_name: 'workflow_dispatch', ref: 'refs/heads/main', run_id: '8002', event: {} }), [], 'dispatch on a branch runs nothing');
    const push = wf.jobs['build-and-push'];
    assert.equal(push.if, "startsWith(github.ref, 'refs/tags/v')");
    const build = push.steps.find((s) => s.name === 'Build and push').with;
    assert.equal(build.tags, '${{ steps.tags.outputs.tags }}');
    assert.equal(build.push, "${{ startsWith(github.ref, 'refs/tags/v') }}");
    assert.equal(build.platforms, 'linux/amd64,linux/arm64');
    const tags = runShell(push.steps.find((s) => s.id === 'tags').run.replace('${{ github.repository }}', 'Example-Org/H2A'), { GITHUB_REF: 'refs/tags/v1.2.3' });
    assert.equal(tags.status, 0, 'docker tags step');
    assert.deepEqual(tags.outputs, { image: 'ghcr.io/example-org/h2a-cli', version: '1.2.3', ref: 'v1.2.3',
      tags: 'ghcr.io/example-org/h2a-cli:1.2.3,ghcr.io/example-org/h2a-cli:latest' }, 'docker tags');
  } else {
    // A workflow_call from release.yml carries the caller's tag-push event.
    const calls = spec.releaseCaller ? [{ event_name: 'push', ref: 'refs/tags/v1.2.3', run_id: '8004', event: {}, inputs: { ref: 'd'.repeat(40) } }] : [];
    for (const github of [{ event_name: 'workflow_dispatch', ref: 'refs/heads/main', run_id: '8003', event: {} }, ...calls]) {
      assert.deepEqual(simulate(wf, github)?.ran, spec.jobs, `${name}: ${github.event_name} keeps every job`);
    }
    if (spec.releaseCaller) assertReleaseCaller();
  }

  // Inventory after behavior.
  for (const [id, job] of Object.entries(wf.jobs)) assert.equal(job.concurrency, undefined, `${name}/${id}: no job group`);
  const on = wf.on ?? {};
  assert.equal(on.pull_request_target, undefined, `${name}: pull_request_target is forbidden`);
  assert.deepEqual(Object.keys(on).sort(), ['pull_request', ...Object.keys(spec.otherTriggers)].sort(), `${name}: triggers`);
  for (const [key, value] of Object.entries(spec.otherTriggers)) assert.deepEqual(on[key], value, `${name}: ${key} preserved`);
  assert.deepEqual(on.pull_request, { types: REQUIRED_PR_TYPES, paths: spec.paths },
    `${name}: pull_request adds edited, keeps its path filter and no branch filter`);
  assert.deepEqual(wf.permissions, spec.permissions, `${name}: granted permissions preserved`);
  assert.deepEqual(Object.keys(wf.jobs), spec.jobs, `${name}: job inventory preserved`);
  const gate = wf.jobs['edit-gate'];
  assert.deepEqual(gate.permissions, {}, `${name}: classifier has no token`);
  assert.equal(gate['timeout-minutes'], 2);
  assert.ok(!gate.steps.some((s) => s.uses), `${name}: classifier has no checkout`);
  assert.ok(!gateStep(wf).run.includes('${{'), `${name}: no payload spliced into shell`);
  for (const [id, job] of Object.entries(wf.jobs)) {
    if (id !== 'edit-gate') assert.equal(job.permissions, undefined, `${name}/${id}: no escalation`);
    if (spec.prJobs.includes(id) && id !== 'edit-gate') {
      assert.match(String(job.if), /needs\.edit-gate\.result == 'success'/, `${name}/${id}: requires classifier success`);
      assert.match(String(job.if), /needs\.edit-gate\.outputs\.run == 'true'/, `${name}/${id}: requires run=true`);
    }
  }
}

for (const name of Object.keys(CONTRACT)) {
  test(`C2b: ${name} qualifies exact retargets into main, fails closed and isolates PR runs`, () => {
    assertC2bContract(name, read(name));
  });
}

test('C2b negative controls: each loosening or tightening of the event contract fails', () => {
  const guard = "needs.edit-gate.result == 'success' && needs.edit-gate.outputs.run == 'true'";
  const mutations = [
    ['docker.yml', 'drop edited type', (s) => s.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]')],
    ['test-muse-m0.yml', 'drop edited type', (s) => s.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]')],
    ['native-namespace-qualification.yml', 'add a main branch filter', (s) => s.replace('  pull_request:\n', '  pull_request:\n    branches: [main]\n')],
    ['native-recovery.yml', 'drop a path', (s) => s.replace("      - 'scripts/owner-lab/**'\n", '')],
    ['native-recovery.yml', 'unguard effective-cgroups', (s) => s.replace(/(effective-cgroups:\n {4}needs: edit-gate\n) {4}if: .*\n/, '$1')],
    ['native-namespace-qualification.yml', 'consumer under always() without success', (s) => s.replace(guard, "always() && needs.edit-gate.outputs.run != 'false'")],
    ['test-muse-m0.yml', 'unguard the job', (s) => s.replace(`    if: ${guard}\n`, '')],
    ['docker.yml', 'treat base+title edits as metadata', (s) => s.replace('[ "$HAS_BASE" = true ] || ', '')],
    ['docker.yml', 'treat ambiguous edits as metadata', (s) => s.replace(' || [ "$HAS_META" != true ]', '')],
    ['native-recovery.yml', 'qualify edits away from main', (s) => s.replace('[ "$BASE" = main ] && ', '')],
    ['test-muse-m0.yml', 'compare the base case-insensitively', (s) => s.replace('[ "$BASE" = main ]', '[ "${BASE,,}" = main ]')],
    ['native-recovery.yml', 'fold the action', (s) => s.replace('case "$ACTION" in', 'case "${ACTION,,}" in')],
    ['docker.yml', 'unknown actions do not fail closed', (s) => s.replace('*) exit 2', '*) run=false')],
    ['test-muse-m0.yml', 'missing base does not fail closed', (s) => s.replace(' || [ -z "$BASE" ]', '')],
    ['docker.yml', 'guard in an expression again', (s) => s.replace(guard, "github.event.pull_request.base.ref == 'main'")],
    ['docker.yml', 'cancel PR runs', (s) => s.replace(/cancel-in-progress: \$\{\{.*\n/, 'cancel-in-progress: true\n')],
    ['docker.yml', 'shared ref group on PRs', (s) => s.replace(/  group: \$\{\{.*\n/, '  group: docker-${{ github.ref }}\n')],
    ['docker.yml', 'job-level group again', (s) => s.replace('    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n', '    concurrency: {group: "docker-${{ github.ref }}", cancel-in-progress: true}\n    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n')],
    ['native-namespace-qualification.yml', 'group an ungrouped workflow', (s) => s.replace('jobs:\n', 'concurrency:\n  group: x-${{ github.ref }}\n  cancel-in-progress: false\njobs:\n')],
    ['docker.yml', 'change the image tags', (s) => s.replace('$image:latest', '$image:edge')],
    ['docker.yml', 'escalate permissions', (s) => s.replace('  packages: write', '  packages: write\n  pull-requests: write')],
    ['docker.yml', 'switch to pull_request_target', (s) => s.replace('  pull_request:\n', '  pull_request_target:\n')],
    // The 37a38b48e shape: no entry group, a job-level ref group under the gate.
    // It must fail on the replay (newer pending evicted, newer running cancelled).
    ['docker.yml', 'restore the 37a38b48e job-level group', (s) => s.replace(/^concurrency:\n(?: {2}.*\n)+/m, '').replace('    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n',
      "    concurrency:\n      group: docker-${{ needs.edit-gate.outputs.run == 'true' && github.ref || format('run-{0}', github.run_id) }}\n      cancel-in-progress: ${{ needs.edit-gate.outputs.run == 'true' }}\n    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n"),
    /older gate last, newer (pending|running): run 9002 is neither evicted nor cancelled/],
  ];
  for (const [name, label, mutate, message] of mutations) {
    const source = read(name);
    const mutated = mutate(source);
    assert.notEqual(mutated, source, `negative control "${name}: ${label}" must mutate the workflow`);
    assert.throws(() => assertC2bContract(name, mutated), message ?? Error, `negative control "${name}: ${label}" must fail`);
  }
});

test('C2b negative control: a release caller that drops the resolved SHA fails', () => {
  const release = read('release.yml');
  const mutated = release.replace('ref: ${{ needs.resolve-release-sha.outputs.release-sha }}', 'ref: ${{ github.sha }}');
  assert.notEqual(mutated, release);
  assert.throws(() => assertReleaseCaller(mutated));
});
