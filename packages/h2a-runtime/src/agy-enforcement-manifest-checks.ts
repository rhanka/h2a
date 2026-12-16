import { posix } from "node:path";
import { chk, isCanon, isHex, isStr, keysOk, under,
  type AgyCatalogEntry, type AgyEnforcementManifestV1, type AgyManifestEntry,
  type ImportReceiptV1 } from "./agy-enforcement-manifest.js";
export type AgyObjectId = Readonly<{ fsId: string; dev: string; ino: string; objectType: "file" | "dir" }>;
export type AgySourceIdentity = AgyObjectId & Readonly<{ uid: number; mode: number; linkCount: number }>;
export type AgyDestProt = Readonly<{ uid: number; mode: number }>;
type R = Record<string, unknown>;
const PEQ: Readonly<R> = { source: "operator-rule", engine: "agy", jobBudget: 0, secrets: "registry",
  git: "linked-worktree", network: "relay", controlSpace: "readonly", account: "dedicated" };
const nneg = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const objFields = (v: R): boolean => isStr(v.fsId) && isStr(v.dev) && /^\d+(?::\d+)?$/.test(v.dev)
  && isStr(v.ino) && /^\d+$/.test(v.ino) && (v.objectType === "file" || v.objectType === "dir");
export const objOk = (v: unknown): v is AgyObjectId =>
  keysOk(v, ["fsId", "dev", "ino", "objectType"]) && objFields(v);
export const srcIdOk = (v: unknown): v is AgySourceIdentity =>
  keysOk(v, ["fsId", "dev", "ino", "objectType", "uid", "mode", "linkCount"]) && objFields(v)
  && nneg(v.uid) && nneg(v.mode) && nneg(v.linkCount, 1);
export const sameObj = (a: AgyObjectId, b: AgyObjectId): boolean =>
  a.fsId === b.fsId && a.dev === b.dev && a.ino === b.ino && a.objectType === b.objectType;
export const sameSrc = (a: AgySourceIdentity, b: AgySourceIdentity): boolean =>
  sameObj(a, b) && a.uid === b.uid && a.mode === b.mode && a.linkCount === b.linkCount;
/** Validate catalog invariants, manifest controls, and entry constraints (#893 P1 7a.2). */
export function verifyCatAndManRules(cat: ReadonlyMap<unknown, AgyCatalogEntry>, rm: R, ex: R): void {
  const cTgts = new Set<string>();
  for (const e of cat.values()) {
    chk(["fixed-file", "imported-dir", "worktree", "generated", "private-fs"].includes(e.sourceClass)
      && isCanon(e.target) && !cTgts.has(e.target) && Array.isArray(e.importModes) && e.importModes.length > 0
      && e.importModes.every((m) => ["bind-ro", "private-copy", "generated", "private-fs"].includes(m))
      && isStr(e.fsType) && (e.access === "ro" || e.access === "private")
      && (e.effectiveAccess === "ro" || e.effectiveAccess === "rw"), "agy-manifest-invalid", "Bad catalog entry");
    chk((e.sourceClass !== "fixed-file" && e.sourceClass !== "imported-dir") || (isCanon(e.sourceRoot)
      && e.sourceRoot !== "/" && isHex(e.expectedDigest) && srcIdOk(e.expectedSourceIdentity)
      && isCanon(e.expectedMountRoot)), "agy-manifest-invalid", "Fixed/dir entry missing identity or digest");
    chk(e.expectedDestProtection === undefined || (keysOk(e.expectedDestProtection, ["uid", "mode"])
      && nneg(e.expectedDestProtection.uid) && nneg(e.expectedDestProtection.mode)),
      "agy-manifest-invalid", "Bad expectedDestProtection");
    chk((e.sourceClass !== "worktree" && e.sourceClass !== "generated") || isStr(e.authority),
      "agy-manifest-invalid", "Dynamic entry needs authority");
    chk(e.sourceClass === "private-fs" || (e.access === "ro" && e.effectiveAccess === "ro"),
      "agy-mount-access", "Non-private entry must be ro");
    chk(e.sourceClass !== "private-fs" || (["tmpfs", "proc", "devtmpfs"].includes(e.fsType)
      && isCanon(e.expectedMountRoot)), "agy-manifest-invalid", "Bad private-fs config");
    cTgts.add(e.target);
  }
  const argv = rm.nativeArgv as readonly string[];
  chk(!(["sh", "bash", "dash", "zsh", "ash", "ksh"].includes(posix.basename(String(argv[0])))
    && argv.some((a) => /^-[a-zA-Z]*c$/.test(String(a)))) && !argv.includes("--dangerously-skip-permissions"),
    "agy-manifest-invalid", "Prohibited nativeArgv");
  const p = rm.policy as R;
  chk(Object.entries(PEQ).every(([k, v]) => p[k] === v) && p.conductor === ex.conductor,
    "agy-manifest-invalid", "Invalid policy controls");
  const manTgt = new Set<string>();
  for (const e of (rm as unknown as AgyEnforcementManifestV1).entries) {
    chk(!manTgt.has(e.target) && isStr(e.fsType), "agy-manifest-invalid", "Bad manifest target or fsType");
    const c = cat.get(e.catalogueEntryId)!;
    chk(e.access === c.access && e.effectiveAccess === c.effectiveAccess
      && (e.sourceClass === "private-fs" || (e.access === "ro" && e.effectiveAccess === "ro")),
      "agy-mount-access", `Manifest entry ${e.entryId} widens access`);
    chk(e.fsType === c.fsType, "agy-mount-provenance", `Entry ${e.entryId} fsType mismatch`);
    if (e.sourceClass !== "private-fs") {
      chk(isCanon(e.sourcePath), "agy-source-alias", `Non-canonical sourcePath on ${e.entryId}`);
      chk(!c.authority || e.authority === c.authority, "agy-source-unapproved", `Authority mismatch ${e.entryId}`);
    }
    manTgt.add(e.target);
  }
}
/** Validate receipt source provenance, hard links, and independently pinned identity/protection. */
export function verifyReceiptsIdentity(
  rr: readonly ImportReceiptV1[], manId: ReadonlyMap<string, AgyManifestEntry>,
  cat: ReadonlyMap<unknown, AgyCatalogEntry>,
): void {
  const rIds = new Set<string>();
  for (const r of rr) {
    const m = manId.get(r.entryId)!;
    const c = cat.get(m.catalogueEntryId)!;
    chk(isStr(r.receiptId) && !rIds.has(r.receiptId), "agy-import-invalid", "Bad or duplicate receiptId");
    chk(srcIdOk(r.sourceIdentity) && srcIdOk(r.resultingIdentity) && objOk(r.retainedIdentity),
      "agy-import-invalid", `Invalid identity schema on ${m.entryId}`);
    chk(r.catalogueEntryId === m.catalogueEntryId && r.importMode === m.importMode && r.target === m.target,
      "agy-mount-provenance", `Receipt ${r.receiptId} entry mismatch`);
    chk(isCanon(r.observedSourcePath) && isCanon(r.canonicalResolvedPath) && r.observedSourcePath === m.sourcePath
      && r.canonicalResolvedPath === r.observedSourcePath && r.symlinkTraversed === false,
      "agy-source-alias", `Source alias or symlink traversal on ${m.entryId}`);
    chk(!c.sourceRoot || under(r.canonicalResolvedPath, c.sourceRoot),
      "agy-source-unapproved", `Resolved source outside root on ${m.entryId}`);
    chk(r.mountCrossing === false && r.submountsPresent === false,
      "agy-source-submount", `Mount crossing or submount on ${m.entryId}`);
    const s = r.sourceIdentity;
    const d = r.resultingIdentity;
    chk(!(d.objectType === "file" && d.linkCount !== 1)
      && !(m.importMode === "bind-ro" && s.objectType === "file" && s.linkCount !== 1),
      "agy-source-hardlink", `Disallowed hard link on ${m.entryId}`);
    const expType = m.sourceClass === "fixed-file" ? "file" : m.sourceClass === "generated" ? s.objectType : "dir";
    chk(s.objectType === expType && sameObj(r.retainedIdentity, d) && (m.importMode !== "bind-ro" || sameSrc(d, s)),
      "agy-source-identity", `Identity mismatch ${m.entryId}`);
    if (m.sourceClass === "fixed-file" || m.sourceClass === "imported-dir") {
      chk(sameSrc(s, c.expectedSourceIdentity!), "agy-source-identity", `Unapproved source identity ${m.entryId}`);
    }
    if (m.importMode === "private-copy") {
      const prot = c.expectedDestProtection ?? c.expectedSourceIdentity;
      chk(Boolean(prot) && d.objectType === s.objectType && d.uid === prot!.uid && d.mode === prot!.mode,
        "agy-source-identity", `Private-copy protection mismatch on ${m.entryId}`);
    }
    chk(r.protectionMode === "ro", "agy-mount-access", `Receipt ${r.receiptId} not ro`);
    chk(!c.expectedDigest || r.contentDigest === c.expectedDigest,
      "agy-import-invalid", `Digest mismatch ${m.entryId}`);
    rIds.add(r.receiptId);
  }
}