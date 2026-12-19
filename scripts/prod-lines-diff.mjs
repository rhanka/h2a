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

// Streams are split byte-exact: latin1 maps each byte to one code unit. Endpoints are returned
// as Buffers with { bytes: true } (for the join), otherwise decoded as UTF-8.
function split(input, kind) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input));
  if (buf.length === 0) return [];
  if (buf[buf.length - 1] !== 0) throw new Error(`${kind} stream is truncated (missing terminating NUL)`);
  return buf.subarray(0, -1).toString('latin1').split('\0');
}
const endpoint = (s, bytes) => (s === null ? null : bytes ? Buffer.from(s, 'latin1') : Buffer.from(s, 'latin1').toString('utf8'));

export function readNumstatZ(text, { padding = false, bytes = false } = {}) {
  const tokens = split(text, 'numstat');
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
    rows.push({ path: endpoint(path, bytes), oldPath: endpoint(oldPath, bytes), additions: count(match[1], rows.length), deletions: count(match[2], rows.length), binary });
  }
  return rows;
}

// G1b (design r2 section 2.1-2.2): `git diff --raw -z` reader, numstat/raw join and the full
// inventory. Every row is retained (deletions, zero additions, binary, mode/type changes,
// excluded paths, both rename endpoints); a disagreement or an ambiguous merge base throws.
// Tree-to-tree `--raw -z --no-abbrev --find-renames`: blob/symlink/gitlink modes, full object IDs of
// one length, null side iff mode 000000; A/D one null side; M/T/R both live; T iff the type changes;
// a three-digit score <= 100 only on R. Copies (C), unmerged (U) and unknown (X) are rejected.
const RAW = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([ADMRT])(\d{3})?$/;
const KIND = { 100644: 'file', 100755: 'file', 120000: 'link', 160000: 'gitlink' };
const side = (mode, id) => (mode === '000000' && /^0+$/.test(id) ? false : KIND[mode] && !/^0+$/.test(id) ? true : null);

function validHeader([, oldMode, newMode, oldId, newId, status, score]) {
  const [src, dst] = [side(oldMode, oldId), side(newMode, newId)];
  if (src === null || dst === null || oldId.length !== newId.length) return false;
  if ((status === 'R') !== (score !== undefined) || Number(score ?? 0) > 100) return false;
  if (status === 'A' || status === 'D') return src === (status === 'D') && dst === (status === 'A');
  return src && dst && (status === 'R' || (status === 'T') === (KIND[oldMode] !== KIND[newMode]));
}

export function readRawZ(text, { bytes = false } = {}) {
  const tokens = split(text, 'raw diff');
  const rows = [];
  for (let i = 0; i < tokens.length; i++) {
    const match = RAW.exec(tokens[i]);
    if (!match || !validHeader(match)) throw new Error(`raw diff record ${rows.length} has a malformed or invalid header`);
    const pair = match[5] === 'R';
    const [first, second] = [tokens[i + 1], tokens[i + 2]];
    if (!first || (pair && !second)) throw new Error(`raw diff record ${rows.length} is missing a path`);
    rows.push({ path: endpoint(pair ? second : first, bytes), oldPath: pair ? endpoint(first, bytes) : null, status: match[5],
      oldMode: match[1], newMode: match[2], oldId: match[3], newId: match[4] });
    i += pair ? 2 : 1;
  }
  return rows;
}

// Endpoints are compared and deduplicated as raw bytes, then decoded once; `lossy` records any
// endpoint whose bytes are not valid UTF-8 (risk evidence; classification sees the decoded text).
const hex = (v) => (v === null ? '-' : Buffer.from(v).toString('hex'));
const lossy = (v) => v !== null && !Buffer.from(Buffer.from(v).toString('utf8')).equals(Buffer.from(v));

export function joinInventory(numstat, raw) {
  const seen = new Set();
  if (numstat.length !== raw.length) throw new Error('diff inventory mismatch: numstat and raw row counts differ');
  return numstat.map((row, i) => {
    const key = `${hex(row.oldPath)}/${hex(row.path)}`;
    if (`${hex(raw[i].oldPath)}/${hex(raw[i].path)}` !== key || seen.has(key)) throw new Error(`diff inventory mismatch at row ${i}`);
    seen.add(key);
    const text = (v) => (v === null ? null : Buffer.from(v).toString('utf8'));
    return { ...raw[i], ...row, path: text(row.path), oldPath: text(row.oldPath),
      lossy: lossy(row.path) || lossy(row.oldPath), rawAdditions: row.additions };
  });
}

function git(cwd, args, encoding = 'utf8') {
  const result = spawnSync('git', args, { cwd, encoding, maxBuffer: 67108864 });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout;
}

/** Full inventory of base...head over the unique merge base. Move correction (excluded source to
 * production destination) counts the whole destination blob, read by its raw object ID (byte-safe);
 * rawAdditions keeps the raw count; T = rawAdditions + deletions. */
export function readInventory(base, head, { cwd = process.cwd(), isProductionPath } = {}) {
  if (typeof isProductionPath !== 'function') throw new Error('readInventory requires an isProductionPath classifier');
  const [b, h] = [base, head].map((ref) => git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]).trim());
  const bases = git(cwd, ['merge-base', '--all', b, h]).trim().split('\n');
  if (bases.length !== 1) throw new Error(`ambiguous merge base for ${b}...${h}: ${bases.length} candidates`);
  const range = [bases[0], h];
  const rows = joinInventory(readNumstatZ(git(cwd, ['diff', '--numstat', '-z', '--find-renames', ...range], 'buffer'), { bytes: true }),
    readRawZ(git(cwd, ['diff', '--raw', '-z', '--no-abbrev', '--find-renames', ...range], 'buffer'), { bytes: true }));
  for (const row of rows) {
    if (!row.oldPath || row.binary || isProductionPath(row.oldPath) || !isProductionPath(row.path)) continue;
    const text = git(cwd, ['cat-file', 'blob', row.newId]);
    row.additions = text === '' || text.includes('\0') ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  }
  return { base: b, head: h, mergeBase: bases[0], rows };
}
