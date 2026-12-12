import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  handleClaudeHook,
  hookCommandFor,
  installClaudeHooks,
  manualEnroll,
  resolveHookEntryPath,
  resolveJobForHook,
} from "./enroll.js";
import { enroll, loadRegistry, type RegistryEntry } from "./registry.js";

// Scratch dir inside the package (never /tmp); NEVER the real ~/.claude.
const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "enroll",
);

let scratch: string;
let regPath: string;
let settingsPath: string;

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "e-"));
  regPath = join(scratch, "registry.json");
  settingsPath = join(scratch, "settings.json");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const START_CMD = "h2a enroll --hook claude-start";
const END_CMD = "h2a enroll --hook claude-end";
const LEGACY_START_CMD = "remote enroll --hook claude-start";
const LEGACY_END_CMD = "remote enroll --hook claude-end";

type Settings = {
  hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
  [k: string]: unknown;
};

function readSettings(): Settings {
  return JSON.parse(readFileSync(settingsPath, "utf8"));
}

function countCommand(settings: Settings, event: string, command: string): number {
  return (settings.hooks?.[event] ?? []).reduce(
    (n, m) => n + (m.hooks ?? []).filter((h) => h.command === command).length,
    0,
  );
}


/** Unwrap the 3-state registry read (must be "ok" in these fixtures). */
function loadEntries(path: string): RegistryEntry[] {
  const read = loadRegistry(path);
  expect(read.state).toBe("ok");
  return read.state === "ok" ? read.entries : [];
}

/**
 * The installed entry, as an ABSOLUTE path: the hook runs from Claude Code's own
 * environment, whose PATH lacks `~/.local/bin`, which is how every SessionEnd
 * ended with `h2a: not found` and the enrolment was lost. No test below may
 * assert the bare `h2a` command shape.
 */
const ENTRY = "/opt/h2a/dist/index.js";
/**
 * The installed command for an entry: THIS interpreter and the entry, each
 * shell-quoted, followed by the event's literal argument tail. Only the two
 * paths are quoted — a path with a space or a metacharacter must never split
 * into two words or run a second command.
 */
const entryStart = hookCommandFor("SessionStart", ENTRY);
const entryEnd = hookCommandFor("SessionEnd", ENTRY);

describe("installClaudeHooks", () => {
  it("creates settings.json with both hooks when none exists (no backup)", () => {
    const result = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(result.changed).toBe(true);
    expect(result.installed.sort()).toEqual(["SessionEnd", "SessionStart"]);
    expect(result.backupPath).toBeUndefined();
    const settings = readSettings();
    expect(countCommand(settings, "SessionStart", entryStart)).toBe(1);
    expect(countCommand(settings, "SessionEnd", entryEnd)).toBe(1);
  });

  it("is idempotent: second run changes nothing, no duplicate, single backup", () => {
    // Pre-existing settings with user content + an unrelated SessionStart hook.
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: "opus",
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "echo user-hook" }] },
          ],
        },
      }),
      "utf8",
    );

    const first = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(first.changed).toBe(true);
    expect(first.backupPath).toBeTruthy();
    expect(existsSync(first.backupPath!)).toBe(true);
    // backup contains the PRE-modification content
    expect(JSON.parse(readFileSync(first.backupPath!, "utf8")).hooks.SessionStart).toHaveLength(1);

    const second = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(second.changed).toBe(false);
    expect(second.installed).toEqual([]);
    expect(second.migrated).toEqual([]);
    expect(second.backupPath).toBeUndefined();

    const settings = readSettings();
    // user hook untouched, ours present exactly once per event
    expect(countCommand(settings, "SessionStart", "echo user-hook")).toBe(1);
    expect(countCommand(settings, "SessionStart", entryStart)).toBe(1);
    expect(countCommand(settings, "SessionEnd", entryEnd)).toBe(1);
    expect(settings.model).toBe("opus");
    // exactly one backup was created across the two runs
    const backups = readdirSync(scratch).filter((f) => f.includes(".bak."));
    expect(backups).toHaveLength(1);
  });

  it("migrates legacy hooks to one canonical command and remains idempotent", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: "opus",
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: LEGACY_START_CMD }] },
            { hooks: [{ type: "command", command: START_CMD }] },
            { hooks: [{ type: "command", command: "echo user-hook" }] },
          ],
          SessionEnd: [
            {
              matcher: "startup",
              hooks: [
                { type: "command", command: LEGACY_END_CMD, timeout: 10 },
                { type: "command", command: LEGACY_END_CMD },
              ],
            },
          ],
        },
      }),
      "utf8",
    );

    const first = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(first.changed).toBe(true);
    expect(first.installed).toEqual([]);
    expect(first.migrated.sort()).toEqual(["SessionEnd", "SessionStart"]);
    expect(first.backupPath).toBeTruthy();

    const settings = readSettings();
    expect(countCommand(settings, "SessionStart", entryStart)).toBe(1);
    expect(countCommand(settings, "SessionEnd", entryEnd)).toBe(1);
    expect(countCommand(settings, "SessionStart", LEGACY_START_CMD)).toBe(0);
    expect(countCommand(settings, "SessionEnd", LEGACY_END_CMD)).toBe(0);
    expect(countCommand(settings, "SessionStart", "echo user-hook")).toBe(1);
    expect(settings.model).toBe("opus");

    const second = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(second).toEqual({
      settingsPath,
      changed: false,
      installed: [],
      migrated: [],
    });
    const backups = readdirSync(scratch).filter((f) => f.includes(".bak."));
    expect(backups).toHaveLength(1);
  });

  it("refuses to overwrite a corrupt settings file", () => {
    writeFileSync(settingsPath, "{broken", "utf8");
    expect(() => installClaudeHooks(settingsPath)).toThrow(/not valid JSON/);
    expect(readFileSync(settingsPath, "utf8")).toBe("{broken");
  });

  it("installs an absolute entry, never the bare PATH-resolved command", () => {
    installClaudeHooks(settingsPath);
    const settings = readSettings();
    const commands = ["SessionStart", "SessionEnd"].flatMap(
      (event) => (settings.hooks?.[event] ?? []).flatMap((m) => (m.hooks ?? []).map((h) => h.command)),
    );
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      // The interpreter and the entry are both absolute and quoted, behind the
      // `[ -r … ]` guard; the old unquoted `<entry> enroll …` would split on a
      // space in the path.
      expect(command).toContain(`then '${process.execPath}' '/`);
      expect(command).toContain("enroll --hook claude-");
      expect(command?.startsWith("h2a ")).toBe(false);
    }
  });

  it("rewrites a PATH-based hook in place when an entry is supplied, and stays idempotent", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: END_CMD }] }] } }),
      "utf8",
    );
    const first = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(first.changed).toBe(true);
    expect(first.migrated).toContain("SessionEnd");
    const settings = readSettings();
    expect(countCommand(settings, "SessionEnd", entryEnd)).toBe(1);
    expect(countCommand(settings, "SessionEnd", END_CMD)).toBe(0);
    expect(countCommand(settings, "SessionStart", entryStart)).toBe(1);

    const second = installClaudeHooks(settingsPath, { entry: ENTRY });
    expect(second.changed).toBe(false);
    expect(countCommand(readSettings(), "SessionEnd", entryEnd)).toBe(1);
  });

  it("normalises when the entry path MOVED instead of installing a second hook", () => {
    installClaudeHooks(settingsPath, { entry: "/old/place/index.js" });
    const moved = installClaudeHooks(settingsPath, { entry: "/new/place/index.js" });
    expect(moved.changed).toBe(true);
    expect(moved.installed).toEqual([]);
    const settings = readSettings();
    expect(countCommand(settings, "SessionEnd", hookCommandFor("SessionEnd", "/new/place/index.js"))).toBe(1);
    expect(countCommand(settings, "SessionEnd", hookCommandFor("SessionEnd", "/old/place/index.js"))).toBe(0);
  });

  it("fails silently with a logged reason when no entry can be resolved", () => {
    const reasons: string[] = [];
    const result = installClaudeHooks(settingsPath, {
      entry: undefined,
      warn: (line) => reasons.push(line),
    });
    expect(result.changed).toBe(true);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("entry unresolved");
    // The historical PATH command is the documented fallback, not a crash.
    expect(countCommand(readSettings(), "SessionEnd", END_CMD)).toBe(1);
  });
});

describe("resolveHookEntryPath", () => {
  it("returns the absolute script this process runs from", () => {
    const resolved = resolveHookEntryPath(join(scratch, "index.js"));
    expect(resolved).toBeUndefined(); // not created: no file, no hook
    writeFileSync(join(scratch, "index.js"), "// entry\n", "utf8");
    expect(resolveHookEntryPath(join(scratch, "index.js"))).toBe(join(scratch, "index.js"));
    expect(resolveHookEntryPath(join(scratch, "index.js"))?.startsWith("/")).toBe(true);
  });

  it("refuses a non-file and an empty argv slot", () => {
    mkdirSync(join(scratch, "adir"), { recursive: true });
    expect(resolveHookEntryPath(join(scratch, "adir"))).toBeUndefined();
    // An explicit `undefined` selects the default (this process's own entry);
    // an EMPTY value is the "nothing to resolve" input.
    expect(resolveHookEntryPath("")).toBeUndefined();
  });

  it("keeps the hook's argument tail when an entry is substituted", () => {
    const command = hookCommandFor("SessionEnd", "/abs/index.js");
    expect(command).toContain(`'${process.execPath}' '/abs/index.js' enroll --hook claude-end`);
    expect(command).toContain("[ -r '/abs/index.js' ]");
    expect(hookCommandFor("SessionStart", undefined)).toBe(START_CMD);
  });
});

describe("handleClaudeHook", () => {
  const payload = JSON.stringify({
    session_id: "abc-123",
    cwd: "/home/u/src/projA",
    transcript_path: "/home/u/.claude/projects/x/abc-123.jsonl",
  });

  it("claude-start enrolls a local claude session with convId = session_id", () => {
    expect(handleClaudeHook("claude-start", payload, regPath, { env: { H2A_SESSION_CLASS: "human" } })).toEqual({ ok: true });
    const entries = loadEntries(regPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "abc-123",
      tool: "claude",
      kind: "local",
      cwd: "/home/u/src/projA",
      convId: "abc-123",
      source: "hook",
    });
    expect(entries[0]!.endedAt).toBeUndefined();
  });

  it("claude-end marks the session ended (enrolling it first if unknown)", () => {
    handleClaudeHook("claude-start", payload, regPath, { env: { H2A_SESSION_CLASS: "human" } });
    expect(handleClaudeHook("claude-end", payload, regPath, { env: { H2A_SESSION_CLASS: "human" } })).toEqual({ ok: true });
    expect(loadEntries(regPath)[0]!.endedAt).toBeTruthy();

    const other = JSON.stringify({ session_id: "never-started", cwd: "/y" });
    expect(handleClaudeHook("claude-end", other, regPath, { env: { H2A_SESSION_CLASS: "human" } })).toEqual({ ok: true });
    const entry = loadEntries(regPath).find((e) => e.id === "never-started");
    expect(entry?.endedAt).toBeTruthy();
  });

  it("never throws: bad JSON, missing session_id, unknown hook -> ok:false", () => {
    expect(handleClaudeHook("claude-start", "not json", regPath).ok).toBe(false);
    expect(handleClaudeHook("claude-start", "{}", regPath).ok).toBe(false);
    expect(handleClaudeHook("claude-oops", payload, regPath).ok).toBe(false);
    expect(loadEntries(regPath)).toEqual([]);
  });
});

describe("handleClaudeHook — P3 job.done on claude-end for a delegated job", () => {
  const jobPayload = JSON.stringify({ session_id: "claude-job1", cwd: "/work" });

  it("advances the job to done and emits a job.done callback (emit injected)", () => {
    // Enroll a role:"job" entry directly into the scratch registry.
    enroll(
      {
        id: "claude-job1",
        tool: "claude",
        kind: "local-tmux",
        cwd: "/work",
        source: "run",
        sessionClass: "background",
        role: "job",
        jobState: "running",
        callbackTo: "claude:parent:1",
        task: "do X",
      },
      regPath,
    );
    const emitted: RegistryEntry[] = [];
    const r = handleClaudeHook("claude-end", jobPayload, regPath, {
      env: { REMOTE_JOB_ID: "claude-job1" },
      emit: (job) => {
        emitted.push(job);
        return { emitted: true, path: "/scratch/x.json", written: true, to: job.callbackTo! };
      },
    });
    expect(r.ok).toBe(true);
    expect(r.callback).toEqual({
      emitted: true,
      path: "/scratch/x.json",
      written: true,
      to: "claude:parent:1",
    });
    // job advanced to done in the registry
    const entry = loadEntries(regPath).find((e) => e.id === "claude-job1");
    expect(entry?.jobState).toBe("done");
    expect(entry?.endedAt).toBeTruthy();
    // the emit saw the advanced (done) entry
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.jobState).toBe("done");
  });

  it("STILL exits ok even if the emit throws (callback failure never breaks the hook)", () => {
    enroll(
      {
        id: "claude-job2",
        tool: "claude",
        kind: "local-tmux",
        cwd: "/work",
        source: "run",
        sessionClass: "background",
        role: "job",
        jobState: "running",
        callbackTo: "p",
      },
      regPath,
    );
    const r = handleClaudeHook(
      "claude-end",
      JSON.stringify({ session_id: "claude-job2", cwd: "/work" }),
      regPath,
      {
        env: { REMOTE_JOB_ID: "claude-job2" },
        emit: () => {
          throw new Error("boom");
        },
      },
    );
    expect(r.ok).toBe(true);
    expect(r.callback?.emitted).toBe(false);
    expect(loadEntries(regPath).find((e) => e.id === "claude-job2")?.jobState).toBe(
      "done",
    );
  });

  it("a non-job session end is untouched (no callback field)", () => {
    enroll(
      { id: "plain-1", tool: "claude", kind: "local", cwd: "/work", source: "hook", sessionClass: "background" },
      regPath,
    );
    const r = handleClaudeHook(
      "claude-end",
      JSON.stringify({ session_id: "plain-1", cwd: "/work" }),
      regPath,
    );
    expect(r).toEqual({ ok: true });
  });
});

describe("H1 — job resolved by REMOTE_JOB_ID / convId, not session_id slug", () => {
  // A delegated interactive job lives under its SLUG; the SessionEnd hook only
  // sees claude's conversation uuid. Without the env/convId link the job would
  // never complete. These cover the fix end-to-end.
  const enrollJob = (id: string) =>
    enroll(
      {
        id,
        tool: "claude",
        kind: "local-tmux",
        cwd: "/work",
        source: "run",
        sessionClass: "background",
        role: "job",
        jobState: "running",
        callbackTo: "claude:parent:1",
      },
      regPath,
    );

  it("resolveJobForHook prefers REMOTE_JOB_ID, then convId, then id", () => {
    const job: RegistryEntry = {
      id: "job-slug",
      tool: "claude",
      kind: "local-tmux",
      cwd: "/w",
      source: "run",
      role: "job",
      jobState: "running",
      convId: "uuid-xyz",
      enrolledAt: "x",
      lastSeenAt: "x",
    };
    // by env
    expect(resolveJobForHook([job], "irrelevant", "job-slug")?.id).toBe("job-slug");
    // by convId link
    expect(resolveJobForHook([job], "uuid-xyz", undefined)?.id).toBe("job-slug");
    // no match
    expect(resolveJobForHook([job], "nope", "other")).toBeUndefined();
  });

  it("claude-start LINKS the conversation uuid onto the job (convId) via REMOTE_JOB_ID", () => {
    enrollJob("job-A");
    const r = handleClaudeHook(
      "claude-start",
      JSON.stringify({ session_id: "conv-uuid-A", cwd: "/work" }),
      regPath,
      { env: { REMOTE_JOB_ID: "job-A" } },
    );
    expect(r).toEqual({ ok: true, jobId: "job-A" });
    const job = loadEntries(regPath).find((e) => e.id === "job-A");
    expect(job?.convId).toBe("conv-uuid-A");
    // It did NOT create a stray entry keyed by the uuid.
    expect(loadEntries(regPath).some((e) => e.id === "conv-uuid-A")).toBe(false);
  });

  it("claude-end completes the job via REMOTE_JOB_ID even when session_id != slug", () => {
    enrollJob("job-B");
    const r = handleClaudeHook(
      "claude-end",
      JSON.stringify({ session_id: "conv-uuid-B", cwd: "/work" }),
      regPath,
      {
        env: { REMOTE_JOB_ID: "job-B" },
        emit: (job) => ({
          emitted: true,
          path: "/x.json",
          written: true,
          to: job.callbackTo!,
        }),
      },
    );
    expect(r.ok).toBe(true);
    expect(r.jobId).toBe("job-B");
    expect(loadEntries(regPath).find((e) => e.id === "job-B")?.jobState).toBe(
      "done",
    );
  });

  it("claude-end completes the job via the convId link when the env is gone", () => {
    enrollJob("job-C");
    // SessionStart linked the uuid; SessionEnd arrives WITHOUT REMOTE_JOB_ID.
    handleClaudeHook(
      "claude-start",
      JSON.stringify({ session_id: "conv-uuid-C", cwd: "/work" }),
      regPath,
      { env: { REMOTE_JOB_ID: "job-C" } },
    );
    const r = handleClaudeHook(
      "claude-end",
      JSON.stringify({ session_id: "conv-uuid-C", cwd: "/work" }),
      regPath,
      {
        // The delegated job id can be scrubbed before SessionEnd, but the
        // managed-launch class remains stamped on the h2a session.
        env: { H2A_SESSION_CLASS: "background" },
        emit: () => ({ emitted: false, reason: "no-parent" }),
      },
    );
    expect(r.jobId).toBe("job-C");
    expect(loadEntries(regPath).find((e) => e.id === "job-C")?.jobState).toBe(
      "done",
    );
  });

  it("claude-start with REMOTE_JOB_ID but no such job enrolls a plain session", () => {
    const r = handleClaudeHook(
      "claude-start",
      JSON.stringify({ session_id: "lone-uuid", cwd: "/work" }),
      regPath,
      { env: { REMOTE_JOB_ID: "ghost-job" } },
    );
    expect(r).toEqual({ ok: true });
    const e = loadEntries(regPath).find((x) => x.id === "lone-uuid");
    expect(e?.role).toBeUndefined();
    expect(e?.convId).toBe("lone-uuid");
  });
});

describe("manualEnroll", () => {
  it("enrolls a local entry keyed by --conv with pid for liveness", () => {
    const result = manualEnroll(
      { tool: "codex", cwd: "/home/u/src/projB", conv: "roll-7", pid: "4242", label: "projB" },
      regPath,
    );
    expect(result.ok).toBe(true);
    expect(loadEntries(regPath)[0]).toMatchObject({
      id: "roll-7",
      tool: "codex",
      kind: "local",
      cwd: "/home/u/src/projB",
      convId: "roll-7",
      pid: 4242,
      label: "projB",
      source: "run",
    });
  });

  it("rejects unknown tools and bad pids", () => {
    expect(manualEnroll({ tool: "vim" }, regPath).ok).toBe(false);
    expect(manualEnroll({ tool: "claude", pid: "abc" }, regPath).ok).toBe(false);
    expect(loadEntries(regPath)).toEqual([]);
  });

  it("enrolls a muse session like codex (run/manual path, no hooks)", () => {
    const result = manualEnroll(
      { tool: "muse", cwd: "/home/u/src/projM", conv: "muse-1", label: "projM" },
      regPath,
    );
    expect(result.ok).toBe(true);
    expect(loadEntries(regPath)[0]).toMatchObject({
      id: "muse-1",
      tool: "muse",
      source: "run",
    });
  });
});

// ---------------------------------------------------------------------------
// The installed hook must RUN from Claude Code's environment.
//
// Field incident: every SessionEnd printed `h2a: not found`. Claude Code runs a
// hook from a restricted environment whose PATH lacks `~/.local/bin`, so a
// command that relies on PATH (and even a shim named `h2a` there) is not found,
// the shell answers 127, and the enrolment is silently lost. The entry must be
// the ABSOLUTE script this process runs, executed by THIS interpreter, quoted
// for the shell, and refusing anything outside a safe absolute list.
// ---------------------------------------------------------------------------


describe("hook entry resolution and command quoting", () => {
  it("does NOT reject an installed command merely named h2a: it resolves the real file", () => {
    const binDir = join(scratch, "bin");
    mkdirSync(binDir, { recursive: true });
    // The real install: ~/.local/bin/h2a -> ../lib/node_modules/@sentropic/h2a-cli/dist/index.js
    const target = join(scratch, "index.js");
    writeFileSync(target, "// entry\n", "utf8");
    const shim = join(binDir, "h2a");
    writeFileSync(shim, "#!/bin/sh\nexec node '" + target + "' \"$@\"\n", "utf8");
    const resolved = resolveHookEntryPath(shim);
    expect(resolved).toBeDefined();
    expect(resolved).toBe(realpathSync(shim));
    expect(resolved?.endsWith("index.js") || resolved?.endsWith("h2a")).toBe(true);
  });

  it("executes the entry with THIS interpreter, as a shell-quoted absolute argv", () => {
    const command = hookCommandFor("SessionEnd", "/opt/h2a dir/dist/index.js");
    // The entry is guarded, then run by THIS interpreter on a quoted absolute argv.
    expect(command).toContain("[ -r '/opt/h2a dir/dist/index.js' ]");
    expect(command).toContain(`'${process.execPath}' '/opt/h2a dir/dist/index.js' enroll --hook claude-end`);
    // No bare `h2a` and no unquoted path a space would split.
    expect(command.includes(" h2a ")).toBe(false);
  });

  it("refuses an entry outside the safe list instead of shell-interpolating it", () => {
    const reasons: string[] = [];
    installClaudeHooks(settingsPath, { entry: "/opt/h2a/bin;rm -rf /", warn: (line) => reasons.push(line) });
    const settings = readSettings();
    const command = (settings.hooks?.SessionEnd ?? []).flatMap((m) => (m.hooks ?? []).map((h) => h.command))[0];
    expect(command).not.toContain("rm -rf");
    expect(reasons.some((line) => line.includes("unsafe"))).toBe(true);
  });

  it("a missing entry exits 0 with a logged reason, never 127 (empty PATH)", () => {
    const entry = join(scratch, "gone", "index.js");
    const command = hookCommandFor("SessionEnd", entry);
    const run = spawnSync(command, {
      shell: true,
      input: JSON.stringify({ session_id: "abc", cwd: "/home/u/src/projA" }),
      env: { PATH: "", HOME: scratch, REMOTE_CLI_CONFIG_HOME: join(scratch, "home") },
      encoding: "utf8"
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("hook entry missing");
    expect(run.status).not.toBe(127);
  });

  it("the resolved entry actually enrols through the hook with an EMPTY PATH", () => {
    const home = join(scratch, "home");
    mkdirSync(home, { recursive: true });
    const settings = join(scratch, "settings.json");
    // The REAL built entry, not this test file: node cannot execute a `.ts` path.
    const result = installClaudeHooks(settings, { entry: join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js") });
    expect(result.changed).toBe(true);
    const written = JSON.parse(readFileSync(settings, "utf8")) as Settings;
    const command = (written.hooks?.SessionEnd ?? []).flatMap((m) => (m.hooks ?? []).map((h) => h.command))[0];
    expect(command).toBeDefined();
    // No PATH at all: only an absolute argv run by an absolute interpreter works.
    const run = spawnSync(command!, {
      shell: true,
      input: JSON.stringify({ session_id: "abc-123", cwd: "/home/u/src/projA" }),
      env: { PATH: "", HOME: home, REMOTE_CLI_CONFIG_HOME: home, H2A_SESSION_CLASS: "human" },
      encoding: "utf8"
    });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain("not found");
    const registry = join(home, ".config", "sentropic", "remote-cli", "registry.json");
    const canonical = join(home, ".config", "sentropic", "h2a", "registry.json");
    const file = existsSync(canonical) ? canonical : registry;
    expect(readFileSync(file, "utf8")).toContain("abc-123");
  });
});
