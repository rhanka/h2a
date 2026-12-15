import { describe, expect, it } from "vitest";
import {
  AGY_CATALOG_SCHEMA,
  AGY_IMPORT_RECEIPT_SCHEMA,
  AGY_MANIFEST_SCHEMA,
  AGY_NAMESPACE_OBS_SCHEMA,
  digestAgyEnforcementManifest,
  digestAgySourceCatalog,
  verifyAgyEnforcementManifest,
  type AgyEnforcementManifestV1,
  type AgyManifestExpectation,
  type AgySourceCatalogV1,
  type ImportReceiptV1,
  type NamespaceObservationV1,
} from "./agy-enforcement-manifest.js";

const GEN = "gen-2026-12-15-01";
const RUN_ID = "run:fixture-7a-001";
const INCARNATION = "inc-7a-001";
const NS_ID = "mnt:[4026532901]";
const VERIFIER_DIGEST = "1".repeat(64);
const COMPILER_ID = "h2a-agy-compiler@1";
const DIGEST_BIN = "a".repeat(64);
const DIGEST_CERT = "b".repeat(64);
const DIGEST_WT = "c".repeat(64);
const DIGEST_GIT = "d".repeat(64);
const DIGEST_GIT_IN = "e".repeat(64);
const DIGEST_DEP = "f".repeat(64);

const POLICY_STAMP = { name: "agy-hydrogen-canary", version: "1", contentHash: "2".repeat(64) } as const;

function makeCatalog(): AgySourceCatalogV1 {
  return {
    schema: AGY_CATALOG_SCHEMA,
    generation: GEN,
    entries: [
      { entryId: "root-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/", access: "private", fsType: "tmpfs" },
      { entryId: "proc-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/proc", access: "private", fsType: "proc" },
      { entryId: "dev-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/dev", access: "private", fsType: "devtmpfs" },
      { entryId: "tmp-fs", sourceClass: "private-fs", importModes: ["private-fs"], target: "/tmp", access: "private", fsType: "tmpfs" },
      { entryId: "agy-bin", sourceClass: "fixed-file", importModes: ["bind-ro"], sourceRoot: "/opt/fixture-agy/bin", target: "/usr/local/bin/agy", access: "ro", expectedDigest: DIGEST_BIN },
      { entryId: "ca-certs", sourceClass: "imported-dir", importModes: ["bind-ro"], sourceRoot: "/etc/fixture-ssl", target: "/etc/ssl/certs", access: "ro" },
      { entryId: "dep-copy", sourceClass: "fixed-file", importModes: ["private-copy"], sourceRoot: "/opt/fixture-deps", target: "/opt/deps/lib.js", access: "ro", expectedDigest: DIGEST_DEP },
      { entryId: "lane-wt", sourceClass: "worktree", importModes: ["bind-ro"], authority: "provisioner-worktree", target: "/workspace", access: "ro" },
      { entryId: "synth-git", sourceClass: "generated", importModes: ["generated"], authority: "synthetic-git", target: "/workspace/.git", access: "ro" },
    ],
  };
}

function makeFixture() {
  const catalog = makeCatalog();
  const catalogueDigest = digestAgySourceCatalog(catalog);
  const expectation: AgyManifestExpectation = {
    expectedCatalogueDigest: catalogueDigest,
    deploymentGeneration: GEN,
    runId: RUN_ID,
    incarnation: INCARNATION,
    namespaceId: NS_ID,
    verifierDigest: VERIFIER_DIGEST,
    compilerIdentity: COMPILER_ID,
    conductor: "fixture-conductor",
    policyStamp: POLICY_STAMP,
  };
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
      { entryId: "m-root", catalogueEntryId: "root-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/", access: "private", fsType: "tmpfs" },
      { entryId: "m-proc", catalogueEntryId: "proc-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/proc", access: "private", fsType: "proc" },
      { entryId: "m-dev", catalogueEntryId: "dev-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/dev", access: "private", fsType: "devtmpfs" },
      { entryId: "m-tmp", catalogueEntryId: "tmp-fs", sourceClass: "private-fs", importMode: "private-fs", target: "/tmp", access: "private", fsType: "tmpfs" },
      { entryId: "m-bin", catalogueEntryId: "agy-bin", sourceClass: "fixed-file", importMode: "bind-ro", sourcePath: "/opt/fixture-agy/bin/agy", target: "/usr/local/bin/agy", access: "ro" },
      { entryId: "m-certs", catalogueEntryId: "ca-certs", sourceClass: "imported-dir", importMode: "bind-ro", sourcePath: "/etc/fixture-ssl/certs", target: "/etc/ssl/certs", access: "ro" },
      { entryId: "m-dep", catalogueEntryId: "dep-copy", sourceClass: "fixed-file", importMode: "private-copy", sourcePath: "/opt/fixture-deps/lib.js", target: "/opt/deps/lib.js", access: "ro" },
      { entryId: "m-wt", catalogueEntryId: "lane-wt", sourceClass: "worktree", importMode: "bind-ro", authority: "provisioner-worktree", sourcePath: "/var/lib/h2a-lanes/lane-1", target: "/workspace", access: "ro" },
      { entryId: "m-git", catalogueEntryId: "synth-git", sourceClass: "generated", importMode: "generated", authority: "synthetic-git", sourcePath: "/run/h2a/synth/run-1/dot-git", target: "/workspace/.git", access: "ro" },
    ],
  };

  const idBin = { fsId: "fs-opt", dev: "259:1", ino: "1001", objectType: "file" as const, uid: 0, mode: 0o555, linkCount: 1 };
  const idCerts = { fsId: "fs-etc", dev: "259:1", ino: "2001", objectType: "dir" as const, uid: 0, mode: 0o555, linkCount: 2 };
  const idCertEntry = { fsId: "fs-etc", dev: "259:1", ino: "2002", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };
  const idDepSrc = { fsId: "fs-opt", dev: "259:1", ino: "3001", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 2 };
  const idDepCopy = { fsId: "fs-priv", dev: "259:2", ino: "3002", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };
  const idWt = { fsId: "fs-lanes", dev: "259:3", ino: "4001", objectType: "dir" as const, uid: 1000, mode: 0o755, linkCount: 2 };
  const idGit = { fsId: "fs-run", dev: "0:42", ino: "5001", objectType: "file" as const, uid: 0, mode: 0o444, linkCount: 1 };

  const obj = (id: { fsId: string; dev: string; ino: string; objectType: "file" | "dir" }) => ({
    fsId: id.fsId, dev: id.dev, ino: id.ino, objectType: id.objectType,
  });

  const receipts: ImportReceiptV1[] = [
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-bin", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      entryId: "m-bin", catalogueEntryId: "agy-bin", importMode: "bind-ro",
      observedSourcePath: "/opt/fixture-agy/bin/agy", canonicalResolvedPath: "/opt/fixture-agy/bin/agy",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idBin, resultingIdentity: idBin, retainedIdentity: obj(idBin),
      contentDigest: DIGEST_BIN, target: "/usr/local/bin/agy", protectionMode: "ro",
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-certs", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      entryId: "m-certs", catalogueEntryId: "ca-certs", importMode: "bind-ro",
      observedSourcePath: "/etc/fixture-ssl/certs", canonicalResolvedPath: "/etc/fixture-ssl/certs",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idCerts, resultingIdentity: idCerts, retainedIdentity: obj(idCerts),
      contentDigest: DIGEST_CERT, target: "/etc/ssl/certs", protectionMode: "ro",
      dirEntries: [{
        relativePath: "ca.pem", objectType: "file", sourceIdentity: idCertEntry,
        destinationIdentity: obj(idCertEntry), contentDigest: DIGEST_CERT, protectionMode: "ro", mountCrossing: false,
      }],
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-dep", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      entryId: "m-dep", catalogueEntryId: "dep-copy", importMode: "private-copy",
      observedSourcePath: "/opt/fixture-deps/lib.js", canonicalResolvedPath: "/opt/fixture-deps/lib.js",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idDepSrc, resultingIdentity: idDepCopy, retainedIdentity: obj(idDepCopy),
      contentDigest: DIGEST_DEP, target: "/opt/deps/lib.js", protectionMode: "ro",
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-wt", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      entryId: "m-wt", catalogueEntryId: "lane-wt", importMode: "bind-ro",
      observedSourcePath: "/var/lib/h2a-lanes/lane-1", canonicalResolvedPath: "/var/lib/h2a-lanes/lane-1",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idWt, resultingIdentity: idWt, retainedIdentity: obj(idWt),
      contentDigest: DIGEST_WT, target: "/workspace", protectionMode: "ro",
    },
    {
      schema: AGY_IMPORT_RECEIPT_SCHEMA, receiptId: "r-git", runId: RUN_ID, incarnation: INCARNATION, view: "agy",
      entryId: "m-git", catalogueEntryId: "synth-git", importMode: "generated",
      observedSourcePath: "/run/h2a/synth/run-1/dot-git", canonicalResolvedPath: "/run/h2a/synth/run-1/dot-git",
      symlinkTraversed: false, mountCrossing: false, submountsPresent: false,
      sourceIdentity: idGit, resultingIdentity: idGit, retainedIdentity: obj(idGit),
      contentDigest: DIGEST_GIT, target: "/workspace/.git", protectionMode: "ro",
      generation: { operation: "synthetic-git-pointer", inputDigest: DIGEST_GIT_IN, outputDigest: DIGEST_GIT },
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
      manifestDigest: digestAgyEnforcementManifest(fx.manifest),
      catalogueDigest: fx.expectation.expectedCatalogueDigest,
      verifiedTargets: fx.manifest.entries.map((e) => e.target),
    });
    expect(JSON.stringify(res)).not.toContain("worker");
  });

  it("rejects a source alias or symlink traversal", () => {
    const fx = makeFixture();
    fx.receipts[0] = { ...fx.receipts[0]!, canonicalResolvedPath: "/opt/other/agy", symlinkTraversed: true };
    expect(verifyAgyEnforcementManifest(fx)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-alias" }));

    const fxLexical = makeFixture();
    const entries = [...fxLexical.manifest.entries];
    entries[4] = { ...entries[4]!, sourcePath: "/opt/fixture-agy/bin/../bin/agy" };
    expect(verifyAgyEnforcementManifest({ ...fxLexical, manifest: { ...fxLexical.manifest, entries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-alias" }));
  });

  it("rejects an extra read-only mount", () => {
    const fx = makeFixture();
    const mounts = [...fx.observation.mounts, {
      mountId: "999", parentMountId: "901", target: "/etc/passwd", fsType: "ext4",
      mountRoot: "/etc/passwd", access: "ro" as const, propagation: "private" as const,
      underlyingObject: { fsId: "fs-etc", dev: "259:1", ino: "9999", objectType: "file" as const },
    }];
    expect(verifyAgyEnforcementManifest({ ...fx, observation: { ...fx.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));
  });

  it("rejects an unexpected submount beneath an imported source", () => {
    const fxSubFlag = makeFixture();
    fxSubFlag.receipts[1] = { ...fxSubFlag.receipts[1]!, submountsPresent: true };
    expect(verifyAgyEnforcementManifest(fxSubFlag)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-submount" }));

    const fxSubMount = makeFixture();
    const mounts = [...fxSubMount.observation.mounts, {
      mountId: "998", parentMountId: "906", target: "/etc/ssl/certs/injected", fsType: "tmpfs",
      mountRoot: "/", access: "ro" as const, propagation: "private" as const,
      underlyingObject: { fsId: "fs-tmp", dev: "0:99", ino: "8888", objectType: "dir" as const },
    }];
    expect(verifyAgyEnforcementManifest({ ...fxSubMount, observation: { ...fxSubMount.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-submount" }));
  });

  it("rejects an external hard link on a direct import", () => {
    const fx = makeFixture();
    fx.receipts[0] = {
      ...fx.receipts[0]!,
      sourceIdentity: { ...fx.receipts[0]!.sourceIdentity, linkCount: 2 },
      resultingIdentity: { ...fx.receipts[0]!.resultingIdentity, linkCount: 2 },
    };
    expect(verifyAgyEnforcementManifest(fx)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));
  });

  it("rejects a substituted source identity or wrong underlying mounted object", () => {
    const fxRetained = makeFixture();
    fxRetained.receipts[0] = {
      ...fxRetained.receipts[0]!,
      retainedIdentity: { ...fxRetained.receipts[0]!.retainedIdentity, ino: "999999" },
    };
    expect(verifyAgyEnforcementManifest(fxRetained)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-identity" }));

    const fxMounted = makeFixture();
    const mounts = [...fxMounted.observation.mounts];
    const binMount = mounts[4]!;
    mounts[4] = {
      ...binMount,
      underlyingObject: { ...binMount.underlyingObject!, ino: "777777" },
    };
    expect(verifyAgyEnforcementManifest({ ...fxMounted, observation: { ...fxMounted.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-provenance" }));
  });

  it("rejects duplicate or shadowed mount targets", () => {
    const fxDup = makeFixture();
    const dupMounts = [...fxDup.observation.mounts, { ...fxDup.observation.mounts[4]!, mountId: "950" }];
    expect(verifyAgyEnforcementManifest({ ...fxDup, observation: { ...fxDup.observation, mounts: dupMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));

    // Planned child /workspace/.git mounted BEFORE parent /workspace would be shadowed by /workspace.
    const fxShadow = makeFixture();
    const mounts = [...fxShadow.observation.mounts];
    const wt = mounts[7]!;
    const git = mounts[8]!;
    mounts[7] = git;
    mounts[8] = wt;
    expect(verifyAgyEnforcementManifest({ ...fxShadow, observation: { ...fxShadow.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-unexpected" }));
  });

  it("rejects a changed view, wrong namespace, or cross-view receipt", () => {
    const fxWorkerView = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxWorkerView,
      observation: { ...fxWorkerView.observation, view: "worker" as unknown as "agy" },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-verifier-binding" }));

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

  it("rejects an invalid or incomplete import receipt", () => {
    const fxMissing = makeFixture();
    fxMissing.receipts.pop();
    expect(verifyAgyEnforcementManifest(fxMissing)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));

    const fxBadDigest = makeFixture();
    fxBadDigest.receipts[0] = { ...fxBadDigest.receipts[0]!, contentDigest: "0".repeat(64) };
    expect(verifyAgyEnforcementManifest(fxBadDigest)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));
  });

  it("rejects missing planned mounts, writable mounts, host-root binds, and shell manifest programs", () => {
    const fxMissingMount = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxMissingMount,
      observation: { ...fxMissingMount.observation, mounts: fxMissingMount.observation.mounts.slice(0, -1) },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-missing" }));

    const fxWritable = makeFixture();
    const mounts = [...fxWritable.observation.mounts];
    mounts[7] = { ...mounts[7]!, access: "rw" };
    expect(verifyAgyEnforcementManifest({ ...fxWritable, observation: { ...fxWritable.observation, mounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));

    const fxShell = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxShell,
      manifest: { ...fxShell.manifest, nativeArgv: ["/bin/sh", "-c", "exec agy"] },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxSharedProp = makeFixture();
    const sharedMounts = [...fxSharedProp.observation.mounts];
    sharedMounts[4] = { ...sharedMounts[4]!, propagation: "shared" };
    expect(verifyAgyEnforcementManifest({ ...fxSharedProp, observation: { ...fxSharedProp.observation, mounts: sharedMounts } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-mount-access" }));

    const fxRootBind = makeFixture();
    const rootEntries = [...fxRootBind.manifest.entries];
    rootEntries[4] = { ...rootEntries[4]!, sourcePath: "/" };
    expect(verifyAgyEnforcementManifest({ ...fxRootBind, manifest: { ...fxRootBind.manifest, entries: rootEntries } }))
      .toEqual(expect.objectContaining({ ok: false, reason: "agy-source-unapproved" }));

    const fxPolicy = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxPolicy,
      manifest: { ...fxPolicy.manifest, policy: { ...fxPolicy.manifest.policy, jobBudget: 1 as unknown as 0 } },
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));
  });

  it("rejects unknown schema fields, multi-link private copies, and invalid dir inventory entries", () => {
    const fxUnknown = makeFixture();
    expect(verifyAgyEnforcementManifest({
      ...fxUnknown,
      manifest: { ...fxUnknown.manifest, extraField: true } as unknown as AgyEnforcementManifestV1,
    })).toEqual(expect.objectContaining({ ok: false, reason: "agy-manifest-invalid" }));

    const fxCopyLink = makeFixture();
    fxCopyLink.receipts[2] = {
      ...fxCopyLink.receipts[2]!,
      resultingIdentity: { ...fxCopyLink.receipts[2]!.resultingIdentity, linkCount: 2 },
    };
    expect(verifyAgyEnforcementManifest(fxCopyLink)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));

    const fxDirHardlink = makeFixture();
    const dirEntry = fxDirHardlink.receipts[1]!.dirEntries![0]!;
    fxDirHardlink.receipts[1] = {
      ...fxDirHardlink.receipts[1]!,
      dirEntries: [{ ...dirEntry, sourceIdentity: { ...dirEntry.sourceIdentity, linkCount: 2 } }],
    };
    expect(verifyAgyEnforcementManifest(fxDirHardlink)).toEqual(expect.objectContaining({ ok: false, reason: "agy-source-hardlink" }));

    const fxDirSymlink = makeFixture();
    fxDirSymlink.receipts[1] = {
      ...fxDirSymlink.receipts[1]!,
      dirEntries: [{ ...dirEntry, objectType: "symlink" as unknown as "file" }],
    };
    expect(verifyAgyEnforcementManifest(fxDirSymlink)).toEqual(expect.objectContaining({ ok: false, reason: "agy-import-invalid" }));
  });
});
