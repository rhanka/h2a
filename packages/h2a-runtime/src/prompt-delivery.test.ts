import { describe, expect, it } from "vitest";
import { renderTerminalScreen } from "./native-terminal/screen.js";

import {
  CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
  captureTail,
  collapsedPasteMatches,
  countOccurrences,
  deliverInitialPrompt,
  exitedLaunchReport,
  detectCollapsedPaste,
  detectHostModal,
  isClaudeLongContextConfirm,
  paneHasBlockingActivity,
  paneHasDrawnUi,
  promptProbes,
  type PromptDeliveryDeps,
} from "./prompt-delivery.js";

// VERBATIM captures taken from the real hosts on 2026-07-29 (codex-cli 0.145.0,
// Claude Code 2.1.220) while reproducing the lost-brief defect. Fixtures are
// measured, not invented: an invented modal is how a detector ends up matching
// nothing that actually happens.

/** A DRAWN composer at rest — the only state delivery is allowed to type into. */
const COMPOSER = `╭──────────────────────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.145.0)                               │
│ model:     gpt-5.6-terra xhigh   fast   /model to change │
│ directory: ~/src/h2a                                     │
╰──────────────────────────────────────────────────────────╯
› Explain this codebase
  gpt-5.6-terra xhigh fast · ~/src/h2a`;

const TRUST_MODAL = `> You are in /home/owner/.cache-tmp/claude-1000/scratchpad
  Note: You're in a subdirectory of a Git project. Trusting will apply to the repository root:
  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk
› 1. Yes, continue
  2. No, quit
  Press enter to continue`;

const UPDATE_MODAL = `  ✨ Update available! 0.145.0 -> 0.146.0
  Release notes: https://github.com/openai/codex/releases/latest
› 1. Update now (runs \`npm install -g @openai/codex\`)
  2. Skip
  3. Skip until next version
  Press enter to continue`;

const HOOKS_MODAL = `  Hooks need review
  1 hook is new or changed.
  Hooks can run outside the sandbox after you trust them.
› 1. Review hooks
  2. Trust all and continue
  3. Continue without trusting (hooks won't run)
  Press enter to confirm or esc to go back`;

const LONG_CONTEXT_CONFIRM = `This session is 19h 44m old and 450.3k tokens.

Resuming the full session will consume a substantial portion of your usage limits. We recommend resuming from a summary.

❯ 1. Resume from summary (recommended)
  2. Resume full session as-is
  3. Don't ask me again

  Enter to confirm · Esc to cancel`;

const COMPACTING = `* Compacting conversation… (16s)
  ▰▰▰▰▰▰▰▱▱▱ 17%

  ❯ Continue working autonomously
❯ Press up to edit queued messages`;

/** Same "Update available!" wording as a passive banner over a live composer. */
const UPDATE_BANNER = `│ ✨ Update available! 0.145.0 -> 0.146.0         │
│ Run npm install -g @openai/codex to update.     │
│ >_ OpenAI Codex (v0.145.0)                      │
› Explain this codebase
  gpt-5.6-terra xhigh fast · ~/src/h2a`;

/**
 * Fake pane.
 *
 * CPU accrues with the CLOCK, not per observation — that is how /proc behaves,
 * and modelling it per call made an idle host look busier the more often it was
 * sampled, which silently changed what the calibration compared against.
 */
function fakePane(options: {
  /** Captures returning an EMPTY pane before the UI is drawn. */
  drawnAfterCalls?: number;
  /** CPU ms burned per second of wall clock while idle (host's own noise). */
  idleCpuPerSec?: number;
  /** CPU ms per second of wall clock once the prompt has been submitted. */
  workCpuPerSec?: number;
  /** Screen shown instead of a composer. */
  screen?: string;
  /** Screen that replaces the composer once the brief is pasted. */
  screenAfterPaste?: string;
  /** The host discards the paste (nothing lands in the composer). */
  pasteDiscarded?: boolean;
  /** Captures after the paste that still show an empty composer (render lag). */
  renderLagCaptures?: number;
  /** cpuMs() returns undefined from the Nth call onwards (unreadable tree). */
  cpuUnreadableFromCall?: number;
  /** CPU ms subtracted once the quiet window ends (a child left the tree). */
  cpuDropAfterQuiet?: number;
  pasteFails?: boolean;
  submitFails?: boolean;
  captureFails?: boolean;
}) {
  const calls = {
    captures: 0,
    clears: 0,
    pastes: [] as string[],
    submits: 0,
    cpuReads: 0,
  };
  let composer = "";
  let submittedAt: number | undefined;
  let clock = 0;
  let capturesSincePaste = 0;

  const deps: PromptDeliveryDeps = {
    capturePane: () => {
      calls.captures += 1;
      if (options.captureFails) return undefined;
      if (calls.captures <= (options.drawnAfterCalls ?? 0)) return "";
      if (composer !== "" && options.screenAfterPaste !== undefined) {
        return options.screenAfterPaste;
      }
      // The host received the text but has not repainted the composer yet.
      if (calls.pastes.length > 0) {
        capturesSincePaste += 1;
        if (capturesSincePaste <= (options.renderLagCaptures ?? 0)) {
          return options.screen ?? COMPOSER;
        }
      }
      return `${options.screen ?? COMPOSER}\n${composer}`;
    },
    clearComposer: () => {
      calls.clears += 1;
      composer = "";
      return true;
    },
    pasteBlock: (_pane, text) => {
      calls.pastes.push(text);
      if (options.pasteFails) return false;
      if (!options.pasteDiscarded) composer = text;
      return true;
    },
    submit: () => {
      calls.submits += 1;
      if (options.submitFails) return false;
      submittedAt = clock;
      return true;
    },
    cpuMs: () => {
      calls.cpuReads += 1;
      if (
        options.cpuUnreadableFromCall !== undefined &&
        calls.cpuReads >= options.cpuUnreadableFromCall
      ) {
        return undefined; // tree unreadable: unknown, NOT zero
      }
      const idle = ((options.idleCpuPerSec ?? 0) * clock) / 1000;
      const work =
        submittedAt === undefined
          ? 0
          : ((options.workCpuPerSec ?? 0) * (clock - submittedAt)) / 1000;
      // A live-descendant total is NOT monotonic: when a child exits, the total
      // falls. `10 +` stands for the long-lived process's own lifetime CPU.
      const drop =
        options.cpuDropAfterQuiet !== undefined && calls.cpuReads > 2
          ? options.cpuDropAfterQuiet
          : 0;
      return 10 + idle + work - drop;
    },
    sleep: (ms) => {
      clock += ms;
    },
    now: () => {
      clock += 1; // every observation advances the clock, so budgets terminate
      return clock;
    },
  };
  return { deps, calls };
}

describe("paneHasDrawnUi", () => {
  it("rejects the empty pane that exists before the TUI draws anything", () => {
    // Measured: 15ms after `new-session` the capture is empty, and a paste there
    // is only echoed by the raw terminal before being discarded.
    expect(paneHasDrawnUi("")).toBe(false);
    expect(paneHasDrawnUi("\n\n")).toBe(false);
  });

  it("accepts a drawn composer", () => {
    expect(paneHasDrawnUi(COMPOSER)).toBe(true);
  });
});

describe("promptProbes", () => {
  it("fingerprints BOTH ends, because which end an overflowing composer keeps is a host choice", () => {
    expect(promptProbes("read COMMON.md then start the lane on WP5-item")).toEqual(
      ["read", "WP5-item"],
    );
  });

  it("skips tokens too short to be a fingerprint", () => {
    expect(promptProbes("do the thing ok")).toEqual(["thing"]);
  });

  it("falls back to tail characters when every token is tiny", () => {
    expect(promptProbes("a b c")).toEqual(["abc"]);
  });
});

describe("detectCollapsedPaste / collapsedPasteMatches", () => {
  // VERBATIM: a 10977-character, 72-line brief pasted into each host. The
  // brief's own words appear NOWHERE — only the marker does. A fingerprint-only
  // proof would therefore reject every long brief, and lane briefs are long.
  const CODEX_COLLAPSED = "› [Pasted Content 10977 chars]\n  gpt-5.6-terra xhigh fast";
  const CLAUDE_COLLAPSED = "❯ [Pasted text #1 +71 lines]\n  paste again to expand";

  const brief = (() => {
    const lines = ["head"];
    for (let i = 0; i < 70; i += 1) lines.push(`filler ${i}`);
    lines.push("tail");
    return lines.join("\n");
  })();

  it("reads the char count codex reports", () => {
    expect(detectCollapsedPaste(CODEX_COLLAPSED)).toEqual({
      kind: "chars",
      value: 10977,
    });
  });

  it("reads the added-line count claude reports", () => {
    expect(detectCollapsedPaste(CLAUDE_COLLAPSED)).toEqual({
      kind: "lines",
      value: 71,
    });
  });

  it("is absent on an ordinary composer", () => {
    expect(detectCollapsedPaste(COMPOSER)).toBeUndefined();
  });

  it("accepts a line count that accounts for the brief", () => {
    // 72 lines sent, reported as "+71 lines".
    expect(collapsedPasteMatches({ kind: "lines", value: 71 }, brief)).toBe(true);
  });

  it("REJECTS a truncation that a proportional tolerance would have waved through", () => {
    // SECOND REVIEW FINDING: a 2% tolerance accepted 200 missing characters out
    // of 10000 — and the missing characters are the END of the brief, where its
    // instructions sit. The tolerance is now absolute and small.
    const long = "x".repeat(10_000);
    expect(collapsedPasteMatches({ kind: "chars", value: 9_800 }, long)).toBe(
      false,
    );
    expect(collapsedPasteMatches({ kind: "chars", value: 10_000 }, long)).toBe(
      true,
    );
  });

  it("REJECTS a marker that accounts for less than what was sent", () => {
    // This is the truncation cond measured: the host held only part of the
    // brief. Accepting it would ship a silently amputated brief.
    expect(collapsedPasteMatches({ kind: "lines", value: 12 }, brief)).toBe(false);
    expect(collapsedPasteMatches({ kind: "chars", value: 1155 }, brief)).toBe(
      false,
    );
  });

  it("tolerates the byte-vs-codepoint difference on accented text", () => {
    const accented = "réveille la lane, vérifie l'état, puis arrête-toi";
    const bytes = Buffer.byteLength(accented, "utf8");
    const points = [...accented].length;
    expect(bytes).not.toBe(points); // the two really do differ here
    expect(collapsedPasteMatches({ kind: "chars", value: bytes }, accented)).toBe(
      true,
    );
    expect(
      collapsedPasteMatches({ kind: "chars", value: points }, accented),
    ).toBe(true);
  });
});

describe("countOccurrences", () => {
  it("matches across a soft-wrapped composer", () => {
    expect(countOccurrences("mark\ner-token here", "mark er-token")).toBe(1);
  });

  it("counts every occurrence, so a paste is proven by an INCREASE not by presence", () => {
    expect(countOccurrences("tok … tok", "tok")).toBe(2);
  });
});

describe("detectHostModal", () => {
  it("names only Claude's exact stale-session summary confirmation as auto-confirmable", () => {
    expect(isClaudeLongContextConfirm(LONG_CONTEXT_CONFIRM)).toBe(true);
    expect(detectHostModal(LONG_CONTEXT_CONFIRM)?.reason).toBe(
      CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
    );
    expect(
      isClaudeLongContextConfirm(
        LONG_CONTEXT_CONFIRM.replace("19h 44m", "60d"),
      ),
    ).toBe(true);

    const fullSessionSelected = LONG_CONTEXT_CONFIRM.replace(
      "❯ 1. Resume from summary (recommended)\n  2. Resume full session as-is",
      "  1. Resume from summary (recommended)\n❯ 2. Resume full session as-is",
    );
    expect(isClaudeLongContextConfirm(fullSessionSelected)).toBe(false);
    expect(detectHostModal(fullSessionSelected)?.reason).toContain(
      "modal choice prompt",
    );
  });

  it("names the directory-trust prompt", () => {
    const modal = detectHostModal(TRUST_MODAL);
    expect(modal?.reason).toContain("directory-trust");
    expect(modal?.hint).toContain("relaunch");
  });

  it("names the update prompt", () => {
    expect(detectHostModal(UPDATE_MODAL)?.reason).toContain("update prompt");
  });

  it("names the hook-review prompt", () => {
    expect(detectHostModal(HOOKS_MODAL)?.reason).toContain("hook-review");
  });

  it("catches an UNKNOWN modal by shape, not by wording", () => {
    // Three different modals appeared in one afternoon; a wording list would
    // only ever cover the ones that already bit us.
    const modal = detectHostModal(
      "Something entirely new happened\n› 1. Accept\n  2. Refuse\n  Press enter to confirm",
    );
    expect(modal?.reason).toContain("modal choice prompt");
    expect(modal?.hint).toContain("answer the host prompt");
  });

  it("does not mistake the passive update BANNER for a blocking modal", () => {
    expect(detectHostModal(UPDATE_BANNER)).toBeUndefined();
  });

  it("stays quiet on an ordinary composer", () => {
    expect(detectHostModal(COMPOSER)).toBeUndefined();
  });
});

describe("paneHasBlockingActivity", () => {
  it("keeps a drawn Claude composer non-ready while summary work owns it", () => {
    expect(paneHasDrawnUi(COMPACTING)).toBe(true);
    expect(paneHasBlockingActivity(COMPACTING)).toBe(true);
    expect(paneHasBlockingActivity(COMPOSER)).toBe(false);
  });
});

describe("deliverInitialPrompt", () => {
  it("stops at the AGY sign-in menu before touching the composer", () => {
    const menu = `Welcome to the Antigravity CLI. You are currently not signed in.

Select login method:
> 1. Google OAuth
  2. Use a Google Cloud project

  ↑/↓ Navigate · enter Select`;
    const { deps, calls } = fakePane({ screen: menu, pasteDiscarded: true });
    expect(deliverInitialPrompt("worker", "Reply with OK", deps, { profile: "agy" })).toMatchObject({
      state: "host-modal", code: "agy-auth-required", hint: expect.stringContaining("agy"),
    });
    expect(calls.clears).toBe(0);
    expect(calls.pastes).toEqual([]);
    expect(calls.submits).toBe(0);
    expect(detectHostModal(menu, "claude")).toBeUndefined();
    expect(detectHostModal(menu + "\n❯ Ready", "agy")).toBeUndefined();
  });

  it("never queues the continuation while stale-session summary compaction is running", () => {
    const { deps, calls } = fakePane({ screen: COMPACTING });

    const result = deliverInitialPrompt("%1", "continue", deps, {
      timeoutMs: 5_000,
      pollMs: 500,
    });

    expect(result.state).toBe("undelivered");
    expect(calls.pastes).toHaveLength(0);
    expect(calls.submits).toBe(0);
  });

  it("waits for a drawn, settled host before typing, then submits once", () => {
    const { deps, calls } = fakePane({
      drawnAfterCalls: 4, // pane exists, nothing drawn yet
      workCpuPerSec: 1000,
    });

    const result = deliverInitialPrompt("%1", "start the lane on WP5", deps);

    expect(result.state).toBe("working");
    if (result.state !== "working") return;
    expect(result.cpuDeltaMs).toBeGreaterThanOrEqual(300);
    expect(calls.pastes).toHaveLength(1); // typed exactly once
    expect(calls.submits).toBe(1);
  });

  it("never types into a pane that never draws its UI", () => {
    // THE DEFECT: this is the window where the brief used to be pasted into a
    // raw terminal and silently discarded, while run reported state:"started".
    const { deps, calls } = fakePane({ drawnAfterCalls: Number.MAX_SAFE_INTEGER });

    const result = deliverInitialPrompt("%1", "start the lane", deps, {
      timeoutMs: 5_000,
      pollMs: 500,
    });

    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("never finished starting up");
    expect(calls.pastes).toHaveLength(0);
    expect(calls.submits).toBe(0);
  });

  it("never types into a host that keeps burning CPU", () => {
    // MEASURED: an Enter sent 831ms after the pane existed was swallowed by a
    // still-rendering Claude Code, and its startup CPU (+1950ms) read as work.
    const { deps, calls } = fakePane({ idleCpuPerSec: 900 });

    const result = deliverInitialPrompt("%1", "brief", deps, {
      timeoutMs: 6_000,
      quietMs: 1_000,
      pollMs: 500,
    });

    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("never finished starting up");
    expect(calls.pastes).toHaveLength(0);
    expect(calls.submits).toBe(0);
  });

  it("waits for the composer to RENDER the paste before judging it lost", () => {
    // MEASURED: reading the pane back instantly declared a perfectly good paste
    // lost on Claude Code — the composer had the text but had not repainted.
    const { deps, calls } = fakePane({
      renderLagCaptures: 3,
      workCpuPerSec: 1000,
    });

    const result = deliverInitialPrompt("%1", "the brief", deps);

    expect(result.state).toBe("working");
    expect(calls.pastes).toHaveLength(1); // waited by LOOKING again, not typing
    expect(calls.submits).toBe(1);
  });

  it("accepts a LONG brief the host collapsed into a marker", () => {
    // Both hosts collapse a long paste, so the brief's words are never visible.
    // Rejecting that would refuse exactly the briefs lanes actually use.
    const brief = Array.from({ length: 72 }, (_, i) => `line ${i}`).join("\n");
    const { deps, calls } = fakePane({
      screenAfterPaste: `${COMPOSER}\n❯ [Pasted text #1 +71 lines]`,
      workCpuPerSec: 1000,
    });

    const result = deliverInitialPrompt("%1", brief, deps);

    expect(result.state).toBe("working");
    if (result.state !== "working") return;
    expect(result.evidence).toBe("collapsed-paste");
    expect(calls.submits).toBe(1);
  });

  it("does not accept a STALE marker from an earlier paste as evidence", () => {
    // SECOND REVIEW FINDING: a marker already on screen belongs to an earlier
    // paste. If its size happens to match, it proves a delivery that never
    // happened. Here the pane shows the same marker before AND after, and the
    // host discarded the new paste — that must not read as delivered.
    const brief = Array.from({ length: 72 }, (_, i) => `line ${i}`).join("\n");
    const stale = `${COMPOSER}\n❯ [Pasted text #1 +71 lines]`;
    const { deps, calls } = fakePane({
      screen: stale, // present BEFORE the paste
      screenAfterPaste: stale, // and unchanged after it
      pasteDiscarded: true,
      workCpuPerSec: 1000,
    });

    const result = deliverInitialPrompt("%1", brief, deps, { landedMs: 2_000 });

    expect(result.state).toBe("undelivered");
    expect(calls.submits).toBe(0);
  });

  it("REFUSES a collapsed marker that accounts for less than the brief", () => {
    // cond measured a 5500-char brief landing as "[Pasted Content 1155 chars]":
    // the agent started on a TRUNCATED brief and nothing said so. A plausible,
    // amputated answer is worse than a refused launch.
    const brief = Array.from({ length: 72 }, (_, i) => `line ${i}`).join("\n");
    const { deps, calls } = fakePane({
      screenAfterPaste: `${COMPOSER}\n❯ [Pasted Content 1155 chars]`,
      workCpuPerSec: 1000,
    });

    const result = deliverInitialPrompt("%1", brief, deps, { landedMs: 2_000 });

    expect(result.state).toBe("undelivered");
    expect(calls.submits).toBe(0); // never submit a partial brief
  });

  it("refuses when the pre-submit CPU baseline is unreadable", () => {
    // REVIEW FINDING 1, confirmed: coercing an unreadable sample to zero turned
    // the process's whole lifetime CPU into a post-submit delta, reporting
    // "working" over a brief that was still sitting unsent.
    const { deps, calls } = fakePane({
      idleCpuPerSec: 0,
      workCpuPerSec: 0,
      cpuUnreadableFromCall: 3, // readable for readiness, unreadable at submit
    });

    const result = deliverInitialPrompt("%1", "the brief", deps, {
      quietMs: 1_000,
      timeoutMs: 8_000,
      pollMs: 500,
    });

    expect(result.state).not.toBe("working");
    if (result.state === "undelivered") {
      expect(result.reason).toMatch(/CPU could not be read|never finished/);
    }
    expect(calls.submits).toBe(0);
  });

  it("does not read a SHRINKING process tree as quiet, nor its leftover CPU as work", () => {
    // REVIEW FINDING 2, confirmed: only live descendants are counted, so the
    // total falls when a bootstrap child exits. A negative delta passed the quiet
    // test, clamped the idle rate to zero, and let remaining startup CPU pass the
    // activity gate — "working" with nothing submitted.
    const { deps } = fakePane({
      idleCpuPerSec: 400, // still busy booting
      cpuDropAfterQuiet: 1_800, // a child leaves the tree
      workCpuPerSec: 0, // and no real work ever happens
    });

    const result = deliverInitialPrompt("%1", "the brief", deps, {
      quietMs: 1_000,
      timeoutMs: 6_000,
      pollMs: 500,
    });

    expect(result.state).not.toBe("working");
  });

  it("does not read a host whose burn is still DRIFTING as ready", () => {
    // SECOND REVIEW FINDING: a 25% stability tolerance let a 24.1% drift pass for
    // level, so a host still coming out of startup was typed into. Drift below
    // the ceiling but above the tolerance must keep waiting.
    let call = 0;
    const rates = [200, 152, 116, 88, 67]; // ~24% down each window
    const { deps, calls } = fakePane({ workCpuPerSec: 1000 });
    const base = deps.cpuMs;
    let total = 10;
    const drifting: typeof deps = {
      ...deps,
      cpuMs: () => {
        // Emulate a decaying burn: each observation adds a smaller amount.
        total += rates[Math.min(call++, rates.length - 1)]!;
        return total;
      },
    };
    void base;

    const result = deliverInitialPrompt("%1", "the brief", drifting, {
      quietMs: 1_000,
      quietCpuMs: 10,
      timeoutMs: 4_000,
      pollMs: 500,
    });

    expect(result.state).toBe("undelivered");
    expect(calls.pastes).toHaveLength(0);
  });

  it("calibrates a host that idles at a steady few percent of a core", () => {
    // REVIEW FINDING 3, confirmed: an absolute quiet threshold could never admit
    // a host burning 25ms/s, so it was refused after the whole budget without a
    // single paste. What matters is that the burn is LEVEL.
    const { deps, calls } = fakePane({
      idleCpuPerSec: 25,
      workCpuPerSec: 1_000,
    });

    const result = deliverInitialPrompt("%1", "the brief", deps, {
      quietMs: 1_000,
      quietCpuMs: 10, // deliberately below the host's own idle burn
      timeoutMs: 30_000,
      pollMs: 500,
    });

    expect(result.state).toBe("working");
    expect(calls.pastes).toHaveLength(1);
  });

  it("reports a discarded paste WITHOUT retyping it", () => {
    // Retrying is what stacked twelve copies of one brief into a composer when
    // the wipe silently failed (Ctrl-U only clears the current line).
    const { deps, calls } = fakePane({ pasteDiscarded: true });

    const result = deliverInitialPrompt("%1", "the brief", deps);

    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("never appeared in the composer");
    expect(calls.pastes).toHaveLength(1); // ONE paste, never a second
    expect(calls.submits).toBe(0);
  });

  it("fails immediately on a host modal instead of burning the whole budget", () => {
    const { deps, calls } = fakePane({ screen: TRUST_MODAL });

    const result = deliverInitialPrompt("%1", "brief", deps, {
      timeoutMs: 90_000,
    });

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") return;
    expect(result.hint).toContain("approve this directory");
    expect(calls.pastes).toHaveLength(0); // never typed into a modal
  });

  it("catches a modal that appears AFTER the brief was pasted", () => {
    // MEASURED: codex raised "Hooks need review" after the paste; submitting
    // then answers the modal, not the brief.
    const { deps, calls } = fakePane({
      screenAfterPaste: HOOKS_MODAL,
      workCpuPerSec: 5000,
    });

    const result = deliverInitialPrompt("%1", "brief", deps);

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") return;
    expect(result.reason).toContain("hook-review");
    expect(calls.submits).toBe(0);
  });

  it("pastes a multi-line brief as ONE block and submits it once", () => {
    // Without bracketed paste, line 1 of a 2-line brief became its own request.
    const brief = "line one\nline two\nline three";
    const { deps, calls } = fakePane({ workCpuPerSec: 1000 });

    const result = deliverInitialPrompt("%1", brief, deps);

    expect(result.state).toBe("working");
    expect(calls.pastes).toEqual([brief]);
    expect(calls.submits).toBe(1);
  });

  it("reports submitted-idle when the brief lands but no work follows", () => {
    const { deps } = fakePane({ workCpuPerSec: 0 });

    const result = deliverInitialPrompt("%1", "brief", deps, {
      activityMs: 3_000,
      pollMs: 500,
    });

    expect(result.state).toBe("submitted-idle");
    if (result.state !== "submitted-idle") return;
    expect(result.cpuDeltaMs).toBe(0);
  });

  it("detects real work even when the host's own idle burn is not negligible", () => {
    // MEASURED FALSE NEGATIVE, on this branch's own review launch: the agent was
    // demonstrably working (12.2s of tree CPU, visibly reading the PR) but a
    // CUMULATIVE idle budget over 30s had grown larger than the work burst, so
    // delivery reported "submitted-idle" — which, in a real launch, KILLS a
    // perfectly good lane. Rates over one window, not totals.
    const { deps } = fakePane({
      idleCpuPerSec: 63, // the host is never truly at zero
      workCpuPerSec: 800, // and then it actually works
    });

    const result = deliverInitialPrompt("%1", "the brief", deps, {
      quietMs: 1_000,
      quietCpuMs: 10, // force the "stable burn" calibration path
      activityMs: 30_000,
      pollMs: 500,
    });

    expect(result.state).toBe("working");
  });

  it("does not read a host's OWN idle burn as work", () => {
    // MEASURED: an idling codex burned 420ms over 30s. A flat threshold called
    // that "working" while nothing had been submitted at all.
    const { deps } = fakePane({ idleCpuPerSec: 14, workCpuPerSec: 0 });

    const result = deliverInitialPrompt("%1", "brief", deps, {
      quietMs: 1_000,
      activityMs: 20_000,
      pollMs: 500,
    });

    expect(result.state).toBe("submitted-idle");
  });

  it("refuses when tmux cannot paste", () => {
    const { deps } = fakePane({ pasteFails: true });
    const result = deliverInitialPrompt("%1", "brief", deps);
    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("refused to paste");
  });

  it("refuses when the text landed but tmux cannot submit it", () => {
    const { deps } = fakePane({ submitFails: true });
    const result = deliverInitialPrompt("%1", "brief", deps);
    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("could not submit");
  });

  it("treats an unreadable pane as unknown, never as idle", () => {
    const { deps, calls } = fakePane({ captureFails: true });

    const result = deliverInitialPrompt("%1", "brief", deps);

    expect(result.state).toBe("undelivered");
    if (result.state !== "undelivered") return;
    expect(result.reason).toContain("could not be read");
    expect(calls.pastes).toHaveLength(0);
  });
});

describe("captureTail", () => {
  it("keeps the last non-empty lines for an actionable error message", () => {
    expect(captureTail("a\n\nb\n\n\nc\n", 2)).toBe("b\nc");
  });
});

// Native stream captures measured on 2026-10-02, before any prompt was sent.
describe("profile readiness", () => {
  it("should deliver once to the compact Codex status/composer with a passive warning", () => {
    const {deps,calls}=fakePane({screen:"GPT-6.1-Sol high · ~/src/h2a⚠1warning·f2toview\n› Explain this codebase",workCpuPerSec:1000});
    const result=deliverInitialPrompt("codex", "write witness", deps, {profile:"codex"});
    expect(result.state).toBe("working");
    expect(calls.pastes).toEqual(["write witness"]);
    expect(calls.submits).toBe(1);
  });
  it("should not type into a quiet Codex model loading screen", () => {
    const {deps,calls}=fakePane({screen:COMPOSER.replace("gpt-5.6-terra xhigh", "loading"),workCpuPerSec:1000});
    const result=deliverInitialPrompt("codex", "write witness", deps, {profile:"codex",timeoutMs:4000});
    expect(result.state).toBe("undelivered");
    expect(calls.pastes).toEqual([]);
  });
  it("should identify the compact Muse workspace trust gate without typing", () => {
    const {deps,calls}=fakePane({screen:"Do you trust this workspace?Workspace: /repo\nTrustingallowsproject-localskills,rules,hooks,andpluginconfigtoloadbeforethemodelruns.Onlytrustthisworkspacewhenyoutrustitscontents.>1  Trust and continue2QuitUseUp/Downor1/2,thenEnter.Escquits."});
    const result=deliverInitialPrompt("muse", "write witness", deps, {profile:"muse",timeoutMs:4000});
    expect(result.state).toBe("host-modal");
    expect(calls.pastes).toEqual([]);
  });
  it("should wait past the former 30s MCP deadline and submit only once", () => {
    const {deps,calls}=fakePane({drawnAfterCalls:48,workCpuPerSec:1000});
    const result=deliverInitialPrompt("codex", "write witness", deps, {profile:"codex"});
    expect(result.state).toBe("working");
    expect(result.waitedMs).toBeGreaterThan(30000);
    expect(calls.pastes).toEqual(["write witness"]);
    expect(calls.submits).toBe(1);
  });
});

describe("ready profile CPU calibration",()=>{
 it("should accept Muse's high idle CPU without claiming that idle is work",()=>{
  const {deps,calls}=fakePane({screen:"❯\nmuse-spark-1.3-contributor · xhigh · ~/repo",idleCpuPerSec:600});
  const result=deliverInitialPrompt("muse","write witness",deps,{profile:"muse",activityMs:4000});
  expect(result.state).toBe("submitted-idle");
  expect(calls.pastes).toEqual(["write witness"]);
  expect(calls.submits).toBe(1);
 });
 it("should deliver once when a ready Muse host has busy MCP descendants",()=>{
  const {deps,calls}=fakePane({screen:"❯\nmuse-spark-1.3-contributor · xhigh · ~/repo",idleCpuPerSec:600,workCpuPerSec:1000});
  expect(deliverInitialPrompt("muse","write witness",deps,{profile:"muse"}).state).toBe("working");
  expect(calls.pastes).toEqual(["write witness"]);
  expect(calls.submits).toBe(1);
 });
});

describe("provider rejection after delivery",()=>{
 const agyReadyScreen = "AGY Claude\n╭──────────────────────────────────────╮\n│ > Review workspace                   │\n╰──────────────────────────────────────╯\n  ? for shortcuts";
 it("should retain the typed quota observation when the capture tail drops the diagnostic",()=>{
  const {deps,calls}=fakePane({screen:agyReadyScreen,workCpuPerSec:1000});
  const capture=deps.capturePane;
  const diagnostic='AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 156h32m24s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}';
  const result=deliverInitialPrompt("agy","review witness",{...deps,
   capturePane:pane=>calls.submits?`${diagnostic}\n1\n2\n3\n4\n5\n❯`:capture(pane),
  },{profile:"agy"});
  expect(result.state).toBe("provider-blocked");
  expect("capture" in result && result.capture).not.toContain("AGY_ERROR");
  expect("providerError" in result && result.providerError).toMatchObject({code:"agy-claude-quota-exhausted",retryable:false,retrySafe:false});
  if (result.state !== "provider-blocked" || !result.providerError) throw new Error("missing typed quota observation");
  expect(result.providerError.resetsAt).toBe(new Date(Date.parse(result.providerError.quota.observedAt!)+(156*3600+32*60+24)*1000).toISOString());
 });
 it("should reject the real 160-column quota screen before accepting CPU activity",async()=>{
  const {deps,calls}=fakePane({screen:agyReadyScreen,workCpuPerSec:1000});
  const capture=deps.capturePane;
  const diagnostic='AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 156h32m24s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true}';
  const screen=await renderTerminalScreen(`AGY Claude\r\n${diagnostic}\r\n❯`);
  const result=deliverInitialPrompt("agy","review witness",{...deps,
   capturePane:pane=>calls.submits?screen:capture(pane),
  },{profile:"agy"});
  expect(result.state).toBe("provider-blocked");
  expect(calls.submits).toBe(1);
 });
 it.each([0, 1000])("should report AGY Claude quota before CPU activity (%i ms/s)", workCpuPerSec=>{
  const {deps,calls}=fakePane({screen:agyReadyScreen,workCpuPerSec});
  const capture=deps.capturePane;
  const diagnostic='AGY_ERROR {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 156h32m24s."}';
  const result=deliverInitialPrompt("agy","review witness",{...deps,
   capturePane:pane=>calls.submits?`AGY\n${diagnostic}\n❯`:capture(pane),
  },{profile:"agy"});
  expect(result.state).toBe("provider-blocked");
  expect("capture" in result && result.capture).toContain(diagnostic);
  expect(calls.pastes).toEqual(["review witness"]);
  expect(calls.submits).toBe(1);
 });
 it("should distinguish a Muse quota refusal after one submitted prompt",()=>{
  const {deps,calls}=fakePane({screen:"❯\nmuse-spark-1.3-contributor · xhigh · ~/repo",idleCpuPerSec:600});
  const capture=deps.capturePane;
  const quotaDeps={...deps,capturePane:(pane:string)=>calls.submits?"❯ write witness\n◆ Usage limit reached\nYour usage resets at Oct 4 at 8:00 PM\n❯\nmuse-spark-1.3-contributor · xhigh · ~/repo":capture(pane)};
  expect(deliverInitialPrompt("muse","write witness",quotaDeps,{profile:"muse"}).state).toBe("provider-blocked");
  expect(calls.pastes).toEqual(["write witness"]);
  expect(calls.submits).toBe(1);
 });
});

describe("readiness lost before paste",()=>{
 it("should not paste when Codex replaces its composer with loading during the quiet sample",()=>{
  const {deps,calls}=fakePane({workCpuPerSec:1000});
  let captures=0;
  const changed={...deps,capturePane:()=>++captures===1?COMPOSER:"model: loading\nStarting MCP servers\nPlease wait"};
  expect(deliverInitialPrompt("codex","write witness",changed,{profile:"codex",timeoutMs:4000}).state).toBe("undelivered");
  expect(calls.pastes).toEqual([]);
  expect(calls.submits).toBe(0);
 });
});

// ---------------------------------------------------------------------------
// Vibe interactive launches, 2026-04-12. Two measured defects on the SAME
// launch shape (profile vibe, background, not headless):
//   - the composer was hidden behind the sidecar's own log lines, so the brief
//     "never appeared in the composer";
//   - with the sidecar off, the agent exited and the launch reported
//     "tmux capture-pane failed" plus a surviving partial session.
// These cases pin the OBSERVATIONS, not the wording of the fix.
// ---------------------------------------------------------------------------

/** Vibe's drawn composer: a `>` line above its status chrome. */
const VIBE_COMPOSER = `╭──────────────────────────────────────────────╮
│ Vibe                                         │
╰──────────────────────────────────────────────╯
>
  shift+tab to cycle · ? for shortcuts · deepseek-4.1-flash`;

/** What Vibe draws before its composer exists (welcome panel only). */
const VIBE_WELCOME_ONLY = `╭──────────────────────────────────────────────╮
│ Vibe                                         │
│ Starting session…                            │
╰──────────────────────────────────────────────╯`;

/** The sidecar's mcp-serve output, drawn OVER the agent pane. */
const SIDECAR_OVERDRAW = `[h2a] mcp-serve listening on ~/h2a-workspace/.h2a
[h2a] mcp-serve heartbeat ok`;

describe("Vibe composer readiness (bounded wait)", () => {
  it("should wait for the Vibe composer instead of typing into a drawn welcome panel", () => {
    const pasted: string[] = [];
    let captures = 0;
    let composerText = "";
    let submitted = false;
    let clock = 0;
    const deps: PromptDeliveryDeps = {
      // The first six reads show only the welcome panel, then Vibe draws its
      // composer. Typing before that is what lost the brief.
      capturePane: () => {
        captures += 1;
        if (captures <= 6) return VIBE_WELCOME_ONLY;
        // The composer REPAINTS what it holds, one line below the `>` marker.
        return composerText === ""
          ? VIBE_COMPOSER
          : `${VIBE_COMPOSER}\n${composerText}`;
      },
      clearComposer: () => {
        composerText = "";
        return true;
      },
      pasteBlock: (_pane, text) => {
        pasted.push(text);
        composerText = text;
        return true;
      },
      submit: () => {
        submitted = true;
        composerText = "";
        return true;
      },
      // A submitted request is real work: the tree keeps burning CPU.
      cpuMs: () => (submitted ? 10 + clock * 2 : 10),
      sleep: () => undefined,
      now: () => (clock += 50),
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
      quietMs: 100,
      pollMs: 50,
    });

    expect(result.state).toBe("working");
    // Typed ONCE, and only after the composer existed.
    expect(pasted).toEqual(["brief text"]);
    expect(captures).toBeGreaterThan(6);
  });

  it("should never type when Vibe never draws a composer within the budget", () => {
    const pasted: string[] = [];
    const deps: PromptDeliveryDeps = {
      capturePane: () => VIBE_WELCOME_ONLY,
      clearComposer: () => true,
      pasteBlock: (_pane, text) => {
        pasted.push(text);
        return true;
      },
      submit: () => true,
      cpuMs: () => 10,
      sleep: () => undefined,
      now: (() => {
        let clock = 0;
        return () => (clock += 1_000);
      })(),
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 3_000,
      quietMs: 100,
      pollMs: 50,
    });

    expect(result.state).toBe("undelivered");
    expect(pasted).toEqual([]);
  });
});

describe("agent exit while delivering", () => {
  it("should report the session exit and Vibe's exit output, not a pane read failure", () => {
    const deps: PromptDeliveryDeps = {
      // The session ended: tmux can no longer capture the pane at all.
      capturePane: () => undefined,
      clearComposer: () => true,
      pasteBlock: () => true,
      submit: () => true,
      cpuMs: () => undefined,
      sleep: () => undefined,
      now: (() => {
        let clock = 0;
        return () => (clock += 10);
      })(),
      sessionAlive: () => false,
      exitedOutput: () => "Error: MISTRAL_API_KEY is not set\nvibe exited (code 1)",
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
    });

    expect(result.state).toBe("exited");
    if (result.state !== "exited") throw new Error("expected an exit report");
    expect(result.reason).toContain("exited");
    // Vibe's own last screen, not a capture-pane complaint.
    expect(result.capture).toContain("MISTRAL_API_KEY is not set");
    expect(result.reason).not.toContain("capture-pane");
  });

  it("should still name the pane read failure when the session is alive", () => {
    const deps: PromptDeliveryDeps = {
      capturePane: () => undefined,
      clearComposer: () => true,
      pasteBlock: () => true,
      submit: () => true,
      cpuMs: () => undefined,
      sleep: () => undefined,
      now: (() => {
        let clock = 0;
        return () => (clock += 10);
      })(),
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
    });

    expect(result.state).toBe("undelivered");
    expect(result.state === "undelivered" && result.reason).toContain("capture-pane failed");
  });

  it("should report the exit when the host dies right after the paste", () => {
    let captures = 0;
    const deps: PromptDeliveryDeps = {
      capturePane: () => {
        captures += 1;
        // Ready, then the paste lands and the pane becomes unreadable.
        if (captures <= 4) return VIBE_COMPOSER;
        return undefined;
      },
      clearComposer: () => true,
      pasteBlock: () => true,
      submit: () => true,
      cpuMs: () => 10,
      sleep: () => undefined,
      now: (() => {
        let clock = 0;
        return () => (clock += 100);
      })(),
      sessionAlive: () => false,
      exitedOutput: () => "fatal: out of memory",
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
      quietMs: 100,
      pollMs: 50,
      landedMs: 8_000,
    });

    expect(result.state).toBe("exited");
    expect(result.state === "exited" && result.capture).toContain("out of memory");
  });
});

describe("sidecar overdraw", () => {
  it("should not treat the sidecar's log lines as a Vibe composer", () => {
    // The reported last screen: sidecar output over the agent pane, no composer.
    const deps: PromptDeliveryDeps = {
      capturePane: () => `${VIBE_WELCOME_ONLY}\n${SIDECAR_OVERDRAW}`,
      clearComposer: () => true,
      pasteBlock: () => true,
      submit: () => true,
      cpuMs: () => 10,
      sleep: () => undefined,
      now: (() => {
        let clock = 0;
        return () => (clock += 1_000);
      })(),
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 3_000,
      quietMs: 100,
      pollMs: 50,
    });

    expect(result.state).toBe("undelivered");
  });
});

// Vibe 3.2.0, captured on a real pane (120 columns, no key sent): the update
// modal is drawn BEFORE the composer, with "Update now" as the first choice.
const VIBE_UPDATE_MODAL = `
                         ┌────────────────────────────────────────────────────────────────────┐
                         │                                                                    │
                         │                   A new Vibe release is available                  │
                         │                            3.2.0 → 3.2.1                           │
                         │                                                                    │
                         │            Update now      Continue with current version           │
                         │                                                                    │
                         │                      ←→ navigate  Enter select                     │
                         │                                                                    │
                         │                                                                    │
                         └────────────────────────────────────────────────────────────────────┘
`;

describe("Claude account-mismatch prompt on resume (I0b)", () => {
  // Fictive fixture only (never a live capture).
  const ACCOUNT_SCREEN = [
    "Resuming this session…",
    "",
    "This session belongs to another account",
    "",
    "❯ Exit",
    "  Change login",
    "  Copy to ops@example.invalid and continue",
    "",
    "↑/↓ to navigate · esc to cancel",
  ].join("\n");

  it("refuses at once, names the code, types nothing, and drops the capture (privacy)", () => {
    const { deps, calls } = fakePane({ screen: ACCOUNT_SCREEN });
    const result = deliverInitialPrompt("%1", "brief", deps, { profile: "claude" });

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") return;
    expect(result.code).toBe("cli-account-mismatch");
    expect(calls.clears).toBe(0);
    expect(calls.pastes).toEqual([]);
    expect(calls.submits).toBe(0);
    // The menu carries an account label after "Copy to": the result must
    // store the code only, never the pane text.
    expect(result.capture).toBe("");
    expect(result.capture).not.toContain("ops@example.invalid");
  });
});

describe("Vibe update modal before the composer", () => {
  it("should refuse at once, name the modal and its documented remedy, and send no key", () => {
    const sent: string[] = [];
    let clock = 0;
    const deps: PromptDeliveryDeps = {
      capturePane: () => VIBE_UPDATE_MODAL,
      clearComposer: () => { sent.push("clear"); return true; },
      pasteBlock: () => { sent.push("paste"); return true; },
      submit: () => { sent.push("submit"); return true; },
      cpuMs: () => 10,
      sleep: (ms) => { clock += ms; },
      now: () => clock,
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, { profile: "vibe" });

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") throw new Error("expected a host-modal refusal");
    expect(result.code).toBe("cli-update-modal-blocking");
    expect(result.reason).toContain("A new Vibe release is available");
    expect(result.hint).toContain("update Vibe yourself");
    expect(result.hint).toContain("enable_update_checks = false");
    // FAST: the 90 s readiness budget is never spent waiting for a composer.
    expect(clock).toBeLessThan(1_000);
    // Never answered for the operator: Enter would select "Update now".
    expect(sent).toEqual([]);
    // The last screen shown to the operator carries the choices it is stuck on.
    expect(result.capture).toContain("Update now");
  });
});

describe("report of an agent that exited before its brief", () => {
  const base = { slug: "lane", sessionName: "h2a-lane", reason: "the agent session exited", capture: "boom", waitedMs: 1_200 };

  it("should report a stop that could not be confirmed as NOT stopped", () => {
    const report = exitedLaunchReport({ ...base, stopped: false });

    expect(report.json.stopped).toBe(false);
    expect(report.stderr).toContain("could NOT be confirmed");
    expect(report.stderr).toContain("h2a stop lane --reason failed-launch");
    expect(report.stderr).not.toContain("nothing is left running");
  });

  it("should claim that nothing is left running only when the cleanup confirmed it", () => {
    const report = exitedLaunchReport({ ...base, stopped: true });

    expect(report.json).toMatchObject({ kind: "h2a.run.failure", state: "exited", launchId: "lane",
      stopped: true, retrySafe: false, exit: { captured: true, output: "boom" } });
    expect(report.stderr).toContain("nothing is left running for lane");
    expect(report.stderr).not.toContain("WARNING");
  });
});

// Vibe 3.2.x startup dialog & folded-paste fixtures (#1143). Fictitious text only.
const VIBE_SIGNIN_DEPRECATION_MODAL = `
                         ┌────────────────────────────────────────────────────────────────────┐
                         │                                                                    │
                         │                Switch to Mistral account sign-in                   │
                         │           Personal Vibe API keys are being deprecated              │
                         │                                                                    │
                         │            Sign in with Mistral account     Later (Esc)            │
                         │                                                                    │
                         │                   ←→ navigate  Enter select  Esc = later           │
                         │                                                                    │
                         └────────────────────────────────────────────────────────────────────┘
`;

const VIBE_UNKNOWN_DIALOG = `
                         ┌────────────────────────────────────────────────────────────────────┐
                         │                                                                    │
                         │                   Confirm workspace telemetry                      │
                         │                Share anonymous usage diagnostics?                  │
                         │                                                                    │
                         │                      Allow          Decline                        │
                         │                                                                    │
                         │                   ←→ navigate  Enter select  Esc cancel            │
                         │                                                                    │
                         └────────────────────────────────────────────────────────────────────┘
`;

const vibeFoldedComposer = (count: number): string =>
  `╭──────────────────────────────────────────────╮
│ Vibe                                         │
╰──────────────────────────────────────────────╯
> [Pasted ${count} characters]
  shift+tab to cycle · ? for shortcuts · mistral-5-flash`;

describe("Vibe 3.2.x startup sign-in dialog and folded paste (#1143)", () => {
  it("dialog dismissed then ready: dismisses the sign-in deprecation dialog with Esc exactly once and continues launch", () => {
    const pasted: string[] = [];
    let escapes = 0;
    let captures = 0;
    let postEscCaptures = 0;
    let composerText = "";
    let submitted = false;
    let clock = 0;

    const deps: PromptDeliveryDeps = {
      capturePane: () => {
        captures += 1;
        if (escapes === 0) return VIBE_SIGNIN_DEPRECATION_MODAL;
        postEscCaptures += 1;
        // One poll of render lag before Vibe redraws the composer: must NOT send a second Esc.
        if (postEscCaptures === 1) return VIBE_SIGNIN_DEPRECATION_MODAL;
        return composerText === ""
          ? VIBE_COMPOSER
          : `${VIBE_COMPOSER}\n${composerText}`;
      },
      sendEscape: () => {
        escapes += 1;
        return true;
      },
      clearComposer: () => {
        composerText = "";
        return true;
      },
      pasteBlock: (_pane, text) => {
        pasted.push(text);
        composerText = text;
        return true;
      },
      submit: () => {
        submitted = true;
        composerText = "";
        return true;
      },
      cpuMs: () => (submitted ? 10 + clock * 2 : 10),
      sleep: (ms) => { clock += ms; },
      now: () => (clock += 50),
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", "start the lane task", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
      quietMs: 100,
      pollMs: 50,
    });

    expect(result.state).toBe("working");
    expect(escapes).toBe(1);
    expect(pasted).toEqual(["start the lane task"]);
    expect(captures).toBeGreaterThan(2);
  });

  it("dialog dismissed then ready: fails closed after one Esc if the deprecation dialog never clears", () => {
    let escapes = 0;
    const sent: string[] = [];
    let clock = 0;

    const deps: PromptDeliveryDeps = {
      capturePane: () => VIBE_SIGNIN_DEPRECATION_MODAL,
      sendEscape: () => {
        escapes += 1;
        return true;
      },
      clearComposer: () => { sent.push("clear"); return true; },
      pasteBlock: () => { sent.push("paste"); return true; },
      submit: () => { sent.push("submit"); return true; },
      cpuMs: () => 10,
      sleep: (ms) => { clock += ms; },
      now: () => (clock += 50),
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
      timeoutMs: 30_000,
      pollMs: 500,
    });

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") throw new Error("expected host-modal refusal");
    expect(escapes).toBe(1);
    expect(sent).toEqual([]);
    expect(result.reason).toContain("Switch to Mistral account sign-in");
    expect(clock).toBeLessThan(10_000);
  });

  it("unknown dialog refused: fails closed with a clear reason without sending Esc or typing", () => {
    const sent: string[] = [];
    let clock = 0;

    const deps: PromptDeliveryDeps = {
      capturePane: () => VIBE_UNKNOWN_DIALOG,
      sendEscape: () => { sent.push("escape"); return true; },
      clearComposer: () => { sent.push("clear"); return true; },
      pasteBlock: () => { sent.push("paste"); return true; },
      submit: () => { sent.push("submit"); return true; },
      cpuMs: () => 10,
      sleep: (ms) => { clock += ms; },
      now: () => clock,
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", "brief text", deps, {
      profile: "vibe",
    });

    expect(result.state).toBe("host-modal");
    if (result.state !== "host-modal") throw new Error("expected host-modal refusal");
    expect(sent).toEqual([]);
    expect(result.reason).toContain("modal choice prompt");
    expect(clock).toBeLessThan(1_000);
  });

  it("folded marker accepted: accepts Vibe's [Pasted N characters] when N matches the pasted brief length", () => {
    const brief = "a".repeat(1708);
    expect(detectCollapsedPaste(vibeFoldedComposer(1708))).toEqual({
      kind: "chars",
      value: 1708,
    });

    // Multi-byte UTF-8: Python len(str) counts Unicode code points (characters).
    const accented = "é".repeat(400) + "x".repeat(100);
    expect([...accented].length).toBe(500);
    expect(Buffer.byteLength(accented, "utf8")).toBe(900);
    expect(collapsedPasteMatches({ kind: "chars", value: 500 }, accented)).toBe(true);

    let escapes = 0;
    let pasted = false;
    let submitted = false;
    let clock = 0;

    const deps: PromptDeliveryDeps = {
      capturePane: () => {
        if (escapes === 0) return VIBE_SIGNIN_DEPRECATION_MODAL;
        return pasted ? vibeFoldedComposer(brief.length) : VIBE_COMPOSER;
      },
      sendEscape: () => { escapes += 1; return true; },
      clearComposer: () => true,
      pasteBlock: () => { pasted = true; return true; },
      submit: () => { submitted = true; return true; },
      cpuMs: () => (submitted ? 10 + clock * 2 : 10),
      sleep: (ms) => { clock += ms; },
      now: () => (clock += 50),
      sessionAlive: () => true,
    };

    const result = deliverInitialPrompt("vibe", brief, deps, {
      profile: "vibe",
      timeoutMs: 30_000,
      quietMs: 100,
      pollMs: 50,
    });

    expect(result.state).toBe("working");
    if (result.state !== "working") throw new Error("expected working state");
    expect(result.evidence).toBe("collapsed-paste");
    expect(escapes).toBe(1);
    expect(submitted).toBe(true);
  });

  it("mismatched count refused: fails closed when [Pasted N characters] does not match pasted length or is absent", () => {
    const brief = "b".repeat(1708);

    // Case 1: truncated folded marker (1200 != 1708).
    let pasted = false;
    let submits = 0;
    let clock = 0;
    const mismatchDeps: PromptDeliveryDeps = {
      capturePane: () => (pasted ? vibeFoldedComposer(1200) : VIBE_COMPOSER),
      clearComposer: () => true,
      pasteBlock: () => { pasted = true; return true; },
      submit: () => { submits += 1; return true; },
      cpuMs: () => 10,
      sleep: (ms) => { clock += ms; },
      now: () => (clock += 50),
      sessionAlive: () => true,
    };

    const mismatched = deliverInitialPrompt("vibe", brief, mismatchDeps, {
      profile: "vibe",
      quietMs: 100,
      pollMs: 50,
      landedMs: 200,
    });

    expect(mismatched.state).toBe("undelivered");
    expect(submits).toBe(0);

    // Case 2: no folded marker and no brief text in composer.
    let noMarkerSubmits = 0;
    let clock2 = 0;
    const missingDeps: PromptDeliveryDeps = {
      capturePane: () => VIBE_COMPOSER,
      clearComposer: () => true,
      pasteBlock: () => true,
      submit: () => { noMarkerSubmits += 1; return true; },
      cpuMs: () => 10,
      sleep: (ms) => { clock2 += ms; },
      now: () => (clock2 += 50),
      sessionAlive: () => true,
    };

    const missing = deliverInitialPrompt("vibe", brief, missingDeps, {
      profile: "vibe",
      quietMs: 100,
      pollMs: 50,
      landedMs: 200,
    });

    expect(missing.state).toBe("undelivered");
    expect(noMarkerSubmits).toBe(0);
  });
});
