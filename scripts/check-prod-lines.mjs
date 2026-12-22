#!/usr/bin/env node
// Production-line gate (increment A0, ticket rhanka/h2a#826, design section 6;
// owner decision decision:pr-and-commit-size-2026-12, D1 advisory-commit, 2026-12-19).
// Prints a GitHub ::warning:: if any non-merge commit adds more than 150 production lines
// (advisory target, non-blocking). Fails a PR if a merge commit differs from the automatic
// merge on production-path files (G0 integrity check; stays blocking), except the exact reviewed
// merge SHAs listed in ACCEPTED_MERGES of prod-lines-policy.mjs.
// Production lines = added lines in files outside the excluded classes:
// tests (*.test.* / *.spec.*, test[s]/__tests__ dirs, test-* harness files),
// fixtures (fixtures/__fixtures__ dirs), docs (docs dir, *.md/*.rst/...),
// and generated bundles or build output (dist/build/vendor/generated/focus-vendor dirs,
// *.min.*, *.map, *.bundle.*, *.generated.*, lockfiles, *.tsbuildinfo).
// Binary rows count 0. Every other added line counts, comments included.
// Usage: node scripts/check-prod-lines.mjs [--base <ref>] [--head <ref>] [--limit <n>]
//   [--pr <n>] [--exemptions <path>]
// CI (increment C4a): --ci --base <sha> --head <sha> --pr <n>, each exactly once. --base is the
// first parent of the event merge $GITHUB_SHA (--head its second); --head and --pr equal the
// pull_request payload at $GITHUB_EVENT_PATH, whose base SHA is audit-only. Fixed 150 limit,
// script-relative exemptions whose bytes must match the blob pinned in prod-lines-policy.mjs (G3).
// Base defaults to $GITHUB_BASE_SHA, then $PROD_LINES_BASE, then origin/main.
// Exit: 0 when merge-commit integrity passes (even if a commit warns above limit),
// 1 on a blocking merge-commit integrity failure, 2 on errors.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readInventory, readNumstatZ } from './prod-lines-diff.mjs';
import { ACCEPTED_MERGES, EXEMPTIONS_BLOB } from './prod-lines-policy.mjs';

export const MAX_PRODUCTION_LINES = 150;
export const DEFAULT_EXEMPTIONS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'prod-lines-exemptions.json');
const HEX_SHA_40 = /^[0-9a-f]{40}$/;

const EXCLUDED_DIRS = new Set([
  'test', 'tests', '__tests__', '__snapshots__', 'fixtures', '__fixtures__',
  'docs', 'doc', 'vendor', 'dist', 'build', 'out', 'target', 'generated', 'focus-vendor',
  'node_modules', 'coverage', 'tmp', '.h2a-tmp', '.qual-tmp',
]);
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'Cargo.lock', 'go.sum',
]);
const DOC_FILE = /\.(md|markdown|mdx|rst|adoc)$/i;
const TEST_FILE = /(^test[-_.])|([-_.](test|spec)[-_.])|([-_.]test$)/;
const GENERATED_FILE = /(\.min\.(js|css|mjs|cjs)$)|(\.map$)|(\.bundle\.)|(\.generated\.)|(\.tsbuildinfo$)|(\.snap$)/i;

function normalizePath(raw) {
  return String(raw ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
}

export function isProductionPath(raw) {
  const path = normalizePath(raw);
  if (!path) return false;
  const parts = path.split('/').filter(Boolean);
  const base = parts[parts.length - 1];
  if (parts.some((part) => EXCLUDED_DIRS.has(part))) return false;
  if (LOCKFILES.has(base) || DOC_FILE.test(base)) return false;
  if (TEST_FILE.test(base) || GENERATED_FILE.test(base)) return false;
  return true;
}

/** Legacy projection of the strict reader to { path, oldPath, additions }; only this wrapper
 * tolerates separator padding. Malformed nonempty input throws (G1a). */
export function parseNumstatZ(text) {
  return readNumstatZ(text, { padding: true }).map(({ path, oldPath, additions }) => ({ path, oldPath, additions }));
}

function assertRule(ok, message) {
  if (!ok) throw new Error(message);
}

const ENTRY_KEYS = ['pr', 'lot', 'headSha', 'ceiling', 'review', 'paths'];

/** Git blob SHA-1 of raw bytes (`git hash-object` without filters). */
export function gitBlobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function validateExemption(entry, index) {
  const tag = `exemption[${index}]`;
  assertRule(entry && typeof entry === 'object' && !Array.isArray(entry), `${tag} must be an object`);
  const unknown = Object.keys(entry).filter((key) => !ENTRY_KEYS.includes(key));
  assertRule(unknown.length === 0, `${tag} has unexpected keys: ${unknown.join(', ')}`);
  assertRule(Number.isInteger(entry.pr) && entry.pr >= 1, `${tag}.pr must be a positive integer`);
  assertRule(typeof entry.lot === 'string' && entry.lot.trim(), `${tag}.lot must be a non-empty string`);
  assertRule(typeof entry.headSha === 'string' && HEX_SHA_40.test(entry.headSha), `${tag}.headSha must be 40-char hex`);
  assertRule(Number.isInteger(entry.ceiling) && entry.ceiling >= 1, `${tag}.ceiling must be a positive integer`);
  assertRule(typeof entry.review === 'string' && entry.review.trim(), `${tag}.review must be a non-empty string`);
  assertRule(Array.isArray(entry.paths) && entry.paths.length > 0, `${tag}.paths must be a non-empty array`);
  assertRule(entry.paths.every((p) => typeof p === 'string' && p), `${tag}.paths must hold non-empty strings`);
  const paths = entry.paths.map(normalizePath);
  const validPaths = new Set(paths).size === paths.length && paths.every((p) => isProductionPath(p));
  assertRule(validPaths, `${tag}.paths must list unique production paths`);
  return {
    pr: entry.pr,
    lot: entry.lot.trim(),
    headSha: entry.headSha,
    ceiling: entry.ceiling,
    review: entry.review.trim(),
    paths,
  };
}

/** With `blob`, the bytes read must hash to that pinned Git blob before they are parsed (G3). */
export function loadExemptions(filePath = DEFAULT_EXEMPTIONS_PATH, { blob = null } = {}) {
  const bytes = readFileSync(filePath);
  const actual = gitBlobSha(bytes);
  assertRule(blob === null || actual === blob, `exemptions file ${filePath} is blob ${actual}, pinned ${blob}`);
  const parsed = JSON.parse(bytes.toString('utf8'));
  const shape = parsed && typeof parsed === 'object' && Array.isArray(parsed.exemptions);
  assertRule(shape && Object.keys(parsed).length === 1, `exemptions file ${filePath} requires only an exemptions array`);
  const entries = parsed.exemptions.map(validateExemption);
  const keys = new Set(entries.map((e) => `${e.pr}:${e.headSha}`));
  assertRule(keys.size === entries.length, `exemptions file ${filePath} repeats a PR/head exemption key`);
  return entries;
}

export function findExemption(exemptions, { pr, headSha, paths }) {
  if (!Number.isInteger(pr) || pr < 1 || typeof headSha !== 'string' || !HEX_SHA_40.test(headSha)) return null;
  const counted = new Set(paths.map(normalizePath));
  for (const entry of exemptions) {
    if (entry.pr !== pr || entry.headSha !== headSha) continue;
    const allowed = entry.paths.map(normalizePath);
    if (allowed.length === counted.size && allowed.every((p) => counted.has(p))) return entry;
  }
  return null;
}

export function evaluate(entries, limit = MAX_PRODUCTION_LINES, options = {}) {
  const files = entries
    .filter((entry) => isProductionPath(entry.path) && entry.additions > 0)
    .sort((a, b) => b.additions - a.additions || a.path.localeCompare(b.path));
  const total = files.reduce((sum, entry) => sum + entry.additions, 0);
  // T (design r2 section 1): raw textual additions plus deletions across all paths, before move correction.
  const rawTotal = entries.reduce((sum, entry) => sum + (entry.rawAdditions ?? entry.additions) + (entry.deletions ?? 0), 0);
  assertRule(Number.isSafeInteger(total) && Number.isSafeInteger(rawTotal), 'production line totals overflow a safe integer');
  if (total <= limit) return { total, rawTotal, limit, ok: true, files, exemption: null };
  const paths = files.map((file) => file.path);
  const match = findExemption(options.exemptions ?? [], { pr: options.pr, headSha: options.headSha, paths });
  const exemption = match && total <= match.ceiling ? match : null;
  return { total, rawTotal, limit, ok: Boolean(exemption), files, exemption };
}

const HEX_TREE_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_DIFF_BUFFER = 67108864;

function listCommits(base, head, cwd) {
  const out = git(['rev-list', '--parents', '--reverse', `${base}..${head}`], { cwd }).trim();
  if (!out) return [];
  return out.split('\n').map((line) => {
    const [sha, ...parents] = line.split(' ');
    return { sha, parents };
  });
}

function checkMergeCommit(sha, parents, cwd) {
  assertRule(parents.length === 2, `merge commit ${sha} has ${parents.length} parents; only 2-parent merges are supported`);
  const mt = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '-z', parents[0], parents[1]], {
    cwd, encoding: 'utf8', maxBuffer: MAX_DIFF_BUFFER,
  });
  if (mt.error) throw new Error(`git merge-tree failed: ${mt.error.message}`);
  if (mt.status !== 0 && mt.status !== 1) throw new Error(`git merge-tree failed for ${sha}: ${String(mt.stderr || '').trim()}`);
  const tokens = mt.stdout.split('\0');
  const autoTree = tokens[0];
  assertRule(HEX_TREE_SHA.test(autoTree), `git merge-tree returned invalid tree for ${sha}`);
  const commitTree = git(['rev-parse', '--verify', `${sha}^{tree}`], { cwd }).trim();
  const changed = new Set();
  if (mt.status === 1) {
    for (let i = 1; i < tokens.length && tokens[i] !== ''; i++) changed.add(tokens[i]);
  }
  if (autoTree !== commitTree) {
    const diffOut = git(['diff-tree', '-r', '--name-only', '-z', '--no-renames', autoTree, commitTree], { cwd, maxBuffer: MAX_DIFF_BUFFER });
    for (const part of diffOut.split('\0')) if (part) changed.add(part);
  }
  const prodPaths = [...changed].filter((p) => isProductionPath(p)).sort();
  const accepted = prodPaths.length > 0 && ACCEPTED_MERGES.includes(sha);
  return { sha, merge: true, total: 0, ok: prodPaths.length === 0 || accepted, accepted, prodPaths, files: [] };
}

/** Per-commit gate (G0, D1 advisory-commit 2026-12-19): non-merge commits over limit are
 * reported in `overCommits` as advisory warnings; merge commits differing from the automatic
 * merge on production paths stay blocking in `badMerges`. Exemptions keep PR-head scope. */
export function evaluateCommits(base, head, limit = MAX_PRODUCTION_LINES, options = {}) {
  const { pr = null, exemptions = [], cwd = process.cwd() } = options;
  const prInv = readInventory(base, head, { cwd, isProductionPath });
  const prResult = evaluate(prInv.rows, limit, { pr, headSha: prInv.head, exemptions });
  const commits = listCommits(prInv.mergeBase, prInv.head, cwd).map(({ sha, parents }) => {
    if (parents.length === 0) throw new Error(`root commit ${sha} is not supported`);
    if (parents.length > 1) return checkMergeCommit(sha, parents, cwd);
    const inv = readInventory(parents[0], sha, { cwd, isProductionPath });
    const res = evaluate(inv.rows, limit);
    return { sha, merge: false, total: res.total, ok: res.ok, prodPaths: [], files: res.files };
  });
  const badMerges = commits.filter((c) => c.merge && !c.ok);
  const overCommits = commits.filter((c) => !c.merge && !c.ok);
  const exemption = overCommits.length > 0 && prResult.exemption ? prResult.exemption : null;
  const ok = badMerges.length === 0;
  return { ...prResult, ok, exemption, commits, badMerges, overCommits };
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', ...options });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr || '').trim()}`);
  return result.stdout;
}

/** Strict `--ci` inputs: no overrides, no defaults, verified against the event payload and
 * the event merge GITHUB_SHA = (--base, --head). GITHUB_SHA must resolve from this worktree. */
export function parseCiArgs(argv, env = process.env) {
  const values = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2);
    assertRule(['base', 'head', 'pr'].includes(key) && argv[i].startsWith('--'), `--ci rejects ${argv[i]}`);
    assertRule(!(key in values), `--ci rejects duplicate ${argv[i]}`);
    values[key] = argv[i + 1] ?? '';
  }
  const { base, head, pr } = values;
  assertRule(HEX_SHA_40.test(base ?? '') && HEX_SHA_40.test(head ?? ''), '--ci requires --base and --head as 40-char hex SHAs');
  assertRule(/^[1-9]\d*$/.test(pr ?? ''), '--ci requires a positive --pr');
  assertRule(env.GITHUB_EVENT_PATH, '--ci requires GITHUB_EVENT_PATH');
  const merge = env.GITHUB_SHA ?? '';
  assertRule(HEX_SHA_40.test(merge), '--ci requires GITHUB_SHA as a 40-char hex SHA');
  assertRule(typeof env.GITHUB_REPOSITORY === 'string' && env.GITHUB_REPOSITORY, '--ci requires GITHUB_REPOSITORY');
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request ?? {};
  // --base is B, the first parent of the event merge; the event base SHA (E) is audit-only.
  const sha = event.base?.sha;
  const matches = typeof sha === 'string' && HEX_SHA_40.test(sha) && event.base?.ref === 'main'
    && event.base?.repo?.full_name === env.GITHUB_REPOSITORY && event.head?.sha === head && event.number === Number(pr);
  assertRule(matches, '--ci inputs do not match the pull_request event payload');
  assertRule(git(['rev-parse', '--verify', 'HEAD^{commit}']).trim() === base, '--ci requires the worktree HEAD to equal --base');
  const parents = git(['rev-list', '--parents', '-n', '1', merge]).trim();
  assertRule(parents === `${merge} ${base} ${head}`, '--ci requires GITHUB_SHA to be the merge of --base then --head');
  return { base, head, pr: Number(pr) };
}

export function main(argv = process.argv.slice(2), env = process.env, blob = null) {
  if (argv[0] === '--ci') {
    try {
      const ci = parseCiArgs(argv.slice(1), env);
      return main(['--base', ci.base, '--head', ci.head, '--pr', String(ci.pr)], {}, EXEMPTIONS_BLOB);
    } catch (error) {
      console.error(`check-prod-lines: ${error.message}`);
      return 2;
    }
  }
  let base = env.GITHUB_BASE_SHA || env.PROD_LINES_BASE || 'origin/main';
  let head = 'HEAD';
  let limit = MAX_PRODUCTION_LINES;
  let pr = null;
  let exemptionsPath = DEFAULT_EXEMPTIONS_PATH;
  const knownFlags = ['--base', '--head', '--limit', '--pr', '--exemptions'];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!knownFlags.includes(flag) || !value || value.startsWith('--')) {
      const usage = '[--base <ref>] [--head <ref>] [--limit <n>] [--pr <n>] [--exemptions <path>]';
      console.error(`check-prod-lines: usage: node scripts/check-prod-lines.mjs ${usage} (got ${flag ?? ''})`);
      return 2;
    }
    if (flag === '--base') base = value;
    else if (flag === '--head') head = value;
    else if (flag === '--limit') limit = Number(value);
    else if (flag === '--pr') pr = Number(value);
    else exemptionsPath = value;
    i++;
  }
  if (!Number.isInteger(limit) || limit < 1) {
    console.error(`check-prod-lines: --limit must be a positive integer (got ${limit})`);
    return 2;
  }
  if (pr !== null && (!Number.isInteger(pr) || pr < 1)) {
    console.error(`check-prod-lines: --pr must be a positive integer (got ${pr})`);
    return 2;
  }
  try {
    const exemptions = loadExemptions(exemptionsPath, { blob });
    const result = evaluateCommits(base, head, limit, { pr, exemptions });
    console.log(`Production lines added: ${result.total} (limit ${result.limit})`);
    for (const file of result.files) console.log(`  ${file.additions}\t${file.path}`);
    if (result.commits.length > 0) {
      console.log(`Commits checked: ${result.commits.length} (per-commit limit ${result.limit})`);
      for (const c of result.commits) {
        const mergeTag = c.accepted ? 'merge accepted by reviewed SHA, diff' : 'merge diff';
        const tag = c.merge ? (c.prodPaths.length === 0 ? 'merge ok' : `${mergeTag}: ${c.prodPaths.join(', ')}`) : `${c.total} lines`;
        console.log(`  ${c.sha.slice(0, 12)}\t${tag}`);
      }
    }
    if (result.exemption) {
      const ex = result.exemption;
      const scope = `PR #${ex.pr} lot ${ex.lot} head ${ex.headSha}`;
      console.log(`Exemption applied: ${scope} (${result.total}/${ex.ceiling} lines; ${ex.review})`);
    }
    if (!result.exemption) {
      for (const c of result.overCommits) {
        console.error(`::warning::Commit ${c.sha.slice(0, 12)} adds ${c.total} production lines (limit ${result.limit}, +${c.total - result.limit}); split the commit (ticket rhanka/h2a#826, G0).`);
      }
    }
    if (!result.ok) {
      for (const c of result.badMerges) {
        console.error(`::error::Merge commit ${c.sha.slice(0, 12)} differs from automatic merge on production paths: ${c.prodPaths.join(', ')} (G0).`);
      }
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(`check-prod-lines: ${error.message}`);
    return 2;
  }
}

// Compare real paths so a symlinked invocation still runs main().
const invokedAsMain = (() => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedAsMain) process.exitCode = main();
