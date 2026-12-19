/**
 * #1140 Increment 3a: native PTY inline secret scrubbing through a one-shot `redactFile`, and the Layer-1
 * fail-closed respawn guard. Fictitious secrets only; fake PTY spawner; fixtures in a private dir under TMPDIR.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PtyHandle, PtySpawner } from "./pty.js";
import { NativeTerminalClient } from "./native-terminal/client.js";
import { NativeTerminalHost } from "./native-terminal/host.js";
import { loadHeadlessTerminal, plainRow } from "./native-terminal/screen-shadow.js";
import { startNativeTerminalHostServer } from "./native-terminal/server.js";

const SECRET = "fict-pty-SECRET-0123";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "pty-scrub-")); chmodSync(dir, 0o700); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

type FakePty = PtyHandle & { signals: Array<string | undefined>; emitData(chunk: string): void; emitExit(code: number): void };

function fakeSpawner() {
  const spawned: FakePty[] = [];
  const spawner: PtySpawner = (options) => {
    const data = new Set<(chunk: string) => void>();
    const exits = new Set<(event: { exitCode: number; signal?: number }) => void>();
    const pid = 91_000 + spawned.length;
    const pty: FakePty = {
      pid, pgid: pid, cols: options.cols, rows: options.rows, signals: [],
      write() {}, resize() {},
      kill(signal) { pty.signals.push(signal); queueMicrotask(() => pty.emitExit(0)); },
      onData(handler) { data.add(handler); return { dispose: () => data.delete(handler) }; },
      onExit(handler) { exits.add(handler); return { dispose: () => exits.delete(handler) }; },
      emitData(chunk) { for (const handler of [...data]) handler(chunk); },
      emitExit(exitCode) { for (const handler of [...exits]) handler({ exitCode }); },
    };
    spawned.push(pty);
    return pty;
  };
  return { spawner, spawned };
}

function makeHost() {
  const { spawner, spawned } = fakeSpawner();
  const registryPath = join(dir, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
  const host = new NativeTerminalHost({ generation: "gen-scrub", replayBytesPerSession: 65_536, spawner, registryPath,
    readLeaderStartTime: () => 4242 });
  return { host, spawned };
}

function redactFile(name = "redact", content = `${SECRET}\n`, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

const createOptions = (id: string, extra: Record<string, unknown> = {}) => ({
  id, command: "/bin/bash", args: ["-lc", "vibe"], cwd: dir, env: { PATH: "/usr/bin", H2A_CRED_VAR: "MISTRAL_API_KEY" },
  cols: 80, rows: 24, ...extra,
});
const replayText = (host: NativeTerminalHost, id: string) => host.readOutput(id, 0).chunks.map((chunk) => chunk.data).join("");

describe("native PTY secret scrubbing (#1140 inc 3a)", () => {
  it("unlinks redactFile on NativeTerminalHost.create(), never serializes secrets in state snapshots, and scrubs split-chunk secrets from replay scrollback and shadow screen", async () => {
    await loadHeadlessTerminal();
    const { host, spawned } = makeHost();
    const path = redactFile();
    const state = host.create(createOptions("h2a-scrub", { redactFile: path }));
    expect(existsSync(path)).toBe(false);
    for (const snapshot of [state, host.state("h2a-scrub"), host.list()]) expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    expect(JSON.stringify(spawned[0]!)).not.toContain(SECRET);
    spawned[0]!.emitData("key=fict-pty-SE");
    spawned[0]!.emitData("CRET-01");
    spawned[0]!.emitData("23 ok\r\nnext f");
    spawned[0]!.emitData("ict-pty-SECRET-0123\r\n");
    const replay = replayText(host, "h2a-scrub");
    expect(replay).toBe("key=[REDACTED] ok\r\nnext [REDACTED]\r\n");
    const screen = (await host.snapshot("h2a-scrub")).frame.normal.map(plainRow).join("\n");
    expect(screen).toContain("key=[REDACTED] ok");
    expect(screen).not.toContain(SECRET);
    // A trailing held prefix is masked on real exit, never released.
    spawned[0]!.emitData("tail fict-pty-SEC");
    spawned[0]!.emitExit(0);
    expect(replayText(host, "h2a-scrub")).toMatch(/tail \[REDACTED\]$/u);
    expect(replayText(host, "h2a-scrub")).not.toContain("fict-pty");
    host.stopAll();
  });

  it("refuses NativeTerminalHost.respawnIfIncarnation on a redactFile-scrubbed session with account-source-respawn-unsupported without killing the running PTY or dropping its scrubber", async () => {
    const { host, spawned } = makeHost();
    const created = host.create(createOptions("h2a-guard", { redactFile: redactFile() }));
    await expect(host.respawnIfIncarnation({ id: "h2a-guard", generation: created.generation, incarnation: created.incarnation,
      command: "/bin/bash", args: ["-lc", "vibe"], cwd: dir, env: { PATH: "/usr/bin" } }))
      .rejects.toThrow(/account-source-respawn-unsupported/u);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.signals).toEqual([]);
    expect(host.state("h2a-guard")).toMatchObject({ status: "running", incarnation: created.incarnation });
    spawned[0]!.emitData("again fict-pty-");
    spawned[0]!.emitData("SECRET-0123.");
    expect(replayText(host, "h2a-guard")).toBe("again [REDACTED].");
    // A plain session keeps its in-place respawn.
    const plain = host.create(createOptions("h2a-plain"));
    await expect(host.respawnIfIncarnation({ id: "h2a-plain", generation: plain.generation, incarnation: plain.incarnation,
      command: "/bin/bash", args: [], cwd: dir, env: {} })).resolves.toMatchObject({ status: "running" });
    host.stopAll();
  });

  it("refuses a symlinked, shared, oversized, empty or multi-line redactFile before spawning, and still unlinks it", () => {
    const { host, spawned } = makeHost();
    const target = redactFile("target");
    const link = join(dir, "link");
    symlinkSync(target, link);
    const cases = [
      link,
      redactFile("shared", `${SECRET}\n`, 0o640),
      redactFile("big", `${"x".repeat(70_000)}\n`),
      redactFile("empty", "\n"),
      redactFile("multi", `${SECRET}\nsecond\n`),
      "relative/redact",
    ];
    for (const [index, path] of cases.entries()) {
      expect(() => host.create(createOptions(`h2a-bad-${index}`, { redactFile: path }))).toThrow();
      if (path.startsWith("/")) expect(existsSync(path)).toBe(false);
    }
    expect(existsSync(target)).toBe(true); // a symlink is removed, never its target
    expect(spawned).toHaveLength(0);
    expect(host.list()).toHaveLength(0);
  });

  it("advertises redactFile in ping and forwards only the path over the host socket", async () => {
    const { host, spawned } = makeHost();
    const socketPath = join(dir, "host.sock");
    const server = await startNativeTerminalHostServer({ socketPath, host });
    const client = await NativeTerminalClient.connect(socketPath);
    try {
      expect(await client.ping()).toMatchObject({ redactFile: true });
      const path = redactFile();
      const state = await client.create({ ...createOptions("h2a-wire"), redactFile: path });
      expect(existsSync(path)).toBe(false);
      expect(JSON.stringify(state)).not.toContain(SECRET);
      spawned[0]!.emitData(`wire ${SECRET}`);
      expect(replayText(host, "h2a-wire")).toBe("wire [REDACTED]");
      await expect(client.create({ ...createOptions("h2a-wire-2"), redactFile: 42 as unknown as string }))
        .rejects.toThrow(/redactFile/u);
    } finally {
      client.close();
      host.stopAll();
      await server.close();
    }
  });
});
