import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadH2aRuntime } from "@sentropic/cluster-mesh/workstation/local/h2a";
import { readMoved } from "../../../scripts/moved-source.mjs";

// P5: h2a délègue les verbes remote à @sentropic/h2a-runtime en LAZY (import dynamique).
const ROOT = process.cwd();
const BIN = join(ROOT, "packages/h2a/dist/bin.js");

test("RÈGLE D'OR: @sentropic/h2a ne dépend PAS (dur) de remote-runtime/node-pty/aws-sdk", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "packages/h2a/package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies || {});
  for (const forbidden of [
    "@sentropic/h2a-runtime",
    "node-pty",
    "@aws-sdk/client-s3",
    "aws-sdk",
    "@kubernetes/client-node"
  ]) {
    assert.ok(
      !deps.includes(forbidden),
      `h2a ne doit JAMAIS avoir ${forbidden} en dependencies (règle d'or)`
    );
  }
});

test("les verbes remote délèguent à @sentropic/h2a-runtime (lazy, monorepo)", () => {
  const res = spawnSync(process.execPath, [BIN, "workspace", "--help"], { encoding: "utf8" });
  const out = (res.stdout || "") + (res.stderr || "");
  assert.match(out, /remote workspace/, "h2a workspace doit déléguer au runtime remote");
  assert.doesNotMatch(out, /Unknown command|Run `h2a --help`/);
});

// ①-fondation loop : RISQUE n°1 du double-consensus = leak d'import runtime hors
// de l'adapter. Le noyau pur (decision.ts) et le shell (tick.ts) ne DOIVENT jamais
// référencer @sentropic/h2a-runtime ; seul adapters.ts y touche, en lazy.
// Ces modules sont dans @sentropic/cluster-mesh : adapters.ts passe par le seam
// injecté `loadH2aRuntime()`, et c'est cm-injections.ts (ici) qui fournit
// l'import dynamique du runtime.
const LAZY_SEAM = /await loadH2aRuntime\(\)/;
const SEAM_IMPORT = /import \{[^}]*\bloadH2aRuntime\b[^}]*\} from "(?:\.\.\/)+inject-ports\.js"/;

test("RÈGLE D'OR: cm-injections.ts fournit le runtime par import dynamique, jamais statique", () => {
  const injections = readFileSync(join(ROOT, "packages/h2a/src/cm-injections.ts"), "utf8");
  assert.match(injections, /registerH2aRuntimeLoader\(async \(\) => \(\{\s*\.\.\.\(await import\("@sentropic\/h2a-runtime"\)\)/);
  // `import type` est effacé à la compilation.
  assert.doesNotMatch(injections, /^import\s+(?!type\b)[^;]*from\s*["']@sentropic\/h2a-runtime["']/m);
});

test("cm-injections.ts lit le registre des sessions hors du thread principal", async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR, "registry-reader-"));
  try {
    const path = join(dir, "registry.json");
    const at = "2026-01-01T00:00:00.000Z";
    const row = { id: "s1", tool: "claude", kind: "local-native", cwd: dir, enrolledAt: at, lastSeenAt: at, source: "run" };
    writeFileSync(path, JSON.stringify({ entries: [row, { id: "illisible" }] }));
    const runtime = await loadH2aRuntime();
    const read = await runtime.readTempAuditRegistryAsync(path, new AbortController().signal);
    assert.deepEqual(read, { state: "ok", entries: [row], unreadable: [{ id: "illisible" }] });
    assert.deepEqual(read, runtime.readTempAuditRegistry(path), "même décodage que la lecture synchrone");
    assert.equal((await loadH2aRuntime()).readTempAuditRegistryAsync, runtime.readTempAuditRegistryAsync, "un seul lecteur par processus");
    await assert.rejects(runtime.readTempAuditRegistryAsync(path, AbortSignal.abort(new Error("stop"))), /stop/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RÈGLE D'OR loop: decision.ts/tick.ts sans import runtime ; seul adapters.ts (lazy)", () => {
  // Vrais imports (pas les mentions en commentaire) : `from "…"` ou `import("…")`.
  const staticImport = /import[^;]*from\s*["']@sentropic\/h2a-runtime["']/;
  const dynamicLiteral = /import\s*\(\s*["']@sentropic\/h2a-runtime["']\s*\)/;
  for (const f of ["decision.ts", "tick.ts", "execute.ts"]) {
    const src = readMoved(`runtime/loop/engine/${f}`);
    assert.doesNotMatch(src, staticImport, `${f}: aucun import statique du runtime (functional core / imperative shell)`);
    assert.doesNotMatch(src, dynamicLiteral, `${f}: aucun import dynamique littéral du runtime`);
  }
  const adapters = readMoved("runtime/loop/engine/adapters.ts");
  assert.match(adapters, SEAM_IMPORT, "adapters.ts est le seul point de contact runtime");
  assert.match(adapters, LAZY_SEAM, "adapters.ts charge le runtime en LAZY (seam injecté)");
  assert.doesNotMatch(adapters, staticImport);
  assert.doesNotMatch(adapters, dynamicLiteral);

  // The durable supervisor is a NEW entry into the engine — it must stay clean of
  // the heavy runtime too, or the published light @sentropic/h2a package breaks.
  const supervisor = readMoved("runtime/loop/supervisor.ts");
  assert.doesNotMatch(supervisor, staticImport, "supervisor.ts: aucun import statique du runtime");
  assert.doesNotMatch(supervisor, dynamicLiteral, "supervisor.ts: aucun import dynamique littéral du runtime");
});

test("RÈGLE D'OR canevas ③: seul canevas/adapter.ts touche le runtime (lazy)", () => {
  const staticImport = /import[^;]*from\s*["']@sentropic\/h2a-runtime["']/;
  const dynamicLiteral = /import\s*\(\s*["']@sentropic\/h2a-runtime["']\s*\)/;
  for (const f of ["aggregate.ts", "gather.ts", "app.ts", "serve.ts", "ui.ts", "reply.ts", "answer.ts"]) {
    const src = readMoved(`runtime/canevas/${f}`);
    assert.doesNotMatch(src, staticImport, `canevas/${f}: aucun import statique du runtime`);
    assert.doesNotMatch(src, dynamicLiteral, `canevas/${f}: aucun import dynamique littéral du runtime`);
  }
  const adapter = readMoved("runtime/canevas/adapter.ts");
  assert.match(adapter, SEAM_IMPORT);
  assert.match(adapter, LAZY_SEAM, "canevas/adapter.ts charge le runtime en LAZY");
  assert.doesNotMatch(adapter, staticImport);
  assert.doesNotMatch(adapter, dynamicLiteral);
});

// ①-fondation loop : le registre read-only `agents` (projectRemoteAgents) est exposé
// via h2a en LAZY. On teste par --help (aucun IO tmux/jobs) pour rester CI-robuste.
test("h2a agents délègue au registre read-only du runtime", () => {
  const res = spawnSync(process.execPath, [BIN, "agents", "--help"], { encoding: "utf8" });
  const out = (res.stdout || "") + (res.stderr || "");
  assert.match(
    out,
    /Project remote-visible agents|read-only/,
    "h2a agents doit déléguer au registre agents du runtime"
  );
  assert.doesNotMatch(out, /Unknown command|Run `h2a --help`/);
});

// Parité ② : un verbe remote NON explicitement listé (`jobs`) délègue maintenant
// au runtime via le FALLBACK (avant : "Unknown command: jobs").
test("parité: h2a <verbe remote non-natif> délègue au runtime (fallback)", () => {
  const res = spawnSync(process.execPath, [BIN, "jobs", "--help"], { encoding: "utf8" });
  const out = (res.stdout || "") + (res.stderr || "");
  assert.doesNotMatch(out, /Unknown command: jobs/, "jobs ne doit plus être 'Unknown command'");
  assert.match(out, /jobs|delegated|Usage|remote/i, "h2a jobs doit déléguer au runtime");
});
