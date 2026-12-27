import { expect, it, vi } from "vitest";
import { NATIVE_TERMINAL_PROTOCOL_VERSION } from "./protocol.js";

const state = vi.hoisted(() => ({ clients: [] as Array<{ close: ReturnType<typeof vi.fn> }>, hung: false, pings: 0,
  electionTimeout: false, connectFailures: 0, blackHole: false, readOutput: vi.fn() }));
vi.mock("./client.js", () => ({ NativeTerminalClient: { connect: async () => {
  if (state.connectFailures > 0) { state.connectFailures--; throw Object.assign(new Error("not published"), { code: "ENOENT" }); }
  let rejectPing: ((error: Error) => void) | undefined;
  const client = { ping: async () => {
    state.pings++;
    if (state.blackHole) return new Promise((_resolve, reject) => { rejectPing = reject; });
    if (state.hung) throw Object.assign(new Error("terminal host ping request timed out after 5000ms"), { code: "ETIMEDOUT" });
    return { protocolVersion: NATIVE_TERMINAL_PROTOCOL_VERSION, generation: "g", hostPid: 123, launchFence: true };
  },
    list: async () => state.readOutput.getMockImplementation() ? [exited] : [],
    readOutput: state.readOutput, close: vi.fn(() => rejectPing?.(new Error("terminal host client closed"))) };
  state.clients.push(client);
  return client;
} } }));
vi.mock("./server.js", async original => ({ ...await original<object>(),
  withNativeTerminalStartupLock: async (_path: string, operation: () => Promise<unknown>) => {
    if (state.electionTimeout) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return operation();
  },
  proveNativeTerminalEndpointAbsent: async () => false,
}));
vi.mock("./socket-path.js", async original => ({ ...await original<object>(),
  knownNativeTerminalSocketPaths: () => ["/private/a", "/private/b"],
  inspectPrivateNativeTerminalSocket: async () => ({ dev: 1, ino: 1 }),
  sameNativeTerminalSocket: () => true,
}));
const { probeNativeSession, runNativeTerminalOp, closeAllNativeTerminalOpClients } = await import("./op.js");
const exited = { id: "target", generation: "g", incarnation: "i", status: "exited", pid: 123 };

it.each([
  { raw: "partial credential suffix\r\nFailure: opaque-first\r\nopaque-second expired\r\n", text: "Failure: [REDACTED] expired" },
  { raw: "partial credential suffix\r\n", text: "" },
])("captures the last complete line after a replay gap ($text)", async ({ raw, text }) => {
  const before = state.clients.length;
  vi.stubEnv("H2A_TEST_CAPTURE_SECRET", "opaque-first\r\nopaque-second");
  state.readOutput.mockImplementation(async () => ({
    gap: { fromSeq: 1, toSeq: 1 }, chunks: [{ seq: 2, data: raw }], latestSeq: 2, state: exited,
  }));
  try {
    const emit = vi.fn();
    expect(await runNativeTerminalOp(["node", "op.js", "capture-since", "--socket", "/private/a", "--id", "target",
      "--format", "last-line"], emit)).toBe(0);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ text, gap: true }));
  } finally {
    state.readOutput.mockReset();
    closeAllNativeTerminalOpClients();
    state.clients.splice(before);
    vi.unstubAllEnvs();
  }
});

it("should adopt a healthy successor after the startup election's contention deadline", async () => {
  vi.stubEnv("H2A_NATIVE_SOCKET", "/private/a");
  state.electionTimeout = true;
  state.connectFailures = 1;
  const before = state.clients.length;
  try { expect(await probeNativeSession("target", "/private/a", true)).toEqual({ verdict: "dead" }); }
  finally {
    state.electionTimeout = false; state.connectFailures = 0;
    closeAllNativeTerminalOpClients(); state.clients.splice(before); vi.unstubAllEnvs();
  }
});

it("should keep election expiry fail-closed when no healthy successor answers", async () => {
  state.electionTimeout = true;
  state.connectFailures = 10000;
  try {
    await expect(probeNativeSession("target", "/private/a", true)).rejects.toMatchObject({ name: "TimeoutError" });
  } finally { state.electionTimeout = false; state.connectFailures = 0; closeAllNativeTerminalOpClients(); }
});

it("should not pay a five-second suspended-host ping after election expiry", async () => {
  state.electionTimeout = true; state.connectFailures = 1; state.blackHole = true;
  const before = state.clients.length;
  let timer: ReturnType<typeof setTimeout>;
  try {
    await expect(Promise.race([
      probeNativeSession("target", "/private/a", true),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("successor health exceeded 2000ms")), 2000); }),
    ])).rejects.toMatchObject({ name: "TimeoutError" });
  } finally {
    clearTimeout(timer!); state.electionTimeout = false; state.connectFailures = 0; state.blackHole = false;
    closeAllNativeTerminalOpClients(); state.clients.splice(before);
  }
});

it("should close both prepared endpoints and inventory clients before an in-process probe returns", async () => {
  vi.stubEnv("H2A_NATIVE_SOCKET", "");
  try {
    expect(await probeNativeSession("target", undefined, true)).toEqual({ verdict: "dead" });
    expect(state.clients).toHaveLength(4);
    for (const client of state.clients) expect(client.close).toHaveBeenCalledOnce();
    closeAllNativeTerminalOpClients();
    for (const client of state.clients) expect(client.close).toHaveBeenCalledOnce();
  } finally { closeAllNativeTerminalOpClients(); vi.unstubAllEnvs(); }
});

it("should preserve a structured unknown refusal without paying a third suspended-host handshake", async () => {
  vi.stubEnv("H2A_NATIVE_SOCKET", "");
  state.hung = true;
  const before = state.pings;
  let result: unknown;
  try {
    expect(await runNativeTerminalOp(["node", "op.js", "ensure-host"], value => { result = value; })).toBe(1);
    expect(result).toMatchObject({ code: "native-inventory-unknown", hosts: [{ socketPath: "/private/a", reason: expect.stringContaining("timed out") }] });
    expect(state.pings - before).toBe(2);
  } finally { state.hung = false; closeAllNativeTerminalOpClients(); vi.unstubAllEnvs(); }
});
