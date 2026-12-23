// MR-00 (MCP Reliability v1): static scan of the MCP-boundary refusal sites
// against the error-code registry of docs/contracts/mcp-reliability-v1.md.
//
// The registry is the machine-readable JSON block between the
// `mcp-boundary-error-registry` markers of the contract. A boundary site is a
// call to the declared refusal function inside the declared host-facing entry
// point. Each site's code argument is resolved statically:
//   - a string literal is a code;
//   - `x ?? "literal"` contributes the literal and resolves `x`;
//   - any other expression (`errorCode`, `bounds.code`, `(error as ...).code`)
//     must be declared in `dynamicSources` with the producers that feed it.
// An expression the scan cannot resolve fails the test: the scan fails closed.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { movedPath } from "../../../scripts/moved-source.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const CONTRACT = "docs/contracts/mcp-reliability-v1.md";
const BEGIN = "<!-- mcp-boundary-error-registry:begin -->";
const END = "<!-- mcp-boundary-error-registry:end -->";
// Fallback scope, used only while the contract (and so its declared scope)
// does not exist. It is the host-facing entry point named by the plan (C3).
const DEFAULT_BOUNDARY = [{ file: "packages/h2a/src/registry/cli-registry.ts", function: "cmdRegistryBridge", call: "refuse" }];

function contractText() {
  const path = join(root, CONTRACT);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function readRegistry() {
  const text = contractText();
  if (text === null) return null;
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  assert.ok(start >= 0 && end > start, `${CONTRACT}: registry markers ${BEGIN} ... ${END} are missing`);
  const fenced = text.slice(start + BEGIN.length, end).match(/```json\n([\s\S]*?)\n```/);
  assert.ok(fenced, `${CONTRACT}: the registry block holds no fenced json`);
  const registry = JSON.parse(fenced[1]);
  assert.equal(registry.schemaVersion, 1, "registry schemaVersion must be 1");
  assert.ok(Array.isArray(registry.boundarySites) && registry.boundarySites.length > 0, "registry declares no boundarySites");
  assert.ok(Array.isArray(registry.dynamicSources), "registry dynamicSources must be an array");
  assert.ok(Array.isArray(registry.codes), "registry codes must be an array");
  return registry;
}

const sourceCache = new Map();
// The contract names files by their path under packages/h2a/src. Those that moved
// to cluster-mesh are read from the installed package: the compiled module, or
// its declaration when the producer is a type (types are erased from the module).
function sourcePath(file, types) {
  const local = join(root, file);
  const moved = file.match(/^packages\/h2a\/src\/((?:registry|runtime)\/.+)$/);
  if (existsSync(local) || !moved) return local;
  const installed = movedPath(moved[1]);
  return types ? installed.replace(/\.js$/, ".d.ts") : installed;
}

function parse(file, types = false) {
  const path = sourcePath(file, types);
  if (!sourceCache.has(path)) {
    const text = readFileSync(path, "utf8");
    const kind = /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    sourceCache.set(path, ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind));
  }
  return sourceCache.get(path);
}

function findFunction(sourceFile, name) {
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) found = node.initializer;
    else ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function scope(file, fn) {
  const sourceFile = parse(file);
  if (!fn) return sourceFile;
  const node = findFunction(sourceFile, fn);
  assert.ok(node, `${file}: function ${fn} not found; the declared scope no longer exists`);
  return node;
}

function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isTypeAssertionExpression(node) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node))) {
    node = node.expression;
  }
  return node;
}

function expressionKey(node) {
  node = unwrap(node);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) {
    const base = expressionKey(node.expression);
    return base === null ? null : `${base}.${node.name.text}`;
  }
  return null;
}

// Resolve one code argument into literal codes, dynamic keys and unresolved text.
function classify(node, out) {
  node = unwrap(node);
  if (ts.isStringLiteralLike(node)) out.literals.add(node.text);
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    classify(node.left, out);
    classify(node.right, out);
  } else {
    const key = expressionKey(node);
    if (key === null) out.unresolved.push(node.getText());
    else out.dynamic.add(key);
  }
  return out;
}

function boundarySites(boundary) {
  const sites = [];
  for (const site of boundary) {
    const fnNode = scope(site.file, site.function);
    const sourceFile = parse(site.file);
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === site.call) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const where = `${site.file}:${line}`;
        assert.ok(node.arguments.length > 0, `${where}: ${site.call}() without a code argument`);
        sites.push({ where, ...classify(node.arguments[0], { literals: new Set(), dynamic: new Set(), unresolved: [] }) });
      }
      ts.forEachChild(node, visit);
    };
    visit(fnNode);
  }
  return sites;
}

// String literal members of a type alias union.
function typeUnionCodes(producer) {
  const sourceFile = parse(producer.file, true);
  let alias = null;
  ts.forEachChild(sourceFile, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === producer.name) alias = node;
  });
  assert.ok(alias, `${producer.file}: type ${producer.name} not found`);
  const codes = new Set();
  const visit = (node) => {
    if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) codes.add(node.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(alias.type);
  return codes;
}

function propertyName(property) {
  const name = property.name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? name.text : null;
}

// `code: "x"` properties of object literals, plus the first literal argument
// of the declared throw helpers. `whereProperty` keeps only objects that also
// carry that literal property (for example status: "refuse").
function codeLiterals(producer) {
  const node = scope(producer.file, producer.function);
  const throwers = new Set(producer.throwers ?? []);
  const codes = new Set();
  const visit = (current) => {
    if (ts.isObjectLiteralExpression(current)) {
      const props = current.properties.filter(ts.isPropertyAssignment);
      const code = props.find((property) => propertyName(property) === "code");
      const keep = !producer.whereProperty || props.some((property) =>
        propertyName(property) === producer.whereProperty.name
        && ts.isStringLiteralLike(unwrap(property.initializer))
        && unwrap(property.initializer).text === producer.whereProperty.value);
      if (code && keep && ts.isStringLiteralLike(unwrap(code.initializer))) codes.add(unwrap(code.initializer).text);
    }
    if ((ts.isCallExpression(current) || ts.isNewExpression(current)) && !producer.whereProperty
      && ts.isIdentifier(current.expression) && throwers.has(current.expression.text)) {
      const first = current.arguments?.[0];
      if (first && ts.isStringLiteralLike(unwrap(first))) codes.add(unwrap(first).text);
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return codes;
}

function producerCodes(producer) {
  if (producer.kind === "type-union") return typeUnionCodes(producer);
  if (producer.kind === "code-literals") return codeLiterals(producer);
  assert.fail(`unknown producer kind ${producer.kind}`);
}

// Every code reachable at the boundary, with the sites that reach it.
function reachableCodes(registry) {
  const boundary = registry?.boundarySites ?? DEFAULT_BOUNDARY;
  const sources = new Map((registry?.dynamicSources ?? []).map((source) => [source.expression, source]));
  const sites = boundarySites(boundary);
  const reach = new Map();
  const unresolved = [];
  const add = (code, where) => {
    if (!reach.has(code)) reach.set(code, new Set());
    reach.get(code).add(where);
  };
  for (const site of sites) {
    for (const code of site.literals) add(code, site.where);
    for (const text of site.unresolved) unresolved.push(`${site.where}: ${text}`);
    for (const key of site.dynamic) {
      const source = sources.get(key);
      if (!source) { unresolved.push(`${site.where}: ${key} (no dynamicSources entry)`); continue; }
      for (const producer of source.producers) for (const code of producerCodes(producer)) add(code, `${site.where} via ${key}`);
    }
  }
  return { sites, reach, unresolved };
}

test("every MCP-boundary refusal code is registered in the reliability contract", () => {
  const registry = readRegistry();
  const { sites, reach, unresolved } = reachableCodes(registry);
  assert.ok(sites.length > 0, "the boundary scan found no refusal site; the declared scope is stale");
  const active = new Set((registry?.codes ?? []).filter((entry) => entry.status === "active").map((entry) => entry.code));
  const absent = [...reach.keys()].filter((code) => !active.has(code)).sort();
  const detail = absent.map((code) => `  ${code} <- ${[...reach.get(code)][0]}`).join("\n");
  assert.deepEqual({ absent, unresolved }, { absent: [], unresolved: [] },
    `${registry ? "" : `${CONTRACT} does not exist. `}MCP-boundary codes absent from the registry (status active):\n${detail}\n`
    + `boundary code expressions with no declared producer:\n  ${unresolved.join("\n  ")}`);
});

test("every active registry code is reachable from a boundary site and every entry is complete", () => {
  const registry = readRegistry();
  assert.ok(registry, `${CONTRACT} does not exist`);
  const { reach } = reachableCodes(registry);
  const seen = new Set();
  for (const entry of registry.codes) {
    assert.match(entry.code, /^[a-z][a-z0-9_]*(?::<code>)?$/, `registry code ${JSON.stringify(entry.code)} is not snake_case`);
    assert.ok(!seen.has(entry.code), `duplicate registry code ${entry.code}`);
    seen.add(entry.code);
    assert.ok(["active", "planned"].includes(entry.status), `${entry.code}: status must be active or planned`);
    for (const field of ["meaning", "today", "target"]) {
      assert.ok(typeof entry[field] === "string" && entry[field].trim(), `${entry.code}: ${field} is required`);
    }
    assert.ok(Array.isArray(entry.invariants) && entry.invariants.every((id) => /^INV-(?:[1-9]|1[0-7])$/.test(id)),
      `${entry.code}: invariants must list INV-1..INV-17 ids`);
    if (entry.status === "planned") assert.match(entry.increment ?? "", /^MR-\d{2}[a-z]?$/, `${entry.code}: a planned code names its increment`);
  }
  const stale = registry.codes.filter((entry) => entry.status === "active" && !reach.has(entry.code)).map((entry) => entry.code);
  assert.deepEqual(stale, [], `active registry codes no boundary site can emit (mark them planned or remove them): ${stale.join(", ")}`);
  for (const source of registry.dynamicSources) {
    assert.ok(Array.isArray(source.producers) && source.producers.length > 0, `${source.expression}: no producer`);
    if (source.openSet) assert.ok(typeof source.gap === "string" && source.gap.trim(), `${source.expression}: an open-set source states its gap`);
  }
});

test("the contract declares INV-1..INV-17, A1..A15, the recorded owner decisions and the required sections", () => {
  const text = contractText();
  assert.ok(text !== null, `${CONTRACT} does not exist`);
  for (let i = 1; i <= 17; i++) assert.match(text, new RegExp(`^\\| INV-${i} \\|`, "m"), `INV-${i} row missing`);
  for (let i = 1; i <= 15; i++) assert.match(text, new RegExp(`^\\| A${i} \\|`, "m"), `A${i} row missing`);
  for (const i of [1, 2, 3, 4, 6, 7, 8, 9]) assert.match(text, new RegExp(`Owner decision D${i}\\b`), `D${i} is not recorded as an owner decision`);
  assert.match(text, /D5[^\n]*applied by default/i, "D5 is not recorded as applied by default");
  assert.doesNotMatch(text, /pending owner decision/i, "a clause still waits for an owner decision");
  for (const heading of ["Host model", "Invariants", "Acceptance criteria", "MCP-boundary error-code registry", "Delivery-state enum", "Compatibility window", "Tool admission"]) {
    assert.match(text, new RegExp(`^## \\d+\\. ${heading}`, "m"), `section "${heading}" missing`);
  }
});
