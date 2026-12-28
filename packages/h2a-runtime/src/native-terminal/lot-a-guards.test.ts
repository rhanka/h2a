import { afterEach, expect, it, vi } from "vitest";
import { parseNativeTerminalHostArgs } from "./process.js";
import { NativeTerminalHostSupervisor } from "./supervisor.js";
import { runNativeTerminalOp } from "./op.js";

const connect = vi.hoisted(() => vi.fn(async () => { throw new Error("unexpected connect"); }));
vi.mock("./client.js", () => ({ NativeTerminalClient: { connect } }));

afterEach(() => {
  vi.unstubAllEnvs();
  connect.mockClear();
});

const reserve = "/private/native-terminal.lf2.sock";
const pairAndCustom = ["/private/native-terminal.sock", "/private/native-terminal.lf1.sock", "/private/custom.sock"];

it("refuses reserve host arguments and supervisor construction, accepting pair and custom paths", () => {
  const parse = (socketPath: string) => parseNativeTerminalHostArgs(["node", "host.js", "--socket", socketPath]);
  const supervisor = (socketPath: string) =>
    new NativeTerminalHostSupervisor({ socketPath, replayBytesPerSession: 4096 });
  expect(() => parse(reserve)).toThrow(/launches are disabled/);
  expect(() => supervisor(reserve)).toThrow(/launches are disabled/);
  for (const path of pairAndCustom) {
    expect(parse(path).socketPath).toBe(path);
    expect(() => supervisor(path)).not.toThrow();
  }
});

it.each([
  ["admit", ["--launch-socket", reserve]],
  ["create", ["--socket", reserve]],
  ["launch", ["--socket", reserve]],
])("refuses an explicit reserve %s before connecting", async (op, flags) => {
  await expect(runNativeTerminalOp(["node", "op.js", op, "--id", "example", ...flags], vi.fn()))
    .rejects.toThrow(/launches are disabled/);
  expect(connect).not.toHaveBeenCalled();
});

it("refuses reserve ensure-host and an environment-derived reserve admission", async () => {
  const emit = vi.fn();
  expect(await runNativeTerminalOp(["node", "op.js", "ensure-host", "--socket", reserve], emit)).toBe(1);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ code: "native-inventory-unknown" }));
  vi.stubEnv("H2A_NATIVE_SOCKET", reserve);
  await expect(runNativeTerminalOp(["node", "op.js", "admit", "--id", "example"], vi.fn()))
    .rejects.toThrow(/launches are disabled/);
  expect(connect).not.toHaveBeenCalled();
});
