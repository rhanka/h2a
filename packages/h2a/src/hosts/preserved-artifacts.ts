import { join, relative, resolve } from "node:path";
import type { ConfigurableHost } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/host-config-root";
import { withLockSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { assertOwnedDirectArtifact } from "./direct-artifact-action.js";
import { writePrivateFileAtomically } from "./direct-artifact-write.js";
import type { NativeArtifact } from "./native-artifacts.js";
import { assertNativePath, jsonBytes, nativeRelativePath, sameNativeSnapshot, snapshot } from "./native-files.js";
import type { Snapshot } from "./native-files.js";
import { inspectDirectArtifact } from "./native-skills.js";

export interface PreservedArtifact {
  readonly path: string;
  readonly currentDigest: string;
  readonly expectedDigest: string;
  readonly preservedAt: string;
}

interface PreservationState {
  readonly path: string;
  readonly entries: readonly PreservedArtifact[];
  readonly original?: Snapshot;
  readonly error?: string;
}

const SHA256 = /^[a-f0-9]{64}$/;

function assertPreservedArtifact(root: string, entry: Partial<PreservedArtifact>): void {
  if (!entry || typeof entry.path !== "string" || nativeRelativePath(root, entry.path) !== entry.path ||
    typeof entry.currentDigest !== "string" || !SHA256.test(entry.currentDigest) ||
    typeof entry.expectedDigest !== "string" || !SHA256.test(entry.expectedDigest)) {
    throw new Error("invalid path or SHA-256 digest in preserved entry");
  }
  const timestamp = entry.preservedAt;
  if (typeof timestamp !== "string" || !timestamp.endsWith("Z") || !Number.isFinite(Date.parse(timestamp))) {
    throw new Error("invalid UTC preservation timestamp");
  }
  const canonical = new Date(timestamp).toISOString();
  if (timestamp !== canonical && timestamp !== canonical.replace(/\.000Z$/, "Z")) {
    throw new Error("invalid UTC preservation timestamp");
  }
}

export function readPreservedArtifacts(host: ConfigurableHost, hostRoot: string): PreservationState {
  const root = resolve(hostRoot);
  const path = join(root, "h2a-preserved.json");
  try {
    const original = snapshot(path);
    if (!original) return { path, entries: [] };
    assertOwnedDirectArtifact(root, path);
    if ((original.mode & 0o777) !== 0o600) throw new Error("preservation file requires mode 0600");
    const record = JSON.parse(original.bytes.toString("utf8"));
    if (record?.schemaVersion !== 1 || !Array.isArray(record.entries)) {
      throw new Error("invalid preservation record schema");
    }
    if (record.host !== host || record.root !== root) throw new Error("preservation record host or root mismatch");
    const entries: PreservedArtifact[] = record.entries;
    for (const entry of entries) assertPreservedArtifact(root, entry);
    if (new Set(entries.map((entry) => entry.path)).size !== entries.length) {
      throw new Error("duplicate paths in preservation record");
    }
    return { path, entries, original };
  } catch (error) {
    return { path, entries: [], error: (error as Error).message };
  }
}

export function matchingPreservation(
  state: PreservationState, path: string, currentDigest: string, expectedDigest: string
): PreservedArtifact | undefined {
  return state.entries.find((entry) =>
    entry.path === path && entry.currentDigest === currentDigest && entry.expectedDigest === expectedDigest
  );
}

export function inspectPreservedDirectArtifact(root: string, artifact: NativeArtifact, state: PreservationState) {
  const observed = inspectDirectArtifact(artifact);
  if (observed.status === "missing" || observed.status === "current") return observed;
  const acknowledged = matchingPreservation(
    state, relative(root, artifact.path), observed.currentDigest, observed.expectedDigest
  );
  return acknowledged ? { ...observed, status: "operator-preserved" as const } : observed;
}

export function updatePreservedArtifacts(
  host: ConfigurableHost,
  hostRoot: string,
  path: string,
  entry?: PreservedArtifact,
  revalidate?: () => void
): boolean {
  const root = resolve(hostRoot);
  if (entry) {
    assertPreservedArtifact(root, entry);
    if (entry.path !== path) throw new Error("preservation entry path mismatch");
  }
  const lock = join(root, "h2a-preserved.json.lock");
  assertNativePath(lock);
  return withLockSync(lock, () => {
    const state = readPreservedArtifacts(host, root);
    if (state.error) throw new Error(`cannot update ${state.path}: ${state.error}`);
    const entries = [...state.entries];
    const index = entries.findIndex((previous) => previous.path === path);
    if (index < 0 && !entry) return false;
    if (index < 0) entries.push(entry!);
    else entries.splice(index, 1, ...(entry ? [entry] : []));
    const content = jsonBytes({ schemaVersion: 1, host, root, entries });
    writePrivateFileAtomically(state.path, content, () => {
      revalidate?.();
      if (!sameNativeSnapshot(state.original, snapshot(state.path))) {
        throw new Error(`preservation record changed concurrently: ${state.path}`);
      }
    });
    return true;
  });
}
