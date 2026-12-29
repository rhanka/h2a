// Remote V6 increment 02 review 2 (design §1 P, §4 row 02): `h2a cluster login` RED: silent preprod.
// No built-in preprod address and no fallback: login resolution reaches a preprod target only from a verified
// qualification profile named by the explicit `--preprod <clusterId>` choice. Source-gap P: the profile
// candidates are injected fixtures. The fetch is a spy that refuses, so no network call leaves the test.
// Fictitious hosts and keys only.
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerClusterCommand } from "./cluster-registry.js";
import {
  authFilePath,
  readAuth,
  serverKey,
  writeAuth,
  type SentropicAuthToken,
  configAuthScope,
  qualificationPublishConfig,
  resolveAllPublishConfigs,
  resolvePublishConfig,
  SENTROPIC_ENVIRONMENTS,
  type SentropicPublishConfig,
} from "@sentropic/cluster-mesh/workstation/enrolment-client";
import type { RemoteProfileCandidate } from "./remote-chooser.js";
import type { RemoteClientProfile } from "./remote-profile.js";
import { bindingsDir, writeBinding } from "./workspace-binding.js";

// Absent at start: no user config, no registry and no default cluster. The registry import may create it.
const HOME = join(process.cwd(), "tmp", "cluster-login-qualification-absent-home");
const ENV = { H2A_SENTROPIC_HOME: HOME };
const clean = () => { rmSync(HOME, { recursive: true, force: true }); };
beforeEach(clean);
afterEach(clean);

const keys = generateKeyPairSync("ed25519");
const QUAL_HOST = "remote.preprod.qual.example";
function qualification(trusted = keys): RemoteProfileCandidate {
  const bytes = Buffer.from(JSON.stringify({
    version: 1, profile: "qualification", clusterId: "acme-qual", meshId: "mesh-preprod", tenantId: "tenant-acme",
    publicOrigin: `https://${QUAL_HOST}`, issuer: `https://id.${QUAL_HOST}`, trunkUrl: `wss://${QUAL_HOST}/trunk/v1`,
    revision: 1, expiresAt: "2099-01-01T00:00:00.000Z", subjectClaim: "sub", oauthClientId: "h2a-remote",
    audience: `https://${QUAL_HOST}/api/v1/mcp`, scopes: ["openid", "offline_access"],
  }));
  const publicKey = (trusted.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
  const signature = sign(null, bytes, keys.privateKey).toString("base64");
  return { bytes, trust: { kind: "signed", publicKey, signature }, authority: { profile: "qualification", clusterId: "acme-qual" } };
}

async function login(args: string[], { env = ENV, remoteProfiles = [] as RemoteProfileCandidate[], verb = "login", workspace = "local-ws-fixture" } = {}) {
  const err: string[] = [];
  const out: string[] = [];
  let code = 0;
  // Discovery of the fixture issuer only; anything else (and every non-fixture host) is refused offline.
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    const issuer = `https://id.${QUAL_HOST}`;
    if (!String(url).startsWith(`${issuer}/.well-known/`)) throw new Error("offline fixture");
    return new Response(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      code_challenge_methods_supported: ["S256"], scopes_supported: ["openid", "offline_access"], grant_types_supported: ["authorization_code", "refresh_token"] }));
  });
  const openBrowser = vi.fn((_url: string) => false);
  const program = new Command().exitOverride();
  registerClusterCommand(program, {
    path: join(HOME, "clusters.json"),
    err: (line) => { err.push(line); },
    setExitCode: (c) => { code = c; },
    sentropic: {
      env, homeDir: () => HOME, fetch, openBrowser, now: () => Date.now(), remoteProfiles: () => remoteProfiles,
      err: (line) => { err.push(line); }, setExitCode: (c) => { code = c; },
      out: (line: string) => { out.push(line); }, cwd: () => HOME, resolveWorkspace: () => workspace,
    } as never,
  });
  await program.parseAsync(["node", "h2a", "cluster", verb, ...args]);
  return { code, out: out.join(""), err: err.join(""), urls: fetch.mock.calls.map(([url]) => String(url)), openBrowser };
}

describe("h2a cluster login — no built-in preprod and no fallback", () => {
  it("login resolution has no built-in preprod target and selects nothing by itself", () => {
    expect(Object.keys(SENTROPIC_ENVIRONMENTS)).toEqual(["prod"]);
    const all = resolveAllPublishConfigs(ENV, HOME, { federation: "prod", userConfig: {} }).federations;
    expect(all.map(({ federation }) => federation)).toEqual(["prod"]);
    expect(all.some(({ issuer, mcpUrl }) => /preprod/u.test(issuer + mcpUrl))).toBe(false);
    expect(() => resolvePublishConfig(ENV, HOME)).toThrow(/no cluster selected/u);
    expect(() => resolvePublishConfig(ENV, HOME, { preprod: true })).toThrow();
  });

  it("refuses a fresh unconfigured login before any OAuth call or browser launch", async () => {
    const run = await login([]);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/no cluster selected/u);
    expect(run.urls).toEqual([]);
    expect(run.openBrowser).not.toHaveBeenCalled();
  });

  it("refuses --preprod without a verified qualification profile, the flag notwithstanding", async () => {
    for (const remoteProfiles of [[], [qualification(generateKeyPairSync("ed25519"))]]) {
      const run = await login(["--preprod", "acme-qual"], { remoteProfiles });
      expect(run.code).toBe(1);
      expect(run.err).toMatch(/verified profile/u);
      expect(run.urls).toEqual([]);
      expect(run.openBrowser).not.toHaveBeenCalled();
    }
  });

  it("refuses a configured preprod target that no qualification profile backs", async () => {
    mkdirSync(HOME, { recursive: true });
    const config = join(HOME, "config.json");
    writeFileSync(config, JSON.stringify({ federations: [{ name: "qual", issuer: `https://id.${QUAL_HOST}`, mcpUrl: `https://${QUAL_HOST}/api/v1/mcp`, clientId: "h2a-remote" }] }));
    const env = { ...ENV, H2A_SENTROPIC_CONFIG: config };
    for (const args of [["--federation", "qual"], ["--cluster", "qual"]]) {
      const run = await login(args, { env });
      expect(run.code).toBe(1);
      expect(run.err).toMatch(/qualification profile/u);
      expect(run.urls).toEqual([]);
    }
  });

  it("reaches only the verified qualification fixture on the explicit qualification choice, with its client, audience and scopes", async () => {
    const run = await login(["--preprod", "acme-qual", "--timeout", "1"], { remoteProfiles: [qualification()] });
    expect(run.urls.length).toBeGreaterThan(0);
    expect(run.urls.every((url) => url.startsWith(`https://id.${QUAL_HOST}/`))).toBe(true);
    const authorize = new URL(String(run.openBrowser.mock.calls[0]?.[0]));
    expect(authorize.origin + authorize.pathname).toBe(`https://id.${QUAL_HOST}/authorize`);
    expect(authorize.searchParams.get("client_id")).toBe("h2a-remote");
    expect(authorize.searchParams.get("resource")).toBe(`https://${QUAL_HOST}/api/v1/mcp`);
    expect(authorize.searchParams.get("scope")?.split(" ").sort()).toEqual(["offline_access", "openid"]);
  });

  it("a preprod entry in the catalog blocks only its own selection, never an unrelated explicit target", async () => {
    const userConfig = { federations: [{ name: "qual", issuer: `https://id.${QUAL_HOST}`, mcpUrl: `https://${QUAL_HOST}/api/v1/mcp`, clientId: "h2a-remote" }] };
    expect(resolvePublishConfig(ENV, HOME, { federation: "prod", userConfig }).federation).toBe("prod");
    expect(() => resolvePublishConfig(ENV, HOME, { federation: "qual", userConfig })).toThrow(/qualification profile/u);
  });

  it("keeps qualification credentials apart from Pages and from every other qualification cluster", () => {
    const profile = (clusterId: string, tenantId: string, oauthClientId: string) => ({ profile: "qualification", clusterId, tenantId, oauthClientId,
      issuer: `https://id.${QUAL_HOST}`, audience: `https://${QUAL_HOST}/api/v1/mcp`, scopes: ["openid"] }) as unknown as RemoteClientProfile;
    const a = qualificationPublishConfig(profile("acme-qual", "tenant-acme", "h2a-remote"), ENV, HOME);
    const b = qualificationPublishConfig(profile("beta-qual", "tenant-beta", "h2a-beta"), ENV, HOME);
    const pagesDir = resolvePublishConfig(ENV, HOME, { federation: "prod", userConfig: {} }).stateDir;
    // What a successful login stores for its config (publish-client login), into that config's directory.
    const record = (config: SentropicPublishConfig, accessToken: string): SentropicAuthToken => ({ server: config.server, issuer: config.issuer,
      federation: config.federation, resource: config.mcpUrl, accessToken, expiresAt: "2099-01-01T00:00:00.000Z", subject: "user-fixture" });
    const pagesScope = { federation: "preprod", issuer: a.issuer, resource: a.mcpUrl };
    writeAuth({ ...record(a, "pages-token"), ...pagesScope }, pagesDir);
    writeAuth(record(a, "acme-token"), a.stateDir);
    writeAuth(record(b, "beta-token"), b.stateDir);
    expect(readAuth(configAuthScope(a), a.stateDir)?.accessToken).toBe("acme-token");
    expect(readAuth(configAuthScope(b), b.stateDir)?.accessToken).toBe("beta-token");
    expect(readAuth(pagesScope, pagesDir)?.accessToken).toBe("pages-token");
  });

  it("production status succeeds and leaves the credentials of an inactive preprod catalog entry untouched", async () => {
    const qual = { name: "qual", issuer: `https://id.${QUAL_HOST}`, mcpUrl: `https://${QUAL_HOST}/api/v1/mcp`, clientId: "h2a-remote" };
    mkdirSync(join(HOME, ".config", "sentropic", "h2a"), { recursive: true });
    writeFileSync(join(HOME, ".config", "sentropic", "h2a", "config.json"), JSON.stringify({ sentropic: { federations: [qual] } }));
    // A legacy origin-keyed record that a read of "qual" would migrate into the qual namespace.
    writeFileSync(authFilePath(HOME), `${JSON.stringify({ [serverKey(qual.mcpUrl)]: { server: serverKey(qual.mcpUrl), issuer: qual.issuer, federation: "qual",
      resource: qual.mcpUrl, accessToken: "qual-legacy-token", expiresAt: "2099-01-01T00:00:00.000Z", subject: "user-fixture" } }, null, 2)}\n`, { mode: 0o600 });
    const before = readFileSync(authFilePath(HOME), "utf8");
    const run = await login(["--federation", "prod", "--json"], { verb: "status" });
    expect(run.code).toBe(0);
    const status = JSON.parse(run.out) as { federation: string; federations: { federation: string }[] };
    expect(status.federation).toBe("prod");
    expect(status.federations.map(({ federation }) => federation)).toEqual(["prod"]);
    expect(readFileSync(authFilePath(HOME), "utf8")).toBe(before);
    expect(run.urls).toEqual([]);
  });
  it("status migrates nothing for a non-selected federation: its legacy token and workspace binding keep their bytes", async () => {
    const company = { name: "company", issuer: "https://id.company.example", mcpUrl: "https://mcp.company.example/api/v1/mcp", clientId: "h2a-company" };
    const workspace = `ws:${"a".repeat(64)}`;
    mkdirSync(join(HOME, ".config", "sentropic", "h2a"), { recursive: true });
    writeFileSync(join(HOME, ".config", "sentropic", "h2a", "config.json"), JSON.stringify({ sentropic: { federations: [company] } }));
    // Legacy origin-keyed records that a scoped read of "company" would migrate into its federation namespace.
    writeFileSync(authFilePath(HOME), `${JSON.stringify({ [serverKey(company.mcpUrl)]: { server: serverKey(company.mcpUrl), issuer: company.issuer, federation: "company",
      resource: company.mcpUrl, accessToken: "company-legacy-token", expiresAt: "2099-01-01T00:00:00.000Z", subject: "user-fixture" } }, null, 2)}\n`, { mode: 0o600 });
    writeBinding({ localWorkspace: workspace, federation: "company", server: company.mcpUrl, workspaceId: "ws-company-fixture", subject: "user-fixture", boundAt: "2026-01-01T00:00:00.000Z" }, HOME);
    const snapshot = () => [readFileSync(authFilePath(HOME), "utf8"),
      ...readdirSync(bindingsDir(HOME)).sort().map((name) => `${name}=${readFileSync(join(bindingsDir(HOME), name), "utf8")}`)];
    const before = snapshot();
    const run = await login(["--federation", "prod", "--json"], { verb: "status", workspace });
    expect(run.code).toBe(0);
    const status = JSON.parse(run.out) as { federations: { federation: string; binding: { workspaceId: string } | null; bindingProblem: string | null }[] };
    expect(status.federations.map(({ federation }) => federation)).toEqual(["prod", "company"]);
    expect(status.federations[1]).toMatchObject({ binding: { workspaceId: "ws-company-fixture" }, bindingProblem: null });
    expect(snapshot()).toEqual(before);
    expect(run.urls).toEqual([]);
  });
  it("every cluster status variant writes nothing: the whole fixture HOME tree keeps its bytes, the absent registry stays absent", async () => {
    const company = { name: "company", issuer: "https://id.company.example", mcpUrl: "https://mcp.company.example/api/v1/mcp", clientId: "h2a-company" };
    const workspace = `ws:${"b".repeat(64)}`;
    mkdirSync(join(HOME, ".config", "sentropic", "h2a"), { recursive: true });
    writeFileSync(join(HOME, ".config", "sentropic", "h2a", "config.json"), JSON.stringify({ sentropic: { federations: [company] } }));
    // Legacy origin-keyed token and legacy (unscoped) binding slot: both are migrated by a writing read.
    writeFileSync(authFilePath(HOME), `${JSON.stringify({ [serverKey(company.mcpUrl)]: { server: serverKey(company.mcpUrl), issuer: company.issuer, federation: "company",
      resource: company.mcpUrl, accessToken: "company-legacy-token", expiresAt: "2099-01-01T00:00:00.000Z", subject: "user-fixture" } }, null, 2)}\n`, { mode: 0o600 });
    writeBinding({ localWorkspace: workspace, server: company.mcpUrl, workspaceId: "ws-company-fixture", subject: "user-fixture", boundAt: "2026-01-01T00:00:00.000Z" }, HOME);
    const tree = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? [`${path}/`, ...tree(path)] : [`${path}=${readFileSync(path, "utf8")}`];
    });
    const variants = [[], ["--json"], ["--federation", "company"], ["--federation", "company", "--json"], ["--cluster", "company"], ["--cluster", "company", "--json"], ["--federation", "prod"], ["--federation", "prod", "--json"]];
    for (const registry of [undefined, { version: 1, defaultAlias: "prod", clusters: [{ alias: "prod", clusterId: null, discoveryUrl: null, issuer: company.issuer,
      resources: { mcp: company.mcpUrl }, endpoints: { mcp: company.mcpUrl }, trust: "predefined", pairedAt: null }] }]) {
      if (registry !== undefined) writeFileSync(join(HOME, "clusters.json"), `${JSON.stringify(registry, null, 2)}\n`);
      const before = tree(HOME);
      for (const args of variants) {
        await login(args, { verb: "status", workspace });
        expect({ args, tree: tree(HOME) }).toEqual({ args, tree: before });
      }
    }
    const bound = JSON.parse((await login(["--federation", "company", "--json"], { verb: "status", workspace })).out) as { binding: { workspaceId: string } | null; bindingProblem: string | null };
    expect(bound.binding?.workspaceId).toBe("ws-company-fixture");
    expect(bound.bindingProblem).toBeNull();
  });
  it("a stored config whose default is the retired built-in preprod keeps explicit selections and never resolves that default implicitly", async () => {
    const staging = { name: "staging", issuer: "https://id.staging.example", mcpUrl: "https://mcp.staging.example/api/v1/mcp", clientId: "h2a-staging" };
    const write = (defaultFederation: string) => { mkdirSync(join(HOME, ".config", "sentropic", "h2a"), { recursive: true });
      writeFileSync(join(HOME, ".config", "sentropic", "h2a", "config.json"), JSON.stringify({ sentropic: { defaultFederation, federations: [staging] } })); };
    write("preprod");
    for (const name of ["staging", "prod"]) {
      const run = await login(["--federation", name, "--json"], { verb: "status" });
      expect(run.code).toBe(0);
      expect((JSON.parse(run.out) as { federation: string }).federation).toBe(name);
    }
    const implicit = await login(["--json"], { verb: "status" });
    expect(implicit.code).toBe(1);
    expect(implicit.err).toMatch(/no cluster selected/u);
    write("ghost");
    expect((await login(["--federation", "staging", "--json"], { verb: "status" })).code).toBe(1);
  });
});
