import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { registerClusterCommand } from "./cluster-cli.js";
import { loadClusterRegistry, resolveClusterDestination, type ClusterRecord, type ClusterRegistry } from "./cluster-registry.js";
import { requireClientId, resolvePublishConfig, SENTROPIC_ENVIRONMENTS } from "./publish-config.js";

function paired(alias: string): ClusterRecord {
  const origin = `https://${alias}.example.test`;
  return {
    alias, clusterId: `cluster-${alias}`, discoveryUrl: `${origin}/.well-known/sentropic-cluster`,
    issuer: `https://auth.${alias}.example.test`, resources: { mcp: `${origin}/mcp` },
    endpoints: { mcp: `${origin}/mcp` }, trust: "paired", pairedAt: "2026-12-12T15:00:00.000Z",
  };
}

describe("local cluster registry", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "h2a-clusters-"));
    path = join(dir, "clusters.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function seed(clusters: ClusterRecord[] = [], defaultAlias: string | null = null): ClusterRegistry {
    const registry: ClusterRegistry = { version: 1, defaultAlias, clusters };
    writeFileSync(path, JSON.stringify(registry));
    return registry;
  }

  function run(...args: string[]) {
    let out = "";
    let err = "";
    let code = 0;
    const program = new Command().exitOverride();
    registerClusterCommand(program, {
      path, out: (line) => { out += line; }, err: (line) => { err += line; }, setExitCode: (value) => { code = value; },
    });
    program.parse(["cluster", ...args], { from: "user" });
    return { out, err, code };
  }

  it("lists an empty initialized registry", () => {
    seed();
    expect(run("list")).toEqual({ out: "No clusters registered.\n", err: "", code: 0 });
  });

  it("refuses unknown aliases without writing anything", () => {
    seed([paired("first")], "first");
    const before = readFileSync(path, "utf8");
    expect(run("use", "missing")).toMatchObject({ code: 1, err: expect.stringMatching(/unknown cluster alias/i) });
    expect(run("status", "--cluster", "missing").code).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("use changes only the default alias and leaves a private file", () => {
    const before = seed([paired("first"), paired("second")], "first");
    expect(run("use", "second").code).toBe(0);
    expect(loadClusterRegistry(path)).toEqual({ ...before, defaultAlias: "second" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["clusters.json"]);
  });

  it("reports paired, unpaired and predefined states and shows the default separately", () => {
    const predefined = loadClusterRegistry(path).clusters;
    seed([...predefined, paired("first"), { ...paired("second"), trust: "unpaired", pairedAt: null }]);
    expect(run("status").out).toBe("Default cluster: none\npreprod: predefined\nprod: predefined\nfirst: paired\nsecond: unpaired\n");
    expect(run("use", "first").code).toBe(0);
    expect(run("status").out).toBe("Default cluster: first\nfirst: paired\n");
    expect(run("status", "--cluster", "preprod").out).toBe("Default cluster: first\npreprod: predefined\n");
  });

  it("resolves explicit alias, then default, then an error, and requires pairing", () => {
    const registry = seed([paired("first"), paired("second")], "first");
    expect(resolveClusterDestination(registry, "second")).toEqual(paired("second"));
    expect(resolveClusterDestination(registry)).toEqual(paired("first"));
    expect(() => resolveClusterDestination(registry, "missing")).toThrow(/unknown cluster alias/i);
    expect(() => resolveClusterDestination({ ...registry, defaultAlias: null })).toThrow(/no default cluster/i);
    expect(() => resolveClusterDestination(seed([{ ...paired("first"), trust: "unpaired", pairedAt: null }], "first")))
      .toThrow(/pair/i);
  });

  it("migrates built-ins once with historical destinations and no approval or implicit default", () => {
    const registry = loadClusterRegistry(path);
    expect(registry.defaultAlias).toBeNull();
    expect(registry.clusters.map(({ alias }) => alias)).toEqual(["preprod", "prod"]);
    for (const [alias, { issuer, mcpUrl }] of Object.entries(SENTROPIC_ENVIRONMENTS)) {
      expect(registry.clusters.find((cluster) => cluster.alias === alias)).toEqual({
        alias, clusterId: null, discoveryUrl: null, issuer, resources: { mcp: mcpUrl },
        endpoints: { mcp: mcpUrl }, trust: "predefined", pairedAt: null,
      });
      expect(() => resolveClusterDestination(registry, alias)).toThrow(/pair/i);
      expect(resolvePublishConfig({}, dir, { federation: alias, userConfig: {} })).toMatchObject({ issuer, mcpUrl });
    }
    expect(requireClientId(resolvePublishConfig({}, dir, { userConfig: {} }))).toBe("h2a-cli");
    expect(() => requireClientId(resolvePublishConfig({}, dir, { federation: "prod", userConfig: {} }))).toThrow(/registration/);
    expect(run("use", "preprod").code).toBe(0);
    const before = statSync(path);
    expect(loadClusterRegistry(path)).toEqual({ ...registry, defaultAlias: "preprod" });
    expect(statSync(path).ino).toBe(before.ino);
    seed([]);
    expect(loadClusterRegistry(path).clusters).toEqual([]);
  });

  it("refuses malformed registries without rewriting them", () => {
    const entry = paired("first");
    const valid = { version: 1, defaultAlias: null, clusters: [entry] };
    for (const invalid of [
      { ...valid, version: 2 },
      { ...valid, defaultAlias: "missing" },
      { ...valid, clusters: [entry, entry] },
      { ...valid, clusters: [{ ...entry, alias: "first\n" }] },
      { ...valid, clusters: [{ ...entry, accessToken: "fixture" }] },
      { ...valid, clusters: [{ ...entry, issuer: "https://fake:secret@auth.example.test" }] },
      { ...valid, clusters: [{ ...entry, resources: { mcp: "http://first.example.test" } }] },
      { ...valid, clusters: [{ ...entry, endpoints: [] }] },
      { ...valid, clusters: [{ ...entry, pairedAt: null }] },
      { ...valid, clusters: [{ ...entry, trust: "unpaired" }] },
    ]) {
      const raw = JSON.stringify(invalid);
      writeFileSync(path, raw);
      expect(() => loadClusterRegistry(path)).toThrow(/invalid cluster registry/i);
      expect(readFileSync(path, "utf8")).toBe(raw);
    }
  });
});
