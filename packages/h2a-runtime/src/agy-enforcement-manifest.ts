import { createHash } from "node:crypto";
import { posix } from "node:path";

export const AGY_CATALOG_SCHEMA = "h2a.agy-source-catalog.v1" as const;
export const AGY_MANIFEST_SCHEMA = "h2a.agy-enforcement-manifest.v1" as const;
export const AGY_IMPORT_RECEIPT_SCHEMA = "h2a.import-receipt.v1" as const;
export const AGY_NAMESPACE_OBS_SCHEMA = "h2a.namespace-observation.v1" as const;

export type AgyManifestReason =
  | "agy-manifest-invalid" | "agy-manifest-drift" | "agy-source-unapproved" | "agy-source-identity"
  | "agy-source-alias" | "agy-source-submount" | "agy-source-hardlink" | "agy-import-invalid"
  | "agy-mount-missing" | "agy-mount-unexpected" | "agy-mount-provenance" | "agy-mount-access" | "agy-verifier-binding";
export type AgySourceClass = "fixed-file" | "imported-dir" | "worktree" | "generated" | "private-fs";
export type AgyImportMode = "bind-ro" | "private-copy" | "generated" | "private-fs";
export interface AgyObjectId { readonly fsId: string; readonly dev: string; readonly ino: string; readonly objectType: "file" | "dir"; }
export interface AgySourceIdentity extends AgyObjectId { readonly uid: number; readonly mode: number; readonly linkCount: number; }
export interface AgyPolicyStamp { readonly name: string; readonly version: string; readonly contentHash: string; }
export interface AgyCatalogEntry { readonly entryId: string; readonly sourceClass: AgySourceClass; readonly importModes: readonly AgyImportMode[]; readonly sourceRoot?: string; readonly authority?: string; readonly target: string; readonly access: "ro" | "private"; readonly expectedDigest?: string; readonly fsType?: string; }
export interface AgySourceCatalogV1 { readonly schema: typeof AGY_CATALOG_SCHEMA; readonly generation: string; readonly entries: readonly AgyCatalogEntry[]; }
export interface AgyManifestPolicyBinding { readonly source: "operator-rule"; readonly conductor: string; readonly engine: "agy"; readonly stamp: AgyPolicyStamp; readonly jobBudget: 0; readonly secrets: "registry"; readonly git: "linked-worktree"; readonly network: "relay"; readonly controlSpace: "readonly"; readonly account: "dedicated"; }
export interface AgyManifestEntry { readonly entryId: string; readonly catalogueEntryId: string; readonly sourceClass: AgySourceClass; readonly importMode: AgyImportMode; readonly sourcePath?: string; readonly authority?: string; readonly target: string; readonly access: "ro" | "private"; readonly fsType?: string; }
export interface AgyEnforcementManifestV1 { readonly schema: typeof AGY_MANIFEST_SCHEMA; readonly runId: string; readonly incarnation: string; readonly view: "agy"; readonly deploymentGeneration: string; readonly catalogueDigest: string; readonly compilerIdentity: string; readonly policy: AgyManifestPolicyBinding; readonly nativeArgv: readonly string[]; readonly entries: readonly AgyManifestEntry[]; }
export interface ImportedDirEntryV1 { readonly relativePath: string; readonly objectType: "file" | "dir"; readonly sourceIdentity: AgySourceIdentity; readonly destinationIdentity: AgyObjectId; readonly contentDigest?: string; readonly protectionMode: "ro"; readonly mountCrossing: boolean; }
export interface ImportReceiptV1 { readonly schema: typeof AGY_IMPORT_RECEIPT_SCHEMA; readonly receiptId: string; readonly runId: string; readonly incarnation: string; readonly view: "agy"; readonly entryId: string; readonly catalogueEntryId: string; readonly importMode: Exclude<AgyImportMode, "private-fs">; readonly observedSourcePath: string; readonly canonicalResolvedPath: string; readonly symlinkTraversed: boolean; readonly mountCrossing: boolean; readonly submountsPresent: boolean; readonly sourceIdentity: AgySourceIdentity; readonly resultingIdentity: AgySourceIdentity; readonly retainedIdentity: AgyObjectId; readonly contentDigest: string; readonly target: string; readonly protectionMode: "ro"; readonly dirEntries?: readonly ImportedDirEntryV1[]; readonly generation?: { readonly operation: string; readonly inputDigest: string; readonly outputDigest: string }; }
export interface ObservedMountV1 { readonly mountId: string; readonly parentMountId: string; readonly target: string; readonly fsType: string; readonly mountRoot: string; readonly access: "ro" | "rw"; readonly propagation: "private" | "shared" | "slave" | "unbindable"; readonly underlyingObject?: AgyObjectId; }
export interface NamespaceObservationV1 { readonly schema: typeof AGY_NAMESPACE_OBS_SCHEMA; readonly runId: string; readonly incarnation: string; readonly view: "agy"; readonly namespaceId: string; readonly verifierDigest: string; readonly deploymentGeneration: string; readonly mounts: readonly ObservedMountV1[]; }
export interface AgyManifestExpectation { readonly expectedCatalogueDigest: string; readonly deploymentGeneration: string; readonly runId: string; readonly incarnation: string; readonly namespaceId: string; readonly verifierDigest: string; readonly compilerIdentity: string; readonly conductor: string; readonly policyStamp: AgyPolicyStamp; }
export type AgyManifestVerificationResult = { readonly ok: true; readonly manifestDigest: string; readonly catalogueDigest: string; readonly verifiedTargets: readonly string[] } | { readonly ok: false; readonly reason: AgyManifestReason; readonly message: string };

const MAX_ITEMS = 256, MAX_DIR = 4096, HEX64 = /^[0-9a-f]{64}$/, DIGITS = /^\d+$/, DEV = /^\d+(?::\d+)?$/;
const VIRTUAL_FS = new Set(["tmpfs", "proc", "devtmpfs"]), SHELLS = new Set(["sh", "bash", "dash", "zsh", "ash", "ksh"]);
const CLASSES = new Set(["fixed-file", "imported-dir", "worktree", "generated", "private-fs"]), MODES = new Set(["bind-ro", "private-copy", "generated", "private-fs"]);
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !/[\x00-\x1f\x7f]/.test(v);
const isHex = (v: unknown): v is string => isStr(v) && HEX64.test(v);
const isCanon = (p: unknown): p is string => isStr(p) && p.startsWith("/") && posix.resolve(p) === p;
const isRel = (p: unknown): p is string => isStr(p) && !p.startsWith("/") && !p.split("/").some((s) => !s || s === "." || s === "..");
const under = (path: string, root: string): boolean => { const r = posix.relative(root, path); return r !== ".." && !r.startsWith("../") && !posix.isAbsolute(r); };
const keysOk = (v: unknown, req: readonly string[], opt: readonly string[] = []): v is Record<string, unknown> => isRec(v) && req.every((k) => Object.hasOwn(v, k)) && Object.keys(v).every((k) => req.includes(k) || opt.includes(k));
const sameObj = (a: AgyObjectId, b: AgyObjectId): boolean => a.fsId === b.fsId && a.dev === b.dev && a.ino === b.ino && a.objectType === b.objectType;
const objOk = (v: unknown): v is AgyObjectId => keysOk(v, ["fsId", "dev", "ino", "objectType"]) && isStr(v.fsId) && isStr(v.dev) && DEV.test(v.dev) && isStr(v.ino) && DIGITS.test(v.ino) && (v.objectType === "file" || v.objectType === "dir");
const srcIdOk = (v: unknown): v is AgySourceIdentity => keysOk(v, ["fsId", "dev", "ino", "objectType", "uid", "mode", "linkCount"]) && objOk({ fsId: v.fsId, dev: v.dev, ino: v.ino, objectType: v.objectType }) && Number.isSafeInteger(v.uid) && (v.uid as number) >= 0 && Number.isSafeInteger(v.mode) && (v.mode as number) >= 0 && Number.isSafeInteger(v.linkCount) && (v.linkCount as number) >= 1;
const stampOk = (v: unknown): v is AgyPolicyStamp => keysOk(v, ["name", "version", "contentHash"]) && isStr(v.name) && isStr(v.version) && isHex(v.contentHash);
const fail = (reason: AgyManifestReason, message: string): AgyManifestVerificationResult => ({ ok: false, reason, message });
const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export function digestAgySourceCatalog(c: AgySourceCatalogV1): string {
  const rows = [...c.entries].sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
    .map((e) => [e.entryId, e.sourceClass, e.sourceRoot ?? null, e.authority ?? null, e.target, [...e.importModes].sort(), e.access, e.expectedDigest ?? null, e.fsType ?? null]);
  return sha([c.schema, c.generation, rows]);
}
export function digestAgyEnforcementManifest(m: AgyEnforcementManifestV1): string {
  const pol = [m.policy.source, m.policy.conductor, m.policy.engine, m.policy.stamp.name, m.policy.stamp.version, m.policy.stamp.contentHash, m.policy.jobBudget, m.policy.secrets, m.policy.git, m.policy.network, m.policy.controlSpace, m.policy.account];
  const rows = m.entries.map((e) => [e.entryId, e.catalogueEntryId, e.sourceClass, e.importMode, e.sourcePath ?? null, e.authority ?? null, e.target, e.access, e.fsType ?? null]);
  return sha([m.schema, m.runId, m.incarnation, m.view, m.deploymentGeneration, m.catalogueDigest, m.compilerIdentity, pol, m.nativeArgv, rows]);
}
/** Closed expectation/manifest/receipt/namespace proof consumer (#893 P1 7a). */
export function verifyAgyEnforcementManifest(input: { readonly expectation: AgyManifestExpectation; readonly catalog: unknown; readonly manifest: unknown; readonly receipts: unknown; readonly observation: unknown }): AgyManifestVerificationResult {
  const { expectation: exp, catalog: rawCat, manifest: rawMan, receipts: rawRecs, observation: rawObs } = input;
  if (!keysOk(exp, ["expectedCatalogueDigest", "deploymentGeneration", "runId", "incarnation", "namespaceId", "verifierDigest", "compilerIdentity", "conductor", "policyStamp"])
    || !isHex(exp.expectedCatalogueDigest) || !isStr(exp.deploymentGeneration) || !isStr(exp.runId) || !isStr(exp.incarnation) || !isStr(exp.namespaceId) || !isHex(exp.verifierDigest) || !isStr(exp.compilerIdentity) || !isStr(exp.conductor) || !stampOk(exp.policyStamp)) return fail("agy-manifest-invalid", "Invalid verification expectation");
  if (!keysOk(rawCat, ["schema", "generation", "entries"]) || rawCat.schema !== AGY_CATALOG_SCHEMA || !isStr(rawCat.generation) || !Array.isArray(rawCat.entries) || rawCat.entries.length === 0 || rawCat.entries.length > MAX_ITEMS) return fail("agy-manifest-invalid", "Invalid source catalog schema");
  const catById = new Map<string, AgyCatalogEntry>(), catTargets = new Set<string>();
  for (const e of rawCat.entries) {
    if (!keysOk(e, ["entryId", "sourceClass", "importModes", "target", "access"], ["sourceRoot", "authority", "expectedDigest", "fsType"]) || !isStr(e.entryId) || catById.has(e.entryId) || !CLASSES.has(String(e.sourceClass)) || !isCanon(e.target) || catTargets.has(e.target) || !Array.isArray(e.importModes) || e.importModes.length === 0 || !e.importModes.every((m) => MODES.has(String(m))) || (e.access !== "ro" && e.access !== "private")) return fail("agy-manifest-invalid", "Invalid catalog entry");
    if ((e.sourceClass === "fixed-file" || e.sourceClass === "imported-dir") && (!isCanon(e.sourceRoot) || e.sourceRoot === "/")) return fail("agy-manifest-invalid", "Fixed/dir catalog entry requires non-root canonical sourceRoot");
    if ((e.sourceClass === "worktree" || e.sourceClass === "generated") && !isStr(e.authority)) return fail("agy-manifest-invalid", "Dynamic catalog entry requires runtime authority");
    if (e.sourceClass !== "private-fs" && e.access !== "ro") return fail("agy-mount-access", "Non-private catalog entry must be read-only");
    if (e.expectedDigest !== undefined && !isHex(e.expectedDigest)) return fail("agy-manifest-invalid", "Invalid catalog expectedDigest");
    catById.set(e.entryId, e as unknown as AgyCatalogEntry); catTargets.add(e.target);
  }
  const cat = rawCat as unknown as AgySourceCatalogV1, catalogueDigest = digestAgySourceCatalog(cat);
  if (catalogueDigest !== exp.expectedCatalogueDigest || cat.generation !== exp.deploymentGeneration) return fail("agy-manifest-drift", "Catalog digest or generation mismatch");
  if (!keysOk(rawMan, ["schema", "runId", "incarnation", "view", "deploymentGeneration", "catalogueDigest", "compilerIdentity", "policy", "nativeArgv", "entries"]) || rawMan.schema !== AGY_MANIFEST_SCHEMA || !Array.isArray(rawMan.nativeArgv) || rawMan.nativeArgv.length === 0 || rawMan.nativeArgv.length > MAX_ITEMS || !rawMan.nativeArgv.every(isStr) || !Array.isArray(rawMan.entries) || rawMan.entries.length === 0 || rawMan.entries.length > MAX_ITEMS) return fail("agy-manifest-invalid", "Invalid enforcement manifest schema");
  if ((SHELLS.has(posix.basename(String(rawMan.nativeArgv[0]))) && rawMan.nativeArgv.some((a) => /^-[a-zA-Z]*c$/.test(String(a)))) || rawMan.nativeArgv.includes("--dangerously-skip-permissions")) return fail("agy-manifest-invalid", "Prohibited shell or bypass flag in nativeArgv");
  const p = rawMan.policy;
  if (!keysOk(p, ["source", "conductor", "engine", "stamp", "jobBudget", "secrets", "git", "network", "controlSpace", "account"]) || p.source !== "operator-rule" || p.engine !== "agy" || p.conductor !== exp.conductor || p.jobBudget !== 0 || p.secrets !== "registry" || p.git !== "linked-worktree" || p.network !== "relay" || p.controlSpace !== "readonly" || p.account !== "dedicated" || !stampOk(p.stamp)) return fail("agy-manifest-invalid", "Invalid AGY manifest policy controls");
  if (p.stamp.name !== exp.policyStamp.name || p.stamp.version !== exp.policyStamp.version || p.stamp.contentHash !== exp.policyStamp.contentHash) return fail("agy-manifest-drift", "Materialised policy stamp mismatch");
  const man = rawMan as unknown as AgyEnforcementManifestV1;
  if (man.view !== "agy" || man.runId !== exp.runId || man.incarnation !== exp.incarnation || man.compilerIdentity !== exp.compilerIdentity) return fail("agy-verifier-binding", "Manifest run, view, or compiler binding mismatch");
  if (man.deploymentGeneration !== exp.deploymentGeneration || man.catalogueDigest !== exp.expectedCatalogueDigest) return fail("agy-manifest-drift", "Manifest generation or catalog digest drift");
  const manById = new Map<string, AgyManifestEntry>(), manByTarget = new Map<string, AgyManifestEntry>();
  for (const e of man.entries) {
    if (!keysOk(e, ["entryId", "catalogueEntryId", "sourceClass", "importMode", "target", "access"], ["sourcePath", "authority", "fsType"]) || !isStr(e.entryId) || manById.has(e.entryId) || !isCanon(e.target) || manByTarget.has(e.target)) return fail("agy-manifest-invalid", "Duplicate or malformed manifest entry");
    const c = catById.get(e.catalogueEntryId);
    if (!c || e.target !== c.target || e.sourceClass !== c.sourceClass || !c.importModes.includes(e.importMode)) return fail("agy-source-unapproved", `Entry ${e.entryId} outside approved catalog`);
    if (e.access !== c.access || (e.sourceClass !== "private-fs" && e.access !== "ro")) return fail("agy-mount-access", `Manifest entry ${e.entryId} widens access`);
    if (e.sourceClass !== "private-fs") {
      if (!isStr(e.sourcePath) || e.sourcePath === "/") return fail("agy-source-unapproved", `Manifest entry ${e.entryId} has invalid or root source`);
      if (!isCanon(e.sourcePath)) return fail("agy-source-alias", `Non-canonical sourcePath on ${e.entryId}`);
      if ((c.sourceRoot && !under(e.sourcePath, c.sourceRoot)) || (c.authority && e.authority !== c.authority)) return fail("agy-source-unapproved", `Source ${e.sourcePath} outside approved catalog authority/root`);
    }
    manById.set(e.entryId, e); manByTarget.set(e.target, e);
  }
  if (!Array.isArray(rawRecs) || rawRecs.length > MAX_ITEMS) return fail("agy-import-invalid", "Invalid import receipts list");
  const recById = new Map<string, ImportReceiptV1>(), recIds = new Set<string>();
  for (const r of rawRecs) {
    if (!keysOk(r, ["schema", "receiptId", "runId", "incarnation", "view", "entryId", "catalogueEntryId", "importMode", "observedSourcePath", "canonicalResolvedPath", "symlinkTraversed", "mountCrossing", "submountsPresent", "sourceIdentity", "resultingIdentity", "retainedIdentity", "contentDigest", "target", "protectionMode"], ["dirEntries", "generation"]) || r.schema !== AGY_IMPORT_RECEIPT_SCHEMA || !isStr(r.receiptId) || recIds.has(r.receiptId) || !isStr(r.entryId) || recById.has(r.entryId) || !srcIdOk(r.sourceIdentity) || !srcIdOk(r.resultingIdentity) || !objOk(r.retainedIdentity) || !isHex(r.contentDigest)) return fail("agy-import-invalid", "Malformed or duplicate import receipt");
    if (r.runId !== exp.runId || r.incarnation !== exp.incarnation || r.view !== "agy") return fail("agy-verifier-binding", "Import receipt run, view, or incarnation mismatch");
    const m = manById.get(r.entryId), c = m ? catById.get(m.catalogueEntryId) : undefined;
    if (!m || !c || m.sourceClass === "private-fs" || r.catalogueEntryId !== m.catalogueEntryId || r.importMode !== m.importMode || r.target !== m.target) return fail("agy-mount-provenance", `Receipt ${r.receiptId} does not match manifest entry`);
    if (!isCanon(r.observedSourcePath) || !isCanon(r.canonicalResolvedPath) || r.observedSourcePath !== m.sourcePath || r.canonicalResolvedPath !== r.observedSourcePath || r.symlinkTraversed !== false) return fail("agy-source-alias", `Source alias or symlink traversal on ${m.entryId}`);
    if (c.sourceRoot && !under(r.canonicalResolvedPath, c.sourceRoot)) return fail("agy-source-unapproved", `Resolved source outside approved root on ${m.entryId}`);
    if (r.mountCrossing !== false || r.submountsPresent !== false) return fail("agy-source-submount", `Unexpected mount crossing or submount on ${m.entryId}`);
    if ((r.resultingIdentity.objectType === "file" && r.resultingIdentity.linkCount !== 1) || (m.importMode === "bind-ro" && r.sourceIdentity.objectType === "file" && r.sourceIdentity.linkCount !== 1)) return fail("agy-source-hardlink", `Disallowed external hard link on ${m.entryId}`);
    const expType = m.sourceClass === "fixed-file" ? "file" : m.sourceClass === "generated" ? r.sourceIdentity.objectType : "dir";
    if (r.sourceIdentity.objectType !== expType || !sameObj(r.retainedIdentity, r.resultingIdentity) || (m.importMode === "bind-ro" && !sameObj(r.resultingIdentity, r.sourceIdentity))) return fail("agy-source-identity", `Source or retained identity mismatch on ${m.entryId}`);
    if (r.protectionMode !== "ro") return fail("agy-mount-access", `Receipt ${r.receiptId} is not read-only`);
    if ((c.expectedDigest && r.contentDigest !== c.expectedDigest) || (m.sourceClass === "generated" && (!keysOk(r.generation, ["operation", "inputDigest", "outputDigest"]) || !isStr(r.generation.operation) || !isHex(r.generation.inputDigest) || r.generation.outputDigest !== r.contentDigest))) return fail("agy-import-invalid", `Digest or generation provenance mismatch on ${m.entryId}`);
    if (m.sourceClass === "imported-dir") {
      if (!Array.isArray(r.dirEntries) || r.dirEntries.length === 0 || r.dirEntries.length > MAX_DIR) return fail("agy-import-invalid", `Missing bounded dir inventory on ${m.entryId}`);
      const rels = new Set<string>();
      for (const d of r.dirEntries) {
        if (!keysOk(d, ["relativePath", "objectType", "sourceIdentity", "destinationIdentity", "protectionMode", "mountCrossing"], ["contentDigest"]) || !isRel(d.relativePath) || rels.has(d.relativePath) || (d.objectType !== "file" && d.objectType !== "dir") || !srcIdOk(d.sourceIdentity) || !objOk(d.destinationIdentity)) return fail("agy-import-invalid", `Invalid dir entry in ${m.entryId}`);
        if (d.mountCrossing !== false) return fail("agy-source-submount", `Dir submount in ${m.entryId}`);
        if (d.objectType === "file" && d.sourceIdentity.linkCount !== 1) return fail("agy-source-hardlink", `External hard link in dir ${m.entryId}`);
        if (d.sourceIdentity.objectType !== d.objectType || d.destinationIdentity.objectType !== d.objectType || (m.importMode === "bind-ro" && !sameObj(d.destinationIdentity, d.sourceIdentity))) return fail("agy-source-identity", `Dir entry identity mismatch in ${m.entryId}`);
        if (d.protectionMode !== "ro") return fail("agy-mount-access", `Dir entry not read-only in ${m.entryId}`);
        if (d.objectType === "file" && !isHex(d.contentDigest)) return fail("agy-import-invalid", `Missing file digest in dir ${m.entryId}`);
        rels.add(d.relativePath);
      }
    }
    recIds.add(r.receiptId); recById.set(r.entryId, r as unknown as ImportReceiptV1);
  }
  for (const e of man.entries) if (e.sourceClass !== "private-fs" && !recById.has(e.entryId)) return fail("agy-import-invalid", `Missing import receipt for ${e.entryId}`);
  if (!keysOk(rawObs, ["schema", "runId", "incarnation", "view", "namespaceId", "verifierDigest", "deploymentGeneration", "mounts"]) || rawObs.schema !== AGY_NAMESPACE_OBS_SCHEMA || !Array.isArray(rawObs.mounts) || rawObs.mounts.length === 0 || rawObs.mounts.length > MAX_ITEMS) return fail("agy-manifest-invalid", "Invalid namespace observation schema");
  if (rawObs.view !== "agy" || rawObs.runId !== exp.runId || rawObs.incarnation !== exp.incarnation || rawObs.namespaceId !== exp.namespaceId || rawObs.verifierDigest !== exp.verifierDigest) return fail("agy-verifier-binding", "Verifier view, namespace, or incarnation mismatch");
  if (rawObs.deploymentGeneration !== exp.deploymentGeneration) return fail("agy-manifest-drift", "Observed deployment generation mismatch");
  const obsByTarget = new Map<string, { m: ObservedMountV1; idx: number }>(), srcTargets = man.entries.filter((e) => e.sourceClass !== "private-fs").map((e) => e.target);
  for (const [idx, m] of rawObs.mounts.entries()) {
    if (!keysOk(m, ["mountId", "parentMountId", "target", "fsType", "mountRoot", "access", "propagation"], ["underlyingObject"]) || !isStr(m.mountId) || !isStr(m.parentMountId) || !isCanon(m.target) || !isStr(m.fsType) || !isStr(m.mountRoot) || (m.access !== "ro" && m.access !== "rw") || !["private", "shared", "slave", "unbindable"].includes(String(m.propagation))) return fail("agy-mount-unexpected", "Malformed observed mount");
    const target = m.target;
    if (obsByTarget.has(target)) return fail("agy-mount-unexpected", `Duplicate mount target ${target}`);
    const entry = manByTarget.get(target);
    if (!entry) return fail(srcTargets.some((st) => st !== target && under(target, st)) ? "agy-source-submount" : "agy-mount-unexpected", `Unplanned mount at ${target}`);
    if (m.propagation !== "private" || (entry.access === "ro" && m.access !== "ro")) return fail("agy-mount-access", `Invalid mount access or propagation at ${target}`);
    if ((entry.fsType && m.fsType !== entry.fsType) || (entry.sourceClass === "private-fs" && !VIRTUAL_FS.has(String(m.fsType)))) return fail("agy-mount-provenance", `Unexpected filesystem type at ${target}`);
    if (entry.sourceClass !== "private-fs" && (!objOk(m.underlyingObject) || !sameObj(m.underlyingObject, recById.get(entry.entryId)!.resultingIdentity))) return fail("agy-mount-provenance", `Mounted object mismatch at ${target}`);
    obsByTarget.set(target, { m: m as unknown as ObservedMountV1, idx });
  }
  for (const e of man.entries) if (!obsByTarget.has(e.target)) return fail("agy-mount-missing", `Planned mount missing at ${e.target}`);
  for (const [tA, a] of obsByTarget) for (const [tB, b] of obsByTarget) if (tA !== tB && under(tB, tA) && a.idx >= b.idx) return fail("agy-mount-unexpected", `Target ${tB} shadowed by ${tA}`);
  return { ok: true, manifestDigest: digestAgyEnforcementManifest(man), catalogueDigest, verifiedTargets: man.entries.map((e) => e.target) };
}
