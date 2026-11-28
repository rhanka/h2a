// Unit tests for the pure helpers exported by `scripts/release.mjs`.
//
// The CLI portion of the script (spawning npm + git) is deliberately not
// integration-tested here: spinning up a throw-away git repo with a working
// `npm test` inside CI is too brittle for marginal value. The two helpers
// (`parseVersion`, `bumpPackageJsonContent`) carry all the
// release-correctness logic that is not just a thin wrapper on top of `git`
// / `npm` invocations, so unit-testing them directly is what matters.

import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import test from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
const RELEASE_SCRIPT = resolve(HERE, "..", "..", "..", "scripts", "release.mjs");
const SMOKE_SCRIPT = resolve(HERE, "..", "..", "..", "scripts", "smoke-artifact.mjs");

// DEC-062: on Windows the absolute path starts with `D:\` and Node's ESM
// loader rejects it as an unsupported protocol; the import must be a
// file:// URL.
const {
  appendPriorShippedDigestsContent,
  bumpMcpCentralDescriptorContent,
  bumpPackageJsonContent,
  bumpPackageLockContent,
  bumpSmokeArtifactPinContent,
  formatNextSteps,
  gitStatusIsClean,
  parseReleaseVersion,
  parseVersion,
  planReleaseGitSteps,
  resolveReleaseBranch
} = await import(pathToFileURL(RELEASE_SCRIPT).href);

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
    "  // sentropic.h2a (@sentropic/h2a) historical published digests (< 0.98.11)",
    '  ["aaaa", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.10" }],',
    "  // sentropic.track (@sentropic/track) historical published digests (< 0.98.11)",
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

test("planReleaseGitSteps stages mcp-central-descriptor.js and bridge-lock.ts", () => {
  const plan = planReleaseGitSteps({ version: "0.98.12-rc.1", currentBranch: "main" });
  const addArgs = plan.steps[1].args;
  assert.ok(addArgs.includes("packages/h2a/src/runtime/mcp-central-descriptor.js"));
  assert.ok(addArgs.includes("packages/h2a/src/registry/bridge-lock.ts"));
});
