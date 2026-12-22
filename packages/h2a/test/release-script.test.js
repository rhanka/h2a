// Unit tests for the pure helpers exported by `scripts/release.mjs`.
//
// The CLI portion of the script (spawning npm + git) is deliberately not
// integration-tested here: spinning up a throw-away git repo with a working
// `npm test` inside CI is too brittle for marginal value. The two helpers
// (`parseVersion`, `bumpPackageJsonContent`) carry all the
// release-correctness logic that is not just a thin wrapper on top of `git`
// / `npm` invocations, so unit-testing them directly is what matters.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const RELEASE_SCRIPT = resolve(HERE, "..", "..", "..", "scripts", "release.mjs");
const RELEASE_CANDIDATE_SCRIPT = resolve(HERE, "..", "..", "..", "scripts", "release-candidate.mjs");
const SMOKE_SCRIPT = resolve(HERE, "..", "..", "..", "scripts", "smoke-artifact.mjs");

// DEC-062: on Windows the absolute path starts with `D:\` and Node's ESM
// loader rejects it as an unsupported protocol; the import must be a
// file:// URL.
const {
  appendPriorShippedDigestsContent,
  bumpMcpCentralDescriptorContent,
  bumpPackageJsonContent,
  bumpPackageLockContent,
  bumpRegistryAndDigestFiles,
  bumpSmokeArtifactPinContent,
  formatNextSteps,
  gitStatusIsClean,
  parseReleaseVersion,
  parseVersion,
  planReleaseGitSteps,
  resolveReleaseBranch
} = await import(pathToFileURL(RELEASE_SCRIPT).href);
const {
  appendPriorShippedDigestsContent: rcAppendPriorShippedDigestsContent,
  applyVersionOnlyDelta: rcApplyVersionOnlyDelta,
  canonicalJson: rcCanonicalJson
} = await import(pathToFileURL(RELEASE_CANDIDATE_SCRIPT).href);

test("parseVersion accepts strict X.Y.Z and returns numeric components", () => {
  assert.deepEqual(parseVersion("0.0.0"), { major: 0, minor: 0, patch: 0 });
  assert.deepEqual(parseVersion("0.99.99"), { major: 0, minor: 99, patch: 99 });
  assert.deepEqual(parseVersion("12.34.56"), { major: 12, minor: 34, patch: 56 });
});

test("parseVersion rejects bad inputs", () => {
  assert.throws(() => parseVersion("v0.2.0"));        // no leading 'v'
  assert.throws(() => parseVersion("0.2"));           // missing patch
  assert.throws(() => parseVersion("0.2.0-rc.1"));    // pre-release
  assert.throws(() => parseVersion("0.2.0+build"));   // build metadata
  assert.throws(() => parseVersion("01.2.3"));         // leading zero
  assert.throws(() => parseVersion("1.02.3"));         // leading zero
  assert.throws(() => parseVersion("1.2.03"));         // leading zero
  assert.throws(() => parseVersion(""));              // empty
  assert.throws(() => parseVersion(undefined));       // wrong type
  assert.throws(() => parseVersion(0.2));             // wrong type
});

test("parseReleaseVersion admits strict X.Y.Z and X.Y.Z-rc.N for git-committed RC bumps", () => {
  assert.deepEqual(parseReleaseVersion("0.99.0"), { major: 0, minor: 99, patch: 0, rc: null });
  assert.deepEqual(parseReleaseVersion("0.99.0-rc.1"), { major: 0, minor: 99, patch: 0, rc: 1 });
  assert.deepEqual(parseReleaseVersion("0.99.0-rc.16"), { major: 0, minor: 99, patch: 0, rc: 16 });
  assert.throws(() => parseReleaseVersion("0.99.0-rc.01"));
  assert.throws(() => parseReleaseVersion("0.99.0-beta.1"));
  assert.throws(() => parseReleaseVersion("v0.99.0-rc.1"));
  const rcPkg = JSON.parse(bumpPackageJsonContent(JSON.stringify({ name: "@sentropic/h2a", version: "0.98.11", dependencies: { "@sentropic/track": "0.98.11" } }, null, 2), "0.99.0-rc.2"));
  assert.equal(rcPkg.version, "0.99.0-rc.2");
  assert.equal(rcPkg.dependencies["@sentropic/track"], "0.99.0-rc.2");
  const rcPlan = planReleaseGitSteps({ version: "0.99.0-rc.2", currentBranch: "main" });
  assert.equal(rcPlan.branch, "release/v0.99.0-rc.2");
  assert.ok(rcPlan.steps[1].args.includes("packages/h2a/src/registry/shipped-entry-digests.ts"));
});

test("bumpPackageJsonContent updates the version field", () => {
  const input = JSON.stringify({ name: "@sentropic/h2a", version: "0.1.0" }, null, 2);
  const out = bumpPackageJsonContent(input, "0.2.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.version, "0.2.0");
  assert.equal(parsed.name, "@sentropic/h2a");
});

test("bumpPackageJsonContent rewrites the @sentropic/h2a dep to exact X.Y.Z", () => {
  const input = JSON.stringify(
    {
      name: "@sentropic/h2a-cli",
      version: "0.1.1",
      dependencies: { "@sentropic/h2a": "^0.1.0" }
    },
    null,
    2
  );
  const out = bumpPackageJsonContent(input, "0.2.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.version, "0.2.0");
  assert.equal(parsed.dependencies["@sentropic/h2a"], "0.2.0");
});

test("bumpPackageJsonContent rewrites the @sentropic/track dep to exact X.Y.Z (lockstep)", () => {
  const input = JSON.stringify(
    {
      name: "@sentropic/h2a",
      version: "0.82.0",
      dependencies: {
        "@sentropic/track": "^0.26.0",
        hono: "^4.12.23"
      }
    },
    null,
    2
  );
  const out = bumpPackageJsonContent(input, "0.83.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.version, "0.83.0");
  assert.equal(parsed.dependencies["@sentropic/track"], "0.83.0");
  // Non-lockstep deps are left untouched.
  assert.equal(parsed.dependencies.hono, "^4.12.23");
});

test("bumpPackageJsonContent keeps the required runtime peer in lockstep", () => {
  const input = JSON.stringify(
    {
      name: "@sentropic/h2a",
      version: "0.93.1",
      peerDependencies: { "@sentropic/h2a-runtime": "^0.93.1" }
    },
    null,
    2
  );
  const parsed = JSON.parse(bumpPackageJsonContent(input, "0.94.0"));
  assert.equal(parsed.peerDependencies["@sentropic/h2a-runtime"], "0.94.0");
});

test("bumpPackageJsonContent leaves the @sentropic/h2a dep alone when absent", () => {
  const input = JSON.stringify(
    { name: "@sentropic/h2a", version: "0.1.0", dependencies: { typescript: "^5" } },
    null,
    2
  );
  const out = bumpPackageJsonContent(input, "0.2.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.dependencies.typescript, "^5");
  assert.equal(parsed.dependencies["@sentropic/h2a"], undefined);
});

test("bumpPackageJsonContent preserves trailing newline state", () => {
  const withNl = JSON.stringify({ name: "x", version: "0.0.1" }, null, 2) + "\n";
  const withoutNl = JSON.stringify({ name: "x", version: "0.0.1" }, null, 2);
  assert.ok(bumpPackageJsonContent(withNl, "0.0.2").endsWith("\n"));
  assert.ok(!bumpPackageJsonContent(withoutNl, "0.0.2").endsWith("\n"));
});

test("bumpPackageJsonContent validates the new version through parseVersion", () => {
  const input = JSON.stringify({ name: "x", version: "0.0.1" }, null, 2);
  assert.throws(() => bumpPackageJsonContent(input, "v0.2.0"));
  assert.throws(() => bumpPackageJsonContent(input, "0.2"));
});

test("bumpPackageLockContent updates root and workspace package versions", () => {
  const input = `${JSON.stringify(
    {
      name: "h2a",
      version: "0.1.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "h2a", version: "0.1.0" },
        "packages/h2a": { name: "@sentropic/h2a", version: "0.1.0" },
        "packages/h2a-cli": {
          name: "@sentropic/h2a-cli",
          version: "0.1.1",
          dependencies: { "@sentropic/h2a": "^0.1.0" }
        }
      }
    },
    null,
    2
  )}\n`;
  const out = bumpPackageLockContent(input, "0.2.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.version, "0.2.0");
  assert.equal(parsed.packages[""].version, "0.2.0");
  assert.equal(parsed.packages["packages/h2a"].version, "0.2.0");
  assert.equal(parsed.packages["packages/h2a-cli"].version, "0.2.0");
  assert.equal(
    parsed.packages["packages/h2a-cli"].dependencies["@sentropic/h2a"],
    "0.2.0"
  );
  assert.ok(out.endsWith("\n"));
});

test("release bumps the private CLI pins in its manifest and lockfile", () => {
  const version = "0.2.0-rc.1";
  const cli = {
    name: "@sentropic/cli",
    version: "0.1.0",
    private: true,
    dependencies: {
      "@sentropic/build-cli": "0.2.0",
      "@sentropic/h2a": "0.1.0",
      "@sentropic/h2a-runtime": "0.1.0"
    }
  };
  const manifest = JSON.parse(bumpPackageJsonContent(JSON.stringify(cli), version, { bumpVersion: false }));
  assert.deepEqual(manifest, {
    ...cli,
    dependencies: {
      ...cli.dependencies,
      "@sentropic/h2a": version,
      "@sentropic/h2a-runtime": version
    }
  });

  const lockEntry = { name: cli.name, version: cli.version, dependencies: cli.dependencies };
  const lock = JSON.parse(bumpPackageLockContent(JSON.stringify({ packages: { "packages/cli": lockEntry } }), version));
  assert.deepEqual(lock.packages["packages/cli"], { ...lockEntry, dependencies: manifest.dependencies });
  const { steps } = planReleaseGitSteps({ version, currentBranch: "main" });
  assert.ok(steps[1].args.includes("packages/cli/package.json"));
});

test("bumpPackageLockContent bumps packages/track and pins its exact version in packages/h2a", () => {
  const input = `${JSON.stringify(
    {
      name: "h2a",
      version: "0.82.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "h2a", version: "0.82.0" },
        "packages/h2a": {
          name: "@sentropic/h2a",
          version: "0.82.0",
          dependencies: { "@sentropic/track": "^0.26.0", hono: "^4.12.23" }
        },
        "packages/track": { name: "@sentropic/track", version: "0.26.0" },
        // A transitive registry copy of track (nested under another dep) must
        // NOT be touched — only workspace `packages/*` entries are lockstep.
        "node_modules/@sentropic/focus/node_modules/@sentropic/track": {
          version: "0.17.0"
        }
      }
    },
    null,
    2
  )}\n`;
  const out = bumpPackageLockContent(input, "0.83.0");
  const parsed = JSON.parse(out);
  assert.equal(parsed.packages["packages/track"].version, "0.83.0");
  assert.equal(parsed.packages["packages/h2a"].version, "0.83.0");
  assert.equal(
    parsed.packages["packages/h2a"].dependencies["@sentropic/track"],
    "0.83.0"
  );
  assert.equal(parsed.packages["packages/h2a"].dependencies.hono, "^4.12.23");
  // The nested registry copy keeps its own version.
  assert.equal(
    parsed.packages[
      "node_modules/@sentropic/focus/node_modules/@sentropic/track"
    ].version,
    "0.17.0"
  );
});

test("bumpPackageLockContent validates the new version through parseVersion", () => {
  const input = JSON.stringify({ name: "h2a", version: "0.1.0", packages: {} });
  assert.throws(() => bumpPackageLockContent(input, "01.2.3"));
});

test("bumpSmokeArtifactPinContent rewrites the pinned literal to X.Y.Z", () => {
  const input = [
    "// SPEC 0.98.5 R8.3(4) pins the LITERAL",
    "const PINNED_RUNTIME_VERSION = '0.98.5'",
    "if (runtimeVersion !== PINNED_RUNTIME_VERSION) {",
    "}\n"
  ].join("\n");
  const out = bumpSmokeArtifactPinContent(input, "0.98.6");
  assert.match(out, /^const PINNED_RUNTIME_VERSION = '0\.98\.6'$/m);
  // SPEC references are identifiers, not the train: they survive the bump.
  assert.ok(out.includes("SPEC 0.98.5 R8.3(4)"));
  // The pin stays a literal: no manifest read, no tree-version lookup.
  assert.equal(out.includes("package.json"), false);
  assert.equal(out.includes("readFileSync"), false);
});

test("bumpSmokeArtifactPinContent leaves every other byte untouched", () => {
  const input = "const PINNED_RUNTIME_VERSION = '0.98.5'\nconsole.log('done')\n";
  const out = bumpSmokeArtifactPinContent(input, "0.98.6");
  assert.equal(out, "const PINNED_RUNTIME_VERSION = '0.98.6'\nconsole.log('done')\n");
});

test("bumpSmokeArtifactPinContent validates the new version through parseVersion", () => {
  const input = "const PINNED_RUNTIME_VERSION = '0.98.5'\n";
  assert.throws(() => bumpSmokeArtifactPinContent(input, "v0.98.6"));
  assert.throws(() => bumpSmokeArtifactPinContent(input, "0.98"));
});

test("bumpSmokeArtifactPinContent refuses a script without the pin declaration", () => {
  assert.throws(
    () => bumpSmokeArtifactPinContent("const VERSION = '0.98.5'\n", "0.98.6"),
    /expected exactly one.*found 0/
  );
});

test("bumpSmokeArtifactPinContent refuses a script with the pin declared twice", () => {
  const duplicated = [
    "const PINNED_RUNTIME_VERSION = '0.98.6'",
    "const PINNED_RUNTIME_VERSION = '0.98.6'",
    "",
  ].join("\n");
  assert.throws(
    () => bumpSmokeArtifactPinContent(duplicated, "0.98.7"),
    /expected exactly one.*found 2/
  );
});

test("bumpSmokeArtifactPinContent round-trips the real smoke script pin", () => {
  const real = readFileSync(SMOKE_SCRIPT, "utf8");
  const pinned = /^const PINNED_RUNTIME_VERSION = '([^']+)'$/m.exec(real)?.[1];
  assert.ok(pinned, "the real smoke script must declare the pin");
  assert.match(real, /^const PINNED_RUNTIME_VERSION = '[^']+'$/m);
  const bumped = bumpSmokeArtifactPinContent(real, "9.9.9");
  assert.match(bumped, /^const PINNED_RUNTIME_VERSION = '9\.9\.9'$/m);
  // The SPEC identifier survives even a synthetic bump.
  assert.ok(bumped.includes("SPEC 0.98.5 R8.3"));
  // And back: the helper restores the exact current bytes.
  const back = bumpSmokeArtifactPinContent(bumped, pinned);
  assert.ok(back.includes(`const PINNED_RUNTIME_VERSION = '${pinned}'`));
});

test("gitStatusIsClean accepts empty porcelain output only", () => {
  assert.equal(gitStatusIsClean(""), true);
  assert.equal(gitStatusIsClean("\n"), true);
  assert.equal(gitStatusIsClean(" M package.json\n"), false);
  assert.equal(gitStatusIsClean("?? scripts/release.mjs\n"), false);
});

// PR-only `main` (branch protection applies to admins too): the version
// commit must land on a branch, go through a PR with green CI, and the tag is
// created only AFTER the merge, on the merged commit verified on origin/main.

test("resolveReleaseBranch creates release/vX.Y.Z when launched from main", () => {
  assert.deepEqual(resolveReleaseBranch("main", "0.2.0"), {
    branch: "release/v0.2.0",
    create: true
  });
});

test("resolveReleaseBranch keeps the current non-main branch (bump inside the feature PR)", () => {
  assert.deepEqual(resolveReleaseBranch("feat/foo", "0.2.0"), {
    branch: "feat/foo",
    create: false
  });
  assert.deepEqual(resolveReleaseBranch("release/v0.2.0", "0.2.0"), {
    branch: "release/v0.2.0",
    create: false
  });
});

test("resolveReleaseBranch refuses a detached HEAD or an empty branch name", () => {
  assert.throws(() => resolveReleaseBranch("HEAD", "0.2.0"), /detached/i);
  assert.throws(() => resolveReleaseBranch("", "0.2.0"), /detached/i);
  assert.throws(() => resolveReleaseBranch("main", "v0.2.0"));
});

test("planReleaseGitSteps from main switches to release/vX.Y.Z before committing", () => {
  const { branch, steps } = planReleaseGitSteps({ version: "0.2.0", currentBranch: "main" });
  assert.equal(branch, "release/v0.2.0");
  const switchIdx = steps.findIndex(
    (s) => s.command === "git" && s.args[0] === "switch" && s.args.includes("release/v0.2.0")
  );
  const commitIdx = steps.findIndex((s) => s.command === "git" && s.args[0] === "commit");
  assert.ok(switchIdx >= 0, "expected a `git switch -c release/v0.2.0` step");
  assert.ok(commitIdx > switchIdx, "commit must happen after leaving main");
  assert.deepEqual(steps[commitIdx].args, ["commit", "-m", "release: v0.2.0"]);
});

test("planReleaseGitSteps never commits on main and never creates a tag", () => {
  for (const currentBranch of ["main", "feat/foo"]) {
    const { steps } = planReleaseGitSteps({ version: "0.2.0", currentBranch });
    assert.equal(
      steps.some((s) => s.command === "git" && s.args[0] === "tag"),
      false,
      `no local tag before merge (from ${currentBranch})`
    );
    assert.equal(
      steps.some((s) => s.command === "git" && s.args[0] === "push"),
      false,
      "the script never touches the network"
    );
  }
  const fromFeature = planReleaseGitSteps({ version: "0.2.0", currentBranch: "feat/foo" });
  assert.equal(fromFeature.branch, "feat/foo");
  assert.equal(
    fromFeature.steps.some((s) => s.args[0] === "switch"),
    false,
    "stays on the feature branch"
  );
});

function assertCandidateToStableFlow(text, version, tagFlags = "-a") {
  const tag = `v${version}`;
  const order = [
    `git tag ${tagFlags} ${tag}-rc.1 "$SHA"`,
    `git push origin ${tag}-rc.1\n`,
    `gh run list --workflow release.yml --branch ${tag}-rc.1`,
    "npm i -g @sentropic/h2a@next",
    "REAL machine reboot",
    `git tag ${tagFlags} ${tag} "$SHA"`,
    `git push origin ${tag}\n`,
    `gh run list --workflow release.yml --branch ${tag}\n`,
    `npm i -g @sentropic/h2a@${version}`
  ];
  let cursor = -1;
  for (const needle of order) {
    const at = text.indexOf(needle);
    assert.ok(at > cursor, `expected "${needle}" after previous step`);
    cursor = at;
  }
  assert.match(text, /owner acceptance/i);
  assert.match(text, /attestation/);
  assert.match(text, /upgrade[^\n]*pre-?release/i);
}

test("formatNextSteps requires RC qualification before stable and explicit installation afterwards", () => {
  for (const version of ["0.2.0", "12.34.56"]) {
    const text = formatNextSteps({ version, branch: `release/v${version}` });
    assert.equal(text.includes("git push origin HEAD"), false, "direct push to main is refused");
    const order = [
      `git push -u origin release/v${version}`,
      "gh pr create",
      `gh pr checks release/v${version} --watch`,
      `gh pr merge release/v${version}`,
      "git fetch origin main",
      "git merge-base --is-ancestor",
      `git tag -a v${version}-rc.1 "$SHA"`
    ];
    let cursor = -1;
    for (const needle of order) {
      const at = text.indexOf(needle);
      assert.ok(at > cursor, `expected "${needle}" after previous step`);
      cursor = at;
    }
    assertCandidateToStableFlow(text, version);
  }
});

test("release guide completes the qualified RC flow with an explicit stable installation", () => {
  const text = readFileSync(resolve(HERE, "../../../docs/release.md"), "utf8");
  assertCandidateToStableFlow(text, "0.2.0");
});

test("formatNextSteps uses a signed tag when requested", () => {
  const text = formatNextSteps({ version: "0.2.0", branch: "feat/foo", signTag: true });
  assertCandidateToStableFlow(text, "0.2.0", "-s -a");
});

const LOCKSTEP_PACKAGES = ['h2a', 'h2a-cli', 'h2a-runtime', 'track'];
const LOCKSTEP_NAMES = LOCKSTEP_PACKAGES.map(name => '@sentropic/' + name);
const ROOT = resolve(HERE, '../../..');

test('published manifests and lockfile pin every internal dependency to its exact sibling version', () => {
  const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8'));
  const manifests = LOCKSTEP_PACKAGES.map(name => JSON.parse(readFileSync(resolve(ROOT, 'packages', name, 'package.json'), 'utf8')));
  const versions = Object.fromEntries(manifests.map(pkg => [pkg.name, pkg.version]));
  assert.equal(new Set(Object.values(versions)).size, 1, 'all four packages release together');
  for (const pkg of manifests) {
    const entry = lock.packages['packages/' + pkg.name.slice('@sentropic/'.length)];
    assert.equal(entry.version, pkg.version);
    for (const field of ['dependencies', 'peerDependencies']) {
      assert.deepEqual(entry[field], pkg[field], pkg.name + ' lockfile ' + field);
      for (const [dep, range] of Object.entries(pkg[field] ?? {})) {
        if (dep in versions) assert.equal(range, versions[dep], pkg.name + ' -> ' + dep);
      }
    }
  }
});

test('release bump pins all four sibling names in dependencies and peers, leaving external ranges untouched', () => {
  const dependencies = Object.fromEntries(LOCKSTEP_NAMES.map(name => [name, '^0.98.5']));
  dependencies.external = '^1.2.3';
  const input = {name: '@sentropic/h2a', version: '0.98.5', dependencies, peerDependencies: {...dependencies}};
  const manifest = JSON.parse(bumpPackageJsonContent(JSON.stringify(input), '0.98.7'));
  const lock = JSON.parse(bumpPackageLockContent(JSON.stringify({version: '0.98.5', packages: {'packages/h2a': input}}), '0.98.7'));
  for (const pkg of [manifest, lock.packages['packages/h2a']]) {
    assert.equal(pkg.version, '0.98.7');
    for (const field of ['dependencies', 'peerDependencies']) {
      for (const name of LOCKSTEP_NAMES) assert.equal(pkg[field][name], '0.98.7', field + ' ' + name);
      assert.equal(pkg[field].external, '^1.2.3');
    }
  }
});


test('release version gate refuses floating dependencies, peers and mismatched sibling versions', async () => {
  const {checkLockstepVersions} = await import(pathToFileURL(resolve(ROOT, 'scripts/check-lockstep-versions.mjs')).href);
  const dir = mkdtempSync(resolve(tmpdir(), 'lockstep-release-'));
  const originals = LOCKSTEP_PACKAGES.map(name => JSON.parse(readFileSync(resolve(ROOT, 'packages', name, 'package.json'), 'utf8')));
  const write = packages => packages.forEach((pkg, index) => {
    const base = resolve(dir, 'packages', LOCKSTEP_PACKAGES[index]);
    mkdirSync(base, {recursive: true});writeFileSync(resolve(base, 'package.json'), JSON.stringify(pkg));
  });
  try {
    write(originals);assert.equal(checkLockstepVersions(dir), originals[0].version);
    for (const name of LOCKSTEP_NAMES) for (const field of ['dependencies', 'peerDependencies']) {
      const packages = structuredClone(originals);
      packages[0][field] = {...packages[0][field], [name]: '^' + originals[0].version};
      write(packages);
      assert.throws(() => checkLockstepVersions(dir), /must be exactly/);
    }
    const packages = structuredClone(originals);packages[2].version = originals[0].version + '-mismatched';write(packages);
    assert.throws(() => checkLockstepVersions(dir), /Lockstep package h2a-runtime/);
    const run = spawnSync(process.execPath, [resolve(ROOT, 'scripts/check-lockstep-versions.mjs')], {cwd: dir, encoding: 'utf8'});
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /Lockstep package h2a-runtime/);
    write(originals);
    mkdirSync(resolve(dir, 'packages/cli'), {recursive: true});
    const validCli = {name: '@sentropic/cli', version: '0.6.0', peerDependencies: {'@sentropic/h2a': originals[0].version}};
    writeFileSync(resolve(dir, 'packages/cli/package.json'), JSON.stringify(validCli));
    assert.equal(checkLockstepVersions(dir), originals[0].version);
    writeFileSync(resolve(dir, 'packages/cli/package.json'), JSON.stringify({...validCli, peerDependencies: {'@sentropic/h2a': '^' + originals[0].version}}));
    assert.throws(() => checkLockstepVersions(dir), /@sentropic\/cli peerDependencies\.@sentropic\/h2a must be exactly/);
    writeFileSync(resolve(dir, 'packages/cli/package.json'), JSON.stringify({...validCli, dependencies: {'@sentropic/build-cli': 'workspace:*'}}));
    assert.throws(() => checkLockstepVersions(dir), /forbidden protocol/);
  } finally {rmSync(dir, {recursive: true, force: true});}
});

test('release instructions include independent focus RC and stable qualification and merge commits', () => {
  const text = formatNextSteps({ version: '0.98.7', branch: 'feat/focus-publish', focusVersion: '0.5.0' });
  assert.match(text, /@sentropic\/focus@0\.5\.0-rc\.1/);
  assert.match(text, /@sentropic\/focus@0\.5\.0(?:\s|$)/);
  assert.match(text, /--merge/);
  assert.ok(!text.includes('--squash'));
});

test("bumpMcpCentralDescriptorContent updates embeddedPackageVersion for X.Y.Z and X.Y.Z-rc.N without altering tools", () => {
  const input = '// header\nexport const embeddedTools = [\n  { "name": "h2a_send" }\n];\nexport const embeddedPackageVersion = "0.98.11";\n';
  const rcOut = bumpMcpCentralDescriptorContent(input, "0.98.12-rc.1");
  assert.equal(rcOut, '// header\nexport const embeddedTools = [\n  { "name": "h2a_send" }\n];\nexport const embeddedPackageVersion = "0.98.12-rc.1";\n');
  const stableOut = bumpMcpCentralDescriptorContent(rcOut, "0.98.12");
  assert.equal(stableOut, '// header\nexport const embeddedTools = [\n  { "name": "h2a_send" }\n];\nexport const embeddedPackageVersion = "0.98.12";\n');
  assert.throws(() => bumpMcpCentralDescriptorContent("export const embeddedTools = [];\n", "0.98.12"));
  assert.throws(() => bumpMcpCentralDescriptorContent(input, "v0.98.12"));
});

test("appendPriorShippedDigestsContent inserts current digests into PRIOR_SHIPPED_ENTRY_DIGESTS idempotently", () => {
  const input = [
    "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([",
    "  // sentropic.h2a (@sentropic/h2a) historical published digests",
    '  ["aaaa", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.10" }],',
    "  // sentropic.track (@sentropic/track) historical published digests",
    '  ["bbbb", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.10" }]',
    "]);",
    ""
  ].join("\n");
  const records = [
    { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11", digest: "1111" },
    { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.11", digest: "2222" }
  ];
  const updated = appendPriorShippedDigestsContent(input, records);
  assert.match(updated, /"1111".*"0\.98\.11"/);
  assert.match(updated, /"2222".*"0\.98\.11"/);
  assert.equal(appendPriorShippedDigestsContent(updated, records), updated, "idempotent on re-run");
});

test("gitStatusIsClean ignores untracked .h2a-lane.json while still rejecting other dirty entries", () => {
  assert.equal(gitStatusIsClean("?? .h2a-lane.json\n"), true);
  assert.equal(gitStatusIsClean("?? .h2a-lane.json\n M package.json\n"), false);
  assert.equal(gitStatusIsClean(" M .h2a-lane.json\n"), false);
});

test("planReleaseGitSteps stages mcp-central-descriptor.js and the shipped-entry digest tables (D3)", () => {
  const plan = planReleaseGitSteps({ version: "0.98.12-rc.1", currentBranch: "main" });
  const addArgs = plan.steps[1].args;
  // The descriptor moved to cluster-mesh: staged only in a tree that holds it.
  const descriptor = "packages/h2a/src/runtime/mcp-central-descriptor.js";
  assert.equal(addArgs.includes(descriptor), existsSync(join(ROOT, descriptor)));
  assert.ok(addArgs.includes("packages/h2a/src/registry/shipped-entry-digests.ts"));
  assert.ok(addArgs.includes("packages/h2a/src/registry/prior-shipped-entry-digests.ts"));
});

function createIsolatedGitEnv(root) {
  const cacheDir = join(root, "npm-cache");
  mkdirSync(cacheDir, { recursive: true });
  const userNpmrc = join(root, "npmrc");
  const globalNpmrc = join(root, "global-npmrc");
  writeFileSync(userNpmrc, "");
  writeFileSync(globalNpmrc, "");
  return {
    ...process.env,
    HOME: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fabien Antoine",
    GIT_AUTHOR_EMAIL: "fabien.antoine@m4x.org",
    GIT_COMMITTER_NAME: "Fabien Antoine",
    GIT_COMMITTER_EMAIL: "fabien.antoine@m4x.org",
    npm_config_cache: cacheDir,
    npm_config_userconfig: userNpmrc,
    npm_config_globalconfig: globalNpmrc,
    npm_config_update_notifier: "false"
  };
}

function runGit(cwd, env, ...args) {
  const res = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  assert.equal(res.error, undefined, `git ${args.join(" ")}: ${res.error?.message}`);
  assert.equal(res.status, 0, `git ${args.join(" ")} failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout.trim();
}

function sha256Canonical(entry) {
  return createHash("sha256").update(rcCanonicalJson(entry), "utf8").digest("hex");
}

function createRegistryLab(t, version, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "bump-registry-lab-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const env = createIsolatedGitEnv(root);
  mkdirSync(join(repo, "packages/h2a/registry"), { recursive: true });
  mkdirSync(join(repo, "packages/track/registry"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/src/registry"), { recursive: true });

  const h2aEntry = {
    format: "sentropic.registry-entry/v1",
    id: "sentropic.h2a",
    description: options.h2aDescription ?? "published h2a descriptor",
    publisher: { packageName: "@sentropic/h2a", packageVersion: version }
  };
  const trackEntry = {
    format: "sentropic.registry-entry/v1",
    id: "sentropic.track",
    description: options.trackDescription ?? "published track descriptor",
    publisher: { packageName: "@sentropic/track", packageVersion: version }
  };
  const bridgeLock = [
    "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([",
    "  // sentropic.h2a (@sentropic/h2a) historical published digests",
    `  ["${"0".repeat(64)}", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.10" }],`,
    "  // sentropic.track (@sentropic/track) historical published digests",
    `  ["${"1".repeat(64)}", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.10" }]`,
    "]);",
    ""
  ].join("\n");
  const shippedDigests = [
    "// Generated by scripts/generate-registry-entries.mjs — do not edit by hand.",
    "export const CURRENT_SHIPPED_ENTRY_DIGESTS = new Map([]);",
    ""
  ].join("\n");

  writeFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), JSON.stringify({ entries: [h2aEntry] }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/track/registry/entries.v1.json"), JSON.stringify({ entries: [trackEntry] }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), bridgeLock);
  writeFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), shippedDigests);

  runGit(repo, env, "init", "-q", "-b", "main");
  runGit(repo, env, "config", "commit.gpgsign", "false");
  runGit(repo, env, "add", ".");
  runGit(repo, env, "commit", "-q", "-m", `release: v${version}`);
  if (options.tag !== false) {
    runGit(repo, env, "tag", "-a", `v${version}`, "-m", `v${version}`);
  }
  return { root, repo, env, h2aEntry, trackEntry };
}

test("bumpRegistryAndDigestFiles derives PRIOR digests from the published tag when tag is present", (t) => {
  const { repo, h2aEntry, trackEntry } = createRegistryLab(t, "0.98.11");
  const expectedH2aPrior = sha256Canonical(h2aEntry);
  const expectedTrackPrior = sha256Canonical(trackEntry);

  const result = bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: repo });
  assert.equal(result.priorRecords.length, 2);
  assert.equal(result.priorRecords[0].digest, expectedH2aPrior);
  assert.equal(result.priorRecords[1].digest, expectedTrackPrior);

  const bridgeLock = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  assert.ok(bridgeLock.includes(`"${expectedH2aPrior}"`));
  assert.ok(bridgeLock.includes(`"${expectedTrackPrior}"`));
  assert.equal(JSON.parse(readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8")).entries[0].publisher.packageVersion, "0.98.12-rc.1");

  const nextH2a = structuredClone(h2aEntry);
  nextH2a.publisher.packageVersion = "0.98.12-rc.1";
  const digestsTs = readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8");
  assert.ok(digestsTs.includes(sha256Canonical(nextH2a)));
});

test("bumpRegistryAndDigestFiles fails closed without modifying files when published tag is missing or mismatched", (t) => {
  const missingTagLab = createRegistryLab(t, "0.98.11", { tag: false });
  const files = [
    "packages/h2a/registry/entries.v1.json",
    "packages/track/registry/entries.v1.json",
    "packages/h2a/src/registry/bridge-lock.ts",
    "packages/h2a/src/registry/shipped-entry-digests.ts"
  ];
  const beforeMissing = Object.fromEntries(files.map((rel) => [rel, readFileSync(join(missingTagLab.repo, rel), "utf8")]));
  assert.throws(
    () => bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: missingTagLab.repo }),
    /published tag v0\.98\.11 is missing or unreadable/
  );
  assert.throws(
    () => bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: missingTagLab.repo, dryRun: true }),
    /published tag v0\.98\.11 is missing or unreadable/
  );
  for (const rel of files) {
    assert.equal(readFileSync(join(missingTagLab.repo, rel), "utf8"), beforeMissing[rel], `${rel} must remain untouched on missing tag`);
  }

  // Tag exists, but its entries.v1.json carries a different packageVersion -> fail closed.
  const mismatchLab = createRegistryLab(t, "0.98.10");
  const bumpedH2a = structuredClone(mismatchLab.h2aEntry);
  bumpedH2a.publisher.packageVersion = "0.98.11";
  const bumpedTrack = structuredClone(mismatchLab.trackEntry);
  bumpedTrack.publisher.packageVersion = "0.98.11";
  writeFileSync(join(mismatchLab.repo, "packages/h2a/registry/entries.v1.json"), JSON.stringify({ entries: [bumpedH2a] }, null, 2) + "\n");
  writeFileSync(join(mismatchLab.repo, "packages/track/registry/entries.v1.json"), JSON.stringify({ entries: [bumpedTrack] }, null, 2) + "\n");
  runGit(mismatchLab.repo, mismatchLab.env, "add", ".");
  runGit(mismatchLab.repo, mismatchLab.env, "commit", "-q", "-m", "untagged 0.98.11");
  runGit(mismatchLab.repo, mismatchLab.env, "tag", "-f", "v0.98.11", "HEAD~1");

  const beforeMismatch = Object.fromEntries(files.map((rel) => [rel, readFileSync(join(mismatchLab.repo, rel), "utf8")]));
  assert.throws(
    () => bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: mismatchLab.repo }),
    /has packageVersion "0\.98\.10", expected "0\.98\.11"/
  );
  for (const rel of files) {
    assert.equal(readFileSync(join(mismatchLab.repo, rel), "utf8"), beforeMismatch[rel], `${rel} must remain untouched on tag version mismatch`);
  }
});

test("bumpRegistryAndDigestFiles records tag digest (not drifted working tree digest) when working tree differs from tag (B1)", (t) => {
  const { repo, env, h2aEntry } = createRegistryLab(t, "0.98.11", { h2aDescription: "real npm-published 0.98.11" });
  const tagDigest = sha256Canonical(h2aEntry);

  // Mid-cycle feature commit on main edits entries.v1.json without changing packageVersion.
  const driftedEntry = structuredClone(h2aEntry);
  driftedEntry.description = "unreleased main edit before bump";
  const driftedOldVersionDigest = sha256Canonical(driftedEntry);
  writeFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), JSON.stringify({ entries: [driftedEntry] }, null, 2) + "\n");
  runGit(repo, env, "add", "packages/h2a/registry/entries.v1.json");
  runGit(repo, env, "commit", "-q", "-m", "feat: mid-cycle descriptor update");

  bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: repo });

  const bridgeLock = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  assert.ok(bridgeLock.includes(`"${tagDigest}"`), "PRIOR_SHIPPED_ENTRY_DIGESTS must include the published tag digest");
  assert.equal(bridgeLock.includes(driftedOldVersionDigest), false, "PRIOR_SHIPPED_ENTRY_DIGESTS must NEVER include the unpublished working-tree digest");

  const expectedNewCurrent = structuredClone(driftedEntry);
  expectedNewCurrent.publisher.packageVersion = "0.98.12-rc.1";
  const digestsTs = readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8");
  assert.ok(digestsTs.includes(sha256Canonical(expectedNewCurrent)), "CURRENT_SHIPPED_ENTRY_DIGESTS must reflect the working tree bumped to newVersion");
});

test("bumpRegistryAndDigestFiles deduplicates already-recorded prior digests and is idempotent on re-run", (t) => {
  const { repo, h2aEntry, trackEntry } = createRegistryLab(t, "0.98.11");
  const h2aDigest = sha256Canonical(h2aEntry);
  const trackDigest = sha256Canonical(trackEntry);

  // Pre-seed h2aDigest in PRIOR_SHIPPED_ENTRY_DIGESTS; trackDigest is still missing.
  const seeded = appendPriorShippedDigestsContent(
    readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8"),
    [{ id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11", digest: h2aDigest }]
  );
  writeFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), seeded);

  bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: repo });
  const afterFirst = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  assert.equal(afterFirst.split(h2aDigest).length - 1, 1, "existing prior digest must not be duplicated");
  assert.equal(afterFirst.split(trackDigest).length - 1, 1, "missing prior digest must be inserted once");

  // Re-running on an already-bumped working tree (0.98.12-rc.1 -> 0.98.12-rc.1) is a clean no-op without needing tag v0.98.12-rc.1.
  const entriesBefore = readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8");
  const digestsBefore = readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8");
  bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: repo });
  assert.equal(readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8"), afterFirst);
  assert.equal(readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8"), entriesBefore);
  assert.equal(readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8"), digestsBefore);
});

test("bumpRegistryAndDigestFiles fails closed when shipped-entry-digests.ts is missing (D3)", (t) => {
  const { repo } = createRegistryLab(t, "0.98.11");
  rmSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"));
  const entriesBefore = readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8");
  assert.throws(
    () => bumpRegistryAndDigestFiles("0.98.12-rc.1", { repoRoot: repo }),
    /shipped-entry-digests\.ts is missing/
  );
  assert.equal(readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8"), entriesBefore);
});

test("release.mjs and release-candidate.mjs produce byte-identical PRIOR_SHIPPED_ENTRY_DIGESTS and promotion files", (t) => {
  const realBridgeLock = readFileSync(resolve(ROOT, "packages/h2a/src/registry/prior-shipped-entry-digests.ts"), "utf8");
  const cycle1 = [
    { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11", digest: "c".repeat(64) },
    { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.11", digest: "d".repeat(64) }
  ];
  const cycle2 = [
    { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.1", digest: "e".repeat(64) },
    { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.1", digest: "f".repeat(64) }
  ];
  const outRel1 = appendPriorShippedDigestsContent(realBridgeLock, cycle1);
  const outRc1 = rcAppendPriorShippedDigestsContent(realBridgeLock, cycle1);
  assert.equal(outRel1, outRc1, "first append on real prior-shipped-entry-digests.ts must be byte-identical");

  const outRel2 = appendPriorShippedDigestsContent(outRel1, cycle2);
  const outRc2 = rcAppendPriorShippedDigestsContent(outRc1, cycle2);
  assert.equal(outRel2, outRc2, "consecutive append on real prior-shipped-entry-digests.ts must be byte-identical");
  assert.equal(appendPriorShippedDigestsContent(outRel2, cycle2), rcAppendPriorShippedDigestsContent(outRc2, cycle2), "deduped re-run must be byte-identical");

  // Also test edge-case map structures (empty map, missing comments, trailing comma vs last entry).
  const edgeFixtures = [
    "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([\n]);\n",
    [
      "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([",
      `  ["${"a".repeat(64)}", { id: "sentropic.other", packageName: "@sentropic/other", packageVersion: "0.1.0" }]`,
      "]);",
      ""
    ].join("\n"),
    [
      "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([",
      "  // sentropic.h2a",
      "  // sentropic.track",
      "]);",
      ""
    ].join("\n")
  ];
  for (const fixtureText of edgeFixtures) {
    assert.equal(
      appendPriorShippedDigestsContent(fixtureText, cycle1),
      rcAppendPriorShippedDigestsContent(fixtureText, cycle1),
      "edge fixture byte parity"
    );
  }

  // Full RC -> stable cross-check: release.mjs bump output equals release-candidate.mjs applyVersionOnlyDelta byte-for-byte.
  const { repo } = createRegistryLab(t, "0.98.12-rc.1");
  mkdirSync(join(repo, "packages/h2a/src/runtime"), { recursive: true });
  mkdirSync(join(repo, "packages/focus"), { recursive: true });
  writeFileSync(join(repo, "packages/focus/package.json"), JSON.stringify({ name: "@sentropic/focus", version: "0.6.1" }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/src/runtime/mcp-central-descriptor.js"), 'export const embeddedTools = [];\nexport const embeddedPackageVersion = "0.98.12-rc.1";\n');

  const rcBridgeLock = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  const rcDescriptor = readFileSync(join(repo, "packages/h2a/src/runtime/mcp-central-descriptor.js"), "utf8");
  const rcH2aEntries = readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8");
  const rcShipped = readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8");

  bumpRegistryAndDigestFiles("0.98.12", { repoRoot: repo });
  const bumpedDescriptor = bumpMcpCentralDescriptorContent(rcDescriptor, "0.98.12");

  assert.equal(
    readFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), "utf8"),
    rcApplyVersionOnlyDelta("packages/h2a/registry/entries.v1.json", rcH2aEntries, "0.98.12-rc.1", "0.98.12", { cwd: repo, focusBase: "0.6.1" })
  );
  assert.equal(
    readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8"),
    rcApplyVersionOnlyDelta("packages/h2a/src/registry/bridge-lock.ts", rcBridgeLock, "0.98.12-rc.1", "0.98.12", { cwd: repo, focusBase: "0.6.1" })
  );
  assert.equal(
    readFileSync(join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"), "utf8"),
    rcApplyVersionOnlyDelta("packages/h2a/src/registry/shipped-entry-digests.ts", rcShipped, "0.98.12-rc.1", "0.98.12", { cwd: repo, focusBase: "0.6.1" })
  );
  assert.equal(
    bumpedDescriptor,
    rcApplyVersionOnlyDelta("packages/h2a/src/runtime/mcp-central-descriptor.js", rcDescriptor, "0.98.12-rc.1", "0.98.12", { cwd: repo, focusBase: "0.6.1" })
  );
});

test("end-to-end 0.98.11 -> 0.98.12-rc.1 -> 0.98.12 release train simulation on a throwaway git repo", async (t) => {
  const { checkLockstepVersions } = await import(pathToFileURL(resolve(ROOT, "scripts/check-lockstep-versions.mjs")).href);
  const { checkPluginContentVersionBump } = await import(pathToFileURL(resolve(ROOT, "scripts/check-plugin-version.mjs")).href);

  const root = mkdtempSync(join(tmpdir(), "release-rc-train-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = createIsolatedGitEnv(root);
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  mkdirSync(origin, { recursive: true });
  runGit(origin, env, "init", "--bare", "-q");

  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/.claude-plugin"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/.codex-plugin"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/skills/h2a"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/registry"), { recursive: true });
  mkdirSync(join(repo, "packages/track/registry"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/src/registry"), { recursive: true });
  mkdirSync(join(repo, "packages/h2a/src/runtime"), { recursive: true });
  for (const pkgName of ["h2a", "h2a-cli", "h2a-runtime", "track", "focus", "cli"]) {
    mkdirSync(join(repo, "packages", pkgName), { recursive: true });
  }

  for (const scriptRel of [
    "scripts/release.mjs",
    "scripts/release-candidate.mjs",
    "packages/h2a-runtime/src/scoped-temp.mjs",
    "scripts/rehearsal-version.mjs",
    "scripts/check-lockstep-versions.mjs",
    "scripts/check-plugin-version.mjs"
  ]) {
    cpSync(join(ROOT, scriptRel), join(repo, scriptRel));
  }

  const initVer = "0.98.11";
  const focusVer = "0.6.1";
  writeFileSync(join(repo, ".gitignore"), "/.h2a-lane.json\n");
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({
      name: "h2a",
      private: true,
      version: initVer,
      type: "module",
      scripts: {
        typecheck: "node scripts/check-lockstep-versions.mjs",
        test: "node scripts/check-lockstep-versions.mjs"
      }
    }, null, 2) + "\n"
  );
  writeFileSync(
    join(repo, "package-lock.json"),
    JSON.stringify({
      name: "h2a",
      version: initVer,
      lockfileVersion: 3,
      packages: {
        "": { name: "h2a", version: initVer },
        "packages/h2a": { name: "@sentropic/h2a", version: initVer, dependencies: { "@sentropic/track": initVer, "@sentropic/focus": focusVer }, peerDependencies: { "@sentropic/h2a-runtime": initVer } },
        "packages/h2a-cli": { name: "@sentropic/h2a-cli", version: initVer, dependencies: { "@sentropic/h2a": initVer } },
        "packages/h2a-runtime": { name: "@sentropic/h2a-runtime", version: initVer },
        "packages/track": { name: "@sentropic/track", version: initVer },
        "packages/cli": { name: "@sentropic/cli", version: "0.6.0", peerDependencies: { "@sentropic/h2a": initVer } }
      }
    }, null, 2) + "\n"
  );
  writeFileSync(join(repo, "packages/h2a/package.json"), JSON.stringify({ name: "@sentropic/h2a", version: initVer, dependencies: { "@sentropic/track": initVer, "@sentropic/focus": focusVer }, peerDependencies: { "@sentropic/h2a-runtime": initVer } }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a-cli/package.json"), JSON.stringify({ name: "@sentropic/h2a-cli", version: initVer, dependencies: { "@sentropic/h2a": initVer } }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a-runtime/package.json"), JSON.stringify({ name: "@sentropic/h2a-runtime", version: initVer }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/track/package.json"), JSON.stringify({ name: "@sentropic/track", version: initVer }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/focus/package.json"), JSON.stringify({ name: "@sentropic/focus", version: focusVer }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/cli/package.json"), JSON.stringify({ name: "@sentropic/cli", version: "0.6.0", peerDependencies: { "@sentropic/h2a": initVer } }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/.claude-plugin/plugin.json"), JSON.stringify({ name: "h2a", version: initVer }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/.codex-plugin/plugin.json"), JSON.stringify({ name: "h2a", version: initVer }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/skills/h2a/SKILL.md"), "# initial skill\n");
  writeFileSync(join(repo, "scripts/smoke-artifact.mjs"), `const PINNED_RUNTIME_VERSION = '${initVer}'\nconst PINNED_FOCUS_VERSION = '${focusVer}'\nconst PINNED_CLI_VERSION = '0.6.0'\n`);
  writeFileSync(join(repo, "packages/h2a/src/runtime/mcp-central-descriptor.js"), `export const embeddedTools = [{ name: "h2a_send" }];\nexport const embeddedPackageVersion = "${initVer}";\n`);

  const h2aEntry0 = { format: "sentropic.registry-entry/v1", id: "sentropic.h2a", description: "shipped 0.98.11", publisher: { packageName: "@sentropic/h2a", packageVersion: initVer } };
  const trackEntry0 = { format: "sentropic.registry-entry/v1", id: "sentropic.track", description: "shipped track 0.98.11", publisher: { packageName: "@sentropic/track", packageVersion: initVer } };
  writeFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), JSON.stringify({ entries: [h2aEntry0] }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/track/registry/entries.v1.json"), JSON.stringify({ entries: [trackEntry0] }, null, 2) + "\n");
  writeFileSync(
    join(repo, "packages/h2a/src/registry/bridge-lock.ts"),
    [
      "export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([",
      "  // sentropic.h2a (@sentropic/h2a) historical published digests",
      `  ["${"0".repeat(64)}", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.10" }],`,
      "  // sentropic.track (@sentropic/track) historical published digests",
      `  ["${"1".repeat(64)}", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.10" }]`,
      "]);",
      ""
    ].join("\n")
  );
  writeFileSync(
    join(repo, "packages/h2a/src/registry/shipped-entry-digests.ts"),
    `export const CURRENT_SHIPPED_ENTRY_DIGESTS = new Map([\n  ["sentropic.h2a", { digest: "${sha256Canonical(h2aEntry0)}" }],\n  ["sentropic.track", { digest: "${sha256Canonical(trackEntry0)}" }]\n]);\n`
  );

  runGit(repo, env, "init", "-q", "-b", "main");
  runGit(repo, env, "config", "commit.gpgsign", "false");
  runGit(repo, env, "remote", "add", "origin", origin);
  runGit(repo, env, "add", ".");
  runGit(repo, env, "commit", "-q", "-m", "release: v0.98.11");
  runGit(repo, env, "tag", "-a", "v0.98.11", "-m", "v0.98.11");
  runGit(repo, env, "push", "-q", "origin", "main", "v0.98.11");

  // Mid-cycle feature commit on main alters entries.v1.json + plugin skill while version stays 0.98.11 (B1 guard).
  const h2aEntryMid = structuredClone(h2aEntry0);
  h2aEntryMid.description = "mid-cycle 0.98.12 feature";
  writeFileSync(join(repo, "packages/h2a/registry/entries.v1.json"), JSON.stringify({ entries: [h2aEntryMid] }, null, 2) + "\n");
  writeFileSync(join(repo, "packages/h2a/skills/h2a/SKILL.md"), "# updated skill for 0.98.12\n");
  runGit(repo, env, "add", "packages/h2a/registry/entries.v1.json", "packages/h2a/skills/h2a/SKILL.md");
  runGit(repo, env, "commit", "-q", "-m", "feat: mid-cycle update");
  runGit(repo, env, "push", "-q", "origin", "main");

  // Presence of untracked .h2a-lane.json must be tolerated by assertCleanWorktree.
  writeFileSync(join(repo, ".h2a-lane.json"), JSON.stringify({ lane: "sim" }) + "\n");

  const shippedDigest09811H2a = sha256Canonical(h2aEntry0);
  const unpublishedMidDigestH2a = sha256Canonical(h2aEntryMid);
  const shippedDigest09811Track = sha256Canonical(trackEntry0);

  // --- Step A: 0.98.11 -> 0.98.12-rc.1 ---
  const bumpRc1 = spawnSync(process.execPath, [join(repo, "scripts/release.mjs"), "--version", "0.98.12-rc.1"], { cwd: repo, env, encoding: "utf8" });
  assert.equal(bumpRc1.status, 0, bumpRc1.stdout + bumpRc1.stderr);
  assert.equal(runGit(repo, env, "rev-parse", "--abbrev-ref", "HEAD"), "release/v0.98.12-rc.1");
  assert.equal(runGit(repo, env, "tag", "--list", "v0.98.12-rc.1"), "", "release.mjs must never create tags");

  const bridgeAfterRc1 = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  assert.ok(bridgeAfterRc1.includes(shippedDigest09811H2a), "PRIOR must record tagged v0.98.11 digest");
  assert.ok(bridgeAfterRc1.includes(shippedDigest09811Track), "PRIOR must record tagged v0.98.11 track digest");
  assert.equal(bridgeAfterRc1.includes(unpublishedMidDigestH2a), false, "PRIOR must exclude unpublished mid-cycle digest");
  assert.match(readFileSync(join(repo, "packages/h2a/src/runtime/mcp-central-descriptor.js"), "utf8"), /embeddedPackageVersion = "0\.98\.12-rc\.1";/);
  assert.match(readFileSync(join(repo, "scripts/smoke-artifact.mjs"), "utf8"), /const PINNED_RUNTIME_VERSION = '0\.98\.12-rc\.1'/);
  assert.equal(checkLockstepVersions(repo), "0.98.12-rc.1");

  runGit(repo, env, "checkout", "-q", "main");
  runGit(repo, env, "merge", "-q", "--no-ff", "release/v0.98.12-rc.1", "-m", "Merge PR: release 0.98.12-rc.1");
  runGit(repo, env, "tag", "-a", "v0.98.12-rc.1", "-m", "release: v0.98.12-rc.1");
  runGit(repo, env, "push", "-q", "origin", "main", "v0.98.12-rc.1");
  const rc1Sha = runGit(repo, env, "rev-parse", "HEAD");
  const rc1Tree = runGit(repo, env, "rev-parse", "HEAD^{tree}");
  assert.equal(checkPluginContentVersionBump(repo).baseRef, "v0.98.11");

  // Rehearsal & release-candidate prepare/attest checks on disposable copies of rc.1 checkout.
  const copyAndRun = (tagName, fn) => {
    const copy = mkdtempSync(join(root, "ci-copy-"));
    cpSync(repo, copy, { recursive: true });
    return fn(copy);
  };
  copyAndRun("rehearsal-rc1", (copy) => {
    const r = spawnSync(process.execPath, [join(copy, "scripts/rehearsal-version.mjs")], {
      cwd: copy, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1" }
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(checkLockstepVersions(copy), "0.98.12-rc.1-rehearsal.77.1");
  });
  for (const tagRef of ["v0.98.12-rc.1", "v0.98.12-rc.999"]) {
    copyAndRun(`prep-${tagRef}`, (copy) => {
      const ghEnvFile = join(copy, "gh-env");
      const r = spawnSync(process.execPath, [join(copy, "scripts/release-candidate.mjs"), "prepare"], {
        cwd: copy, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77", GITHUB_REF: `refs/tags/${tagRef}`, GITHUB_ENV: ghEnvFile }
      });
      assert.equal(r.status, 0, `${tagRef}: ${r.stdout}\n${r.stderr}`);
      assert.equal(JSON.parse(readFileSync(join(copy, "packages/focus/package.json"), "utf8")).version, `${focusVer}-${tagRef.split("-")[1]}`);
    });
  }
  copyAndRun("refuse-unpromoted-stable", (copy) => {
    for (const badTag of ["v0.98.12", "v0.98.12-rc.0"]) {
      const r = spawnSync(process.execPath, [join(copy, "scripts/release-candidate.mjs"), "prepare"], {
        cwd: copy, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "77", GITHUB_REF: `refs/tags/${badTag}`, GITHUB_ENV: join(copy, "gh-env") }
      });
      assert.notEqual(r.status, 0, `${badTag} must be refused on 0.98.12-rc.1`);
    }
  });

  // Generate real RC attestation via release-candidate.mjs attest + stub npm.
  const stubBin = join(root, "stub-bin");
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(join(stubBin, "package.json"), '{"type":"module"}\n');
  const distTarballs = join(repo, "dist-tarballs");
  mkdirSync(distTarballs, { recursive: true });
  for (const [pkgShort, pkgVer] of [["track", "0.98.12-rc.1"], ["h2a-runtime", "0.98.12-rc.1"], ["h2a", "0.98.12-rc.1"], ["h2a-cli", "0.98.12-rc.1"], ["focus", "0.6.1-rc.1"], ["cli", "0.6.0-rc.1"]]) {
    writeFileSync(join(distTarballs, `sentropic-${pkgShort}-${pkgVer}.tgz`), `tarball-${pkgShort}-${pkgVer}`);
  }
  writeFileSync(
    join(stubBin, "npm"),
    `#!${process.execPath}
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "view" && args[2] === "dist-tags.next") {
  console.log(JSON.stringify(args[1] === "@sentropic/focus" ? "0.6.1-rc.1" : args[1] === "@sentropic/cli" ? "0.6.0-rc.1" : "0.98.12-rc.1"));
} else if (args[0] === "view" && args[2] === "dist.integrity") {
  const short = args[1].slice("@sentropic/".length).split("@")[0];
  const ver = args[1].slice(args[1].lastIndexOf("@") + 1);
  const bytes = readFileSync(${JSON.stringify(distTarballs)} + "/sentropic-" + short + "-" + ver + ".tgz");
  console.log(JSON.stringify("sha512-" + createHash("sha512").update(bytes).digest("base64")));
} else { process.exit(99); }
`,
    { mode: 0o700 }
  );
  const attestRc1 = spawnSync(process.execPath, [join(repo, "scripts/release-candidate.mjs"), "attest"], {
    cwd: repo, encoding: "utf8",
    env: {
      ...env,
      PATH: `${stubBin}:${env.PATH}`,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "rhanka/h2a",
      GITHUB_RUN_ID: "501",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REF: "refs/tags/v0.98.12-rc.1",
      RC_SMOKE_PASSED: "true"
    }
  });
  assert.equal(attestRc1.status, 0, attestRc1.stdout + attestRc1.stderr);
  const attestationPath = join(root, "rc1-attestation.json");
  writeFileSync(attestationPath, readFileSync(join(repo, "release-attestation/attestation.json"), "utf8"));
  rmSync(distTarballs, { recursive: true, force: true });
  rmSync(join(repo, "release-attestation"), { recursive: true, force: true });

  // --- Step B: 0.98.12-rc.1 -> 0.98.12 ---
  const bumpStable = spawnSync(process.execPath, [join(repo, "scripts/release.mjs"), "--version", "0.98.12"], { cwd: repo, env, encoding: "utf8" });
  assert.equal(bumpStable.status, 0, bumpStable.stdout + bumpStable.stderr);
  assert.equal(runGit(repo, env, "rev-parse", "--abbrev-ref", "HEAD"), "release/v0.98.12");

  const rc1H2aEntry = structuredClone(h2aEntryMid);
  rc1H2aEntry.publisher.packageVersion = "0.98.12-rc.1";
  const rc1TrackEntry = structuredClone(trackEntry0);
  rc1TrackEntry.publisher.packageVersion = "0.98.12-rc.1";
  const bridgeAfterStable = readFileSync(join(repo, "packages/h2a/src/registry/bridge-lock.ts"), "utf8");
  assert.ok(bridgeAfterStable.includes(shippedDigest09811H2a));
  assert.ok(bridgeAfterStable.includes(sha256Canonical(rc1H2aEntry)), "PRIOR must now also carry tagged 0.98.12-rc.1 h2a digest");
  assert.ok(bridgeAfterStable.includes(sha256Canonical(rc1TrackEntry)), "PRIOR must now also carry tagged 0.98.12-rc.1 track digest");
  assert.match(readFileSync(join(repo, "packages/h2a/src/runtime/mcp-central-descriptor.js"), "utf8"), /embeddedPackageVersion = "0\.98\.12";/);
  assert.equal(checkLockstepVersions(repo), "0.98.12");

  runGit(repo, env, "checkout", "-q", "main");
  runGit(repo, env, "merge", "-q", "--no-ff", "release/v0.98.12", "-m", "Merge PR: release 0.98.12");
  runGit(repo, env, "tag", "-a", "v0.98.12", "-m", "release: v0.98.12");
  runGit(repo, env, "push", "-q", "origin", "main", "v0.98.12");
  const stableSha = runGit(repo, env, "rev-parse", "HEAD");
  assert.equal(checkPluginContentVersionBump(repo).baseRef, "v0.98.12-rc.1");

  copyAndRun("rehearsal-stable", (copy) => {
    const r = spawnSync(process.execPath, [join(copy, "scripts/rehearsal-version.mjs")], {
      cwd: copy, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "78", GITHUB_RUN_ATTEMPT: "1" }
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(checkLockstepVersions(copy), "0.98.12-rehearsal.78.1");
  });
  for (const tagRef of ["v0.98.12", "v0.98.12-rc.999"]) {
    copyAndRun(`prep-stable-${tagRef}`, (copy) => {
      const r = spawnSync(process.execPath, [join(copy, "scripts/release-candidate.mjs"), "prepare"], {
        cwd: copy, encoding: "utf8", env: { ...env, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "78", GITHUB_REF: `refs/tags/${tagRef}`, GITHUB_ENV: join(copy, "gh-env") }
      });
      assert.equal(r.status, 0, `${tagRef}: ${r.stdout}\n${r.stderr}`);
    });
  }

  // Real require-rc using stub `gh` backed by actual git blobs/diff between v0.98.12-rc.1 and v0.98.12.
  writeFileSync(
    join(stubBin, "gh"),
    `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const repoDir = ${JSON.stringify(repo)};
const rcSha = ${JSON.stringify(rc1Sha)};
const stableSha = ${JSON.stringify(stableSha)};
if (args[0] === "api") {
  const endpoint = args.find((a) => a.startsWith("repos/"));
  if (endpoint.includes("/runs?")) {
    console.log(JSON.stringify([{ workflow_runs: [{
      id: 501, run_attempt: 1, event: "push", status: "completed", conclusion: "success",
      path: ".github/workflows/release.yml", head_branch: "v0.98.12-rc.1", head_sha: rcSha,
      head_repository: { full_name: "rhanka/h2a" }
    }] }]));
  } else if (endpoint.includes("/artifacts")) {
    console.log(JSON.stringify([{ artifacts: [{
      id: 901, name: "release-attestation-1", expired: false,
      workflow_run: { id: 501, head_sha: rcSha }
    }] }]));
  } else if (endpoint.includes("/git/commits/")) {
    console.log(JSON.stringify({ tree: { sha: ${JSON.stringify(rc1Tree)} } }));
  } else if (endpoint.includes("/compare/")) {
    const diff = execFileSync("git", ["diff-tree", "--no-commit-id", "-r", "--name-status", rcSha, stableSha], { cwd: repoDir, encoding: "utf8" }).trim();
    const files = diff.split("\\n").filter(Boolean).map((line) => {
      const [status, filename] = line.split("\\t");
      return { status: status === "M" ? "modified" : status, filename };
    });
    console.log(JSON.stringify({ status: "ahead", files }));
  } else if (endpoint.includes("/contents/")) {
    const rel = endpoint.split("/contents/")[1].split("?")[0];
    const ref = endpoint.split("ref=")[1];
    const raw = execFileSync("git", ["show", ref + ":" + rel], { cwd: repoDir });
    console.log(JSON.stringify({ content: raw.toString("base64") }));
  } else {
    process.exit(77);
  }
} else if (args[0] === "run" && args[1] === "download") {
  const dir = args[args.indexOf("--dir") + 1];
  mkdirSync(dir, { recursive: true });
  copyFileSync(${JSON.stringify(attestationPath)}, join(dir, "attestation.json"));
} else {
  process.exit(78);
}
`,
    { mode: 0o700 }
  );

  const requireRc = spawnSync(process.execPath, [join(repo, "scripts/release-candidate.mjs"), "require-rc"], {
    cwd: repo, encoding: "utf8",
    env: {
      ...env,
      PATH: `${stubBin}:${env.PATH}`,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "rhanka/h2a",
      GITHUB_RUN_ID: "502",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_REF: "refs/tags/v0.98.12"
    }
  });
  assert.equal(requireRc.status, 0, requireRc.stdout + requireRc.stderr);
  assert.match(requireRc.stdout, /version-manifest-only promotion/);
});
