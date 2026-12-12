/**
 * Increment 8 wiring suite (review q-747 D1): the panel built by production
 * code must actually sweep. Constructing the controller alone cannot prove it,
 * because the test helper of the sweep suite injects `webjobsRoot` itself: the
 * sweep would be green and inert in the product.
 *
 * So this suite builds the REAL station, through `runStation`, with the same
 * fixture journal the sweep suite plants, and lets a real timer pass.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  runStation,
  type StationOptions,
  type StationRuntime,
  type StationStatusBar,
} from "./station.js";
import { PANE_WEBJOB_SWEEP_INTERVAL_MS } from "./right-panel-webjobs.js";
import {
  commitWebjob,
  jobIdFor,
  scopedKeyFor,
  webjobPaths,
  type ProcessIdentity,
} from "../subcontractors/webjobs.js";
import type { RemoteCliConfig } from "../config.js";

/* Scratch dir inside the package (never /tmp, never an overlay). */
const SCRATCH_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", ".test-scratch", "station-webjobs-sweep");

const BOOT = "11111111-2222-4333-8444-555555555555";
const CONDUCTOR = "aaaaaaaa-1111-4111-8111-111111111111";
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const PROC: ProcessIdentity = { bootId: BOOT, pid: 48_000, pidStartTime: "91000" };
const KEY = `${T0}-5c2e9d1a-8b7f-4c10-9a3d-1e2f3a4b5c6d`;

/**
 * One configured local portfolio. A station with nothing at all to show refuses
 * (`station.refusal.noSession`) and returns before its loop, so it never reaches
 * an idle pause. A pane that hosts a sweep is a pane that opened.
 */
const FIXTURE_LAYOUT: RemoteCliConfig = {
  layout: { maxPerWindow: 12, sharedWindows: 2, groups: [{ title: "core", projects: ["h2a"] }] },
};

/** The station's own `terminate` handler: how this fixture tells it to leave. */
let leave: (() => void) | undefined;

let home: string;
let root: string;

/** One fictitious `enqueue` through the real locked commit path, as the CLI does. */
function plantQueued(): void {
  mkdirSync(join(root, "subcontractors"), { recursive: true });
  const written = commitWebjob(root, { kind: "enqueue", key: KEY, reporterUuid: CONDUCTOR,
    reporterKeyId: "fixture-key", authScope: "webjob.report", conductorUuid: CONDUCTOR, source: "web-queue",
    queue: "gemini-carbon", model: "gemini-carbon", label: "carbon-review", order: "0.07", proc: PROC },
  { nowMs: T0, clockMs: T0, bootId: BOOT,
    keyOwner: agentUuid => (agentUuid === CONDUCTOR ? "fixture-key" : undefined) });
  if (written.code !== 0) throw new Error(`fixture enqueue refused with ${written.code}`);
}

/** The journal's `stale` lines, parsed: the assertion reads fields, never bytes. */
function staleEvents(): Record<string, unknown>[] {
  return readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(event => event.event === "stale");
}

/** A status bar that reserves nothing (the station's plain fake). */
class PlainStatusBar implements StationStatusBar {
  childRows(): number | undefined {
    return 40;
  }
  async probe(): Promise<void> {}
  onResize(): void {}
  flushAfterOutputBatch(): void {}
  flushPendingSequence(): string {
    return "";
  }
  resumeAfterReset(): void {}
  dispose(): void {}
  peekRestoreSequence(): string {
    return "";
  }
  restoreSequence(): string {
    return "";
  }
  transformChildOutput(data: string): string {
    return data;
  }
  setRightPanel(): void {}
  setOnBeforeActivate(): void {}
  setRightPanelMarkerProvider(): void {}
  setSelectedDelegatedNamesProvider(): void {}
  isActive(): boolean {
    return false;
  }
  paint(): void {}
  onRightPanelGeometryChange(): void {}
  restoreChildStateSequence(): string {
    return "";
  }
}

/** Nothing is attached: the station opens on its configured portfolio, then leaves on request. */
const runtime = (): StationRuntime => ({
  stdin: { setRawMode: () => undefined, resume: () => undefined, pause: () => undefined,
    on: () => undefined, off: () => undefined, removeListener: () => undefined,
    isTTY: true } as unknown as NodeJS.ReadStream,
  stdout: { columns: 160, rows: 40, isTTY: true, write: () => true,
    on: () => undefined, off: () => undefined } as unknown as NodeJS.WriteStream,
  now: () => T0,
  delay: async () => { await new Promise<void>(resolve => setTimeout(resolve, 5)); },
  onResize: () => undefined,
  offResize: () => undefined,
  onTerminate: (listener) => { leave = listener; },
  offTerminate: () => { leave = undefined; },
  saveTerminalReset: () => undefined,
  endpoints: () => [],
  connect: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
});

const options = (done: () => void): StationOptions => ({
  createStatusBar: () => new PlainStatusBar(),
  locale: "en",
  tty: "/dev/pts/9",
  pid: 9001,
  panel: {
    width: 32,
    env: {},
    // The pane picks its h2a root from the panel environment: give it ours.
    snapshotOptions: { home, env: { H2A_ROOT: root }, config: FIXTURE_LAYOUT, trackSources: [] },
  },
  onEvent: (event) => { if (event.type === "idle") done(); },
});

beforeEach(() => {
  leave = undefined;
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  home = mkdtempSync(join(SCRATCH_ROOT, "h-"));
  root = join(home, "h2a-workspace", ".h2a");
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("the station hands the pane its h2a root", () => {
  it("should persist a stale from the sweep the station hosts, not just from a helper", async () => {
    plantQueued();
    expect(staleEvents()).toHaveLength(0);

    let closed = false;
    const finished = runStation(runtime(), options(() => { closed = true; }));
    /* One cadence of the ruling, then the station is told to leave. */
    await new Promise<void>(resolve => setTimeout(resolve, PANE_WEBJOB_SWEEP_INTERVAL_MS + 1_500));
    try {
      expect(closed, "the station never reached its idle pause").toBe(true);
    } finally {
      leave?.();
      await finished;
    }

    const stale = staleEvents();
    expect(stale, "the pane hosted no sweep at all: webjobsRoot was never wired").toHaveLength(1);
    expect(stale[0]).toMatchObject({ scopedKey: scopedKeyFor(CONDUCTOR, KEY), jobId: jobIdFor(scopedKeyFor(CONDUCTOR, KEY)) });
  }, 20_000);
});
