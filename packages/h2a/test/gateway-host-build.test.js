import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

test("CI selects existing runtime tests after the gateway module moves", () => {
  const root = new URL("../../../", import.meta.url);
  const ci = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8");
  const paths = [...ci.matchAll(/packages\/h2a-runtime\/src\/[\w/-]+\.test\.ts/g)].map(([path]) => path);
  assert.ok(paths.length > 0);
  for (const path of paths) assert.ok(existsSync(new URL(path, root)), path);
});

test("runtime builds clean their distribution before emitting renamed modules", () => {
  const runtime = JSON.parse(readFileSync(new URL("../../h2a-runtime/package.json", import.meta.url), "utf8"));
  assert.match(runtime.scripts?.build ?? "", /clean-workspace-dist/);
  const root = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.doesNotMatch(root.scripts.build, /npm run build -w @sentropic\/h2a-runtime/);
  // The lane appends its read-only embedded-descriptor verification after the
  // vendored copy: it adds no build input and cannot alter build outputs.
  assert.match(root.scripts.build, /npm exec -w @sentropic\/h2a-runtime --call "node [^&]*clean-workspace-dist\.mjs" && tsc -b --force && node scripts\/copy-vendored-engram-live\.mjs( && node scripts\/generate-mcp-descriptor\.mjs --check)?$/);
  assert.equal(root.scripts["build:h2a"], "tsc -b && node scripts/copy-vendored-engram-live.mjs");
  for (const filename of [["llm", "mesh.js"].join("-"), ["llm", "routing", "config.js"].join("-"), ["llm", "gateway", "runtime"].join("-")]) {
    assert.ok(!existsSync(new URL(`../../h2a-runtime/dist/${filename}`, import.meta.url)), filename);
  }
});

test("runtime sources refuse vendored engram-live imports except the exact core contract import", () => {
  // L7a-V1-fix exception: exactly this quoted vendored contracts specifier,
  // only in live-registration.test.ts, whose core contract surface test
  // compares by identity the vendored instance re-exported by the core
  // module. L7a-V2 removes this exception when the core contract surface
  // switches to the installed package. No other vendored import is allowed.
  const allowed = `"../../../h2a/src/vendor/engram-live/contracts.js"`;
  const isOffender = (name, source) => {
    const scanned = name === "live-registration.test.ts" ? source.split(allowed).join("") : source;
    return /["'][^"']*vendor\/engram-live/.test(scanned) || /from\s+["'][^"']*engram\/engram-live/.test(scanned);
  };
  assert.equal(isOffender("live-registration.test.ts", allowed), false);
  assert.equal(isOffender("live-registration.test.ts", `import { x } from "../vendor/engram-live/retention.js";`), true);
  assert.equal(isOffender("live-registration.test.ts", `import { x } from "../vendor/engram-live/contracts.js";`), true);
  assert.equal(isOffender("other.ts", allowed), true);
  assert.equal(isOffender("live-registration.test.ts", `import { x } from "../engram/engram-live/contracts.js";`), true);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = new URL(entry.name + (entry.isDirectory() ? "/" : ""), dir);
      if (entry.isDirectory()) walk(child);
      else if (/\.(ts|js)$/.test(entry.name) && isOffender(entry.name, readFileSync(child, "utf8"))) offenders.push(entry.name);
    }
  };
  walk(new URL("../../h2a-runtime/src/", import.meta.url));
  assert.deepEqual(offenders, []);
});
