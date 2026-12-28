/**
 * #1140 inc 3a: native launches with a prepared lane credential injection pass only non-secret H2A_CRED_* metadata in
 * env.json plus the `--redact-file` path, never adopt an existing session, and remove the handoff on any launch failure.
 * Fictitious values only; the native host operation is mocked, nothing is launched.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ operation: vi.fn(), close: vi.fn(), probe: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", async original => ({ ...await original<object>(), spawnSync: native.spawnSync }));
vi.mock("./native-terminal/op.js", () => ({
  runNativeTerminalOp: native.operation, closeAllNativeTerminalOpClients: native.close, probeNativeSession: native.probe,
}));
vi.mock("./proc-cpu.js", async original => ({ ...await original<object>(), readWorkerPid: () => undefined }));
const { softRespawnNativeSessionIfIncarnation, startNativeSession, startNativeSessionSingleShot } = await import("./native-host.js");
type Injection = NonNullable<Parameters<typeof startNativeSession>[5]>["credentialInjection"];

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "native-cred-"));
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "REMOTE_CLI_CONFIG_HOME"]) vi.stubEnv(key, root);
  vi.stubEnv("MISTRAL_API_KEY", "fict-ambient-stale");
  vi.stubEnv("VIBE_API_KEY", "fict-ambient-other");
  vi.clearAllMocks();
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

function injection(cleanup = vi.fn()): NonNullable<Injection> {
  const laneAuthDir = join(root, "lane-auth");
  return {
    profile: "vibe", laneAuthDir, secretFile: join(laneAuthDir, "secret"), redactFile: join(laneAuthDir, "redact"),
    credentialVar: "MISTRAL_API_KEY", unsetVars: ["VIBE_API_KEY"], pairs: {}, cleanup,
    env: { H2A_CRED_DIR: laneAuthDir, H2A_CRED_FILE: join(laneAuthDir, "secret"), H2A_CRED_VAR: "MISTRAL_API_KEY",
      H2A_CRED_UNSET: "VIBE_API_KEY" },
  };
}

const flag = (argv: readonly string[], name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
function expectCredentialLaunch(argv: readonly string[], env: Record<string, string>, cred: NonNullable<Injection>) {
  expect(flag(argv, "--redact-file")).toBe(cred.redactFile);
  expect(env).toMatchObject(cred.env);
  expect(env).not.toHaveProperty("MISTRAL_API_KEY");
  expect(env).not.toHaveProperty("VIBE_API_KEY");
  expect(JSON.stringify([argv, env])).not.toContain("fict-ambient");
}

describe("native launch credential injection (#1140 inc 3a)", () => {
  it("single-shot launch forwards H2A_CRED_* metadata and --redact-file, refuses adoption, and keeps the handoff on success", async () => {
    const cred = injection();
    let seen: { argv: string[]; env: Record<string, string> } | undefined;
    native.operation.mockImplementation(async (argv: string[], emit) => {
      seen = { argv, env: JSON.parse(readFileSync(flag(argv, "--env-file")!, "utf8")) as Record<string, string> };
      emit({ pid: 321, generation: "g", incarnation: "single-shot", socketPath: join(root, "h") });
      return 0;
    });
    await expect(startNativeSessionSingleShot("vibe", "vibe", root, [], "cred-lane", { credentialInjection: cred }))
      .resolves.toMatchObject({ pid: 321, socketPath: join(root, "h"), generation: "g", incarnation: "single-shot" });
    expectCredentialLaunch(seen!.argv, seen!.env, cred);
    expect(flag(seen!.argv, "--refuse-existing")).toBe("true");
    expect(cred.cleanup).not.toHaveBeenCalled();
  });

  it("single-shot launch removes the handoff on failure and surfaces a stuck removal with the launch error", async () => {
    native.operation.mockImplementation(async (_argv: string[], emit) => { emit({ code: "native-name-collision", id: "h2a-cred-lane" }); return 0; });
    const cred = injection();
    await expect(startNativeSessionSingleShot("vibe", "vibe", root, [], "cred-lane", { credentialInjection: cred }))
      .rejects.toThrow("already exists");
    expect(cred.cleanup).toHaveBeenCalledOnce();
    const stuck = new Error("cleanup stuck: lane-auth");
    const failing = injection(vi.fn(() => { throw stuck; }));
    const error = await startNativeSessionSingleShot("vibe", "vibe", root, [], "cred-lane", { credentialInjection: failing })
      .then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[1]).toBe(stuck);
  });

  it("synchronous launch forwards the same metadata, refuses an existing session, and removes the handoff when it refuses", () => {
    let existing = false;
    let seen: { argv: string[]; env: Record<string, string> } | undefined;
    native.spawnSync.mockImplementation((_command: string, argv: string[]) => {
      const operation = argv[1];
      let payload: unknown = {};
      if (operation === "probe") payload = existing
        ? { verdict: "live", state: { id: "h2a-cred-lane", pid: 99, status: "running" } } : { verdict: "dead" };
      if (operation === "ensure-host") payload = { hostPid: 1, socketPath: "/test", generation: "g", launchFence: true };
      if (operation === "admit") payload = { admitted: true };
      if (operation === "create") {
        seen = { argv, env: JSON.parse(readFileSync(flag(argv, "--env-file")!, "utf8")) as Record<string, string> };
        payload = { id: "h2a-cred-lane", pid: 123, status: "running", generation: "g", incarnation: "sync" };
      }
      return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
    });
    const cred = injection();
    expect(startNativeSession("vibe", "vibe", root, [], "cred-lane", { credentialInjection: cred }))
      .toMatchObject({ pid: 123, socketPath: "/test", generation: "g", incarnation: "sync" });
    expectCredentialLaunch(seen!.argv, seen!.env, cred);
    expect(cred.cleanup).not.toHaveBeenCalled();
    existing = true;
    const refused = injection();
    expect(() => startNativeSession("vibe", "vibe", root, [], "cred-lane", { credentialInjection: refused })).toThrow("already exists");
    expect(refused.cleanup).toHaveBeenCalledOnce();
  });

  it("soft respawn refuses credential injection before any host operation (no unscrubbed env)", () => {
    const cred = injection();
    expect(() => softRespawnNativeSessionIfIncarnation(
      "vibe", "vibe", root, [], "cred-lane",
      { name: "h2a-cred-lane", generation: "gen-1", incarnation: "inc-1" },
      { credentialInjection: cred },
    )).toThrow(/credential injection is unsupported on soft respawn/);
    expect(native.operation).not.toHaveBeenCalled();
    expect(native.spawnSync).not.toHaveBeenCalled();
  });
});
