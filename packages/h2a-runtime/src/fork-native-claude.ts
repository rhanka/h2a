import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { nativeAgentPid } from "./native-agent-presence.js";
import { nativeSessionState, softRespawnNativeSessionIfIncarnation } from "./native-host.js";
import { NativeTerminalClient } from "./native-terminal/client.js";
import { paneHasBlockingActivity, detectHostModal } from "./onboarding-core.js";
import { readPtyProcess } from "./proc-cpu.js";
import type { RegistrySessionClass } from "./registry.js";

export async function forkNativeClaude(
  name: string, label: string, cwd: string, resumeArgs: (oldId: string) => string[],
  prepare: () => Promise<unknown>, sessionClass?: RegistrySessionClass,
): Promise<{ oldId: string; newId?: string }> {
  resumeArgs("current");
  const probe = nativeSessionState(name);
  if (probe.state !== "found" || probe.session.status !== "running" || !probe.session.socketPath) {
    throw new Error("expected a running native pane with a proven owner");
  }
  const { generation, incarnation, socketPath } = probe.session;
  const samePane = (state: { generation: string; incarnation: string }) =>
    state.generation === generation && state.incarnation === incarnation;
  const client = await NativeTerminalClient.connect(socketPath, { requestTimeoutMs: 2_000 });
  try {
    if ((await client.ping()).shellGuardedRespawn !== true) throw new Error("native host needs guarded shell respawn support");
    const snapshot = await client.snapshot(name);
    const state = snapshot.state;
    const pid = state && nativeAgentPid(state);
    if (!state || !samePane(state) || state.status !== "running" || !pid) throw new Error("Claude foreground is unproven");
    const birth = readPtyProcess(pid)?.birth;
    const metadataPath = join(process.env["CLAUDE_CONFIG_DIR"]?.trim() || join(homedir(), ".claude"), "sessions", `${pid}.json`);
    const readClaude = () => JSON.parse(readFileSync(metadataPath, "utf8")) as { status?: string; sessionId?: string };
    const screen = (view: typeof snapshot) => stripVTControlCharacters((view.frame.alternate ?? view.frame.normal).join("\n")).trimEnd();
    const busy = (text: string) => paneHasBlockingActivity(text) || detectHostModal(text, "claude") !== undefined ||
      /still running|background task|enter to (?:select|confirm)|to navigate/i.test(text.split("\n").slice(-8).join("\n"));
    const { status, sessionId: oldId } = readClaude();
    const text = screen(snapshot);
    if (!birth || status !== "idle" || busy(text) || !/^\s*❯[^\S\n]*$/m.test(text)) {
      throw new Error("Claude is busy or its empty idle prompt is unproven");
    }
    if (!oldId || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(oldId)) throw new Error("Claude conversation id is unproven");
    const args = resumeArgs(oldId);
    const lease = await client.acquireController(name, `fork-session-${process.pid}`, "automation", { takeover: true });
    try {
      await prepare();
      const fresh = await client.snapshot(name);
      if (!fresh.state || !samePane(fresh.state) || fresh.state.foregroundRevision !== state.foregroundRevision ||
          readClaude().status !== "idle" || screen(fresh) !== text) throw new Error("Claude idle prompt changed before exit");
      await client.write(lease, "/exit");
      await delay(300);
      const exitView = await client.snapshot(name);
      const exitPrompt = screen(exitView);
      const beforeExit = readClaude();
      if (!exitView.state || !samePane(exitView.state) || exitView.state.foregroundRevision !== state.foregroundRevision ||
          busy(exitPrompt) || !/^\s*❯\s*\/exit[^\S\n]*$/m.test(exitPrompt) ||
          beforeExit.status !== "idle" || beforeExit.sessionId !== oldId || readPtyProcess(pid)?.birth !== birth) {
        throw new Error("Claude idle exit prompt changed before submission");
      }
      await client.write(lease, "\r");
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const shell = await client.state(name);
        if (!samePane(shell) || shell.pid !== state.pid) throw new Error("native pane changed while Claude was exiting");
        if (shell.applicationFacet === "shell" && shell.foregroundRevision !== undefined && readPtyProcess(pid)?.birth !== birth) {
          softRespawnNativeSessionIfIncarnation("claude", "claude", cwd, args, label,
            { name, generation, incarnation, socketPath, shellRevision: shell.foregroundRevision },
            { ...(sessionClass !== undefined ? { sessionClass } : {}) });
          const outputDeadline = Date.now() + 2_000;
          do {
            const replay = await client.readOutput(name, shell.latestSeq ?? 0).catch(() => undefined);
            if (!replay || !samePane(replay)) break;
            const output = stripVTControlCharacters(replay.chunks.map((chunk) => chunk.data).join(""));
            const ids = output.matchAll(/(?:session id\s*[:=]\s*|claude --resume\s+)([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\b/gi);
            const newId = Array.from(ids, (match) => match[1]).find((id) => id?.toLowerCase() !== oldId.toLowerCase());
            if (newId) return { oldId, newId };
            await delay(150);
          } while (Date.now() < outputDeadline);
          return { oldId };
        }
        await delay(250);
      }
      throw new Error("Claude did not exit within 60 seconds");
    } finally {
      await client.releaseController(lease).catch(() => {});
    }
  } finally {
    client.close();
  }
}
