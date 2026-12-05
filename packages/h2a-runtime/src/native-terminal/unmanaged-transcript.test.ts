import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptHandleV1, TranscriptPageV1 } from "../transcript/index.js";
import { localClaudeChildren } from "./right-panel-snapshot.js";
import {
  claudeSubagentEvidence, localTranscriptPort, registeredTranscriptTarget, UnmanagedTranscript, transcriptText,
} from "./unmanaged-transcript.js";
import { agentCliOfArgv } from "./unmanaged-sessions.js";

const started = Date.UTC(2026, 1, 5, 12);
const timestamp = new Date(started + 1_500).toISOString();
const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function jsonl(...records: unknown[]): string {
  return records.map((record) => JSON.stringify(record) + "\n").join("");
}

function fixture(tool: string, args: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "pane-transcript-"));
  cleanup.push(home);
  const proc = join(home, "proc");
  const cwd = join(home, "src", "orchard");
  const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
  const pid = 824;
  const base = join(proc, String(pid));
  const row = { id: "unmanaged:824", startTimeTicks: 100, pid, tool, cwd };
  mkdirSync(cwd, { recursive: true });
  write(join(proc, "stat"), `btime ${started / 1000 - 1}\n`);
  const stat = (ticks: number) => write(join(base, "stat"), `824 (fixture agent) S ${"0 ".repeat(18)}${ticks}\n`);
  stat(100);
  symlinkSync(cwd, join(base, "cwd"));
  write(join(base, "cmdline"), [tool, ...args, ""].join("\0"));
  const reader = new UnmanagedTranscript({ process: row }, { home, proc });
  return { home, cwd, slug, row, base, proc, stat, reader };
}

describe("unmanaged transcript sources", () => {
  it.each(["codex", "claude", "muse", "agy", "vibe"])("binds %s to its cwd and start and reads new records", (tool) => {
    const { home, cwd, slug, reader } = fixture(tool);
    const code = (role: string, text: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "output_text", text }] } });
    const muse = (text: string) => ({ payload_type: "runtime.session", payload: { event: { kind: "assistant_message_committed", text } } });
    const cases: Record<string, { path: string; header: unknown[]; newest: unknown; toolCall: unknown; later: unknown }> = {
      codex: {
        path: join(home, ".codex/sessions/2026/02/05/rollout-orchard.jsonl"),
        header: [{ type: "session_meta", payload: { id: "orchard", cwd, timestamp } }, code("user", "Check the orchard")],
        newest: code("assistant", "Orchard checked"),
        toolCall: { type: "response_item", payload: { type: "function_call", name: "inspect", arguments: "private tool argument" } },
        later: code("assistant", "Water due"),
      },
      claude: {
        path: join(home, ".claude/projects", slug, "orchard.jsonl"),
        header: [{ type: "user", sessionId: "orchard", cwd, timestamp, message: { role: "user", content: "Check the orchard" } }],
        newest: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Orchard checked" }] } },
        toolCall: { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "inspect", input: "private tool argument" }] } },
        later: { type: "assistant", message: { role: "assistant", content: "Water due" } },
      },
      muse: {
        path: join(home, ".local/share/muse/sessions/2026/02/05/orchard/session.jsonl"),
        header: [
          { retained_frame: "session_permission_transaction", children: [] },
          { payload_type: "runtime.session.metadata", stream: { id: "orchard" }, recorded_at: Date.parse(timestamp) * 1_000, payload: { record: { workspace_root: cwd } } },
          { payload_type: "runtime.user_intent.accepted", payload: { model_messages: [{ content: [{ kind: "text", text: "Check the orchard" }] }] } },
        ],
        newest: muse("Orchard checked"),
        toolCall: { payload_type: "runtime.session", payload: { event: { kind: "tool_call_started", name: "inspect", args: "private tool argument" } } },
        later: muse("Water due"),
      },
      agy: {
        path: join(home, ".gemini/tmp/grove/chats/session-orchard.jsonl"),
        header: [{ sessionId: "orchard", projectHash: "grove", startTime: timestamp }, { type: "user", content: "Check the orchard" }],
        newest: { type: "gemini", content: "Orchard checked" },
        toolCall: { type: "toolCall", name: "inspect", args: "private tool argument" },
        later: { type: "gemini", content: "Water due" },
      },
      vibe: {
        path: join(home, ".vibe/logs/session/session-orchard/messages.jsonl"),
        header: [{ role: "user", content: "Check the orchard" }],
        newest: { role: "assistant", content: "Orchard checked" },
        toolCall: { role: "assistant", tool_calls: [{ function: { name: "inspect", arguments: "private tool argument" } }] },
        later: { role: "assistant", content: "Water due" },
      },
    };
    const data = cases[tool]!;
    if (tool === "vibe") write(join(dirname(data.path), "meta.json"),
      JSON.stringify({ session_id: "orchard", start_time: timestamp, environment: { working_directory: cwd } }));
    if (tool === "agy") write(join(home, ".gemini/tmp/grove/.project_root"), cwd);
    write(data.path, jsonl(...data.header, data.toolCall, data.newest));
    const initial = reader.refresh(1_000);
    expect(initial.messages[0]).toBe("Assistant · Orchard checked");
    expect(initial.messages.at(-1)).toBe("User · Check the orchard");
    expect(initial.messages.some((entry) => entry.includes("Tool · inspect"))).toBe(true);
    // A provider with a neutral reader shows the main argument of a call, scrubbed and cut.
    expect(initial.messages.join("\n").includes("private tool argument")).toBe(tool === "claude" || tool === "codex");
    expect(reader.turns.at(-1)).toMatchObject({ role: "assistant", text: "Orchard checked" });
    expect(reader.refresh(1_100).messages).toBe(initial.messages);
    const later = JSON.stringify(data.later);
    appendFileSync(data.path, later.slice(0, -2));
    expect(reader.refresh(1_200).messages).toEqual(initial.messages);
    appendFileSync(data.path, later.slice(-2) + "\n");
    expect(reader.refresh(1_300).messages[0]).toBe("Assistant · Water due");
  });

  it("only opens a Claude child transcript with the exact parent ID, agent ID and cwd", () => {
    const { cwd, home, slug } = fixture("claude");
    const path = join(home, ".claude/projects", slug, "parent-a/subagents/agent-child-a.jsonl");
    const reader = new UnmanagedTranscript({ tool: "claude", cwd, conversationId: "child-a", parentConversationId: "parent-a" }, { home });
    write(path, jsonl({ agentId: "child-a", sessionId: "parent-b", cwd, type: "user", message: { content: "Different session" } }));
    expect(reader.refresh(0).messages).toEqual([]);
    write(path, jsonl({ agentId: "child-a", sessionId: "parent-a", cwd, type: "user", message: { content: "Inspect draft" } }));
    expect(reader.refresh(1_000).messages).toEqual(["User · Inspect draft"]);
    expect(claudeSubagentEvidence(cwd, "parent-a", undefined, { home }).map((child) => child.target)).toEqual([
      { tool: "claude", cwd, parentConversationId: "parent-a", conversationId: "child-a" },
    ]);
  });

  it("names Claude subagent rows from their meta file and keeps the live one ahead of the cap", () => {
    const { cwd, home, slug } = fixture("claude");
    const dir = join(home, ".claude/projects", slug, "parent-a/subagents");
    const child = (id: string, ageMs: number, meta?: object) => {
      write(join(dir, `agent-${id}.jsonl`), "");
      utimesSync(join(dir, `agent-${id}.jsonl`), new Date(started - ageMs), new Date(started - ageMs));
      if (meta) write(join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
    };
    for (let index = 0; index < 70; index += 1) child(`closed${index}`, 3_600_000 + index * 1_000);
    child("zz-live", 60_000, { agentType: "Explore", description: "Map the\u001borchard", toolUseId: "toolu_fixture" });
    symlinkSync(join(dir, "agent-zz-live.jsonl"), join(dir, "agent-linked.jsonl"));
    const rows = localClaudeChildren("claude", cwd, "parent-a", undefined, { home }, started);
    expect(rows).toHaveLength(64);
    expect(rows[0]).toMatchObject({ label: "sub · Map the orchard · Explore", state: "registered", transcriptTarget: { conversationId: "zz-live" } });
    expect(rows[1]).toMatchObject({ label: "sub · closed0", state: "done" });
    expect(rows.some((row) => row.label.includes("linked"))).toBe(false);
  });

  it("stops showing a legacy Antigravity log when another conversation begins in the same file", () => {
    const { cwd, home, reader } = fixture("agy");
    const path = join(home, ".gemini/tmp/grove/chats/session-orchard.jsonl");
    write(path, jsonl({ sessionId: "orchard", cwd, startTime: timestamp }, { type: "user", content: "Check the orchard" }));
    expect(reader.refresh(0).messages).toEqual(["User · Check the orchard"]);
    appendFileSync(path, jsonl({ sessionId: "separate", cwd, startTime: timestamp }, { type: "user", content: "Another conversation" }));
    expect(reader.refresh(250).messages).toEqual(["User · Check the orchard"]);
  });

  it("reads a whole Antigravity JSON conversation up to the transcript byte limit", () => {
    const { cwd, home, proc, row, reader } = fixture("agy");
    const path = join(home, ".gemini/tmp/grove/chats/session-orchard.json");
    const document = (bytes: number, message: string) => {
      const json = (padding: string) => JSON.stringify({
        sessionId: "orchard", cwd, startTime: timestamp, padding, messages: [{ type: "gemini", content: message }],
      });
      return json(" ".repeat(bytes - Buffer.byteLength(json(""))));
    };
    write(path, document(56_628, "Orchard checked"));
    expect(reader.refresh(0).messages).toEqual(["Assistant · Orchard checked"]);
    write(path, document(256 * 1024, "Water due"));
    expect(reader.refresh(250).messages).toEqual(["Assistant · Water due"]);
    write(path, document(256 * 1024 + 1, "Beyond the byte limit"));
    const freshReader = new UnmanagedTranscript({ process: row }, { home, proc });
    expect(freshReader.refresh(0).messages).toEqual([]);
  });

  it("reads the Antigravity SQLite conversation and follows its existing WAL", () => {
    const id = "aaaaaaaa-0000-4000-8000-000000000001";
    const { cwd, home, reader } = fixture("agy", ["--conversation", id]);
    const root = join(home, ".gemini/antigravity-cli");
    mkdirSync(join(root, "conversations"), { recursive: true });
    const summary = new DatabaseSync(join(root, "conversation_summaries.db"));
    summary.exec("CREATE TABLE conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, last_user_input_time)");
    summary.prepare("INSERT INTO conversation_summaries VALUES (?, ?, '', ?)")
      .run(id, JSON.stringify([pathToFileURL(cwd).href]), timestamp);
    summary.close();
    const db = new DatabaseSync(join(root, "conversations", `${id}.db`));
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type, step_format, step_payload)");
      const add = db.prepare("INSERT INTO steps VALUES (?, ?, 0, ?)");
      // A CortexStep contains user_input (19) or planner_response (20).
      const step = (field: number, textField: number, text: string): Buffer => {
        const body = Buffer.from(text);
        return Buffer.concat([Buffer.from([field * 8 + 2, 1, body.length + 2, textField * 8 + 2, body.length]), body]);
      };
      add.run(0, 14, step(19, 2, "Check the orchard"));
      add.run(1, 21, Buffer.from("private tool arguments"));
      expect(reader.refresh(0).messages).toEqual(["Tool · run_command", "User · Check the orchard"]);
      add.run(2, 15, step(20, 1, "The cedar is healthy"));
      expect(reader.refresh(250).messages).toEqual(["Assistant · The cedar is healthy", "Tool · run_command", "User · Check the orchard"]);
    } finally { db.close(); }
  });

  it("fails closed for a different cwd, old session, ambiguous starts, and reused PID", () => {
    const { cwd, home, reader, stat } = fixture("codex");
    const path = (name: string) => join(home, ".codex/sessions/2026/02/05", `rollout-${name}.jsonl`);
    const conversation = (id: string, directory: string, time: string) => jsonl(
      { type: "session_meta", payload: { id, cwd: directory, timestamp: time } },
      { type: "response_item", payload: { role: "user", content: id } },
    );
    write(path("foreign"), conversation("foreign", home, timestamp));
    write(path("stale"), conversation("stale", cwd, new Date(started - 10_000).toISOString()));
    expect(reader.refresh(0).reason).toMatch(/no verified/);
    write(path("one"), conversation("one", cwd, timestamp));
    write(path("two"), conversation("two", cwd, timestamp));
    expect(reader.refresh(1_000).reason).toMatch(/multiple transcripts/);
    rmSync(path("two"));
    expect(reader.refresh(2_000).messages).toEqual(["User · one"]);
    stat(200);
    appendFileSync(path("one"), jsonl({ role: "assistant", content: "New owner" }));
    expect(reader.refresh(3_000)).toEqual({
      messages: ["User · one"], reason: "process exited or its identity could not be verified",
    });
  });

  it("binds a Codex process to its root rollout while its sub-agent rollouts are open", () => {
    const { base, cwd, home, reader } = fixture("codex");
    const rollout = (id: string, time: string, text: string) => {
      const path = join(home, ".codex/sessions/2026/02/05", `rollout-2026-02-05T12-00-01-${id}.jsonl`);
      write(path, jsonl(
        { type: "session_meta", payload: { id, session_id: "root-a", cwd, timestamp: time } },
        { type: "response_item", payload: { type: "message", role: "assistant", content: text } },
      ));
      return path;
    };
    // The root session began before this process (a resumed run): only its open descriptor binds it.
    const open = [rollout("root-a", new Date(started - 60_000).toISOString(), "Root thread"), rollout("child-b", timestamp, "Sub-agent thread")];
    mkdirSync(join(base, "fd"));
    open.forEach((path, index) => {
      symlinkSync(path, join(base, "fd", String(index + 7)));
      write(join(base, "fdinfo", String(index + 7)), "flags:\t0102001\n");
    });
    expect(reader.refresh(0)).toEqual({ messages: ["Assistant · Root thread"], reason: "" });
    // By conversation ID the file name selects the rollout; a child header repeats the root session ID.
    const byId = (conversationId: string) => new UnmanagedTranscript({ tool: "codex", cwd, conversationId }, { home }).refresh(0);
    expect(byId("root-a")).toEqual({ messages: ["Assistant · Root thread"], reason: "" });
    expect(byId("child-b").messages).toEqual(["Assistant · Sub-agent thread"]);
  });

  it("finds a dated Codex or Muse conversation from the creation time in its ID", () => {
    const { cwd, home } = fixture("codex");
    const born = started + 1_500;
    const id = `${born.toString(16).padStart(12, "0").replace(/^(.{8})/, "$1-")}-7000-8000-00000000000a`;
    const meta = { type: "session_meta", payload: { id, session_id: id, cwd, timestamp } };
    const say = (text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: text } });
    write(join(home, ".codex/sessions/2026/02/05", `rollout-2026-02-05T12-00-01-${id}.jsonl`), jsonl(meta, say("Dated rollout")));
    // Another day is never opened: the ID already names the day of the conversation.
    write(join(home, ".codex/sessions/2025/01/01", `rollout-2025-01-01T00-00-00-${id}.jsonl`), jsonl(meta, say("Stale copy")));
    expect(new UnmanagedTranscript({ tool: "codex", cwd, conversationId: id }, { home }).refresh(0))
      .toEqual({ messages: ["Assistant · Dated rollout"], reason: "" });
    write(join(home, ".local/share/muse/sessions/2026/02/05", id, "session.jsonl"), jsonl(
      { payload_type: "runtime.session.metadata", stream: { id }, recorded_at: born * 1_000, payload: { record: { workspace_root: cwd } } },
      { payload_type: "runtime.session", payload: { event: { kind: "assistant_message_committed", text: "Dated session" } } },
    ));
    expect(new UnmanagedTranscript({ tool: "muse", cwd, conversationId: id }, { home }).refresh(0).messages).toEqual(["Assistant · Dated session"]);
  });

  it("binds a registered Muse run without a conversation ID to its workspace and enrollment time", () => {
    const { cwd, home } = fixture("muse");
    const session = (id: string, root: string, at: number) => write(
      join(home, ".local/share/muse/sessions/2026/02/05", id, "session.jsonl"), jsonl(
        { payload_type: "runtime.session.metadata", stream: { id }, recorded_at: at * 1_000, payload: { record: { workspace_root: root } } },
        { payload_type: "runtime.session", payload: { event: { kind: "assistant_message_committed", text: `Session ${id}` } } },
      ));
    session("elsewhere", home, started + 1_500);
    session("earlier", cwd, started - 60_000);
    // The run recorded its label in place of a conversation ID: the row read "conversation not resolved".
    const entry = { id: "h2a-orchard", tool: "muse", cwd, source: "run", label: "orchard", convId: "orchard", enrolledAt: new Date(started).toISOString() };
    const target = registeredTranscriptTarget(entry)!;
    expect(target).toEqual({ tool: "muse", cwd, startedAt: started });
    expect(new UnmanagedTranscript(target, { home }).refresh(0).reason).toMatch(/no verified/);
    session("orchard-run", cwd, started + 1_500);
    expect(new UnmanagedTranscript(target, { home }).refresh(0).messages).toEqual(["Assistant · Session orchard-run"]);
    // A resolved ID keeps the ID target; a provider with a session hook is never bound by time.
    expect(registeredTranscriptTarget({ ...entry, convId: "orchard-run" })).toEqual({ tool: "muse", cwd, conversationId: "orchard-run" });
    expect(registeredTranscriptTarget({ ...entry, source: "scan", convId: "h2a-orchard" })).toEqual({ tool: "muse", cwd, conversationId: "h2a-orchard" });
    expect(registeredTranscriptTarget({ id: "h2a-orchard", tool: "claude", cwd, source: "run", enrolledAt: entry.enrolledAt })).toBeNull();
    expect(registeredTranscriptTarget(undefined)).toBeNull();
  });

  it("serves the same turns through the transcript port", () => {
    const { cwd, home, slug } = fixture("claude");
    const path = join(home, ".claude/projects", slug, "orchard.jsonl");
    const port = localTranscriptPort({ home }, () => 0);
    const ref = { tool: "claude", cwd, conversationId: "orchard" };
    expect(port.locate(ref)).toEqual({ unavailable: "no verified local transcript or readable stdout file" });
    write(path, jsonl(
      { type: "user", sessionId: "orchard", cwd, message: { role: "user", content: "Check the orchard" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls orchard" } }] } },
    ));
    const handle = port.locate(ref) as TranscriptHandleV1;
    expect(handle.provider).toBe("claude");
    const first = port.read(handle) as TranscriptPageV1;
    expect(first.turns).toEqual([{ role: "user", text: "Check the orchard" }, { role: "tool", tool: { name: "Bash", argument: "ls orchard" } }]);
    expect(port.read(handle, first.cursor)).toEqual({ turns: [], evidence: [], cursor: first.cursor });
    appendFileSync(path, jsonl({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "cedar" }] } }));
    const second = port.read(handle, first.cursor) as TranscriptPageV1;
    expect(second.cursor).toBeGreaterThan(first.cursor);
    expect(second.turns[1]).toEqual({ role: "tool", tool: { name: "Bash", argument: "ls orchard", resultSummary: "cedar" } });
    port.close(handle);
    expect(port.read(handle)).toEqual({ unavailable: "transcript handle closed" });
  });

  it("uses a verified Claude PID sidecar to resume a much older session", () => {
    const { cwd, home, slug, row, reader } = fixture("claude");
    write(join(home, ".claude/sessions", `${row.pid}.json`), JSON.stringify({ pid: row.pid, cwd, startedAt: started, sessionId: "orchard" }));
    write(join(home, ".claude/projects", slug, "orchard.jsonl"), jsonl({
      cwd, sessionId: "orchard", timestamp: "2020-01-01T12:00:00Z", type: "user", message: { content: "Earlier user message" },
    }));
    expect(reader.refresh(0).messages).toEqual(["User · Earlier user message"]);
  });

  it("only tails stdout when its descriptor is writable and points to a regular file in the store", () => {
    const { base, home, reader } = fixture("agy");
    const output = join(home, ".gemini/tmp/grove/output.log");
    write(output, "Initial update\n");
    mkdirSync(join(base, "fd"));
    symlinkSync(output, join(base, "fd", "1"));
    write(join(base, "fdinfo", "1"), "flags:\t0100000\n");
    expect(reader.refresh(0).messages).toEqual([]);
    write(join(base, "fdinfo", "1"), "flags:\t0100001\n");
    expect(reader.refresh(1_000).messages).toEqual(["Initial update"]);
    appendFileSync(output, "Second update\n");
    expect(reader.refresh(1_300).messages).toEqual(["Second update", "Initial update"]);
    rmSync(join(base, "fd", "1"));
    symlinkSync("/dev/null", join(base, "fd", "1"));
    expect(reader.refresh(1_600).messages).toEqual(["Second update", "Initial update"]);
  });

  it("rejects files outside the transcript store even through a symlinked parent", () => {
    const { base, cwd, home, proc, row, reader } = fixture("agy");
    const output = join(cwd, "output.log");
    const stdout = join(base, "fd", "1");
    const store = join(home, ".gemini/tmp");
    write(output, "Off-store output\n");
    write(join(base, "fdinfo", "1"), "flags:\t0100001\n");
    mkdirSync(dirname(stdout));
    symlinkSync(output, stdout);
    const directOutput = reader.refresh(0).messages;

    mkdirSync(dirname(store));
    symlinkSync(cwd, store);
    rmSync(stdout);
    symlinkSync(join(store, "output.log"), stdout);
    const aliasedOutput = new UnmanagedTranscript({ process: row }, { home, proc }).refresh(0).messages;
    rmSync(stdout);
    write(join(cwd, "grove/chats/session-orchard.jsonl"), jsonl(
      { sessionId: "orchard", cwd, startTime: timestamp }, { type: "user", content: "Off-store messages" },
    ));
    const discovered = new UnmanagedTranscript({ process: row }, { home, proc }).refresh(0).messages;
    expect({ directOutput, aliasedOutput, discovered }).toEqual({ directOutput: [], aliasedOutput: [], discovered: [] });
  });

  it("removes terminal controls and scrubs credential-shaped content before showing it", () => {
    const text = "\x1b]52;c;unsafeClipboard\x07\x1b[31mHello\x1b[0m " +
      "Bearer fake-auth Password='fig leaf' sk-fictitious1274 ghp_FakeToken000000 " +
      "-----BEGIN PRIVATE KEY-----\nsecret stuff\n-----END PRIVATE KEY-----";
    expect(transcriptText(text)).toBe("Hello «redacted» Password=«redacted» «redacted» «redacted» «redacted»");
  });

  it("recognizes the installed Muse binary and Vibe interpreter wrapper", () => {
    expect(agentCliOfArgv(["/example/muse-bin-1.4.25-R1", "exec"])).toBe("muse");
    expect(agentCliOfArgv(["/example/python3.14", "/example/vibe", "-p"])).toBe("vibe");
  });
});
