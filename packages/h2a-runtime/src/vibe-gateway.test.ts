import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  VIBE_GATEWAY_CATALOGUE,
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
  it("maps vibe aliases onto the gateway catalogue", () => {
    expect(resolveVibeGatewayModel("glm-5.3")).toBe("zai-glm-5-3");
    expect(resolveVibeGatewayModel("mistral-large-4")).toBe("mistral-large-4");
    expect(resolveVibeGatewayModel("mistral-medium-3.5")).toBe("mistral-medium-3.5");
    expect(resolveVibeGatewayModel(undefined)).toBeUndefined();
    expect(VIBE_GATEWAY_CATALOGUE).toContain("zai-glm-5-3");
  });

  it("refuses a model the gateway catalogue lacks with a typed error", () => {
    try {
      resolveVibeGatewayModel("deepseek-4.1-flash");
      expect.unreachable("deepseek must be refused on the gateway lane");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("vibe-gateway-model-unsupported");
      expect(String((error as Error).message)).toMatch(/gateway catalogue/i);
    }
  });

  it("writes a lane-local VIBE_HOME whose only provider targets the gateway without token bytes", () => {
    const parent = scratch();
    const home = writeVibeGatewayHome({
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
    expect(home.tokenEnvName).toBe(VIBE_GATEWAY_TOKEN_ENV);
  });
});
