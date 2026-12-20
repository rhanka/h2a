#!/usr/bin/env node
// Read-only observation script for decision:pr-and-commit-size-2026-12 (D3, Q1-Q4).
// Reports per merged PR: commits (Q1 soft caps 30/50), production lines, high-risk
// classes (Q2: trust, security, protocol, ci-harness-policy; 300 advisory), and the
// 5 review-clause indicators (Q4): CI elapsed/job time, one-shot queue/API snapshot,
// open-to-merge lead time, reverts within 14 days, and review findings (source-gap
// when external). Node built-ins only; minimal batched `gh api` calls (no polling).
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isProductionPath } from './check-prod-lines.mjs';
import { readInventory } from './prod-lines-diff.mjs';

const REVERT_RE = /^(revert\b(\([^)]*\))?:?|Revert\s+")/i;
const REVERT_TITLE_RE = /^Revert\s+"([^"]+)"/i;
const REVERT_SHA_RE = /This reverts commit ([0-9a-f]{7,40})\b/gi;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export const HIGH_RISK_RULES = [
  {
    className: 'trust',
    patterns: [
      /^packages\/h2a\/src\/runtime\/trust\//,
      /^packages\/h2a-runtime\/src\/(?:.*-)?trust(?:[-.].+)?\.ts$/,
      /^packages\/h2a-runtime\/src\/agy-(?:grant-journal|enforcement-manifest.*)\.ts$/,
      /^packages\/h2a\/src\/(?:confiance|signature|authority|governance-boundary)\.ts$/,
    ],
  },
  {
    className: 'security',
    patterns: [
      /^packages\/h2a-runtime\/src\/(?:agy-)?auth[-.].+\.ts$/,
      /^packages\/h2a-runtime\/src\/(?:cred-.+|secrets?|secret-scrubber|cage-polic.+|agy-cage-.+|session-content-policy-proof)\.ts$/,
      /^packages\/h2a\/src\/runtime\/identity\//,
      /^packages\/h2a\/src\/runtime\/mcp-http\/oauth\//,
      /^packages\/h2a\/skills\/harness\/security\//,
      /^scripts\/audit-security-debt\.mjs$/,
    ],
  },
  {
    className: 'protocol',
    patterns: [
      /^packages\/remote-protocol\//,
      /^packages\/h2a-runtime\/src\/protocol-.+\.ts$/,
      /^packages\/h2a\/src\/runtime\/(?:mcp|mcp-registry|mcp-http)\//,
      /^packages\/h2a\/src\/runtime\/mcp-central.*\.ts$/,
      /^packages\/h2a-runtime\/src\/central-mcp\.ts$/,
      /^packages\/track\/src\/mcp\//,
    ],
  },
  {
    className: 'ci-harness-policy',
    patterns: [
      /^\.github\/workflows\//,
      /^packages\/h2a\/(?:skills|schema|src\/vendor)\/harness\//,
      /^packages\/h2a\/src\/policy-precedence\.ts$/,
      /^packages\/h2a-runtime\/src\/cli-upgrade-policy.*\.ts$/,
      /^scripts\/(?:check-prod-lines\.mjs|prod-lines-.+\.(?:mjs|json)|check-no-python\..+|audit-commit-identity\.mjs|pr-size-observation\.mjs)$/,
    ],
  },
];

const norm = (raw) => String(raw ?? '').replaceAll('\\', '/').replace(/^\.\//, '');

export function classifyHighRiskPath(rawPath) {
  const path = norm(rawPath);
  if (!path) return [];
  return HIGH_RISK_RULES.filter((r) => r.patterns.some((re) => re.test(path))).map((r) => r.className);
}

export function classifyHighRiskPaths(paths = []) {
  const classes = new Set();
  const matched = [];
  let hasNonRisk = false;
  for (const raw of paths) {
    const path = norm(raw);
    if (!path) continue;
    const hit = classifyHighRiskPath(path);
    if (hit.length) {
      matched.push(path);
      for (const cls of hit) classes.add(cls);
    } else if (isProductionPath(path)) {
      hasNonRisk = true;
    }
  }
  return { highRisk: matched.length > 0, classes: [...classes], paths: matched, mixedWithNonRisk: matched.length > 0 && hasNonRisk };
}

function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))];
}

function ghApi(args) {
  const res = spawnSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (res.error) throw new Error(`gh api failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`gh api ${args[0]} failed: ${String(res.stderr || '').trim()}`);
  return JSON.parse(res.stdout);
}

function parseArgs(argv) {
  const opts = { repo: 'rhanka/h2a', since: '2026-12-20', until: null, limit: 100, json: false, fixture: null, findings: null, skipCi: false, skipSnapshot: false, skipGitReverts: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--json') { opts.json = true; continue; }
    if (flag === '--skip-ci') { opts.skipCi = true; continue; }
    if (flag === '--skip-snapshot') { opts.skipSnapshot = true; continue; }
    if (flag === '--skip-git-reverts') { opts.skipGitReverts = true; continue; }
    const val = argv[++i];
    if (!val) throw new Error(`missing value for ${flag}`);
    if (flag === '--repo') opts.repo = val;
    else if (flag === '--since') opts.since = val;
    else if (flag === '--until') opts.until = val;
    else if (flag === '--limit') opts.limit = Number(val);
    else if (flag === '--fixture') opts.fixture = val;
    else if (flag === '--findings') opts.findings = val;
    else throw new Error(`unknown flag: ${flag}`);
  }
  if (!DATE_RE.test(opts.since)) throw new Error(`invalid --since date: ${opts.since}`);
  if (opts.until && !DATE_RE.test(opts.until)) throw new Error(`invalid --until date: ${opts.until}`);
  if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 500) throw new Error(`invalid --limit: ${opts.limit}`);
  return opts;
}

function fetchMergedPrs(opts) {
  const range = opts.until ? `${opts.since}..${opts.until}` : `>=${opts.since}`;
  const query = `query($q: String!, $first: Int!, $after: String) {
    search(query: $q, type: ISSUE, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest {
        number title createdAt mergedAt additions deletions baseRefOid headRefOid
        mergeCommit { oid } reviews { totalCount }
        commits(first: 100) { totalCount nodes { commit { parents { totalCount } messageHeadline } } }
      } }
    }
  }`;
  const prs = [];
  for (let after = null; prs.length < opts.limit; ) {
    const args = ['graphql', '-f', `query=${query}`, '-f', `q=repo:${opts.repo} is:pr is:merged base:main merged:${range}`, '-F', `first=${Math.min(30, opts.limit - prs.length)}`];
    if (after) args.push('-f', `after=${after}`);
    const conn = ghApi(args).data?.search;
    if (!conn) break;
    for (const node of conn.nodes ?? []) if (node?.number) prs.push(node);
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  return prs.slice(0, opts.limit);
}

function fetchCiRunStats(opts, prs) {
  const byPr = new Map();
  if (opts.skipCi || !prs.length) return byPr;
  const createdMin = prs.map((p) => p.createdAt).sort()[0]?.slice(0, 10) ?? opts.since;
  const maxDate = opts.until ?? new Date().toISOString().slice(0, 10);
  const byHead = new Map(prs.map((p) => [p.headRefOid, p.number]));
  for (let page = 1; page <= 5; page++) {
    const runs = ghApi([`repos/${opts.repo}/actions/workflows/ci.yml/runs?event=pull_request&created=${createdMin}..${maxDate}&per_page=100&page=${page}`]).workflow_runs ?? [];
    for (const run of runs) {
      const nums = new Set((run.pull_requests ?? []).map((p) => p.number));
      if (byHead.has(run.head_sha)) nums.add(byHead.get(run.head_sha));
      const start = Date.parse(run.run_started_at ?? run.created_at ?? '');
      const end = Date.parse(run.updated_at ?? '');
      const elapsed = Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round(((end - start) / 60000) * 10) / 10 : 0;
      for (const n of nums) {
        const cur = byPr.get(n) ?? { runs: 0, elapsedMinutes: 0, jobMinutes: null };
        cur.runs += 1;
        cur.elapsedMinutes = Math.round((cur.elapsedMinutes + elapsed) * 10) / 10;
        byPr.set(n, cur);
      }
    }
    if (runs.length < 100) break;
  }
  return byPr;
}

// One-shot REST snapshot (3 calls total, never polled).
function fetchQueueQuotaSnapshot(opts) {
  if (opts.skipCi || opts.skipSnapshot) return null;
  const queued = ghApi([`repos/${opts.repo}/actions/runs?status=queued&per_page=1`]).total_count ?? null;
  const inProgress = ghApi([`repos/${opts.repo}/actions/runs?status=in_progress&per_page=1`]).total_count ?? null;
  const rl = ghApi(['rate_limit']).resources ?? {};
  const pick = (r) => (r ? { limit: r.limit ?? null, used: r.used ?? null, remaining: r.remaining ?? null } : null);
  return { capturedAt: new Date().toISOString(), queuedRuns: queued, inProgressRuns: inProgress, rateLimit: { core: pick(rl.core), graphql: pick(rl.graphql) } };
}

export function formatQueueQuotaSnapshot(snapshot) {
  if (!snapshot) return 'Snapshot: skipped/unavailable';
  const fmt = (r) => (r ? `${r.remaining}/${r.limit}` : 'n/a');
  return `Snapshot (${snapshot.capturedAt}): queued=${snapshot.queuedRuns ?? 'n/a'} in_progress=${snapshot.inProgressRuns ?? 'n/a'} core=${fmt(snapshot.rateLimit?.core)} graphql=${fmt(snapshot.rateLimit?.graphql)}`;
}

function scanLocalGitReverts(prs) {
  if (!prs.length) return [];
  const res = spawnSync('git', ['log', '--grep=This reverts commit', '--grep=^Revert ', '-i', '--format=%H%x1f%aI%x1f%s%x1f%b%x1e'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.error || res.status !== 0) return [];
  return res.stdout.split('\x1e').map((rec) => rec.trim()).filter(Boolean).map((rec) => {
    const [sha, date, subject, body = ''] = rec.split('\x1f');
    const revertedShas = [...body.matchAll(REVERT_SHA_RE)].map((m) => m[1].toLowerCase());
    return { sha, date, subject, revertedShas };
  });
}

export function findRevertsWithin14Days(prs, gitReverts = []) {
  const byPr = new Map();
  for (const pr of prs) {
    const mergedMs = Date.parse(pr.mergedAt ?? '');
    if (!Number.isFinite(mergedMs)) continue;
    const mergeOid = (pr.mergeCommitOid ?? pr.mergeCommit?.oid ?? '').toLowerCase();
    const title = (pr.title ?? '').trim().toLowerCase();
    const hits = gitReverts.filter((rev) => {
      const revMs = Date.parse(rev.date ?? '');
      if (!Number.isFinite(revMs) || revMs < mergedMs || revMs - mergedMs > FOURTEEN_DAYS_MS) return false;
      const shaHit = mergeOid && (rev.revertedShas ?? []).some((s) => mergeOid.startsWith(s) || s.startsWith(mergeOid));
      const m = REVERT_TITLE_RE.exec(rev.subject ?? '');
      const titleHit = m && title && m[1].trim().toLowerCase() === title;
      return Boolean(shaHit || titleHit);
    }).map(({ sha, date, subject }) => ({ sha, date, subject }));
    if (hits.length) byPr.set(pr.number, hits);
  }
  return byPr;
}

function inspectLocalDiff(baseSha, headSha) {
  if (!baseSha || !headSha) return null;
  try {
    const inv = readInventory(baseSha, headSha, { cwd: process.cwd(), isProductionPath });
    return {
      prodLines: inv.rows.filter((r) => isProductionPath(r.path) && r.additions > 0).reduce((s, r) => s + r.additions, 0),
      paths: inv.rows.map((r) => r.path),
    };
  } catch { return null; }
}

const ciEntry = (raw) => (typeof raw === 'number' ? { runs: raw, elapsedMinutes: 0, jobMinutes: null } : (raw ?? { runs: 0, elapsedMinutes: 0, jobMinutes: null }));

export function summarize(prs, ciStats = new Map(), localGit = inspectLocalDiff, options = {}) {
  const reverts14d = options.reverts14d ?? (options.skipGitReverts ? new Map() : findRevertsWithin14Days(prs, scanLocalGitReverts(prs)));
  const rows = prs.map((pr) => {
    const nodes = pr.commits?.nodes ?? [];
    const totalCommits = pr.commits?.totalCount ?? nodes.length;
    const nonMergeCommits = nodes.length ? nodes.filter((n) => (n.commit?.parents?.totalCount ?? 1) <= 1).length : totalCommits;
    const rawLocal = localGit(pr.baseRefOid, pr.headRefOid);
    const localProd = typeof rawLocal === 'number' ? rawLocal : (rawLocal?.prodLines ?? null);
    const prodLines = localProd !== null ? localProd : (pr.prodLines ?? pr.additions ?? 0);
    const risk = classifyHighRiskPaths(rawLocal?.paths ?? pr.touchedPaths ?? []);
    const ci = ciEntry(ciStats.get(pr.number));
    const prReverts14d = reverts14d.get(pr.number) ?? [];
    return {
      pr: pr.number, nonMergeCommits, totalCommits,
      commitCapStatus: nonMergeCommits > 50 ? 'over-50' : nonMergeCommits > 30 ? 'over-30' : null,
      prodLines,
      prodSource: localProd !== null ? 'git' : (pr.prodLines !== undefined ? 'fixture' : 'all-additions'),
      highRisk: risk.highRisk, highRiskClasses: risk.classes, highRiskPaths: risk.paths,
      highRiskAdvisoryOver300: risk.highRisk && prodLines > 300, highRiskMixedWithNonRisk: risk.mixedWithNonRisk,
      minutes: Math.round(((Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 60000) * 10) / 10,
      ciRuns: ci.runs || (pr.ciRuns ?? 0),
      ciElapsedMinutes: ci.elapsedMinutes || (pr.ciElapsedMinutes ?? 0),
      ciJobMinutes: ci.jobMinutes ?? pr.ciJobMinutes ?? null,
      revert: REVERT_RE.test(pr.title ?? '') || nodes.some((n) => REVERT_RE.test(n.commit?.messageHeadline ?? '')),
      revertedWithin14Days: prReverts14d.length > 0, reverts14d: prReverts14d,
      githubReviews: pr.reviews?.totalCount ?? 0, mergedAt: pr.mergedAt,
    };
  });
  const totalCiElapsedMinutes = Math.round(rows.reduce((s, r) => s + r.ciElapsedMinutes, 0) * 10) / 10;
  return {
    count: rows.length,
    medianNonMergeCommits: percentile(rows.map((r) => r.nonMergeCommits), 50),
    above30Commits: rows.filter((r) => r.nonMergeCommits > 30).length,
    above50Commits: rows.filter((r) => r.nonMergeCommits > 50).length,
    medianProdLines: percentile(rows.map((r) => r.prodLines), 50),
    p90ProdLines: percentile(rows.map((r) => r.prodLines), 90),
    highRiskPrs: rows.filter((r) => r.highRisk).length,
    highRiskAdvisoryOver300: rows.filter((r) => r.highRiskAdvisoryOver300).length,
    highRiskMixed: rows.filter((r) => r.highRiskMixedWithNonRisk).length,
    medianMinutes: percentile(rows.map((r) => r.minutes), 50),
    p90Minutes: percentile(rows.map((r) => r.minutes), 90),
    totalCiRuns: rows.reduce((s, r) => s + r.ciRuns, 0),
    totalCiElapsedMinutes,
    reverts: rows.filter((r) => r.revert).length,
    revertsWithin14Days: rows.filter((r) => r.revertedWithin14Days).length,
    githubReviewsTotal: rows.reduce((s, r) => s + r.githubReviews, 0),
    queueQuotaSnapshot: options.snapshot ?? null,
    perCommitFindings: options.perCommitFindings ?? { source: 'source-gap', totalFindings: null, pairsReviewed: null },
    rows,
  };
}

function formatTable(report, opts) {
  const header = `PR size observation (${opts.repo}, merged since ${opts.since}${opts.until ? `..${opts.until}` : ''})`;
  const base = 'Baseline (SOTA.md, pre-2026-12-19): 119 prod lines p50, 3 non-merge commits p50, 217 min p50, 151.7 CI job-min';
  const body = report.rows.map((r) => `#${r.pr}\t${r.nonMergeCommits}/${r.totalCommits}\t${r.prodLines}(${r.prodSource})\t${r.highRisk ? r.highRiskClasses.join(',') : '-'}\t${r.minutes}\t${r.ciRuns}/${r.ciElapsedMinutes}m\t${r.revert ? 'yes' : 'no'}/${r.revertedWithin14Days ? 'yes' : 'no'}`);
  const f = report.perCommitFindings;
  const sum = `Summary: ${report.count} PRs | commits p50=${report.medianNonMergeCommits ?? 'n/a'} (>30:${report.above30Commits}, >50:${report.above50Commits}) | prod p50=${report.medianProdLines ?? 'n/a'} p90=${report.p90ProdLines ?? 'n/a'} | high-risk=${report.highRiskPrs} (>300:${report.highRiskAdvisoryOver300}, mixed:${report.highRiskMixed}) | time p50=${report.medianMinutes ?? 'n/a'}m p90=${report.p90Minutes ?? 'n/a'}m | CI runs=${report.totalCiRuns} elapsed=${report.totalCiElapsedMinutes}m | reverts=${report.reverts} (14d:${report.revertsWithin14Days}) | findings=${f.totalFindings ?? 'source-gap'}(${f.source})`;
  return [header, base, formatQueueQuotaSnapshot(report.queueQuotaSnapshot), '', 'PR\tcommits(nm/tot)\tprod_lines(src)\trisk\topen_to_merge_min\tci(runs/elap)\trevert(in/14d)', ...body, '', sum].join('\n');
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const fixture = opts.fixture ? JSON.parse(readFileSync(opts.fixture, 'utf8')) : null;
  const prs = fixture ? fixture.prs : fetchMergedPrs(opts);
  const ciStats = fixture ? new Map() : fetchCiRunStats(opts, prs);
  const snapshot = fixture ? (fixture.snapshot ?? null) : fetchQueueQuotaSnapshot(opts);
  const perCommitFindings = opts.findings ? JSON.parse(readFileSync(opts.findings, 'utf8')) : (fixture?.perCommitFindings ?? undefined);
  const report = summarize(prs, ciStats, fixture ? () => null : inspectLocalDiff, { snapshot, perCommitFindings, skipGitReverts: opts.skipGitReverts });
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatTable(report, opts));
  return 0;
}

const isMain = (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  try { process.exitCode = main(); } catch (err) { console.error(`pr-size-observation: ${err.message}`); process.exitCode = 2; }
}
