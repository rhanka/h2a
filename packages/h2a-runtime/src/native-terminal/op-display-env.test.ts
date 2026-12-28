import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { NATIVE_TERMINAL_PROTOCOL_VERSION } from "./protocol.js";

const { client, run } = vi.hoisted(() => ({
  client: { ping: vi.fn(), list: async () => [], create: vi.fn(), close: vi.fn() },
  run: vi.fn(async () => "DISPLAY=:2\nWAYLAND_DISPLAY=wayland-2"),
}));
vi.mock("./client.js", () => ({ NativeTerminalClient: { connect: async () => client } }));
vi.mock("./socket-path.js", async (original) => ({
  ...await original<object>(),
  inspectPrivateNativeTerminalSocket: async () => ({ dev: 1, ino: 1 }),
  sameNativeTerminalSocket: () => true,
}));
vi.mock("../interactive-display-env.js", async (original) => {
  const { refreshInteractiveDisplayEnv } = await original<typeof import("../interactive-display-env.js")>();
  return {
    refreshInteractiveDisplayEnv: (env: NodeJS.ProcessEnv, interactive: boolean) =>
      refreshInteractiveDisplayEnv(env, interactive, { platform: "linux", launcherEnv: {}, run }),
  };
});
const { runNativeTerminalOp, closeAllNativeTerminalOpClients } = await import("./op.js");

it("sends fresh display values only in the spawn request, leaving the launch file and reply unchanged", async () => {
  client.ping.mockResolvedValue({ protocolVersion: NATIVE_TERMINAL_PROTOCOL_VERSION, generation: "g", hostPid: 123 });
  const state = { id: "target", pid: 7, status: "running" };
  client.create.mockResolvedValue(state);
  const dir = mkdtempSync(join(tmpdir(), "op-display-env-"));
  const path = join(dir, "env.json");
  const inherited = JSON.stringify({ DISPLAY: ":0" });
  writeFileSync(path, inherited, { mode: 0o600 });
  try {
    const emit = vi.fn();
    const status = await runNativeTerminalOp([
      "node", "op.js", "create", "--socket", join(dir, "host.sock"), "--id", "target", "--cwd", dir,
      "--session-class", "human", "--refresh-display-env", "true", "--env-file", path, "--", "muse",
    ], emit);
    expect(status).toBe(0);
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      env: { DISPLAY: ":2", WAYLAND_DISPLAY: "wayland-2" },
    }));
    expect(readFileSync(path, "utf8")).toBe(inherited);
    expect(emit.mock.calls).toEqual([[state]]);
  } finally {
    closeAllNativeTerminalOpClients();
    rmSync(dir, { recursive: true, force: true });
  }
});
