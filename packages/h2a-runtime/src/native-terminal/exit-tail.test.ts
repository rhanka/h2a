import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nodePtySpawner } from "../pty.js";
import { STRUCTURED_LOCAL_WRAPPER } from "../tmux.js";
import { NativeTerminalHost } from "./host.js";

const longLineEnd = "🧪".repeat(16_383) + "ok";

it.each([
  { name: "one line", program: "printf 'agent failed immediately\\n'; exit 1", tail: "agent failed immediately\n" },
  { name: "no output", program: "exit 1", tail: "empty output\n" },
  { name: "more than 50 lines", program: "seq 60; exit 1", tail: Array.from({ length: 50 }, (_, i) => `${i + 11}\n`).join("") },
  { name: "a long UTF-8 line", program: "printf '%65536s' prefix; printf '🧪%.0s' {1..16384}; printf 'ok\\n'; exit 1",
    tail: `${longLineEnd}\n` },
])("keeps a fast native agent's exit tail with $name when sidecar admission reclaims the session", async ({ program, tail }) => {
  const cwd = mkdtempSync(join(tmpdir(), "exit-tail-"));
  const host = new NativeTerminalHost({
    generation: "exit-tail-test", registryPath: join(cwd, "registry.json"),
    maxSessions: 1, replayBytesPerSession: 256 * 1024, spawner: nodePtySpawner,
  });
  const terminal = { cwd, cols: 160, rows: 48, env: { PATH: "/usr/bin:/bin", HOME: cwd, H2A_SESSION_SCRATCHPAD: cwd } };
  try {
    host.create({ ...terminal, id: "agent", command: "/bin/bash",
      args: ["-c", STRUCTURED_LOCAL_WRAPPER, "/bin/bash", "-c", program],
      env: { ...terminal.env, H2A_EXIT_RECORD_DIR: cwd, H2A_NATIVE_EXIT_TAIL_DIR: cwd },
    });
    await expect.poll(() => host.state("agent")).toMatchObject({ status: "exited", exit: { exitCode: 1 } });
    const replay = host.readOutput("agent", 0).chunks.map(chunk => chunk.data).join("");
    if (tail !== "empty output\n") expect(replay).toContain(tail.replace(/\n/g, "\r\n"));
    expect(statSync(join(cwd, "exit.tail")).size).toBe(Buffer.byteLength(tail));
    expect(readFileSync(join(cwd, "exit.tail"), "utf8")).toBe(tail);

    host.create({ ...terminal, id: "agent.h2a", command: "/bin/true", args: [] });
    await expect.poll(() => host.state("agent.h2a").status).toBe("exited");
    expect(() => host.readOutput("agent", 0)).toThrow("unknown terminal session: agent");
    expect(JSON.parse(readFileSync(join(cwd, "exit.json"), "utf8"))).toMatchObject({ exitCode: 1 });
    expect(readFileSync(join(cwd, "exit.tail"), "utf8")).toBe(tail);
    expect(statSync(join(cwd, "exit.tail")).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
