// Strict reader for `git diff --numstat -z` (increment G1a, sota-150 design r2 section 2.3).
// One NUL terminates each record and each rename endpoint; no interior empty record; both
// binary columns agree; counts are safe integers. Any malformed nonempty stream throws.
// `padding` tolerates empty separators between records (legacy parseNumstatZ wrapper only).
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
