import {
  lstatSync, opendirSync, readFileSync, readlinkSync, readSync, type Stats, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { queryAgySteps, resolveAgyDatabase } from "./agy-transcript.js";
import { inTranscriptStore, withTranscriptFile } from "./transcript-store.js";
import { redactSecrets } from "../launch-context.js";
import { readProcessStartTime } from "../proc-identity.js";
import { agentCliOfArgv, type UnmanagedLiveSession } from "./unmanaged-sessions.js";

const MAX_BYTES = 256 * 1024;
const MAX_MESSAGES = 240;
const MATCH_WINDOW_MS = 5_000;
const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

type RecordValue = Record<string, unknown>;
type Source = Readonly<{
  path: string;
  format: "jsonl" | "json" | "stdout" | "agy-db";
  roots: readonly string[];
  viaProcessFd: boolean;
  dev: number;
  ino: number;
  /** Legacy Antigravity JSONL can contain several conversations in one file. */
  conversationId?: string;
}>;
export type TranscriptTarget =
  | { process: UnmanagedLiveSession }
  | { tool: string; cwd: string; conversationId: string; parentConversationId?: string };

export type TranscriptEnvironment = Readonly<{
  home: string;
  env?: NodeJS.ProcessEnv;
  peers?: readonly UnmanagedLiveSession[];
  /** Internal fixture seam. Production uses the local proc filesystem. */
  proc?: string;
}>;

function obj(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function string(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === "string" && v.length > 0);
}

function parse(text: string): RecordValue | undefined {
  try { return obj(JSON.parse(text)); } catch { return undefined; }
}

function textAt(fd: number, position: number, count: number): Buffer {
  const bytes = Buffer.allocUnsafe(count);
  let read = 0;
  while (read < count) {
    const size = readSync(fd, bytes, read, count - read, position + read);
    if (size === 0) break;
    read += size;
  }
  return bytes.subarray(0, read);
}

function header(path: string, roots: readonly string[], whole = false, matches?: (record: RecordValue) => boolean): RecordValue {
  return withTranscriptFile(path, roots, headerReader(whole, matches)) ?? {};
}

function headerReader(whole: boolean, matches?: (record: RecordValue) => boolean) {
  return (fd: number, stat: Stats): RecordValue => {
    if (whole && stat.size > MAX_BYTES) return {};
    const prefix = textAt(fd, 0, Math.min(whole ? MAX_BYTES : 32 * 1024, stat.size)).toString("utf8");
    if (whole) return parse(prefix) ?? {};
    for (const line of prefix.split("\n")) {
      const record = parse(line);
      if (record && (!matches || matches(record))) return record;
    }
    return {};
  };
}

function safeRead(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

function startTicks(pid: number, proc: string): number | undefined {
  if (proc === "/proc") return readProcessStartTime(pid);
  const stat = safeRead(join(proc, String(pid), "stat"));
  const tick = Number(stat?.slice((stat?.lastIndexOf(")") ?? -1) + 1).trim().split(/\s+/)[19]);
  return Number.isSafeInteger(tick) && tick > 0 ? tick : undefined;
}

function link(path: string): string | undefined {
  try { return readlinkSync(path); } catch { return undefined; }
}

function currentProcess(row: UnmanagedLiveSession, proc: string): boolean {
  if (!row.cwd || !Number.isSafeInteger(row.pid) || row.pid < 2 || row.startTimeTicks === undefined) return false;
  const base = join(proc, String(row.pid));
  try {
    return startTicks(row.pid, proc) === row.startTimeTicks &&
      statSync(base).uid === process.getuid?.() && link(join(base, "cwd")) === row.cwd &&
      agentCliOfArgv((safeRead(join(base, "cmdline")) ?? "").split("\0").filter(Boolean)) === row.tool;
  } catch { return false; }
}

function rootsFor(tool: string, cwd: string, { home, env = {} }: TranscriptEnvironment): string[] {
  switch (tool) {
    case "codex": {
      const root = env.CODEX_HOME || join(home, ".codex");
      return [join(root, "sessions"), join(root, "archived_sessions")];
    }
    case "claude":
      return [join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"))];
    case "muse":
      return [join(env.XDG_DATA_HOME || join(home, ".local", "share"), "muse", "sessions")];
    case "agy":
    case "gemini":
      return [join(home, ".gemini", "tmp"), join(cwd, ".gemini", "antigravity")];
    case "vibe":
      return [join(env.VIBE_HOME || join(home, ".vibe"), "logs", "session")];
    default:
      return [];
  }
}

function transcriptName(tool: string, path: string): boolean {
  const name = basename(path);
  if (tool === "codex") return /^rollout-.*\.jsonl$/.test(name);
  if (tool === "muse") return name === "session.jsonl";
  if (tool === "vibe") return name === "messages.jsonl";
  if (tool === "agy" || tool === "gemini") {
    return name === "transcript.jsonl" || (basename(dirname(path)) === "chats" && /^session-.*\.jsonl?$/.test(name));
  }
  return tool === "claude" && /^[a-z0-9][a-z0-9_-]*\.jsonl$/i.test(name);
}

function sourceAt(path: string, format: Source["format"], roots: readonly string[], viaProcessFd = false): Source | undefined {
  return withTranscriptFile(path, roots, (_fd, stat) => ({ path, format, roots, viaProcessFd, dev: stat.dev, ino: stat.ino }), viaProcessFd);
}

function sourceFormat(path: string): Source["format"] {
  return path.endsWith(".json") ? "json" : "jsonl";
}

function isAgyChat(tool: string): boolean {
  return tool === "agy" || tool === "gemini";
}

function procSources(row: UnmanagedLiveSession, base: string, roots: readonly string[], agyRoot: string, strict = false): {
  transcript?: Source; stdout?: Source; agyId?: string;
} {
  const dir = join(base, "fd");
  const matches: Source[] = [];
  const agyIds = new Set<string>();
  const stdoutRoots = isAgyChat(row.tool) ? [...roots, agyRoot] : roots;
  let stdout: Source | undefined;
  try {
    const complete = usingEntries(dir, (name) => {
      if (!/^\d+$/.test(name)) return;
      const path = join(dir, name);
      const descriptor = link(path);
      if (strict && !descriptor) throw new Error("incomplete descriptor scan");
      const target = descriptor?.replace(/ \(deleted\)$/, "");
      if (!target || !isAbsolute(target)) return;
      if (row.tool === "agy" && dirname(target) === join(agyRoot, "conversations") && /^[\da-f-]{36}\.db$/i.test(basename(target))) {
        if (sourceAt(path, "agy-db", [agyRoot], true)) agyIds.add(basename(target, ".db"));
        return;
      }
      const flags = /^flags:\s*([0-7]+)/m.exec(safeRead(join(base, "fdinfo", name)) ?? "")?.[1];
      if (strict && transcriptName(row.tool, target) && inTranscriptStore(target, roots) && (!flags || descriptor !== target)) {
        throw new Error("unknown or deleted transcript writer");
      }
      if (!flags || !(Number.parseInt(flags, 8) & 3)) return; // only descriptors opened to write
      if (transcriptName(row.tool, target) && inTranscriptStore(target, roots)) {
        // Claude may hold both the main transcript and a child's file open.
        if (row.tool === "claude" && !roots.includes(dirname(target))) return;
        if (row.tool === "muse" && !roots.some((root) => target.slice(root.length + 1).split("/").length === 5)) return;
        const candidate = sourceAt(path, sourceFormat(target), roots, true);
        if (!candidate && strict) throw new Error("unverified transcript descriptor");
        if (!candidate) return;
        const conversationId = isAgyChat(row.tool) ? metadata(row.tool, target, roots).id : undefined;
        if (isAgyChat(row.tool) && !conversationId) return;
        if (!matches.some((s) => s.dev === candidate.dev && s.ino === candidate.ino)) {
          matches.push(conversationId ? { ...candidate, conversationId } : candidate);
        }
      } else if (name === "1" && inTranscriptStore(target, stdoutRoots)) {
        stdout = sourceAt(path, "stdout", stdoutRoots, true);
      }
    }, performance.now() + 70);
    if (strict && !complete) return {};
  } catch { if (strict) return {}; }
  return {
    ...(matches.length === 1 ? { transcript: matches[0]! } : {}),
    ...(stdout ? { stdout } : {}),
    ...(agyIds.size === 1 ? { agyId: [...agyIds][0]! } : {}),
  };
}

function usingEntries(path: string, visit: (name: string, directory: boolean) => void, deadline: number, limit = 2_048): boolean {
  const dir = (() => { try { return opendirSync(path); } catch { return undefined; } })();
  if (!dir) return true;
  try {
    for (let count = 0; count < limit && performance.now() < deadline; count += 1) {
      const entry = dir.readSync();
      if (!entry) return true;
      if (entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()) visit(entry.name, entry.isDirectory());
    }
    return false;
  } finally { dir.closeSync(); }
}

function metadata(tool: string, path: string, roots: readonly string[]): { id?: string; cwd?: string; started?: number } {
  if (tool === "muse") {
    const frame = header(path, roots, false, (r) => r.payload_type === "runtime.session.metadata");
    const id = string(obj(frame.stream).id);
    const cwd = string(obj(obj(frame.payload).record).workspace_root);
    if (id && cwd && typeof frame.recorded_at === "number") return { id, cwd, started: frame.recorded_at / 1_000 };
  }
  const record = tool === "vibe" ? header(join(dirname(path), "meta.json"), roots, true) : header(path, roots, path.endsWith(".json"),
    tool === "claude" ? (r) => typeof r.cwd === "string" && typeof r.sessionId === "string" : undefined);
  const payload = obj(record.payload ?? record.data ?? record.session);
  const meta = { ...record, ...payload };
  const id = string(meta.session_id, meta.sessionId, meta.id);
  const cwd = string(meta.cwd, meta.workdir, meta.working_directory, meta.workingDirectory, meta.projectPath,
    meta.workspaceRoot, obj(meta.environment).working_directory, obj(meta.workspace).cwd) ??
    (isAgyChat(tool) ? headerProjectRoot(path, roots) : undefined);
  const time = meta.start_time ?? meta.startTime ?? meta.started_at ?? meta.startedAt ?? meta.timestamp ?? meta.created_at;
  const started = typeof time === "number" ? time : Date.parse(string(time) ?? "");
  return { ...(id ? { id } : {}), ...(cwd ? { cwd } : {}), ...(Number.isFinite(started) ? { started } : {}) };
}

function headerProjectRoot(path: string, roots: readonly string[]): string | undefined {
  return withTranscriptFile(join(dirname(dirname(path)), ".project_root"), roots, (fd, stat) =>
    textAt(fd, 0, Math.min(stat.size, 4096)).toString("utf8").trim());
}

function argId(tool: string, argv: string[], cwd: string, roots: readonly string[]): string | undefined {
  for (const [i, arg] of argv.entries()) {
    const [flag, value] = arg.split("=", 2);
    if (flag === "--resume" || flag === "--session-id" || flag === "--session" ||
        ((tool === "codex" || tool === "muse") && flag === "resume") ||
        ((tool === "claude" || tool === "agy") && flag === "-r") || (tool === "agy" && flag === "--conversation")) {
      const id = value ?? argv[i + 1];
      if (id && SAFE_ID.test(id) && !["latest", "last"].includes(id)) return id;
      if (tool === "muse" && id && !id.startsWith("-")) {
        const path = isAbsolute(id) ? id : join(cwd, id);
        const directId = basename(dirname(path));
        if (roots.some((root) => path.startsWith(root + "/")) && basename(path) === "session.jsonl" && SAFE_ID.test(directId)) {
          return directId;
        }
      }
    }
  }
  return undefined;
}

function dateDirectories(time: number): string[] {
  const days = new Set<string>();
  for (const delta of [-86_400_000, 0, 86_400_000]) {
    days.add(new Date(time + delta).toISOString().slice(0, 10).replaceAll("-", "/"));
  }
  return [...days];
}

function processStartedAt(row: UnmanagedLiveSession, proc: string): number | undefined {
  const boot = Number(/^btime (\d+)$/m.exec(safeRead(join(proc, "stat")) ?? "")?.[1]);
  // Linux proc stat reports start time in USER_HZ (100).
  return Number.isFinite(boot) && row.startTimeTicks !== undefined ? boot * 1_000 + row.startTimeTicks * 10 : undefined;
}

function claudePidConversation(row: UnmanagedLiveSession, started: number | undefined, options: TranscriptEnvironment): string | undefined {
  if (started === undefined) return undefined;
  const config = options.env?.CLAUDE_CONFIG_DIR || join(options.home, ".claude");
  const sessions = join(config, "sessions");
  const session = header(join(sessions, `${row.pid}.json`), [sessions], true);
  if (session.pid === row.pid && session.cwd === row.cwd && typeof session.startedAt === "number" &&
      Math.abs(session.startedAt - started) <= MATCH_WINDOW_MS &&
      typeof session.sessionId === "string" && SAFE_ID.test(session.sessionId)) return session.sessionId;
  return undefined;
}

export type ClaudeSubagentTarget = Extract<TranscriptTarget, { conversationId: string }>;
export type ClaudeSubagentEvidence = Readonly<{ target: ClaudeSubagentTarget; lastProgressAt: number }>;

/**
 * Collector (`pane-core/node`, subagent dirs): every child transcript of a
 * parent conversation with its last write. It reads names and file times only;
 * content goes through the store guard (`claudeSubagentMeta`, the reader).
 */
export function claudeSubagentEvidence(
  cwd: string, parentId: string | undefined, row: UnmanagedLiveSession | undefined, options: TranscriptEnvironment,
): ClaudeSubagentEvidence[] {
  const proc = options.proc ?? "/proc";
  const roots = rootsFor("claude", cwd, options);
  if (!parentId && row && currentProcess(row, proc)) {
    const argv = (safeRead(join(proc, String(row.pid), "cmdline")) ?? "").split("\0");
    parentId = argId("claude", argv, cwd, roots) ?? claudePidConversation(row, processStartedAt(row, proc), options);
  }
  if (!parentId || !SAFE_ID.test(parentId)) return [];
  const parentConversationId = parentId;
  const children: ClaudeSubagentEvidence[] = [];
  for (const root of roots) {
    const dir = join(root, parentId, "subagents");
    usingEntries(dir, (name, directory) => {
      const id = /^agent-([a-z\d_-]{1,100})\.jsonl$/i.exec(name)?.[1];
      if (directory || !id) return;
      const stat = (() => { try { return lstatSync(join(dir, name)); } catch { return undefined; } })();
      if (stat?.isFile() && stat.uid === process.getuid?.()) {
        children.push({ target: { tool: "claude", cwd, conversationId: id, parentConversationId }, lastProgressAt: stat.mtimeMs });
      }
    }, performance.now() + 25, 8_192);
  }
  return children;
}

/** `agent-<id>.meta.json` beside a child transcript, read through the store guard. */
export function claudeSubagentMeta(target: ClaudeSubagentTarget, options: TranscriptEnvironment): { description?: string; agentType?: string } {
  const roots = rootsFor("claude", target.cwd, options);
  const meta = header(join(roots[0]!, target.parentConversationId ?? "", "subagents", `agent-${target.conversationId}.meta.json`), roots, true);
  const description = string(meta.description);
  const agentType = string(meta.agentType);
  return { ...(description ? { description } : {}), ...(agentType ? { agentType } : {}) };
}

function discover(
  roots: readonly string[], tool: string, cwd: string, id: string | undefined,
  started: number | undefined, parentId?: string,
): { source?: Source; reason: string } {
  const deadline = performance.now() + 110;
  const matches: Source[] = [];
  let complete = true;
  function consider(path: string): void {
    const info = metadata(tool, path, roots);
    if (info.cwd !== cwd) return;
    if (id ? info.id !== id : (started === undefined || info.started === undefined ||
        info.started < started - 1_000 || info.started > started + MATCH_WINDOW_MS)) return;
    const source = sourceAt(path, sourceFormat(path), roots);
    if (source) matches.push(isAgyChat(tool) && info.id ? { ...source, conversationId: info.id } : source);
  }
  function visit(dir: string, depth: number): void {
    if (matches.length > 1 || !complete) return;
    complete = usingEntries(dir, (name, directory) => {
      const path = join(dir, name);
      if (directory && depth > 0) visit(path, depth - 1);
      else if (!directory && transcriptName(tool, path)) consider(path);
    }, deadline) && complete;
  }

  if (tool === "claude" && parentId && id && SAFE_ID.test(parentId) && SAFE_ID.test(id)) {
    for (const root of roots) {
      const path = join(root, parentId, "subagents", `agent-${id.replace(/^agent-/, "")}.jsonl`);
      const record = header(path, roots, false, (r) => typeof r.agentId === "string" && typeof r.cwd === "string");
      // The path ties the child to the exact parent; verify the transcript too.
      if (record.cwd === cwd && record.sessionId === parentId &&
          (record.agentId === id || record.agentId === id.replace(/^agent-/, ""))) {
        const source = sourceAt(path, "jsonl", roots);
        if (source) matches.push(source);
      }
    }
  } else {
    for (const root of roots) {
      if (tool === "claude" && id) consider(join(root, `${id}.jsonl`));
      else if ((tool === "codex" || tool === "muse") && !id && started !== undefined && basename(root) === "sessions") {
        for (const day of dateDirectories(started)) visit(join(root, day), 1);
      } else if (id || tool !== "codex" || basename(root) !== "archived_sessions") {
        visit(root, tool === "claude" ? 0 : 4);
      }
    }
  }
  if (matches.length > 1) return { reason: "multiple transcripts match this agent" };
  if (!complete) return { reason: "local transcript search limit reached" };
  if (matches.length === 1) return { source: matches[0]!, reason: "" };
  return { reason: roots.length === 0 ? "no supported transcript store for this CLI" : "no verified local transcript or readable stdout file" };
}

function lookup(target: TranscriptTarget, options: TranscriptEnvironment): { source?: Source; reason: string } {
  const agyRoot = join(options.home, ".gemini", "antigravity-cli");
  if (!("process" in target)) {
    if (!SAFE_ID.test(target.conversationId)) return { reason: "no verified conversation ID" };
    if (target.tool === "agy") {
      const db = resolveAgyDatabase(agyRoot, target.cwd, target.conversationId, undefined);
      const source = db.path && sourceAt(db.path, "agy-db", [agyRoot]);
      if (source) return { source, reason: "" };
    }
    return discover(rootsFor(target.tool, target.cwd, options), target.tool, target.cwd,
      target.conversationId, undefined, target.parentConversationId);
  }
  const row = target.process;
  const proc = options.proc ?? "/proc";
  if (!row.cwd || !currentProcess(row, proc)) return { reason: "process exited or its identity could not be verified" };
  const base = join(proc, String(row.pid));
  const roots = rootsFor(row.tool, row.cwd, options);
  const files = procSources(row, base, roots, agyRoot);
  if (files.transcript) return { source: files.transcript, reason: "" };

  const argv = (safeRead(join(base, "cmdline")) ?? "").split("\0");
  const started = processStartedAt(row, proc);
  let id = argId(row.tool, argv, row.cwd, roots) ?? files.agyId;
  if (!id && row.tool === "claude") id = claudePidConversation(row, started, options);
  if (!id && options.peers?.some((peer) => peer.pid !== row.pid && peer.tool === row.tool && peer.cwd === row.cwd &&
      peer.startTimeTicks !== undefined && Math.abs(peer.startTimeTicks - row.startTimeTicks!) * 10 <= MATCH_WINDOW_MS + 1_000 &&
      currentProcess(peer, proc))) {
    return files.stdout ? { source: files.stdout, reason: "" } : { reason: "multiple agents started in this workspace at the same time" };
  }
  if (row.tool === "agy") {
    const db = resolveAgyDatabase(agyRoot, row.cwd, id, started);
    const source = db.path && sourceAt(db.path, "agy-db", [agyRoot]);
    if (source) return { source, reason: "" };
    if (db.ambiguous && !files.stdout) return { reason: "multiple Antigravity conversations match this agent" };
  }
  const found = discover(roots, row.tool, row.cwd, id, started);
  return found.source || !files.stdout ? found : { source: files.stdout, reason: "" };
}

const SECRET_FIELD = /(\b(?:[\w.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|credential)[\w.-]*|token)\b["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
const SECRET_FLAG = /(--(?:api[-_]?key|(?:(?:access|auth|refresh)[-_]?)?token|password|secret|credential)\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
const URL_PASSWORD = /(\b[a-z][a-z\d+.-]*:\/\/[^\s/?#:@"'<>]*:)[^\s/?#"'<>]*@(?=[^\s/?#@"'<>])/gi;
const TOKEN_PREFIX = /\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|ya29\.)[\w.-]{8,}/g;

/** Untrusted text is scrubbed before it can enter the terminal or clipboard. */
export function transcriptText(value: string): string {
  const clean = stripVTControlCharacters(value)
    .replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\|$)/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200b-\u200d\ufeff]/g, "")
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, "«redacted»")
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=.-]+/gi, "«redacted»")
    .replace(URL_PASSWORD, "$1«redacted»@")
    .replace(SECRET_FIELD, "$1«redacted»")
    .replace(SECRET_FLAG, "$1«redacted»")
    .replace(TOKEN_PREFIX, "«redacted»");
  return redactSecrets(clean)
    .replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, "«redacted»");
}

function messageContent(value: unknown): string {
  if (typeof value === "string") return value;
  const parts = Array.isArray(value) ? value : [value];
  return parts.map((item) => {
    const part = obj(item);
    if (["tool_use", "tool_call", "function_call"].includes(String(part.type))) return toolCall(part);
    const type = part.type ?? part.kind;
    if (type && !["text", "input_text", "output_text"].includes(String(type))) return "";
    return string(part.text) ?? "";
  }).filter(Boolean).join("\n");
}

function toolCall(record: RecordValue): string {
  const name = string(record.name, record.toolName, record.tool_name, record.tool, obj(record.function).name);
  return name ? `Tool · ${name}` : "Tool call";
}

function messages(record: RecordValue, limit = MAX_MESSAGES): string[] {
  if (record.event === "result") {
    const result = obj(record.result);
    return message({ role: "assistant", text: result.response });
  }
  if (record.payload_type === "runtime.user_intent.accepted") {
    const accepted = obj(record.payload);
    const blocks = Array.isArray(accepted.model_messages) ? accepted.model_messages : [];
    return blocks.flatMap((block) => message({ role: "user", content: obj(block).content }));
  }
  if (record.payload_type === "runtime.session") {
    const event = obj(obj(record.payload).event);
    if (event.kind === "assistant_message_committed") return message({ role: "assistant", text: event.text });
    if (event.kind === "tool_call_started") return [toolCall(event)];
  }
  if (Array.isArray(record.children) && typeof record.retained_frame === "string") {
    return record.children.slice(-MAX_MESSAGES).flatMap((child) => {
      const json = obj(child).record_json;
      const inner = typeof json === "string" ? parse(json) : undefined;
      return inner && !inner.children ? messages(inner) : [];
    });
  }
  const list = record.messages ?? obj(record.$set).messages;
  if (Array.isArray(list)) return list.slice(-limit).flatMap((item) => message(obj(item)));
  return message(record);
}

function message(record: RecordValue): string[] {
  const event = obj(record.payload ?? record.data ?? record.item);
  const item = obj(record.message);
  const value = { ...record, ...event, ...item };
  const type = string(value.type, record.event);
  if (["tool", "toolCall", "tool_call", "tool_use", "function_call", "mcp_tool_call", "command_execution", "file_change", "web_search"].includes(type ?? "")) {
    return [toolCall({ name: type, ...value })];
  }
  if (record.type === "event_msg") return []; // Codex mirrors response_item messages here.
  const role = string(value.role, value.author, type);
  const label = role === "user" || role === "user_message" || role === "user_prompt" ? "User"
    : role === "assistant" || role === "agent" || role === "gemini" || role === "model" ||
      role === "agent_message" || role === "assistant_message" || role === "result" ? "Assistant" : undefined;
  const content = messageContent(value.content ?? value.parts ?? value.text ??
    (typeof value.message === "string" ? value.message : undefined) ?? (type === "result" ? value.result : undefined));
  const calls = Array.isArray(value.toolCalls ?? value.tool_calls)
    ? (value.toolCalls ?? value.tool_calls) as unknown[] : [];
  return [
    ...(label && content ? [`${label} · ${content}`] : []),
    ...(label ? calls.map((call) => toolCall(obj(call))) : []),
  ];
}

type Tail = {
  offset: number;
  mtime: number;
  pending: Buffer;
  skipLine: boolean;
  proof: Buffer;
  messages: string[];
  /** Per message, ascending: where its line starts in the file plus its rank there, or its rank in a JSON document. */
  positions: number[];
  privateKey: boolean;
  conversation?: string;
};

function appendMessage(tail: Tail, line: string, position: number): void {
  const clean = transcriptText(line).trim().slice(0, 8_192);
  if (!clean) return;
  tail.messages.push(clean);
  tail.positions.push(position);
}

function appendLine(tail: Tail, line: string, source: Source, position: number): void {
  const record = parse(line);
  if (record) {
    if (source.conversationId && typeof record.sessionId === "string") tail.conversation = record.sessionId;
    if (source.conversationId && tail.conversation !== source.conversationId) return;
    for (const [rank, line] of messages(record).entries()) appendMessage(tail, line, position + rank);
    return;
  }
  if (source.format !== "stdout" || /^\s*[\[{]/.test(line)) return;
  if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(line)) {
    tail.privateKey = !/-----END [^-]*PRIVATE KEY-----/.test(line);
    tail.messages.push("«redacted»");
    tail.positions.push(position);
  } else if (tail.privateKey || /-----END [^-]*PRIVATE KEY-----/.test(line)) {
    if (/-----END [^-]*PRIVATE KEY-----/.test(line)) tail.privateKey = false;
  } else {
    appendMessage(tail, line, position);
  }
}

function emptyTail(): Tail {
  return { offset: 0, mtime: -1, pending: Buffer.alloc(0), proof: Buffer.alloc(0), skipLine: false, messages: [], positions: [], privateKey: false };
}

function readTail(fd: number, stat: Stats, source: Source, before: Tail, onLine?: (line: string) => void): Tail {
  const { format } = source;
  if (stat.size === before.offset && stat.mtimeMs === before.mtime) return before;
  if (format === "json" && stat.size > MAX_BYTES) return { ...emptyTail(), offset: stat.size, mtime: stat.mtimeMs };
  const append = format !== "json" && stat.size > before.offset &&
    stat.size - before.offset <= MAX_BYTES &&
    textAt(fd, before.offset - before.proof.length, before.proof.length).equals(before.proof);
  if (onLine && (!append || before.pending.length + stat.size - before.offset > MAX_BYTES)) {
    throw new Error("discontinuous or oversized transcript");
  }
  const start = append ? before.offset : Math.max(0, stat.size - MAX_BYTES);
  const bytes = textAt(fd, start, stat.size - start);
  if (onLine && start + bytes.length !== stat.size) throw new Error("short transcript read");
  const tail = append ? { ...before, messages: [...before.messages], positions: [...before.positions] } : emptyTail();
  tail.offset = start + bytes.length;
  tail.mtime = stat.mtimeMs;
  tail.proof = textAt(fd, Math.max(0, tail.offset - 64), Math.min(64, tail.offset));
  if (onLine && !tail.proof.equals(Buffer.concat([before.proof, bytes]).subarray(-64))) {
    throw new Error("transcript changed during read");
  }
  if (format === "json") {
    const all = messages(parse(bytes.toString("utf8")) ?? {}, Infinity);
    const skipped = Math.max(0, all.length - MAX_MESSAGES);
    for (const [index, line] of all.slice(skipped).entries()) appendMessage(tail, line, skipped + index);
  } else {
    const buffer = Buffer.concat([tail.pending, bytes]);
    const base = start - tail.pending.length;
    let cursor = 0;
    let skipLine = tail.skipLine || start > 0 && !append;
    for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10, cursor)) {
      if (!skipLine) {
        const line = buffer.subarray(cursor, end).toString("utf8");
        if (onLine) onLine(line);
        else appendLine(tail, line, source, base + cursor);
      }
      skipLine = false;
      cursor = end + 1;
    }
    tail.pending = buffer.length - cursor <= MAX_BYTES ? buffer.subarray(cursor) : Buffer.alloc(0);
    tail.skipLine = skipLine || buffer.length - cursor > MAX_BYTES;
  }
  tail.messages = tail.messages.slice(-MAX_MESSAGES);
  tail.positions = tail.positions.slice(-MAX_MESSAGES);
  return tail;
}

export type TranscriptRecord = Readonly<RecordValue & { type: string }>;

/**
 * Local, untrusted JSONL only. The caller pins the verified thread and checks
 * both consent and subscription. Acknowledge offset before calling poll().
 * False permanently closes this tail. Never fall back to display discovery.
 */
export function openConsentedTranscript(
  processRow: UnmanagedLiveSession, options: TranscriptEnvironment, threadId: string,
  active: () => boolean, emit: (records: readonly TranscriptRecord[]) => void,
): { offset: number; poll(): boolean } | undefined {
  const row = { ...processRow };
  const { tool, cwd } = row;
  if (!cwd || (tool !== "claude" && tool !== "codex") || !SAFE_ID.test(threadId)) return;
  if (row.resumeSessionId && row.resumeSessionId !== threadId) return;
  const proc = options.proc ?? "/proc";
  const roots = rootsFor(tool, cwd, options);
  const base = join(proc, String(row.pid));
  function writer() {
    if (active() !== true || !currentProcess(row, proc)) return;
    return procSources(row, base, roots, "", true).transcript;
  }
  const source = writer();
  if (!source || source.format !== "jsonl") return;
  const valid = () => {
    const next = writer();
    return next?.path === source.path && next.dev === source.dev && next.ino === source.ino;
  };
  const initial = withTranscriptFile(source.path, roots, (fd, stat, path) => {
    if (stat.dev !== source.dev || stat.ino !== source.ino || link(source.path) !== path || !valid()) return;
    const claudeHeader = (r: RecordValue) => typeof r.sessionId === "string" && typeof r.cwd === "string";
    const first = headerReader(false, tool === "claude" ? claudeHeader : undefined)(fd, stat);
    const meta = tool === "claude" ? first : obj(first.payload);
    const id = tool === "claude" ? meta.sessionId : first.type === "session_meta" && meta.id;
    if (id !== threadId || meta.cwd !== cwd) return;
    const proof = textAt(fd, Math.max(0, stat.size - 64), Math.min(64, stat.size));
    if (proof.length !== Math.min(64, stat.size)) return;
    const skipLine = proof.length > 0 && proof.at(-1) !== 10;
    const tail = { ...emptyTail(), offset: stat.size, mtime: stat.mtimeMs, proof, skipLine };
    return { path, tail };
  }, true);
  if (!initial || !valid()) return;
  let tail: Tail | undefined = initial.tail;
  return {
    offset: tail.offset,
    poll() {
      const before = tail;
      tail = undefined;
      if (!before || !valid()) return false;
      const batch: TranscriptRecord[] = [];
      const next = withTranscriptFile(source.path, roots, (fd, stat, path) => {
        if (stat.dev !== source.dev || stat.ino !== source.ino || path !== initial.path) return;
        return readTail(fd, stat, source, before, line => {
          const record = parse(line);
          if (!record || typeof record.type !== "string" || batch.length >= MAX_MESSAGES ||
              (record.sessionId !== undefined && record.sessionId !== threadId) ||
              (record.type === "session_meta" && obj(record.payload).id !== threadId)) {
            throw new Error("invalid or ambiguous transcript batch");
          }
          batch.push({ ...record, type: record.type });
        });
      }, true);
      if (!next || !valid() || link(source.path) !== initial.path) return false;
      if (batch.length) emit(batch);
      tail = next;
      return true;
    },
  };
}

type TranscriptPage = { messages: readonly string[]; positions: readonly number[]; reason: string };

/** One selected source, with a bounded initial tail and byte-offset appends. */
export class UnmanagedTranscript {
  #source: Source | undefined;
  #tail = emptyTail();
  #last: Omit<TranscriptPage, "reason"> = { messages: [], positions: [] };
  #nextLookup = 0;
  #reason = "waiting for a local transcript";
  #agyStamp = "";
  #agySteps = new Map<number, string>();
  #agyLastIndex = 0;

  constructor(readonly target: TranscriptTarget, readonly options: TranscriptEnvironment) {}

  /** Messages in conversation order, oldest first, each with a position that it keeps from one read to the next. */
  refresh(now: number): TranscriptPage {
    const processRow = "process" in this.target ? this.target.process : undefined;
    const valid = () => !processRow || currentProcess(processRow, this.options.proc ?? "/proc");
    if (!valid()) return { ...this.#last, reason: "process exited or its identity could not be verified" };
    if (!this.#source && now >= this.#nextLookup) {
      this.#nextLookup = now + 1_000;
      const found = lookup(this.target, this.options);
      this.#source = found.source;
      this.#reason = found.reason;
    }
    const source = this.#source;
    if (source) {
      if (source.format === "agy-db") return this.#refreshAgy(source, valid);
      const next = withTranscriptFile(source.path, source.roots, (fd, stat) => {
        if (stat.dev !== source.dev || stat.ino !== source.ino || !valid()) return undefined;
        return readTail(fd, stat, source, this.#tail);
      }, source.viaProcessFd);
      if (next && valid()) {
        if (next !== this.#tail) {
          this.#tail = next;
          if (next.messages.length) this.#last = { messages: next.messages, positions: next.positions };
        }
        return { ...this.#last, reason: next.messages.length ? "" : "no readable messages yet" };
      }
      this.#source = undefined;
      this.#tail = emptyTail();
      this.#reason = "transcript source closed or changed";
    }
    return { ...this.#last, reason: this.#reason };
  }

  #refreshAgy(source: Source, valid: () => boolean): TranscriptPage {
    const result = withTranscriptFile(source.path, source.roots, (_fd, stat) => {
      if (stat.dev !== source.dev || stat.ino !== source.ino || !valid()) return undefined;
      let stamp = `${stat.size}:${stat.mtimeMs}`;
      const wal = withTranscriptFile(source.path + "-wal", source.roots, (_walFd, info) => info);
      if (wal) stamp += `:${wal.size}:${wal.mtimeMs}`;
      if (stamp === this.#agyStamp) return { stamp, steps: undefined };
      const steps = queryAgySteps(source.path, source.roots, this.#agyLastIndex, MAX_MESSAGES);
      return steps ? { stamp, steps } : undefined;
    });
    if (!result || !valid()) {
      this.#source = undefined;
      this.#agyStamp = "";
      this.#agySteps.clear();
      this.#agyLastIndex = 0;
      return { ...this.#last, reason: "Antigravity conversation unavailable" };
    }
    if (result.steps) {
      for (const step of result.steps) {
        if (step.text) this.#agySteps.set(step.idx, transcriptText(step.text).slice(0, 8_192));
        else this.#agySteps.delete(step.idx);
        this.#agyLastIndex = Math.max(this.#agyLastIndex, step.idx);
      }
      const retained = [...this.#agySteps].slice(-MAX_MESSAGES);
      this.#agySteps = new Map(retained);
      if (retained.length) this.#last = { messages: retained.map(([, message]) => message), positions: retained.map(([idx]) => idx) };
      this.#agyStamp = result.stamp;
    }
    return { ...this.#last, reason: this.#agySteps.size ? "" : "no readable messages yet" };
  }
}
