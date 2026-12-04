import { scopedMkdtemp, scopedLaunchEnv } from "./scoped-temp.mjs";
/**
 * `remote relaunch` — bring back local tmux sessions whose CLI has dropped to a
 * shell (in situ, keeping the windows), each resuming ITS OWN conversation.
 *
 * Why a dedicated command: closing the terminal windows does NOT kill the tmux
 * sessions, and `remote restore` goes through `remote run -r`, which the
 * single-writer guard refuses while the (idle) session still holds the
 * conversation. This relaunches the CLI inside the existing session — no
 * `remote run`, no guard fight — and crucially resumes each session's OWN
 * convId (from the registry), never "most recent", so the N sessions that share
 * a cwd never collide on one .jsonl.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { recordInjectionBestEffort } from "./injection-ledger.js";

import { resolveConfigPath } from "./config.js";
import { guardTestStateMove, guardTestStateWrite } from "./test-state-guard.js";
import { scrubSessionIdentityEnv, SESSION_IDENTITY_SCRUB_KEYS } from "./session-auth.js";
import { isCliProfile, resolveProfile, resumeArgsFor } from "./profiles.js";
import {
  cpuRateMsPerSecond,
  DEFAULT_WORKING_CPU_MS_PER_SECOND,
} from "./session-lease.js";
import { applyCodexNoDaemon, codexSupportsNoDaemon } from "./session-auth.js";
import {
  CLAUDE_LONG_CONTEXT_CONFIRM_REASON,
  isClaudeLongContextConfirm,
  type PromptDeliveryResult,
} from "./prompt-delivery.js";

export type ResumeLaunch = {
  command: string;
  args: string[];
  display: string;
};

type ResumeLaunchClaimOwner = {
  token: string;
  pid: number;
  convId: string;
};

export type ResumeLaunchClaim = {
  convId: string;
  release: () => void;
};

export type ResumeLaunchClaimOptions = {
  /** Test/embedding override. Production claims are machine-scoped. */
  root?: string;
  /** Injectable process probe for deterministic stale-claim tests. */
  pidAlive?: (pid: number) => boolean;
};

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readResumeLaunchClaim(path: string): ResumeLaunchClaimOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ResumeLaunchClaimOwner>;
    if (
      typeof parsed.token !== "string" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid! <= 0 ||
      typeof parsed.convId !== "string"
    ) return undefined;
    return parsed as ResumeLaunchClaimOwner;
  } catch {
    return undefined;
  }
}

function releaseResumeLaunchClaim(path: string, token: string): void {
  if (readResumeLaunchClaim(path)?.token !== token) return;
  try {
    guardTestStateWrite(path);
    unlinkSync(path);
  } catch {
    // Already released or replaced by a newer claim, or refused by D16 guard.
  }
}

/** Machine-scoped directory for the short resume-launch critical section. */
export function resolveResumeLaunchClaimRoot(): string {
  return join(dirname(resolveConfigPath()), "resume-launch-claims");
}

/**
 * Atomically claim one conversation UUID across launcher processes.
 *
 * The claim covers the gap between the last writer/liveness check and registry
 * enrollment. It is released as soon as that launch is enrolled (or fails), so
 * it never suppresses a later relaunch after the resumed process exits. A
 * second request for the same UUID receives no claim and must no-op; distinct
 * UUIDs use distinct files. A dead launcher claim is reclaimed behind a hard-
 * link barrier so only one successor can replace it.
 */
export function tryAcquireResumeLaunchClaim(
  convId: string,
  options: ResumeLaunchClaimOptions = {},
): ResumeLaunchClaim | undefined {
  if (convId.length === 0) throw new Error("resume launch claim requires a conversation id");
  const root = options.root ?? resolveResumeLaunchClaimRoot();
  const pidAlive = options.pidAlive ?? defaultPidAlive;
  const key = createHash("sha256").update(convId).digest("hex");
  const path = join(root, `${key}.claim`);
  const reclaimPath = `${path}.reclaim`;
  const token = randomUUID();
  const pendingPath = join(root, `.${key}.${token}.pending`);
  try {
    guardTestStateWrite(root);
    guardTestStateWrite(path);
    guardTestStateWrite(reclaimPath);
    guardTestStateWrite(pendingPath);
  } catch {
    return undefined;
  }
  mkdirSync(root, { recursive: true });
  const owner: ResumeLaunchClaimOwner = { token, pid: process.pid, convId };
  const claim = (ownsReclaimBarrier = false): ResumeLaunchClaim | undefined => {
    if (!ownsReclaimBarrier && existsSync(reclaimPath)) return undefined;
    try {
      guardTestStateWrite(pendingPath);
      guardTestStateMove(pendingPath, path);
      writeFileSync(pendingPath, JSON.stringify(owner), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      linkSync(pendingPath, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return undefined;
    } finally {
      try {
        guardTestStateWrite(pendingPath);
        rmSync(pendingPath, { force: true });
      } catch { /* refused or already removed */ }
    }
    // A stale-owner reclaimer may have installed its barrier after our first
    // check. Yield this generation only; token comparison protects its claim.
    if (!ownsReclaimBarrier && existsSync(reclaimPath)) {
      releaseResumeLaunchClaim(path, token);
      return undefined;
    }
    let released = false;
    return {
      convId,
      release: () => {
        if (released) return;
        released = true;
        releaseResumeLaunchClaim(path, token);
      },
    };
  };

  const fresh = claim();
  if (fresh) return fresh;
  const prior = readResumeLaunchClaim(path);
  if (!prior || pidAlive(prior.pid)) return undefined;

  // linkSync is the atomic election: exactly one contender can create the
  // fixed reclaim barrier for this dead generation.
  try {
    guardTestStateMove(path, reclaimPath);
    linkSync(path, reclaimPath);
  } catch {
    return undefined;
  }
  try {
    if (readResumeLaunchClaim(reclaimPath)?.token !== prior.token) return undefined;
    releaseResumeLaunchClaim(path, prior.token);
    return claim(true);
  } finally {
    try {
      guardTestStateWrite(reclaimPath);
      rmSync(reclaimPath, { force: true });
    } catch { /* refused or already removed */ }
  }
}

export type RelaunchSafety = {
  /** True only when the shell has no live CLI worker descendant. */
  dead: boolean;
  /** A live worker is present, whether parked or actively working. Never kill it. */
  activatable: boolean;
  /** Missing or changing evidence is never permission to kill. */
  indeterminate: boolean;
  /** The hard floor: true while a live worker crosses the CPU threshold. */
  activelyWorking: boolean;
  reason: string;
  rateMsPerSecond?: number;
  /** Present only for a proven-dead pane that can be compare-and-swapped before kill. */
  identity?: RelaunchKillIdentity;
};

/** The tmux pane generation observed while proving a session has no worker. */
export type RelaunchKillIdentity = {
  pane: string;
  panePid: number;
};

export type RelaunchSafetySample = {
  pane?: string | undefined;
  paneCommand?: string | undefined;
  panePid?: number | undefined;
  firstWorkerPid?: number | undefined;
  secondWorkerPid?: number | undefined;
  firstCpuMs?: number | undefined;
  secondCpuMs?: number | undefined;
  elapsedMs?: number | undefined;
};

const SHELL_COMMANDS = new Set(["bash", "sh"]);

/**
 * Pure relaunch liveness projection.
 *
 * The relaunch path must never turn missing evidence into permission to kill.
 * A complete pair of observations is required: the pane must be a wrapper
 * shell, both observations must resolve the same worker/root, and CPU must
 * produce a non-negative rate. Anything else is indeterminate and therefore
 * receives the hard working floor.
 */
export function decideRelaunchSafety(
  sample: RelaunchSafetySample,
): RelaunchSafety {
  if (!SHELL_COMMANDS.has(sample.paneCommand ?? "")) {
    return {
      dead: false,
      activatable: false,
      indeterminate: true,
      activelyWorking: true,
      reason: "liveness indeterminate: pane command is not a readable shell",
    };
  }
  if (
    typeof sample.panePid !== "number" ||
    !Number.isInteger(sample.panePid) ||
    sample.panePid <= 0 ||
    typeof sample.firstWorkerPid !== "number" ||
    !Number.isInteger(sample.firstWorkerPid) ||
    typeof sample.secondWorkerPid !== "number" ||
    !Number.isInteger(sample.secondWorkerPid) ||
    typeof sample.firstCpuMs !== "number" ||
    !Number.isFinite(sample.firstCpuMs) ||
    typeof sample.secondCpuMs !== "number" ||
    !Number.isFinite(sample.secondCpuMs) ||
    typeof sample.elapsedMs !== "number" ||
    !Number.isFinite(sample.elapsedMs) ||
    sample.elapsedMs <= 0
  ) {
    return {
      dead: false,
      activatable: false,
      indeterminate: true,
      activelyWorking: true,
      reason: "liveness indeterminate: pane, worker, or CPU sample unreadable",
    };
  }

  // A worker disappearing, appearing, or changing identity during the sample
  // is not evidence of idleness. The safe outcome is to leave the session.
  if (sample.firstWorkerPid !== sample.secondWorkerPid) {
    return {
      dead: false,
      activatable: false,
      indeterminate: true,
      activelyWorking: true,
      reason: "liveness indeterminate: worker identity changed during sample",
    };
  }

  // busiestDescendant returns the pane root when the wrapper has no live
  // descendant. This is the only shape that proves a dead shell.
  if (sample.firstWorkerPid === sample.panePid) {
    const identity =
      typeof sample.pane === "string" && sample.pane.length > 0
        ? { pane: sample.pane, panePid: sample.panePid }
        : undefined;
    return {
      dead: true,
      activatable: false,
      indeterminate: false,
      activelyWorking: false,
      reason: "no live CLI worker descendant",
      ...(identity ? { identity } : {}),
    };
  }

  const rateMsPerSecond = cpuRateMsPerSecond(
    {
      sample: {
        cpuMs: sample.firstCpuMs,
        sampledAt: new Date(0).toISOString(),
      },
    },
    sample.secondCpuMs,
    new Date(sample.elapsedMs).toISOString(),
  );
  if (rateMsPerSecond === undefined) {
    return {
      dead: false,
      activatable: false,
      indeterminate: true,
      activelyWorking: true,
      reason: "liveness indeterminate: CPU rate could not be computed",
    };
  }
  if (rateMsPerSecond >= DEFAULT_WORKING_CPU_MS_PER_SECOND) {
    return {
      dead: false,
      activatable: true,
      indeterminate: false,
      activelyWorking: true,
      rateMsPerSecond,
      reason: "live working CLI — never killed (even with --force)",
    };
  }
  return {
    dead: false,
    activatable: true,
    indeterminate: false,
    activelyWorking: false,
    rateMsPerSecond,
    reason: "live parked CLI worker is activatable — never force-killed",
  };
}

export const RELAUNCH_CONTINUATION_PROMPT =
  "Continue working autonomously on the standing objective in this resumed conversation. Re-read the latest user request, identify the next incomplete step, and act on it now. Do not stop at the input prompt or wait for another nudge.";

/**
 * Prefer a durable delegated task when the registry has one; otherwise the
 * resumed conversation remains the authority for its standing objective.
 */
export function relaunchContinuationPrompt(task?: string): string {
  const objective = task?.trim();
  return objective
    ? `Continue working autonomously on this registered objective:\n\n${objective}\n\nResume the next incomplete step now; do not stop at the input prompt or wait for another nudge.`
    : RELAUNCH_CONTINUATION_PROMPT;
}

export type RelaunchWakeDeps = {
  /** The existing paste/submit/activity proof, bound to the relaunched pane. */
  deliverContinuation: (prompt: string) => PromptDeliveryResult;
  /** One Enter key event; called only after the exact Claude prompt was seen. */
  submitConfirmation: () => boolean;
  /** Full visible pane used to prove that the confirmation actually cleared. */
  capturePane: () => string | undefined;
  sleep: (ms: number) => void;
  now: () => number;
};

export type RelaunchWakeResult =
  | {
      state: "working";
      confirmation: "not-present" | "auto-passed";
      delivery: Extract<PromptDeliveryResult, { state: "working" }>;
    }
  | {
      state: "failed";
      confirmation: "not-present" | "auto-passed" | "send-failed";
      reason: string;
      capture: string;
      delivery?: Exclude<PromptDeliveryResult, { state: "working" }>;
    };

export type RelaunchWakeOptions = {
  confirmationClearMs?: number;
  pollMs?: number;
  /** Session ledger key (`native:<name>` or `tmux:<name>`) for attribution. */
  sessionKey?: string;
};

/**
 * Turn a resumed TUI into proved work. The first delivery attempt doubles as a
 * settled-host/modal observation. Only Claude's exact stale-session prompt may
 * consume an automatic Enter, exactly once; every other modal fails closed.
 */
export function wakeRelaunchedSession(
  prompt: string,
  deps: RelaunchWakeDeps,
  options: RelaunchWakeOptions = {},
): RelaunchWakeResult {
  recordInjectionBestEffort(options.sessionKey, prompt);
  let delivery = deps.deliverContinuation(prompt);
  if (delivery.state === "working") {
    return { state: "working", confirmation: "not-present", delivery };
  }
  if (
    delivery.state !== "host-modal" ||
    delivery.reason !== CLAUDE_LONG_CONTEXT_CONFIRM_REASON
  ) {
    return {
      state: "failed",
      confirmation: "not-present",
      reason:
        delivery.state === "submitted-idle"
          ? "the continuation objective was submitted but the agent stayed idle"
          : delivery.reason,
      capture: "capture" in delivery ? delivery.capture : "",
      delivery,
    };
  }

  if (!deps.submitConfirmation()) {
    return {
      state: "failed",
      confirmation: "send-failed",
      reason: "tmux could not submit Claude's stale-session summary confirmation",
      capture: delivery.capture,
      delivery,
    };
  }

  const deadline = deps.now() + (options.confirmationClearMs ?? 10_000);
  const pollMs = options.pollMs ?? 250;
  let capture = delivery.capture;
  for (;;) {
    deps.sleep(pollMs);
    capture = deps.capturePane() ?? capture;
    if (!isClaudeLongContextConfirm(capture)) break;
    if (deps.now() >= deadline) {
      return {
        state: "failed",
        confirmation: "auto-passed",
        reason: "Claude's stale-session confirmation did not clear after one Enter",
        capture,
        delivery,
      };
    }
  }

  recordInjectionBestEffort(options.sessionKey, prompt);
  delivery = deps.deliverContinuation(prompt);
  if (delivery.state === "working") {
    return { state: "working", confirmation: "auto-passed", delivery };
  }
  return {
    state: "failed",
    confirmation: "auto-passed",
    reason:
      delivery.state === "submitted-idle"
        ? "the continuation objective was submitted but the agent stayed idle"
        : delivery.reason,
    capture: "capture" in delivery ? delivery.capture : capture,
    delivery,
  };
}

/** Structured argv for resuming a conversation, safe to hand to a new tmux session. */
export function resumeLaunchFor(
  profile: string,
  convId: string,
  options: { readonly noDaemon?: boolean | undefined } = {},
): ResumeLaunch | undefined {
  if (!isCliProfile(profile)) return undefined;
  const cfg = resolveProfile(profile);
  const rawArgs = resumeArgsFor(cfg, convId);
  if (rawArgs.length === 0) return undefined;
  const args =
    cfg.profile === "codex"
      ? applyCodexNoDaemon(rawArgs, {
          enabled: options.noDaemon ?? codexSupportsNoDaemon(cfg.command),
        })
      : rawArgs;
  return {
    command: cfg.command,
    args,
    display: [cfg.command, ...args].join(" "),
  };
}

/** The shell command that resumes `convId` for `profile`, or undefined if the */
/** profile has no resume form (e.g. shell). */
export function resumeCommandFor(
  profile: string,
  convId: string,
  options: { readonly noDaemon?: boolean | undefined } = {},
): string | undefined {
  return resumeLaunchFor(profile, convId, options)?.display;
}

/**
 * Scrub h2a routing vars for a command retyped into an EXISTING shell.
 * In-situ relaunch never recreates the pane, so the shell may still carry a
 * stale gateway environment from its original launch: prefixing `env -u`
 * gives the retyped CLI a direct environment without touching the shell
 * itself. A user-owned ANTHROPIC_API_KEY is untouched (only routing vars).
 */
export function scrubbedRetypeCommand(cmd: string, cwd = process.cwd()): string {
  const env = Object.entries(scopedLaunchEnv(process.env, cwd, "relaunch"))
    .map(([key, value]) => `${key}='${value.replace(/'/g, "'\\''")}'`);
  return `env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN ${env.join(" ")} ${cmd}`;
}

/** Pass a fresh route to an existing pane without typing secrets into its shell. */
export function prepareGatewayRetypeCommand(cmd: string, route: {
  ANTHROPIC_BASE_URL: string;
  ANTHROPIC_AUTH_TOKEN: string;
}, cwd = process.cwd()): { command: string; cleanup: () => void } {
  const directory = scopedMkdtemp("env-", cwd, "relaunch");
  const file = join(directory, "env.json");
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  try {
    writeFileSync(file, JSON.stringify({ ...route, ...scopedLaunchEnv(process.env, cwd, "relaunch") }), { mode: 0o600, flag: "wx" });
    // Only the path and this reader reach send-keys/history. Unlink before
    // spawning the CLI; pass the bearer solely through the child's env.
    const reader = [
      'const fs = require("node:fs");',
      'const [file, cmd] = process.argv.slice(1);',
      'let route;',
      'try { route = JSON.parse(fs.readFileSync(file, "utf8")); }',
      'finally { fs.rmSync(require("node:path").dirname(file), { recursive: true, force: true }); }',
      'const env = { ...process.env, ...route }; delete env.ANTHROPIC_API_KEY;',
      `for (const k of ${JSON.stringify(SESSION_IDENTITY_SCRUB_KEYS)}) delete env[k];`,
      'const child = require("node:child_process").spawnSync("/bin/sh", ["-c", cmd], { env, stdio: "inherit" });',
      'if (child.error) throw child.error; process.exit(child.status ?? 1);',
    ].join(" ");
    const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    return {
      command: [process.execPath, "-e", reader, file, cmd].map(quote).join(" "),
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export type RelaunchCandidate = {
  /** short name, e.g. `sentropic#2` */
  slug: string;
  /** full tmux session name, e.g. `h2a-sentropic#2` */
  name: string;
  profile: string;
  /** True only when the shell has no live CLI worker descendant. */
  dead: boolean;
  /** A live worker exists and can be woken, but must never be force-killed. */
  activatable: boolean;
  /** Missing or ambiguous liveness evidence; fail closed toward alive. */
  indeterminate: boolean;
  /** Hard safety floor while a worker is actively using CPU. */
  activelyWorking: boolean;
  /** Diagnostic reason for the hard floor or liveness projection. */
  livenessReason?: string;
  /** this session's own conversation id, from the registry */
  convId?: string;
  /** why its registry row cannot safely produce a resume conversation */
  unresumableReason?: string;
};

export type RelaunchAction = {
  slug: string;
  name: string;
  profile: string;
  convId: string;
  /** the command to run in the session (e.g. `claude --resume <id>`) */
  cmd: string;
  /** structured launch command, never execute `cmd` as a shell string */
  command: string;
  args: string[];
};

export type RelaunchSkip = { slug: string; reason: string };

export type RelaunchPlan = {
  actions: RelaunchAction[];
  skipped: RelaunchSkip[];
};

export type PlanRelaunchOptions = {
  /** A forced restart kill/recreates an eligible dead session. */
  force?: boolean;
  /** Bulk operations must leave human-facing agent CLIs alone unless opted in. */
  excludeInteractiveAgents?: boolean;
};

export function isInteractiveAgentProfile(profile: string): boolean {
  return ["claude", "claude-code", "codex", "agy", "antigravity"].includes(
    profile,
  );
}

/**
 * A kill is permitted only after proving that the shell has no live worker.
 * Every other state, including a parked worker or incomplete evidence, is
 * preserved as alive.
 */
export function isRelaunchKillable(
  safety: Pick<
    RelaunchSafety,
    "dead" | "activatable" | "indeterminate" | "activelyWorking"
  >,
): boolean {
  return (
    safety.dead &&
    !safety.activatable &&
    safety.activelyWorking === false &&
    safety.indeterminate === false
  );
}

/**
 * Decide what to relaunch. Pure: takes fully-resolved liveness candidates +
 * convId already gathered, so it is unit-testable without tmux/registry I/O.
 * Skips every live or indeterminate session, sessions with no known
 * convId (relaunch by hand rather than guess and risk a collision), and
 * profiles with no resume form. Also refuses to point two sessions at the SAME
 * convId (defensive: the registry should already be 1:1).
 */
export function planRelaunch(
  candidates: ReadonlyArray<RelaunchCandidate>,
  options: PlanRelaunchOptions = {},
): RelaunchPlan {
  const actions: RelaunchAction[] = [];
  const skipped: RelaunchSkip[] = [];
  const claimed = new Map<string, string>(); // convId -> slug that took it
  const namesBySlug = new Map<string, string[]>();
  for (const candidate of candidates) {
    const names = namesBySlug.get(candidate.slug) ?? [];
    names.push(candidate.name);
    namesBySlug.set(candidate.slug, names);
  }
  for (const c of candidates) {
    const sameSlug = namesBySlug.get(c.slug) ?? [];
    if (sameSlug.length > 1) {
      skipped.push({
        slug: c.slug,
        reason:
          `tmux slug is ambiguous (${sameSlug.sort().join(", ")}) — ` +
          "relaunch each exact session manually",
      });
      continue;
    }
    if (options.excludeInteractiveAgents && isInteractiveAgentProfile(c.profile)) {
      skipped.push({
        slug: c.slug,
        reason: `interactive agent CLI (${c.profile}) excluded by default; pass --include-agents`,
      });
      continue;
    }
    if (!isRelaunchKillable(c)) {
      skipped.push({
        slug: c.slug,
        reason:
          c.livenessReason ??
          (c.activatable
            ? "live worker is activatable — never force-killed"
            : "liveness is not proven dead — left alone (never kill on unknown)"),
      });
      continue;
    }
    if (!c.convId) {
      skipped.push({
        slug: c.slug,
        reason:
          c.unresumableReason ??
          "no convId in the registry — relaunch manually",
      });
      continue;
    }
    const prior = claimed.get(c.convId);
    if (prior) {
      skipped.push({
        slug: c.slug,
        reason: `conversation ${c.convId} already taken by ${prior} — would collide`,
      });
      continue;
    }
    const launch = resumeLaunchFor(c.profile, c.convId);
    if (!launch) {
      skipped.push({
        slug: c.slug,
        reason: `profile "${c.profile}" has no resume form`,
      });
      continue;
    }
    claimed.set(c.convId, c.slug);
    actions.push({
      slug: c.slug,
      name: c.name,
      profile: c.profile,
      convId: c.convId,
      cmd: launch.display,
      command: launch.command,
      args: launch.args,
    });
  }
  return { actions, skipped };
}
