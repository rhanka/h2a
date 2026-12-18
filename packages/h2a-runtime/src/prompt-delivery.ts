/**
 * Initial-prompt delivery for managed INTERACTIVE sessions.
 *
 * Measured on the real hosts (codex-cli 0.145.0, Claude Code 2.1.220) on
 * 2026-07-29, through the real `h2a run` path:
 *
 *  - `tmux new-session -d` returns as soon as the PANE exists. 15ms later the
 *    pane is still EMPTY: the CLI has drawn nothing. A prompt pasted then is
 *    ECHOED BY THE RAW TERMINAL — it is visibly "in the pane" while no composer
 *    exists to hold it — and the TUI discards it when it takes over the screen.
 *    Both profiles lost their brief that way and sat on their placeholder with
 *    ~0s of CPU while `run` reported state:"started".
 *  - `paste-buffer` WITHOUT `-p` submits a multi-line brief line by line: line 1
 *    became its own request while line 2 stayed in the composer. With `-p` the
 *    whole block lands as one entry that a single Enter submits.
 *  - An Enter fired while the host was still rendering was swallowed, leaving
 *    the brief composed but unsent — and the startup CPU burn (+1950ms) looked
 *    exactly like work.
 *  - Host modals swallow the brief the same silent way. THREE showed up in one
 *    afternoon: directory trust, "Update available!", "Hooks need review".
 *
 * Hence the shape of this module: type ONCE, into a host that has drawn its UI
 * and gone quiet, then prove the text is there, then submit, then judge work
 * against the host's own idle rate. Nothing here reports success because a tmux
 * command exited 0 — that is what let a launch claim `started` while the agent
 * was inert for 33 minutes.
 */

import { agyClaudeQuotaError, detectAgyClaudeQuotaExhaustion, type AgyClaudeQuotaExhaustedError } from "./agy-claude.js";
import { recordInjectionBestEffort } from "./injection-ledger.js";
import { AGY_AUTH_REQUIRED, AGY_LOGIN_MENU } from "./agy-auth.js";

/** Canonical modal detection, readiness, and pane guards live in `./onboarding-core.js`. */
import {
  CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
  detectHostModal,
  guardPaneBeforeAutomatedInput,
  isClaudeLongContextConfirm,
  isVibeSignInDeprecationDialog,
  paneHasBlockingActivity,
  paneIsReady,
  type HostModal,
  type HostModalCode,
  type PaneGuardDecision,
  type PaneGuardMode,
} from "./onboarding-core.js";

export {
  CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
  detectHostModal,
  guardPaneBeforeAutomatedInput,
  isClaudeLongContextConfirm,
  isVibeSignInDeprecationDialog,
  paneHasBlockingActivity,
  paneIsReady,
  type HostModal,
  type HostModalCode,
  type PaneGuardDecision,
  type PaneGuardMode,
};

/** Collapse every whitespace run so a soft-wrapped composer still matches. */
export function normalizePaneText(text: string): string {
  return text.replace(/\s+/g, " ");
}

/**
 * Fingerprints used to PROVE the pasted text reached the composer — one from
 * each end.
 *
 * A composer that overflows shows only part of the brief, and which part it
 * keeps is a host rendering choice (measured: Claude Code keeps the HEAD and
 * cuts the tail). Looking for either end means the proof does not depend on
 * that choice.
 */
export function promptProbes(prompt: string): ReadonlyArray<string> {
  const tokens = prompt.trim().split(/\s+/).filter((t) => t.length > 0);
  const pick = (ordered: ReadonlyArray<string>): string | undefined => {
    for (const token of ordered) {
      if (token.length >= 4) {
        return token.length > 20 ? token.slice(0, 20) : token;
      }
    }
    return undefined;
  };
  const probes = [pick(tokens), pick([...tokens].reverse())].filter(
    (p): p is string => p !== undefined,
  );
  if (probes.length > 0) return [...new Set(probes)];
  return [prompt.replace(/\s+/g, "").slice(-8)];
}

/**
 * A long paste is COLLAPSED by both hosts instead of being shown as text.
 * Measured 2026-07-29 with a 10977-character brief:
 *   codex  ->  "› [Pasted Content 10977 chars]"
 *   claude ->  "❯ [Pasted text #1 +71 lines]"
 * The brief's own words appear NOWHERE in the pane, so a fingerprint search
 * alone would reject every long brief — and lane briefs are long. The marker is
 * in fact stronger evidence: it states the size the host received, so it can be
 * checked against what was sent.
 */
export type CollapsedPaste =
  | { readonly kind: "chars"; readonly value: number }
  | { readonly kind: "lines"; readonly value: number };

export function detectCollapsedPaste(
  capture: string,
): CollapsedPaste | undefined {
  // Codex: "[Pasted Content N chars]". Vibe (mistral-vibe, Python str len = Unicode code points): "[Pasted N characters]".
  const chars = /\[pasted\s+(?:content\s+(\d+)\s+chars?|(\d+)\s+characters?)\]/i.exec(capture);
  if (chars) return { kind: "chars", value: Number.parseInt((chars[1] ?? chars[2])!, 10) };
  const lines = /\[pasted\s+text[^\]]*?\+(\d+)\s+lines?\]/i.exec(capture);
  if (lines) return { kind: "lines", value: Number.parseInt(lines[1]!, 10) };
  return undefined;
}

/**
 * Does a collapsed-paste marker account for the brief we sent? Compared with a
 * tolerance: hosts differ on counting UTF-8 bytes vs code points, and the line
 * count is reported as "additional" lines.
 */
export function collapsedPasteMatches(
  marker: CollapsedPaste,
  prompt: string,
): boolean {
  if (marker.kind === "chars") {
    const codePoints = [...prompt].length;
    const bytes = Buffer.byteLength(prompt, "utf8");
    // ABSOLUTE, and small. A proportional tolerance was a hole: 2% of a 10000
    // character brief accepted a 200-character truncation — and the missing 200
    // characters are the END of the brief, which is where its instructions sit.
    // Both counting conventions are compared exactly; the slack only absorbs a
    // host counting a trailing newline differently.
    const tolerance = 8;
    return (
      Math.abs(marker.value - codePoints) <= tolerance ||
      Math.abs(marker.value - bytes) <= tolerance
    );
  }
  const lineCount = prompt.split("\n").length;
  // "+N lines" counts the lines beyond the first.
  return Math.abs(marker.value - (lineCount - 1)) <= 1;
}

/** How many times does the fingerprint appear in a pane capture? */
export function countOccurrences(capture: string, probe: string): number {
  if (probe.length === 0) return 0;
  const haystack = normalizePaneText(capture);
  const needle = normalizePaneText(probe);
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/**
 * Has the host actually DRAWN its interface?
 *
 * 15ms after `new-session` the pane is still empty, and a paste there is merely
 * echoed by the raw terminal. Requiring real drawn content is what separates
 * "the composer holds my brief" from "the terminal echoed my keystrokes".
 */
export function paneHasDrawnUi(capture: string, minLines = 3): boolean {
  return (
    capture.split("\n").filter((line) => line.trim().length > 0).length >=
    minLines
  );
}

export function promptReadinessTimeoutMs(profile?: string): number {
  // MCP-heavy Codex/Muse startup needs its own budget. The outer MCP deadline
  // must include paste, activity verification and cleanup in addition to this.
  return profile === "codex" || profile === "muse" ? 180_000 : 90_000;
}

export type PromptDeliveryDeps = {
  /** Visible text of the pane, or undefined when tmux cannot be read. */
  readonly capturePane: (pane: string) => string | undefined;
  /** Best-effort composer wipe (never relied upon: delivery types once). */
  readonly clearComposer: (pane: string) => boolean;
  /** Paste text as ONE bracketed block (no per-line submission). */
  readonly pasteBlock: (pane: string, text: string) => boolean;
  /** Send the single Enter that submits the composed block. */
  readonly submit: (pane: string) => boolean;
  /** Send one Escape key event to dismiss an allowlisted startup dialog. */
  readonly sendEscape?: (pane: string) => boolean;
  /** CPU time consumed by the pane's process tree, in ms. */
  readonly cpuMs: (pane: string) => number | undefined;
  readonly sleep: (ms: number) => void;
  readonly now: () => number;
  /**
   * Is the session behind this pane still ALIVE? `false` is the only value that
   * ends the launch early: an unreadable pane whose session is gone is an agent
   * that EXITED, and waiting the readiness budget for a composer nobody will
   * ever draw reports the wrong failure. Omitted ⇒ liveness is unknown, which
   * only permits waiting.
   */
  readonly sessionAlive?: (pane: string) => boolean | undefined;
  /** Vibe's own exit record (tail of its last screen), once one was written. */
  readonly exitedOutput?: (pane: string) => string | undefined;
};

export type PromptDeliveryOptions = {
  readonly profile?: string;
  /** Session ledger key (`native:<name>` or `tmux:<name>`) for attribution. */
  readonly sessionKey?: string;
  /** Budget for readiness (Codex/Muse 180s, other profiles 90s). */
  readonly timeoutMs?: number;
  /** Delay between readiness observations (default 750ms). */
  readonly pollMs?: number;
  /** Window in which real work must show up after submitting (default 30s). */
  readonly activityMs?: number;
  /** CPU above the host's idle rate that counts as work (default 300ms). */
  readonly activityCpuMs?: number;
  /** Sampling window used to decide the host has gone quiet (default 2s). */
  readonly quietMs?: number;
  /** CPU under which the host counts as quiet, per window (default 40ms). */
  readonly quietCpuMs?: number;
  /**
   * Highest steady CPU rate (ms of CPU per ms of clock) still treated as "waiting
   * for input" — default 0.3, i.e. a third of one core. Above it a host is busy,
   * not idle, and an Enter typed into it can be swallowed.
   */
  readonly maxIdleRate?: number;
  /** How long to wait for the composer to RENDER the paste (default 8s). */
  readonly landedMs?: number;
};

/** How the brief was proven present: visible text, or a collapsed-paste marker. */
export type LandedEvidence = "composer-text" | "collapsed-paste";

export type PromptDeliveryResult =
  | {
      readonly state: "provider-blocked";
      readonly reason: string;
      readonly waitedMs: number;
      readonly evidence: LandedEvidence;
      readonly capture: string;
      /** Full-screen observation, independent of the human-facing capture tail. */
      readonly providerError?: AgyClaudeQuotaExhaustedError;
    }
  | {
      readonly state: "working";
      readonly waitedMs: number;
      readonly cpuDeltaMs: number;
      readonly evidence: LandedEvidence;
    }
  | {
      readonly state: "submitted-idle";
      readonly waitedMs: number;
      readonly cpuDeltaMs: number;
      readonly evidence: LandedEvidence;
    }
  | (HostModal & {
      readonly state: "host-modal";
      readonly capture: string;
    })
  | {
      readonly state: "undelivered";
      readonly reason: string;
      readonly waitedMs: number;
      readonly capture: string;
    }
  | {
      /**
       * The agent stopped before the brief could be typed: capture-pane failed
       * because its session EXITED, which is not a pane-reading defect. The
       * exit output is Vibe's own last screen when its end-record captured one.
       */
      readonly state: "exited";
      readonly reason: string;
      readonly waitedMs: number;
      readonly capture: string;
    };

/**
 * The operator-facing report of a launch whose agent EXITED before its brief
 * was delivered. `stopped` is the REAL result of the cleanup that ran, never an
 * assumption: the agent pane being gone does not prove that the session ended
 * (a side window can outlive it), so a cleanup that could not confirm the stop
 * is reported as such, on stderr and in the JSON alike. Retry safety is not
 * claimed either: only the exit output was observed, not its cause.
 */
export function exitedLaunchReport(input: {
  readonly slug: string;
  readonly sessionName: string;
  readonly reason: string;
  readonly capture: string;
  readonly waitedMs: number;
  readonly stopped: boolean;
}): { readonly stderr: string; readonly json: Record<string, unknown> } {
  const { slug, sessionName, reason, capture, waitedMs, stopped } = input;
  return {
    stderr:
      `[h2a] the agent session exited before the initial prompt reached ${slug}: ${reason}\n` +
      (capture ? `[h2a] agent exit output:\n${capture}\n` : "") +
      (stopped
        ? `[h2a] the cleanup confirmed that nothing is left running for ${slug}\n`
        : `[h2a] WARNING: the agent exited but stopping the session could NOT be confirmed — ${sessionName} may still be alive; ` +
          `list it with h2a ls and stop it with h2a stop ${slug} --reason failed-launch\n`),
    json: {
      kind: "h2a.run.failure", version: 1, state: "exited", launchId: slug, error: reason,
      stopped, retrySafe: false, prompt: { delivered: false, waitedMs },
      exit: { captured: capture.length > 0, output: capture },
    },
  };
}

const DEFAULTS = {
  pollMs: 750,
  activityMs: 30_000,
  // A booting TUI burns ~2s of CPU rendering its splash; an idle one burns ~0
  // (measured: 0s over 28s on a lane parked on its placeholder).
  activityCpuMs: 300,
  quietMs: 2_000,
  quietCpuMs: 40,
  maxIdleRate: 0.3,
  landedMs: 8_000,
} as const;

/**
 * Highest idle rate allowed to EXCUSE missing work (ms of CPU per ms of clock).
 *
 * Readiness may admit a host burning up to `maxIdleRate` steadily, because a
 * level burn still means it is drawn and accepting input. But that same rate
 * must not then be used to explain away silence: a host genuinely waiting for
 * input burns a few percent of a core (measured ~0 to 2.5%), so anything higher
 * is startup, and startup may never stand in for an answer.
 */
const IDLE_RATE_CAP = 0.05;

/**
 * Sleep without spinning. `Atomics.wait` on a private SharedArrayBuffer is the
 * repo's synchronous-wait primitive (same as the local-files lock), so delivery
 * stays synchronous instead of rippling async through the launch path.
 */
export function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  const view = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const remaining = end - Date.now();
    if (remaining <= 0) return;
    Atomics.wait(view, 0, 0, Math.min(remaining, 25));
  }
}

/** Last non-empty lines of a capture, for an actionable failure message. */
export function captureTail(capture: string, lines = 6): string {
  return capture
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-lines)
    .join("\n");
}

/**
 * Wait until the host has drawn its UI AND stopped burning CPU — booted, and
 * genuinely waiting for input. Returns the idle CPU RATE (ms of CPU per ms of
 * wall clock) measured on the quiet window, which calibrates what counts as
 * real work later.
 *
 * A failed read is NOT immediately an unreadable pane. The pane becomes
 * unreadable the moment its session ENDS, so the first failures ask whether the
 * session is still alive: a gone session is its own outcome (the agent exited),
 * and only a still-live session whose reads keep failing is a read failure.
 */
function waitUntilReady(
  pane: string,
  deps: PromptDeliveryDeps,
  options: {
    quietMs: number;
    quietCpuMs: number;
    maxIdleRate: number;
    timeoutMs: number;
    pollMs: number;
    profile?: string;
  },
):
  | { readonly ok: true; readonly idleRate: number }
  | { readonly ok: false; readonly unreadable: boolean; readonly exited: boolean } {
  const deadline = deps.now() + options.timeoutMs;
  let unreadable = 0;
  let previousRate: number | undefined;
  let dismissedVibeSignIn = false;
  let dismissDeadline: number | undefined;
  for (;;) {
    const capture = deps.capturePane(pane);
    // A blocking host decision is actionable immediately, even while its
    // MCP startup is consuming CPU. Never wait for it to become quiet.
    if (capture !== undefined) {
      if (options.profile === "vibe" && isVibeSignInDeprecationDialog(capture)) {
        if (!dismissedVibeSignIn && deps.sendEscape) {
          dismissedVibeSignIn = true;
          if (deps.sendEscape(pane)) {
            dismissDeadline = Math.min(deadline, deps.now() + Math.min(options.timeoutMs, 5_000));
            deps.sleep(options.pollMs);
            continue;
          }
        } else if (dismissDeadline !== undefined && deps.now() < dismissDeadline) {
          deps.sleep(options.pollMs);
          continue;
        }
      }
      if (detectHostModal(capture, options.profile)) return { ok: true, idleRate: 0 };
    }
    if (capture === undefined) {
      unreadable += 1;
      const alive = deps.sessionAlive?.(pane);
      if (alive === false) return { ok: false, unreadable: false, exited: true };
      if (unreadable >= 3) return { ok: false, unreadable: true, exited: false };
    } else if (paneIsReady(capture, options.profile)) {
      unreadable = 0;
      const before = deps.cpuMs(pane);
      const startedAt = deps.now();
      deps.sleep(options.quietMs);
      const after = deps.cpuMs(pane);
      const elapsed = Math.max(1, deps.now() - startedAt);
      if (before !== undefined && after !== undefined) {
        const delta = after - before;
        if (delta < 0) {
          // The tree total FELL, so a process left it: only live descendants are
          // counted, and the total is therefore not a monotonic counter. A
          // negative delta says the tree was recomposed, not that it went quiet —
          // reading it as quiet clamped the idle rate to zero and let leftover
          // startup CPU pass for work.
          previousRate = undefined;
        } else {
          const rate = delta / elapsed;
          // Muse 1.4.2 at an empty composer burned 1130ms/2.2s on 2026-10-02
          // (MCP descendants included). A generic <0.3-core threshold rejects
          // this ready host. A current profile composer, observed on BOTH sides
          // of the sample, is the readiness proof; retain its real idle rate.
          if ((options.profile === "codex" || options.profile === "muse") &&
              paneIsReady(deps.capturePane(pane) ?? "", options.profile)) {
            return { ok: true, idleRate: rate };
          }
          // Clearly quiet: the common case, and the fastest path.
          if (delta <= options.quietCpuMs) return { ok: true, idleRate: rate };
          // Or STABLE AND LOW: a host idling at a steady few percent of a core
          // never meets an absolute threshold, and refusing it was a
          // deterministic false negative. But "stable" alone is not enough — a
          // host steadily burning most of a core is BUSY, not waiting for input,
          // and typing into it is how an Enter gets swallowed. Measured spread:
          // a booting TUI runs near a full core, an idle one near zero.
          // 10%, not 25%: a quarter is wide enough for a host whose burn is
          // still DRIFTING downward out of startup to read as level, and typing
          // into it is how an Enter gets swallowed.
          if (
            rate <= options.maxIdleRate &&
            previousRate !== undefined &&
            Math.abs(rate - previousRate) <=
              0.1 * Math.max(rate, previousRate, Number.EPSILON)
          ) {
            // Keep the HIGHER of the two: an over-estimated idle rate risks a
            // refusal, an under-estimated one manufactures a false "working".
            return { ok: true, idleRate: Math.max(rate, previousRate) };
          }
          previousRate = rate;
        }
      } else {
        previousRate = undefined; // unknown stays unknown
      }
    }
    if (deps.now() >= deadline) return { ok: false, unreadable: false, exited: false };
    deps.sleep(options.pollMs);
  }
}

/**
 * Deliver `prompt` to a live agent pane and REPORT WHAT WAS OBSERVED.
 *
 * Types the brief EXACTLY ONCE. Retrying a paste is what stacked twelve copies
 * of a brief into one composer when a wipe silently failed, so a brief that
 * cannot be proven present is a failure to report, never a paste to repeat.
 */
export function deliverInitialPrompt(
  pane: string,
  prompt: string,
  deps: PromptDeliveryDeps,
  options: PromptDeliveryOptions = {},
): PromptDeliveryResult {
  const timeoutMs = options.timeoutMs ?? promptReadinessTimeoutMs(options.profile);
  const pollMs = options.pollMs ?? DEFAULTS.pollMs;
  const activityMs = options.activityMs ?? DEFAULTS.activityMs;
  const activityCpuMs = options.activityCpuMs ?? DEFAULTS.activityCpuMs;
  const quietMs = options.quietMs ?? DEFAULTS.quietMs;
  const quietCpuMs = options.quietCpuMs ?? DEFAULTS.quietCpuMs;
  const maxIdleRate = options.maxIdleRate ?? DEFAULTS.maxIdleRate;
  const landedMs = options.landedMs ?? DEFAULTS.landedMs;
  const probes = promptProbes(prompt);
  const startedAt = deps.now();

  // 1. Only ever type into a host that has drawn its UI and gone quiet.
  const ready = waitUntilReady(pane, deps, {
    quietMs,
    quietCpuMs,
    maxIdleRate,
    timeoutMs,
    pollMs,
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
  });
  if (!ready.ok) {
    const waitedMs = deps.now() - startedAt;
    if (ready.exited) {
      // The session is GONE: this is an agent exit, not a pane-reading defect,
      // and no composer will ever be drawn for the brief. Vibe's own end-record
      // is the exit output worth showing the operator.
      const exitOutput = deps.exitedOutput?.(pane);
      return {
        state: "exited",
        reason: exitOutput === undefined || exitOutput.trim().length === 0
          ? "the agent session exited before the prompt could be typed (the agent is no longer running)"
          : "the agent session exited before the prompt could be typed; the agent's own exit output is below",
        waitedMs,
        capture: captureTail(exitOutput ?? "", 12),
      };
    }
    return {
      state: "undelivered",
      reason: ready.unreadable
        ? "the agent pane could not be read (tmux capture-pane failed) while its session was still alive"
        : "the host never finished starting up (no drawn interface at rest), so the prompt was never typed",
      waitedMs,
      capture: captureTail(deps.capturePane(pane) ?? ""),
    };
  }

  // 2. A modal will never be answered by a background lane.
  const rawBefore = deps.capturePane(pane);
  const guard = guardPaneBeforeAutomatedInput(rawBefore, options.profile, "cli-input");
  if (!guard.ok) {
    if (guard.outcome === "blocked" && guard.modal) {
      const redact =
        guard.modal.code === AGY_AUTH_REQUIRED.code ||
        guard.modal.code === "cli-auth-required" ||
        guard.modal.code === "cli-account-mismatch";
      return {
        state: "host-modal",
        ...guard.modal,
        capture: redact ? "" : captureTail(rawBefore ?? ""),
      };
    }
    return {
      state: "undelivered",
      reason: guard.reason === "capture-unavailable"
        ? deps.sessionAlive?.(pane) === false
          ? "the agent session exited before the prompt could be typed (the agent is no longer running)"
          : "capture-unavailable: pane capture failed before prompt delivery"
        : "the host stopped accepting input before delivery, so the prompt was not typed",
      waitedMs: deps.now() - startedAt,
      capture: rawBefore ? captureTail(rawBefore) : captureTail(deps.exitedOutput?.(pane) ?? "", 12),
    };
  }
  const before = rawBefore!;
  if ((options.profile === "codex" || options.profile === "muse") &&
      !paneIsReady(before, options.profile)) {
    return { state: "undelivered",
      reason: "the host stopped accepting input before delivery, so the prompt was not typed",
      waitedMs: deps.now() - startedAt, capture: captureTail(before) };
  }

  // 3. Type once, as one bracketed block.
  const baseline = probes.map((probe) => countOccurrences(before, probe));
  // A marker ALREADY on screen belongs to an earlier paste. Left unrecorded it
  // cuts both ways: one whose size happens to match would prove a delivery that
  // never happened, and one that does not match would condemn a perfectly good
  // paste. Only a marker that is NEW, or one that changed, is evidence.
  const markerBefore = detectCollapsedPaste(before);
  deps.clearComposer(pane);
  recordInjectionBestEffort(options.sessionKey, prompt);
  if (!deps.pasteBlock(pane, prompt)) {
    return {
      state: "undelivered",
      reason: "tmux refused to paste the prompt into the agent pane",
      waitedMs: deps.now() - startedAt,
      capture: captureTail(before),
    };
  }

  // 4. Prove it landed. The composer needs a moment to RENDER what it received:
  // reading the pane back instantly declared a perfectly good paste lost on
  // Claude Code. So poll — never paste again, only look again.
  let after = "";
  let landed = false;
  let collapsed: CollapsedPaste | undefined;
  const landedDeadline = deps.now() + landedMs;
  for (;;) {
    const observed = deps.capturePane(pane);
    // The host can DIE right after receiving the paste. Continuing to poll an
    // unreadable pane for eight seconds and then blaming the paste hides the
    // exit; say the agent exited, with its own output when it was captured.
    if (observed === undefined && deps.sessionAlive?.(pane) === false) {
      const exitOutput = deps.exitedOutput?.(pane);
      return {
        state: "exited",
        reason: "the agent session exited right after the prompt was typed, before it could be proven in the composer",
        waitedMs: deps.now() - startedAt,
        capture: captureTail(exitOutput ?? after, 12),
      };
    }
    after = observed ?? after;
    // A modal raised by the paste hides the composer: name that case rather
    // than blaming a lost paste.
    const pasteModal = detectHostModal(after, options.profile);
    if (pasteModal) {
      return {
        state: "host-modal",
        ...pasteModal,
        capture: pasteModal.code === AGY_AUTH_REQUIRED.code ? "" : captureTail(after),
      };
    }
    // A collapsed-paste marker takes PRECEDENCE over a fingerprint search: it is
    // quantitative (it states the size the host received) and it is the only
    // evidence a long brief ever produces. It also has to be able to REFUSE — a
    // marker accounting for less than what was sent means the host holds a
    // truncated brief, and an amputated brief produces plausible wrong work.
    // Fingerprints are a fallback, and only when no marker is on screen: a short
    // probe can otherwise match a word inside the marker itself.
    const marker = detectCollapsedPaste(after);
    const markerIsStale =
      marker !== undefined &&
      markerBefore !== undefined &&
      marker.kind === markerBefore.kind &&
      marker.value === markerBefore.value;
    if (marker && !markerIsStale) {
      if (collapsedPasteMatches(marker, prompt)) {
        landed = true;
        collapsed = marker;
      }
    } else if (marker === undefined) {
      landed = probes.some(
        (probe, index) => countOccurrences(after, probe) > baseline[index]!,
      );
    }
    if (landed || deps.now() >= landedDeadline) break;
    deps.sleep(pollMs);
  }
  if (!landed) {
    deps.clearComposer(pane); // leave nothing half-typed behind
    return {
      state: "undelivered",
      reason:
        "the brief never appeared in the composer, so it was not submitted (nothing was retyped: a second paste would stack a duplicate)",
      waitedMs: deps.now() - startedAt,
      capture: captureTail(after),
    };
  }

  // 5. One Enter submits the whole block.
  // The pre-submit CPU baseline must be REAL. Coercing an unreadable sample to
  // zero turned the process's whole lifetime CPU into a post-submit delta, which
  // reported "working" over a brief that was still sitting unsent.
  const cpuBefore = deps.cpuMs(pane);
  if (cpuBefore === undefined) {
    return {
      state: "undelivered",
      reason:
        "the agent's CPU could not be read before submitting, so no work could be proven afterwards",
      waitedMs: deps.now() - startedAt,
      capture: captureTail(after),
    };
  }
  const submittedAt = deps.now();
  recordInjectionBestEffort(options.sessionKey, prompt);
  if (!deps.submit(pane)) {
    if (deps.sessionAlive?.(pane) === false) {
      return {
        state: "exited",
        reason: "the agent session exited before the prompt could be submitted",
        waitedMs: deps.now() - startedAt,
        capture: captureTail(deps.exitedOutput?.(pane) ?? after, 12),
      };
    }
    return {
      state: "undelivered",
      reason: "the prompt reached the composer but tmux could not submit it",
      waitedMs: deps.now() - startedAt,
      capture: captureTail(after),
    };
  }

  // 6. Judge work against THE HOST'S OWN idle rate, never a flat number: an
  // idling codex still burned 420ms over 30s, which a fixed threshold read as
  // "working" while nothing had been submitted at all.
  const evidence: LandedEvidence = collapsed
    ? "collapsed-paste"
    : "composer-text";
  // Work is CPU the host's idling cannot explain. Two measured failures shaped
  // this, one on each side:
  //  - an idle host still burns a little, so a bare threshold called it working
  //    (an idling codex reached 420ms over 30s with nothing submitted);
  //  - and subtracting an idle budget built from the CALIBRATED rate called a
  //    working agent idle, because a host still finishing its startup calibrates
  //    as a "stable burn" far above real idle. Measured on this branch's own
  //    review launch: an agent visibly reading the PR, 12.2s of tree CPU,
  //    reported "submitted-idle" — which in a real launch kills a good lane.
  // So the idle rate used to excuse missing work is CAPPED: a host that is truly
  // waiting for input burns a few percent of a core at most (measured ~0 to 2.5%),
  // and anything above that is startup, which must never excuse silence.
  const idleRateForWork = options.profile === "codex" || options.profile === "muse"
    ? ready.idleRate : Math.min(ready.idleRate, IDLE_RATE_CAP);
  const activityDeadline = submittedAt + activityMs;
  let cpuDeltaMs = 0;
  for (;;) {
    deps.sleep(pollMs);
    const cpuNow = deps.cpuMs(pane);
    // A session that ENDED during the activity window produced no work to
    // judge. Reporting it as "submitted-idle" would blame the agent for idling
    // when it in fact exited.
    if (cpuNow === undefined && deps.sessionAlive?.(pane) === false) {
      return {
        state: "exited",
        reason: "the agent session exited after the prompt was submitted, before showing any work",
        waitedMs: deps.now() - startedAt,
        capture: captureTail(deps.exitedOutput?.(pane) ?? "", 12),
      };
    }
    // An unreadable sample proves nothing, and a NEGATIVE delta means the tree
    // lost a process rather than that work happened. Neither may advance the
    // evidence: keep the last provable delta and keep waiting.
    if (cpuNow !== undefined && cpuNow - cpuBefore > cpuDeltaMs) {
      cpuDeltaMs = cpuNow - cpuBefore;
    }
    const idleBudget = idleRateForWork * (deps.now() - submittedAt);
    // Profile TUIs explicitly announce an accepted running request. This also
    // proves work when the provider is waiting on network rather than CPU.
    const workingCapture = options.profile === "codex" || options.profile === "muse" || options.profile === "agy"
      ? deps.capturePane(pane) ?? "" : "";
    const providerLimit = /usage limit reached|you(?:'|’)?ve hit[^\n]*(?:limit|quota)|quota (?:exceeded|exhausted)|rate limit (?:reached|exceeded)|insufficient (?:credits|quota)/i;
    const agyVerdict = options.profile === "agy" ? detectAgyClaudeQuotaExhaustion(workingCapture, deps.now()) : undefined;
    const agyQuota = agyVerdict?.exhausted &&
      !detectAgyClaudeQuotaExhaustion(before).exhausted;
    if (options.profile === "agy" ? agyQuota : providerLimit.test(workingCapture) && !providerLimit.test(before)) {
      return { state: "provider-blocked", reason: "the provider rejected the submitted prompt: usage/quota limit",
        waitedMs: deps.now() - startedAt, evidence, capture: captureTail(workingCapture),
        ...(agyQuota ? { providerError: agyClaudeQuotaError(agyVerdict!.signature!, workingCapture, deps.now()) } : {}) };
    }
    const acceptedActivity = /esc to interrupt/i.test(workingCapture) &&
      !/esc to interrupt/i.test(before);
    if (acceptedActivity || cpuDeltaMs - idleBudget >= activityCpuMs) {
      return {
        state: "working",
        waitedMs: deps.now() - startedAt,
        cpuDeltaMs,
        evidence,
      };
    }
    if (deps.now() >= activityDeadline) {
      return {
        state: "submitted-idle",
        waitedMs: deps.now() - startedAt,
        cpuDeltaMs,
        evidence,
      };
    }
  }
}
