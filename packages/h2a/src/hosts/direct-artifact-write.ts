import { randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertOwnedDirectArtifact, type selectDirectArtifact } from "./direct-artifact-action.js";
import { assertNativePath, digest, snapshot } from "./native-files.js";

type Target = ReturnType<typeof selectDirectArtifact>;

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writePrivateBytes(fd: number, bytes: string | Buffer): void {
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function writePrivateFileAtomically(path: string, bytes: string | Buffer, revalidate: () => void): void {
  assertNativePath(path);
  const parent = dirname(path);
  const temporary = join(parent, `.h2a-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writePrivateBytes(fd, bytes);
    revalidate();
    renameSync(temporary, path);
    syncDirectory(parent);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function backUpDirectArtifact(target: Target, beforeBackup?: (path: string) => void): string {
  const { root, artifact, observed } = target;
  const timestamp = new Date().toISOString().replaceAll(":", "");
  const path = `${artifact.path}.h2a-backup-${timestamp}-${randomUUID()}`;
  beforeBackup?.(path);
  assertOwnedDirectArtifact(root, artifact.path);
  writePrivateBytes(openSync(path, "wx", 0o600), observed.installed.bytes);
  const backup = snapshot(path);
  if (!backup || digest(backup.bytes) !== observed.currentDigest) throw new Error(`backup digest differs: ${path}`);
  syncDirectory(dirname(path));
  return path;
}

export function replaceDirectArtifact(target: Target, beforeReplace?: () => void): void {
  const { artifact, observed } = target;
  const { path, bytes } = artifact;
  writePrivateFileAtomically(path, bytes, () => {
    beforeReplace?.();
    revalidateDirectArtifact(target);
  });
  const installed = snapshot(path);
  if (!installed || digest(installed.bytes) !== observed.expectedDigest) {
    throw new Error(`replacement digest differs: ${path}`);
  }
}

export function revalidateDirectArtifact(target: Target): void {
  const { root, artifact, observed } = target;
  const path = artifact.path;
  assertOwnedDirectArtifact(root, path);
  const current = snapshot(path);
  if (!current || current.ino !== observed.installed.ino || current.mode !== observed.installed.mode ||
    current.mtimeMs !== observed.installed.mtimeMs || digest(current.bytes) !== observed.currentDigest) {
    throw new Error(`artifact changed after inspection: ${path}`);
  }
}
