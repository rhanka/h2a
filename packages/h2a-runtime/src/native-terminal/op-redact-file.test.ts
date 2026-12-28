/** #1140 inc 3a: `--redact-file` forwarding on `create`/`launch`, fail-closed against a host without the capability. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isAbsolute, relative } from "node:path";
import { NATIVE_TERMINAL_PROTOCOL_VERSION } from "./protocol.js";

const client = vi.hoisted(() => ({ ping: vi.fn(), list: vi.fn(), create: vi.fn(), close: vi.fn() }));
vi.mock("./client.js", () => ({ NativeTerminalClient: { connect: async () => client } }));
vi.mock("./socket-path.js", async original => ({ ...await original<object>(),
  knownNativeTerminalSocketPaths: () => ["/private/h"],
  inspectPrivateNativeTerminalSocket: async (path: string) => {
    if (!isAbsolute(path)) throw new Error("terminal host socket path must be absolute");
    return { dev: 1, ino: 1 };
  },
  sameNativeTerminalSocket: () => true,
}));
const { runNativeTerminalOp, closeAllNativeTerminalOpClients } = await import("./op.js");

const ping = (extra: Record<string, unknown> = {}) => ({ protocolVersion: NATIVE_TERMINAL_PROTOCOL_VERSION, generation: "g", hostPid: 123, ...extra });
const argv = (op: string, ...flags: string[]) => ["node", "op.js", op, "--socket", "/private/h", "--id", "target", "--cwd", "/private",
  "--env-file", "/dev/null/absent", ...flags, "--", "vibe"];
beforeEach(() => {
  vi.clearAllMocks();
  client.list.mockResolvedValue([]);
  client.create.mockResolvedValue({ id: "target", pid: 7, status: "running" });
});
afterEach(() => closeAllNativeTerminalOpClients());

it("refuses create and launch with --redact-file on a host that does not advertise redactFile", async () => {
  client.ping.mockResolvedValue(ping());
  for (const op of ["create", "launch"]) {
    await expect(runNativeTerminalOp(argv(op, "--redact-file", "/private/auth/redact"), () => {}, new AbortController().signal))
      .rejects.toThrow(/redactFile/u);
  }
  expect(client.create).not.toHaveBeenCalled();
});

it("forwards only the redactFile path on create and launch, and never adopts an existing session for it", async () => {
  client.ping.mockResolvedValue(ping({ redactFile: true }));
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "op-redact-"));
  const envFile = join(dir, "env.json");
  writeFileSync(envFile, JSON.stringify({ H2A_CRED_VAR: "MISTRAL_API_KEY" }), { mode: 0o600 });
  const run = (op: string, ...flags: string[]) => {
    const args = argv(op, "--redact-file", "/private/auth/redact", ...flags);
    args[args.indexOf("--env-file") + 1] = envFile;
    const out: unknown[] = [];
    return runNativeTerminalOp(args, (value) => out.push(value), new AbortController().signal).then(() => out);
  };
  try {
    for (const op of ["create", "launch"]) {
      await run(op);
      expect(client.create).toHaveBeenLastCalledWith(expect.objectContaining({ redactFile: "/private/auth/redact",
        env: { H2A_CRED_VAR: "MISTRAL_API_KEY" } }));
    }
    client.create.mockClear();
    client.list.mockResolvedValue([{ id: "target", status: "running", socketPath: "/private/h", pid: 5 }]);
    const out = await run("launch");
    expect(out).toEqual([expect.objectContaining({ code: "native-name-collision" })]);
    expect(client.create).not.toHaveBeenCalled();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("admits, creates and launches a companion beside its running parent", async () => {
  client.ping.mockResolvedValue(ping({ launchFence: true }));
  client.list.mockResolvedValue([{ id: "target", status: "running", pid: 5 }]);
  const out: unknown[] = [];
  const emit = (value: unknown) => out.push(value);
  await runNativeTerminalOp(["node", "op.js", "admit", "--id", "target.h2a", "--launch-socket", "/private/h"], emit);
  expect(out).toEqual([{ admitted: true }]);
  await runNativeTerminalOp(["node", "op.js", "admit", "--id", "target.h2a", "--launch-socket", "/private/other"], emit);
  expect(out.at(-1)).toMatchObject({ code: "native-name-collision", id: "target" });
  for (const op of ["create", "launch"]) {
    await runNativeTerminalOp(["node", "op.js", op, "--socket", "/private/h", "--id", "target.h2a",
      "--cwd", "/private", "--", "fixture"], emit);
    expect(client.create).toHaveBeenLastCalledWith(expect.objectContaining({ id: "target.h2a" }));
    client.create.mockClear();
  }
});

it.each(["create", "launch"])("uses the same admission rules for a relative %s socket", async (op) => {
  client.ping.mockResolvedValue(ping());
  const socket = relative(process.cwd(), "/private/h");
  const run = (emit: (value: unknown) => void) => runNativeTerminalOp([
    "node", "op.js", op, "--socket", socket, "--id", "target.h2a", "--cwd", "/private", "--", "fixture",
  ], emit);
  client.list.mockResolvedValue([{ id: "target", status: "running" }]);
  expect(await run(vi.fn())).toBe(0);
  expect(client.create).toHaveBeenCalledOnce();
  client.create.mockClear();
  client.list.mockResolvedValue([{ id: "target.h2a", status: "running" }]);
  const emit = vi.fn();
  if (op === "launch") {
    expect(await run(emit)).toBe(0);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code: "native-name-collision", socketPath: "/private/h" }));
  } else {
    await expect(run(emit)).rejects.toThrow(/possible name collision/);
  }
  expect(client.create).not.toHaveBeenCalled();
});

it("checks the companion name for a base admission even without --sidecar", async () => {
  client.ping.mockResolvedValue(ping());
  client.list.mockResolvedValue([{ id: "target.h2a", status: "running", pid: 5 }]);
  const emit = vi.fn();
  await runNativeTerminalOp(["node", "op.js", "admit", "--id", "target"], emit);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code: "native-name-collision", id: "target.h2a" }));
});

it.each(["admit", "create", "launch"])("refuses invalid companion arguments in %s", async (op) => {
  for (const [id, flags] of [
    ["target", ["--sidecar", "other.h2a"]],
    ["target.h2a", ["--sidecar", "target.h2a.h2a"]],
    ["target.h2a.h2a", []],
  ] as const) {
    await expect(runNativeTerminalOp(["node", "op.js", op, "--socket", "/private/h",
      "--id", id, ...flags, "--cwd", "/private", "--", "fixture"], vi.fn())).rejects.toThrow(/companion/u);
  }
  expect(client.create).not.toHaveBeenCalled();
});

it.each(["create", "launch"])("fences %s by default and preserves caller fences", async (op) => {
  client.ping.mockResolvedValue(ping({ launchFence: true }));
  const run = (...flags: string[]) => runNativeTerminalOp(["node", "op.js", op, "--socket", "/private/h",
    "--id", "target", "--cwd", "/private", ...flags, "--", "fixture"], vi.fn());
  await run();
  expect(client.create).toHaveBeenLastCalledWith(expect.objectContaining({
    launchFence: { generation: "g", incarnation: expect.stringMatching(/^[a-f0-9-]{36}$/u) },
  }));
  const incarnation = "12345678-1234-1234-1234-123456789abc";
  client.create.mockImplementation(async ({ launchFence }) => {
    if (launchFence.generation !== "g") throw new Error("stale launch generation");
    return { id: "target", pid: 7, status: "running" };
  });
  await expect(run("--generation", "stale")).rejects.toThrow("stale launch generation");
  await expect(run("--generation", "stale", "--incarnation", incarnation)).rejects.toThrow("stale launch generation");
  await run("--generation", "g", "--incarnation", incarnation);
  expect(client.create).toHaveBeenLastCalledWith(expect.objectContaining({ launchFence: { generation: "g", incarnation } }));
});
