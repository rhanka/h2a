// Remote V6 increment 02 review 1 (design §1 P, §4 row 02): `h2a cluster login` RED: silent preprod.
// A fresh, unconfigured login must not resolve the built-in preprod address nor start OAuth there.
// Fixture only: the fetch is a spy that refuses, so no network call leaves the test.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerClusterCommand } from "./cluster-registry.js";
import { SENTROPIC_ENVIRONMENTS } from "./publish-config.js";

// Absent at start: no user config, no registry and no default cluster. The registry import may create it.
const HOME = join(process.cwd(), "tmp", "cluster-login-qualification-absent-home");
const clean = () => { rmSync(HOME, { recursive: true, force: true }); };
beforeEach(clean);
afterEach(clean);

async function login(args: string[]) {
  const err: string[] = [];
  let code = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error("offline fixture"); });
  const openBrowser = vi.fn(() => false);
  const program = new Command().exitOverride();
  registerClusterCommand(program, {
    path: join(HOME, "clusters.json"),
    err: (line) => { err.push(line); },
    setExitCode: (c) => { code = c; },
    sentropic: {
      env: { H2A_SENTROPIC_HOME: HOME }, homeDir: () => HOME, fetch, openBrowser, now: () => Date.now(),
      err: (line) => { err.push(line); }, setExitCode: (c) => { code = c; },
    },
  });
  await program.parseAsync(["node", "h2a", "cluster", "login", "--no-browser", ...args]);
  return { code, err: err.join(""), urls: fetch.mock.calls.map(([url]) => String(url)), openBrowser };
}

describe("h2a cluster login — no silent preprod", () => {
  it("refuses a fresh unconfigured login before any OAuth call", async () => {
    const run = await login([]);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/explicit qualification/u);
    expect(run.urls).toEqual([]);
    expect(run.openBrowser).not.toHaveBeenCalled();
  });

  it("targets preprod only on the explicit qualification flag", async () => {
    const run = await login(["--preprod"]);
    expect(run.urls[0]?.startsWith(`${SENTROPIC_ENVIRONMENTS.preprod.issuer}/`)).toBe(true);
  });
});
