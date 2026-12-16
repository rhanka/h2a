import { posix } from "node:path";
import { chk, isCanon, isHex, isStr, keysOk, sha256, under, type AgyCatalogEntry,
  type AgyEnforcementManifestV1, type AgyManifestEntry, type ImportReceiptV1 } from "./agy-enforcement-manifest.js";
import { objOk, sameObj, srcIdOk,
  type AgyObjectId, type AgySourceIdentity } from "./agy-enforcement-manifest-checks.js";
export type ImportedDirEntryV1 = Readonly<{ relativePath: string; objectType: "file" | "dir";
  sourceIdentity: AgySourceIdentity; destinationIdentity: AgyObjectId; contentDigest: string;
  protectionMode: "ro"; mountCrossing: false }>;
export type ObservedMountV1 = Readonly<{ mountId: string; parentMountId: string; target: string; fsType: string;
  mountRoot: string; access: "ro" | "rw"; propagation: "private" | "shared" | "slave" | "unbindable";
  underlyingObject?: AgyObjectId }>;
type R = Record<string, unknown>;
/** Compute canonical SHA-256 tree digest for a directory inventory (#893 P1 7a.3). */
export function digestAgyDirInventory(entries: readonly ImportedDirEntryV1[]): string {
  const rows = [...entries].sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath
    ? 1 : 0)).map((e) => [e.relativePath, e.objectType, e.sourceIdentity.fsId, e.sourceIdentity.dev,
    e.sourceIdentity.ino, e.sourceIdentity.uid, e.sourceIdentity.mode, e.sourceIdentity.linkCount,
    e.destinationIdentity.fsId, e.destinationIdentity.dev, e.destinationIdentity.ino, e.contentDigest,
    e.protectionMode, e.mountCrossing]);
  return sha256(["h2a.dir-inventory.v1", rows]);
}
/** Validate closed directory inventory entries and recompute canonical tree digest. */
export function verifyDirInventory(r: ImportReceiptV1, m: AgyManifestEntry): void {
  const raw = r.dirEntries;
  chk(Array.isArray(raw) && raw.length <= 256, "agy-import-invalid", `Bad dirEntries on ${m.entryId}`);
  const paths = new Set<string>();
  for (const e of raw) {
    chk(keysOk(e, ["relativePath", "objectType", "sourceIdentity", "destinationIdentity", "contentDigest",
      "protectionMode", "mountCrossing"]) && isStr(e.relativePath) && !e.relativePath.startsWith("/")
      && !e.relativePath.includes("\\") && posix.normalize(e.relativePath) === e.relativePath
      && e.relativePath !== "." && !e.relativePath.startsWith("../") && !paths.has(e.relativePath)
      && (e.objectType === "file" || e.objectType === "dir") && e.protectionMode === "ro"
      && e.mountCrossing === false && isHex(e.contentDigest) && srcIdOk(e.sourceIdentity)
      && objOk(e.destinationIdentity) && e.sourceIdentity.objectType === e.objectType,
      "agy-import-invalid", `Bad dirEntry in ${m.entryId}`);
    const ent = e as unknown as ImportedDirEntryV1;
    chk(ent.objectType !== "file" || ent.sourceIdentity.linkCount === 1,
      "agy-source-hardlink", `Disallowed dirEntry hard link in ${m.entryId}`);
    chk(m.importMode !== "bind-ro" || sameObj(ent.destinationIdentity, ent.sourceIdentity),
      "agy-source-identity", `DirEntry identity mismatch in ${m.entryId}`);
    paths.add(ent.relativePath);
  }
  chk(digestAgyDirInventory(raw as readonly ImportedDirEntryV1[]) === r.contentDigest,
    "agy-import-invalid", `Tree digest mismatch on ${m.entryId}`);
}
/** Validate mount topology, unique mountIds, parent tree, stacking, fsType, and access (#893 P1 7a.3). */
export function verifyObsTopology(
  ro: R, man: AgyEnforcementManifestV1, cat: ReadonlyMap<unknown, AgyCatalogEntry>, rr: readonly ImportReceiptV1[],
  dynRoots: ReadonlyMap<string, string>,
): void {
  const manTgt = new Map(man.entries.map((e) => [e.target, e]));
  const recById = new Map(rr.map((r) => [r.entryId, r]));
  const srcTargets = man.entries.filter((e) => e.sourceClass !== "private-fs").map((e) => e.target);
  const byTarget = new Map<string, { m: ObservedMountV1; idx: number }>();
  const byId = new Map<string, ObservedMountV1>();
  for (const [idx, raw] of (ro.mounts as readonly unknown[]).entries()) {
    chk(keysOk(raw, ["mountId", "parentMountId", "target", "fsType", "mountRoot", "access", "propagation"],
      ["underlyingObject"]) && isStr(raw.mountId) && isStr(raw.parentMountId) && isCanon(raw.target)
      && isStr(raw.fsType) && isCanon(raw.mountRoot) && (raw.access === "ro" || raw.access === "rw")
      && ["private", "shared", "slave", "unbindable"].includes(String(raw.propagation)),
      "agy-mount-unexpected", "Malformed observed mount");
    const m = raw as unknown as ObservedMountV1;
    chk(!byId.has(m.mountId) && m.mountId !== m.parentMountId && !byTarget.has(m.target),
      "agy-mount-unexpected", `Duplicate mountId or target ${m.target}`);
    const entry = manTgt.get(m.target);
    chk(Boolean(entry), srcTargets.some((st) => st !== m.target && under(m.target, st))
      ? "agy-source-submount" : "agy-mount-unexpected", `Unplanned mount at ${m.target}`);
    chk(m.propagation === "private" && m.access === entry!.effectiveAccess,
      "agy-mount-access", `Invalid mount access or propagation at ${m.target}`);
    const c = cat.get(entry!.catalogueEntryId)!;
    chk(m.fsType === entry!.fsType && m.mountRoot === (c.expectedMountRoot ?? dynRoots.get(entry!.entryId)),
      "agy-mount-provenance", `Unexpected fsType or mountRoot at ${m.target}`);
    chk(entry!.sourceClass === "private-fs"
      || (objOk(m.underlyingObject) && sameObj(m.underlyingObject, recById.get(entry!.entryId)!.resultingIdentity)),
      "agy-mount-provenance", `Mounted object mismatch at ${m.target}`);
    byTarget.set(m.target, { m, idx });
    byId.set(m.mountId, m);
  }
  for (const e of man.entries) {
    chk(byTarget.has(e.target), "agy-mount-missing", `Missing mount at ${e.target}`);
  }
  for (const [tgt, cur] of byTarget) {
    if (tgt === "/") {
      chk(!byId.has(cur.m.parentMountId), "agy-mount-unexpected", "Root mount cannot parent inside guest");
    } else {
      let parent: { m: ObservedMountV1; idx: number } | undefined;
      for (const [ancT, anc] of byTarget) {
        if (ancT !== tgt && under(tgt, ancT) && (!parent || ancT.length > parent.m.target.length)) {
          parent = anc;
        }
      }
      chk(Boolean(parent && cur.idx > parent.idx && cur.m.parentMountId === parent.m.mountId),
        "agy-mount-unexpected", `Invalid parentMountId or stacking at ${tgt}`);
    }
  }
}