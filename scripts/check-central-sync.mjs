#!/usr/bin/env node
// MR-10 (MCP Reliability v1.1, INV-5): static guard against synchronous calls
// on the central's event loop. Scope and additions A1-A4 are ruled by the
// MR-10 scope ruling of 2026-12-19 (architect, lane mcp-rel; recorded in
// tmp/h-cond/mcp-reliability/MR10-SCOPE-RULING.md), which accepts the reduced
// scope as the first MR-10 increment and closes the builder's "owner
// arbitrage" request: no owner decision is needed. Plan r2 row MR-10: "no
// *Sync, spawnSync, Atomics.wait reachable from central handlers or timers;
// audited allow-list". Scope: the central's own event-loop files plus, per
// ruling A3, every runtime/mcp-central*.ts module imported directly by a scope
// file (SCOPE_FILES). A literal transitive import-closure scan reaches ~1,175
// sync sites in 92 files (measured on the MR-10 base): unreviewable and over
// the 120-line budget, so store/lock primitives reached from handlers
// (store.ts, mutation.js, locks.ts) stay out of the literal scan; they are
// bounded by centralEventLoopMaxSyncWaitMs=25 and targeted by MR-13 and
// MR-23..MR-27b. The rest of the row's "reachable" closure is MR-10c (closure
// ratchet) and MR-10d (audit batches); transitive stalls are attributed at
// runtime by MR-10b (sections > 50 ms). A site is a call whose callee base
// name ends with "Sync", plus Atomics.wait (also via element access with a
// string literal and globalThis.Atomics.wait, ruling A2). Anything not on the
// audited allow-list (docs/contracts/central-sync-allowlist.json, ruling A4)
// fails; a stale entry fails too. Usage: node scripts/check-central-sync.mjs [repoRoot]
import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { movedPath } from "./moved-source.mjs";

export const SCOPE_FILES = [
  "runtime/mcp-central.ts", "runtime/mcp-central-attachment.ts",
  "runtime/mcp/server.ts", "runtime/mcp/handlers.ts", "runtime/mcp/stdio.ts",
  "runtime/mcp/index.ts", "runtime/mcp/tools.ts", "runtime/mcp/sessions.ts",
  "runtime/mcp/notifications.ts",
  // Ruling A3 (review MINOR-9, first part): every runtime/mcp-central*.ts
  // module imported directly by a scope file. The runtime/mcp/* helpers named
  // in MINOR-9 go to MR-10c/MR-10d.
  "runtime/mcp-central-policy.ts", "runtime/mcp-central-context.ts",
  "runtime/mcp-central-discovery.ts", "runtime/mcp-central-operator.ts"
];

// Audited allow-list (ruling A4): the entries live in
// docs/contracts/central-sync-allowlist.json, one entry per site as
// { count, reason } — docs is excluded from the production-line budget, same
// precedent as MR-22's writer-inventory.json. Key: "<file>:<line> <callee>".
// count is the audited occurrence count on the site (ruling A1, review
// BLOCKING-2), default 1: more call sites than the count is a finding, fewer
// is a stale finding, so a site that shrinks or moves is re-audited in the
// same PR. A site with no entry fails until audited.
const entryCount = (entry) => (typeof entry === "object" && entry !== null ? entry.count ?? 1 : 1);

// The audited allow-list for a repo root, read from the contract file.
export function loadAllowlist(root) {
  const contract = JSON.parse(readFileSync(join(root, "docs/contracts/central-sync-allowlist.json"), "utf8"));
  return contract.entries;
}

const SYNC_NAME = /Sync$/;
export function scanFile(path, sourceLine = (line) => line) {
  const text = readFileSync(path, "utf8");
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const sites = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      let name = null;
      if (ts.isIdentifier(expr)) name = expr.text;
      else if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) {
        // Property access, or element access with a string literal:
        // fs["readFileSync"], Atomics["wait"] (ruling A2, review MINOR-5). A
        // non-literal index is not statically resolvable and stays out of
        // scope. Atomics.wait is banned, directly or through globalThis; any
        // other .wait() (the async gate's gate.wait) is not a sync call.
        const member = ts.isPropertyAccessExpression(expr) ? expr.name.text : expr.argumentExpression.text;
        const receiver = ts.isIdentifier(expr.expression) ? expr.expression.text
          : ts.isPropertyAccessExpression(expr.expression) && ts.isIdentifier(expr.expression.expression)
            && expr.expression.expression.text === "globalThis" ? expr.expression.name.text : null;
        name = member === "wait" && receiver === "Atomics" ? "Atomics.wait" : member;
      }
      if (name && (SYNC_NAME.test(name) || name === "Atomics.wait")) {
        const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
        sites.push({ line: sourceLine(line, character) + 1, name });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return sites;
}
// The scope files moved to @sentropic/cluster-mesh, which publishes compiled
// modules. Sites are reported on the line of the TypeScript source, through the
// published source map: the allow-list keys stay source positions.
export function scanMoved(root, rel) {
  const path = movedPath(rel, root);
  const map = new SourceMap(JSON.parse(readFileSync(`${path}.map`, "utf8")));
  return scanFile(path, (line, column) => {
    const { originalLine } = map.findEntry(line, column);
    if (!Number.isInteger(originalLine)) throw new Error(`${path}:${line + 1}: no source position in the published map`);
    return originalLine;
  });
}
const key = (file, site) => `${file}:${site.line} ${site.name}`;

// Findings: sites beyond an entry's audited count, plus stale entries.
// Occurrences are counted per "<file>:<line> <callee>" key (ruling A1,
// review BLOCKING-2): an entry audits `count` calls on the site (default 1),
// so an extra sync call on an allow-listed line is reported instead of being
// masked by the first one, and fewer calls than the count is a stale finding.
export function findUnlisted(scanned, allowlist) {
  const findings = [];
  const occurrences = new Map();
  for (const [file, sites] of Object.entries(scanned)) {
    for (const site of sites) {
      const base = key(file, site);
      occurrences.set(base, (occurrences.get(base) ?? 0) + 1);
    }
  }
  for (const [base, n] of occurrences) {
    const count = base in allowlist ? entryCount(allowlist[base]) : 0;
    if (n > count) findings.push(`${base} has ${n} call sites but the allow-list audits ${count} (MR-10)`);
  }
  for (const [base, entry] of Object.entries(allowlist)) {
    const n = occurrences.get(base) ?? 0;
    if (n < entryCount(entry)) findings.push(`${base} is on the allow-list but has ${n} call site(s) left, audited count ${entryCount(entry)} (stale entry)`);
  }
  return findings;
}

// Scans the scope files installed under <root>/node_modules against the audited
// allow-list. Returns { unlisted, listed } where listed counts matched sites.
export function checkRepo(root, allowlist = loadAllowlist(root)) {
  const scanned = {};
  for (const rel of SCOPE_FILES) {
    const sites = scanMoved(root, rel);
    if (sites.length) scanned[rel] = sites;
  }
  const unlisted = findUnlisted(scanned, allowlist);
  let listed = 0;
  const occurrences = new Map();
  for (const [file, sites] of Object.entries(scanned)) {
    for (const site of sites) {
      const base = key(file, site);
      const n = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, n);
      if (base in allowlist && n <= entryCount(allowlist[base])) listed++;
    }
  }
  return { unlisted, listed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
  const { unlisted, listed } = checkRepo(root);
  for (const f of unlisted) console.error("FAIL", f);
  console.log(`central-sync-guard: ${listed} allow-listed sync sites, ${unlisted.length} findings`);
  process.exit(unlisted.length ? 1 : 0);
}
