import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { writeAuth } from "./auth-token.js";
import { pilotLinkStationForH2a } from "./pilot-link-station.js";
import { SENTROPIC_ENVIRONMENTS } from "./publish-config.js";

// Fictitious tokens: the audience and issuer claims are the only parts the federation guard reads.
// No built-in preprod and no fallback (Remote V6 §1 P): the station targets the selected built-in prod entry.
const PROD = { federation: "prod", issuer: SENTROPIC_ENVIRONMENTS.prod.issuer, resource: SENTROPIC_ENVIRONMENTS.prod.mcpUrl };
const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const fictitiousJwt = (aud: string): string => `${part({ alg: "EdDSA", typ: "JWT" })}.${part({ aud, iss: PROD.issuer })}.${part("fictitious")}`;

test("the pilot link station is bound to the federation's resource server and hands out its bearer only", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "h2a-pilot-station-"));
  const stateDir = join(homeDir, "state");
  try {
    expect(() => pilotLinkStationForH2a({ env: { H2A_SENTROPIC_HOME: stateDir }, homeDir })).toThrow(/no cluster selected/);
    const station = pilotLinkStationForH2a({ env: { H2A_SENTROPIC_HOME: stateDir, H2A_SENTROPIC_FEDERATION: "prod" }, homeDir });
    expect(station.server).toBe(new URL(PROD.resource).origin);
    await expect(station.credential()).resolves.toBeUndefined();
    const record = { ...PROD, server: station.server, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    writeAuth({ ...record, accessToken: fictitiousJwt("https://other.example/api/v1/mcp") }, stateDir);
    await expect(station.credential(), "a token minted for another audience is not handed out").resolves.toBeUndefined();
    const bearer = fictitiousJwt(PROD.resource);
    writeAuth({ ...record, accessToken: bearer }, stateDir);
    await expect(station.credential()).resolves.toBe(bearer);
    expect(() => pilotLinkStationForH2a({ env: { H2A_SENTROPIC_FEDERATION: "not-declared" }, homeDir })).toThrow(/not-declared/);
  } finally { rmSync(homeDir, { recursive: true, force: true }); }
}, 30_000);
