#!/usr/bin/env node
/**
 * Big-bang P9 codemod: re-point every import of the moved h2a trees
 * (`packages/h2a/src/{runtime,registry}`, and their built `dist/` twins)
 * to the cluster-mesh subpath that now hosts the verbatim copy:
 * `@sentropic/cluster-mesh/workstation/local/h2a/<runtime|registry>/...`
 * (wildcard export -> `dist/workstation/local/h2a/*.js`, so the rewritten
 * specifier carries no `.js` extension).
 *
 * One documented exception: `runtime/scoped-temp` — the copied file is a
 * `.mjs` leaf, which the cluster-mesh wildcard export (`*.js`) cannot
 * serve. The byte-identical module is already exported by
 * `@sentropic/h2a-runtime/scoped-temp`, so those imports go there.
 *
 * `@sentropic/h2a` self-subpaths that pointed into the moved trees
 * (`./agy-claude`, `./registry/manifest`, `./registry/definitions`) are
 * rewritten to the same cluster-mesh targets.
 *
 * TODO(P9): development consumes cluster-mesh through a local `npm pack`
 * tarball of sentropic PR #1311 (`tmp/f5/sentropic-cluster-mesh-0.48.0.tgz`,
 * `file:` dependency). Switch the pin to the published version as soon
 * as #1311 ships, then mark the P9 PR ready.
 *
 * Usage:
 *   node scripts/codemod-thin-h2a-p9.mjs --dry-run   # report only
 *   node scripts/codemod-thin-h2a-p9.mjs             # apply
 *
 * Import/export/dynamic-import/require specifiers are rewritten everywhere.
 * In tests (and the generator scripts listed in PATH_REF_SCRIPTS), string
 * literals that name a moved *built* file (`packages/h2a/dist/{runtime,registry}`)
 * are re-pointed to the installed cluster-mesh dist by path: those are spawn or
 * `new URL()` targets, which must not depend on the package export map.
 * Source paths, packed-artifact layouts (mh-*, release-*, registry-packed-*)
 * and assertions are intentionally left for hand triage. Every rewritten cluster-mesh
 * target is checked against the installed
 * `node_modules/@sentropic/cluster-mesh/dist` when present.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CM_PREFIX = "@sentropic/cluster-mesh/workstation/local/h2a";
const CM_DIST = join(ROOT, "node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a");
const MOVED_SRC = ["packages/h2a/src/runtime/", "packages/h2a/src/registry/"];
const MOVED_DIST = ["packages/h2a/dist/runtime/", "packages/h2a/dist/registry/"];
const SCOPED_TEMP = "@sentropic/h2a-runtime/scoped-temp";
const SELF_SUBPATHS = new Map([
  ["@sentropic/h2a/agy-claude", `${CM_PREFIX}/runtime/agy-claude`],
  ["@sentropic/h2a/registry/manifest", `${CM_PREFIX}/registry/manifest`],
  ["@sentropic/h2a/registry/definitions", `${CM_PREFIX}/registry/definitions`],
]);
const EXT = /\.(?:ts|tsx|mts|js|mjs|cjs)$/;
const SPEC_RES = [
  /\b(?:import|export)\b[^;]*?\bfrom\s*(["'])([^"']+)\1/g,
  /\bimport\s*(["'])([^"']+)\1/g,
  /\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/g,
  /\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/g,
];
const PATH_REF_SCRIPTS = new Set(["scripts/check-mcp-schemas.mjs", "scripts/generate-registry-entries.mjs",
  "scripts/generate-plugin-declarations.mjs"]);
const PATH_REF_SKIP = /\/(?:mh-|release-|registry-packed-)/;
const PATH_REF_RE = /((?:\.\.\/)+dist\/|packages\/h2a\/dist\/)(runtime|registry)(?=\/)/g;

function rewritePathRefs(text, fileRel) {
  const inScope = PATH_REF_SCRIPTS.has(fileRel) || (fileRel.startsWith("packages/h2a/test/") && !PATH_REF_SKIP.test(fileRel));
  if (!inScope) return { text, n: 0 };
  let n = 0;
  const next = text.replace(PATH_REF_RE, (whole, base, tree) => {
    if (base.startsWith("../")) {
      if (resolve(ROOT, dirname(fileRel), base) !== join(ROOT, "packages/h2a/dist")) return whole;
      n++;
      return `${relative(resolve(ROOT, dirname(fileRel)), CM_DIST)}/${tree}`;
    }
    n++;
    return `${relative(ROOT, CM_DIST)}/${tree}`;
  });
  return { text: next, n };
}

const dryRun = process.argv.includes("--dry-run");

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (EXT.test(e.name)) out.push(p);
  }
}

function rewriteSpec(spec, fileRel) {
  if (SELF_SUBPATHS.has(spec)) return SELF_SUBPATHS.get(spec);
  if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
  const target = relative(ROOT, resolve(ROOT, dirname(fileRel), spec)).split("\\").join("/");
  const prefixes = [...MOVED_SRC, ...MOVED_DIST];
  if (!prefixes.some((p) => target.startsWith(p))) return null;
  const rel = target.replace(/^packages\/h2a\/(?:src|dist)\//, "").replace(/\.(?:d\.ts|ts|tsx|mts|js|mjs|cjs)$/, "");
  if (rel === "runtime/scoped-temp") return SCOPED_TEMP;
  return `${CM_PREFIX}/${rel}`;
}

const files = [];
for (const top of ["packages", "apps", "scripts"]) walk(join(ROOT, top), files);

let changedFiles = 0;
let rewrites = 0;
const missingTargets = new Map();
for (const file of files) {
  const fileRel = relative(ROOT, file);
  if (MOVED_SRC.some((p) => fileRel.startsWith(p))) continue;
  if (fileRel === "scripts/codemod-thin-h2a-p9.mjs") continue;
  const original = readFileSync(file, "utf8");
  let text = original;
  let fileRewrites = 0;
  for (const re of SPEC_RES) {
    text = text.replace(re, (whole, quote, spec) => {
      const next = rewriteSpec(spec, fileRel);
      if (!next || next === spec) return whole;
      fileRewrites++;
      if (next.startsWith(CM_PREFIX) && existsSync(CM_DIST)) {
        const distFile = join(CM_DIST, next.slice(CM_PREFIX.length + 1) + ".js");
        if (!existsSync(distFile)) missingTargets.set(next, (missingTargets.get(next) ?? 0) + 1);
      }
      return whole.replace(`${quote}${spec}${quote}`, `${quote}${next}${quote}`);
    });
  }
  const refs = rewritePathRefs(text, fileRel);
  text = refs.text;
  fileRewrites += refs.n;
  if (fileRewrites > 0) {
    changedFiles++;
    rewrites += fileRewrites;
    if (!dryRun) writeFileSync(file, text);
  }
}

console.log(`${dryRun ? "[dry-run] " : ""}rewrote ${rewrites} specifiers in ${changedFiles} files`);
if (missingTargets.size > 0) {
  console.log(`WARNING: ${missingTargets.size} rewritten targets missing from installed cluster-mesh dist:`);
  for (const [spec, n] of [...missingTargets].sort()) console.log(`  ${spec} (x${n})`);
  process.exitCode = 1;
}
