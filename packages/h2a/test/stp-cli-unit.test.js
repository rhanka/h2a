import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scopedMkdtemp } from "../../h2a-runtime/src/scoped-temp.mjs";

const cliManifestPath = fileURLToPath(new URL("../../cli/package.json", import.meta.url));
const cli = await import("../../cli/src/index.mjs");

function capture() {
  const out = [];
  const err = [];
  return {
    deps: { log: (line) => out.push(line), error: (line) => err.push(line) },
    out,
    err,
  };
}

test("manifest declares @sentropic/build-cli as a runtime dependency and Node >=22.15.0", () => {
  const manifest = JSON.parse(readFileSync(cliManifestPath, "utf8"));
  assert.equal(manifest.dependencies?.["@sentropic/build-cli"], "0.2.0");
  assert.equal(manifest.peerDependencies?.["@sentropic/build-cli"], undefined);
  assert.equal(manifest.engines?.node, ">=22.15.0");
});

test("COMMAND_INVENTORY keeps surface implemented and deprecated until stp git in CLI3/CLI4", () => {
  const surface = cli.COMMAND_INVENTORY.find((entry) => entry.name === "surface");
  assert.ok(surface, "surface must exist in COMMAND_INVENTORY");
  assert.equal(surface.status, "implemented");
  assert.equal(surface.origin, "0.5.0");
  assert.equal(surface.targetLot, "CLI1");
  assert.equal(surface.deprecated, true);
  assert.match(surface.reason, /deprecated/i);
  assert.match(surface.reason, /stp git/i);
  assert.match(surface.reason, /CLI3\/CLI4/);
});

test("separate entrypoint resolution treats missing transitive deps as loud failures", async () => {
  const reg = new cli.SubcommandRegistry();
  const errors = [];
  await assert.rejects(
    () => cli.loadFederatedSubcommands(reg, {
      error: (m) => errors.push(m),
      resolver: (spec) => {
        if (spec === "@sentropic/track/cli") return "file:///fake/node_modules/@sentropic/track/cli.mjs";
        throw Object.assign(new Error("not installed"), { code: "ERR_MODULE_NOT_FOUND" });
      },
      importer: async (resolved) => {
        assert.equal(resolved, "file:///fake/node_modules/@sentropic/track/cli.mjs");
        throw Object.assign(new Error("Cannot find package 'missing-transitive'"), { code: "ERR_MODULE_NOT_FOUND" });
      },
    }),
    (err) => err?.code === "ERR_MODULE_NOT_FOUND",
  );
  assert.ok(errors.some((m) => m.includes("track") && m.includes("missing-transitive")), `expected diagnostic, got: ${errors.join("\n")}`);
});

test("runBin reports errors reading or parsing an installed h2a package before exiting 1", async (t) => {
  const dir = scopedMkdtemp("cli1-bad-h2a-", process.cwd(), "tests");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkgDir = join(dir, "h2a");
  const distDir = join(pkgDir, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), "{ invalid-json");
  const entryFile = join(distDir, "index.mjs");
  writeFileSync(entryFile, "export {};\n");

  const { deps, err } = capture();
  const code = await cli.runBin(["--help"], {
    ...deps,
    h2aEntry: () => pathToFileURL(entryFile).href,
    resolver: () => { throw Object.assign(new Error("absent"), { code: "ERR_MODULE_NOT_FOUND" }); },
    importer: async () => { throw Object.assign(new Error("absent"), { code: "ERR_MODULE_NOT_FOUND" }); },
  });
  assert.equal(code, 1);
  assert.ok(err.length > 0, "runBin must report h2a package read/parse errors before exiting 1");
  assert.match(err.join("\n"), /h2a/i);
});

test("runSurfaceCli is exported and restores 0.5.0 validate, build, --refresh, and help contracts", async () => {
  assert.equal(typeof cli.runSurfaceCli, "function");
  assert.equal(typeof cli.parseAnalysisSurfaceManifest, "function");
  assert.equal(typeof cli.buildSurface, "function");

  // Help / bare invocation
  for (const argv of [[], ["--help"], ["-h"]]) {
    const { deps, out, err } = capture();
    assert.equal(await cli.runSurfaceCli(argv, deps), 0);
    assert.match(out.join("\n"), /stp surface build <manifest> \[--refresh\]/);
    assert.deepEqual(err, []);
  }

  // Unknown verb and missing args
  {
    const { deps, err } = capture();
    assert.equal(await cli.runSurfaceCli(["bogus"], deps), 1);
    assert.match(err.join("\n"), /Unknown surface command: bogus/);
  }
  {
    const { deps, err } = capture();
    assert.equal(await cli.runSurfaceCli(["build"], deps), 1);
    assert.match(err.join("\n"), /Usage: stp surface build <manifest> \[--refresh\]/);
  }
  {
    const { deps, err } = capture();
    assert.equal(await cli.runSurfaceCli(["validate"], deps), 1);
    assert.match(err.join("\n"), /Usage: stp surface validate <manifest>/);
  }

  // Validate JSON without invoking process runner
  {
    const { deps, out, err } = capture();
    const calls = [];
    const code = await cli.runSurfaceCli(["validate", "surface.json"], {
      ...deps,
      readFile: async () => JSON.stringify({ id: "team-surface", repos: [{ path: "/repos/app", branch: "main" }] }),
      exists: (p) => p === "/repos/app",
      runner: { async run(cmd) { calls.push(cmd); return { code: 0, stdout: "{}", stderr: "" }; } },
    });
    assert.equal(code, 0);
    assert.match(out.join("\n"), /AnalysisSurface manifest "team-surface" is valid \(1 repo\)\./);
    assert.deepEqual(err, []);
    assert.deepEqual(calls, []);
  }

  // Validate YAML manifest with relative repo paths and options
  {
    const yamlSource = [
      "id: portfolio_surface",
      "repos:",
      "  - path: app",
      "    branch: main",
      "  - path: libs/graph",
      "    window: 2026-02-01T00:00:00Z..2026-02-28T23:59:59Z",
      "options:",
      "  includeTests: true",
      "  maxDepth: 3",
      "",
    ].join("\n");
    const parsed = cli.parseAnalysisSurfaceManifest(yamlSource, {
      baseDir: "/workspace",
      exists: (p) => p === "/workspace/app" || p === "/workspace/libs/graph",
    });
    assert.deepEqual(parsed, {
      id: "portfolio_surface",
      repos: [
        { path: "/workspace/app", branch: "main" },
        { path: "/workspace/libs/graph", window: "2026-02-01T00:00:00Z..2026-02-28T23:59:59Z" },
      ],
      options: { includeTests: true, maxDepth: 3 },
    });
  }

  // Reject unsafe surface id, empty repos, missing repo path
  assert.throws(
    () => cli.parseAnalysisSurfaceManifest(JSON.stringify({ id: "../escape", repos: [{ path: "/repos/app" }] }), { exists: () => true }),
    /surface id must be a safe slug/,
  );
  assert.throws(
    () => cli.parseAnalysisSurfaceManifest(JSON.stringify({ id: "empty", repos: [] }), { exists: () => true }),
    /repos must contain at least one repository/,
  );
  assert.throws(
    () => cli.parseAnalysisSurfaceManifest(JSON.stringify({ id: "missing", repos: [{ path: "/repos/missing" }] }), { exists: () => false }),
    /repo path does not exist: \/repos\/missing/,
  );

  // Build + --refresh with injected runner
  {
    const { deps, out, err } = capture();
    const calls = [];
    const files = new Map([
      ["/workspace/surface.json", JSON.stringify({ id: "team-surface", repos: [{ path: "/repos/app" }, { path: "/repos/lib/.graphify" }, { path: "/repos/tool/.graphify/graph.json" }] })],
      ["/repos/app/.graphify/graph.json", "{}"],
      ["/repos/lib/.graphify/graph.json", "{}"],
      ["/repos/tool/.graphify/graph.json", "{}"],
    ]);
    const runner = {
      async run(cmd) {
        calls.push(cmd);
        const outIdx = cmd.args.indexOf("--out");
        if (outIdx >= 0) files.set(cmd.args[outIdx + 1], JSON.stringify({ nodes: [], edges: [] }));
        return { code: 0, stdout: "ok", stderr: "" };
      },
    };
    const code = await cli.runSurfaceCli(["build", "surface.json", "--refresh"], {
      ...deps,
      cwd: "/workspace",
      readFile: async (p) => files.get(p) ?? "",
      exists: (p) => ["/repos/app", "/repos/lib/.graphify", "/repos/tool/.graphify/graph.json"].includes(p) || files.has(p),
      runner,
      mkdir: async () => {},
    });
    assert.equal(code, 0, err.join("\n"));
    assert.deepEqual(calls.map((c) => c.args[0]), ["update", "update", "update", "merge-graphs"]);
    assert.deepEqual(calls[3].args, [
      "merge-graphs",
      "/repos/app/.graphify/graph.json",
      "/repos/lib/.graphify/graph.json",
      "/repos/tool/.graphify/graph.json",
      "--out",
      "/workspace/.stp/surfaces/team-surface/graph.json",
    ]);
    assert.match(out.join("\n"), /Built analysis surface "team-surface" -> \/workspace\/\.stp\/surfaces\/team-surface\/graph\.json/);
    assert.deepEqual(err, []);
  }

  // Non-zero graphify exit throws SurfaceBuildError
  await assert.rejects(
    () => cli.buildSurface(
      { id: "team-surface", repos: [{ path: "/repos/app" }] },
      {
        cwd: "/workspace",
        runner: { async run() { return { code: 2, stdout: "", stderr: "merge failed" }; } },
        mkdir: async () => {},
        exists: (p) => p === "/repos/app/.graphify/graph.json",
        readFile: async () => "{}",
      },
    ),
    /graphify merge-graphs failed \(exit 2\): merge failed/,
  );
});
