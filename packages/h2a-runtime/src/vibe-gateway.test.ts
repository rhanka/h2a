import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { listModelProfilesByProvider } from "@sentropic/cluster-mesh/llm-mesh";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  vibeGatewayCatalogue,
  VIBE_GATEWAY_TOKEN_ENV,
  resolveVibeGatewayModel,
  writeVibeGatewayHome,
} from "../dist/vibe-gateway.js";

let root = "";
beforeEach(() => {
  const sandbox = join(process.cwd(), ".tmp");
  mkdirSync(sandbox, { recursive: true });
  root = realpathSync(mkdtempSync(join(sandbox, "vibe-gw-")));
});
afterEach(() => {
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => root;

describe("vibe gateway lane (red-first)", () => {
  it("derives its catalogue from the installed llm-mesh mistral provider", async () => {
    const installed = listModelProfilesByProvider("mistral").map((profile) => profile.modelId);
    expect([...(await vibeGatewayCatalogue())]).toEqual(installed);
    expect(await vibeGatewayCatalogue()).toContain("deepseek-v4-1-flash-1017");
    expect(await vibeGatewayCatalogue()).toContain("zai-glm-5-3-flash");
  });

  it("maps vibe aliases onto the gateway catalogue", async () => {
    expect(await resolveVibeGatewayModel("glm-5.3")).toBe("zai-glm-5-3");
    expect(await resolveVibeGatewayModel("glm-5.3-flash")).toBe("zai-glm-5-3-flash");
    expect(await resolveVibeGatewayModel("deepseek-4.1-flash")).toBe("deepseek-v4-1-flash-1017");
    expect(await resolveVibeGatewayModel("deepseek-v4-1-flash-1017")).toBe("deepseek-v4-1-flash-1017");
    expect(await resolveVibeGatewayModel("mistral-large-4")).toBe("mistral-large-4");
    expect(await resolveVibeGatewayModel(undefined)).toBeUndefined();
  });

  it("refuses a model the installed catalogue lacks with a typed error", async () => {
    for (const absent of ["gpt-5.6-sol", "claude-opus-5", "mistral-tiny-1999"]) {
      try {
        await resolveVibeGatewayModel(absent);
        expect.unreachable(`${absent} must be refused on the gateway lane`);
      } catch (error) {
        expect((error as { code?: string }).code).toBe("vibe-gateway-model-unsupported");
        expect(String((error as Error).message)).toMatch(/catalogue/i);
      }
    }
  });

  it("writes a lane-local VIBE_HOME whose only provider targets the gateway without token bytes", async () => {
    const parent = scratch();
    const home = await writeVibeGatewayHome({
      parentDir: parent,
      sessionName: "gw-lane",
      baseUrl: "http://localhost:3002",
      model: "zai-glm-5-3",
    });
    expect(home.vibeHome.startsWith(parent)).toBe(true);
    expect((statSync(home.vibeHome).mode & 0o777).toString(8)).toBe("700");
    const configPath = join(home.vibeHome, "config.toml");
    expect((statSync(configPath).mode & 0o777).toString(8)).toBe("600");
    const body = readFileSync(configPath, "utf8");
    expect(body).toMatch(/api_base = "http:\/\/localhost:3002\/v1"/);
    expect(body).toMatch(new RegExp(`api_key_env_var = "${VIBE_GATEWAY_TOKEN_ENV}"`));
    expect(body).not.toMatch(/api\.mistral\.ai/);
    expect(body).not.toMatch(/sk-/);
    expect((body.match(/\[\[providers\]\]/g) ?? []).length).toBe(1);
    expect((body.match(/\[\[models\]\]/g) ?? []).length).toBe((await vibeGatewayCatalogue()).length);
    expect(home.tokenEnvName).toBe(VIBE_GATEWAY_TOKEN_ENV);
  });
});

describe("vibe gateway lane stays off the direct path (red-first)", () => {
  it("never imports the llm-mesh catalogue until a gateway caller asks for it", async () => {
    // vibe-gateway.ts is loaded by vibe-headless.ts, which the DIRECT path
    // loads too: a direct Vibe launch must not pull in the packaged catalogue.
    // The catalogue sits behind its own module, so mocking that module proves
    // the import graph: it stays untouched until vibeGatewayCatalogue() runs.
    vi.resetModules();
    vi.doMock("../dist/vibe-gateway-catalogue.js", () => ({
      get installedMistralCatalogue(): () => readonly string[] {
        throw new Error("FICTIONAL llm-mesh catalogue unavailable");
      },
    }));
    try {
      const lane = await import("../dist/vibe-gateway.js");
      expect(typeof lane.writeVibeGatewayHome).toBe("function");
      expect(typeof lane.resolveVibeGatewayModel).toBe("function");
      // A direct lane resolves no model and never reaches the package.
      await expect(lane.resolveVibeGatewayModel(undefined)).resolves.toBeUndefined();
      // Only a gateway caller that reads the catalogue touches it — lazily,
      // so the refusal surfaces as a rejection rather than at import time.
      await expect(lane.vibeGatewayCatalogue()).rejects.toThrow(/FICTIONAL/);
    } finally {
      vi.doUnmock("../dist/vibe-gateway-catalogue.js");
      vi.resetModules();
    }
  });
});
