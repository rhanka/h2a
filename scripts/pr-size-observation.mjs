#!/usr/bin/env node
// Read-only observation script for decision:pr-and-commit-size-2026-12 (D3).
// Reports per merged PR since a date: commits, production lines, open-to-merge
// duration, CI runs count, and revert flag. Uses batched `gh api` calls (no deps).
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isProductionPath } from './check-prod-lines.mjs';
import { readInventory } from './prod-lines-diff.mjs';

const REVERT_RE = /^(revert\b|Revert\s+")/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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
  const opts = { repo: 'rhanka/h2a', since: '2026-12-20', until: null, limit: 100, json: false, fixture: null, skipCi: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--json') { opts.json = true; continue; }
    if (flag === '--skip-ci') { opts.skipCi = true; continue; }
    const val = argv[++i];
    if (!val) throw new Error(`missing value for ${flag}`);
    if (flag === '--repo') opts.repo = val;
    else if (flag === '--since') opts.since = val;
    else if (flag === '--until') opts.until = val;
    else if (flag === '--limit') opts.limit = Number(val);
    else if (flag === '--fixture') opts.fixture = val;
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

function fetchCiRunCounts(opts, prs) {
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
      for (const n of nums) byPr.set(n, (byPr.get(n) ?? 0) + 1);
    }
    if (runs.length < 100) break;
  }
  return byPr;
}

function computeLocalProdLines(baseSha, headSha) {
  if (!baseSha || !headSha) return null;
  try {
    const inv = readInventory(baseSha, headSha, { cwd: process.cwd(), isProductionPath });
    return inv.rows.filter((r) => isProductionPath(r.path) && r.additions > 0).reduce((s, r) => s + r.additions, 0);
  } catch { return null; }
}

export function summarize(prs, ciCounts = new Map(), localGit = computeLocalProdLines) {
  const rows = prs.map((pr) => {
    const nodes = pr.commits?.nodes ?? [];
    const totalCommits = pr.commits?.totalCount ?? nodes.length;
    const nonMergeCommits = nodes.length ? nodes.filter((n) => (n.commit?.parents?.totalCount ?? 1) <= 1).length : totalCommits;
    const localProd = localGit(pr.baseRefOid, pr.headRefOid);
    return {
      pr: pr.number, nonMergeCommits, totalCommits,
      prodLines: localProd !== null ? localProd : (pr.prodLines ?? pr.additions ?? 0),
      prodSource: localProd !== null ? 'git' : (pr.prodLines !== undefined ? 'fixture' : 'all-additions'),
      minutes: Math.round(((Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 60000) * 10) / 10,
      ciRuns: ciCounts.get(pr.number) ?? pr.ciRuns ?? 0,
      revert: REVERT_RE.test(pr.title ?? '') || nodes.some((n) => REVERT_RE.test(n.commit?.messageHeadline ?? '')),
      mergedAt: pr.mergedAt,
    };
  });
  return {
    count: rows.length,
    medianNonMergeCommits: percentile(rows.map((r) => r.nonMergeCommits), 50),
    medianProdLines: percentile(rows.map((r) => r.prodLines), 50),
    p90ProdLines: percentile(rows.map((r) => r.prodLines), 90),
    medianMinutes: percentile(rows.map((r) => r.minutes), 50),
    p90Minutes: percentile(rows.map((r) => r.minutes), 90),
    totalCiRuns: rows.reduce((s, r) => s + r.ciRuns, 0),
    reverts: rows.filter((r) => r.revert).length,
    rows,
  };
}

function formatTable(report, opts) {
  const header = `PR size observation (${opts.repo}, merged since ${opts.since}${opts.until ? `..${opts.until}` : ''})`;
  const base = 'Baseline (SOTA.md, pre-2026-12-19): 119 prod lines p50, 3 non-merge commits p50, 217 min p50, 31.4% in 140-150';
  const body = report.rows.map((r) => `#${r.pr}\t${r.nonMergeCommits}/${r.totalCommits}\t${r.prodLines}(${r.prodSource})\t${r.minutes}\t${r.ciRuns}\t${r.revert ? 'yes' : 'no'}`);
  const sum = `Summary: ${report.count} PRs | commits p50=${report.medianNonMergeCommits ?? 'n/a'} | prod p50=${report.medianProdLines ?? 'n/a'} p90=${report.p90ProdLines ?? 'n/a'} | time p50=${report.medianMinutes ?? 'n/a'}m p90=${report.p90Minutes ?? 'n/a'}m | CI runs=${report.totalCiRuns} | reverts=${report.reverts}`;
  return [header, base, '', 'PR\tcommits(nm/tot)\tprod_lines(src)\topen_to_merge_min\tci_runs\trevert', ...body, '', sum].join('\n');
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const prs = opts.fixture ? JSON.parse(readFileSync(opts.fixture, 'utf8')).prs : fetchMergedPrs(opts);
  const ciCounts = opts.fixture ? new Map() : fetchCiRunCounts(opts, prs);
  const report = summarize(prs, ciCounts, opts.fixture ? () => null : computeLocalProdLines);
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatTable(report, opts));
  return 0;
}

const isMain = (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (isMain) {
  try { process.exitCode = main(); } catch (err) { console.error(`pr-size-observation: ${err.message}`); process.exitCode = 2; }
}
