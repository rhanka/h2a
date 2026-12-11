/**
 * `h2a enroll` plumbing — feeds the live-session registry.
 *
 *  - Hook mode (`--hook claude-start|claude-end`): called by Claude Code's
 *    SessionStart/SessionEnd hooks with the hook JSON on stdin. This path MUST
 *    never break the host session: parse errors are reported on stderr only
 *    and the command always exits 0.
 *  - `--install-hooks`: idempotent merge of those two hooks into
 *    ~/.claude/settings.json (path injectable for tests), with a
 *    settings.json.bak.<epoch> backup before the first modification. Existing
 *    unrelated hooks are NEVER overwritten; legacy `remote enroll` entries are
 *    migrated in place and deduplicated against the canonical command.
 *  - Manual mode (`--tool …`): direct enrolment for scripts.
 *
 * codex has no reliable session hook: codex sessions enter the registry via
 * `remote run` (source "run") and the restore filesystem-scan fallback.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  advanceJob,
  attestNativeClaudeConversation,
  coerceRegistryTool,
  enroll,
  loadRegistry,
  markEnded,
  resolveRegistryPath,
  type RegistryEntry,
} from "./registry.js";
import { emitJobDone, type EmitJobDoneResult } from "./h2a-jobs.js";
import { nativeSessionState } from "./native-host.js";
import { readPtyProcess } from "./proc-cpu.js";
import {
  SESSION_CLASS_ENV,
  sessionClassFromEnv,
} from "./session-class.js";

// ---------------------------------------------------------------------------
// Hook mode
// ---------------------------------------------------------------------------

/** Subset of the JSON Claude Code pipes to SessionStart/SessionEnd hooks. */
export type ClaudeHookPayload = {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
};

export function readStdin(
  stream: NodeJS.ReadStream = process.stdin,
): Promise<string> {
  return new Promise((resolvePromise) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      data += chunk;
    });
    stream.on("end", () => resolvePromise(data));
    stream.on("error", () => resolvePromise(data));
  });
}

export type HookResult = {
  ok: boolean;
  error?: string;
  /** Set when claude-end finished a delegated job (role:"job") and a job.done
   * callback was attempted. For diagnostics/tests only. */
  callback?: EmitJobDoneResult;
  /** The job id this hook resolved/finished (diagnostics/tests only). */
  jobId?: string;
};

/** Injectable so tests never touch the real ~/h2a-workspace / process.env. */
export type HandleClaudeHookOpts = {
  emit?: (job: RegistryEntry) => EmitJobDoneResult;
  /** Process env (so tests can inject REMOTE_JOB_ID). Defaults to process.env. */
  env?: Record<string, string | undefined>;
};

function isLaunchedClaudeHook(role: string | undefined): boolean {
  if (role === `cli:${process.ppid}`) return true;
  if (!role || !/^cli:[1-9]\d*$/.test(role)) return false;
  try {
    const shell = basename(readlinkSync(`/proc/${process.ppid}/exe`));
    return /^(?:sh|bash|dash|zsh)$/.test(shell) && role === `cli:${readPtyProcess(process.ppid)?.parent}`;
  } catch { return false; }
}

/**
 * Resolve the delegated JOB an ending/starting claude session belongs to.
 *
 * H1 — a job spawned via `remote delegate` is enrolled under a SLUG (the jobId),
 * NOT under claude's conversation uuid (`session_id`). The SessionEnd hook only
 * receives `session_id`, so matching the job by `id === session_id` NEVER hits →
 * an interactive tmux job stays `running` forever. The fix gives the hook a
 * stable handle on the jobId, two complementary ways:
 *  1. `REMOTE_JOB_ID` — stamped into the tmux session's env by `startJob`, so the
 *     claude process (and its hook child) inherit it. Authoritative when present.
 *  2. `convId` link — at SessionStart we record `session_id` onto the job entry's
 *     convId (a no-op when no REMOTE_JOB_ID), so SessionEnd can also resolve a job
 *     whose env didn't survive (some shells scrub it) by `convId === session_id`.
 * Pure over the registry snapshot, exported for tests.
 */
export function resolveJobForHook(
  entries: ReadonlyArray<RegistryEntry>,
  sessionId: string,
  envJobId: string | undefined,
): RegistryEntry | undefined {
  // 1. REMOTE_JOB_ID — authoritative (the slug stamped on the tmux env).
  if (envJobId) {
    const byEnv = entries.find((e) => e.id === envJobId && e.role === "job");
    if (byEnv) return byEnv;
  }
  // 2. convId link recorded at SessionStart (env didn't survive into the hook).
  const byConv = entries.find((e) => e.role === "job" && e.convId === sessionId);
  if (byConv) return byConv;
  // 3. Back-compat: a job whose registry id IS the conversation uuid (e.g. a
  //    manually-enrolled job, or one keyed by its session_id).
  return entries.find((e) => e.id === sessionId && e.role === "job");
}

/**
 * Handle a Claude Code hook payload. Never throws — the caller reports
 * `error` on stderr and exits 0 regardless (a registry bug must not take the
 * user's claude session down with it).
 *
 * P3: on claude-end, if the ending session is a DELEGATED JOB (role:"job" in
 * the registry), advance it to `done` and emit a best-effort `job.done` h2a
 * envelope to its parent (callbackTo). The hook STILL always succeeds — a
 * callback failure is recorded in `callback`, never surfaced as `ok:false`.
 */
export function handleClaudeHook(
  hook: string,
  rawPayload: string,
  registryPath: string = resolveRegistryPath(),
  opts: HandleClaudeHookOpts = {},
): HookResult {
  try {
    if (hook !== "claude-start" && hook !== "claude-end") {
      return { ok: false, error: `unknown hook "${hook}"` };
    }
    const payload = JSON.parse(rawPayload) as ClaudeHookPayload;
    const id = payload.session_id;
    if (!id || typeof id !== "string") {
      return { ok: false, error: "hook payload has no session_id" };
    }
    const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
    const env = opts.env ?? process.env;
    const envJobId = env.REMOTE_JOB_ID;
    const envSessionClass = env[SESSION_CLASS_ENV];
    const parsedSessionClass = sessionClassFromEnv(envSessionClass);
    // A malformed marker is evidence of a broken managed launch. Do not turn it
    // into a human row: the hook must fail closed rather than upgrade a job.
    if (envSessionClass !== undefined && !parsedSessionClass) {
      return { ok: false, error: `invalid ${SESSION_CLASS_ENV}` };
    }
    // A hook payload has no intrinsic role or session kind.  Only managed
    // launchers stamp H2A_SESSION_CLASS; without it, admitting this event as a
    // human would be the same fail-open that let background h2a-run hooks come
    // back after restore.  REMOTE_JOB_ID is separately authoritative for the
    // older delegated-job channel.
    if (!envJobId && !parsedSessionClass) {
      return { ok: true };
    }
    // REMOTE_JOB_ID is itself a durable job marker. If its registry row was
    // concurrently pruned, preserve the conservative background class instead
    // of falling through to an ordinary human hook enrollment.
    const sessionClass = envJobId ? "background" : parsedSessionClass!;
    if (hook === "claude-start") {
      const nativeName = env.H2A_NATIVE_PTY_SESSION;
      const token = env.H2A_SESSION_TOKEN;
      if (!envJobId && payload.hook_event_name === "SessionStart" && nativeName && token &&
          isLaunchedClaudeHook(env.H2A_NATIVE_FOREGROUND_ROLE)) {
        const probe = nativeSessionState(nativeName);
        if (probe.state === "found" && probe.session.id === nativeName) {
          attestNativeClaudeConversation(probe.session, token, id, cwd, registryPath);
        }
      }
      // H1 — if this claude session IS a delegated job (REMOTE_JOB_ID stamped on
      // its tmux env by startJob), LINK its conversation uuid onto the job entry
      // (convId) so SessionEnd can resolve the job even if the env is later
      // scrubbed. Otherwise enroll a plain session as before.
      if (envJobId) {
        const jobRead = loadRegistry(registryPath);
        // Unknown registry read → the job LINK degrades (fall through to the
        // plain enrolment below): a bookkeeping hook acts on nothing
        // destructive and must not throw; it also asserts no absence — the
        // enroll write path re-reads under its own lock.
        const job =
          jobRead.state === "ok"
            ? jobRead.entries.find(
                (e) => e.id === envJobId && e.role === "job",
              )
            : undefined;
        if (job) {
          enroll(
            {
              id: job.id,
              tool: job.tool,
              kind: job.kind,
              cwd: job.cwd,
              source: job.source,
              convId: id,
              sessionClass: "background",
              role: "job",
            },
            registryPath,
          );
          return { ok: true, jobId: job.id };
        }
      }
      enroll(
        {
          id,
          tool: "claude",
          kind: "local",
          cwd,
          convId: id,
          source: "hook",
          sessionClass,
        },
        registryPath,
      );
      return { ok: true };
    }
    // claude-end: is this session a DELEGATED JOB? Resolve by REMOTE_JOB_ID (the
    // env stamped by startJob) or by the convId link recorded at SessionStart —
    // NOT by `id === session_id` (the job lives under its slug, not the uuid).
    // Unknown registry read → no job resolves (degrade): the session is then
    // marked ended by its own id, which is the non-job bookkeeping default.
    const endRead = loadRegistry(registryPath);
    const job = resolveJobForHook(
      endRead.state === "ok" ? endRead.entries : [],
      id,
      envJobId,
    );
    if (job) {
      // Advance to done (no-op if already terminal), keyed by the JOB's id (its
      // slug) — NOT the session uuid. The interactive agent ending its session IS
      // the success signal; a non-zero exit isn't observable from SessionEnd, so
      // "done" is the right default.
      const advanced = advanceJob(job.id, "done", registryPath) ?? job;
      let callback: EmitJobDoneResult;
      try {
        const emit = opts.emit ?? ((j: RegistryEntry) => emitJobDone(j, { state: advanced.jobState ?? "done" }));
        callback = emit(advanced);
      } catch (error) {
        // a callback failure must NEVER fail the hook
        callback = { emitted: false, reason: "error", error: String(error) };
      }
      return { ok: true, callback, jobId: job.id };
    }
    // Not a job — enroll-if-missing so the end of an unknown session still
    // leaves a (terminated) trace, then mark it ended.
    if (!markEnded(id, registryPath)) {
      enroll(
        {
          id,
          tool: "claude",
          kind: "local",
          cwd,
          convId: id,
          source: "hook",
          sessionClass,
        },
        registryPath,
      );
      markEnded(id, registryPath);
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

// ---------------------------------------------------------------------------
// Manual mode
// ---------------------------------------------------------------------------

export type ManualEnrollOpts = {
  tool: string;
  cwd?: string;
  conv?: string;
  pid?: string;
  label?: string;
};

export function manualEnroll(
  opts: ManualEnrollOpts,
  registryPath: string = resolveRegistryPath(),
): HookResult {
  const tool = coerceRegistryTool(opts.tool);
  if (!tool) {
    return {
      ok: false,
      error: `unknown tool "${opts.tool}" (known: claude, codex, agy, muse)`,
    };
  }
  const cwd = resolve(opts.cwd ?? process.cwd());
  const id = opts.conv ?? opts.label ?? basename(cwd);
  const pid = opts.pid !== undefined ? Number.parseInt(opts.pid, 10) : undefined;
  if (opts.pid !== undefined && !Number.isInteger(pid)) {
    return { ok: false, error: `invalid --pid "${opts.pid}"` };
  }
  enroll(
    {
      id,
      tool,
      kind: "local",
      cwd,
      source: "run",
      sessionClass: "human",
      ...(opts.conv !== undefined ? { convId: opts.conv } : {}),
      ...(opts.label !== undefined ? { label: opts.label } : {}),
      ...(pid !== undefined ? { pid } : {}),
    },
    registryPath,
  );
  return { ok: true };
}

// ---------------------------------------------------------------------------
// --install-hooks
// ---------------------------------------------------------------------------

/** The historical PATH-resolved command name. */
const hookWord = "h2a";

/** The argument tail of each event's enrol hook. */
const HOOK_TAILS: Readonly<Record<string, string>> = {
  SessionStart: "enroll --hook claude-start",
  SessionEnd: "enroll --hook claude-end",
};

const HOOK_COMMANDS: ReadonlyArray<readonly [event: string, command: string]> =
  Object.entries(HOOK_TAILS).map(([event, tail]) => [event, `${hookWord} ${tail}`] as const);

const LEGACY_HOOK_COMMANDS: Readonly<Record<string, string>> = {
  SessionStart: "remote enroll --hook claude-start",
  SessionEnd: "remote enroll --hook claude-end",
};

/**
 * The entry the hooks must call: the ABSOLUTE, resolved path of the script this
 * process runs from (`dist/index.js` or the installed bin). Resolved at INSTALL
 * time, once, because a hook's PATH is not the shell's: Claude Code runs it from
 * a restricted environment where `~/.local/bin` is commonly absent, so a bare
 * `h2a` printed `h2a: not found` and every SessionEnd enrolment was silently
 * lost.
 *
 * The path is REALPATH-resolved. A production install reaches this process
 * through `~/.local/bin/h2a` (a symlink or a wrapper), so rejecting a `basename
 * === "h2a"` would reject the only entry a real install ever has. What matters is
 * the real file it points to: a regular file this interpreter can run.
 *
 * `undefined` means this process cannot name a callable entry (a bare
 * `node -e`, an unreadable path): the caller then keeps the historical PATH
 * command and LOGS the reason, rather than pretending it installed a hook that
 * cannot run.
 */
export function resolveHookEntryPath(argv1: string | undefined = process.argv[1]): string | undefined {
  if (argv1 === undefined || argv1.length === 0) return undefined;
  const absolute = resolve(argv1);
  let real: string;
  try {
    real = realpathSync(absolute);
  } catch {
    return undefined;
  }
  try {
    return statSync(real).isFile() ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Quote one argv word for the hook's shell, always.
 *
 * Always-quoted rather than "quoted when it looks unsafe": the command is
 * assembled as text and handed to `/bin/sh`, so a bare word that happens to be
 * safe today becomes a split word or a second command the day a path grows a
 * space or a metacharacter.
 */
/** Quote one argv word for the hook's shell, always. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Whether `entry` may be handed to the hook's shell at all.
 *
 * A hook command is assembled as text and executed by `/bin/sh`, so the entry
 * must be an absolute path with no control character and no shell metacharacter
 * of its own: every path we write is either under a filesystem root or under the
 * operator's home, and nothing else is a script this CLI installed. Refusing here
 * (and warning) is what keeps an arbitrary string out of the command.
 */
export function hookEntryIsSafe(entry: string): boolean {
  if (!entry.startsWith("/")) return false;
  if (entry.includes("\0")) return false;
  return /^[\w@%+=:,./-]+$/.test(entry);
}

/**
 * The hook command for `event`: THIS interpreter running the ABSOLUTE entry, as
 * a shell-quoted argv, or the historical PATH form when no entry is known.
 *
 * Quoting is not cosmetic. `${entry} enroll --hook claude-end` is unquoted shell
 * text: an entry containing a space splits into two argv words (the hook then
 * runs the wrong program) and an entry containing `;` runs a second command. The
 * interpreter is `process.execPath` by absolute path too, so the hook does not
 * depend on `node` being on the hook's PATH either.
 *
 * The `[ -r … ]` guard is what keeps a MISSING entry from surfacing as node's
 * MODULE_NOT_FOUND stack and exit 1. The entry cannot log its own absence — it
 * is the file that is gone (an upgrade moved it, a package was removed) — so the
 * shell answers instead: one line on stderr and exit 0, because a hook host must
 * never see a failing session teardown. What is left is a recorded reason in the
 * host's hook log rather than a silent `h2a: not found`.
 */
export function hookCommandFor(event: string, entry: string | undefined): string {
  const tail = hookTail(event);
  if (entry === undefined) return `${hookWord} ${tail}`;
  const argv = `${shellQuote(process.execPath)} ${shellQuote(entry)} ${tail}`;
  const reason = shellQuote(`[h2a] enroll hook ignored: hook entry missing at ${entry}; reinstall the enroll hooks`);
  // `if` rather than `[ -r … ] && hook || echo`: with `&&`/`||` a hook that runs
  // and exits non-zero would also print the "missing" reason.
  return `if [ -r ${shellQuote(entry)} ]; then ${argv}; else echo ${reason} >&2; fi`;
}

/** The argument tail (`enroll --hook claude-end`) of an event's command. */
function hookTail(event: string): string {
  const tail = HOOK_TAILS[event];
  if (tail === undefined) throw new Error(`unknown hook event ${event}`);
  return tail;
}

/**
 * Whether a hook command is this event's enrol hook: the canonical PATH form,
 * the legacy `remote …` form, or an installed absolute form (this installer's
 * quoted argv, or the pre-quoting `<entry> enroll --hook claude-…` shape).
 * Matching on the tail (not on the whole string) is what makes the migration
 * idempotent across an entry path change or a quoting change. The tail is
 * CONTAINED, not necessarily final: the installed command wraps the tail in the
 * `if [ -r … ]` guard, so it ends with `>&2; fi`.
 */
function hookCommandMatches(event: string, command: string): boolean {
  if (command === hookCommandFor(event, undefined)) return true;
  if (command === LEGACY_HOOK_COMMANDS[event]) return true;
  return command.includes(hookTail(event)) && command !== hookTail(event);
}

export function defaultClaudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

export type InstallHooksResult = {
  settingsPath: string;
  changed: boolean;
  /** Hook events newly added by this run (empty when already installed). */
  installed: string[];
  /** Hook events whose legacy/de-duplicated command was normalised. */
  migrated: string[];
  backupPath?: string;
};

type HookCommand = {
  type?: string;
  command?: string;
  [key: string]: unknown;
};
type HookMatcher = {
  hooks?: HookCommand[];
  [key: string]: unknown;
};

/**
 * Idempotently merge the enroll hooks into Claude Code's settings.json.
 * Duplicate detection is by the enrol hook's SHAPE (PATH form, legacy `remote`
 * form, or an absolute entry this installer wrote), so re-running after the
 * entry path changed normalises instead of duplicating. Unrelated hooks are kept
 * verbatim. The pre-existing file is backed up to settings.json.bak.<epoch>
 * before the first modification. A corrupt settings file ABORTS (never
 * overwritten).
 *
 * `entry` defaults to `resolveHookEntryPath()`: the absolute script this process
 * runs from, so the installed hook never depends on the hook's PATH. When it
 * cannot be resolved — or when the supplied path is not one this installer may
 * hand to a shell — the historical `h2a …` command is kept and the reason is
 * reported through `warn` (never written to the session's stdout).
 */
export function installClaudeHooks(
  settingsPath: string = defaultClaudeSettingsPath(),
  options: { readonly entry?: string | undefined; readonly warn?: (line: string) => void } = {},
): InstallHooksResult {
  const resolved = "entry" in options ? options.entry : resolveHookEntryPath();
  const warn = options.warn;
  let entry = resolved;
  if (entry !== undefined && !hookEntryIsSafe(entry)) {
    warn?.(
      `[h2a] hook entry unsafe: ${JSON.stringify(entry)} is not an absolute script path `
      + "this installer may execute; keeping the PATH-based enrol command",
    );
    entry = undefined;
  }
  let settings: Record<string, unknown> = {};
  let existed = false;
  let raw: string | undefined;
  try {
    raw = readFileSync(settingsPath, "utf8");
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `cannot read ${settingsPath}: ${(error as Error).message}`,
      );
    }
  }
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `${settingsPath} is not valid JSON (${(error as Error).message}); fix it manually — refusing to overwrite`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${settingsPath} is not a JSON object; refusing to modify`);
    }
    settings = parsed as Record<string, unknown>;
  }

  const hooksRaw = settings.hooks ?? {};
  if (!hooksRaw || typeof hooksRaw !== "object" || Array.isArray(hooksRaw)) {
    throw new Error(
      `${settingsPath} has a non-object "hooks" field; refusing to modify`,
    );
  }
  const hooks = hooksRaw as Record<string, unknown>;

  if (entry === undefined && resolved === undefined) {
    warn?.(
      `[h2a] hook entry unresolved: process.argv[1] (${JSON.stringify(process.argv[1] ?? null)}) `
      + "is not a readable script; keeping the PATH-based enrol command, "
      + "which is NOT found from a hook whose PATH lacks the h2a bin directory",
    );
  }
  const installed: string[] = [];
  const migrated: string[] = [];
  for (const [event] of HOOK_COMMANDS) {
    const command = hookCommandFor(event, entry);
    const matchers: HookMatcher[] = Array.isArray(hooks[event])
      ? (hooks[event] as HookMatcher[])
      : [];
    const hasCanonical = matchers.some(
      (m) =>
        Array.isArray(m?.hooks) &&
        m.hooks.some((h) => typeof h?.command === "string" && hookCommandMatches(event, h.command)),
    );
    let canonicalKept = false;
    let normalised = false;
    const nextMatchers: HookMatcher[] = [];
    for (const matcher of matchers) {
      if (!Array.isArray(matcher?.hooks)) {
        nextMatchers.push(matcher);
        continue;
      }
      const nextHooks: HookCommand[] = [];
      for (const hook of matcher.hooks) {
        if (typeof hook?.command === "string" && hookCommandMatches(event, hook.command)) {
          // Keep ONE, normalised to the command this run would install: that is
          // what makes a re-run after an entry-path change rewrite in place
          // instead of adding a second hook.
          if (canonicalKept) {
            normalised = true;
            continue;
          }
          canonicalKept = true;
          if (hook.command !== command) normalised = true;
          nextHooks.push({ ...hook, command });
          continue;
        }
        nextHooks.push(hook);
      }
      if (nextHooks.length > 0) {
        const matcherChanged =
          nextHooks.length !== matcher.hooks.length ||
          nextHooks.some((hook, index) => hook !== matcher.hooks?.[index]);
        nextMatchers.push(
          matcherChanged ? { ...matcher, hooks: nextHooks } : matcher,
        );
      } else if (matcher.hooks.length === 0) {
        nextMatchers.push(matcher);
      } else {
        normalised = true;
      }
    }
    if (!canonicalKept) {
      nextMatchers.push({ hooks: [{ type: "command", command }] });
      installed.push(event);
    }
    if (normalised) migrated.push(event);
    hooks[event] = nextMatchers;
  }
  if (installed.length === 0 && migrated.length === 0) {
    return { settingsPath, changed: false, installed, migrated };
  }
  settings.hooks = hooks;

  let backupPath: string | undefined;
  if (existed) {
    backupPath = `${settingsPath}.bak.${Math.floor(Date.now() / 1000)}`;
    copyFileSync(settingsPath, backupPath);
  }
  mkdirSync(dirname(settingsPath), { recursive: true });
  const tmp = `${settingsPath}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", "utf8");
  renameSync(tmp, settingsPath);
  return {
    settingsPath,
    changed: true,
    installed,
    migrated,
    ...(backupPath !== undefined ? { backupPath } : {}),
  };
}
