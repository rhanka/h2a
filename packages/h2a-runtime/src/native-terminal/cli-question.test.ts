import { beforeAll, describe, expect, it } from "vitest";

import {
  CliQuestionWatcher,
  detectCliQuestion,
  type CliQuestionReader,
  type CliQuestionSessionInput,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";

beforeAll(async () => {
  await loadHeadlessTerminal();
});

// Synthetic screens only: every text below is made up for the tests.

/** Claude Code AskUserQuestion, as drawn at the bottom of the screen. */
const CLAUDE_ASK = `● Background command "run the checkpoint" completed (exit code 0)

● Bash(make check)
  ⎿  ok
     Allowed by auto mode
────────────────────────────────────────────────────────────────────────
←  ☐ Scope  ☐ Budget  ✔ Submit  →

The sample split holds only 12 files. The wiring test power is unknown.
Which way do we go?

❯ 1. Accept the risk (Recommended)
     Keep the current split and check after the pilot.
  2. Widen the split
     Add two repositories to the split before the next lot.
  3. Type something.
────────────────────────────────────────────────────────────────────────
  4. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel`;

/** Claude Code permission prompt for a shell command. */
const CLAUDE_PERMISSION = `● Bash(npm run test:unit)
╭──────────────────────────────────────────────────────────────────────╮
│ Bash command                                                         │
│                                                                      │
│   npm run test:unit                                                  │
│   Run the unit tests                                                 │
│                                                                      │
│ Do you want to proceed?                                              │
│ ❯ 1. Yes                                                             │
│   2. Yes, and don't ask again for npm run commands in /work/demo     │
│   3. No, and tell Claude what to do differently (esc)                │
╰──────────────────────────────────────────────────────────────────────╯`;

/** Claude Code idle: an answered list above an active composer. */
const CLAUDE_IDLE_LIST = `● Here is the plan:
  1. Write the parser
  2. Add the tests
  3. Wire the command

╭──────────────────────────────────────────────────────────────────────╮
│ >                                                                    │
╰──────────────────────────────────────────────────────────────────────╯
  ? for shortcuts                                        ⏵⏵ auto mode on`;

/** Claude Code working: options in the transcript, spinner at the bottom. */
const CLAUDE_WORKING = `● User answered: Accept the risk
  1. Accept the risk
  2. Widen the split

✻ Brewing… (12s · esc to interrupt)`;

const CODEX_APPROVAL = `• Running cargo test

  Would you like to run the following command?

  Reason: run the test suite before the commit

  $ cargo test --workspace

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for this command (a)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel`;

const CODEX_COMPOSER = `• Ran cargo test
  └ test result: ok. 42 passed

› Ask Codex to do anything

  gpt-5 high · ~/work/demo`;

const GEMINI_CONFIRM = `╭──────────────────────────────────────────────────────────────╮
│ ?  Shell npm test                                            │
│                                                              │
│ Allow execution of: 'npm'?                                   │
│                                                              │
│ ● 1. Allow once                                              │
│   2. Allow for this session                                  │
│   3. No, suggest changes (esc)                               │
╰──────────────────────────────────────────────────────────────╯`;

const AGY_CONFIRM = ` Antigravity wants to run a command
   npm run build

 Run this command?
 > 1. Allow once
   2. Allow always
   3. Deny
 enter Confirm · esc Cancel`;

const MUSE_CONFIRM = ` Muse wants to edit src/app.ts

 Do you want to make this edit to src/app.ts?
 ❯ 1. Yes
   2. Yes, always for this session
   3. No, tell Muse what to change (esc)`;

const MUSE_COMPOSER = ` Edited src/app.ts

 ❯
 muse 1.3 · ~/work/demo`;

const OTP_PROMPT = `$ npm publish --access public
npm notice Publishing to https://registry.example/ with tag latest
This operation requires a one-time password.
Enter OTP:`;

const CODEX_TRUST = `> You are in /work/demo

  Do you trust the contents of this directory? Working with untrusted contents
  comes with higher risk of prompt injection.

› 1. Yes, continue
  2. No, quit

  Press enter to continue`;

describe("inc5-6 — CLI question detection on the current screen", () => {
  it("Claude Code: detects AskUserQuestion with its question text", () => {
    const q = detectCliQuestion(CLAUDE_ASK, "claude");
    expect(q).toMatchObject({ cli: "claude", kind: "question" });
    expect(q?.text).toContain("Which way do we go?");
    expect(q?.text).not.toContain("☐");
  });

  it("Claude Code: AskUserQuestion is recognised without a known profile", () => {
    expect(detectCliQuestion(CLAUDE_ASK)).toMatchObject({ cli: "claude", kind: "question" });
  });

  it("Claude Code: detects a permission prompt", () => {
    const q = detectCliQuestion(CLAUDE_PERMISSION, "claude");
    expect(q).toMatchObject({ cli: "claude", kind: "permission" });
    expect(q?.text).toContain("Do you want to proceed?");
  });

  it("Claude Code: a numbered list above the composer is not a question", () => {
    expect(detectCliQuestion(CLAUDE_IDLE_LIST, "claude")).toBeUndefined();
  });

  it("Claude Code: an answered question while the agent works again is not a question", () => {
    expect(detectCliQuestion(CLAUDE_WORKING, "claude")).toBeUndefined();
  });

  it("Codex: detects the command approval", () => {
    const q = detectCliQuestion(CODEX_APPROVAL, "codex");
    expect(q).toMatchObject({ cli: "codex", kind: "permission" });
    expect(q?.text).toContain("Would you like to run the following command?");
    expect(detectCliQuestion(CODEX_APPROVAL)?.cli).toBe("codex");
  });

  it("Codex: the composer is not a question; the trust screen is", () => {
    expect(detectCliQuestion(CODEX_COMPOSER, "codex")).toBeUndefined();
    expect(detectCliQuestion(CODEX_TRUST, "codex")).toMatchObject({ cli: "codex" });
  });

  it("Gemini: detects the tool confirmation", () => {
    const q = detectCliQuestion(GEMINI_CONFIRM, "gemini");
    expect(q).toMatchObject({ cli: "gemini", kind: "permission" });
    expect(q?.text).toContain("Allow execution of");
    expect(detectCliQuestion(GEMINI_CONFIRM)?.cli).toBe("gemini");
  });

  it("agy: detects the command confirmation", () => {
    const q = detectCliQuestion(AGY_CONFIRM, "agy");
    expect(q).toMatchObject({ cli: "agy", kind: "permission" });
    expect(q?.text).toContain("Run this command?");
  });

  it("Muse: detects the edit confirmation, not the composer", () => {
    const q = detectCliQuestion(MUSE_CONFIRM, "muse");
    expect(q).toMatchObject({ cli: "muse", kind: "permission" });
    expect(q?.text).toContain("Do you want to make this edit");
    expect(detectCliQuestion(MUSE_COMPOSER, "muse")).toBeUndefined();
  });

  it("human action: a one-time code prompt (2FA) is detected", () => {
    const q = detectCliQuestion(OTP_PROMPT);
    expect(q).toMatchObject({ kind: "human-action" });
    expect(q?.text).toBe("Enter OTP:");
  });

  it("an empty or plain screen is not a question", () => {
    expect(detectCliQuestion("")).toBeUndefined();
    expect(detectCliQuestion("$ ls\nREADME.md  src\n$ ")).toBeUndefined();
  });
});

/** A fake host session: output chunks, read only, write would throw. */
class FakeSession {
  chunks: Array<{ seq: number; data: string }> = [];
  incarnation = "inc-1";
  reads: Array<{ id: string; afterSeq: number }> = [];
  push(data: string): void {
    this.chunks.push({ seq: this.chunks.length + 1, data });
  }
  get latestSeq(): number {
    return this.chunks.length;
  }
  input(id: string, cols = 100, rows = 30): CliQuestionSessionInput {
    return {
      id,
      incarnation: this.incarnation,
      latestSeq: this.latestSeq,
      status: "running",
      cols,
      rows,
      profile: "claude",
    };
  }
  reader(): CliQuestionReader {
    return async (id, afterSeq) => {
      this.reads.push({ id, afterSeq });
      return {
        incarnation: this.incarnation,
        latestSeq: this.latestSeq,
        chunks: this.chunks.filter((c) => c.seq > afterSeq),
      };
    };
  }
}

/** Ink-like frame: erase the previous frame, then draw the new one. */
function frame(text: string, previousLines: number): string {
  const erase = previousLines > 0 ? `\x1b[2K\x1b[1A`.repeat(previousLines) + "\x1b[2K\x1b[G" : "";
  return `${erase}${text.replace(/\n/g, "\r\n")}`;
}

describe("inc5-6 — CliQuestionWatcher reads the rebuilt screen, bounded and read only", () => {
  it("flags the question drawn by redraw frames, then lifts it once the screen changes", async () => {
    const s = new FakeSession();
    const watcher = new CliQuestionWatcher();
    s.push("● Working on the task\r\n");
    s.push(frame("✻ Brewing… (3s · esc to interrupt)", 0));
    let found = await watcher.poll([s.input("h2a-demo")], s.reader());
    expect(found.size).toBe(0);

    s.push(frame(CLAUDE_ASK, 1));
    found = await watcher.poll([s.input("h2a-demo")], s.reader());
    expect(found.get("h2a-demo")).toMatchObject({ cli: "claude", kind: "question" });

    // No new output: no read at all, same result.
    const readsBefore = s.reads.length;
    found = await watcher.poll([s.input("h2a-demo")], s.reader());
    expect(s.reads.length).toBe(readsBefore);
    expect(found.get("h2a-demo")?.kind).toBe("question");

    // Answered: the dynamic region is redrawn without the question.
    s.push(frame("● User answered: Accept the risk\n\n✻ Brewing… (1s · esc to interrupt)", CLAUDE_ASK.split("\n").length - 1));
    found = await watcher.poll([s.input("h2a-demo")], s.reader());
    expect(found.has("h2a-demo")).toBe(false);
    watcher.dispose();
  });

  it("reads only the chunks after the last seen sequence, and at most the bounded tail", async () => {
    const s = new FakeSession();
    const watcher = new CliQuestionWatcher({ maxChunks: 16 });
    for (let i = 0; i < 200; i += 1) s.push(`line ${i}\r\n`);
    await watcher.poll([s.input("h2a-a")], s.reader());
    expect(s.reads.at(-1)).toEqual({ id: "h2a-a", afterSeq: 200 - 16 });
    s.push("one more\r\n");
    await watcher.poll([s.input("h2a-a")], s.reader());
    expect(s.reads.at(-1)).toEqual({ id: "h2a-a", afterSeq: 200 });
    expect(watcher.stats().chunks).toBe(17);
    watcher.dispose();
  });

  it("a new incarnation starts from a fresh screen; a stopped session is dropped", async () => {
    const s = new FakeSession();
    const watcher = new CliQuestionWatcher();
    s.push(CLAUDE_ASK.replace(/\n/g, "\r\n"));
    expect((await watcher.poll([s.input("h2a-b")], s.reader())).size).toBe(1);
    s.incarnation = "inc-2";
    s.chunks = [];
    s.push("$ \r\n");
    expect((await watcher.poll([s.input("h2a-b")], s.reader())).size).toBe(0);
    const stopped = { ...s.input("h2a-b"), status: "exited" as const };
    expect((await watcher.poll([stopped], s.reader())).size).toBe(0);
    watcher.dispose();
  });

  it("a host that does not answer costs one bounded wait and keeps the last result", async () => {
    const s = new FakeSession();
    const watcher = new CliQuestionWatcher({ readTimeoutMs: 50 });
    s.push(CLAUDE_ASK.replace(/\n/g, "\r\n"));
    expect((await watcher.poll([s.input("h2a-c")], s.reader())).size).toBe(1);
    s.push("x");
    const hung: CliQuestionReader = () => new Promise<never>(() => {});
    const started = Date.now();
    const found = await watcher.poll([s.input("h2a-c")], hung);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(found.get("h2a-c")?.kind).toBe("question");
    watcher.dispose();
  });
});

describe("I0b — Claude account-mismatch menu is human action", () => {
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

  it("surfaces the menu as human-action with its code, without any account label", () => {
    const q = detectCliQuestion(ACCOUNT_SCREEN, "claude");
    expect(q).toMatchObject({ cli: "claude", kind: "human-action", code: "cli-account-mismatch" });
    expect(q?.text).not.toContain("ops@example.invalid");
  });
});
