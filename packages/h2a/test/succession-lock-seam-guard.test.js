import assert from "node:assert/strict";
import cp, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { MOVED_ROOT, readMoved } from "../../../scripts/moved-source.mjs";
import { sharedPackCandidates } from "./helpers/shared-pack-candidates.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const seamName = "succession-lock-test-seam.mjs";
const seamFragment = "succession-lock-test-";

// Forbid the seam's name fragment anywhere in non-test code, even when the
// destination is split or interpolated. Also inspect decoded literal fragments
// so URL encoding and JavaScript escapes cannot hide the fragment.
function violations(source) {
  const file = ts.createSourceFile("consumer.ts", source, ts.ScriptTarget.Latest, true);
  const found = source.includes(seamFragment) ? [seamFragment] : [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      let destination = node.text;
      try { destination = decodeURIComponent(destination); } catch { /* Not a URL. */ }
      if (destination.includes(seamFragment)) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function isTest(file) {
  return file.split("/").some((part) => ["test", "tests", "__tests__", "__fixtures__"].includes(part))
    || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

test("T-guard: no code outside tests depends on the separate lock seam", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0");
  assert.ok(tracked.includes("packages/h2a/src/cm-injections.ts"), "the source inventory must include the real h2a sources, never pass on an empty index");
  // The lock implementation itself ships in cluster-mesh; its tree is walked below.
  assert.match(readMoved("runtime/local-files/succession-lock.ts"), /^export /m);
  const found = [];
  for (const file of tracked) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || isTest(file)) continue;
    for (const destination of violations(readFileSync(join(root, file), "utf8"))) {
      found.push({ file, destination });
    }
  }
  assert.deepEqual(found, []);
});

test("T-guard: every literal destination is rejected regardless of import syntax", () => {
  for (const source of [
    `import { __test } from "../test/${seamName}";`,
    `export * from "../test/${seamName}";`,
    `import("../test/${seamName}?rr3");`,
    `const load = createRequire(import.meta.url); load("../test/${seamName}");`,
    `const r = createRequire(import.meta.url); const alias = r; alias("../test/${seamName}#x");`,
    `new URL("../test/${seamName}", import.meta.url);`,
    `import("file:///repo/test/%73uccession-lock-test-seam.mjs?rr3");`,
    'import("../test/\\u0073uccession-lock-test-seam.mjs");',
    `import(\`../test/${seamName}?rr3\`);`,
    `import(\`../test/${seamName}?\${revision}\`);`
  ]) assert.notDeepEqual(violations(source), [], source);
  assert.deepEqual(violations('import("./succession-lock.js?rr3");'), []);
});

test("T-guard: split literals cannot reference the seam", () => {
  const source = 'import("../../test/succession-lock-test-" + "seam.mjs");';
  assert.notDeepEqual(violations(source), [], source);
});

test("T-guard: interpolated templates cannot reference the seam", () => {
  const source = 'import(`../../test/succession-lock-test-${n}.mjs`);';
  assert.notDeepEqual(violations(source), [], source);
});

test("T-guard: dist, the npm pack tarball and package exports cannot load the seam", async () => {
  const dist = join(root, "packages/h2a/dist");
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        assert.equal(entry.name.includes(seamFragment), false, path);
        const source = readFileSync(path, "utf8");
        assert.equal(source.includes(seamFragment), false, path);
        if (/\.[cm]?[jt]s$/.test(entry.name)) assert.deepEqual(violations(source), [], path);
      }
    }
  }
  walk(dist);
  walk(join(root, MOVED_ROOT));
  const packed = mkdtempSync(join(tmpdir(), "h2a-seam-pack-"));
  const children = [], originalSpawn = cp.spawn;
  cp.spawn = function(...args) { const child = originalSpawn.apply(this, args); children.push({ child, closed: new Promise(resolve => child.once("close", resolve)) }); return child; };
  syncBuiltinESMExports();
  try {
    // The shipped-candidate h2a tarball is the seam-absence target: it is
    // packed once per tree state and shared with the packed-tree suites
    // (helpers/shared-pack-candidates.mjs) instead of a fourth duplicate
    // esbuild pack. The walked bytes are the same published payload class;
    // only the duplicate producer is gone.
    const h2aVersion = JSON.parse(readFileSync(join(root, "packages/h2a/package.json"), "utf8")).version;
    const candidates = await sharedPackCandidates();
    let tarball = candidates === null ? null : join(candidates, `sentropic-h2a-${h2aVersion}.tgz`);
    if (tarball === null || !existsSync(tarball)) {
      const { packRelease } = await import("../../../scripts/package-release.mjs");
      const artifact = await packRelease(join(packed, "closed"), { buildId: "lock-seam-distribution-guard" });
      assert.equal(artifact.name, "@sentropic/h2a");
      tarball = artifact.filename;
    }
    execFileSync("/usr/bin/tar", ["-xzf", tarball, "--no-same-owner", "-C", packed]);
    walk(join(packed, "package"));
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.ref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.ref?.();
    }
    (await import("esbuild")).stop(); await Promise.all(children.map(row => row.closed));
    cp.spawn = originalSpawn; syncBuiltinESMExports(); rmSync(packed, { recursive: true, force: true });
  }
  assert.equal(existsSync(join(dist, "runtime/local-files", seamName)), false);
  await assert.rejects(import("@sentropic/h2a/test/succession-lock-test-seam.mjs"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  const manifest = JSON.parse(readFileSync(join(root, "packages/h2a/package.json"), "utf8"));
  for (const entry of manifest.files) {
    assert.equal(resolve(root, "packages/h2a", "test", seamName).startsWith(resolve(root, "packages/h2a", entry) + "/"), false, entry);
  }
  assert.deepEqual(Object.keys(manifest.exports), [".", "./agy-claude", "./registry/manifest", "./registry/definitions"]);
  assert.deepEqual(manifest.exports["./registry/manifest"], {
    types: "./dist/registry-manifest.d.ts", import: "./dist/registry-manifest.js"
  });
  assert.deepEqual(manifest.exports["./registry/definitions"], {
    types: "./dist/registry-definitions.d.ts", import: "./dist/registry-definitions.js"
  });
  assert.deepEqual(manifest.exports["./agy-claude"], {
    types: "./dist/agy-claude.d.ts",
    import: "./dist/agy-claude.js"
  });
  const agyContract = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/agy-claude");
  assert.equal(typeof agyContract.normalizeAgyEffort, "function");
  for (const name of ["__test", "PrefixLockHooks", "PrefixLockHookContext"]) {
    assert.equal(Object.hasOwn(agyContract, name), false);
  }
  for (const suffix of ["", "?rr3"]) {
    const runtime = await import(new URL(`../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/local-files/succession-lock.js${suffix}`, import.meta.url));
    assert.equal(Object.hasOwn(runtime, "__test"), false);
    assert.equal(Object.hasOwn(runtime, "PrefixLockHooks"), false);
    assert.equal(Object.hasOwn(runtime, "PrefixLockHookContext"), false);
  }
});
