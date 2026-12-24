import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { localClaudeChildren } from "./right-panel-snapshot.js";
import { UnmanagedTranscriptView } from "./unmanaged-transcript-view.js";
import { claudeSubagentEvidence, openConsentedTranscript, UnmanagedTranscript, transcriptText } from "./unmanaged-transcript.js";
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
    // Oldest first, as in the file.
    expect(initial.messages).toEqual(["User · Check the orchard", expect.stringContaining("Tool · inspect"), "Assistant · Orchard checked"]);
    expect(initial.messages.join("\n")).not.toContain("private tool argument");
    expect(reader.refresh(1_100).messages).toBe(initial.messages);
    const later = JSON.stringify(data.later);
    appendFileSync(data.path, later.slice(0, -2));
    expect(reader.refresh(1_200).messages).toEqual(initial.messages);
    appendFileSync(data.path, later.slice(-2) + "\n");
    expect(reader.refresh(1_300).messages).toEqual([...initial.messages, "Assistant · Water due"]);
  });

  it("gives each message a position that survives appends, the retained limit, a gap and a rewrite in place", () => {
    const { cwd, home, slug, reader } = fixture("claude");
    const path = join(home, ".claude/projects", slug, "orchard.jsonl");
    const call = { type: "tool_use", name: "Bash" };
    const calls = (records: number, pad = "") => jsonl(...Array.from({ length: records }, () =>
      ({ type: "assistant", pad, message: { role: "assistant", content: "ok", tool_calls: [call] } })));
    write(path, jsonl({ sessionId: "orchard", cwd, timestamp, type: "user", message: { content: "Check the orchard" } }) + calls(100));
    const before = reader.refresh(0);
    expect(before.messages).toHaveLength(201);
    expect(new Set(before.positions).size).toBe(201);
    expect(before.positions).toEqual([...before.positions].sort((a, b) => a - b));
    // 60 more messages: 21 dropped, the others keep their positions.
    appendFileSync(path, calls(30));
    const later = reader.refresh(250);
    expect(later.positions).toHaveLength(240);
    expect(later.positions.slice(0, 180)).toEqual(before.positions.slice(21));
    // Read again as a whole, with nothing new.
    utimesSync(path, new Date(started), new Date(started));
    expect(reader.refresh(500).positions).toEqual(later.positions);
    // More than the byte limit between two reads: every position is new.
    appendFileSync(path, calls(300, "x".repeat(1_000)));
    expect(reader.refresh(750).positions[0]).toBeGreaterThan(later.positions.at(-1)!);
  });

  it("numbers the messages of a whole JSON conversation from its start", () => {
    const { cwd, home, reader } = fixture("agy");
    const path = join(home, ".gemini/tmp/grove/chats/session-orchard.json");
    const save = (count: number) => write(path, JSON.stringify({ sessionId: "orchard", cwd, startTime: timestamp,
      messages: Array.from({ length: count }, () => ({ type: "gemini", content: "ok", toolCalls: [{ name: "Bash" }] })) }));
    save(100);
    expect(reader.refresh(0).positions).toEqual(Array.from({ length: 200 }, (_, i) => i));
    save(250);
    expect(reader.refresh(250).positions).toEqual(Array.from({ length: 240 }, (_, i) => 260 + i));
  });

  it("keeps the view in place among equal tool rows past the retained limit", async () => {
    const { cwd, home, slug, reader } = fixture("claude");
    const path = join(home, ".claude/projects", slug, "orchard.jsonl");
    const call = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] } };
    const text = { type: "assistant", message: { role: "assistant", content: "Water due" } };
    write(path, jsonl({ sessionId: "orchard", cwd, timestamp, type: "user", message: { content: "Check" } }, ...Array(240).fill(call)));
    const view = new UnmanagedTranscriptView("fixture", reader, "none", "banner", "footer", () => { painted += 1; });
    let painted = 0;
    const screen = async (now: number): Promise<string> => {
      painted = 0;
      view.refresh({ startRow: 1, startCol: 1, cols: 40, rows: 8 }, now, true);
      await expect.poll(() => painted).toBeGreaterThan(0);
      return view.copy({ anchor: { row: 1, col: 0 }, head: { row: 6, col: 39 } });
    };
    await screen(0);
    view.scroll(20);
    const before = await screen(250);
    appendFileSync(path, jsonl(...Array(30).fill(call)));
    expect(await screen(500)).toBe(before);
    appendFileSync(path, jsonl(...Array(5).fill(text)));
    expect(await screen(750)).toBe(before);
    // 20 + 2 × 35 rows from the end: 80 rows down is still just above the first new text.
    view.scroll(-80);
    expect(await screen(1_000)).toBe(before);
    view.scroll(-2);
    expect(await screen(1_250)).toContain("Water due");
    view.dispose();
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

  it("hides closed Claude children behind one counter line and purges them after six hours", () => {
    const { cwd, home, slug } = fixture("claude");
    const dir = join(home, ".claude/projects", slug, "parent-a/subagents");
    const child = (id: string, ageMs: number, meta?: object) => {
      write(join(dir, `agent-${id}.jsonl`), "");
      utimesSync(join(dir, `agent-${id}.jsonl`), new Date(started - ageMs), new Date(started - ageMs));
      if (meta) write(join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
    };
    child("closed-45m", 45 * 60_000);
    child("closed-2h", 2 * 3_600_000);
    child("zz-live", 60_000, { agentType: "Explore", description: "Map the\u001borchard", toolUseId: "toolu_fixture" });
    symlinkSync(join(dir, "agent-zz-live.jsonl"), join(dir, "agent-linked.jsonl"));
    const rows = localClaudeChildren("claude", cwd, "parent-a", undefined, { home }, started);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ label: "sub · Map the orchard · Explore", state: "registered", transcriptTarget: { conversationId: "zz-live" } });
    // Both closed children are past thirty minutes: one plain counter stands for them, none is listed or foldable.
    expect(rows[1]).toMatchObject({ id: "claude-subagent-fold:parent-a", label: "2 closed", fold: false });
    expect(rows.some((row) => row.folded === true)).toBe(false);
    expect(rows.some((row) => row.label.includes("linked"))).toBe(false);
    // Seven hours later every child is past six hours: the projection holds nothing of them.
    expect(localClaudeChildren("claude", cwd, "parent-a", undefined, { home }, started + 7 * 3_600_000)).toEqual([]);
  });

  it("keeps a foldable counter while a recently closed Claude child is still listed", () => {
    const { cwd, home, slug } = fixture("claude");
    const dir = join(home, ".claude/projects", slug, "parent-b/subagents");
    write(join(dir, "agent-young.jsonl"), "");
    utimesSync(join(dir, "agent-young.jsonl"), new Date(started - 15 * 60_000), new Date(started - 15 * 60_000));
    write(join(dir, "agent-young.meta.json"), JSON.stringify({ description: "Young task", agentType: "Explore" }));
    const rows = localClaudeChildren("claude", cwd, "parent-b", undefined, { home }, started);
    expect(rows).toHaveLength(2);
    // Idle-closed five minutes ago (last write fifteen minutes ago): still listed behind a foldable counter.
    expect(rows[0]).toMatchObject({ id: "claude-subagent-fold:parent-b", label: "▸ 1 closed · latest 5 min", fold: true });
    expect(rows[1]).toMatchObject({ label: "sub · Young task · Explore", state: "done", folded: true });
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
      expect(reader.refresh(0).messages).toEqual(["User · Check the orchard", "Tool · run_command"]);
      add.run(2, 15, step(20, 1, "The cedar is healthy"));
      expect(reader.refresh(250).messages).toEqual(["User · Check the orchard", "Tool · run_command", "Assistant · The cedar is healthy"]);
      // Past the limit, a message keeps its position: the step index.
      // One transaction: a commit per row can exceed the test timeout on a slow disk.
      db.exec("BEGIN");
      for (let idx = 3; idx < 250; idx += 1) add.run(idx, 21, null);
      db.exec("COMMIT");
      const { messages, positions } = reader.refresh(500);
      expect([messages.length, positions.length, positions[0], positions.at(-1)]).toEqual([240, 240, 10, 249]);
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
    expect(reader.refresh(3_000)).toMatchObject({
      messages: ["User · one"], reason: "process exited or its identity could not be verified",
    });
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
    expect(reader.refresh(1_300).messages).toEqual(["Initial update", "Second update"]);
    rmSync(join(base, "fd", "1"));
    symlinkSync("/dev/null", join(base, "fd", "1"));
    expect(reader.refresh(1_600).messages).toEqual(["Initial update", "Second update"]);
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

describe("consented transcript tail", () => {
  const event = { type: "response_item", payload: { type: "message", content: [{ text: "🌱" }] } };
  function capture(partial = "", tool = "codex") {
    const f = fixture(tool);
    const path = tool === "codex" ? join(f.home, ".codex/sessions/rollout-orchard.jsonl")
      : join(f.home, ".claude/projects", f.slug, "orchard.jsonl");
    const header = tool === "codex" ? { type: "session_meta", payload: { id: "orchard", cwd: f.cwd } }
      : { type: "user", sessionId: "orchard", cwd: f.cwd };
    const history = jsonl(header, event) + partial;
    write(path, history);
    mkdirSync(join(f.base, "fd"));
    function writer(name: string, file: string) {
      symlinkSync(file, join(f.base, "fd", name));
      write(join(f.base, "fdinfo", name), "flags:\t0100001\n");
    }
    writer("7", path);
    const records: unknown[] = [];
    let active = true;
    const open = (id = "orchard") => openConsentedTranscript(f.row, f, id, () => active,
      batch => records.push(...batch));
    const tail = open()!;
    return { ...f, tail, open, records, history, path, writer, revoke: () => { active = false; } };
  }

  it("buffers a partial UTF-8 sequence across reads before flattening", () => {
    const { path, tail, records } = capture();
    const bytes = Buffer.from(jsonl(event));
    const split = bytes.indexOf("🌱") + 2;
    appendFileSync(path, bytes.subarray(0, split));
    expect(tail.poll()).toBe(true);
    expect(records).toEqual([]);
    appendFileSync(path, bytes.subarray(split));
    expect(tail.poll()).toBe(true);
    expect(records).toEqual([event]);
  });

  it("excludes history and the line straddling the pre-consent boundary", () => {
    const { history, path, tail, records } = capture('{"type":"old","text":"🌱', "claude");
    expect(tail.offset).toBe(Buffer.byteLength(history));
    const fresh = { type: "assistant", sessionId: "orchard", message: { content: "fresh" } };
    appendFileSync(path, '"}\n' + jsonl(fresh));
    expect(tail.poll()).toBe(true);
    expect(tail.poll()).toBe(true);
    expect(records).toEqual([fresh]);
  });

  it("aborts on a replaced file with matching bytes but changed device/inode", () => {
    const { path, tail, history, records } = capture();
    renameSync(path, path + ".old");
    write(path, history + jsonl(event));
    expect(tail.poll()).toBe(false);
    rmSync(path);
    renameSync(path + ".old", path);
    appendFileSync(path, jsonl(event));
    expect(tail.poll()).toBe(false);
    expect(records).toEqual([]);
  });

  it.each(["rotation", "truncation", "rewrite", "process change", "revocation"])("aborts on %s", change => {
    const { tail, path, records, stat, history, revoke } = capture();
    appendFileSync(path, jsonl(event));
    if (change === "rotation") renameSync(path, path + ".old");
    if (change === "truncation") write(path, "");
    if (change === "rewrite") write(path, history.replace("🌱", "🌻") + jsonl(event));
    if (change === "process change") stat(101);
    if (change === "revocation") revoke();
    expect(tail.poll()).toBe(false);
    expect(records).toEqual([]);
  });

  it("aborts on ambiguous association without falling back to discovery", () => {
    const { path, tail, open, writer, records } = capture();
    expect(open("other")).toBeUndefined();
    const other = join(dirname(path), "rollout-other.jsonl");
    write(other, "");
    writer("8", other);
    appendFileSync(path, jsonl(event));
    expect(open()).toBeUndefined();
    expect(tail.poll()).toBe(false);
    expect(records).toEqual([]);
  });

  it("respects the byte bound across reads and the batch record bound", () => {
    const { path, tail, records } = capture();
    appendFileSync(path, '{"type":"large","text":"' + "a".repeat(200_000));
    expect(tail.poll()).toBe(true);
    appendFileSync(path, "b".repeat(100_000) + '"}\n');
    expect(tail.poll()).toBe(false);
    expect(records).toEqual([]);
    const burst = capture();
    appendFileSync(burst.path, jsonl(event).repeat(241));
    expect(burst.tail.poll()).toBe(false);
    expect(burst.records).toEqual([]);
  });

  it("rejects a writer whose descriptor flags cannot be verified", () => {
    const { path, base, writer, tail, records } = capture();
    const other = join(dirname(path), "rollout-other.jsonl");
    write(other, "");
    writer("8", other);
    rmSync(join(base, "fdinfo", "8"));
    appendFileSync(path, jsonl(event));
    expect(tail.poll()).toBe(false);
    expect(records).toEqual([]);
  });

  it("withholds the entire batch on a conflicting thread or malformed record", () => {
    for (const invalid of [jsonl({ type: "session_meta", payload: { id: "other" } }), "invalid\n"]) {
      const { path, tail, records } = capture();
      appendFileSync(path, jsonl(event) + invalid);
      expect(tail.poll()).toBe(false);
      expect(records).toEqual([]);
    }
  });

  it("refuses to open without an active subscription", () => {
    const { open, revoke } = capture();
    revoke();
    expect(open()).toBeUndefined();
  });
});
