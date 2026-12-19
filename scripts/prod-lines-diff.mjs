// Strict reader for `git diff --numstat -z` (increment G1a, sota-150 design r2 section 2.3).
// One NUL terminates each record and each rename endpoint; no interior empty record; both
// binary columns agree; counts are safe integers. Any malformed nonempty stream throws.
// `padding` tolerates empty separators between records (legacy parseNumstatZ wrapper only).
import { spawnSync } from 'node:child_process';

const ROW = /^(\d+|-)\t(\d+|-)\t([^]*)$/;

function count(raw, index) {
  const value = raw === '-' ? 0 : Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`numstat record ${index} overflows a safe integer`);
  return value;
}

export function readNumstatZ(text, { padding = false } = {}) {
  const stream = String(text);
  if (stream === '') return [];
  if (!stream.endsWith('\0')) throw new Error('numstat stream is truncated (missing terminating NUL)');
  const tokens = stream.slice(0, -1).split('\0');
  const rows = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '' && padding) continue;
    const match = ROW.exec(tokens[i]);
    if (!match) throw new Error(`numstat record ${rows.length} is malformed or empty`);
    const binary = match[1] === '-';
    if (binary !== (match[2] === '-')) throw new Error(`numstat record ${rows.length} has disagreeing binary columns`);
    let path = match[3], oldPath = null;
    if (path === '') {
      [oldPath, path] = [tokens[i + 1], tokens[i + 2]];
      if (!oldPath || !path) throw new Error(`numstat record ${rows.length} is missing a rename endpoint`);
      i += 2;
    }
    rows.push({ path, oldPath, additions: count(match[1], rows.length), deletions: count(match[2], rows.length), binary });
  }
  return rows;
}

// G1b (design r2 section 2.1-2.2): `git diff --raw -z` reader, numstat/raw join and the full
// inventory. Every row is retained (deletions, zero additions, binary, mode/type changes,
// excluded paths, both rename endpoints); a disagreement or an ambiguous merge base throws.
const RAW = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ACDMRTUX])\d{0,3}$/;

export function readRawZ(text) {
  const stream = String(text);
  if (stream === '') return [];
  if (!stream.endsWith('\0')) throw new Error('raw diff stream is truncated (missing terminating NUL)');
  const tokens = stream.slice(0, -1).split('\0');
  const rows = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = RAW.exec(tokens[i]);
    if (!match) throw new Error(`raw diff record ${rows.length} is malformed or empty`);
    const pair = match[3] === 'R' || match[3] === 'C';
    const [first, second] = [tokens[i + 1], tokens[i + 2]];
    if (!first || (pair && !second)) throw new Error(`raw diff record ${rows.length} is missing a path`);
    rows.push({ path: pair ? second : first, oldPath: pair ? first : null, status: match[3], oldMode: match[1], newMode: match[2] });
    i += pair ? 2 : 1;
  }
  return rows;
}

export function joinInventory(numstat, raw) {
  const seen = new Set();
  if (numstat.length !== raw.length) throw new Error('diff inventory mismatch: numstat and raw row counts differ');
  return numstat.map((row, i) => {
    const key = `${row.oldPath}\0${row.path}`;
    if (raw[i].path !== row.path || raw[i].oldPath !== row.oldPath || seen.has(key))
      throw new Error(`diff inventory mismatch at row ${i}`);
    seen.add(key);
    return { ...raw[i], ...row, rawAdditions: row.additions };
  });
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 67108864 });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout;
}

/** Full inventory of base...head over the unique merge base. Move correction (excluded source to
 * production destination) counts the whole destination blob; rawAdditions keeps T. */
export function readInventory(base, head, { cwd = process.cwd(), isProductionPath } = {}) {
  if (typeof isProductionPath !== 'function') throw new Error('readInventory requires an isProductionPath classifier');
  const [b, h] = [base, head].map((ref) => git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]).trim());
  const bases = git(cwd, ['merge-base', '--all', b, h]).trim().split('\n');
  if (bases.length !== 1) throw new Error(`ambiguous merge base for ${b}...${h}: ${bases.length} candidates`);
  const range = [bases[0], h];
  const rows = joinInventory(readNumstatZ(git(cwd, ['diff', '--numstat', '-z', '--find-renames', ...range])),
    readRawZ(git(cwd, ['diff', '--raw', '-z', '--no-abbrev', '--find-renames', ...range])));
  for (const row of rows) {
    if (!row.oldPath || row.binary || isProductionPath(row.oldPath) || !isProductionPath(row.path)) continue;
    const text = git(cwd, ['cat-file', 'blob', `${h}:${row.path}`]);
    row.additions = text === '' || text.includes('\0') ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  }
  return { base: b, head: h, mergeBase: bases[0], rows };
}
