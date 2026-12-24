/**
 * The pane refresh keeps what is on screen and reads each store file once:
 * - no portfolio loses its counter or its hydrated title during a refresh;
 * - unchanged inbox, registry, presence and transcript files are not re-read;
 * - a file removed between its listing and its read is absent, not a degradation.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({
  paths: [] as string[],
  fds: new Map<number, string>(),
  /** Runs once a directory is listed, before any of its files is read. */
  afterListing: undefined as ((dir: string) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      reads.fds.set(fd, String(args[0]));
      return fd;
    }) as typeof actual.openSync,
    readSync: ((fd: number, ...rest: unknown[]) => {
      reads.paths.push(reads.fds.get(fd) ?? "?");
      return (actual.readSync as (...a: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.readSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      reads.paths.push(String(args[0]));
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    readdirSync: ((...args: unknown[]) => {
      const names = (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
      reads.afterListing?.(String(args[0]));
      return names;
    }) as typeof actual.readdirSync,
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: ((...args: Parameters<typeof actual.open>) => {
      reads.paths.push(String(args[0]));
      return actual.open(...args);
    }) as typeof actual.open,
    readdir: (async (...args: unknown[]) => {
      const names = await (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
      reads.afterListing?.(String(args[0]));
      return names;
    }) as typeof actual.readdir,
  };
});

import type { RemoteCliConfig } from "../config.js";
import { createNativeStatusBar } from "./op.js";
import { buildRightPanelSnapshot, RightPanelController, type RightPanelSnapshot } from "./right-panel.js";
import { buildLiveRightPanelSnapshot, TranscriptScanCache } from "./right-panel-snapshot.js";
import { runStation } from "./station.js";

const dirs: string[] = [];
afterEach(() => {
  reads.afterListing = undefined;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const OLD = new Date(Date.now() - 3_600_000);

/** Writes a file whose state, and its directory's, is settled. */
function put(dir: string, name: string, value: unknown): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  utimesSync(path, OLD, OLD);
  utimesSync(dir, OLD, OLD);
  return path;
}

const escalation = (id: string, text: string) => ({
  protocol: "sentropic.h2a", id, type: "escalate", actor: { instance: "host:fixture" },
  target: { instance: "host:owner" }, body: { text }, createdAt: OLD.toISOString(),
});

function store(groups: number, transcripts: number) {
  const home = mkdtempSync(join(tmpdir(), "h2a-pane-refresh-"));
  dirs.push(home);
  const config: RemoteCliConfig = { layout: {
    maxAgeHours: 48, maxPerWindow: 12, sharedWindows: 1, multiSession: {}, multiSessionDefault: 3,
    groups: Array.from({ length: groups }, (_, g) => ({ title: `Garden ${g}`, projects: [`plot-${g}`], open: true })),
  } };
  const entries = [];
  for (let g = 0; g < groups; g += 1) {
    const cwd = join(home, "src", `plot-${g}`);
    mkdirSync(cwd, { recursive: true });
    const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    for (let k = 0; k < transcripts; k += 1) {
      put(dir, `22222222-2222-4222-8222-${String(g * 1000 + k).padStart(12, "0")}.jsonl`, `${JSON.stringify({ type: "user", cwd })}\n`);
    }
    entries.push({
      id: `h2a-plot-${g}`, tool: "claude", kind: "local-native", cwd, label: `plot ${g}`, tmuxSession: `h2a-plot-${g}`,
      source: "run", sessionClass: "human", enrolledAt: OLD.toISOString(), lastSeenAt: OLD.toISOString(),
    });
  }
  const registryPath = put(home, "registry.json", { version: 1, entries });
  const h2aRoot = join(home, ".h2a");
  put(join(h2aRoot, "inbox", "host__owner"), "env__1.json", escalation("env:1", "Water the hedge?"));
  put(join(h2aRoot, "inbox", "host__peer"), "env__2.json", { ...escalation("env:2", "x"), type: "message" });
  put(join(h2aRoot, "presence"), "one.json", { instance: "host:fixture", heartbeatAt: new Date().toISOString() });
  return { home, config, registryPath, h2aRoot };
}

function snapshotOf(s: ReturnType<typeof store>) {
  return buildLiveRightPanelSnapshot({
    currentSessionId: "", home: s.home, config: s.config, registryPath: s.registryPath, h2aRoot: s.h2aRoot, env: {},
    collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
    listTmux: async () => ({ known: true, sessions: [] }),
    unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
    trackSources: [],
    // A new scan cache each time: an expired scan walks the transcripts again.
    scanCache: new TranscriptScanCache(),
  });
}

describe("pane refresh", () => {
  it("never takes back a counter or a hydrated title while a refresh runs", async () => {
    const s = store(6, 60);
    const seen: RightPanelSnapshot[] = [];
    const stdin = Object.assign(new EventEmitter(), { isTTY: false, resume() {}, pause() {} });
    const stdout = { columns: 140, rows: 42, isTTY: false, write: () => true };
    const t0 = Date.now();
    // The clock runs 100 times faster: every refresh comes due while the
    // previous hydration still runs, as on a large store.
    const now = () => t0 + (Date.now() - t0) * 100;
    const run = runStation({
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now,
      delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2))),
      onResize() {}, offResize() {}, endpoints: () => [],
      connect: async () => { throw new Error("no host"); },
    }, {
      locale: "en",
      createStatusBar: (id) => createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, now),
      onEvent: (event) => { if (event.type === "snapshot") seen.push(event.snapshot); },
      panel: { snapshotOptions: {
        home: s.home, config: s.config, registryPath: s.registryPath, h2aRoot: s.h2aRoot, env: {},
        unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
      } },
    });
    await vi.waitFor(() => {
      expect(seen.length).toBeGreaterThan(20);
      expect(seen.at(-1)!.workspaces.filter((w) => (w.restorable ?? []).length > 1)).toHaveLength(6);
    }, { timeout: 10_000, interval: 20 });
    stdin.emit("data", Buffer.from([0x1c]));
    await run;

    const best = new Map<string, number>();
    const lost: string[] = [];
    for (const snapshot of seen) {
      for (const w of snapshot.workspaces) {
        const rows = w.loaded === false ? -1 : (w.restorable ?? []).length;
        const before = best.get(w.title) ?? -1;
        if (rows < before) lost.push(`${w.title}: ${before} -> ${rows}`);
        best.set(w.title, rows);
      }
    }
    expect(lost).toEqual([]);
  });

  it("reads unchanged inbox, registry, presence and transcripts once, and sees a new envelope", async () => {
    const s = store(2, 5);
    const load = () => snapshotOf(s);
    const storeReads = () => reads.paths.filter((path) => path.startsWith(s.home)).map((path) => path.slice(s.home.length + 1));

    reads.paths.length = 0;
    const first = await load();
    expect(first.decisions.map((d) => d.title)).toEqual(["Water the hedge?"]);
    expect(storeReads()).toEqual(expect.arrayContaining(["registry.json", ".h2a/inbox/host__peer/env__2.json", ".h2a/presence/one.json"]));

    reads.paths.length = 0;
    const second = await load();
    expect(storeReads()).toEqual([]);
    expect(second.decisions).toEqual(first.decisions);
    expect(second.workspaces).toEqual(first.workspaces);

    // Published the way the store does: a complete file, then one rename.
    const inbox = join(s.h2aRoot, "inbox", "host__owner");
    writeFileSync(join(inbox, "env__3.tmp"), JSON.stringify(escalation("env:3", "Prune the vine?")));
    renameSync(join(inbox, "env__3.tmp"), join(inbox, "env__3.json"));
    reads.paths.length = 0;
    const third = await load();
    expect(third.decisions.map((d) => d.title).sort()).toEqual(["Prune the vine?", "Water the hedge?"]);
    expect(storeReads()).toEqual([".h2a/inbox/host__owner/env__3.json"]);

    // Consumed: the row leaves.
    rmSync(join(inbox, "env__1.json"));
    expect((await load()).decisions.map((d) => d.title)).toEqual(["Prune the vine?"]);
  });

  it.each([
    ["an inbox envelope", ["inbox", "host__owner"], "env__9.json", escalation("env:9", "Gone?")],
    ["a presence file", ["presence"], "two.json", { instance: "host:gone", heartbeatAt: new Date().toISOString() }],
  ])("treats %s removed between listing and reading as absent", async (_label, sub, name, value) => {
    const s = store(1, 1);
    const dir = join(s.h2aRoot, ...sub);
    const path = put(dir, name, value);
    let removed = 0;
    reads.afterListing = (listed) => {
      if (listed !== dir || removed > 0) return;
      removed += 1;
      rmSync(path);
    };
    const snapshot = await snapshotOf(s);
    expect(removed).toBe(1);
    expect(snapshot.degraded).toBe(false);
    expect(snapshot.decisions.map((d) => d.title)).toEqual(["Water the hedge?"]);
  });

  it.each([
    ["inbox envelope", ["inbox", "host__owner"]],
    ["presence file", ["presence"]],
  ])("still reports an unreadable %s as a degradation", async (_label, sub) => {
    const s = store(1, 1);
    // Listed as a file, but reading it fails with EISDIR.
    mkdirSync(join(s.h2aRoot, ...sub, "broken.json"));
    expect((await snapshotOf(s)).degraded).toBe(true);
  });

  it("writes nothing to the terminal when a refresh changes nothing", () => {
    let written = 0;
    const snapshot = (label: string) => buildRightPanelSnapshot({
      groups: [{ title: "Garden", sessions: [{ id: "h2a-plot", label, status: "idle" }] }], decisions: [], degraded: false,
    });
    const panel = new RightPanelController({
      stdout: { columns: 140, rows: 30, write: () => { written += 1; return true; } },
      snapshot: snapshot("hedge"), showPortfolios: true,
    });
    panel.setOpen(true);
    panel.paint();
    written = 0;
    panel.setSnapshot(snapshot("hedge"));
    expect(written).toBe(0);
    panel.setSnapshot(snapshot("vine"));
    expect(written).toBe(1);
    panel.paint();
    expect(written).toBe(2);
  });
});
