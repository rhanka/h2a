// Graph and event-contract tests for .github/workflows/ci.yml (increment C1a, C1b fallback).
// Pins trigger filtering, event-based B/H/M run identity, concurrency isolation
// for metadata-only edits, push/away behavior, and read-only gate permissions.
// C1b fallback (DESIGN-r2 §1): hosted evidence on PR #1180 showed that job-level
// metadata suppression leaves a green PR BLOCKED (a no-edit control PR went CLEAN),
// and that a skipped job publishes its raw unevaluated `name:` expression. So a
// title/body-only edit keeps C1a's full CI, with the exact 23 contexts, in its
// separate run-ID group.
// r4 (DESIGN-r4-amendment.md, supersession): every PR run, not only a metadata edit, is
// isolated at workflow entry in its own run-ID group with cancellation off and no job
// groups, so no event can cancel or evict another's pending work.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const CI_WORKFLOW_PATH = resolve(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const CI_WORKFLOW_SOURCE = readFileSync(CI_WORKFLOW_PATH, 'utf8');

const DEFAULT_PR_TYPES = ['opened', 'synchronize', 'reopened'];
const REQUIRED_PR_TYPES = ['opened', 'synchronize', 'reopened', 'edited'];
const EXPECTED_ALL_JOBS = [
  'security-debt',
  'zero-python',
  'prod-lines',
  'host-oracle',
  'm17-qualification',
  'bulk-part',
  'bulk-qualification',
  'node-shard',
  'build-and-test',
  'npm-test-trust-root',
];

// The 23 PR check contexts; the matrix labels are part of the required names.
const EXPECTED_FULL_CONTEXTS = [
  'security-debt',
  'zero-python',
  'prod-lines',
  'host-oracle',
  'm17-qualification (22)', 'm17-qualification (24)',
  ...['22', '24'].flatMap((node) => [1, 2].map((part) => `bulk-part (${node}, ${part})`)),
  'bulk-qualification (22)', 'bulk-qualification (24)',
  ...['22', '24'].flatMap((node) => [0, 1, 2, 3].map((shard) => `node-shard (${node}, ${shard})`)),
  'build-and-test (ubuntu-latest, 22)', 'build-and-test (ubuntu-latest, 24)',
  'npm-test-trust-root',
];
const R4_CONCURRENCY = { group: '${{ github.workflow }}-run-${{ github.run_id }}', 'cancel-in-progress': false };
const META_PREDICATE = "github.event.action == 'edited' && !github.event.changes.base";

const SHA_B1 = '1'.repeat(40);
const SHA_B2 = '2'.repeat(40);
const SHA_H1 = 'a'.repeat(40);
const SHA_H2 = 'b'.repeat(40);
const SHA_M1 = 'c'.repeat(40);
const SHA_M2 = 'd'.repeat(40);
const SHA_PUSH = 'e'.repeat(40);

// Minimal GitHub Actions expression evaluator covering literals, context lookup,
// !, ==, !=, &&, ||, grouping, always()/success(), and format().
function isTruthy(value) {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== '' && !Number.isNaN(value);
}

function ghaEqual(left, right) {
  if (left === right) return true;
  if (left === null || left === undefined) return right === null || right === undefined;
  if (right === null || right === undefined) return false;
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase();
  return false;
}

function tokenizeExpression(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'" ) {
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
    if (two === '&&' || two === '||' || two === '==' || two === '!=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('!(),.'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }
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
    throw new Error(`Unsupported token in GitHub Actions expression at ${i}: ${input.slice(i, i + 20)}`);
  }
  return tokens;
}

function evaluateExpression(expr, contexts) {
  const tokens = tokenizeExpression(expr);
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = (expected) => {
    const tok = tokens[pos++];
    if (expected && (!tok || tok.type !== expected)) {
      throw new Error(`Expected ${expected}, got ${tok ? `${tok.type}:${tok.value}` : 'EOF'} in ${expr}`);
    }
    return tok;
  };

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && peek().value === '||') {
      consume();
      const right = parseAnd();
      left = isTruthy(left) ? left : right;
    }
    return left;
  }

  function parseAnd() {
    let left = parseEquality();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume();
      const right = parseEquality();
      left = isTruthy(left) ? right : left;
    }
    return left;
  }

  function parseEquality() {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = consume().value;
      const right = parseUnary();
      left = op === '==' ? ghaEqual(left, right) : !ghaEqual(left, right);
    }
    return left;
  }

  function parseUnary() {
    if (peek()?.type === '!') {
      consume();
      return !isTruthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error(`Unexpected end of expression: ${expr}`);
    if (tok.type === '(') {
      consume('(');
      const val = parseOr();
      consume(')');
      return val;
    }
    if (tok.type === 'string' || tok.type === 'number') {
      consume();
      return tok.value;
    }
    if (tok.type === 'ident') {
      consume();
      if (tok.value === 'true') return true;
      if (tok.value === 'false') return false;
      if (tok.value === 'null') return null;
      if (peek()?.type === '(') {
        consume('(');
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseOr());
          while (peek()?.type === ',') {
            consume(',');
            args.push(parseOr());
          }
        }
        consume(')');
        const fn = tok.value.toLowerCase();
        if (fn === 'format') {
          const [template, ...rest] = args;
          return String(template).replace(/\{\{|\}\}|\{(\d+)\}/g, (match, index) => {
            if (match === '{{') return '{';
            if (match === '}}') return '}';
            const arg = rest[Number(index)];
            return arg === null || arg === undefined ? '' : String(arg);
          });
        }
        if (fn === 'always' || fn === 'success') return true;
        throw new Error(`Unsupported function ${tok.value} in ${expr}`);
      }
      let current = Object.prototype.hasOwnProperty.call(contexts, tok.value) ? contexts[tok.value] : null;
      while (peek()?.type === '.') {
        consume('.');
        const prop = consume('ident').value;
        current = current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, prop)
          ? current[prop]
          : null;
      }
      return current;
    }
    throw new Error(`Unexpected token ${tok.type}:${tok.value} in ${expr}`);
  }

  const result = parseOr();
  assert.equal(pos, tokens.length, `Trailing tokens in expression: ${expr}`);
  return result;
}

function evaluateWorkflowField(raw, contexts) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  const whole = /^\$\{\{([\s\S]*)\}\}$/.exec(trimmed);
  if (whole && !whole[1].includes('${{') && !whole[1].includes('}}')) {
    return evaluateExpression(whole[1], contexts);
  }
  return raw.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, inner) => {
    const val = evaluateExpression(inner, contexts);
    return val === null || val === undefined ? '' : String(val);
  });
}

function matchesWorkflowTrigger(workflow, github) {
  const on = workflow.on ?? {};
  assert.equal(on.pull_request_target, undefined, 'ci.yml must never trigger on pull_request_target');
  if (github.event_name === 'pull_request') {
    const prTrigger = on.pull_request;
    if (!prTrigger) return false;
    const types = Array.isArray(prTrigger.types) ? prTrigger.types : DEFAULT_PR_TYPES;
    if (!types.includes(github.event.action)) return false;
    const branches = Array.isArray(prTrigger.branches) ? prTrigger.branches : null;
    if (branches && !branches.includes(github.event.pull_request.base.ref)) return false;
    return true;
  }
  if (github.event_name === 'push') {
    const pushTrigger = on.push;
    if (!pushTrigger) return false;
    const branches = Array.isArray(pushTrigger.branches) ? pushTrigger.branches : null;
    if (branches && !branches.includes(github.ref_name)) return false;
    return true;
  }
  return false;
}

function matrixLegCount(job) {
  const matrix = job.strategy?.matrix;
  if (!matrix) return 1;
  return Object.entries(matrix)
    .filter(([key]) => key !== 'include' && key !== 'exclude')
    .reduce((product, [, values]) => product * (Array.isArray(values) ? values.length : 1), 1);
}

function matrixLegs(job) {
  const matrix = job.strategy?.matrix;
  if (!matrix) return [{}];
  assert.equal(matrix.include, undefined, 'matrix include is not modelled; it must stay absent');
  assert.equal(matrix.exclude, undefined, 'matrix exclude is not modelled; it must stay absent');
  return Object.entries(matrix)
    .reduce((legs, [key, values]) => legs.flatMap((leg) => values.map((value) => ({ ...leg, [key]: value }))), [{}]);
}

// Check-run name of one scheduled leg. The C1b fallback allows only a static
// explicit name: a skipped job publishes its raw name text unevaluated (hosted on #1180).
// GitHub appends the matrix values to the id or to the static name.
function legName(id, job, matrix) {
  if (job.name !== undefined) {
    assert.equal(typeof job.name, 'string', `${id}: static name only`);
    assert.ok(!job.name.includes('${{'), `${id}: no expression in a job name (C1b fallback)`);
  }
  const values = Object.values(matrix);
  const base = job.name ?? id;
  return values.length ? `${base} (${values.join(', ')})` : base;
}

function scheduledGraph(workflow, github) {
  if (!matchesWorkflowTrigger(workflow, github)) return { triggered: false, jobs: [], legs: 0, names: [] };
  const jobs = [];
  const names = [];
  let legs = 0;
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const rawIf = job.if;
    let enabled = true;
    if (rawIf !== undefined) {
      const expr = typeof rawIf === 'string' && !rawIf.includes('${{') ? `\${{ ${rawIf} }}` : rawIf;
      enabled = isTruthy(evaluateWorkflowField(expr, { github }));
    }
    if (enabled) {
      jobs.push(id);
      legs += matrixLegCount(job);
      for (const matrix of matrixLegs(job)) names.push(legName(id, job, matrix));
    }
  }
  return { triggered: true, jobs, legs, names };
}

function makePrContext({
  action = 'opened',
  number = 1148,
  baseRef = 'main',
  baseSha = SHA_B1,
  headSha = SHA_H1,
  mergeSha = SHA_M1,
  title = 'normal PR title',
  changes = undefined,
  runId = '50423800875',
} = {}) {
  const event = {
    action,
    pull_request: {
      number,
      title,
      base: { ref: baseRef, sha: baseSha },
      head: { ref: 'feat/example', sha: headSha },
    },
  };
  if (changes !== undefined) event.changes = changes;
  return {
    workflow: 'ci',
    event_name: 'pull_request',
    ref_name: `${number}/merge`,
    sha: mergeSha,
    run_id: runId,
    event,
  };
}

function makePushContext({ refName = 'main', sha = SHA_PUSH, runId = '50439629726' } = {}) {
  return {
    workflow: 'ci',
    event_name: 'push',
    ref_name: refName,
    sha,
    run_id: runId,
    event: {},
  };
}

function assertC1aEventContract(source) {
  const workflow = YAML.parse(source);
  assert.equal(workflow.name, 'ci');
  assert.equal(workflow.on?.pull_request_target, undefined, 'pull_request_target is forbidden');
  assert.deepEqual(workflow.on?.push?.branches, ['main']);
  assert.deepEqual(workflow.on?.pull_request?.branches, ['main'], 'PR branch filter is exactly [main]');
  assert.deepEqual(workflow.on?.pull_request?.types, REQUIRED_PR_TYPES,
    'pull_request must explicitly include edited alongside opened, synchronize, reopened');

  // Read-only gate permissions; no elevated write scopes anywhere.
  assert.deepEqual(workflow.permissions, { contents: 'read' },
    'ci.yml must declare explicit read-only contents permission');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.permissions, undefined, `job ${id} must not escalate workflow permissions`);
  }

  assert.deepEqual(workflow.concurrency, R4_CONCURRENCY, 'r4: one run-ID group per run, cancellation off');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.concurrency, undefined, `r4: no job concurrency groups (${id})`);
  }

  assert.equal(typeof workflow['run-name'], 'string', 'ci.yml must define an event-based run-name');
  assert.doesNotMatch(workflow['run-name'], /pull_request\.(title|body)|changes\.(title|body)\.from|head_commit\.message/i,
    'run-name must never interpolate PR titles, bodies, or commit messages');

  const qualifyingPrCases = [
    ['opened', makePrContext({ runId: '50423800000', action: 'opened' })],
    ['reopened', makePrContext({ runId: '50423800001', action: 'reopened' })],
    ['synchronize', makePrContext({ runId: '50423800002', action: 'synchronize', headSha: SHA_H2, mergeSha: SHA_M2 })],
    ['edited base-only (retarget, unchanged head)', makePrContext({
      runId: '50423800005',
      action: 'edited',
      baseSha: SHA_B2,
      headSha: SHA_H1,
      mergeSha: SHA_M2,
      changes: { base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } } },
    })],
    ['edited base+body (base takes priority)', makePrContext({
      runId: '50423800006',
      action: 'edited',
      baseSha: SHA_B2,
      mergeSha: SHA_M2,
      changes: {
        base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } },
        body: { from: 'previous body' },
      },
    })],
    ['edited base+title (base takes priority)', makePrContext({
      runId: '50423800007',
      action: 'edited',
      baseSha: SHA_B2,
      mergeSha: SHA_M2,
      changes: {
        base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } },
        title: { from: 'previous title' },
      },
    })],
    ['edited retarget from MAIN to main + title (exact main target qualifies)', makePrContext({
      runId: '50423800009',
      action: 'edited',
      baseRef: 'main',
      baseSha: SHA_B2,
      headSha: SHA_H1,
      mergeSha: SHA_M2,
      changes: {
        base: { ref: { from: 'MAIN' }, sha: { from: SHA_B1 } },
        title: { from: 'previous title' },
      },
    })],
    ['edited ambiguous (no changes payload)', makePrContext({ runId: '50423800003', action: 'edited' })],
    ['edited ambiguous (empty changes object)', makePrContext({ runId: '50423800004', action: 'edited', changes: {} })],
    ['edited ambiguous (unknown changes key)', makePrContext({
      runId: '50423800008',
      action: 'edited',
      changes: { unknown_field: { from: 'x' } },
    })],
  ];

  for (const [label, github] of qualifyingPrCases) {
    const graph = scheduledGraph(workflow, github);
    assert.equal(graph.triggered, true, `${label}: must trigger ci.yml`);
    assert.deepEqual(graph.jobs, EXPECTED_ALL_JOBS, `${label}: must schedule all 10 PR jobs`);
    assert.equal(graph.legs, 23, `${label}: must schedule all 23 PR legs`);
    assert.deepEqual([...graph.names].sort(), [...EXPECTED_FULL_CONTEXTS].sort(),
      `${label}: FULL legs must resolve to the exact existing check contexts`);

    const group = evaluateWorkflowField(workflow.concurrency.group, { github });
    const cancel = evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github });
    assert.equal(group, `ci-run-${github.run_id}`, `${label}: r4 isolates every PR run in its own run-ID group`);
    assert.equal(cancel, false, `${label}: r4 never cancels a PR run`);

    const runName = evaluateWorkflowField(workflow['run-name'], { github });
    assert.equal(
      runName,
      `ci-v1/pr/${github.event.pull_request.number}/${github.event.pull_request.base.sha}/${github.event.pull_request.head.sha}/${github.sha}`,
      `${label}: run-name must pin PR, B, H, and M`,
    );
  }

  // r4 supersession: qualifying events at the same head H, including a retarget and an
  // ambiguous edit, with distinct run IDs resolve to independent groups, none cancelling.
  const sameHead = [
    makePrContext({ action: 'opened', baseRef: 'main', runId: '50500000001' }),
    makePrContext({ action: 'synchronize', mergeSha: SHA_M2, runId: '50500000002' }),
    makePrContext({ action: 'reopened', runId: '50500000003' }),
    makePrContext({
      action: 'edited', baseSha: SHA_B2, mergeSha: SHA_M2, runId: '50500000004',
      changes: { base: { ref: { from: 'feat/parent' }, sha: { from: SHA_B1 } } },
    }),
    makePrContext({ action: 'edited', runId: '50500000005' }),
    makePrContext({ action: 'edited', changes: { title: { from: 'old' } }, runId: '50500000006' }),
  ];
  const sameHeadGroups = sameHead.map((github) => {
    assert.equal(github.event.pull_request.head.sha, SHA_H1);
    assert.equal(scheduledGraph(workflow, github).legs, 23, 'same-head event: C1b fallback keeps C1a full CI');
    assert.equal(evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github }), false,
      'r4: same-head events never cancel each other');
    return evaluateWorkflowField(workflow.concurrency.group, { github });
  });
  assert.equal(new Set(sameHeadGroups).size, sameHead.length, 'r4: same-head events never share a group');

  // B/H/M identity sensitivity: retarget (B/M change with same H) and sync (H/M change) produce distinct run-names.
  const openRunName = evaluateWorkflowField(workflow['run-name'], {
    github: makePrContext({ action: 'opened', baseSha: SHA_B1, headSha: SHA_H1, mergeSha: SHA_M1, title: 'title A' }),
  });
  const sameBhmOtherTitle = evaluateWorkflowField(workflow['run-name'], {
    github: makePrContext({ action: 'opened', baseSha: SHA_B1, headSha: SHA_H1, mergeSha: SHA_M1, title: 'title B' }),
  });
  const retargetRunName = evaluateWorkflowField(workflow['run-name'], {
    github: makePrContext({
      action: 'edited',
      baseSha: SHA_B2,
      headSha: SHA_H1,
      mergeSha: SHA_M2,
      changes: { base: { ref: { from: 'feat/parent' }, sha: { from: SHA_B1 } } },
    }),
  });
  const syncRunName = evaluateWorkflowField(workflow['run-name'], {
    github: makePrContext({ action: 'synchronize', baseSha: SHA_B1, headSha: SHA_H2, mergeSha: SHA_M2 }),
  });
  const freshMergeRunName = evaluateWorkflowField(workflow['run-name'], {
    github: makePrContext({ action: 'opened', baseSha: SHA_B1, headSha: SHA_H1, mergeSha: SHA_M2 }),
  });
  assert.equal(openRunName, sameBhmOtherTitle, 'PR title must not alter run identity');
  assert.notEqual(retargetRunName, openRunName, 'retarget with new B must change run identity');
  assert.notEqual(syncRunName, openRunName, 'new head H must change run identity');
  assert.notEqual(freshMergeRunName, openRunName, 'new synthetic merge M must change run identity');

  // Metadata-only edits: isolated in their own run-ID group, cancel-in-progress false,
  // distinct run-name prefix (can never supply fresh base qualification in place of a retarget).
  // C1b fallback: they keep C1a's full CI, with the exact 23 contexts, in that isolated group.
  const metaCases = [
    ['title-only', { title: { from: 'old title' } }],
    ['body-only', { body: { from: 'old body' } }],
    ['body-only from null', { body: { from: null } }],
    ['title+body', { title: { from: 'old title' }, body: { from: 'old body' } }],
  ];
  for (const [label, changes] of metaCases) {
    const github = makePrContext({ action: 'edited', changes, runId: '50423899999' });
    const graph = scheduledGraph(workflow, github);
    assert.equal(graph.triggered, true, `meta ${label}: triggers in C1a`);
    assert.deepEqual(graph.jobs, EXPECTED_ALL_JOBS, `meta ${label}: C1b fallback keeps C1a full CI`);
    assert.equal(graph.legs, 23);
    assert.deepEqual([...graph.names].sort(), [...EXPECTED_FULL_CONTEXTS].sort(),
      `meta ${label}: the edit run republishes the exact 23 contexts, never a substitute name`);

    const group = evaluateWorkflowField(workflow.concurrency.group, { github });
    const cancel = evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github });
    assert.equal(group, `ci-run-${github.run_id}`, `meta ${label}: must be isolated in its own run-ID group`);
    assert.notEqual(group, `ci-pr-${github.event.pull_request.number}`);
    assert.equal(cancel, false, `meta ${label}: must never cancel valid PR runs`);

    const runName = evaluateWorkflowField(workflow['run-name'], { github });
    assert.equal(
      runName,
      `ci-v1/pr-meta/${github.event.pull_request.number}/${github.event.pull_request.base.sha}/${github.event.pull_request.head.sha}/${github.sha}`,
      `meta ${label}: must use a distinct metadata run-name prefix`,
    );
    assert.notEqual(runName, openRunName, 'metadata edit must never share full PR run-name prefix');
  }

  // Missing PR number stays in its own run-ID group (cannot collide or cancel).
  const missingPrNumber = makePrContext({ action: 'edited', number: null, runId: '50423877777' });
  assert.equal(evaluateWorkflowField(workflow.concurrency.group, { github: missingPrNumber }), 'ci-run-50423877777');
  assert.equal(evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github: missingPrNumber }), false);

  // Away cases: PR targeting another branch or edited away from main never qualifies main.
  for (const [label, github] of [
    ['open targeting non-main', makePrContext({ action: 'opened', baseRef: 'feat/parent' })],
    // r4: exact base matching at dispatch; a case-folded `MAIN` or `Main` never qualifies main.
    ['open targeting MAIN', makePrContext({ action: 'opened', baseRef: 'MAIN' })],
    ['retarget to MAIN', makePrContext({
      action: 'edited', baseRef: 'MAIN', changes: { base: { ref: { from: 'main' }, sha: { from: SHA_B1 } } },
    })],
    ['ambiguous edit on Main', makePrContext({ action: 'edited', baseRef: 'Main' })],
    ['edited away from main', makePrContext({
      action: 'edited',
      baseRef: 'feat/other',
      changes: { base: { ref: { from: 'main' }, sha: { from: SHA_B1 } } },
    })],
  ]) {
    const graph = scheduledGraph(workflow, github);
    assert.equal(graph.triggered, false, `${label}: must not trigger main CI`);
    assert.equal(graph.legs, 0);
  }

  // Push to main: full 22-leg push graph (prod-lines skipped), isolated run-ID group, no cancellation.
  const pushMain = makePushContext({ refName: 'main', sha: SHA_PUSH, runId: '50439629726' });
  const pushGraph = scheduledGraph(workflow, pushMain);
  assert.equal(pushGraph.triggered, true);
  assert.deepEqual(pushGraph.jobs, EXPECTED_ALL_JOBS.filter((id) => id !== 'prod-lines'));
  assert.equal(pushGraph.legs, 22);
  assert.deepEqual([...pushGraph.names].sort(), EXPECTED_FULL_CONTEXTS.filter((n) => n !== 'prod-lines').sort());
  assert.equal(evaluateWorkflowField(workflow.concurrency.group, { github: pushMain }), 'ci-run-50439629726');
  assert.equal(evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github: pushMain }), false);
  assert.equal(evaluateWorkflowField(workflow['run-name'], { github: pushMain }), `ci-v1/push/main/${SHA_PUSH}`);

  // Push to non-main branch: does not trigger ci.yml.
  const pushFeature = makePushContext({ refName: 'feat/gate-c1a', sha: SHA_PUSH });
  assert.equal(scheduledGraph(workflow, pushFeature).triggered, false);

  // C1b fallback: no job is gated or renamed on the metadata predicate; there is no workflow-level if.
  assert.equal(workflow.if, undefined, 'there is no workflow-level if');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.ok(!String(job.if ?? '').includes(META_PREDICATE), `${id}: no metadata suppression guard (C1b fallback)`);
    assert.ok(!String(job.name ?? '').includes('metadata-only'), `${id}: no metadata-only check name (C1b fallback)`);
  }

  // prod-lines binds E (audit-only), H, M and PR from the pull_request event through env only;
  // B is derived in-script from M's first parent (sota-150 r3) and handed to the base --ci checker.
  const prodLines = workflow.jobs['prod-lines'];
  assert.deepEqual(prodLines.env, {
    E: '${{ github.event.pull_request.base.sha }}',
    BASE_REPO: '${{ github.event.pull_request.base.repo.full_name }}',
    H: '${{ github.event.pull_request.head.sha }}',
    M: '${{ github.sha }}',
    PR: '${{ github.event.pull_request.number }}',
    ACTION: '${{ github.event.action }}',
  });
  const prodLinesSteps = prodLines.steps.map((s) => String(s.run ?? '')).join('\n');
  assert.doesNotMatch(prodLinesSteps, /\$\{\{/);
  assert.match(prodLinesSteps, /--ci --base "\$B" --head "\$H" --pr "\$PR"/);
}

test('C1a: ci.yml restores retarget coverage, isolates metadata edits, and pins B/H/M identity', () => {
  assertC1aEventContract(CI_WORKFLOW_SOURCE);
});

test('C1a and r4 negative controls reject missing retargets, PR cancellation, shared groups, shared prefixes, and privilege escalation', () => {
  const mutations = [
    ['drop edited type', (src) => src.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]'), /must explicitly include edited/],
    ['switch to pull_request_target', (src) => src.replace('  pull_request:\n', '  pull_request_target:\n'), /pull_request_target is forbidden/],
    ['drop main branch filter on PR', (src) => src.replace('  pull_request:\n    branches: [main]', '  pull_request:\n    branches: [main, dev]'), /PR branch filter is exactly \[main\]/],
    ['cancel PR runs', (src) => src.replace('  cancel-in-progress: false\n', "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n"), /r4: one run-ID group/],
    ['share a PR concurrency group', (src) => src.replace('  group: ${{ github.workflow }}-run-${{ github.run_id }}\n',
      "  group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}\n"), /r4: one run-ID group/],
    ['add a job concurrency group', (src) => src.replace('  security-debt:\n', '  security-debt:\n    concurrency:\n      group: security-debt\n'), /r4: no job concurrency groups/],
    ['treat base+body edit as metadata', (src) => src.replaceAll('&& !github.event.changes.base ', ''), /run-name must pin/],
    ['treat ambiguous edit as metadata', (src) => src.replaceAll('&& (github.event.changes.title != null || github.event.changes.body != null)', ''), /run-name must pin/],
    ['reuse full PR run-name prefix for metadata', (src) => src.replace("'pr-meta'", "'pr'"), /distinct metadata run-name prefix/],
    ['drop base SHA from run-name', (src) => src.replace('github.event.pull_request.base.sha,', "'static-base',"), /run-name must pin/],
    ['drop head SHA from run-name', (src) => src.replace('github.event.pull_request.head.sha,', "'static-head',"), /run-name must pin/],
    ['drop merge SHA from run-name', (src) => src.replace('github.sha)', "'static-merge')"), /run-name must pin/],
    ['interpolate PR title in run-name', (src) => src.replace('github.event.pull_request.base.sha,', 'github.event.pull_request.title,'), /never interpolate/],
    ['escalate workflow permissions to write', (src) => src.replace('permissions:\n  contents: read', 'permissions:\n  contents: write'), /read-only contents permission/],
    ['omit explicit read-only permissions', (src) => src.replace('permissions:\n  contents: read\n', ''), /read-only contents permission/],
  ];

  for (const [label, mutate, expected] of mutations) {
    const mutated = mutate(CI_WORKFLOW_SOURCE);
    assert.notEqual(mutated, CI_WORKFLOW_SOURCE, `negative control "${label}" must actually mutate ci.yml`);
    assert.throws(() => assertC1aEventContract(mutated), expected, `negative control "${label}" must fail with ${expected}`);
  }
});

test('C1b fallback negative controls reject metadata suppression, substitute names, and unmodelled matrix modifiers', () => {
  const metaGuard = "!(github.event_name == 'pull_request' && github.event.action == 'edited' && !github.event.changes.base"
    + ' && (github.event.changes.title != null || github.event.changes.body != null))';
  const mutations = [
    ['suppress security-debt on metadata edits', (src) => src.replace(
      '  security-debt:\n', `  security-debt:\n    if: \${{ ${metaGuard} }}\n`), /keeps C1a full CI/],
    ['suppress the build matrix on metadata edits', (src) => src.replace(
      /(\n  build-and-test:\n[\s\S]*?\n    if: )\$\{\{ always\(\) \}\}\n/, `$1\${{ always() && ${metaGuard} }}\n`), /keeps C1a full CI/],
    ['rename security-debt to a metadata-only name', (src) => src.replace(
      '  security-debt:\n', "  security-debt:\n    name: 'metadata-only / security-debt'\n"), /exact existing check contexts/],
    ['give security-debt an expression name', (src) => src.replace(
      '  security-debt:\n', "  security-debt:\n    name: ${{ github.event_name == 'pull_request' && 'security-debt' || 'security-debt' }}\n"), /no expression in a job name/],
    ['exclude a required build leg', (src) => src.replace(
      '        node: ["22", "24"]\n    steps:', '        node: ["22", "24"]\n        exclude:\n          - node: "22"\n    steps:'), /matrix exclude is not modelled/],
  ];
  for (const [label, mutate, expected] of mutations) {
    const mutated = mutate(CI_WORKFLOW_SOURCE);
    assert.notEqual(mutated, CI_WORKFLOW_SOURCE, `negative control "${label}" must actually mutate ci.yml`);
    assert.throws(() => assertC1aEventContract(mutated), expected, `negative control "${label}" must fail with ${expected}`);
  }
});
