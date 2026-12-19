// Graph and event-contract tests for .github/workflows/ci.yml (increments C1a, C1b).
// Pins trigger filtering, event-based B/H/M run identity, concurrency isolation
// for metadata-only edits, push/away behavior, and read-only gate permissions.
// C1b: a title/body-only edit schedules no job, and every job resolves to a
// disjoint metadata-only name on META and to the exact existing context on FULL.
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
  'bulk-qualification',
  'node-shard',
  'build-and-test',
  'npm-test-trust-root',
];

// The 19 PR check contexts; the matrix labels are part of the required names.
const EXPECTED_FULL_CONTEXTS = [
  'security-debt',
  'zero-python',
  'prod-lines',
  'host-oracle',
  'm17-qualification (22)', 'm17-qualification (24)',
  'bulk-qualification (22)', 'bulk-qualification (24)',
  ...['22', '24'].flatMap((node) => [0, 1, 2, 3].map((shard) => `node-shard (${node}, ${shard})`)),
  'build-and-test (ubuntu-latest, 22)', 'build-and-test (ubuntu-latest, 24)',
  'npm-test-trust-root',
];
const META_EXPR = "github.event_name == 'pull_request' && github.event.action == 'edited' && !github.event.changes.base"
  + ' && (github.event.changes.title != null || github.event.changes.body != null)';
const FULL_IF = `!(${META_EXPR})`;
const EXPECTED_JOB_IF = {
  'security-debt': '${{ ' + FULL_IF + ' }}',
  'zero-python': '${{ ' + FULL_IF + ' }}',
  'prod-lines': "${{ github.event_name == 'pull_request' && " + FULL_IF + ' }}',
  'host-oracle': '${{ ' + FULL_IF + ' }}',
  'm17-qualification': '${{ ' + FULL_IF + ' }}',
  'bulk-qualification': '${{ ' + FULL_IF + ' }}',
  'node-shard': '${{ always() && ' + FULL_IF + ' }}',
  'build-and-test': '${{ always() && ' + FULL_IF + ' }}',
  'npm-test-trust-root': '${{ always() && ' + FULL_IF + ' }}',
};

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
  return Object.entries(matrix)
    .filter(([key]) => key !== 'include' && key !== 'exclude')
    .reduce((legs, [key, values]) => legs.flatMap((leg) => values.map((value) => ({ ...leg, [key]: value }))), [{}]);
}

// Check-run name of one leg: an explicit name is evaluated with github and matrix;
// GitHub appends the matrix values when no name (or a name without matrix) is set.
function legName(id, job, github, matrix) {
  const values = Object.values(matrix);
  const suffix = values.length ? ` (${values.join(', ')})` : '';
  if (job.name === undefined) return id + suffix;
  const name = String(evaluateWorkflowField(job.name, { github, matrix }));
  return String(job.name).includes('matrix.') ? name : name + suffix;
}

function scheduledGraph(workflow, github) {
  if (!matchesWorkflowTrigger(workflow, github)) return { triggered: false, jobs: [], legs: 0 };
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
      for (const matrix of matrixLegs(job)) names.push(legName(id, job, github, matrix));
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
  assert.deepEqual(workflow.on?.pull_request?.branches, ['main']);
  assert.deepEqual(workflow.on?.pull_request?.types, REQUIRED_PR_TYPES,
    'pull_request must explicitly include edited alongside opened, synchronize, reopened');

  // Read-only gate permissions; no elevated write scopes anywhere.
  assert.deepEqual(workflow.permissions, { contents: 'read' },
    'ci.yml must declare explicit read-only contents permission');
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.permissions, undefined, `job ${id} must not escalate workflow permissions`);
  }

  assert.equal(typeof workflow['run-name'], 'string', 'ci.yml must define an event-based run-name');
  assert.doesNotMatch(workflow['run-name'], /pull_request\.(title|body)|changes\.(title|body)\.from|head_commit\.message/i,
    'run-name must never interpolate PR titles, bodies, or commit messages');

  const qualifyingPrCases = [
    ['opened', makePrContext({ action: 'opened' })],
    ['reopened', makePrContext({ action: 'reopened' })],
    ['synchronize', makePrContext({ action: 'synchronize', headSha: SHA_H2, mergeSha: SHA_M2 })],
    ['edited base-only (retarget, unchanged head)', makePrContext({
      action: 'edited',
      baseSha: SHA_B2,
      headSha: SHA_H1,
      mergeSha: SHA_M2,
      changes: { base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } } },
    })],
    ['edited base+body (base takes priority)', makePrContext({
      action: 'edited',
      baseSha: SHA_B2,
      mergeSha: SHA_M2,
      changes: {
        base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } },
        body: { from: 'previous body' },
      },
    })],
    ['edited base+title (base takes priority)', makePrContext({
      action: 'edited',
      baseSha: SHA_B2,
      mergeSha: SHA_M2,
      changes: {
        base: { ref: { from: 'feat/remote-h1-identity' }, sha: { from: SHA_B1 } },
        title: { from: 'previous title' },
      },
    })],
    ['edited ambiguous (no changes payload)', makePrContext({ action: 'edited' })],
    ['edited ambiguous (empty changes object)', makePrContext({ action: 'edited', changes: {} })],
    ['edited ambiguous (unknown changes key)', makePrContext({
      action: 'edited',
      changes: { unknown_field: { from: 'x' } },
    })],
  ];

  for (const [label, github] of qualifyingPrCases) {
    const graph = scheduledGraph(workflow, github);
    assert.equal(graph.triggered, true, `${label}: must trigger ci.yml`);
    assert.deepEqual(graph.jobs, EXPECTED_ALL_JOBS, `${label}: must schedule all 9 PR jobs`);
    assert.equal(graph.legs, 19, `${label}: must schedule all 19 PR legs`);
    assert.deepEqual([...graph.names].sort(), [...EXPECTED_FULL_CONTEXTS].sort(),
      `${label}: FULL legs must resolve to the exact existing check contexts`);

    const group = evaluateWorkflowField(workflow.concurrency.group, { github });
    const cancel = evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github });
    assert.equal(group, `ci-pr-${github.event.pull_request.number}`, `${label}: must share PR concurrency group`);
    assert.equal(cancel, true, `${label}: must cancel obsolete PR runs`);

    const runName = evaluateWorkflowField(workflow['run-name'], { github });
    assert.equal(
      runName,
      `ci-v1/pr/${github.event.pull_request.number}/${github.event.pull_request.base.sha}/${github.event.pull_request.head.sha}/${github.sha}`,
      `${label}: run-name must pin PR, B, H, and M`,
    );
  }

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
  // C1b: they schedule no job and resolve every job to a disjoint metadata-only name.
  const metaCases = [
    ['title-only', { title: { from: 'old title' } }],
    ['body-only', { body: { from: 'old body' } }],
    ['body-only from null', { body: { from: null } }],
    ['title+body', { title: { from: 'old title' }, body: { from: 'old body' } }],
  ];
  for (const [label, changes] of metaCases) {
    const github = makePrContext({ action: 'edited', changes, runId: '50423899999' });
    const graph = scheduledGraph(workflow, github);
    assert.equal(graph.triggered, true, `meta ${label}: the run exists (metadata run-name) but stays empty`);
    assert.deepEqual(graph.jobs, [], `meta ${label}: no heavy job, no gate verdict`);
    assert.equal(graph.legs, 0);
    const metaNames = new Set();
    for (const [id, job] of Object.entries(workflow.jobs)) {
      for (const matrix of [{}, ...matrixLegs(job)]) {
        const name = evaluateWorkflowField(job.name, { github, matrix });
        assert.equal(name, `metadata-only / ${id}`, `meta ${label}: ${id} must emit only its metadata-only name`);
        assert.ok(!EXPECTED_FULL_CONTEXTS.includes(name), `meta ${label}: ${name} must never alias a FULL context`);
        metaNames.add(name);
      }
    }
    assert.equal(metaNames.size, EXPECTED_ALL_JOBS.length, `meta ${label}: one metadata-only name per job`);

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

  // Missing PR number fails closed out of the PR concurrency group (cannot collide or cancel).
  const missingPrNumber = makePrContext({ action: 'edited', number: null, runId: '50423877777' });
  assert.equal(evaluateWorkflowField(workflow.concurrency.group, { github: missingPrNumber }), 'ci-run-50423877777');
  assert.equal(evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github: missingPrNumber }), false);

  // Away cases: PR targeting another branch or edited away from main never qualifies main.
  for (const [label, github] of [
    ['open targeting non-main', makePrContext({ action: 'opened', baseRef: 'feat/parent' })],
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

  // Push to main: full 18-leg push graph (prod-lines skipped), isolated run-ID group, no cancellation.
  const pushMain = makePushContext({ refName: 'main', sha: SHA_PUSH, runId: '50439629726' });
  const pushGraph = scheduledGraph(workflow, pushMain);
  assert.equal(pushGraph.triggered, true);
  assert.deepEqual(pushGraph.jobs, EXPECTED_ALL_JOBS.filter((id) => id !== 'prod-lines'));
  assert.equal(pushGraph.legs, 18);
  assert.deepEqual([...pushGraph.names].sort(), EXPECTED_FULL_CONTEXTS.filter((n) => n !== 'prod-lines').sort());
  assert.equal(evaluateWorkflowField(workflow.concurrency.group, { github: pushMain }), 'ci-run-50439629726');
  assert.equal(evaluateWorkflowField(workflow.concurrency['cancel-in-progress'], { github: pushMain }), false);
  assert.equal(evaluateWorkflowField(workflow['run-name'], { github: pushMain }), `ci-v1/push/main/${SHA_PUSH}`);

  // Push to non-main branch: does not trigger ci.yml.
  const pushFeature = makePushContext({ refName: 'feat/gate-c1a', sha: SHA_PUSH });
  assert.equal(scheduledGraph(workflow, pushFeature).triggered, false);

  // C1b guards: all nine jobs carry an explicit name and the exact FULL guard; no workflow-level if.
  assert.equal(workflow.if, undefined, 'there is no workflow-level if');
  assert.deepEqual(Object.keys(workflow.jobs), EXPECTED_ALL_JOBS);
  for (const [id, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.if, EXPECTED_JOB_IF[id], `${id}: exact FULL guard, preserving always() where present`);
    assert.equal(typeof job.name, 'string', `${id}: explicit name required`);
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
  });
  const prodLinesSteps = prodLines.steps.map((s) => String(s.run ?? '')).join('\n');
  assert.doesNotMatch(prodLinesSteps, /\$\{\{/);
  assert.match(prodLinesSteps, /--ci --base "\$B" --head "\$H" --pr "\$PR"/);
}

test('C1a/C1b: ci.yml restores retarget coverage, suppresses metadata-only work, and pins B/H/M identity', () => {
  assertC1aEventContract(CI_WORKFLOW_SOURCE);
});

test('C1a negative controls reject missing retargets, metadata cancellation, shared prefixes, and privilege escalation', () => {
  const mutations = [
    ['drop edited type', (src) => src.replace('types: [opened, synchronize, reopened, edited]', 'types: [opened, synchronize, reopened]')],
    ['switch to pull_request_target', (src) => src.replace('  pull_request:\n', '  pull_request_target:\n')],
    ['drop main branch filter on PR', (src) => src.replace('  pull_request:\n    branches: [main]', '  pull_request:\n    branches: [main, dev]')],
    ['cancel on metadata edit', (src) => src.replace(
      "cancel-in-progress: >-\n    ${{ github.event_name == 'pull_request'\n    && github.event.pull_request.number != null\n    && !(github.event.action == 'edited' && !github.event.changes.base && (github.event.changes.title != null || github.event.changes.body != null)) }}",
      "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    )],
    ['share PR concurrency group on metadata edit', (src) => src.replace(
      "group: >-\n    ${{ github.workflow }}-${{ github.event_name == 'pull_request'\n    && github.event.pull_request.number != null\n    && !(github.event.action == 'edited' && !github.event.changes.base && (github.event.changes.title != null || github.event.changes.body != null))\n    && format('pr-{0}', github.event.pull_request.number)\n    || format('run-{0}', github.run_id) }}",
      "group: ${{ github.workflow }}-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}",
    )],
    ['treat base+body edit as metadata', (src) => src.replaceAll('&& !github.event.changes.base ', '')],
    ['treat ambiguous edit as metadata', (src) => src.replaceAll('&& (github.event.changes.title != null || github.event.changes.body != null)', '')],
    ['reuse full PR run-name prefix for metadata', (src) => src.replace("'pr-meta'", "'pr'")],
    ['drop base SHA from run-name', (src) => src.replace('github.event.pull_request.base.sha,', "'static-base',")],
    ['drop head SHA from run-name', (src) => src.replace('github.event.pull_request.head.sha,', "'static-head',")],
    ['drop merge SHA from run-name', (src) => src.replace('github.sha)', "'static-merge')")],
    ['interpolate PR title in run-name', (src) => src.replace('github.event.pull_request.base.sha,', 'github.event.pull_request.title,')],
    ['escalate workflow permissions to write', (src) => src.replace('permissions:\n  contents: read', 'permissions:\n  contents: write')],
    ['omit explicit read-only permissions', (src) => src.replace('permissions:\n  contents: read\n', '')],
  ];

  for (const [label, mutate] of mutations) {
    const mutated = mutate(CI_WORKFLOW_SOURCE);
    assert.notEqual(mutated, CI_WORKFLOW_SOURCE, `negative control "${label}" must actually mutate ci.yml`);
    assert.throws(() => assertC1aEventContract(mutated), `negative control "${label}" must fail`);
  }
});

function jobBlock(source, id) {
  const start = source.indexOf(`\n  ${id}:\n`);
  assert.ok(start >= 0, `job ${id} present`);
  const next = source.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

test('C1b negative controls reject unguarded jobs, lost always(), and aliased or renamed required contexts', () => {
  const inJob = (id, before, after) => (src) => {
    const block = jobBlock(src, id);
    return src.replace(block, block.replace(before, after));
  };
  const mutations = [
    ['drop the FULL guard on security-debt', inJob('security-debt', /\n    if: .*\n/, '\n')],
    ['drop the FULL guard on a matrix producer', inJob('m17-qualification', /\n    if: .*\n/, '\n')],
    ['drop the FULL guard from the shard always()', inJob('node-shard', ` && ${FULL_IF}`, '')],
    ['replace the shard always() with success()', inJob('node-shard', 'always()', 'success()')],
    ['drop always() from the trust root guard', inJob('npm-test-trust-root', 'always() && ', '')],
    ['size job loses its PR qualifier', inJob('prod-lines', "github.event_name == 'pull_request' && !(", '!(')],
    ['metadata name aliases the required security-debt context', (src) => src.replace("'metadata-only / security-debt'", "'security-debt'")],
    ['metadata name aliases a required build context', inJob('build-and-test', "'metadata-only / build-and-test'", "format('build-and-test ({0}, {1})', matrix.os, matrix.node)")],
    ['metadata name carries matrix values', inJob('node-shard', "'metadata-only / node-shard'", "format('metadata-only / node-shard ({0})', matrix.node)")],
    ['FULL build name reorders the required label', inJob('build-and-test', "format('build-and-test ({0}, {1})', matrix.os, matrix.node)", "format('build-and-test ({1}, {0})', matrix.os, matrix.node)")],
    ['FULL shard name drops the shard number', inJob('node-shard', "format('node-shard ({0}, {1})', matrix.node, matrix.shard)", "format('node-shard ({0})', matrix.node)")],
  ];
  for (const [label, mutate] of mutations) {
    const mutated = mutate(CI_WORKFLOW_SOURCE);
    assert.notEqual(mutated, CI_WORKFLOW_SOURCE, `negative control "${label}" must actually mutate ci.yml`);
    assert.throws(() => assertC1aEventContract(mutated), `negative control "${label}" must fail`);
  }
});
