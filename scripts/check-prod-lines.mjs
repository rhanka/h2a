#!/usr/bin/env node
// Production-line gate (increment A0, ticket rhanka/h2a#826, design section 6).
// Fails a PR that adds more than 150 production lines over its base.
// Production lines = added lines in files outside the excluded classes:
// tests (*.test.* / *.spec.*, test[s]/__tests__ dirs, test-* harness files),
// fixtures (fixtures/__fixtures__ dirs), docs (docs dir, *.md/*.rst/...),
// and generated bundles or build output (dist/build/vendor/generated/focus-vendor dirs,
// *.min.*, *.map, *.bundle.*, *.generated.*, lockfiles, *.tsbuildinfo).
// Binary rows count 0. Every other added line counts, comments included.
// Usage: node scripts/check-prod-lines.mjs [--base <ref>] [--head <ref>] [--limit <n>]
// Base defaults to $GITHUB_BASE_SHA, then $PROD_LINES_BASE, then origin/main.
// Exit: 0 at or under the limit, 1 above it, 2 on usage or git errors.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_PRODUCTION_LINES = 150;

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

export function isProductionPath(raw) {
  const path = String(raw ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (!path) return false;
  const parts = path.split('/').filter(Boolean);
  const base = parts[parts.length - 1];
  if (parts.some((part) => EXCLUDED_DIRS.has(part))) return false;
  if (LOCKFILES.has(base) || DOC_FILE.test(base)) return false;
  if (TEST_FILE.test(base) || GENERATED_FILE.test(base)) return false;
  return true;
}

/** Parse `git diff --numstat -z`: NUL records; a rename row carries an empty
 * path, then old and new paths (kept as `oldPath`). Binary rows add 0. */
export function parseNumstatZ(text) {
  const tokens = String(text).split('\0');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = tokens[i].match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (!match) continue;
    let path = match[3], oldPath = null;
    if (path === '') { oldPath = tokens[i + 1] ?? ''; path = tokens[i + 2] ?? ''; i += 2; }
    out.push({ path, oldPath, additions: match[1] === '-' ? 0 : Number(match[1]) });
  }
  return out;
}

export function evaluate(entries, limit = MAX_PRODUCTION_LINES) {
  const files = entries
    .filter((entry) => isProductionPath(entry.path) && entry.additions > 0)
    .sort((a, b) => b.additions - a.additions || a.path.localeCompare(b.path));
  const total = files.reduce((sum, entry) => sum + entry.additions, 0);
  return { total, limit, ok: total <= limit, files };
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', ...options });
  if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  return result.stdout;
}
function countHeadLines(head, path) {
  const text = git(['show', `${head}:${path}`], { maxBuffer: 67108864 });
  if (text.includes('\0')) return 0;
  return text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let base = env.GITHUB_BASE_SHA || env.PROD_LINES_BASE || 'origin/main';
  let head = 'HEAD';
  let limit = MAX_PRODUCTION_LINES;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!['--base', '--head', '--limit'].includes(flag) || !value || value.startsWith('--')) {
      console.error(`check-prod-lines: usage: node scripts/check-prod-lines.mjs [--base <ref>] [--head <ref>] [--limit <n>] (got ${flag ?? ''})`);
      return 2;
    }
    if (flag === '--base') base = value;
    else if (flag === '--head') head = value;
    else limit = Number(value);
    i++;
  }
  if (!Number.isInteger(limit) || limit < 1) {
    console.error(`check-prod-lines: --limit must be a positive integer (got ${limit})`);
    return 2;
  }
  try {
    const entries = parseNumstatZ(git(['diff', '--numstat', '-z', '--find-renames', `${base}...${head}`]));
    for (const e of entries)
      if (e.oldPath && !isProductionPath(e.oldPath) && isProductionPath(e.path)) e.additions = countHeadLines(head, e.path);
    const result = evaluate(entries, limit);
    console.log(`Production lines added: ${result.total} (limit ${result.limit})`);
    for (const file of result.files) console.log(`  ${file.additions}\t${file.path}`);
    if (!result.ok) {
      console.error(`::error::Production lines added (${result.total}) exceed the limit (${result.limit}) by ${result.total - result.limit}; split the PR (ticket rhanka/h2a#826, increment A0).`);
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
