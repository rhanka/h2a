/**
 * The workstation keeps Node 22 for the h2a CLIs, and cluster-mesh asks for Node 24.15+ only
 * for SQLite. So the CLIs should not load `node:sqlite`: SQLite work belongs to the mesh service.
 *
 * Some paths of the published cluster-mesh still load it, all through the root barrel. They are
 * named below. A new path fails this test, and so does an entry that is no longer needed.
 * Limit: an import whose specifier is computed at run time is not visible in the import graph.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const mesh = "node_modules/@sentropic/cluster-mesh/dist/";
const local = `${mesh}workstation/local/h2a/`;
const barrel = `${mesh}index.js`;
const owned = (file) => file.startsWith("packages/") || file.startsWith(local);

/** h2a module -> how it reaches the root barrel, the only door to node:sqlite. */
const KNOWN_DOORS = {
  [`${local}registry/sentropic-daemon.js`]: "import-statement", // registry-bridge preflight, and the central's first routed tool
  [`${local}runtime/cluster-mesh-messaging.js`]: "dynamic-import", // --backend cluster-mesh
  [`${local}runtime/drive/cluster-mesh-outer.js`]: "import-statement", // exported library function
  "packages/h2a-runtime/dist/gateway-host/host.js": "import-statement", // gateway process, started with the PATH's node
  "packages/h2a-runtime/dist/lane-store.js": "dynamic-import", // managed lane launch
  "packages/h2a-runtime/dist/mesh-consumer-origin.js": "dynamic-import", // session relay probe
  "packages/h2a/dist/memory/host-adapter.js": "dynamic-import", // configured memory provider
};
/** Modules that take node:sqlite without an import: the Antigravity transcript reader, read only. */
const KNOWN_BUILTIN_READERS = ["packages/h2a-runtime/dist/native-terminal/agy-transcript.js"];
/**
 * cluster-mesh 0.61.0 only: its Remote runner imports the whole local CLI, which loads the memory host
 * on demand. The runner itself loads no SQLite. This one import is not followed to the SQLite engine.
 * A later version splits that module: remove the exception then.
 */
const ON_DEMAND_EXCEPTION = { version: "0.61.0", from: `${mesh}workstation/local/cli.js`, to: `${mesh}memory-host/cli.js` };

const isExcepted = (file, { path, kind }) =>
  file === ON_DEMAND_EXCEPTION.from && path === ON_DEMAND_EXCEPTION.to && kind === "dynamic-import";

/** The files the entry points reach without the excepted import. */
function reachedFiles(inputs, entryPoints) {
  const seen = new Set(entryPoints);
  for (const file of seen) {
    for (const edge of inputs[file]?.imports ?? []) if (!isExcepted(file, edge)) seen.add(edge.path);
  }
  return seen;
}

async function importGraph(extra = "") {
  const entryPoints = globSync(["packages/{h2a,h2a-runtime,h2a-cli}/dist/**/*.js", `${local}**/*.js`], { cwd: repo })
    .filter((file) => !file.endsWith(".test.js"));
  for (const entry of ["packages/h2a/dist/bin.js", "packages/h2a-runtime/dist/index.js", "packages/h2a-cli/dist/bin.js", `${local}registry/cli-registry.js`]) {
    assert.ok(entryPoints.includes(entry), `${entry} must be analysed`);
  }
  const { metafile } = await build({
    absWorkingDir: repo, entryPoints, bundle: true, splitting: true, format: "esm", platform: "node",
    outdir: "tmp/unused", write: false, metafile: true, logLevel: "silent", loader: { ".node": "empty", ".wasm": "empty" },
    ...(extra ? { entryPoints: undefined, stdin: { contents: extra, resolveDir: join(repo, "packages/h2a/dist"), sourcefile: "injected.js" } } : {})
  });
  const importers = new Map();
  for (const [file, { imports }] of Object.entries(metafile.inputs)) {
    for (const { path, kind } of imports) importers.set(path, [...(importers.get(path) ?? []), { file, kind }]);
  }
  // Modules whose evaluation alone loads node:sqlite.
  const eager = new Set(["node:sqlite", "sqlite"]);
  for (const target of eager) {
    for (const { file, kind } of importers.get(target) ?? []) if (kind !== "dynamic-import") eager.add(file);
  }
  const doors = [];
  for (const target of eager) {
    if (owned(target)) continue;
    for (const { file, kind } of importers.get(target) ?? []) if (owned(file)) doors.push({ file, kind, target });
  }
  return { files: Object.keys(metafile.inputs), eager, doors, inputs: metafile.inputs, entryPoints };
}

test("h2a reaches node:sqlite only through the named doors", async () => {
  const { files, eager, doors, inputs, entryPoints } = await importGraph();
  const { version } = JSON.parse(readFileSync(join(repo, "node_modules/@sentropic/cluster-mesh/package.json"), "utf8"));
  assert.equal(version, ON_DEMAND_EXCEPTION.version, "the memory host exception is for one cluster-mesh version only: remove it");
  assert.ok(inputs[ON_DEMAND_EXCEPTION.from]?.imports.some((edge) => isExcepted(ON_DEMAND_EXCEPTION.from, edge)),
    "the memory host exception is no longer needed");
  const reached = reachedFiles(inputs, entryPoints);
  assert.deepEqual(doors.filter(({ target }) => target !== barrel), [], "no h2a module may import a SQLite module directly");
  assert.deepEqual(Object.fromEntries(doors.map(({ file, kind }) => [file, kind]).sort()), KNOWN_DOORS);
  // A static import of a door would load node:sqlite in every command that uses the importer.
  assert.deepEqual([...eager].filter(owned).sort(),
    Object.keys(KNOWN_DOORS).filter((file) => KNOWN_DOORS[file] === "import-statement").sort());
  assert.deepEqual(files.filter((file) => file.startsWith(`${mesh}session-archive/`) ||
    (file === `${mesh}engram-memory/sqlite.js` && reached.has(file))), [],
    "the session archive and the SQLite memory engine belong to the mesh service");
  assert.deepEqual(files.filter((file) => owned(file) && /getBuiltinModule\(\s*["'](?:node:)?sqlite["']/.test(readFileSync(join(repo, file), "utf8"))),
    KNOWN_BUILTIN_READERS);
});

test("the graph check sees a new SQLite path", async () => {
  for (const specifier of ["node:sqlite", "@sentropic/cluster-mesh/storage/sqlite", "@sentropic/cluster-mesh/session-archive", "@sentropic/cluster-mesh"]) {
    for (const statement of [`import ${JSON.stringify(specifier)};`, `await import(${JSON.stringify(specifier)});`]) {
      const { doors } = await importGraph(statement);
      assert.ok(doors.some(({ file }) => file === "packages/h2a/dist/injected.js"), statement);
    }
  }
});

test("everyday commands do not load node:sqlite", { timeout: 120_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name) => { const path = join(dir, name); mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
  const preload = fileURLToPath(new URL("./helpers/sqlite-load-trace.cjs", import.meta.url));
  const bin = join(repo, "packages/h2a/dist/bin.js");
  const run = (name, args) => {
    const trace = join(dir, `${name}.trace`);
    const child = spawnSync(process.execPath, args, {
      cwd: repo, encoding: "utf8", input: "", timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: at("home"), REMOTE_CLI_CONFIG_HOME: at("home"), TMPDIR: at("temp"), XDG_RUNTIME_DIR: at("run"),
        H2A_ROOT: at("store"), H2A_MCP_CENTRAL: "0", H2A_TEST_SQLITE_TRACE: trace, NODE_OPTIONS: `--require=${preload}` }
    });
    assert.equal(child.status, 0, `${name}: ${child.stderr}`);
    const lines = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(lines.some(({ event }) => event === "start"), `${name}: the tracer must run`);
    return lines.filter(({ event }) => event !== "start").map(({ event }) => event);
  };
  // The tracer must see a load, an opened database and a builtin lookup before a silence means anything.
  assert.deepEqual(run("control-barrel", ["--input-type=module", "-e", `await import("@sentropic/cluster-mesh")`]).slice(0, 1), ["sqlite"]);
  assert.deepEqual(run("control-open", ["--input-type=module", "-e", `import { DatabaseSync } from "node:sqlite"; new DatabaseSync(":memory:").close()`]), ["sqlite", "open"]);
  assert.deepEqual(run("control-builtin", ["-e", `new (process.getBuiltinModule("node:sqlite").DatabaseSync)(":memory:").close()`]), ["sqlite", "open"]);
  for (const args of [["--version"], ["--help"], ["status"], ["sessions"], ["ls"], ["mcp-serve"]]) {
    assert.deepEqual(run(args[0].replaceAll("-", ""), [bin, ...args]), [], `h2a ${args[0]} must not load node:sqlite`);
  }
});
