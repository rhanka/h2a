#!/usr/bin/env node
// MR-10 (MCP Reliability v1.1, INV-5): static guard against synchronous calls
// on the central's event loop. Plan r2 row MR-10: "no *Sync, spawnSync,
// Atomics.wait reachable from central handlers or timers; audited allow-list".
// Scope: the central's own event-loop files (SCOPE_FILES). A literal transitive
// import-closure scan reaches ~1,175 sync sites in 92 files (measured on the
// MR-10 base): unreviewable and over the 120-line budget, so store/lock
// primitives reached from handlers (store.ts, mutation.js, locks.ts) stay out
// of the literal scan; they are bounded by centralEventLoopMaxSyncWaitMs=25
// and targeted by MR-13 and MR-23..MR-27b. Transitive stalls are attributed at
// runtime by MR-10b (sections > 50 ms). A site is a call whose callee base name
// ends with "Sync", plus Atomics.wait. Anything not on ALLOWLIST fails; a stale
// entry fails too. Usage: node scripts/check-central-sync.mjs [repoRoot]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

// Audited allow-list, measured on the MR-10 base (2026-12-20). Key:
// "<file>:<line> <callee>"; a new site or a moved line fails until audited.
// Each entry carries the audited occurrence count for the site (ruling A1,
// review BLOCKING-2): an entry is { count, reason } or a bare reason string,
// which means count 1. More call sites than the count is a finding; fewer is
// a stale finding, so a site that shrinks must be re-audited in the same PR.
const entryCount = (entry) => (typeof entry === "object" && entry !== null ? entry.count ?? 1 : 1);
export const ALLOWLIST = {
  // mcp-central.ts — boot/serve paths, run once at startup or per attach.
  "runtime/mcp-central.ts:901 statSync": "attachment request: validates the x-h2a-workspace header is an existing directory, once per attach",
  "runtime/mcp-central.ts:902 realpathSync": "attachment request: canonicalises the workspace path, once per attach",
  "runtime/mcp-central.ts:1199 existsSync": "central boot: refuses to start when the runtime base is absent",
  "runtime/mcp-central.ts:1203 existsSync": "central boot: reads the marker observation only when the marker exists",
  "runtime/mcp-central.ts:1314 unlinkSync": "central boot: clears a stale standby record, best effort",
  "runtime/mcp-central.ts:1537 realpathSync": { count: 2, reason: "central boot: drift check compares planned and installed entrypoints; 2 realpathSync calls on this line (manifest path comparison), 1 more on 1538" },
  "runtime/mcp-central.ts:1538 realpathSync": "central boot: drift check, manifest file comparison",
  "runtime/mcp-central.ts:1604 mkdirSync": "central boot: creates the state directory 0700 before durable marker publication",
  // mcp/server.ts — h2a_run trust preflight.
  "runtime/mcp/server.ts:444 checkProfileTrustPreflightSync": "h2a_run handler: synchronous trust preflight (policy + grant ledger reads); bounded sync on the handler path, targeted for async conversion by MR-23..MR-27b",
  // mcp/handlers.ts — claim journal under the writer mutation.
  "runtime/mcp/handlers.ts:1405 withLockSync": "claim tool: registry/.lock advisory lock inside withWriterMutation; bounded by the 25 ms cap, targeted by MR-23..MR-27b",
  // mcp/stdio.ts — on the central loop for in-process context attachments.
  "runtime/mcp/stdio.ts:279 spawnSync": "tmux session lookup for the sidecar, timeout 250 ms, once per serve start",
  "runtime/mcp/stdio.ts:292 spawnSync": "tmux owner option write, timeout 250 ms, once per serve start",
  "runtime/mcp/stdio.ts:384 writeFileSync": "readiness ACK: writes the temp file then hard-links it (atomic publish), once per serve start",
  "runtime/mcp/stdio.ts:397 linkSync": "readiness ACK: atomic hard-link publish, once per serve start",
  "runtime/mcp/stdio.ts:400 unlinkSync": "readiness ACK: best-effort temp cleanup, once per serve start",
  "runtime/mcp/stdio.ts:1148 readFileSync": "cluster-mesh activation: reads the identity signing key once per activation",
  "runtime/mcp/stdio.ts:1168 readFileSync": "activation fallback: reads the identity signing key when not prepared",
  "runtime/mcp/stdio.ts:1248 readFileSync": "activation fallback, second site: reads the identity signing key when not prepared",
  // mcp-central-policy.ts — attachment admission and central settings reads.
  "runtime/mcp-central-policy.ts:86 existsSync": "attachment admission: checks the operator pause record exists before reading it, once per attach diagnosis",
  "runtime/mcp-central-policy.ts:92 readFileSync": "attachment admission: fallback parse of the pause record when the state reader fails, once per attach diagnosis",
  "runtime/mcp-central-policy.ts:171 existsSync": "centralConfigPath: picks the h2a config directory when it exists, once per settings read",
  "runtime/mcp-central-policy.ts:193 readFileSync": "centralSettings: reads the central config file once per settings read (boot and routing decisions)",
  "runtime/mcp-central-policy.ts:209 readFileSync": "readCentralMemoryConfig: reads the central config file once per memory-config check",
  // mcp-central-context.ts — attachment context capture reads /proc.
  "runtime/mcp-central-context.ts:38 readFileSync": "attachment context: reads the parent process cmdline from /proc once per attach",
  "runtime/mcp-central-context.ts:44 readFileSync": "attachment context: reads own cgroup from /proc once per attach",
  // mcp-central-discovery.ts — marker rendezvous validation.
  "runtime/mcp-central-discovery.ts:187 lstatSync": "readCentralClientMarker: validates the runtime base directory ownership and mode, once per marker read",
  "runtime/mcp-central-discovery.ts:189 lstatSync": "readCentralClientMarker: validates the marker parent directory ownership and mode, once per marker read",
  "runtime/mcp-central-discovery.ts:192 lstatSync": "readCentralClientMarker: validates the marker file ownership and mode, once per marker read",
  "runtime/mcp-central-discovery.ts:198 readFileSync": "readCentralClientMarker: reads the marker token from the private rendezvous file, once per marker read",
  // mcp-central-operator.ts — operator stop/compact/residue paths.
  "runtime/mcp-central-operator.ts:23 mkdirSync": "operator stop: creates the state directory 0700 before writing the pause record, once per stop",
  "runtime/mcp-central-operator.ts:120 existsSync": "central compact: checks the state directory exists before restoring, once per compact",
  "runtime/mcp-central-operator.ts:188 mkdirSync": "central compact: creates the canonical root 0700 before establishing writer control, once per compact",
  "runtime/mcp-central-operator.ts:237 spawnSync": "residue report: git ls-files per candidate entry to tell tracked from untracked, once per candidate host config (operator CLI path, not a central handler)",
  "runtime/mcp-central-operator.ts:251 existsSync": "residue report: checks a candidate host config exists before reading it, once per candidate",
  "runtime/mcp-central-operator.ts:251 lstatSync": "residue report: confirms the candidate is a regular file, once per candidate",
  "runtime/mcp-central-operator.ts:251 readFileSync": "residue report: reads the candidate host config to detect the mcp-central-connect entry, once per candidate",
  "runtime/mcp-central-operator.ts:258 readFileSync": "residue report repair: re-reads the candidate config to preserve a prior automatic opt-in, once per repaired candidate",
  "runtime/mcp-central-operator.ts:279 existsSync": "residue report: checks the repo-store sentinel files exist, once per sentinel path"
};

const SYNC_NAME = /Sync$/;
export function scanFile(path) {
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
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        sites.push({ line: line + 1, name });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return sites;
}
const key = (file, site) => `${file}:${site.line} ${site.name}`;

// The audited allow-list for a repo root. Today the entries live inline in
// ALLOWLIST; ruling A4 moves them to docs/contracts/central-sync-allowlist.json
// (docs is excluded from the production-line budget, like MR-22's
// writer-inventory.json). Callers go through this loader, not the constant.
export function loadAllowlist(root) {
  return ALLOWLIST;
}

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

// Scans the scope files under <root>/packages/h2a/src against ALLOWLIST.
// Returns { unlisted, listed } where listed counts matched sites.
export function checkRepo(root, allowlist = loadAllowlist(root)) {
  const scanned = {};
  for (const rel of SCOPE_FILES) {
    const sites = scanFile(join(root, "packages/h2a/src", rel));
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

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
  const { unlisted, listed } = checkRepo(root);
  for (const f of unlisted) console.error("FAIL", f);
  console.log(`central-sync-guard: ${listed} allow-listed sync sites, ${unlisted.length} findings`);
  process.exit(unlisted.length ? 1 : 0);
}
