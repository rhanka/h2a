import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, afterEach, describe, expect, it } from "vitest";

import {
  setToken,
  getToken,
  getPlugins,
  setPlugins,
  getDefaultRemote,
  setDefaultRemote,
  getH2aConfig,
  setH2aConfig,
  getLlmMeshRuntimeConfig,
  setLlmMeshRuntimeConfig,
  getTmuxProfileConfig,
  setTmuxProfileConfig,
  getMaxConcurrent,
  setMaxConcurrent,
  readRemoteConfig,
  writeRemoteConfig,
  DEFAULT_H2A_COMMAND,
  getLayoutConfig,
  isLayoutGroupOpen,
  normalizeLayoutConfig,
  formatPortfolioDisplayTitle,
  sortLayoutGroups,
  setLayoutConfig,
  setLayoutGroupOpen,
  type PluginEntry,
} from "./config.js";

// Isolate the config file so these tests never touch the real ~/.config.
// config.ts resolves its directory from REMOTE_CLI_CONFIG_HOME when set.
// Use the isolated worker directory when supplied, otherwise stay inside the package.
const SCRATCH_ROOT = join(process.env.TMPDIR ?? dirname(fileURLToPath(import.meta.url)), ".cfg-test");
let prevHome: string | undefined;
let scratch: string | undefined;

beforeEach(() => {
  prevHome = process.env.REMOTE_CLI_CONFIG_HOME;
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "h-"));
  process.env.REMOTE_CLI_CONFIG_HOME = scratch;
  delete process.env.REMOTE_TOKEN;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
  else process.env.REMOTE_CLI_CONFIG_HOME = prevHome;
  delete process.env.REMOTE_TOKEN;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe("token config", () => {
  it("round-trips a stored token", () => {
    setToken("stored");
    delete process.env.REMOTE_TOKEN;
    expect(getToken()).toBe("stored");
  });

  it("env REMOTE_TOKEN overrides stored token", () => {
    setToken("stored");
    process.env.REMOTE_TOKEN = "env-tok";
    expect(getToken()).toBe("env-tok");
  });
});

describe("plugins config", () => {
  it("defaults to an empty list", () => {
    expect(getPlugins()).toEqual([]);
  });

  it("round-trips plugin entries (including scriptRel)", () => {
    const plugins: PluginEntry[] = [
      {
        pkg: "@sentropic/track",
        version: "0.2.0",
        mcp: [
          {
            name: "track",
            command: "node",
            args: ["/usr/lib/node_modules/@sentropic/track/dist/mcp.js"],
            scriptRel: "dist/mcp.js",
          },
        ],
      },
    ];
    setPlugins(plugins);
    expect(getPlugins()).toEqual(plugins);
  });

  it("drops malformed entries on read but keeps valid ones", () => {
    setPlugins([
      { pkg: "good", version: "1.0.0", mcp: [] },
      // malformed entry written through the untyped escape hatch
      { pkg: 42, version: "x" } as unknown as PluginEntry,
    ]);
    expect(getPlugins()).toEqual([{ pkg: "good", version: "1.0.0", mcp: [] }]);
  });
});

describe("h2a config", () => {
  it("defaults to disabled with the launcher-contract command", () => {
    expect(getH2aConfig()).toEqual({
      enabled: false,
      command: DEFAULT_H2A_COMMAND,
      central: { enabled: false },
    });
    expect(DEFAULT_H2A_COMMAND).toBe(
      "h2a mcp-serve --auto-open --auto-upgrade --wake auto",
    );
  });

  it("round-trips enabled + custom command", () => {
    setH2aConfig({ enabled: true, command: "h2a mcp-serve --wake local-tmux" });
    expect(getH2aConfig()).toEqual({
      enabled: true,
      command: "h2a mcp-serve --wake local-tmux",
      central: { enabled: false },
    });
  });

  it("merges defaults for omitted keys (partial config)", () => {
    setH2aConfig({ enabled: true });
    expect(getH2aConfig()).toEqual({
      enabled: true,
      command: DEFAULT_H2A_COMMAND,
      central: { enabled: false },
    });
  });

  it("ignores a malformed h2a key on read", () => {
    setH2aConfig({ enabled: "yes", command: 7 } as never);
    expect(readRemoteConfig().h2a).toBeUndefined();
    expect(getH2aConfig()).toEqual({
      enabled: false,
      command: DEFAULT_H2A_COMMAND,
      central: { enabled: false },
    });
  });

  it("unrelated reads and rewrites preserve false and malformed autoStart", () => {
    for (const autoStart of [false, true, "false", null, 0, [], {}]) {
      setH2aConfig({ central: { autoStart } });
      expect(readRemoteConfig().h2a?.central).toEqual({ autoStart });
      const url = setDefaultRemote("https://relay.example.invalid");
      expect(getDefaultRemote()).toBe(url);
      expect(getH2aConfig().central).toEqual({ autoStart });
      setPlugins([]);
      expect(readRemoteConfig().h2a?.central).toEqual({ autoStart });
    }
  });

  it("round-trips the opt-in central MCP preference", () => {
    setH2aConfig({
      central: { enabled: true, endpoint: "http://127.0.0.1:47042/mcp" },
    });
    expect(getH2aConfig()).toEqual({
      enabled: false,
      command: DEFAULT_H2A_COMMAND,
      central: { enabled: true, endpoint: "http://127.0.0.1:47042/mcp" },
    });
  });
});

describe("llm-mesh runtime config", () => {
  it("defaults to disabled", () => {
    expect(getLlmMeshRuntimeConfig()).toEqual({ enabled: false });
  });

  it("round-trips enabled", () => {
    setLlmMeshRuntimeConfig({ enabled: true });
    expect(getLlmMeshRuntimeConfig()).toEqual({ enabled: true });
    expect(readRemoteConfig().llmMesh).toEqual({ enabled: true });
  });

  it("ignores malformed config", () => {
    setLlmMeshRuntimeConfig({ enabled: "yes" } as never);
    expect(readRemoteConfig().llmMesh).toBeUndefined();
    expect(getLlmMeshRuntimeConfig()).toEqual({ enabled: false });
  });
});

describe("tmux profile config", () => {
  it("defaults to the embedded remote tmux profile", () => {
    expect(getTmuxProfileConfig()).toEqual({ profile: "remote" });
  });

  it("round-trips a custom profile name", () => {
    setTmuxProfileConfig({ profile: "old-pc" });
    expect(getTmuxProfileConfig()).toEqual({ profile: "old-pc" });
    expect(readRemoteConfig().tmux).toEqual({ profile: "old-pc" });
  });

  it("ignores malformed config", () => {
    setTmuxProfileConfig({ profile: 42 } as never);
    expect(readRemoteConfig().tmux).toBeUndefined();
    expect(getTmuxProfileConfig()).toEqual({ profile: "remote" });
  });
});

describe("maxConcurrent config (P4 concurrency cap)", () => {
  beforeEach(() => {
    delete process.env.REMOTE_MAX_CONCURRENT;
  });
  afterEach(() => {
    delete process.env.REMOTE_MAX_CONCURRENT;
  });

  it("is undefined when unset (caller falls back to the default 16)", () => {
    expect(getMaxConcurrent()).toBeUndefined();
  });

  it("round-trips a written value", () => {
    setMaxConcurrent(32);
    expect(getMaxConcurrent()).toBe(32);
    expect(readRemoteConfig().maxConcurrent).toBe(32);
  });

  it("ignores a non-positive / non-finite persisted value", () => {
    setMaxConcurrent(0);
    expect(getMaxConcurrent()).toBeUndefined();
  });

  it("the REMOTE_MAX_CONCURRENT env override wins over config", () => {
    setMaxConcurrent(8);
    process.env.REMOTE_MAX_CONCURRENT = "24";
    expect(getMaxConcurrent()).toBe(24);
    process.env.REMOTE_MAX_CONCURRENT = "garbage";
    expect(getMaxConcurrent()).toBe(8); // bad env → fall back to config
  });
});

describe("sentropic federations in user config (read-only for agents)", () => {
  it("preserves a valid declarative sentropic block across config mutations", () => {
    const sentropic = {
      defaultFederation: "alpha",
      federations: [
        {
          name: "alpha",
          issuer: "https://auth.alpha.example.test",
          mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
          clientId: "h2a-cli",
          redirectPort: 18400,
          label: "Alpha",
        },
      ],
    };
    writeRemoteConfig({ sentropic });
    setMaxConcurrent(12);
    expect(readRemoteConfig().sentropic).toEqual(sentropic);
    expect(readRemoteConfig().maxConcurrent).toBe(12);
  });

  it("preserves a raw sentropic block in config.json across unrelated config writes even when it contains a temporary validation error (P3-1)", () => {
    const rawSentropic = {
      defaultFederation: "typo-federation",
      federations: [
        {
          name: "alpha",
          issuer: "http://not-https.example.test",
          mcpUrl: "https://mcp.alpha.example.test/api/v1/mcp",
          clientId: "",
        },
      ],
    };
    writeRemoteConfig({ sentropic: rawSentropic });
    setMaxConcurrent(16);
    expect(readRemoteConfig().sentropic).toEqual(rawSentropic);
    expect(readRemoteConfig().maxConcurrent).toBe(16);
  });
});

describe("portfolio open/closed state in layout.groups (L1)", () => {
  it("treats omitted open as true and respects explicit booleans", () => {
    expect(isLayoutGroupOpen(undefined)).toBe(true);
    expect(isLayoutGroupOpen({})).toBe(true);
    expect(isLayoutGroupOpen({ open: true })).toBe(true);
    expect(isLayoutGroupOpen({ open: false })).toBe(false);
  });

  it("persists open/false cleanly via setLayoutGroupOpen without clobbering unrelated config", () => {
    writeRemoteConfig({
      sentropic: { defaultFederation: "alpha", federations: [] },
      layout: {
        maxAgeHours: 72,
        groups: [
          { title: "portfolio 1", projects: ["h2a"] },
          { title: "portfolio 2", projects: ["a05-abcdefgh"], open: false },
        ],
      },
    });
    expect(isLayoutGroupOpen(getLayoutConfig().groups[0])).toBe(true);
    expect(isLayoutGroupOpen(getLayoutConfig().groups[1])).toBe(false);

    const closed = setLayoutGroupOpen("portfolio 1", false);
    expect(closed).toMatchObject({ found: true, changed: true, group: { title: "portfolio 1", open: false } });
    expect(getLayoutConfig().groups[0]?.open).toBe(false);
    expect(readRemoteConfig().layout?.maxAgeHours).toBe(72);
    expect(readRemoteConfig().sentropic).toEqual({ defaultFederation: "alpha", federations: [] });

    const opened = setLayoutGroupOpen("portfolio 2", true);
    expect(opened).toMatchObject({ found: true, changed: true, group: { title: "portfolio 2", open: true } });
    expect(setLayoutGroupOpen("portfolio 2", true)).toMatchObject({
      ok: true,
      status: "saved",
      found: true,
      changed: false,
    });
    expect(setLayoutGroupOpen("missing-portfolio", false)).toEqual({
      ok: false,
      status: "not-found",
      found: false,
      changed: false,
    });
  });

  it("strips P<n> · prefix only when non-empty remainder and sorts portfolios by permanent + uint order", () => {
    expect(formatPortfolioDisplayTitle("P0 · Transverse")).toBe("Transverse");
    expect(formatPortfolioDisplayTitle("P2 · Portfolio infra")).toBe("Portfolio infra");
    expect(formatPortfolioDisplayTitle("P0")).toBe("P0");
    expect(formatPortfolioDisplayTitle("Transverse")).toBe("Transverse");

    const normalized = normalizeLayoutConfig({
      groups: [
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA4", title: "Client", projects: ["p20-abcdefghijklm"], order: 4 },
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", title: "Sentropic", projects: ["h2a"], order: 1 },
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA0", title: "Transverse", projects: ["ubuntu"], permanent: true, order: 5 },
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", title: "Portfolio infra", projects: ["p08-ab"], order: 2 },
      ],
    });
    // Recognized permanent group comes first, followed by ascending uint `order`.
    expect(normalized.groups.map((g) => g.title)).toEqual([
      "Transverse",
      "Sentropic",
      "Portfolio infra",
      "Client",
    ]);
    expect(normalized.groups.map((g) => g.order)).toEqual([5, 1, 2, 4]);

    const sortedTie = sortLayoutGroups([
      { id: "01ARZ3NDEKTSV4RRFFQ69G5FB9", title: "B", order: 2 },
      { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", title: "A", order: 2 },
      { title: "Tail" },
    ]);
    expect(sortedTie.map((g) => g.title)).toEqual(["A", "B", "Tail"]);
  });
});
