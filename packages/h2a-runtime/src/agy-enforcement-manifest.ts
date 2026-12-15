import { createHash } from "node:crypto";
import { posix } from "node:path";
import { verifyCatAndManRules, verifyReceiptsIdentity, type AgyDestProt, type AgyObjectId,
  type AgySourceIdentity } from "./agy-enforcement-manifest-checks.js";
import { verifyDynamicProvenance, type AgyGeneratedExpectation, type AgyWorktreeExpectation,
  type AgyWorktreeReceiptMeta } from "./agy-enforcement-manifest-provenance.js";
import { digestAgyDirInventory, verifyDirInventory, verifyObsTopology, type ImportedDirEntryV1,
  type ObservedMountV1 } from "./agy-enforcement-manifest-topology.js";
export { digestAgyDirInventory };
export type { AgyDestProt, AgyGeneratedExpectation, AgyObjectId, AgySourceIdentity, AgyWorktreeExpectation,
  AgyWorktreeReceiptMeta, ImportedDirEntryV1, ObservedMountV1 };
export const AGY_CATALOG_SCHEMA = "h2a.agy-source-catalog.v1" as const;
export const AGY_MANIFEST_SCHEMA = "h2a.agy-enforcement-manifest.v1" as const;
export const AGY_IMPORT_RECEIPT_SCHEMA = "h2a.import-receipt.v1" as const;
export const AGY_NAMESPACE_OBS_SCHEMA = "h2a.namespace-observation.v1" as const;
export type AgyManifestReason = "agy-manifest-invalid" | "agy-manifest-drift" | "agy-source-unapproved"
  | "agy-source-identity" | "agy-source-alias" | "agy-source-submount" | "agy-source-hardlink" | "agy-import-invalid"
  | "agy-mount-missing" | "agy-mount-unexpected" | "agy-mount-provenance" | "agy-mount-access" | "agy-verifier-binding";
export type AgySourceClass = "fixed-file" | "imported-dir" | "worktree" | "generated" | "private-fs";
export type AgyImportMode = "bind-ro" | "private-copy" | "generated" | "private-fs";
type R = Record<string, unknown>;
type Head = Readonly<{ runId: string; incarnation: string; view: "agy"; deploymentGeneration: string }>;
type Cfg = Readonly<{ target: string; access: "ro" | "private"; effectiveAccess: "ro" | "rw"; fsType: string }>;
export type AgyCatalogEntry = Cfg & Readonly<{ entryId: string; sourceClass: AgySourceClass;
  importModes: readonly AgyImportMode[]; sourceRoot?: string; authority?: string; expectedDigest?: string;
  expectedSourceIdentity?: AgySourceIdentity; expectedDestProtection?: AgyDestProt; expectedMountRoot?: string }>;
export type AgySourceCatalogV1 = Readonly<{ schema: typeof AGY_CATALOG_SCHEMA; generation: string;
  entries: readonly AgyCatalogEntry[] }>;
export type AgyPolicyStamp = Readonly<{ name: string; version: string; contentHash: string }>;
export type AgyManifestPolicyBinding = Readonly<{ source: "operator-rule"; conductor: string; engine: "agy";
  stamp: AgyPolicyStamp; jobBudget: 0; secrets: "registry"; git: "linked-worktree"; network: "relay";
  controlSpace: "readonly"; account: "dedicated" }>;
export type AgyManifestEntry = Cfg & Readonly<{ entryId: string; catalogueEntryId: string; sourceClass: AgySourceClass;
  importMode: AgyImportMode; sourcePath?: string; authority?: string }>;
export type AgyEnforcementManifestV1 = Head & Readonly<{ schema: typeof AGY_MANIFEST_SCHEMA; catalogueDigest: string;
  compilerIdentity: string; policy: AgyManifestPolicyBinding; nativeArgv: readonly string[];
  entries: readonly AgyManifestEntry[] }>;
export type ImportReceiptV1 = Head & Readonly<{ schema: typeof AGY_IMPORT_RECEIPT_SCHEMA; receiptId: string;
  manifestDigest: string; entryId: string; catalogueEntryId: string; importMode: Exclude<AgyImportMode, "private-fs">;
  observedSourcePath: string; canonicalResolvedPath: string; symlinkTraversed: boolean; mountCrossing: boolean;
  submountsPresent: boolean; sourceIdentity: AgySourceIdentity; resultingIdentity: AgySourceIdentity;
  retainedIdentity: AgyObjectId;
  contentDigest: string; target: string; protectionMode: "ro"; dirEntries?: readonly ImportedDirEntryV1[];
  worktree?: AgyWorktreeReceiptMeta;
  generation?: Readonly<{ authority: string; operation: string; inputDigest: string; outputDigest: string }> }>;
export type NamespaceObservationV1 = Head & Readonly<{ schema: typeof AGY_NAMESPACE_OBS_SCHEMA; namespaceId: string;
  verifierDigest: string; mounts: readonly ObservedMountV1[] }>;
export type AgyManifestExpectation = Readonly<{ expectedCatalogueDigest: string; expectedManifestDigest: string;
  deploymentGeneration: string; runId: string; incarnation: string; namespaceId: string; verifierDigest: string;
  compilerIdentity: string; conductor: string; policyStamp: AgyPolicyStamp;
  worktree: AgyWorktreeExpectation; generatedSources: readonly AgyGeneratedExpectation[] }>;
export type AgyManifestVerificationResult = Readonly<{ ok: true; manifestDigest: string; catalogueDigest: string;
  verifiedTargets: readonly string[] }> | Readonly<{ ok: false; reason: AgyManifestReason; message: string }>;
const RK = ["schema", "receiptId", "runId", "incarnation", "view", "deploymentGeneration", "manifestDigest", "entryId",
  "catalogueEntryId", "importMode", "observedSourcePath", "canonicalResolvedPath", "symlinkTraversed", "mountCrossing",
  "submountsPresent", "sourceIdentity", "resultingIdentity", "retainedIdentity", "contentDigest", "target",
  "protectionMode"];
class MErr extends Error {
  constructor(readonly reason: AgyManifestReason, m: string) {
    super(m);
  }
}
export function chk(ok: boolean, r: AgyManifestReason, m: string): asserts ok {
  if (!ok) throw new MErr(r, m);
}
export const isRec = (v: unknown): v is R => typeof v === "object" && v !== null
  && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !/[\x00-\x1f\x7f]/.test(v);
export const isHex = (v: unknown): v is string => isStr(v) && /^[0-9a-f]{64}$/.test(v);
export const isCanon = (p: unknown): p is string => isStr(p) && p.startsWith("/") && posix.resolve(p) === p;
export const under = (p: string, r: string): boolean => p === r || p.startsWith(r === "/" ? "/" : `${r}/`);
export const keysOk = (v: unknown, req: readonly string[], opt: readonly string[] = []): v is R =>
  isRec(v) && req.every((k) => Object.hasOwn(v, k)) && Object.keys(v).every((k) => req.includes(k) || opt.includes(k));
export const arrOk = (v: unknown): v is readonly unknown[] => Array.isArray(v) && v.length > 0 && v.length <= 256;
const stampOk = (v: unknown): v is AgyPolicyStamp =>
  keysOk(v, ["name", "version", "contentHash"]) && isStr(v.name) && isStr(v.version) && isHex(v.contentHash);
export const sha256 = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export function digestAgySourceCatalog(c: AgySourceCatalogV1): string {
  const rows = [...c.entries].sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0)).map((e) => [
    e.entryId, e.sourceClass, e.sourceRoot ?? null, e.authority ?? null, e.target, [...e.importModes].sort(), e.access,
    e.effectiveAccess, e.fsType, e.expectedDigest ?? null, e.expectedSourceIdentity ?? null,
    e.expectedDestProtection ?? null, e.expectedMountRoot ?? null]);
  return sha256([c.schema, c.generation, rows]);
}
export function digestAgyEnforcementManifest(m: AgyEnforcementManifestV1): string {
  const p = m.policy;
  const rows = m.entries.map((e) => [e.entryId, e.catalogueEntryId, e.sourceClass, e.importMode, e.sourcePath ?? null,
    e.authority ?? null, e.target, e.access, e.effectiveAccess, e.fsType]);
  return sha256([m.schema, m.runId, m.incarnation, m.view, m.deploymentGeneration, m.catalogueDigest,
    m.compilerIdentity, [p.source, p.conductor, p.engine, p.stamp.name, p.stamp.version, p.stamp.contentHash,
      p.jobBudget, p.secrets, p.git, p.network, p.controlSpace, p.account], m.nativeArgv, rows]);
}
/** Closed expectation/manifest/receipt/namespace proof consumer (#893 P1 7a). */
export function verifyAgyEnforcementManifest(input: Readonly<{ expectation: AgyManifestExpectation;
  catalog: unknown; manifest: unknown; receipts: unknown; observation: unknown }>): AgyManifestVerificationResult {
  try {
    const { expectation: ex, catalog: rc, manifest: rm, receipts: rr, observation: ro } = input;
    const bnd = (x: R) => x.view === "agy" && x.runId === ex.runId && x.incarnation === ex.incarnation;
    chk(keysOk(ex, ["expectedCatalogueDigest", "expectedManifestDigest", "verifierDigest", "deploymentGeneration",
      "runId", "incarnation", "namespaceId", "compilerIdentity", "conductor", "policyStamp", "worktree",
      "generatedSources"]) && stampOk(ex.policyStamp)
      && isHex(ex.verifierDigest) && isHex(ex.expectedCatalogueDigest) && isHex(ex.expectedManifestDigest) && [
      ex.deploymentGeneration, ex.runId, ex.incarnation, ex.namespaceId, ex.compilerIdentity, ex.conductor]
      .every(isStr), "agy-manifest-invalid", "Bad exp");
    chk(keysOk(rc, ["schema", "generation", "entries"]) && rc.schema === AGY_CATALOG_SCHEMA
      && isStr(rc.generation) && arrOk(rc.entries), "agy-manifest-invalid", "Bad cat");
    const cat = new Map((rc.entries as readonly R[]).map((e) => [e?.entryId, e as AgyCatalogEntry]));
    chk(rc.entries.every((e) => keysOk(e, ["entryId", "sourceClass", "importModes", "target", "access",
      "effectiveAccess", "fsType"], ["sourceRoot", "authority", "expectedDigest", "expectedSourceIdentity",
        "expectedDestProtection", "expectedMountRoot"]) && isStr(e.entryId))
      && cat.size === rc.entries.length, "agy-manifest-invalid", "Bad cat entry");
    const catalogueDigest = digestAgySourceCatalog(rc as unknown as AgySourceCatalogV1);
    chk(catalogueDigest === ex.expectedCatalogueDigest && rc.generation === ex.deploymentGeneration,
      "agy-manifest-drift", "Cat drift");
    chk(keysOk(rm, ["schema", "runId", "incarnation", "view", "deploymentGeneration", "catalogueDigest",
      "compilerIdentity", "policy", "nativeArgv", "entries"]) && rm.schema === AGY_MANIFEST_SCHEMA
      && arrOk(rm.nativeArgv) && rm.nativeArgv.every(isStr) && arrOk(rm.entries), "agy-manifest-invalid", "Bad man");
    const p = rm.policy;
    chk(keysOk(p, ["source", "conductor", "engine", "stamp", "jobBudget", "secrets", "git", "network", "controlSpace",
      "account"]) && p.conductor === ex.conductor && stampOk(p.stamp), "agy-manifest-invalid", "Bad policy");
    const man = rm as unknown as AgyEnforcementManifestV1;
    chk(bnd(rm) && man.compilerIdentity === ex.compilerIdentity, "agy-verifier-binding", "Manifest bind");
    const manId = new Map<string, AgyManifestEntry>();
    for (const e of man.entries) {
      chk(keysOk(e, ["entryId", "catalogueEntryId", "sourceClass", "importMode", "target", "access",
        "effectiveAccess", "fsType"], ["sourcePath", "authority"]) && isStr(e.entryId) && !manId.has(e.entryId)
        && isCanon(e.target), "agy-manifest-invalid", "Bad entry");
      const c = cat.get(e.catalogueEntryId);
      chk(Boolean(c && e.target === c.target && e.sourceClass === c.sourceClass && c.importModes.includes(e.importMode))
        && (e.sourceClass === "private-fs" || (isStr(e.sourcePath) && e.sourcePath !== "/"
          && (!c!.sourceRoot || under(e.sourcePath, c!.sourceRoot)))), "agy-source-unapproved", "Unapproved");
      manId.set(e.entryId, e);
    }
    verifyCatAndManRules(cat, rm, ex);
    chk(digestAgyEnforcementManifest(man) === ex.expectedManifestDigest, "agy-manifest-drift", "Manifest drift");
    chk(Array.isArray(rr) && rr.length <= 256, "agy-import-invalid", "Bad receipts");
    const seen = new Set<string>();
    for (const r of rr) {
      chk(isRec(r) && r.schema === AGY_IMPORT_RECEIPT_SCHEMA && isStr(r.entryId) && !seen.has(r.entryId),
        "agy-import-invalid", "Bad receipt");
      const m = manId.get(r.entryId as string);
      chk(Boolean(m && m.sourceClass !== "private-fs"), "agy-mount-provenance", "Unknown receipt");
      chk(keysOk(r, m!.sourceClass === "imported-dir" ? [...RK, "dirEntries"] : m!.sourceClass === "worktree"
        ? [...RK, "dirEntries", "worktree"] : m!.sourceClass === "generated" ? [...RK, "generation"] : RK)
        && isHex(r.contentDigest) && isHex(r.manifestDigest) && isStr(r.deploymentGeneration),
        "agy-import-invalid", "Bad receipt schema");
      chk(bnd(r), "agy-verifier-binding", "Receipt bind");
      chk(r.deploymentGeneration === ex.deploymentGeneration && r.manifestDigest === ex.expectedManifestDigest,
        "agy-manifest-drift", "Receipt drift");
      chk(m!.sourceClass !== "generated" || (keysOk(r.generation, ["authority", "operation", "inputDigest",
        "outputDigest"]) && isStr(r.generation.authority) && isStr(r.generation.operation)
        && isHex(r.generation.inputDigest) && r.generation.outputDigest === r.contentDigest),
        "agy-import-invalid", "Bad gen");
      seen.add(r.entryId as string);
    }
    chk(man.entries.every((e) => e.sourceClass === "private-fs" || seen.has(e.entryId)), "agy-import-invalid", "No");
    const dynRoots = verifyDynamicProvenance(ex, man.entries, rr as readonly ImportReceiptV1[]);
    verifyReceiptsIdentity(rr as readonly ImportReceiptV1[], manId, cat);
    for (const r of rr as readonly ImportReceiptV1[]) {
      if (r.dirEntries) {
        verifyDirInventory(r, manId.get(r.entryId)!);
      }
    }
    chk(keysOk(ro, ["schema", "runId", "incarnation", "view", "namespaceId", "verifierDigest", "deploymentGeneration",
      "mounts"]) && ro.schema === AGY_NAMESPACE_OBS_SCHEMA && arrOk(ro.mounts), "agy-manifest-invalid", "Bad obs");
    chk(bnd(ro) && ro.namespaceId === ex.namespaceId && ro.verifierDigest === ex.verifierDigest,
      "agy-verifier-binding", "Obs bind");
    chk(ro.deploymentGeneration === ex.deploymentGeneration, "agy-manifest-drift", "Obs drift");
    verifyObsTopology(ro, man, cat, rr as readonly ImportReceiptV1[], dynRoots);
    return { ok: true, manifestDigest: ex.expectedManifestDigest, catalogueDigest,
      verifiedTargets: man.entries.map((e) => e.target) };
  } catch (e) {
    if (e instanceof MErr) return { ok: false, reason: e.reason, message: e.message };
    throw e;
  }
}
