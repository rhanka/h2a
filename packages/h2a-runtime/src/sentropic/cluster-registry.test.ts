import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCK_STALE_MS } from "../file-lock.js";
import { readAuth, writeAuth } from "./auth-token.js";
import { loadClusterRegistry, registerClusterCommand, resolveClusterDestination, type ClusterRecord, type ClusterRegistry } from "./cluster-registry.js";
import { requireClientId, resolvePublishConfig, SENTROPIC_ENVIRONMENTS } from "./publish-config.js";
import { registerRemovedSentropicCommand } from "./cli.js";
import { readBinding, writeBinding } from "./workspace-binding.js";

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
      sentropic: { env: {}, homeDir: () => dir, cwd: () => "/repo", resolveWorkspace: () => undefined, clientVersion: "0.0.0-test" },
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

  it.skipIf(process.platform === "win32")("refuses to take over a suspended migration's lock", async () => {
    const holder = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";

      const rename = fs.renameSync;
      fs.renameSync = (source, destination) => {
        if (destination === process.argv[1]) {
          fs.writeSync(1, "ready\\n");
          // Keep the migration here until the parent resumes it and writes a byte.
          if (fs.readSync(0, Buffer.alloc(1), 0, 1, null) !== 1) {
            throw new Error("missing resume byte");
          }
        }
        return rename(source, destination);
      };
      syncBuiltinESMExports();
      const { loadClusterRegistry } = await import(${JSON.stringify(new URL("./cluster-registry.ts", import.meta.url).href)});
      loadClusterRegistry(process.argv[1]);
    `, path], { stdio: ["pipe", "pipe", "inherit"], timeout: 15_000, killSignal: "SIGKILL" });
    const closed = once(holder, "close");
    const lock = `${path}.lock`;
    try {
      await Promise.race([
        once(holder.stdout!, "data", { signal: AbortSignal.timeout(8_000) }),
        closed.then(() => { throw new Error("migration exited before reaching rename"); }),
      ]);
      expect(holder.kill("SIGSTOP")).toBe(true);
      const past = new Date(Date.now() - LOCK_STALE_MS - 1_000);
      utimesSync(lock, past, past);
      const inode = statSync(lock).ino;
      expect(run("use", "preprod")).toMatchObject({ code: 1, err: expect.stringMatching(/registry is busy/i) });
      expect(existsSync(path)).toBe(false);
      expect(statSync(lock).ino).toBe(inode);

      expect(holder.kill("SIGCONT")).toBe(true);
      holder.stdin!.end("1");
      expect(await closed).toEqual([0, null]);
      expect(loadClusterRegistry(path).defaultAlias).toBeNull();
      expect(run("use", "preprod").code).toBe(0);
      expect(loadClusterRegistry(path).defaultAlias).toBe("preprod");
      expect(readdirSync(dir)).toEqual(["clusters.json"]);
    } finally {
      if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
      await closed;
    }
  }, 16_000);

  it("reports paired, unpaired and predefined states and shows the default separately", () => {
    const predefined = loadClusterRegistry(path).clusters;
    seed([...predefined, paired("first"), { ...paired("second"), trust: "unpaired", pairedAt: null }]);
    const all = run("status").out;
    expect(all).toMatch(/^Default cluster: none\npreprod: predefined\nprod: predefined\nfirst: paired\nsecond: unpaired\n/);
    expect(all).toMatch(/\npreprod: not signed in\n/);
    expect(all).toMatch(/\nprod: (not signed in|authentication unavailable)\n/);
    expect(all).toMatch(/\nfirst: authentication unavailable\n/);
    expect(run("use", "first").code).toBe(0);
    expect(run("status").out).toMatch(/^Default cluster: first\nfirst: paired\nfirst: authentication unavailable\n/);
    expect(run("status", "--cluster", "preprod").out).toMatch(/^Default cluster: first\npreprod: predefined\npreprod: not signed in\n/);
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

describe("cluster discovery v0.4", () => {
  const origin = "https://cluster.example.test";
  const wellKnown = `${origin}/.well-known/sentropic-cluster`;
  const now = Math.floor(Date.now() / 1000);
  const service = { endpoint: `${origin}/service`, resource: `${origin}/audience`, scopes: ["fixture:read"] };
  const discovery = {
    version: "0.4", clusterId: "538dc9f2-c423-4ae6-ab92-0d42e16c1140", clusterOrigin: origin,
    issuer: origin, apiBase: `${origin}/api/v1`, authorizedOrigins: [origin],
    revision: 1, issuedAt: now - 1, expiresAt: now + 600,
    services: {
      pages: { ...service, transport: "mcp" },
      "session-turn": { ...service, transport: "session-turn" },
    },
  };
  const oidc = {
    issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
    jwks_uri: `${origin}/jwks`,
  };
  const json = (document: unknown) => Response.json(document);

  async function validate(
    cluster = json(discovery),
    metadata = json(oidc),
    options: { allowUnsigned?: boolean; timeoutMs?: number } = { allowUnsigned: true },
    selectedOrigin = origin,
  ) {
    const fetch = async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
      if (url === `${selectedOrigin}/.well-known/sentropic-cluster`) return cluster;
      if (url === `${selectedOrigin}/.well-known/openid-configuration`) return metadata;
      throw new Error("Unexpected discovery URL");
    };
    const { discoverCluster } = await import("./cluster-discovery.js");
    return discoverCluster(selectedOrigin, { fetch, ...options });
  }

  it("returns the validated document and exact OIDC destinations in explicit lax mode", async () => {
    await expect(validate()).resolves.toMatchObject({
      discovery, oidc: { ...oidc, revocation_endpoint: null }, discoveryUrl: wellKnown,
    });
    await expect(validate(json(discovery), json(oidc), {})).rejects.toThrow(/unsigned|strict/i);
  });

  it("refuses an exact issuer mismatch", async () => {
    await expect(validate(json(discovery), json({ ...oidc, issuer: `${origin}/` }))).rejects.toThrow(/issuer/i);
  });

  it("refuses signed discovery even with explicit lax mode", async () => {
    await expect(validate(json({ ...discovery, signature: "fixture..fixture" }))).rejects.toThrow(/strict/i);
  });

  it("refuses a cross-origin resource even if present in authorizedOrigins", async () => {
    const other = "https://other.example.test";
    await expect(validate(json({
      ...discovery, authorizedOrigins: [origin, other],
      services: { ...discovery.services, pages: { ...discovery.services.pages, resource: `${other}/audience` } },
    }))).rejects.toThrow(/origin/i);
  });

  it("refuses a redirect to another origin", async () => {
    await expect(validate(new Response(null, {
      status: 302, headers: { location: "https://other.example.test/discovery" },
    }))).rejects.toThrow(/redirect/i);
  });

  it("refuses an oversized decoded response even without Content-Length", async () => {
    await expect(validate(new Response(" ".repeat(64 * 1024 + 1)))).rejects.toThrow(/size/i);
  });

  it("times out a stalled response body", async () => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    await expect(validate(new Response(body), json(oidc), { allowUnsigned: true, timeoutMs: 20 }))
      .rejects.toThrow(/time/i);
  });

  it("enforces a monotonic timeout across immediately resolved reads and before returning", async () => {
    const encoded = new TextEncoder().encode(JSON.stringify(discovery));
    const chunked = [
      encoded.subarray(0, 10),
      encoded.subarray(10, 20),
      encoded.subarray(20, 30),
      encoded.subarray(30),
    ];
    let clock = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clock);
    try {
      let index = 0;
      const manyReads = new ReadableStream<Uint8Array>({
        pull(controller) {
          clock += 2_000;
          if (index < chunked.length) controller.enqueue(chunked[index++]!);
          else controller.close();
        },
      }, { highWaterMark: 0 });
      await expect(validate(new Response(manyReads), json(oidc), { allowUnsigned: true, timeoutMs: 5_000 }))
        .rejects.toThrow(/time/i);

      clock = 1_000;
      let sent = false;
      const expiresBeforeReturn = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoded);
          } else {
            clock += 6_000;
            controller.close();
          }
        },
      }, { highWaterMark: 0 });
      await expect(validate(new Response(expiresBeforeReturn), json(oidc), { allowUnsigned: true, timeoutMs: 5_000 }))
        .rejects.toThrow(/time/i);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refuses ambiguous or out-of-contract discovery documents", async () => {
    const malformed = [
      new Response(JSON.stringify(discovery).replace('"version":"0.4"', '"version":"0.4","versi\\u006fn":"0.4"')),
      new Response(Uint8Array.of(0xff)),
      json({ ...discovery, clusterId: discovery.clusterId.toUpperCase() }),
      json({ ...discovery, apiBase: `${origin}/a/../api/v1` }),
      json({ ...discovery, apiBase: `${origin}/api/%76%31` }),
      json({ ...discovery, expiresAt: now }),
      json({ ...discovery, unknown: null }),
    ];
    for (const response of malformed) await expect(validate(response)).rejects.toThrow();
  });

  it("refuses sibling OIDC destinations and extra advertised origins", async () => {
    await expect(validate(json(discovery), json({ ...oidc, jwks_uri: "https://auth.example.test/jwks" })))
      .rejects.toThrow(/origin/i);
    await expect(validate(json({ ...discovery, authorizedOrigins: [origin, "https://other.example.test"] })))
      .rejects.toThrow(/origin/i);
  });

  it("displays the pairing facts and requires an exact typed answer", async () => {
    const { approveClusterPairing } = await import("./cluster-discovery.js");
    const candidate = await validate();
    await expect(approveClusterPairing(candidate, {})).rejects.toThrow(/confirmation/i);
    await expect(approveClusterPairing(candidate, { ask: async () => "yes" })).rejects.toThrow(/confirmation/i);
    await expect(approveClusterPairing(candidate, { ask: async (facts, prompt) => {
      expect(JSON.parse(facts)).toMatchObject({ mode: "lax", discovery, oidc, discoveryUrl: wellKnown });
      expect(prompt).toContain(discovery.clusterId);
      return `pair ${discovery.clusterId}`;
    } })).resolves.toEqual(candidate);
  });

  it("deep-freezes a cloned candidate before serialization and ignores mutations during or after approval", async () => {
    const { approveClusterPairing } = await import("./cluster-discovery.js");
    const candidate = await validate();
    const expected = structuredClone(candidate);
    const approved = await approveClusterPairing(candidate, {
      ask: async (facts) => {
        expect(JSON.parse(facts)).toEqual({ mode: "lax", ...expected });
        candidate.discoveryUrl = "https://evil.example.test/.well-known/sentropic-cluster";
        candidate.oidc.token_endpoint = "https://evil.example.test/token";
        candidate.discovery.authorizedOrigins[0] = "https://evil.example.test";
        candidate.discovery.services.pages!.scopes.push("admin:write");
        candidate.discovery.expiresAt = Math.floor(Date.now() / 1000) - 60;
        return `pair ${expected.discovery.clusterId}`;
      },
    });
    expect(approved).not.toBe(candidate);
    expect(approved).toEqual(expected);
    expect(Object.isFrozen(approved)).toBe(true);
    expect(Object.isFrozen(approved.discovery)).toBe(true);
    expect(Object.isFrozen(approved.discovery.authorizedOrigins)).toBe(true);
    expect(Object.isFrozen(approved.discovery.services)).toBe(true);
    expect(Object.isFrozen(approved.discovery.services.pages)).toBe(true);
    expect(Object.isFrozen(approved.discovery.services.pages!.scopes)).toBe(true);
    expect(Object.isFrozen(approved.oidc)).toBe(true);
    expect(() => { (approved as { discoveryUrl: string }).discoveryUrl = "https://evil.example.test"; }).toThrow(TypeError);
    expect(() => { approved.oidc.token_endpoint = "https://evil.example.test/token"; }).toThrow(TypeError);
    expect(() => { approved.discovery.authorizedOrigins.push("https://evil.example.test"); }).toThrow(TypeError);
    expect(() => { approved.discovery.services.pages!.scopes.push("admin:write"); }).toThrow(TypeError);
    expect(approved).toEqual(expected);
  });

  it("requires fresh approval when a previously approved issuer or destination changes", async () => {
    const { approveClusterPairing } = await import("./cluster-discovery.js");
    const candidate = await validate();
    const dir = mkdtempSync(join(tmpdir(), "h2a-cluster-approval-"));
    const trustFile = join(dir, "trust.json");
    try {
      await approveClusterPairing(candidate, { ask: async (facts) => {
        writeFileSync(trustFile, `${facts}\n`);
        return `pair ${discovery.clusterId}`;
      } });
      await expect(approveClusterPairing(candidate, { trustFile })).resolves.toEqual(candidate);
      const changed = await validate(json(discovery), json({ ...oidc, token_endpoint: `${origin}/different-token` }));
      await expect(approveClusterPairing(changed, { trustFile })).rejects.toThrow(/confirmation/i);
      const nextOrigin = "https://replacement.example.test";
      const changedIssuer = await validate(
        new Response(JSON.stringify(discovery).replaceAll(origin, nextOrigin)),
        new Response(JSON.stringify(oidc).replaceAll(origin, nextOrigin)),
        { allowUnsigned: true }, nextOrigin,
      );
      await expect(approveClusterPairing(changedIssuer, { trustFile })).rejects.toThrow(/confirmation/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses oversized, directory, and special trust files without blocking", async () => {
    const { approveClusterPairing } = await import("./cluster-discovery.js");
    const candidate = await validate();
    const dir = mkdtempSync(join(tmpdir(), "h2a-cluster-trust-"));
    try {
      const oversized = join(dir, "oversized.json");
      writeFileSync(oversized, " ".repeat(64 * 1024 + 1));
      await expect(approveClusterPairing(candidate, { trustFile: oversized })).rejects.toThrow(/size/i);
      await expect(approveClusterPairing(candidate, { trustFile: dir })).rejects.toThrow(/regular/i);
      if (process.platform !== "win32") {
        await expect(approveClusterPairing(candidate, { trustFile: "/dev/zero" })).rejects.toThrow(/regular/i);
        const fifo = join(dir, "trust.fifo");
        execFileSync("mkfifo", [fifo]);
        await expect(approveClusterPairing(candidate, { trustFile: fifo })).rejects.toThrow(/regular/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("h2a cluster login and logout", () => {
  const STAGE_ISSUER = "https://auth.stage.example.test";
  const STAGE_MCP = "https://stage.example.test/mcp";
  const BETA_ISSUER = "https://auth.beta.example.test";
  const BETA_MCP = "https://beta.example.test/mcp";
  const LOCAL_WS = `ws:${"c".repeat(64)}`;
  const BETA_SCOPE = { federation: "beta", issuer: BETA_ISSUER, resource: BETA_MCP };
  let home: string;
  let path: string;

  /** The sentropic state directory of this HOME, where the token and binding files live. */
  const stateDir = () => join(home, ".sentropic");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "h2a-cluster-auth-"));
    path = join(home, "clusters.json");
    mkdirSync(join(home, ".config", "sentropic", "h2a"), { recursive: true });
    writeFileSync(
      join(home, ".config", "sentropic", "h2a", "config.json"),
      JSON.stringify({
        defaultFederation: "stage",
        federations: [
          { name: "stage", issuer: STAGE_ISSUER, mcpUrl: STAGE_MCP, clientId: "stage-cli" },
          { name: "beta", issuer: BETA_ISSUER, mcpUrl: BETA_MCP, clientId: "beta-cli" },
        ],
      }),
    );
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function seedRegistry(defaultAlias: string | null, clusters: ClusterRecord[] = [{ ...paired("stage"), issuer: STAGE_ISSUER }]): void {
    const registry: ClusterRegistry = { version: 1, defaultAlias, clusters };
    writeFileSync(path, JSON.stringify(registry));
  }

  /** `h2a cluster <args>` through the real registration, with a fake network and a temp HOME. */
  async function cluster(args: string[], fetch: typeof globalThis.fetch, resolveWorkspace: () => string | undefined = () => undefined) {
    let out = "";
    let err = "";
    let code = 0;
    const program = new Command().exitOverride();
    registerClusterCommand(program, {
      path, out: (line) => { out += line; }, err: (line) => { err += line; }, setExitCode: (value) => { code = value; },
      sentropic: { env: {}, fetch, homeDir: () => home, openBrowser: () => false, cwd: () => "/repo", resolveWorkspace, clientVersion: "0.0.0-test" },
    });
    await program.parseAsync(["cluster", ...args], { from: "user" });
    return { out, err, code };
  }

  const discovery = (fetch: ReturnType<typeof vi.fn>) => fetch.mock.calls.map(([url]) => String(url));
  // The discovery URL names the client: the AS only advertises offline_access to a refresh-eligible one.
  const discoveryUrlOf = (issuer: string, clientId: string) => `${issuer}/.well-known/oauth-authorization-server?client_id=${clientId}`;
  const offline = () => vi.fn<typeof globalThis.fetch>(async () => { throw new Error("offline"); });
  // The anti-exfiltration guard decodes aud/iss/exp before any network call: a real JWT is required.
  const jwt = (claims: Record<string, unknown>): string =>
    `${Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url")}.` +
    `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

  it("targets --cluster, then the selected default cluster, then the historical federation chain", async () => {
    seedRegistry(null);
    const unselected = offline();
    const legacy = await cluster(["login"], unselected);
    // Nothing selected yet: the config default federation still decides, as it did before the registry existed.
    expect(discovery(unselected)[0]).toBe(discoveryUrlOf(STAGE_ISSUER, "stage-cli"));
    expect(legacy.err).toMatch(/authorization server discovery/i);

    seedRegistry("beta", [{ ...paired("stage"), issuer: STAGE_ISSUER }, paired("beta")]);
    const selected = offline();
    const chosen = await cluster(["login"], selected);
    expect(discovery(selected)[0]).toBe(discoveryUrlOf(BETA_ISSUER, "beta-cli"));
    expect(chosen.err).toMatch(/authorization server discovery/i);
  });

  it("dispatches login to the historical OAuth implementation through --cluster or --federation", async () => {
    seedRegistry("stage");
    const forCluster = offline();
    await cluster(["login", "--cluster", "stage"], forCluster);
    const forFederation = offline();
    await cluster(["login", "--federation", "stage"], forFederation);
    expect(discovery(forCluster)).toEqual(discovery(forFederation));
    expect(discovery(forCluster).length).toBeGreaterThan(0);
  });

  it("accepts --federation as the deprecated flag name on the cluster verbs", async () => {
    seedRegistry("stage");
    const fetch = offline();
    await cluster(["login", "--federation", "stage"], fetch);
    expect(discovery(fetch)[0]).toBe(discoveryUrlOf(STAGE_ISSUER, "stage-cli"));
  });

  it("accepts a --cluster naming a federation that only the publish config declares", async () => {
    // The registry knows `stage` alone: `--cluster beta` must still reach the federation config.json
    // declares, instead of failing with "Unknown cluster alias" while `--federation beta` works.
    seedRegistry("stage");
    const fetch = offline();
    const run = await cluster(["login", "--cluster", "beta"], fetch);
    expect(run.err).not.toMatch(/unknown cluster alias/i);
    expect(discovery(fetch)[0]).toBe(discoveryUrlOf(BETA_ISSUER, "beta-cli"));
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/authorization server discovery/i);
  });

  it("sends workspaces, bind and tools to the --cluster resource server, not to the config default", async () => {
    seedRegistry("stage", [{ ...paired("stage"), issuer: STAGE_ISSUER }, paired("beta")]);
    writeAuth(
      {
        server: BETA_MCP, issuer: BETA_ISSUER, subject: "subject-beta", federation: "beta", resource: BETA_MCP,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        accessToken: jwt({ iss: BETA_ISSUER, sub: "subject-beta", aud: BETA_MCP, exp: Math.floor(Date.now() / 1000) + 3600, tid: "tenant-beta" }),
      },
      stateDir(),
    );
    for (const args of [["workspaces", "--cluster", "beta"], ["bind", "ws-sentropic-beta", "--cluster", "beta"], ["tools", "--cluster", "beta"]]) {
      const fetch = offline();
      const run = await cluster(args, fetch, () => LOCAL_WS);
      expect(run.code, args.join(" ")).toBe(1);
      expect(String(fetch.mock.calls[0]?.[0]), `${args.join(" ")}: ${run.err}`).toBe(BETA_MCP);
    }
  });

  it("unbinds the --cluster binding slot, not the config default federation's", async () => {
    seedRegistry("stage", [{ ...paired("stage"), issuer: STAGE_ISSUER }, paired("beta")]);
    writeBinding(
      { localWorkspace: LOCAL_WS, server: BETA_MCP, workspaceId: "ws-sentropic-beta", boundAt: new Date().toISOString(), federation: "beta", subject: "subject-beta" },
      stateDir(),
      BETA_SCOPE,
    );
    const run = await cluster(["unbind", "--cluster", "beta"], vi.fn<typeof globalThis.fetch>(), () => LOCAL_WS);
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/binding removed/i);
    expect(readBinding(BETA_SCOPE, LOCAL_WS, stateDir())).toBeUndefined();
  });

  it("targets the registry default cluster, not the config default federation", async () => {
    seedRegistry("prod", [{ ...paired("stage"), issuer: STAGE_ISSUER }, paired("prod")]);
    const run = await cluster(["status"], vi.fn<typeof globalThis.fetch>());
    expect(run.code, run.err).toBe(0);
    // `prod` is a built-in environment, the registry default must still win over the config default `stage`.
    expect(run.out).toMatch(/^Default cluster: prod\nprod: paired\nprod: not signed in\nsentropic prod\n/);
    expect(run.out).not.toContain("sentropic stage");
  });

  it("prints the registry block when --cluster names a cluster the publish config does not declare", async () => {
    seedRegistry("stage", [{ ...paired("stage"), issuer: STAGE_ISSUER }, paired("first")]);
    const run = await cluster(["status", "--cluster", "first"], vi.fn<typeof globalThis.fetch>());
    expect(run.code, run.err).toBe(0);
    expect(run.out).toBe("Default cluster: stage\nfirst: paired\nfirst: authentication unavailable\n");
    // Nothing to report about an account the publish config cannot resolve: --json says so instead of inventing keys.
    const asJson = await cluster(["status", "--cluster", "first", "--json"], vi.fn<typeof globalThis.fetch>());
    expect(asJson.code).toBe(1);
    expect(asJson.out).toBe("");
    expect(asJson.err).toMatch(/not declared/i);
  });

  it("logs out of the sentropic token store without unpairing the cluster", async () => {
    seedRegistry("stage");
    writeAuth({ server: STAGE_MCP, issuer: STAGE_ISSUER, accessToken: "fixture-access-token", subject: "subject-stage", federation: "stage", resource: STAGE_MCP }, stateDir());
    const fetch = vi.fn<typeof globalThis.fetch>();
    const run = await cluster(["logout", "--cluster", "stage", "--local-only"], fetch);
    expect(run.code, run.err).toBe(0);
    expect(run.err).toMatch(/logged out/i);
    expect(readAuth({ federation: "stage", issuer: STAGE_ISSUER, resource: STAGE_MCP }, stateDir())).toBeUndefined();
    expect(loadClusterRegistry(path).clusters.map(({ alias }) => alias)).toEqual(["stage"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("removes h2a sentropic: exit 2 and exactly one stderr line, for every argument", () => {
    for (const args of [["sentropic"], ["sentropic", "login"], ["sentropic", "--help"], ["sentropic", "bind", "ws-1", "--federation", "stage"]]) {
      let out = "";
      let err = "";
      let code = 0;
      const program = new Command().exitOverride();
      registerRemovedSentropicCommand(program, {
        err: (line) => { err += line; }, setExitCode: (value) => { code = value; },
      });
      program.parse(args, { from: "user" });
      expect(out, args.join(" ")).toBe("");
      expect(err, args.join(" ")).toBe("h2a sentropic was removed; use h2a cluster <verb>\n");
      expect(code, args.join(" ")).toBe(2);
    }
  });

  it("appends the redacted authentication state per cluster to status", async () => {
    seedRegistry("stage");
    writeAuth({ server: STAGE_MCP, issuer: STAGE_ISSUER, accessToken: "fixture-access-token", subject: "subject-stage", federation: "stage", resource: STAGE_MCP }, stateDir());
    const run = await cluster(["status"], vi.fn<typeof globalThis.fetch>());
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/^Default cluster: stage\nstage: paired\n/);
    expect(run.out).toContain("signed in as subject-stage");
    expect(run.out).not.toContain("fixture-access-token");
  });
});
