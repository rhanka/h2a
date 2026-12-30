import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolateNativeTerminalHost } from "./host-scope.js";
import * as scopes from "./host-scope.js";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawnSync: vi.fn(),
}));
vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(), readFileSync: vi.fn(),
}));

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

describe("native host memory scope", () => {
  it.each([
    ['s "259.9-0ubuntu0.1"\n', true],
    ['s "253"\n', true],
    ['s "252.39-1~deb12u1"\n', false],
    ["", false],
  ])("should cap each session without exposing its neighbours (manager %j)", async (version, continues) => {
    vi.mocked(spawnSync).mockImplementation((_command, args) => {
      if (args!.includes("get-property")) return { status: 0, stdout: version } as ReturnType<typeof spawnSync>;
      vi.mocked(readFileSync).mockReturnValue(`0::/user.slice/app.slice/${args![8]}\n`);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    expect(typeof scopes.isolateNativeTerminalSession).toBe("function");
    expect(await scopes.isolateNativeTerminalSession()).toEqual({ isolated: true });
    const args = vi.mocked(spawnSync).mock.calls.at(-1)![1]!;
    expect(args[8]).toMatch(/^h2a-session-.*\.scope$/);
    expect(args).toEqual(expect.arrayContaining(["MemoryMax", "MemorySwapMax"]));
    expect(args).not.toContain("MemoryHigh");
    expect(args[args.indexOf("ManagedOOMPreference") + 2]).toBe("none");
    expect(args.includes("OOMPolicy")).toBe(continues);
    if (continues) expect(args[args.indexOf("OOMPolicy") + 2]).toBe("continue");
    // busctl reads this count, then as many (name, type, value) triples; PIDs also has a length.
    expect(args.slice(11, -1)).toHaveLength(Number(args[10]) * 3 + 1);
    const max = Number(args[args.indexOf("MemoryMax") + 2]);
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(8 * 1024 ** 3);
  });
  it("should confirm its own move before accepting the scope as isolated", async () => {
    vi.mocked(spawnSync).mockImplementation((_command, args) => {
      const unit = args![8];
      vi.mocked(readFileSync).mockReturnValue(`0::/user.slice/app.slice/${unit}\n`);
      return { status: 0 } as ReturnType<typeof spawnSync>;
    });
    expect(await isolateNativeTerminalHost()).toEqual({ isolated: true });
    const [command, args, options] = vi.mocked(spawnSync).mock.calls[0]!;
    expect(command).toBe("busctl");
    expect(args).toContain("StartTransientUnit");
    expect(args).toContain(String(process.pid));
    expect(args).toContain("avoid");
    expect(options).toMatchObject({ timeout: 1_000 });
    expect(readFileSync).toHaveBeenCalledWith("/proc/self/cgroup", "utf8");
  });

  it.each(["ENOENT", "ETIMEDOUT", "denied"])("should retain detached fallback when systemd is %s", async code => {
    vi.mocked(spawnSync).mockReturnValue({ status: 1,
      ...(code !== "denied" ? { error: Object.assign(new Error("unavailable"), { code }) } : {}),
    } as ReturnType<typeof spawnSync>);
    expect(await isolateNativeTerminalHost()).toMatchObject({ isolated: false });
    expect(readFileSync).not.toHaveBeenCalled();
  });

  it("should not claim isolation from a queued job whose cgroup never changes", async () => {
    vi.mocked(spawnSync).mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);
    vi.mocked(readFileSync).mockReturnValue("0::/user.slice/terminal.scope\n");
    const result = isolateNativeTerminalHost();
    expect(await result).toEqual({ isolated: false, reason: "systemd scope move was not confirmed" });
  });
});
