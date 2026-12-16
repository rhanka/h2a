import { describe, expect, it } from "vitest";
import {
  AGY_CATALOG_SCHEMA,
  AGY_IMPORT_RECEIPT_SCHEMA,
  AGY_MANIFEST_SCHEMA,
  AGY_NAMESPACE_OBS_SCHEMA,
  digestAgyDirInventory,
  digestAgyEnforcementManifest,
  digestAgySourceCatalog,
  verifyAgyEnforcementManifest,
  type AgyEnforcementManifestV1,
  type AgyManifestExpectation,
  type AgySourceCatalogV1,
  type ImportReceiptV1,
  type ImportedDirEntryV1,
  type NamespaceObservationV1,
} from "./agy-enforcement-manifest.js";

const GEN = "gen-2026-12-15-01";
const RUN_ID = "run:fixture-7a-001";
const INCARNATION = "inc-7a-001";
const NS_ID = "mnt:[4026532901]";
const VERIFIER_DIGEST = "1".repeat(64);
const COMPILER_ID = "h2a-agy-compiler@1";
const DIGEST_BIN = "a".repeat(64);
const DIGEST_CERT_FILE = "b".repeat(64);
const DIGEST_WT_FILE = "c".repeat(64);
const DIGEST_GIT = "d".repeat(64);
const DIGEST_GIT_IN = "e".repeat(64);
const DIGEST_DEP = "f".repeat(64);

const POLICY_STAMP = { name: "agy-hydrogen-canary", version: "1", contentHash: "2".repeat(64) } as const;

const idBin = { fsId: "fs-opt", dev: "259:1", ino: "1001", objectType: "file" as const, uid: 0, mode: 0o555, linkCount: 1 };
const idCerts = { fsId: "fs-etc", dev: "259:1", ino: "2001", objectType: "dir" as const, uid: 0, mode: 0o555, linkCount: 2 };
const idCertEntry = { fsId: "fs-etc", dev: "259:1", ino: "2002", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };
const idDepSrc = { fsId: "fs-opt", dev: "259:1", ino: "3001", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 2 };
const idDepCopy = { fsId: "fs-priv", dev: "259:2", ino: "3002", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };
const idWt = { fsId: "fs-lanes", dev: "259:3", ino: "4001", objectType: "dir" as const, uid: 1000, mode: 0o755, linkCount: 2 };
const idWtFile = { fsId: "fs-lanes", dev: "259:3", ino: "4002", objectType: "file" as const, uid: 1000, mode: 0o444, linkCount: 1 };
const idGit = { fsId: "fs-run", dev: "0:42", ino: "5001", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };

const obj = (id: { fsId: string; dev: string; ino: string; objectType: "file" | "dir" }) => ({
  fsId: id.fsId, dev: id.dev, ino: id.ino, objectType: id.objectType,
});

const certDirEntries: ImportedDirEntryV1[] = [{
  relativePath: "ca.pem", objectType: "file", sourceIdentity: idCertEntry,
  destinationIdentity: obj(idCertEntry), contentDigest: DIGEST_CERT_FILE, protectionMode: "ro", mountCrossing: false,
}];
const wtDirEntries: ImportedDirEntryV1[] = [{
  relativePath: "README.md", objectType: "file", sourceIdentity: idWtFile,
  destinationIdentity: obj(idWtFile), contentDigest: DIGEST_WT_FILE, protectionMode: "ro", mountCrossing: false,
}];
const DIGEST_CERT = digestAgyDirInventory(certDirEntries);
const DIGEST_WT = digestAgyDirInventory(wtDirEntries);

export function makeCatalog(): AgySourceCatalogV1 {
  return {
    schema: AGY_CATALOG_SCHEMA,
    generation: GEN,
    entries: [
      { entryId: "root-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/", access: "private", effectiveAccess: "ro", fsType: "tmpfs", expectedMountRoot: "/" },
      { entryId: "proc-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/proc", access: "private", effectiveAccess: "ro", fsType: "proc", expectedMountRoot: "/" },
      { entryId: "dev-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/dev", access: "private", effectiveAccess: "rw", fsType: "devtmpfs", expectedMountRoot: "/" },
      { entryId: "tmp-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/tmp", access: "private", effectiveAccess: "rw", fsType: "tmpfs", expectedMountRoot: "/" },
      { entryId: "agy-bin", sourceClass: "fixed-file", importModes: ["bind-ro"], sourceRoot: "/opt/fixture-agy/bin", target: "/usr/local/bin/agy", access: "ro", effectiveAccess: "ro", fsType: "ext4", expectedDigest: DIGEST_BIN, expectedSourceIdentity: idBin, expectedMountRoot: "/opt/fixture-agy/bin/agy" },
      { entryId: "ca-certs", sourceClass: "imported-dir", importModes: ["bind-ro"], sourceRoot: "/etc/fixture-ssl", target: "/etc/ssl/certs", access: "ro", effectiveAccess: "ro", fsType: "ext4", expectedDigest: DIGEST_CERT, expectedSourceIdentity: idCerts, expectedMountRoot: "/etc/fixture-ssl/certs" },
      { entryId: "dep-copy", sourceClass: "fixed-file", importModes: ["private-copy"], sourceRoot: "/opt/fixture-deps", target: "/opt/deps/lib.js", access: "ro", effectiveAccess: "ro", fsType: "ext4", expectedDigest: DIGEST_DEP, expectedSourceIdentity: idDepSrc, expectedDestProtection: { uid: 0, mode: 0o444 }, expectedMountRoot: "/private-store/lib.js" },
      { entryId: "lane-wt", sourceClass: "worktree", importModes: ["bind-ro"], authority: "provisioner-worktree", target: "/workspace", access: "ro", effectiveAccess: "ro", fsType: "ext4" },
      { entryId: "synth-git", sourceClass: "generated", importModes: ["generated"], authority: "synthetic-git", target: "/workspace/.git", access: "ro", effectiveAccess: "ro", fsType: "tmpfs" },
    ],
  };
}

export function makeFixture() {
  const catalog = makeCatalog();
  const catalogueDigest = digestAgySourceCatalog(catalog);
  const manifest: AgyEnforcementManifestV1 = {
    schema: AGY_MANIFEST_SCHEMA,
    runId: RUN_ID,
    incarnation: INCARNATION,
    view: "agy",
    deploymentGeneration: GEN,
    catalogueDigest,
    compilerIdentity: COMPILER_ID,
    policy: {
      source: "operator-rule",
      conductor: "fixture-conductor",
      engine: "agy",
      stamp: POLICY_STAMP,
      jobBudget: 0,
      secrets: "registry",
      git: "linked-worktree",
      network: "relay",
      controlSpace: "readonly",
      account: "dedicated",
    },
    nativeArgv: ["/usr/bin/bwrap", "--unshare-all", "--ro-bind", "/opt/fixture-agy/bin/agy", "/usr/local/bin/agy"],
    entries: [
      { entryId: "m-root", catalogueEntryId: "root-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/", access: "private", effectiveAccess: "ro", fsType: "tmpfs" },
      { entryId: "m-proc", catalogueEntryId: "proc-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/proc", access: "private", effectiveAccess: "ro", fsType: "proc" },
      { entryId: "m-dev", catalogueEntryId: "dev-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/dev", access: "private", effectiveAccess: "rw", fsType: "devtmpfs" },
      { entryId: "m-tmp", catalogueEntryId: "tmp-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/tmp", access: "private", effectiveAccess: "rw", fsType: "tmpfs" },
      { entryId: "m-bin", catalogueEntryId: "agy-bin", sourceClass: "fixed-file", importMode: "bind-ro", sourcePath: "/opt/fixture-agy/bin/agy", target: "/usr/local/bin/agy", access: "ro", effectiveAccess: "ro", fsType: "ext4" },
      { entryId: "m-certs", catalogueEntryId: "ca-certs", sourceClass: "imported-dir", importMode: "bind-ro", sourcePath: "/etc/fixture-ssl/certs", target: "/etc/ssl/certs", access: "ro", effectiveAccess: "ro", fsType: "ext4" },
      { entryId: "m-dep", catalogueEntryId: "dep-copy", sourceClass: "fixed-file", importMode: "private-copy", sourcePath: "/opt/fixture-deps/lib.js", target: "/opt/deps/lib.js", access: "ro", effectiveAccess: "ro", fsType: "ext4" },
      { entryId: "m-wt", catalogueEntryId: "lane-wt", sourceClass: "worktree", importMode: "bind-ro", authority: "provisioner-worktree", sourcePath: "/var/lib/h2a-lanes/lane-1", target: "/workspace", access: "ro", effectiveAccess: "ro", fsType: "ext4" },
      { entryId: "m-git", catalogueEntryId: "synth-git", sourceClass: "generated", importMode: "generated", authority: "synthetic-git", sourcePath: "/run/h2a/synth/run-1/dot-git", target: "/workspace/.git", access: "ro", effectiveAccess: "ro", fsType: "tmpfs" },
    ],
  };
  const manifestDigest = digestAgyEnforcementManifest(manifest);
  const expectation: AgyManifestExpectation = {
    expectedCatalogueDigest: catalogueDigest,
    expectedManifestDigest: manifestDigest,
    deploymentGeneration: GEN,
    runId: RUN_ID,
    incarnation: INCARNATION,
    namespaceId: NS_ID,
    verifierDigest: VERIFIER_DIGEST,
    compilerIdentity: COMPILER_ID,
    conductor: "fixture-conductor",
    policyStamp: POLICY_STAMP,
    worktree: {
      authority: "provisioner-worktree",
      path: "/var/lib/h2a-lanes/lane-1",
      repo: "/srv/git/h2a.git",
      gitCommonDir: "/srv/git/h2a.git",
      revision: "deadbeef".repeat(5),
      reservationId: "res-lane-1",
      identity: idWt,
      treeDigest: DIGEST_WT,
      mountRoot: "/var/lib/h2a-lanes/lane-1",
    },
    generatedSources: [{
      catalogueEntryId: "synth-git",
      authority: "synthetic-git",
      operation: "synthetic-git-pointer",
      sourcePath: "/run/h2a/synth/run-1/dot-git",
      target: "/workspace/.git",
      inputDigest: DIGEST_GIT_IN,
      outputDigest: DIGEST_GIT,
      resultingIdentity: idGit,
      mountRoot: "/run/h2a/synth/run-1/dot-git",
    }],
  };

  const receipts: ImportReceiptV1[] = [
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-bin", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      deploymentGeneration: GEN, manifestDigest,
      entryId: "m-bin", catalogueEntryId: "agy-bin", importMode: "bind-ro",
      observedSourcePath: "/opt/fixture-agy/bin/agy", canonicalResolvedPath: "/opt/fixture-agy/bin/agy",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idBin, resultingIdentity: idBin, retainedIdentity: obj(idBin),
      contentDigest: DIGEST_BIN, target: "/usr/local/bin/agy", protectionMode: "ro",
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-certs", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      deploymentGeneration: GEN, manifestDigest,
      entryId: "m-certs", catalogueEntryId: "ca-certs", importMode: "bind-ro",
      observedSourcePath: "/etc/fixture-ssl/certs", canonicalResolvedPath: "/etc/fixture-ssl/certs",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idCerts, resultingIdentity: idCerts, retainedIdentity: obj(idCerts),
      contentDigest: DIGEST_CERT, target: "/etc/ssl/certs", protectionMode: "ro",
      dirEntries: certDirEntries,
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-dep", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      deploymentGeneration: GEN, manifestDigest,
      entryId: "m-dep", catalogueEntryId: "dep-copy", importMode: "private-copy",
      observedSourcePath: "/opt/fixture-deps/lib.js", canonicalResolvedPath: "/opt/fixture-deps/lib.js",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idDepSrc, resultingIdentity: idDepCopy, retainedIdentity: obj(idDepCopy),
      contentDigest: DIGEST_DEP, target: "/opt/deps/lib.js", protectionMode: "ro",
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-wt", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      deploymentGeneration: GEN, manifestDigest,
      entryId: "m-wt", catalogueEntryId: "lane-wt", importMode: "bind-ro",
      observedSourcePath: "/var/lib/h2a-lanes/lane-1", canonicalResolvedPath: "/var/lib/h2a-lanes/lane-1",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idWt, resultingIdentity: idWt, retainedIdentity: obj(idWt),
      contentDigest: DIGEST_WT, target: "/workspace", protectionMode: "ro",
      dirEntries: wtDirEntries,
      worktree: {
        authority: "provisioner-worktree",
        repo: "/srv/git/h2a.git",
        gitCommonDir: "/srv/git/h2a.git",
        revision: "deadbeef".repeat(5),
        reservationId: "res-lane-1",
      },
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-git", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      deploymentGeneration: GEN, manifestDigest,
      entryId: "m-git", catalogueEntryId: "synth-git", importMode: "generated",
      observedSourcePath: "/run/h2a/synth/run-1/dot-git", canonicalResolvedPath: "/run/h2a/synth/run-1/dot-git",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idGit, resultingIdentity: idGit, retainedIdentity: obj(idGit),
      contentDigest: DIGEST_GIT, target: "/workspace/.git", protectionMode: "ro",
      generation: { authority: "synthetic-git", operation: "synthetic-git-pointer", inputDigest: DIGEST_GIT_IN, outputDigest: DIGEST_GIT },
    },
  ];

  // Guest mount IDs deliberately differ numerically from host mount IDs (§3.8).
  const observation: NamespaceObservationV1 = {
    schema: AGY_NAMESPACE_OBS_SCHEMA,
    runId: RUN_ID,
    incarnation: INCARNATION,
    view: "agy",
    namespaceId: NS_ID,
    verifierDigest: VERIFIER_DIGEST,
    deploymentGeneration: GEN,
    mounts: [
      { mountId: "901", parentMountId: "900", target: "/", fsType: "tmpfs", mountRoot: "/", access: "ro", propagation: "private" },
      { mountId: "902", parentMountId: "901", target: "/proc", fsType: "proc", mountRoot: "/", access: "ro", propagation: "private" },
      { mountId: "903", parentMountId: "901", target: "/dev", fsType: "devtmpfs", mountRoot: "/", access: "rw", propagation: "private" },
      { mountId: "904", parentMountId: "901", target: "/tmp", fsType: "tmpfs", mountRoot: "/", access: "rw", propagation: "private" },
      { mountId: "905", parentMountId: "901", target: "/usr/local/bin/agy", fsType: "ext4", mountRoot: "/opt/fixture-agy/bin/agy", access: "ro", propagation: "private", underlyingObject: obj(idBin) },
      { mountId: "906", parentMountId: "901", target: "/etc/ssl/certs", fsType: "ext4", mountRoot: "/etc/fixture-ssl/certs", access: "ro", propagation: "private", underlyingObject: obj(idCerts) },
      { mountId: "907", parentMountId: "901", target: "/opt/deps/lib.js", fsType: "ext4", mountRoot: "/private-store/lib.js", access: "ro", propagation: "private", underlyingObject: obj(idDepCopy) },
      { mountId: "908", parentMountId: "901", target: "/workspace", fsType: "ext4", mountRoot: "/var/lib/h2a-lanes/lane-1", access: "ro", propagation: "private", underlyingObject: obj(idWt) },
      { mountId: "909", parentMountId: "908", target: "/workspace/.git", fsType: "tmpfs", mountRoot: "/run/h2a/synth/run-1/dot-git", access: "ro", propagation: "private", underlyingObject: obj(idGit) },
    ],
  };

  return { expectation, catalog, manifest, receipts, observation };
}

describe("AGY enforcement manifest proof consumer (#893 P1 7a)", () => {
  it("rejects an approved read-only target backed by an unapproved source", () => {
    const fx = makeFixture();
    const manifest = {
      ...fx.manifest,
      entries: fx.manifest.entries.map((entry) =>
        entry.entryId === "m-bin" ? { ...entry, sourcePath: "/home/unapproved/evil-agy" } : entry,
      ),
    };
    const res = verifyAgyEnforcementManifest({ ...fx, manifest });
    expect(res).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-unapproved" }));
  });

  it("accepts valid AGY evidence without claiming worker verification", () => {
    const fx = makeFixture();
    const res = verifyAgyEnforcementManifest(fx);
    expect(res).toEqual({
      ok: true,
      manifestDigest: fx.expectation.expectedManifestDigest,
      catalogueDigest: fx.expectation.expectedCatalogueDigest,
      verifiedTargets: fx.manifest.entries.map((e) => e.target),
    });
    expect(JSON.stringify(res)).not.toContain("worker");
  });

  it("rejects a changed view, wrong namespace, wrong verifier, or cross-view receipt", () => {
    const fxWorkerView = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxWorkerView,
      observation: { ...fxWorkerView.observation, view: "worker" as unknown as "agy" },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxWrongNs = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxWrongNs,
      observation: { ...fxWrongNs.observation, namespaceId: "mnt:[9999999999]" },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxWrongVerifier = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxWrongVerifier,
      observation: { ...fxWrongVerifier.observation, verifierDigest: "8".repeat(64) },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxReceiptView = makeFixture();
    fxReceiptView.receipts[0] = { ...fxReceiptView.receipts[0]!, view: "worker" as unknown as "agy" };
    expect(verifyAgyEnforcementManifest(fxReceiptView)).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxCrossReceipt = makeFixture();
    fxCrossReceipt.receipts[0] = { ...fxCrossReceipt.receipts[0]!, incarnation: "inc-other" };
    expect(verifyAgyEnforcementManifest(fxCrossReceipt)).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));
  });

  it("rejects a stale deployment generation or drifted catalogue digest", () => {
    const fxStaleGen = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxStaleGen,
      manifest: { ...fxStaleGen.manifest, deploymentGeneration: "gen-old" },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));

    const fxDrift = makeFixture();
    const catEntries = [...fxDrift.catalog.entries];
    catEntries[4] = { ...catEntries[4]!, expectedDigest: "9".repeat(64) };
    expect(verifyAgyEnforcementManifest({
      ...fxDrift,
      catalog: { ...fxDrift.catalog, entries: catEntries },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));
  });

  it("rejects unknown schema fields, root-bind sources, and missing import receipts", () => {
    const fxUnknown = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxUnknown,
      manifest: { ...fxUnknown.manifest, extraField: true } as unknown as AgyEnforcementManifestV1,
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxCatUnknown = makeFixture();
    const catEntries = [...fxCatUnknown.catalog.entries];
    catEntries[0] = { ...catEntries[0]!, extraField: true } as unknown as typeof catEntries[0];
    expect(verifyAgyEnforcementManifest({
      ...fxCatUnknown,
      catalog: { ...fxCatUnknown.catalog, entries: catEntries },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxRootBind = makeFixture();
    const rootEntries = [...fxRootBind.manifest.entries];
    rootEntries[4] = { ...rootEntries[4]!, sourcePath: "/" };
    expect(verifyAgyEnforcementManifest({ ...fxRootBind, manifest: { ...fxRootBind.manifest, entries: rootEntries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-unapproved" }));

    const fxMissing = makeFixture();
    fxMissing.receipts.pop();
    expect(verifyAgyEnforcementManifest(fxMissing)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));
  });

  it("rejects an incomplete manifest reduced to the root entry with empty receipts", () => {
    const fx = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fx,
      manifest: { ...fx.manifest, entries: [fx.manifest.entries[0]!] },
      receipts: [],
      observation: { ...fx.observation, mounts: [fx.observation.mounts[0]!] },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));
  });

  it("rejects nativeArgv drift against the approved manifest digest", () => {
    const fx = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fx,
      manifest: { ...fx.manifest, nativeArgv: ["/usr/bin/true"] },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));

    const fxExpDrift = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxExpDrift,
      expectation: { ...fxExpDrift.expectation, expectedManifestDigest: "7".repeat(64) },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));
  });

  it("rejects non-closed class-specific receipts and stale receipt generation or manifest bindings", () => {
    const fxExtraGen = makeFixture();
    fxExtraGen.receipts[0] = {
      ...fxExtraGen.receipts[0]!,
      generation: { unexpected: true },
    } as unknown as ImportReceiptV1;
    expect(verifyAgyEnforcementManifest(fxExtraGen)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxExtraNested = makeFixture();
    fxExtraNested.receipts[4] = {
      ...fxExtraNested.receipts[4]!,
      generation: { ...fxExtraNested.receipts[4]!.generation!, unexpected: true },
    } as unknown as ImportReceiptV1;
    expect(verifyAgyEnforcementManifest(fxExtraNested)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxReceiptGen = makeFixture();
    fxReceiptGen.receipts[0] = { ...fxReceiptGen.receipts[0]!, deploymentGeneration: "gen-stale" };
    expect(verifyAgyEnforcementManifest(fxReceiptGen)).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));

    const fxReceiptDigest = makeFixture();
    fxReceiptDigest.receipts[0] = { ...fxReceiptDigest.receipts[0]!, manifestDigest: "0".repeat(64) };
    expect(verifyAgyEnforcementManifest(fxReceiptDigest)).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));
  });

  it("rejects source aliases, symlink traversals, mount crossings, and hard links", () => {
    const fxAlias = makeFixture();
    fxAlias.receipts[0] = { ...fxAlias.receipts[0]!, canonicalResolvedPath: "/opt/other/agy", symlinkTraversed: true };
    expect(verifyAgyEnforcementManifest(fxAlias)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-alias" }));

    const fxLexical = makeFixture();
    const lexEntries = [...fxLexical.manifest.entries];
    lexEntries[4] = { ...lexEntries[4]!, sourcePath: "/opt/fixture-agy/bin/../bin/agy" };
    expect(verifyAgyEnforcementManifest({ ...fxLexical, manifest: { ...fxLexical.manifest, entries: lexEntries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-alias" }));

    const fxSubFlag = makeFixture();
    fxSubFlag.receipts[1] = { ...fxSubFlag.receipts[1]!, submountsPresent: true };
    expect(verifyAgyEnforcementManifest(fxSubFlag)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-submount" }));

    const fxHard = makeFixture();
    fxHard.receipts[0] = {
      ...fxHard.receipts[0]!,
      sourceIdentity: { ...fxHard.receipts[0]!.sourceIdentity, linkCount: 2 },
      resultingIdentity: { ...fxHard.receipts[0]!.resultingIdentity, linkCount: 2 },
    };
    expect(verifyAgyEnforcementManifest(fxHard)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));

    const fxCopyLink = makeFixture();
    fxCopyLink.receipts[2] = {
      ...fxCopyLink.receipts[2]!,
      resultingIdentity: { ...fxCopyLink.receipts[2]!.resultingIdentity, linkCount: 2 },
    };
    expect(verifyAgyEnforcementManifest(fxCopyLink)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));
  });

  it("rejects coordinated source substitution and ownership or protection mutations (MINOR #1 / Finding 3)", () => {
    const fxRetained = makeFixture();
    fxRetained.receipts[0] = {
      ...fxRetained.receipts[0]!,
      retainedIdentity: { ...fxRetained.receipts[0]!.retainedIdentity, ino: "999999" },
    };
    expect(verifyAgyEnforcementManifest(fxRetained)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxCoord = makeFixture();
    const subId = { ...fxCoord.receipts[0]!.sourceIdentity, ino: "999999" };
    const subObj = { fsId: subId.fsId, dev: subId.dev, ino: subId.ino, objectType: subId.objectType };
    fxCoord.receipts[0] = {
      ...fxCoord.receipts[0]!,
      sourceIdentity: subId,
      resultingIdentity: subId,
      retainedIdentity: subObj,
    };
    const subMounts = [...fxCoord.observation.mounts];
    subMounts[4] = { ...subMounts[4]!, underlyingObject: subObj };
    expect(verifyAgyEnforcementManifest({
      ...fxCoord,
      observation: { ...fxCoord.observation, mounts: subMounts },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxUid = makeFixture();
    const uidId = { ...fxUid.receipts[0]!.sourceIdentity, uid: 1000 };
    fxUid.receipts[0] = { ...fxUid.receipts[0]!, sourceIdentity: uidId, resultingIdentity: uidId };
    expect(verifyAgyEnforcementManifest(fxUid)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxMode = makeFixture();
    const modeId = { ...fxMode.receipts[0]!.sourceIdentity, mode: 0o777 };
    fxMode.receipts[0] = { ...fxMode.receipts[0]!, sourceIdentity: modeId, resultingIdentity: modeId };
    expect(verifyAgyEnforcementManifest(fxMode)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxPrivProt = makeFixture();
    fxPrivProt.receipts[2] = {
      ...fxPrivProt.receipts[2]!,
      resultingIdentity: { ...fxPrivProt.receipts[2]!.resultingIdentity, mode: 0o666 },
    };
    expect(verifyAgyEnforcementManifest(fxPrivProt)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));
  });

  it("rejects shell argv, unsafe policy controls, widened entry access, fsType drift, and bad digest", () => {
    const fxShell = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxShell,
      manifest: { ...fxShell.manifest, nativeArgv: ["/bin/sh", "-c", "exec agy"] },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxPolicy = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxPolicy,
      manifest: { ...fxPolicy.manifest, policy: { ...fxPolicy.manifest.policy, jobBudget: 1 as unknown as 0 } },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxAccess = makeFixture();
    const rwEntries = [...fxAccess.manifest.entries];
    rwEntries[4] = { ...rwEntries[4]!, effectiveAccess: "rw" };
    expect(verifyAgyEnforcementManifest({ ...fxAccess, manifest: { ...fxAccess.manifest, entries: rwEntries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));

    const fxFs = makeFixture();
    const fsEntries = [...fxFs.manifest.entries];
    fsEntries[4] = { ...fsEntries[4]!, fsType: "overlay" };
    expect(verifyAgyEnforcementManifest({ ...fxFs, manifest: { ...fxFs.manifest, entries: fsEntries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-provenance" }));

    const fxBadDigest = makeFixture();
    fxBadDigest.receipts[0] = { ...fxBadDigest.receipts[0]!, contentDigest: "0".repeat(64) };
    expect(verifyAgyEnforcementManifest(fxBadDigest)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));
  });

  it("recomputes canonical tree digests and requires worktree dirEntries (Finding 5)", () => {
    const fxRename = makeFixture();
    fxRename.receipts[1] = {
      ...fxRename.receipts[1]!,
      dirEntries: [{ ...certDirEntries[0]!, relativePath: "other.pem" }],
    };
    expect(verifyAgyEnforcementManifest(fxRename)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxNoWtEntries = makeFixture();
    const { dirEntries: _omitted, ...wtWithoutEntries } = fxNoWtEntries.receipts[3]!;
    fxNoWtEntries.receipts[3] = wtWithoutEntries;
    expect(verifyAgyEnforcementManifest(fxNoWtEntries)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxDirHardlink = makeFixture();
    fxDirHardlink.receipts[1] = {
      ...fxDirHardlink.receipts[1]!,
      dirEntries: [{ ...certDirEntries[0]!, sourceIdentity: { ...idCertEntry, linkCount: 2 } }],
    };
    expect(verifyAgyEnforcementManifest(fxDirHardlink)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));

    const fxDirTraversal = makeFixture();
    fxDirTraversal.receipts[1] = {
      ...fxDirTraversal.receipts[1]!,
      dirEntries: [{ ...certDirEntries[0]!, relativePath: "../etc/passwd" }],
    };
    expect(verifyAgyEnforcementManifest(fxDirTraversal)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));
  });

  it("enforces unique mountIds, parent tree, stacking order, mountRoot, and mounted object identity (Finding 6)", () => {
    const fxMounted = makeFixture();
    const mounts = [...fxMounted.observation.mounts];
    mounts[4] = { ...mounts[4]!, underlyingObject: { ...mounts[4]!.underlyingObject!, ino: "777777" } };
    expect(verifyAgyEnforcementManifest({ ...fxMounted, observation: { ...fxMounted.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-provenance" }));

    const fxExtra = makeFixture();
    const extraMounts = [...fxExtra.observation.mounts, {
      mountId: "999", parentMountId: "901", target: "/etc/passwd", fsType: "ext4",
      mountRoot: "/etc/passwd", access: "ro" as const, propagation: "private" as const,
      underlyingObject: { fsId: "fs-etc", dev: "259:1", ino: "9999", objectType: "file" as const },
    }];
    expect(verifyAgyEnforcementManifest({ ...fxExtra, observation: { ...fxExtra.observation, mounts: extraMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    const fxSubMount = makeFixture();
    const subMounts = [...fxSubMount.observation.mounts, {
      mountId: "998", parentMountId: "906", target: "/etc/ssl/certs/injected", fsType: "tmpfs",
      mountRoot: "/", access: "ro" as const, propagation: "private" as const,
      underlyingObject: { fsId: "fs-tmp", dev: "0:99", ino: "8888", objectType: "dir" as const },
    }];
    expect(verifyAgyEnforcementManifest({ ...fxSubMount, observation: { ...fxSubMount.observation, mounts: subMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-submount" }));

    const fxDupId = makeFixture();
    const dupIdMounts = [...fxDupId.observation.mounts];
    dupIdMounts[8] = { ...dupIdMounts[8]!, mountId: "905" };
    expect(verifyAgyEnforcementManifest({ ...fxDupId, observation: { ...fxDupId.observation, mounts: dupIdMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    const fxDupTarget = makeFixture();
    const dupTargetMounts = [...fxDupTarget.observation.mounts, {
      ...fxDupTarget.observation.mounts[4]!,
      mountId: "997",
      parentMountId: "905",
    }];
    expect(verifyAgyEnforcementManifest({
      ...fxDupTarget,
      observation: { ...fxDupTarget.observation, mounts: dupTargetMounts },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    const fxBadParent = makeFixture();
    const badParentMounts = [...fxBadParent.observation.mounts];
    badParentMounts[8] = { ...badParentMounts[8]!, parentMountId: "901" };
    expect(verifyAgyEnforcementManifest({ ...fxBadParent, observation: { ...fxBadParent.observation, mounts: badParentMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    const fxBadRoot = makeFixture();
    const badRootMounts = [...fxBadRoot.observation.mounts];
    badRootMounts[4] = { ...badRootMounts[4]!, mountRoot: "/other/bin/agy" };
    expect(verifyAgyEnforcementManifest({ ...fxBadRoot, observation: { ...fxBadRoot.observation, mounts: badRootMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-provenance" }));

    const fxShadow = makeFixture();
    const shadowMounts = [...fxShadow.observation.mounts];
    const wt = shadowMounts[7]!;
    const git = shadowMounts[8]!;
    shadowMounts[7] = git;
    shadowMounts[8] = wt;
    expect(verifyAgyEnforcementManifest({ ...fxShadow, observation: { ...fxShadow.observation, mounts: shadowMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    const fxMissingMount = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxMissingMount,
      observation: { ...fxMissingMount.observation, mounts: fxMissingMount.observation.mounts.slice(0, -1) },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-missing" }));
  });

  it("binds fsType and effectiveAccess for every observed mount including private-fs (Finding 7)", () => {
    const fxFs = makeFixture();
    const fsMounts = [...fxFs.observation.mounts];
    fsMounts[4] = { ...fsMounts[4]!, fsType: "overlay" };
    expect(verifyAgyEnforcementManifest({ ...fxFs, observation: { ...fxFs.observation, mounts: fsMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-provenance" }));

    const fxRootRw = makeFixture();
    const rwMounts = [...fxRootRw.observation.mounts];
    rwMounts[0] = { ...rwMounts[0]!, access: "rw" };
    expect(verifyAgyEnforcementManifest({ ...fxRootRw, observation: { ...fxRootRw.observation, mounts: rwMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));

    const fxWritable = makeFixture();
    const wrMounts = [...fxWritable.observation.mounts];
    wrMounts[7] = { ...wrMounts[7]!, access: "rw" };
    expect(verifyAgyEnforcementManifest({ ...fxWritable, observation: { ...fxWritable.observation, mounts: wrMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));

    const fxSharedProp = makeFixture();
    const sharedMounts = [...fxSharedProp.observation.mounts];
    sharedMounts[4] = { ...sharedMounts[4]!, propagation: "shared" };
    expect(verifyAgyEnforcementManifest({ ...fxSharedProp, observation: { ...fxSharedProp.observation, mounts: sharedMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));
  });

  it("binds dynamic worktree and generated sources to trusted provisioner and generation expectations (Finding 4)", () => {
    const fxWtPath = makeFixture();
    const altPath = "/var/lib/h2a-lanes/other-lane";
    const altEntries = fxWtPath.manifest.entries.map((e) => e.entryId === "m-wt" ? { ...e, sourcePath: altPath } : e);
    const altManifest = { ...fxWtPath.manifest, entries: altEntries };
    const altManifestDigest = digestAgyEnforcementManifest(altManifest);
    fxWtPath.receipts = fxWtPath.receipts.map((r) => ({
      ...r,
      manifestDigest: altManifestDigest,
      ...(r.entryId === "m-wt" ? { observedSourcePath: altPath, canonicalResolvedPath: altPath } : {}),
    }));
    const altMounts = [...fxWtPath.observation.mounts];
    altMounts[7] = { ...altMounts[7]!, mountRoot: altPath };
    expect(verifyAgyEnforcementManifest({
      ...fxWtPath,
      expectation: { ...fxWtPath.expectation, expectedManifestDigest: altManifestDigest },
      manifest: altManifest,
      observation: { ...fxWtPath.observation, mounts: altMounts },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-unapproved" }));

    const fxWtPathDrift = makeFixture();
    const driftEntries = fxWtPathDrift.manifest.entries.map((e) =>
      e.entryId === "m-wt" ? { ...e, sourcePath: altPath } : e,
    );
    const driftReceipts = fxWtPathDrift.receipts.map((r) =>
      r.entryId === "m-wt" ? { ...r, observedSourcePath: altPath, canonicalResolvedPath: altPath } : r,
    );
    const driftMounts = [...fxWtPathDrift.observation.mounts];
    driftMounts[7] = { ...driftMounts[7]!, mountRoot: altPath };
    expect(verifyAgyEnforcementManifest({
      ...fxWtPathDrift,
      manifest: { ...fxWtPathDrift.manifest, entries: driftEntries },
      receipts: driftReceipts,
      observation: { ...fxWtPathDrift.observation, mounts: driftMounts },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-drift" }));

    const fxRev = makeFixture();
    fxRev.receipts[3] = { ...fxRev.receipts[3]!, worktree: { ...fxRev.receipts[3]!.worktree!, revision: "cafebabe".repeat(5) } };
    expect(verifyAgyEnforcementManifest(fxRev)).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxWtExtra = makeFixture();
    fxWtExtra.receipts[3] = {
      ...fxWtExtra.receipts[3]!,
      worktree: { ...fxWtExtra.receipts[3]!.worktree!, extra: true },
    } as unknown as ImportReceiptV1;
    expect(verifyAgyEnforcementManifest(fxWtExtra)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxWtSub = makeFixture();
    const altWtId = { ...idWt, ino: "999111" };
    fxWtSub.receipts[3] = {
      ...fxWtSub.receipts[3]!,
      sourceIdentity: altWtId, resultingIdentity: altWtId, retainedIdentity: obj(altWtId),
    };
    const subMounts = [...fxWtSub.observation.mounts];
    subMounts[7] = { ...subMounts[7]!, underlyingObject: obj(altWtId) };
    expect(verifyAgyEnforcementManifest({ ...fxWtSub, observation: { ...fxWtSub.observation, mounts: subMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxGenInput = makeFixture();
    fxGenInput.receipts[4] = {
      ...fxGenInput.receipts[4]!,
      generation: { ...fxGenInput.receipts[4]!.generation!, inputDigest: "0".repeat(64) },
    };
    expect(verifyAgyEnforcementManifest(fxGenInput)).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

    const fxGenAuth = makeFixture();
    fxGenAuth.receipts[4] = {
      ...fxGenAuth.receipts[4]!,
      generation: { ...fxGenAuth.receipts[4]!.generation!, authority: "rogue-generator" },
    };
    expect(verifyAgyEnforcementManifest(fxGenAuth)).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));
  });
});
