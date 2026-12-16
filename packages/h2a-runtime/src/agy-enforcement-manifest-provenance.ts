import { arrOk, chk, isCanon, isHex, isStr, keysOk, type AgyManifestExpectation,
  type AgyManifestEntry, type ImportReceiptV1 } from "./agy-enforcement-manifest.js";
import { sameSrc, srcIdOk, type AgySourceIdentity } from "./agy-enforcement-manifest-checks.js";
export type AgyWorktreeExpectation = Readonly<{ authority: string; path: string; repo: string;
  gitCommonDir: string; revision: string; reservationId: string; identity: AgySourceIdentity; treeDigest: string;
  mountRoot: string }>;
export type AgyGeneratedExpectation = Readonly<{ catalogueEntryId: string; authority: string; operation: string;
  sourcePath: string; target: string; inputDigest: string; outputDigest: string;
  resultingIdentity: AgySourceIdentity; mountRoot: string }>;
export type AgyWorktreeReceiptMeta = Readonly<{ authority: string; repo: string; gitCommonDir: string;
  revision: string; reservationId: string }>;
/** Validate and bind dynamic worktree and generated entries/receipts to expectation (#893 P1 7a.4). */
export function verifyDynamicProvenance(
  ex: AgyManifestExpectation, manEntries: readonly AgyManifestEntry[], rr: readonly ImportReceiptV1[],
): ReadonlyMap<string, string> {
  const wt = ex.worktree;
  chk(keysOk(wt, ["authority", "path", "repo", "gitCommonDir", "revision", "reservationId", "identity", "treeDigest",
    "mountRoot"]) && isStr(wt.authority) && isCanon(wt.path) && wt.path !== "/" && isStr(wt.repo)
    && isCanon(wt.gitCommonDir) && isStr(wt.revision) && isStr(wt.reservationId) && srcIdOk(wt.identity)
    && wt.identity.objectType === "dir" && isHex(wt.treeDigest) && isCanon(wt.mountRoot),
    "agy-manifest-invalid", "Bad worktree expectation");
  chk(arrOk(ex.generatedSources), "agy-manifest-invalid", "Bad generatedSources expectation");
  const genExp = new Map<string, AgyGeneratedExpectation>();
  for (const g of ex.generatedSources) {
    chk(keysOk(g, ["catalogueEntryId", "authority", "operation", "sourcePath", "target", "inputDigest",
      "outputDigest", "resultingIdentity", "mountRoot"]) && isStr(g.catalogueEntryId)
      && !genExp.has(g.catalogueEntryId) && isStr(g.authority) && isStr(g.operation) && isCanon(g.sourcePath)
      && g.sourcePath !== "/" && isCanon(g.target) && isHex(g.inputDigest) && isHex(g.outputDigest)
      && srcIdOk(g.resultingIdentity) && isCanon(g.mountRoot), "agy-manifest-invalid", "Bad generated expectation");
    genExp.set(g.catalogueEntryId, g);
  }
  const recById = new Map(rr.map((r) => [r.entryId, r]));
  const dynRoots = new Map<string, string>();
  for (const m of manEntries) {
    if (m.sourceClass === "worktree") {
      chk(m.authority === wt.authority && m.sourcePath === wt.path,
        "agy-source-unapproved", `Worktree entry ${m.entryId} drifts from provisioner path or authority`);
      const r = recById.get(m.entryId)!;
      chk(keysOk(r.worktree, ["authority", "repo", "gitCommonDir", "revision", "reservationId"])
        && isStr(r.worktree.authority) && isStr(r.worktree.repo) && isCanon(r.worktree.gitCommonDir)
        && isStr(r.worktree.revision) && isStr(r.worktree.reservationId),
        "agy-import-invalid", `Bad worktree metadata on ${r.receiptId}`);
      chk(r.worktree.authority === wt.authority && r.worktree.repo === wt.repo
        && r.worktree.gitCommonDir === wt.gitCommonDir && r.worktree.revision === wt.revision
        && r.worktree.reservationId === wt.reservationId,
        "agy-verifier-binding", `Worktree provenance mismatch on ${r.receiptId}`);
      chk(sameSrc(r.sourceIdentity, wt.identity) && sameSrc(r.resultingIdentity, wt.identity),
        "agy-source-identity", `Worktree identity mismatch on ${m.entryId}`);
      chk(r.contentDigest === wt.treeDigest, "agy-import-invalid", `Worktree tree digest drift on ${m.entryId}`);
      dynRoots.set(m.entryId, wt.mountRoot);
    } else if (m.sourceClass === "generated") {
      const g = genExp.get(m.catalogueEntryId);
      chk(Boolean(g && m.authority === g.authority && m.sourcePath === g.sourcePath && m.target === g.target),
        "agy-source-unapproved", `Generated entry ${m.entryId} drifts from expectation`);
      const r = recById.get(m.entryId)!;
      const gen = r.generation!;
      chk(gen.authority === g!.authority && gen.operation === g!.operation && gen.inputDigest === g!.inputDigest
        && gen.outputDigest === g!.outputDigest,
        "agy-verifier-binding", `Generation provenance mismatch on ${r.receiptId}`);
      chk(sameSrc(r.resultingIdentity, g!.resultingIdentity),
        "agy-source-identity", `Generated identity mismatch on ${m.entryId}`);
      dynRoots.set(m.entryId, g!.mountRoot);
    }
  }
  return dynRoots;
}