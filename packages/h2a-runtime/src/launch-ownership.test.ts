import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { op } = vi.hoisted(() => ({ op: vi.fn() }));
vi.mock("node:child_process", () => ({ spawnSync: op }));
import { killNativeSessionTree, NativeHostCapabilityMismatchError, startNativeHeadlessSession, startNativeH2aSidecar, startNativeSession } from "./native-host.js";

describe("ownership before native creation", () => {
  for (const sidecar of [false, true]) {
    it(`should own the ${sidecar ? "sidecar" : "agent"} before issuing create`, () => {
      let ownership: { name: string; generation: string; incarnation: string; socketPath: string } | undefined;
      op.mockImplementation((_command, argv) => {
        const operation = argv[1];
        let payload: unknown;
        if (operation === "probe") payload = sidecar && argv.includes("h2a-worker")
          ? { verdict: "live", state: { id: "h2a-worker", generation: "g", incarnation: "parent", socketPath: "/test", pid: 122, status: "running" } }
          : ownership
          ? { verdict: "live", state: { ...ownership, id: ownership.name, pid: 123, status: "running" } }
          : { verdict: "dead" };
        if (operation === "ensure-host") payload = { hostPid: 1, socketPath: "/test", generation: "g", launchFence: true };
        if (operation === "admit") payload = { admitted: true };
        if (operation === "create") {
          expect(ownership).toBeDefined();
          expect(argv[argv.indexOf("--incarnation") + 1]).toBe(ownership!.incarnation);
          expect(argv[argv.indexOf("--generation") + 1]).toBe("g");
          expect(argv[argv.indexOf("--socket") + 1]).toBe("/test");
          expect(ownership!.socketPath).toBe("/test");
          payload = { ...ownership, pid: 123 };
        }
        return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
      });
      const beforeCreate = (value: NonNullable<typeof ownership>) => { ownership = value; };
      if (sidecar) {
        expect(startNativeH2aSidecar("h2a-worker", tmpdir(), "h2a", { beforeCreate })).toBe(true);
        expect(ownership!.name).toBe("h2a-worker.h2a");
      } else {
        startNativeSession("codex", "codex", tmpdir(), [], "worker", { beforeCreate });
        expect(ownership!.name).toBe("h2a-worker");
      }
    });
  }
  it("should refuse an older host before creating an unowned session", () => {
    op.mockImplementation((_command, argv) => ({ status: 0, stdout: JSON.stringify(argv[1] === "probe"
      ? { verdict: "dead" } : { hostPid: 1, socketPath: "/test", generation: "g" }), stderr: "" }));
    op.mockClear();
    expect(() => startNativeSession("codex", "codex", tmpdir(), [], "worker", { beforeCreate: vi.fn() }))
      .toThrow("does not provide launchFence");
    expect(op.mock.calls.some(([, argv]) => argv[1] === "create")).toBe(false);
  });

  it("should certify a capability refusal with the observed host identity before any creation marker", () => {
    const host = { hostPid: 123, socketPath: "/test/private.sock", generation: "legacy" };
    op.mockImplementation((_command, argv) => ({ status: 0, stdout: JSON.stringify(argv[1] === "probe"
      ? { verdict: "dead" } : host), stderr: "" }));
    op.mockClear();
    const beforeCreate = vi.fn(), onCreateAttempt = vi.fn();
    let error: unknown;
    try { startNativeSession("codex", "codex", tmpdir(), [], "worker", { beforeCreate, onCreateAttempt }); }
    catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(NativeHostCapabilityMismatchError);
    if (!(error instanceof NativeHostCapabilityMismatchError)) throw error;
    expect(error.toRunFailure("worker")).toEqual({
      kind: "h2a.run.failure", version: 1, state: "not-started", launchId: "worker",
      code: "native-host-capability-mismatch", phase: "host-selection", creationAttempted: false, retrySafe: true,
      missingCapabilities: ["launchFence"], host,
      recovery: { action: "select-compatible-generation", automaticRetry: false },
    });
    expect(error.message).toContain("Launch refused before creation");
    expect(error.message).toContain("No restart of the existing host is necessary");
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(onCreateAttempt).not.toHaveBeenCalled();
    expect(op.mock.calls.some(([, argv]) => argv[1] === "create")).toBe(false);
  });

  for (const sidecar of [false, true]) {
    it(`should mark the ${sidecar ? "sidecar" : "agent"} create only after selection and ownership`, () => {
      const events: string[] = [];
      op.mockImplementation((_command, argv) => {
        events.push(argv[1]);
        return { status: 0, stdout: JSON.stringify(argv[1] === "probe" ? sidecar && argv.includes("h2a-worker")
          ? { verdict: "live", state: { id: "h2a-worker", generation: "g", incarnation: "parent", socketPath: "/test", pid: 122, status: "running" } }
          : { verdict: "dead" }
          : argv[1] === "ensure-host" ? { hostPid: 123, socketPath: "/test", generation: "g", launchFence: true }
          : argv[1] === "admit" ? { admitted: true }
          : { pid: 124 }), stderr: "" };
      });
      const metadata = { beforeCreate: () => { events.push("ownership"); }, onCreateAttempt: () => { events.push("creation-attempted"); } };
      if (sidecar) startNativeH2aSidecar("h2a-worker", tmpdir(), "h2a", metadata);
      else startNativeSession("codex", "codex", tmpdir(), [], "worker", metadata);
      const expected = ["probe", ...(sidecar ? ["probe"] : []), "ensure-host", "admit", "ownership",
        ...(sidecar ? ["probe"] : []), "creation-attempted", "create"];
      expect(events.slice(0, expected.length)).toEqual(expected);
    });
  }

  it("should not mark creation when the ownership callback refuses", () => {
    op.mockImplementation((_command, argv) => ({ status: 0, stdout: JSON.stringify(argv[1] === "probe"
      ? { verdict: "dead" } : argv[1] === "admit" ? { admitted: true }
      : { hostPid: 123, socketPath: "/test", generation: "g", launchFence: true }), stderr: "" }));
    op.mockClear();
    const onCreateAttempt = vi.fn();
    expect(() => startNativeSession("codex", "codex", tmpdir(), [], "worker", {
      beforeCreate: () => { throw new Error("ownership failed"); }, onCreateAttempt,
    })).toThrow("ownership failed");
    expect(onCreateAttempt).not.toHaveBeenCalled();
    expect(op.mock.calls.some(([, argv]) => argv[1] === "create")).toBe(false);
  });

  it("should fence a headless creation without an ownership callback", () => {
    const events: string[] = [];
    op.mockImplementation((_command, argv) => {
      events.push(argv[1]);
      if (argv[1] === "create") {
        expect(argv).toEqual(expect.arrayContaining(["--socket", "/test", "--generation", "g", "--incarnation"]));
      }
      return { status: 0, stdout: JSON.stringify(argv[1] === "probe" ? { verdict: "dead" }
        : argv[1] === "ensure-host" ? { hostPid: 123, socketPath: "/test", generation: "g", launchFence: true }
        : argv[1] === "admit" ? { admitted: true } : { pid: 124 }), stderr: "" };
    });
    startNativeHeadlessSession("codex", "codex", tmpdir(), [], join(tmpdir(), "result"), join(tmpdir(), "output"), "worker",
      undefined, true, undefined, () => { events.push("creation-attempted"); });
    expect(events).toEqual(["probe", "ensure-host", "admit", "creation-attempted", "create"]);
  });

  it("refuses a companion on the December host before create", () => {
    const host = { hostPid: 123, socketPath: "/test/native-terminal.sock", generation: "december", launchFence: false };
    op.mockImplementation((_command, argv: string[]) => ({
      status: 0, stderr: "", stdout: JSON.stringify(argv[1] === "ensure-host" ? host
        : argv.includes("h2a-worker.h2a") ? { verdict: "dead" }
        : { verdict: "live", state: { ...host, id: "h2a-worker", pid: 124, status: "running", incarnation: "parent" } }),
    }));
    const onCreateAttempt = vi.fn();
    expect(() => startNativeH2aSidecar("h2a-worker", tmpdir(), "fixture", { onCreateAttempt }))
      .toThrow(NativeHostCapabilityMismatchError);
    expect(onCreateAttempt).not.toHaveBeenCalled();
  });
});

it.each(["same-host", "unknown-companion", "different-host", "replaced-companion", "replaced-main"])(
  "stops only the sampled pair (%s)", scenario => {
    const main = "h2a-worker", companion = `${main}.h2a`;
    const generation = "g", socketPath = "/fake/terminal.sock";
    const live = new Map([[main, "main-inc"], [companion, "companion-inc"]]);
    const attempts: string[] = [];
    op.mockImplementation((_command, argv: string[]) => {
      const flag = (name: string) => argv[argv.indexOf(name) + 1]!;
      const id = flag("--id");
      if (argv[1] === "probe") {
        const payload = id === companion && scenario === "unknown-companion" ? { verdict: "unknown" }
          : { verdict: "live", state: { id, generation, status: "running", pid: 123, incarnation: live.get(id),
              socketPath: id === companion && scenario === "different-host" ? "/fake/other.sock" : socketPath } };
        return { status: 0, stdout: JSON.stringify(payload), stderr: "" };
      }
      expect(argv[1]).toBe("kill-if-incarnation");
      attempts.push(id);
      expect(flag("--socket")).toBe(socketPath);
      expect(flag("--generation")).toBe(generation);
      if (id === main && scenario === "replaced-main") live.set(main, "new-main");
      if (id === main && scenario === "replaced-companion") live.set(companion, "new-companion");
      if (flag("--incarnation") !== live.get(id)) return { status: 1, stdout: "", stderr: "stale incarnation" };
      live.delete(id);
      return { status: 0, stdout: "", stderr: "" };
    });
    expect(killNativeSessionTree(main)).toBe(scenario !== "unknown-companion" && scenario !== "replaced-main");
    expect(live.get(main)).toBe(scenario === "unknown-companion" ? "main-inc" : scenario === "replaced-main" ? "new-main" : undefined);
    expect(live.get(companion)).toBe(scenario === "same-host" ? undefined : scenario === "replaced-companion" ? "new-companion" : "companion-inc");
    expect(attempts).toEqual(scenario === "unknown-companion" ? []
      : scenario === "same-host" || scenario === "replaced-companion" ? [main, companion] : [main]);
  },
);
