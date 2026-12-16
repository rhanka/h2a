import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const digest = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
export const jsonBytes = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
export interface Snapshot { bytes: Buffer; ino: number; mode: number; mtimeMs: number; }
// Reject symlinks throughout the path, including state and backup ancestors.
export function assertNativePath(path: string): void {
  const absolute = resolve(path);
  let part = parse(absolute).root;
  for (const segment of absolute.slice(part.length).split('/')) {
    part = join(part, segment);
    try { if (lstatSync(part).isSymbolicLink()) throw new Error(`symlink refused: ${part}`); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
export function snapshot(path: string): Snapshot | undefined {
  assertNativePath(path);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error(`not a regular file: ${path}`);
    return { bytes: readFileSync(path), ino: stat.ino, mode: stat.mode, mtimeMs: stat.mtimeMs };
  } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}
export function sameNativeSnapshot(a: Snapshot | undefined, b: Snapshot | undefined): boolean {
  return !a && !b || !!a && !!b && a.ino === b.ino && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.bytes.equals(b.bytes);
}
export function atomicNativeWrite(path: string, bytes: string | Buffer | undefined, options: {
  state: string; expected?: Snapshot; dryRun?: boolean; beforeRename?: () => void;
}): boolean {
  const previous = 'expected' in options ? options.expected : snapshot(path);
  if (bytes === undefined && !previous || bytes !== undefined && previous?.bytes.equals(Buffer.from(bytes))) return false;
  if (options.dryRun) return true;
  assertNativePath(path); assertNativePath(options.state);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  mkdirSync(join(options.state, 'backups'), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.h2a-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    if (bytes !== undefined) {
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      writeFileSync(fd, bytes); fsyncSync(fd); closeSync(fd); fd = undefined;
    }
    options.beforeRename?.();
    if (!sameNativeSnapshot(previous, snapshot(path))) throw new Error(`concurrent modification: ${path}`);
    if (previous) {
      const backup = join(options.state, 'backups', `${digest(path)}-${randomUUID()}`);
      const backupFd = openSync(backup, 'wx', 0o600);
      try { writeFileSync(backupFd, previous.bytes); fsyncSync(backupFd); } finally { closeSync(backupFd); }
    }
    // A cooperative h2a lock cannot make this compare/rename a CAS against Vibe.
    if (bytes === undefined) unlinkSync(path); else renameSync(temp, path);
    const parent = openSync(dirname(path), 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
export interface NativeManifest {
  schema: 1; host: string; root: string; version: string;
  files: Record<string, { sha256: string; source: string; selected: boolean }>;
  hooks?: Record<string, string>;
  guard?: 'on' | 'off';
  guardBinding?: string;
  lifecycle?: { enabled: boolean; instance: string; root?: string; status?: string };
  workspaceScope?: { enabled?: boolean; workspace?: string; session?: string; ownerKey?: string };
}
export function readNativeManifest(
  state: string, host: string, root: string, version: string, manifestName = 'manifest.json'
): NativeManifest {
  return findNativeManifest(state, host, root, manifestName) ?? { schema: 1, host, root, version, files: {} };
}
export function findNativeManifest(
  state: string, host: string, root: string, manifestName = 'manifest.json'
): NativeManifest | undefined {
  let current = snapshot(join(state, manifestName));
  // Upgrade the former shared-store layout; its pointer is not an owner manifest.
  if (host === 'gemini-commands' && (!current || !JSON.parse(current.bytes.toString()).files))
    current = snapshot(join(root, '.h2a-install/commands-manifest.json'));
  if (!current) return undefined;
  const value = JSON.parse(current.bytes.toString()) as NativeManifest;
  return normalizeNativeManifest(value, host, root);
}
export function nativeRelativePath(root: string, path: string): string {
  const key = relative(resolve(root), resolve(root, path));
  if (!key || key === '..' || key.startsWith('..' + sep) || isAbsolute(key)) throw new Error('invalid or out-of-root native manifest entry');
  return key;
}
export function normalizeNativeManifest(value: NativeManifest, host: string, root: string): NativeManifest {
  if (value.schema !== 1 || value.host !== host || !isAbsolute(value.root ?? '') || !value.files || Array.isArray(value.files))
    throw new Error('unknown or incompatible native manifest');
  const files: NativeManifest['files'] = {};
  for (const [path, entry] of Object.entries(value.files)) {
    const key = nativeRelativePath(value.root, path);
    if (!/^[a-f0-9]{64}$/.test(entry.sha256) || typeof entry.source !== 'string' || typeof entry.selected !== 'boolean' || files[key])
      throw new Error('invalid or out-of-root native manifest entry');
    files[key] = entry;
  }
  if (value.guard !== undefined && !['on', 'off'].includes(value.guard)) throw new Error('invalid guard selection');
  if (value.lifecycle && (typeof value.lifecycle.enabled !== 'boolean' || !value.lifecycle.instance || value.lifecycle.instance === 'auto')) throw new Error('invalid explicit lifecycle selection');
  if (value.workspaceScope && (value.workspaceScope.enabled !== undefined && typeof value.workspaceScope.enabled !== 'boolean' ||
    value.workspaceScope.workspace !== undefined && !isAbsolute(value.workspaceScope.workspace) ||
    value.workspaceScope.ownerKey !== undefined && !isAbsolute(value.workspaceScope.ownerKey) ||
    value.workspaceScope.session !== undefined && typeof value.workspaceScope.session !== 'string')) throw new Error('invalid workspace scope binding');
  return { ...value, root, files };
}
