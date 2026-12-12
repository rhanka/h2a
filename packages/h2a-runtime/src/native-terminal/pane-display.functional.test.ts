// @ts-ignore Shared JS test isolation helper.
import {
  isolatedNativeTestEnvironment,
  pinPrivateNativeProcess,
  setupNativeTestEnvironment,
  spawnIsolatedNative as spawn,
  waitForPrivateNativeProcesses,
} from "../../../h2a/test/helpers/native-isolation.js";
setupNativeTestEnvironment(afterAll);

/**
 * Pane display, acceptance on a real host, real PTYs and a real station in an
 * outer PTY (owner choices of 1 December 2026):
 *
 *  - switching between 10 sessions shows 0 scrolling line: no line feed, no
 *    erase, nothing added to the outer scrollback;
 *  - the time to the first image is measured;
 *  - the history is consultable on demand, in the pane, page by page, and
 *    poured into the terminal only on the explicit command;
 *  - a starting CLI shows a card, then its current screen, live after 5 s at
 *    the latest; the owner can force it;
 *  - no keystroke is ever injected into a session.
 *
 * Fake agents and throwaway directories only.
 */
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, it } from "vitest";
import type * as NodePty from "node-pty";
import xtermMod from "@xterm/headless";

import type { NativeTerminalClient } from "./client.js";
import { NativeTerminalHostSupervisor } from "./supervisor.js";
import { STATION_STATE_FILE_NAME } from "./station-state.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const pty: typeof NodePty = createRequire(import.meta.url)("node-pty");
const loader = fileURLToPath(import.meta.resolve("tsx"));

const children = new Set<ChildProcess>();
const terminals = new Set<NodePty.IPty>();
const directories = new Set<string>();
const supervisors = new Set<NativeTerminalHostSupervisor>();
const processPins = new Set<() => void>();

afterEach(async () => {
  for (const terminal of terminals) terminal.kill("SIGKILL");
  terminals.clear();
  for (const supervisor of supervisors) supervisor.disconnect();
  supervisors.clear();
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, "exit");
      child.kill("SIGKILL");
      await ended;
    }
  }
  children.clear();
  await waitForPrivateNativeProcesses(process.env);
  for (const release of processPins) release();
  processPins.clear();
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories.clear();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(accept: () => boolean, timeoutMs = 10_000, label = "state"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!accept()) {
    if (Date.now() > deadline) throw new Error(`pane display: no ${label} within ${timeoutMs} ms`);
    await sleep(5);
  }
}

/**
 * A fake agent: 2000 coloured lines, then a prompt, then silence. Every byte
 * it ever receives is appended to a log file of the fixture (no echo: the
 * screen never changes because of input).
 */
const agentScript = (tag: string, rxLog: string): string => `
  const fs = require("node:fs");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf) => fs.appendFileSync(${JSON.stringify(rxLog)}, Buffer.from(buf).toString("hex") + "\\n"));
  let s = "";
  for (let i = 1; i <= 2000; i += 1) s += "\\x1b[3" + ((i % 7) + 1) + "m${tag}\\x1b[0m ligne " + String(i).padStart(4, "0") + " — historique du faux agent\\r\\n";
  process.stdout.write(s + "${tag} PRÊT> ");
  setInterval(() => {}, 1 << 30);
`;

/**
 * A slow CLI: boot redraws in a colour of its own (38;5;201) at 20 Hz for
 * \`bootMs\` (forever when 0), then a settled prompt.
 */
const slowCliScript = (tag: string, bootMs: number, rxLog: string): string => `
  const fs = require("node:fs");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (buf) => fs.appendFileSync(${JSON.stringify(rxLog)}, Buffer.from(buf).toString("hex") + "\\n"));
  const started = Date.now();
  let n = 0;
  process.stdout.write("${tag} chargement des outils\\r\\n");
  const timer = setInterval(() => {
    n += 1;
    if (${bootMs} > 0 && Date.now() - started >= ${bootMs}) {
      clearInterval(timer);
      process.stdout.write("\\r\\x1b[2K${tag} READY> ");
      return;
    }
    process.stdout.write("\\r\\x1b[2K\\x1b[38;5;201m" + "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[n % 10] + " démarrage " + n + "\\x1b[0m");
  }, 50);
  setInterval(() => {}, 1 << 30);
`;

type Session = { id: string; label: string; mtime: number; script: string };

async function createFixture(opts: { cols: number; rows: number; sessions: readonly Session[]; lang?: "en" | "fr" }) {
  const directory = await mkdtemp(join(tmpdir(), "pane-display-"));
  directories.add(directory);
  const socketPath = join(directory, "host.sock");
  const home = join(directory, "home");
  const configHome = join(directory, "config");
  const configDir = join(configHome, ".config", "sentropic", "h2a");
  const projectDir = join(home, "src", "demo");
  await mkdir(configDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(directory, "xdg-config"),
    XDG_STATE_HOME: join(directory, "state"),
    XDG_RUNTIME_DIR: join(directory, "run"),
    REMOTE_CLI_CONFIG_HOME: configHome,
    H2A_NATIVE_SOCKET: socketPath,
    H2A_RIGHT_PANEL_WIDTH: "32",
    H2A_STATUS_BAR: "0",
    H2A_NO_STATUS_BAR: "1",
    H2A_LANG: opts.lang ?? "en",
  };
  await writeFile(
    join(configDir, "registry.json"),
    JSON.stringify({
      version: 1,
      entries: opts.sessions.map((session) => ({
        id: session.id,
        tool: "claude",
        kind: "local-native",
        cwd: projectDir,
        label: session.label,
        tmuxSession: session.id,
        source: "run",
        sessionClass: "human",
        lastSeenAt: new Date(session.mtime).toISOString(),
        enrolledAt: new Date(session.mtime).toISOString(),
      })),
    }),
  );
  await writeFile(join(configDir, "config.json"), JSON.stringify({ layout: { groups: [{ title: "demo", projects: ["demo"] }] } }));
  const supervisor = new NativeTerminalHostSupervisor({
    socketPath,
    registryPath: join(directory, "host-registry.json"),
    replayBytesPerSession: 4 * 1024 * 1024,
    generationFactory: () => "pane-display-test",
    spawnHost: (options) => {
      const host = spawn(
        process.execPath,
        [
          "--import",
          loader,
          fileURLToPath(new URL("./process.ts", import.meta.url)),
          "--socket",
          socketPath,
          "--generation",
          options.generation,
          "--replay-bytes",
          String(options.replayBytesPerSession),
          "--registry-path",
          options.registryPath!,
        ],
        { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      children.add(host);
      return host;
    },
  });
  supervisors.add(supervisor);
  const client: NativeTerminalClient = await supervisor.client();
  const create = async (session: Session) => {
    const state = await client.create({
      id: session.id,
      command: process.execPath,
      args: ["-e", session.script],
      cwd: projectDir,
      env: env as Record<string, string>,
      cols: 80,
      rows: 24,
    });
    processPins.add(pinPrivateNativeProcess(state.pid, env));
    return state;
  };
  const statePath = join(configDir, STATION_STATE_FILE_NAME);

  /** The station in an outer PTY, every chunk parsed by an outer terminal. */
  const station = () => {
    const args = [
      "--import",
      loader,
      fileURLToPath(new URL("./op.ts", import.meta.url)),
      "station",
      "--socket",
      socketPath,
      "--state-file",
      statePath,
    ];
    isolatedNativeTestEnvironment(env);
    const terminal = pty.spawn(process.execPath, args, {
      cwd: directory,
      env: env as Record<string, string>,
      name: "xterm-256color",
      cols: opts.cols,
      rows: opts.rows,
    });
    terminals.add(terminal);
    processPins.add(pinPrivateNativeProcess(terminal.pid, env));
    const outer: Xterm = new XtermTerminal({ cols: opts.cols, rows: opts.rows, scrollback: 50_000, allowProposedApi: true });
    const chunks: Array<{ at: number; data: string }> = [];
    let output = "";
    let parsed = Promise.resolve();
    let sentinels = 0;
    let ended = false;
    /** Called after each chunk is parsed, with its arrival time. */
    const watchers = new Set<(at: number) => void>();
    terminal.onData((data) => {
      const at = performance.now();
      output += data;
      chunks.push({ at, data });
      const queries = data.split("\x1b[5n").length - 1;
      if (queries > 0) {
        sentinels += queries;
        terminal.write("\x1b[0n".repeat(queries));
      }
      parsed = parsed.then(
        () =>
          new Promise<void>((resolve) =>
            outer.write(data, () => {
              for (const watch of [...watchers]) watch(at);
              resolve();
            }),
          ),
      );
    });
    terminal.onExit(() => {
      ended = true;
      terminals.delete(terminal);
    });
    const row = (y: number): string => outer.buffer.active.getLine(outer.buffer.active.viewportY + y)?.translateToString(true) ?? "";
    const panel = (y: number): string => row(y).slice(0, 32);
    const session = (y: number): string => row(y).slice(32).replace(/\s+$/u, "");
    const screen = (): string[] => Array.from({ length: opts.rows }, (_, y) => session(y));
    return {
      terminal,
      outer,
      output: () => output,
      mark: () => output.length,
      since: (mark: number) => output.slice(mark),
      sentinels: () => sentinels,
      ended: () => ended,
      flush: () => parsed,
      panel,
      session,
      screen,
      scrollback: () => outer.buffer.normal.baseY,
      /** Resolves with the arrival time of the first chunk after which `accept` holds. */
      when: (accept: () => boolean, timeoutMs = 10_000, label = "image") =>
        new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => {
            watchers.delete(watch);
            reject(new Error(`pane display: no ${label} within ${timeoutMs} ms`));
          }, timeoutMs);
          const watch = (at: number): void => {
            if (!accept()) return;
            clearTimeout(timer);
            watchers.delete(watch);
            resolve(at);
          };
          watchers.add(watch);
          void parsed.then(() => watch(performance.now()));
        }),
      /** Click the panel row that names `label`. */
      clickLabel: (label: string): number => {
        for (let y = 0; y < opts.rows; y += 1) {
          const text = panel(y);
          if (text.trimStart().startsWith(`${label} `)) {
            const x = text.indexOf(label) + 1;
            const sent = performance.now();
            terminal.write(`\x1b[<0;${x};${y + 1}M\x1b[<0;${x};${y + 1}m`);
            return sent;
          }
        }
        throw new Error(`no panel row for ${label}: ${JSON.stringify(Array.from({ length: opts.rows }, (_, y) => panel(y)))}`);
      },
    };
  };
  const received = async (): Promise<string[]> => {
    const files = (await readdir(directory)).filter((name) => name.startsWith("rx-"));
    const all: string[] = [];
    for (const name of files) all.push(...(await readFile(join(directory, name), "utf8")).split("\n").filter(Boolean));
    return all;
  };
  return { directory, client, create, station, received, statePath };
}

/** Measures go to the log, and to PANE_DISPLAY_MEASURES when set (demo report). */
async function measure(values: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify(values);
  console.log(line);
  const file = process.env["PANE_DISPLAY_MEASURES"];
  if (file) await appendFile(file, `${line}\n`);
}

function p95(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

const LABELS = Array.from({ length: 10 }, (_, i) => `s${String(i + 1).padStart(2, "0")}`);

describe.skipIf(process.platform !== "linux")("pane display — real host, real PTYs, real station", () => {
  it("switches between 10 sessions of 2000 lines with 0 scrolling line, history on demand, no keystroke injected", async () => {
    const f = await createFixture({ cols: 120, rows: 45, sessions: [] });
    const sessions: Session[] = LABELS.map((label, i) => ({
      id: `h2a-${label}`,
      label,
      mtime: 1_700_000_000_000 + (10 - i) * 1_000,
      script: agentScript(label.toUpperCase(), join(f.directory, `rx-${label}.log`)),
    }));
    // Registry rows of the 10 sessions, created now; their CLIs are older
    // than the launch window by the time the station shows them.
    await writeFile(
      join(f.directory, "config", ".config", "sentropic", "h2a", "registry.json"),
      JSON.stringify({
        version: 1,
        entries: sessions.map((s) => ({
          id: s.id, tool: "claude", kind: "local-native", cwd: join(f.directory, "home", "src", "demo"), label: s.label,
          tmuxSession: s.id, source: "run", sessionClass: "human",
          lastSeenAt: new Date(s.mtime).toISOString(), enrolledAt: new Date(s.mtime).toISOString(),
        })),
      }),
    );
    for (const s of sessions) await f.create(s);
    for (const s of sessions) {
      await until(() => true);
      const deadline = Date.now() + 30_000;
      while (true) {
        const { chunks } = await f.client.readOutput(s.id, 0, 30_000);
        // A PTY can split the prompt across output chunks.
        if (chunks.map((chunk) => chunk.data).join("").includes("PRÊT>")) break;
        if (Date.now() > deadline) throw new Error(`${s.id} never printed its prompt`);
        await sleep(50);
      }
    }
    await sleep(5_200);
    const outer = f.station();
    await until(() => outer.output().includes("▾ demo"), 30_000, "panel");
    await until(() => LABELS.every((label) => outer.screen().length > 0 && Array.from({ length: 45 }, (_, y) => outer.panel(y)).some((t) => t.includes(label))), 30_000, "ten rows");
    await until(() => outer.sentinels() >= 1, 30_000, "first display");
    await outer.flush();

    const firstImage: number[] = [];
    const inputOpen: number[] = [];
    let lineFeeds = 0;
    let erases = 0;
    let scrollbackAdded = 0;
    // s01 is displayed first: the cycle starts on s02 and ends back on s01.
    const order = [...LABELS.slice(1), LABELS[0]!];
    for (let pass = 0; pass < 2; pass += 1) {
      for (const label of order) {
        const tag = label.toUpperCase();
        await sleep(150);
        await outer.flush();
        const before = outer.scrollback();
        const mark = outer.mark();
        const sentinels = outer.sentinels();
        const sent = outer.clickLabel(label);
        const shown = await outer.when(
          () => outer.session(44).startsWith(`${tag} PRÊT>`) && outer.session(43).includes("ligne 2000"),
          10_000,
          `${label} image`,
        );
        firstImage.push(shown - sent);
        await until(() => outer.sentinels() > sentinels, 10_000, `${label} input`);
        inputOpen.push(performance.now() - sent);
        await sleep(100);
        await outer.flush();
        const bytes = outer.since(mark);
        lineFeeds += bytes.split("\n").length - 1;
        erases += (bytes.match(/\x1b\[[23]J/g) ?? []).length;
        scrollbackAdded += outer.scrollback() - before;
        // The screen is the session's last lines: 1957..2000 and the prompt.
        expect(outer.session(43)).toBe(`${tag} ligne 2000 — historique du faux agent`);
        expect(outer.session(0)).toBe(`${tag} ligne 1957 — historique du faux agent`);
      }
    }
    // Owner target: 0 line scrolls by at a click (it was 267 line feeds).
    expect(lineFeeds).toBe(0);
    expect(erases).toBe(0);
    expect(scrollbackAdded).toBe(0);
    // Measured (targets 50 ms provisional, 120 ms exact, 150 ms input on the
    // workstation; the bound here only guards against a regression on CI).
    await measure({ firstImageP95: p95(firstImage), inputOpenP95: p95(inputOpen), firstImage, inputOpen });
    expect(p95(firstImage)).toBeLessThan(1_000);

    // History on demand: the wheel opens it in the pane, page by page.
    const displayed = order.at(-1)!.toUpperCase();
    const wheelSent = performance.now();
    outer.terminal.write("\x1b[<64;80;20M");
    const firstPage = await outer.when(() => outer.session(44).startsWith("History"), 10_000, "history footer");
    await outer.when(() => outer.session(40).includes("ligne 19"), 10_000, "history page");
    const historyMs = firstPage - wheelSent;
    outer.terminal.write("\x1b[H");
    await outer.when(() => outer.session(0) === `${displayed} ligne 0001 — historique du faux agent`, 10_000, "line 0001");
    outer.terminal.write("\x1b[6~");
    await outer.when(() => outer.session(0) === `${displayed} ligne 0044 — historique du faux agent`, 10_000, "next page");
    expect(outer.scrollback()).toBe(0);
    // End goes back to the live screen in one paint.
    outer.terminal.write("\x1b[F");
    await outer.when(() => outer.session(44).startsWith(`${displayed} PRÊT>`), 10_000, "live again");
    await measure({ historyFirstPageMs: historyMs });
    expect(historyMs).toBeLessThan(2_000);

    // The explicit command pours the history into the outer scrollback.
    outer.terminal.write("\x1b[5~");
    await outer.when(() => outer.session(44).startsWith("History"), 10_000, "history again");
    outer.terminal.write("v");
    await outer.when(() => outer.scrollback() >= 1_900, 20_000, "poured history");
    await outer.when(() => outer.session(44).startsWith(`${displayed} PRÊT>`), 10_000, "live after pour");
    const poured = Array.from({ length: outer.outer.buffer.normal.baseY }, (_, y) =>
      outer.outer.buffer.normal.getLine(y)?.translateToString(true) ?? "",
    );
    expect(poured.some((line) => line.includes(`${displayed} ligne 0001`))).toBe(true);

    // No keystroke reached any session: every byte above went to the pane.
    expect(await f.received()).toEqual([]);
    outer.terminal.write("\x1c");
    await until(outer.ended, 10_000, "close");
  }, 240_000);

  it("shows a launch card, then the settled screen at once, live after 5 s at the latest, Enter forcing it", async () => {
    const f = await createFixture({ cols: 120, rows: 45, sessions: [] });
    const rx = (label: string) => join(f.directory, `rx-${label}.log`);
    const sessions: Session[] = [
      // Each new station shows the most recent live session: the one just created.
      { id: "h2a-slow", label: "slow", mtime: 1_700_000_700_000, script: slowCliScript("SLOW", 2_500, rx("slow")) },
      { id: "h2a-never", label: "never", mtime: 1_700_000_800_000, script: slowCliScript("NEVER", 0, rx("never")) },
      { id: "h2a-forced", label: "forced", mtime: 1_700_000_900_000, script: slowCliScript("FORCED", 0, rx("forced")) },
    ];
    await writeFile(
      join(f.directory, "config", ".config", "sentropic", "h2a", "registry.json"),
      JSON.stringify({
        version: 1,
        entries: sessions.map((s) => ({
          id: s.id, tool: "claude", kind: "local-native", cwd: join(f.directory, "home", "src", "demo"), label: s.label,
          tmuxSession: s.id, source: "run", sessionClass: "human",
          lastSeenAt: new Date(s.mtime).toISOString(), enrolledAt: new Date(s.mtime).toISOString(),
        })),
      }),
    );
    // 1. A CLI that boots for 2.5 s, displayed while it starts.
    const slowCreated = performance.now();
    await f.create(sessions[0]!);
    let outer = f.station();
    const card = await outer.when(() => outer.screen().some((t) => t.includes("slow is starting")), 20_000, "card");
    expect(card - slowCreated).toBeLessThan(5_000);
    const live = await outer.when(() => outer.session(1).startsWith("SLOW READY>"), 20_000, "settled screen");
    // The boot redraws were never streamed: their colour never reached the terminal.
    expect(outer.output()).not.toContain("38;5;201");
    const lastBootByte = slowCreated + 2_500;
    await measure({ revealAfterBootMs: live - lastBootByte, cardMs: card - slowCreated });
    expect(live - lastBootByte).toBeLessThan(2_000);
    outer.terminal.write("\x1c");
    await until(outer.ended, 10_000, "close");

    // 2. A CLI that never settles: live 5 s after its start at the latest.
    // (A new station without memory opens on the most recent session.)
    await rm(f.statePath, { force: true });
    const neverCreated = performance.now();
    await f.create(sessions[1]!);
    outer = f.station();
    await outer.when(() => outer.screen().some((t) => t.includes("never is starting")), 20_000, "card of never");
    const neverLive = await outer.when(() => outer.output().includes("38;5;201"), 10_000, "live spinner");
    await measure({ deadlineMs: neverLive - neverCreated });
    expect(neverLive - neverCreated).toBeGreaterThanOrEqual(4_500);
    expect(neverLive - neverCreated).toBeLessThan(7_000);
    outer.terminal.write("\x1c");
    await until(outer.ended, 10_000, "close");

    // 3. Enter forces the live display at once, and never reaches the CLI.
    await rm(f.statePath, { force: true });
    await f.create(sessions[2]!);
    outer = f.station();
    await outer.when(() => outer.screen().some((t) => t.includes("forced is starting")), 20_000, "card of forced");
    // The sentinel query starts the handshake. The normal panel header only
    // returns after the station reopens input and clears the switching notice.
    await outer.when(
      () => outer.sentinels() >= 1 && outer.panel(0).includes("Portefeuilles"),
      10_000,
      "input of forced",
    );
    expect(outer.output()).not.toContain("38;5;201");
    const mark = outer.mark();
    const enter = performance.now();
    outer.terminal.write("\r");
    const forced = await outer.when(() => outer.since(mark).includes("38;5;201"), 5_000, "forced live");
    await measure({ forceShowMs: forced - enter });
    expect(forced - enter).toBeLessThan(1_000);
    await sleep(300);
    expect(await f.received()).toEqual([]);
    outer.terminal.write("\x1c");
    await until(outer.ended, 10_000, "close");
  }, 120_000);
});
