import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyHighRiskPath,
  classifyHighRiskPaths,
  findRevertsWithin14Days,
  formatQueueQuotaSnapshot,
  HIGH_RISK_RULES,
  main,
  summarize,
} from './pr-size-observation.mjs';

const WORKTREE_TMP = resolve(fileURLToPath(new URL('../tmp', import.meta.url)));
const createdDirs = [];

function makeWorktreeTemp(prefix) {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const dir = mkdtempSync(join(WORKTREE_TMP, prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length) {
    rmSync(createdDirs.pop(), { recursive: true, force: true });
  }
});

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

test('HIGH_RISK_RULES covers the four owner-specified policy classes', () => {
  const classes = new Set(HIGH_RISK_RULES.map((rule) => rule.className));
  assert.deepEqual(classes, new Set(['trust', 'security', 'protocol', 'ci-harness-policy']));
});

test('classifyHighRiskPath matches representative repo paths across all 4 classes', () => {
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/runtime/trust/role-proof.ts'), ['trust']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/trust-ledger.ts'), ['trust']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/agy-run-trust.ts'), ['trust']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/remote-action-trust.ts'), ['trust']);

  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/auth-login.ts'), ['security']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/secrets.ts'), ['security']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/secret-scrubber.ts'), ['security']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/agy-cage-policy.ts'), ['security']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/runtime/identity/operator-grant.ts'), ['security']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/runtime/mcp-http/oauth/token.ts'), ['security', 'protocol']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/skills/harness/security/SKILL.md'), ['security', 'ci-harness-policy']);

  assert.deepEqual(classifyHighRiskPath('packages/remote-protocol/src/schemas/v1.ts'), ['protocol']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a-runtime/src/protocol-local.ts'), ['protocol']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/runtime/mcp/server.ts'), ['protocol']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/runtime/mcp-central-policy.ts'), ['protocol']);
  assert.deepEqual(classifyHighRiskPath('packages/track/src/mcp/server.ts'), ['protocol']);

  assert.deepEqual(classifyHighRiskPath('.github/workflows/ci.yml'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('scripts/check-prod-lines.mjs'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('scripts/prod-lines-policy.mjs'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('scripts/check-no-python.mjs'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('scripts/audit-commit-identity.mjs'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/skills/harness/review/SKILL.md'), ['ci-harness-policy']);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/policy-precedence.ts'), ['ci-harness-policy']);

  assert.deepEqual(classifyHighRiskPath('packages/focus/src/components/Card.vue'), []);
  assert.deepEqual(classifyHighRiskPath('packages/h2a/src/status-bar-writer.ts'), []);
  assert.deepEqual(classifyHighRiskPath('README.md'), []);
});

test('classifyHighRiskPaths reports classes, matched paths, and mixed non-risk status', () => {
  const mixed = classifyHighRiskPaths([
    'packages/h2a/src/runtime/trust/role-proof.ts',
    'packages/focus/src/components/Card.vue',
  ]);
  assert.equal(mixed.highRisk, true);
  assert.deepEqual(mixed.classes, ['trust']);
  assert.deepEqual(mixed.paths, ['packages/h2a/src/runtime/trust/role-proof.ts']);
  assert.equal(mixed.mixedWithNonRisk, true);

  const dedicated = classifyHighRiskPaths([
    '.github/workflows/ci.yml',
    'scripts/check-prod-lines.mjs',
  ]);
  assert.equal(dedicated.highRisk, true);
  assert.deepEqual(dedicated.classes, ['ci-harness-policy']);
  assert.equal(dedicated.mixedWithNonRisk, false);

  const normal = classifyHighRiskPaths(['packages/h2a/src/status-bar-writer.ts']);
  assert.equal(normal.highRisk, false);
  assert.deepEqual(normal.classes, []);
  assert.deepEqual(normal.paths, []);
  assert.equal(normal.mixedWithNonRisk, false);
});

test('findRevertsWithin14Days detects reverts by SHA or PR title within 14 days only', () => {
  const prs = [
    {
      number: 100,
      title: 'feat(alpha): add retry helper',
      mergedAt: '2026-12-20T12:00:00Z',
      mergeCommitOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      commits: { nodes: [] },
    },
    {
      number: 101,
      title: 'feat(beta): add cache key',
      mergedAt: '2026-12-20T12:00:00Z',
      mergeCommitOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      commits: { nodes: [] },
    },
    {
      number: 102,
      title: 'feat(gamma): clean log line',
      mergedAt: '2026-12-20T12:00:00Z',
      mergeCommitOid: 'cccccccccccccccccccccccccccccccccccccccc',
      commits: { nodes: [] },
    },
  ];
  const gitReverts = [
    {
      sha: '1111111111111111111111111111111111111111',
      date: '2027-01-02T12:00:00Z', // 13 days later -> IN window
      subject: 'Revert "feat(alpha): add retry helper"',
      revertedShas: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    },
    {
      sha: '2222222222222222222222222222222222222222',
      date: '2027-01-04T12:00:01Z', // >14 days later -> OUT of window
      subject: 'Revert "feat(beta): add cache key"',
      revertedShas: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    },
  ];

  const found = findRevertsWithin14Days(prs, gitReverts);
  assert.equal(found.has(100), true);
  assert.equal(found.get(100).length, 1);
  assert.equal(found.get(100)[0].sha, '1111111111111111111111111111111111111111');
  assert.equal(found.has(101), false);
  assert.equal(found.has(102), false);
});

test('summarize computes Q1 caps, Q2 risk flags, and Q4 5-indicator fields without fabricating missing data', () => {
  const prs = [
    {
      number: 10,
      title: 'feat(trust): tighten role proof',
      createdAt: '2026-12-21T10:00:00Z',
      mergedAt: '2026-12-21T12:00:00Z',
      prodLines: 320,
      baseRefOid: 'b1',
      headRefOid: 'h1',
      touchedPaths: ['packages/h2a/src/runtime/trust/role-proof.ts', 'packages/focus/src/Card.vue'],
      reviews: { totalCount: 1 },
      commits: {
        totalCount: 35,
        nodes: Array.from({ length: 35 }, (_, i) => ({
          commit: { parents: { totalCount: 1 }, messageHeadline: `feat: step ${i + 1}` },
        })),
      },
    },
    {
      number: 11,
      title: 'refactor: rename imports across packages',
      createdAt: '2026-12-22T10:00:00Z',
      mergedAt: '2026-12-22T11:00:00Z',
      prodLines: 40,
      baseRefOid: 'b2',
      headRefOid: 'h2',
      touchedPaths: ['packages/h2a/src/status-bar-writer.ts'],
      commits: {
        totalCount: 52,
        nodes: Array.from({ length: 52 }, (_, i) => ({
          commit: { parents: { totalCount: 1 }, messageHeadline: `refactor: rename ${i + 1}` },
        })),
      },
    },
  ];
  const ciStats = new Map([
    [10, { runs: 2, elapsedMinutes: 94.5, jobMinutes: 280.2 }],
    [11, { runs: 1, elapsedMinutes: 42.0, jobMinutes: null }],
  ]);
  const reverts14d = new Map([
    [10, [{ sha: 'deadbeef', date: '2026-12-25T10:00:00Z', subject: 'Revert "feat(trust): tighten role proof"' }]],
  ]);
  const snapshot = {
    capturedAt: '2026-12-22T12:00:00Z',
    queuedRuns: 3,
    inProgressRuns: 2,
    rateLimit: {
      core: { limit: 5000, used: 120, remaining: 4880 },
      graphql: { limit: 5000, used: 40, remaining: 4960 },
    },
  };

  const report = summarize(prs, ciStats, () => null, {
    reverts14d,
    snapshot,
    perCommitFindings: { source: 'fixture', totalFindings: 4, pairsReviewed: 12 },
  });

  assert.equal(report.count, 2);
  assert.equal(report.above30Commits, 2);
  assert.equal(report.above50Commits, 1);
  assert.equal(report.highRiskPrs, 1);
  assert.equal(report.highRiskAdvisoryOver300, 1);
  assert.equal(report.highRiskMixed, 1);
  assert.equal(report.totalCiRuns, 3);
  assert.equal(report.totalCiElapsedMinutes, 136.5);
  assert.equal(report.revertsWithin14Days, 1);
  assert.equal(report.githubReviewsTotal, 1);
  assert.deepEqual(report.queueQuotaSnapshot, snapshot);
  assert.deepEqual(report.perCommitFindings, { source: 'fixture', totalFindings: 4, pairsReviewed: 12 });

  const pr10 = report.rows.find((r) => r.pr === 10);
  assert.equal(pr10.commitCapStatus, 'over-30');
  assert.equal(pr10.highRisk, true);
  assert.deepEqual(pr10.highRiskClasses, ['trust']);
  assert.equal(pr10.highRiskAdvisoryOver300, true);
  assert.equal(pr10.highRiskMixedWithNonRisk, true);
  assert.equal(pr10.revertedWithin14Days, true);
  assert.equal(pr10.ciElapsedMinutes, 94.5);
  assert.equal(pr10.ciJobMinutes, 280.2);

  const pr11 = report.rows.find((r) => r.pr === 11);
  assert.equal(pr11.commitCapStatus, 'over-50');
  assert.equal(pr11.highRisk, false);
  assert.equal(pr11.revertedWithin14Days, false);
  assert.equal(pr11.ciJobMinutes, null);
});

test('summarize defaults perCommitFindings to source-gap when not provided', () => {
  const report = summarize([], new Map(), () => null);
  assert.equal(report.perCommitFindings.source, 'source-gap');
  assert.equal(report.perCommitFindings.totalFindings, null);
  assert.equal(report.queueQuotaSnapshot, null);
  assert.equal(report.revertsWithin14Days, 0);
});

test('formatQueueQuotaSnapshot renders one-shot snapshot line', () => {
  const text = formatQueueQuotaSnapshot({
    capturedAt: '2026-12-22T12:00:00Z',
    queuedRuns: 6,
    inProgressRuns: 4,
    rateLimit: {
      core: { limit: 5000, used: 200, remaining: 4800 },
      graphql: { limit: 5000, used: 15, remaining: 4985 },
    },
  });
  assert.match(text, /queued=6/);
  assert.match(text, /in_progress=4/);
  assert.match(text, /core=4800\/5000/);
  assert.match(text, /graphql=4985\/5000/);
});

test('CLI --fixture --json includes Q1-Q4 fields and supports --findings file', () => {
  const dir = makeWorktreeTemp('pr-obs-cli-');
  const fixturePath = join(dir, 'fixture.json');
  const findingsPath = join(dir, 'findings.json');
  writeFileSync(
    fixturePath,
    JSON.stringify({
      prs: [
        {
          number: 42,
          title: 'feat(security): add guard',
          createdAt: '2026-12-21T08:00:00Z',
          mergedAt: '2026-12-21T10:00:00Z',
          prodLines: 120,
          touchedPaths: ['packages/h2a-runtime/src/secrets.ts'],
          ciRuns: 1,
          ciElapsedMinutes: 48.0,
          commits: {
            totalCount: 12,
            nodes: [{ commit: { parents: { totalCount: 1 }, messageHeadline: 'feat: guard' } }],
          },
        },
      ],
      snapshot: {
        capturedAt: '2026-12-21T10:05:00Z',
        queuedRuns: 1,
        inProgressRuns: 1,
        rateLimit: {
          core: { limit: 5000, used: 10, remaining: 4990 },
          graphql: { limit: 5000, used: 5, remaining: 4995 },
        },
      },
    }),
  );
  writeFileSync(findingsPath, JSON.stringify({ source: 'track-export', totalFindings: 3, pairsReviewed: 6 }));

  const out = [];
  const origLog = console.log;
  console.log = (...args) => out.push(args.join(' '));
  try {
    const code = main(['--fixture', fixturePath, '--findings', findingsPath, '--json', '--skip-git-reverts']);
    assert.equal(code, 0);
  } finally {
    console.log = origLog;
  }

  const parsed = JSON.parse(out.join('\n'));
  assert.equal(parsed.count, 1);
  assert.equal(parsed.highRiskPrs, 1);
  assert.equal(parsed.totalCiElapsedMinutes, 48.0);
  assert.equal(parsed.queueQuotaSnapshot.queuedRuns, 1);
  assert.deepEqual(parsed.perCommitFindings, { source: 'track-export', totalFindings: 3, pairsReviewed: 6 });
});

test('local git revert scan detects revert within 14 days on temp repo', () => {
  const dir = makeWorktreeTemp('pr-obs-git-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(dir, 'a.txt'), 'v1\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-m', 'feat(core): initial commit']);
  const origSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['revert', '--no-edit', origSha]);
  const revertDate = git(dir, ['show', '-s', '--format=%aI', 'HEAD']);

  const prs = [
    {
      number: 7,
      title: 'feat(core): initial commit',
      createdAt: revertDate,
      mergedAt: revertDate,
      mergeCommitOid: origSha,
      commits: { nodes: [] },
    },
  ];
  const origCwd = process.cwd();
  process.chdir(dir);
  try {
    const report = summarize(prs, new Map(), () => null);
    assert.equal(report.revertsWithin14Days, 1);
    assert.equal(report.rows[0].revertedWithin14Days, true);
  } finally {
    process.chdir(origCwd);
  }
});
