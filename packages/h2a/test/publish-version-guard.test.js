/**
 * SPEC (defect B-6): a PR failed CI whenever its package version equalled the
 * version already published on npm under the `next` tag. After a release,
 * EVERY open PR had to bump its version or merge main again just to pass —
 * a design flaw, because npm never receives a PR build. What the check must
 * catch is a release that would REPUBLISH an existing version, which is a
 * property of the release path only.
 *
 * scripts/check-publish-version.mjs answers that single registry question in
 * two modes, and this file pins BOTH answers:
 *   - `--mode pr`      equality is informational and NEVER fails;
 *   - `--mode release` ANY version already on the registry FAILS — including
 *                      one a newer release supersedes, so a backfill dispatch
 *                      can never re-upload existing bytes. A registry that
 *                      cannot be read fails the release too: only an explicit
 *                      404 or an empty version list counts as not-published;
 * plus the wiring: the blocking step runs on the release path before any
 * `npm publish`, and the PR mirror can never fail on equality.
 *
 * No network: the classifier is pure and the CLI is exercised against a fake
 * `npm view <pkg> versions --json` on PATH, including simulated npm failures.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

import {
  PUBLISHED_PACKAGES,
  blocksPublication,
  checkPublishVersion,
  classifyPackage,
  compareVersions,
} from "../../../scripts/check-publish-version.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const GUARD = resolve(REPO_ROOT, "scripts", "check-publish-version.mjs");
// Disposable labs live in the worktree's ignored .tmp/, never in /tmp.
const WORKTREE_TMP = resolve(REPO_ROOT, ".tmp");
const RELEASE = YAML.parse(readFileSync(resolve(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"));
const REHEARSAL = YAML.parse(readFileSync(resolve(REPO_ROOT, ".github", "workflows", "publish-rehearsal.yml"), "utf8"));

const collect = () => {
  const lines = [];
  return { lines, log: (...args) => lines.push(args.join(" ")) };
};

/** One coherent package set: the lockstep train plus independent focus and cli versions. */
function packageSet(version = "0.98.6") {
  return [
    { name: "@sentropic/track", version },
    { name: "@sentropic/h2a-runtime", version },
    { name: "@sentropic/h2a", version },
    { name: "@sentropic/h2a-cli", version },
    { name: "@sentropic/focus", version: "0.5.0" },
    { name: "@sentropic/cli", version: "0.6.0" },
  ];
}

test("B-6: on an ordinary PR, a version already published under next is ALLOWED (info, exit 0)", () => {
  // The exact case that broke every open PR after a release: the checkout
  // version equals the published `next` version.
  const packages = packageSet();
  const { lines, log } = collect();
  const summary = checkPublishVersion({
    mode: "pr",
    packages,
    viewVersions: (name) => (name === "@sentropic/focus" ? ["0.5.0"] : name === "@sentropic/cli" ? ["0.5.0", "0.6.0"] : ["0.98.5", "0.98.6"]),
    log,
  });
  assert.equal(summary.failed, false, "an ordinary PR must never fail on equality with the published version");
  assert.deepEqual(summary.blocking, []);
  assert.equal(summary.outcomes.published, packages.length, "every package is reported as already published");
  const output = lines.join("\n");
  assert.match(output, /::notice::@sentropic\/h2a@0\.98\.6 is already on the registry/);
  assert.match(output, /no version bump is required to pass this check/);
  assert.ok(!output.includes("::error::"), "a PR equality must never be reported as an error");
});

test("B-6: on the release path, an existing version at the target dist-tag is REFUSED", () => {
  // The property the check exists for: a release that would REPUBLISH.
  const { lines, log } = collect();
  const summary = checkPublishVersion({
    mode: "release",
    packages: packageSet(),
    viewVersions: (name) => (name === "@sentropic/focus" ? ["0.5.0"] : name === "@sentropic/cli" ? ["0.5.0", "0.6.0"] : ["0.98.5", "0.98.6"]),
    log,
  });
  assert.equal(summary.failed, true, "a release must fail when it would republish an existing version");
  assert.deepEqual(
    summary.blocking,
    packageSet().map(({ name, version }) => ({ name, version })),
  );
  assert.match(lines.join("\n"), /::error::@sentropic\/h2a@0\.98\.6 is already on the registry/);
  assert.match(lines.join("\n"), /refusing to REPUBLISH an existing version/);
});

test("B-6: a release whose versions are new publishes, a superseded version is STILL REFUSED (backfill)", () => {
  // Focus keeps its own train: in these fixtures it stays on the published
  // head of that train, so the lockstep legs are screened separately.
  const lockstep = (version) => packageSet(version).filter(({ name }) => name !== "@sentropic/focus" && name !== "@sentropic/cli");

  const fresh = collect();
  const published = checkPublishVersion({
    mode: "release",
    packages: lockstep("0.98.7"),
    viewVersions: () => ["0.98.5", "0.98.6"],
    log: fresh.log,
  });
  assert.equal(published.failed, false, "new versions must pass the release gate");
  assert.equal(published.outcomes["not-published"], 4);

  // A backfill dispatch for a version that is already on the registry would
  // re-upload existing bytes: an exact match is refused even when superseded.
  const backfill = collect();
  const superseded = checkPublishVersion({
    mode: "release",
    packages: lockstep("0.98.6"),
    viewVersions: () => ["0.98.5", "0.98.6", "0.98.7"],
    log: backfill.log,
  });
  assert.equal(superseded.failed, true, "a version already on the registry is a republish, backfill or not");
  assert.deepEqual(superseded.blocking, lockstep("0.98.6").map(({ name, version }) => ({ name, version })));
  assert.equal(superseded.outcomes.superseded, 4);
  assert.equal(superseded.outcomes.published, 0);
  assert.match(backfill.lines.join("\n"), /::error::@sentropic\/h2a@0\.98\.6 is already on the registry \(0\.98\.7 supersedes it\)/);
  assert.match(backfill.lines.join("\n"), /refusing to REPUBLISH an existing version, even from the backfill path/);
});

test("B-6: an absent registry read says not-published, an unreadable one blocks the release", () => {
  // Absence is an affirmative answer: an explicit 404 or an empty list.
  assert.equal(classifyPackage("@sentropic/h2a", "0.98.6", { status: "absent" }).outcome, "not-published");
  assert.equal(classifyPackage("@sentropic/h2a", "0.98.6", { status: "listed", versions: [] }).outcome, "not-published");
  // A network failure or unreadable JSON proves nothing: it must never read as
  // "not published", and on the release path it must stop the job.
  const unreadable = classifyPackage("@sentropic/h2a", "0.98.6", { status: "unreadable", reason: "EAI_AGAIN registry.npmjs.org" });
  assert.equal(unreadable.outcome, "unreadable");
  assert.equal(unreadable.reason, "EAI_AGAIN registry.npmjs.org");
  assert.equal(blocksPublication("pr", unreadable), false, "a PR never publishes, so an unreadable registry is only a warning");
  assert.equal(blocksPublication("release", unreadable), true, "a release must not publish on an unverified registry");

  const { lines, log } = collect();
  const summary = checkPublishVersion({
    mode: "release",
    packages: packageSet(),
    readRegistry: () => ({ status: "unreadable", reason: "getaddrinfo ENOTFOUND registry.npmjs.org" }),
    log,
  });
  assert.equal(summary.failed, true);
  assert.equal(summary.outcomes.unreadable, packageSet().length);
  assert.match(lines.join("\n"), /::error::@sentropic\/h2a@0\.98\.6: the registry could not be read/);
  assert.match(lines.join("\n"), /Refusing to publish on an unverified registry/);
});

test("B-6: an RC below its stable base is superseded, and prerelease identifiers sort per SemVer", () => {
  // -rc.N sorts BELOW its base version.
  assert.equal(compareVersions("0.98.6-rc.1", "0.98.6"), -1);
  assert.equal(compareVersions("0.98.6-rc.10", "0.98.6-rc.9"), 1);
  assert.equal(compareVersions("0.98.10", "0.98.9"), 1);
  // Numeric identifiers sort BELOW alphanumeric ones: rc.2 < rc.1a.
  assert.equal(compareVersions("1.2.0-rc.2", "1.2.0-rc.1a"), -1);
  assert.equal(compareVersions("1.2.0-rc.1a", "1.2.0-rc.2"), 1);
  // Identifiers past Number.MAX_SAFE_INTEGER keep their order and never tie.
  assert.equal(compareVersions("1.2.0-rc.9007199254740993", "1.2.0-rc.9007199254740992"), 1);
  assert.equal(compareVersions("1.2.0-rc.9007199254740992", "1.2.0-rc.9007199254740993"), -1);
  assert.equal(compareVersions("1.2.0-rc.10", "1.2.0-rc.9007199254740993"), -1);
  assert.equal(compareVersions("1.2.0-rc.9007199254740993", "1.2.0-rc.9007199254740993"), 0);
  assert.deepEqual(classifyPackage("@sentropic/h2a", "0.98.6-rc.1", { status: "listed", versions: ["0.98.6-rc.1", "0.98.6"] }, { tag: "next" }), {
    name: "@sentropic/h2a",
    version: "0.98.6-rc.1",
    outcome: "superseded",
    supersededBy: "0.98.6",
    registryTag: "next",
  });
});

test("B-6: blocksPublication is the single decision point — release only, existing or unknown", () => {
  const existing = classifyPackage("@sentropic/h2a", "0.98.6", ["0.98.6"]);
  const fresh = classifyPackage("@sentropic/h2a", "0.98.6", null);
  const superseded = classifyPackage("@sentropic/h2a", "0.98.6", ["0.98.6", "0.98.7"]);
  const unreadable = { name: "@sentropic/h2a", version: "0.98.6", outcome: "unreadable", reason: "ETIMEDOUT" };
  assert.equal(blocksPublication("pr", existing), false, "a PR publishes nothing, so a duplicate blocks nothing");
  assert.equal(blocksPublication("release", existing), true);
  assert.equal(blocksPublication("release", fresh), false);
  assert.equal(blocksPublication("release", superseded), true, "a superseded version is still a republish");
  assert.equal(blocksPublication("pr", unreadable), false);
  assert.equal(blocksPublication("release", unreadable), true, "an unverified registry must stop the release");
});

test("B-6: the guard is unwired from nothing — an invalid mode or spec fails closed", () => {
  assert.throws(() => checkPublishVersion({ mode: "advisory", packages: packageSet(), viewVersions: () => null }), /--mode must be one of pr, release/);
  assert.throws(() => checkPublishVersion({ mode: "pr", packages: [], viewVersions: () => null }), /at least one package version/);
  assert.throws(() => classifyPackage("@sentropic/h2a", "not-a-version", null), /invalid version/);
});

/**
 * A disposable lab inside the worktree (never /tmp) holding a fake `npm` whose
 * behaviour is selected by FAKE_NPM_STATUS: "listed" echoes FAKE_VERSIONS,
 * "e404" exits like npm on an unpublished package, "network" and "badjson"
 * simulate the two failures the guard must not mistake for absence.
 */
function withFakeNpm(body) {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const lab = mkdtempSync(join(WORKTREE_TMP, "check-publish-version-"));
  try {
    const bin = join(lab, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "npm"),
      [
        "#!/usr/bin/env node",
        "if (process.argv[2] !== 'view' || process.argv[4] !== 'versions') process.exit(80);",
        "switch (process.env.FAKE_NPM_STATUS) {",
        "  case 'e404':",
        "    process.stderr.write('npm error code E404\\nnpm error 404 Not Found - GET https://registry.npmjs.org/@sentropic%2fnothing - Not found\\n');",
        "    process.exit(1);",
        "  case 'network':",
        "    process.stderr.write('npm error code EAI_AGAIN\\nnpm error request to https://registry.npmjs.org/@sentropic%2fh2a failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org\\n');",
        "    process.exit(1);",
        "  case 'badjson':",
        "    console.log('<html>502 Bad Gateway</html>');",
        "    process.exit(0);",
        "  default:",
        "    console.log(JSON.stringify(process.env.FAKE_VERSIONS.split(',')));",
        "}",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    return body({ lab, bin });
  } finally {
    rmSync(lab, { recursive: true, force: true });
  }
}

const runGuard = (bin, cwd, mode, packages, env) =>
  spawnSync(process.execPath, [GUARD, "--mode", mode, ...packages.flatMap(({ name, version }) => ["--package", `${name}@${version}`])], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: bin + ":" + process.env.PATH, ...env },
  });

test("B-6: the CLI exits 0 on a PR equality and 1 on a release republish", () => {
  withFakeNpm(({ lab, bin }) => {
    const env = { FAKE_NPM_STATUS: "listed", FAKE_VERSIONS: "0.98.5,0.98.6,0.5.0" };
    const pr = runGuard(bin, lab, "pr", packageSet(), env);
    assert.equal(pr.status, 0, `a PR equality must exit 0:\n${pr.stdout}${pr.stderr}`);
    assert.match(pr.stdout, /::notice::@sentropic\/h2a@0\.98\.6/);
    const release = runGuard(bin, lab, "release", packageSet(), env);
    assert.equal(release.status, 1, `a release republish must exit 1:\n${release.stdout}${release.stderr}`);
    assert.match(release.stdout, /::error::@sentropic\/h2a@0\.98\.6/);
  });
});

test("B-6: an npm failure FAILS the release, only an explicit 404 publishes", () => {
  withFakeNpm(({ lab, bin }) => {
    for (const status of ["network", "badjson"]) {
      const release = runGuard(bin, lab, "release", packageSet(), { FAKE_NPM_STATUS: status });
      assert.equal(release.status, 1, `a registry ${status} failure must fail the release job:\n${release.stdout}${release.stderr}`);
      assert.match(release.stdout, /the registry could not be read/, "the failure must be reported as unreadable, never as absent");
      assert.match(release.stdout, /Refusing to publish on an unverified registry/);
      assert.ok(!release.stdout.includes("this publication is new"), "an unreadable registry must never read as not-published");
      // On a PR the same failure is only a warning: nothing is published there.
      const pr = runGuard(bin, lab, "pr", packageSet(), { FAKE_NPM_STATUS: status });
      assert.equal(pr.status, 0, `a PR has no publication to guard:\n${pr.stdout}${pr.stderr}`);
      assert.match(pr.stdout, /::warning::@sentropic\/h2a@0\.98\.6: the registry could not be read/);
    }
    // An explicit npm 404 is the one affirmative proof of absence.
    const missing = runGuard(bin, lab, "release", packageSet(), { FAKE_NPM_STATUS: "e404" });
    assert.equal(missing.status, 0, `an explicit 404 must let the release through:\n${missing.stdout}${missing.stderr}`);
    assert.match(missing.stdout, /this publication is new/);
  });
});

test("B-6: release.yml runs the BLOCKING guard after the version gate and before any publish", () => {
  const publish = RELEASE.jobs.publish;
  const index = (predicate, what) => {
    const found = publish.steps.findIndex(predicate);
    assert.notEqual(found, -1, `release.yml publish must carry ${what}`);
    return found;
  };
  const versionGate = index((step) => step.name === "Version sanity gate (tag vs package.json)", "the tag/package.json version gate");
  const guard = index((step) => String(step.run ?? "").includes("scripts/check-publish-version.mjs --mode release"), "the republish guard");
  const firstPublish = index((step) => String(step.run ?? "").includes('npm publish "./dist-tarballs/'), "the first npm publish");
  assert.ok(versionGate < guard, "the republish guard must run after the tag/package.json version gate");
  assert.ok(guard < firstPublish, "the republish guard must run BEFORE any npm publish, or the republication already happened");
  const step = publish.steps[guard];
  assert.equal(step.shell, "bash");
  assert.equal(step.if, undefined, "a conditional republish guard could skip the release path it exists for");
  assert.equal(step["continue-on-error"], undefined, "a continue-on-error would read a republish green");
  assert.ok(!String(step.run).includes("|| true"), "the guard must not swallow its own refusal");
});

test("B-6: the PR mirror runs the same script in pr mode and cannot fail on equality", () => {
  const steps = REHEARSAL.jobs["rehearse-publish"].steps;
  const found = steps.filter((step) => String(step.run ?? "").includes("scripts/check-publish-version.mjs"));
  assert.equal(found.length, 1, "the rehearsal must carry exactly one registry-status report");
  const [step] = found;
  assert.match(String(step.run), /--mode pr/, "the PR mirror must use pr mode; release mode would re-break every open PR");
  assert.ok(!String(step.run).includes("--mode release"), "the PR path must never run the blocking mode");
  assert.equal(step.if, undefined);
  assert.equal(step["continue-on-error"], undefined, "the report itself must still fail on an invalid argument");
  for (const name of PUBLISHED_PACKAGES) {
    assert.ok(
      String(step.run).includes(`"@sentropic/\${name}@`) || String(step.run).includes(name.slice("@sentropic/".length)),
      `the report must cover ${name}`,
    );
  }
});
