/**
 * inc5-5 — the six gaps found by the functional demo of inc5-4:
 *
 *  1. A relaunched pin keeps its portfolio, workspace, role and pin cwd (a
 *     hook row in a scratch worktree no longer moves it under `other`).
 *  2. Ctrl-\ leaves a clean screen (covered in station.test.ts, inc5-5 block).
 *  3. An owner-stopped pin stays in the tree, paused (⏸), next to live sessions.
 *  4. tmux 3.6 "error connecting to … (No such file or directory)" means no
 *     server, not an unknown state.
 *  5. `h2a delegate` writes the parent link outside tmux too.
 *  6. The first keystroke after the display is kept (station.test.ts, inc5-5
 *     block; filter unit tests below).
 *
 * Synthetic data and scratch directories under the runner TMPDIR only; never
 * the live workstation.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import { resolveDelegateLinks } from "../delegate.js";
import type { RegistryEntry } from "../registry.js";
import {
  currentNativePtySessionName,
  isTmuxNoServerDetail,
  listLocalSessionsWithDiagnostics,
} from "../tmux.js";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  type RightPanelPinnedRow,
  type RightPanelSession,
} from "./right-panel.js";
import {
  groupPanelSessions,
  placeLiveSessionsUnderPins,
  resolvePinnedRowsForGroup,
  type PanelLiveSession,
} from "./right-panel-snapshot.js";
import { TransitionKeystrokeFilter } from "./transition-input.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});
function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratch.push(dir);
  return dir;
}

const STP_CONV = "f0000000-0000-4000-8000-000000000821";
const SENTROPIC_CONV = "f0000000-0000-4000-8000-000000000149";
const SURCH_CONV = "f0000000-0000-4000-8000-000000000937";
const GRAPHLM_CONV = "f0000000-0000-4000-8000-000000000405";

const SENTROPIC_GROUP = {
  title: "Sentropic",
  open: true,
  projects: ["sentropic", "p01-abcdefghij", "h2a"],
  pinned: [
    { convId: SENTROPIC_CONV, label: "Sentropic" },
    { convId: STP_CONV, label: "a01-abcd" },
  ],
};

function row(fields: Partial<RegistryEntry> & Pick<RegistryEntry, "id" | "cwd">): RegistryEntry {
  return {
    tool: "claude",
    kind: "local-native",
    source: "run",
    sessionClass: "human",
    enrolledAt: "2026-11-15T20:05:44.094Z",
    lastSeenAt: "2026-11-15T20:05:44.094Z",
    ...fields,
  } as RegistryEntry;
}

/** The registry shape seen on the workstation: run rows in the project, a newer hook row in a scratch worktree. */
function driftedRegistry(home: string, withProjectRow = true): RegistryEntry[] {
  const src = join(home, "src");
  const rows: RegistryEntry[] = [
    row({
      id: "sentropic",
      cwd: join(src, "sentropic"),
      convId: SENTROPIC_CONV,
      label: "Sentropic",
      tmuxSession: "h2a-sentropic",
      lastSeenAt: "2026-11-30T10:00:00.000Z",
    }),
    row({
      id: STP_CONV,
      kind: "local",
      source: "hook",
      cwd: join(src, "p01-abcdefghij", ".tmp", "wt-w0"),
      convId: STP_CONV,
      lastSeenAt: "2026-12-01T03:01:28.590Z",
    }),
  ];
  if (withProjectRow) {
    rows.unshift(
      row({
        id: "a01-abcd",
        cwd: join(src, "p01-abcdefghij"),
        convId: STP_CONV,
        label: "a01-abcd",
        tmuxSession: "h2a-a01-abcd",
        lastSeenAt: "2026-11-21T12:41:11.805Z",
      }),
    );
  }
  return rows;
}

function homeWithProjects(): string {
  const home = scratchDir("h2a-inc5-5-home");
  for (const p of ["sentropic", "p01-abcdefghij/.tmp/wt-w0", "h2a", "p06-a", "p09-abc"]) {
    mkdirSync(join(home, "src", p), { recursive: true });
  }
  return home;
}

/** Panel painted into a headless xterm; returns the panel column text per row. */
async function paintPanel(
  snapshot: ReturnType<typeof buildRightPanelSnapshot>,
  cols = 120,
  rows = 60,
): Promise<string[]> {
  const term = new XtermTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  const out = {
    isTTY: true,
    columns: cols,
    rows,
    chunks: [] as string[],
    write(chunk: string): boolean {
      this.chunks.push(String(chunk));
      return true;
    },
  };
  const panel = new RightPanelController({
    stdout: out as unknown as NodeJS.WriteStream,
    snapshot,
    width: 60,
    side: "left",
    clickActivates: true,
    groupRestorable: true,
    showPortfolios: true,
    isStatusBarActive: () => false,
  });
  panel.setOpen(true, { focus: true });
  panel.paint();
  await new Promise<void>((resolve) => term.write(out.chunks.join(""), resolve));
  const lines: string[] = [];
  for (let y = 0; y < rows; y += 1) {
    lines.push(term.buffer.active.getLine(y)?.translateToString(true, 0, 59) ?? "");
  }
  term.dispose();
  panel.dispose();
  return lines;
}

const portfolioAbove = (lines: string[], index: number): string | undefined => {
  for (let k = index - 1; k >= 0; k -= 1) if (/^[▾▸] /.test(lines[k]!)) return lines[k]!.trim();
  return undefined;
};
const workspaceAbove = (lines: string[], index: number): string | undefined => {
  for (let k = index - 1; k >= 0; k -= 1) if (/^ {2}[▾▸] /.test(lines[k]!)) return lines[k]!.trim();
  return undefined;
};

describe("inc5-5 gap 1 — a relaunched pin keeps its portfolio, workspace, role and cwd", () => {
  it("relaunches in the portfolio project, not in the drifted cwd of the newest hook row", () => {
    const home = homeWithProjects();
    const { pinned } = resolvePinnedRowsForGroup({
      group: SENTROPIC_GROUP as never,
      home,
      registryEntries: driftedRegistry(home),
    });
    const stp = pinned.find((p) => p.convId === STP_CONV)!;
    expect(stp.project).toBe("p01-abcdefghij");
    expect(stp.workspace).toBe("p01-abcdefghij");
    expect(stp.role).toBe("conductor");
    expect(stp.relaunch?.cwd).toBe(join(home, "src", "p01-abcdefghij"));
    // The session name still comes from the newest row (unchanged behaviour).
    expect(stp.relaunch?.name).toBe("h2a-a01-abcd");
  });

  it("falls back to the portfolio project that encloses the drifted cwd when no row is in the portfolio", () => {
    const home = homeWithProjects();
    const { pinned } = resolvePinnedRowsForGroup({
      group: SENTROPIC_GROUP as never,
      home,
      registryEntries: driftedRegistry(home, false),
    });
    const stp = pinned.find((p) => p.convId === STP_CONV)!;
    expect(stp.project).toBe("p01-abcdefghij");
    expect(stp.relaunch?.cwd).toBe(join(home, "src", "p01-abcdefghij"));
  });

  it("keeps the cwd of a row already inside the portfolio untouched", () => {
    const home = homeWithProjects();
    const { pinned } = resolvePinnedRowsForGroup({
      group: SENTROPIC_GROUP as never,
      home,
      registryEntries: driftedRegistry(home),
    });
    const sentropic = pinned.find((p) => p.convId === SENTROPIC_CONV)!;
    expect(sentropic.project).toBe("sentropic");
    expect(sentropic.relaunch?.cwd).toBe(join(home, "src", "sentropic"));
  });

  it("keeps the pin placement while an older session still runs in the drifted cwd", () => {
    const home = homeWithProjects();
    const live: RightPanelSession = {
      id: "h2a-a01-abcd",
      label: "a01-abcd",
      status: "running",
      project: "p01-abcdefghij/.tmp/wt-w0",
      workspace: "p01-abcdefghij/.tmp/wt-w0",
      displayedHere: false,
      controlledElsewhere: false,
      tool: "claude",
    };
    const { pinned } = resolvePinnedRowsForGroup({
      group: SENTROPIC_GROUP as never,
      home,
      registryEntries: driftedRegistry(home),
      liveByConvId: new Map([[STP_CONV, live]]),
    });
    const stp = pinned.find((p) => p.convId === STP_CONV)!;
    expect(stp.sessionId).toBe("h2a-a01-abcd");
    expect(stp.project).toBe("p01-abcdefghij");
    expect(stp.role).toBe("conductor");
  });

  it("groups the live session of a pin under the pin portfolio, with the pin role, never under other", () => {
    const sessions: PanelLiveSession[] = [
      {
        id: "h2a-a01-abcd",
        label: "a01-abcd",
        project: "p01-abcdefghij/.tmp/wt-w0",
        cwd: "/scratch/src/p01-abcdefghij/.tmp/wt-w0",
        tool: "claude",
        mtimeMs: 1,
        status: "idle",
        displayedHere: true,
        controlledElsewhere: false,
        compatGuard: false,
        draftCapability: "refused-no-capability",
        draftRecovery: "none",
      },
      {
        id: "h2a-loose",
        label: "loose",
        project: "elsewhere",
        cwd: "/scratch/src/elsewhere",
        tool: "claude",
        mtimeMs: 1,
        status: "idle",
        displayedHere: false,
        controlledElsewhere: false,
        compatGuard: false,
        draftCapability: "refused-no-capability",
        draftRecovery: "none",
      },
    ];
    const pins: RightPanelPinnedRow[] = [
      {
        convId: STP_CONV,
        label: "a01-abcd",
        role: "conductor",
        project: "p01-abcdefghij",
        workspace: "p01-abcdefghij",
        sessionId: "h2a-a01-abcd",
        status: "running",
      },
    ];
    const placed = placeLiveSessionsUnderPins(sessions, [pins]);
    expect(placed[0]).toMatchObject({ project: "p01-abcdefghij", role: "conductor" });
    expect(placed[1]).toBe(sessions[1]);
    const groups = groupPanelSessions(placed, {
      groups: [SENTROPIC_GROUP],
    } as never);
    const sentropic = groups.find((g) => g.title === "Sentropic")!;
    expect(sentropic.sessions.map((s) => s.id)).toEqual(["h2a-a01-abcd"]);
    const other = groups.find((g) => g.title === "other");
    expect(other?.sessions.map((s) => s.id) ?? []).toEqual(["h2a-loose"]);
  });

  it("draws a live pin once, as conductor under Sentropic / p01-abcdefghij, even if the session sits under other", async () => {
    const live = (id: string, label: string, project: string): RightPanelSession => ({
      id,
      label,
      status: "idle",
      project,
      workspace: project,
      displayedHere: false,
      controlledElsewhere: false,
      tool: "claude",
    });
    const snapshot = buildRightPanelSnapshot({
      groups: [
        {
          title: "Sentropic",
          groupKey: "title:Sentropic",
          isConfiguredGroup: true,
          open: true,
          members: ["sentropic", "p01-abcdefghij", "h2a"],
          sessions: [live("h2a-sentropic", "Sentropic", "sentropic")],
          pinned: [
            { convId: SENTROPIC_CONV, label: "Sentropic", role: "conductor", project: "sentropic", workspace: "sentropic", sessionId: "h2a-sentropic", status: "running" },
            { convId: STP_CONV, label: "a01-abcd", role: "conductor", project: "p01-abcdefghij", workspace: "p01-abcdefghij", sessionId: "h2a-a01-abcd", status: "running" },
          ],
        },
        {
          title: "other",
          groupKey: "view:other",
          isConfiguredGroup: false,
          open: true,
          sessions: [live("h2a-a01-abcd", "a01-abcd", "p01-abcdefghij/.tmp/wt-w0")],
        },
      ],
      decisions: [],
    });
    const lines = await paintPanel(snapshot);
    const stpRows = lines.map((l, i) => ({ l, i })).filter(({ l }) => /(conductor|agent) · a01-abcd\b/.test(l));
    expect(stpRows).toHaveLength(1);
    const { l, i } = stpRows[0]!;
    expect(l).toMatch(/conductor · a01-abcd/);
    expect(portfolioAbove(lines, i)).toMatch(/^▾ Sentropic/);
    expect(workspaceAbove(lines, i)).toBe("▾ p01-abcdefghij");
    expect(lines.some((line) => /conductor · Sentropic/.test(line))).toBe(true);
  });
});

describe("inc5-5 gap 3 — an owner-stopped pin stays visible, paused, next to live sessions", () => {
  it("lists the stopped pin with ⏸ in a portfolio that has live sessions", async () => {
    const snapshot = buildRightPanelSnapshot({
      groups: [
        {
          title: "Portfolio infra",
          groupKey: "title:Portfolio infra",
          isConfiguredGroup: true,
          open: true,
          members: ["p06-a", "p09-abc"],
          sessions: [
            {
              id: "h2a-p06-a",
              label: "p06-a",
              status: "idle",
              project: "p06-a",
              workspace: "p06-a",
              displayedHere: false,
              controlledElsewhere: false,
              tool: "claude",
            },
          ],
          pinned: [
            { convId: SURCH_CONV, label: "p06-a", role: "conductor", project: "p06-a", workspace: "p06-a", sessionId: "h2a-p06-a", status: "running" },
            {
              convId: GRAPHLM_CONV,
              label: "p09-abc",
              role: "conductor",
              project: "p09-abc",
              workspace: "p09-abc",
              state: "ended",
              reason: "stopped-by-owner",
              stoppedByOwner: true,
              stopOutcome: "effect.succeeded",
            },
          ],
        },
      ],
      decisions: [],
    });
    const lines = await paintPanel(snapshot);
    const index = lines.findIndex((l) => /conductor · p09-abc/.test(l));
    expect(index).toBeGreaterThan(-1);
    expect(lines[index]).toContain("⏸");
    expect(workspaceAbove(lines, index)).toBe("▾ p09-abc");
    expect(portfolioAbove(lines, index)).toMatch(/^▾ Portfolio infra/);
    // The live session of the portfolio is still listed once.
    expect(lines.filter((l) => /(conductor|agent) · p06-a\b/.test(l))).toHaveLength(1);
  });
});

describe("inc5-5 gap 4 — tmux 3.6 without a server", () => {
  it("reads the tmux 3.6 connection errors as no server, other errors stay unknown", () => {
    expect(isTmuxNoServerDetail("error connecting to /tmp/tmux-1000/default (No such file or directory)")).toBe(true);
    expect(isTmuxNoServerDetail("error connecting to /tmp/tmux-1000/default (Connection refused)")).toBe(true);
    expect(isTmuxNoServerDetail("no server running on /tmp/tmux-1000/default")).toBe(true);
    expect(isTmuxNoServerDetail("failed to connect to server")).toBe(true);
    expect(isTmuxNoServerDetail("error connecting to /tmp/tmux-1000/default (Permission denied)")).toBe(false);
    expect(isTmuxNoServerDetail("protocol version mismatch")).toBe(false);
  });

  it("lists zero sessions as a known state when tmux answers error connecting to … (No such file or directory)", () => {
    const bin = scratchDir("h2a-inc5-5-tmux");
    writeFileSync(
      join(bin, "tmux"),
      "#!/bin/sh\nif [ \"$1\" = -V ]; then echo 'tmux 3.6'; exit 0; fi\n" +
        "echo \"error connecting to $TMUX_TMPDIR/tmux-1000/default (No such file or directory)\" >&2\nexit 1\n",
    );
    chmodSync(join(bin, "tmux"), 0o755);
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    try {
      expect(listLocalSessionsWithDiagnostics()).toEqual({ sessions: [], known: true });
    } finally {
      process.env.PATH = previous;
    }
  });
});

describe("inc5-5 gap 5 — h2a delegate writes the parent link outside tmux", () => {
  it("writes the explicit --parent outside tmux and outside a native session", () => {
    expect(resolveDelegateLinks({ parent: "h2a-a01-abcd" }, {})).toEqual({
      callbackTo: "h2a-a01-abcd",
      parent: "h2a-a01-abcd",
    });
  });

  it("links a delegation made from a native session to that session", () => {
    expect(resolveDelegateLinks({}, { nativeSession: "h2a-a01-abcd" })).toEqual({ parent: "h2a-a01-abcd" });
    expect(resolveDelegateLinks({ onDone: "host:a01-abcd:1" }, { nativeSession: "h2a-a01-abcd" })).toEqual({
      callbackTo: "host:a01-abcd:1",
      delegatorTmuxSession: "h2a-a01-abcd",
      parent: "h2a-a01-abcd",
    });
  });

  it("keeps tmux first and the explicit --parent over the delegating session", () => {
    expect(
      resolveDelegateLinks({ parent: "h2a-chef" }, { tmuxSession: "h2a-tmux", nativeSession: "h2a-native" }),
    ).toEqual({ callbackTo: "h2a-chef", delegatorTmuxSession: "h2a-tmux", parent: "h2a-chef" });
    expect(resolveDelegateLinks({}, {})).toEqual({});
  });

  it("reads the native session name set by the native host, and only a safe one", () => {
    expect(currentNativePtySessionName({ H2A_NATIVE_PTY_SESSION: "h2a-a01-abcd" })).toBe("h2a-a01-abcd");
    expect(currentNativePtySessionName({})).toBeUndefined();
    expect(currentNativePtySessionName({ H2A_NATIVE_PTY_SESSION: "a b;rm" })).toBeUndefined();
  });
});

describe("inc5-5 gap 6 — keystrokes kept while a session opens, terminal replies dropped", () => {
  const feed = (filter: TransitionKeystrokeFilter, ...chunks: string[]): string =>
    chunks.map((c) => filter.feed(Buffer.from(c, "utf8")).toString("utf8")).join("");

  it("keeps text, UTF-8 and control keys, drops CSI, SS3, OSC and DCS replies", () => {
    const filter = new TransitionKeystrokeFilter();
    expect(feed(filter, "b\x1b[?62;22co", "\x1b]11;rgb:0000/0000/0000\x07n", "jé\x1bP>|xterm\x1b\\ur\r\x7f\t")).toBe(
      "bonjé" + "ur\r\x7f\t",
    );
    expect(filter.pending).toBe(false);
  });

  it("drops a reply split across reads", () => {
    const filter = new TransitionKeystrokeFilter();
    expect(feed(filter, "a\x1b[12", ";40", "Rb\x1b", "Oc", "d")).toBe("abd");
  });
});
