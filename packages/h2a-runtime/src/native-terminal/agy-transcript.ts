/** Read the local Antigravity CLI conversation store. Only display fields
 * from the known step variants. Context, reasoning and tool data stay out. */
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const tools = new Map([
  [8, "view_file"], [9, "list_directory"], [21, "run_command"],
  [73, "code_search"], [82, "notify_user"],
]);
const MAX_STEP_BYTES = 64 * 1024;

function owned(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.uid === process.getuid?.();
  } catch { return false; }
}

function readOnlySqlite<T>(path: string, query: (db: DatabaseSync) => T): T | undefined {
  let fd: number | undefined;
  let db: DatabaseSync | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return undefined;
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString("ascii", 0, 16) !== "SQLite format 3\0") return undefined;
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) return undefined;
    const url = pathToFileURL(path);
    // Read active WAL only when its existing sidecars are readable and owned.
    // Otherwise an immutable connection reads the last checkpoint without
    // creating shared memory, journals or lock files.
    if (header[18] !== 2 || !owned(path + "-wal") || !owned(path + "-shm")) {
      url.searchParams.set("immutable", "1");
    }
    db = new sqlite.DatabaseSync(url, { readOnly: true });
    db.exec("PRAGMA trusted_schema=OFF");
    return query(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
    if (fd !== undefined) closeSync(fd);
  }
}

/** Workspace equality and a unique ID or a fresh, uniquely created database. */
export function resolveAgyDatabase(root: string, cwd: string, id: string | undefined, start: number | undefined):
    { path?: string; ambiguous?: boolean } {
  const summary = join(root, "conversation_summaries.db");
  const rows = readOnlySqlite(summary, (db) => {
    const columns = "conversation_id, workspace_uris, parent_conversation_id";
    return id
      ? db.prepare(`SELECT ${columns} FROM conversation_summaries WHERE conversation_id = ?`).all(id)
      : start !== undefined
        ? db.prepare(`SELECT ${columns} FROM conversation_summaries
             WHERE last_user_input_time >= ? ORDER BY last_user_input_time DESC LIMIT 256`)
          .all(new Date(start - 1_000).toISOString().slice(0, 19).replace("T", " "))
        : [];
  }) ?? [];
  const expected = pathToFileURL(cwd).href;
  const matches: string[] = [];
  for (const row of rows) {
    const candidate = row.conversation_id;
    if (typeof candidate !== "string" || !/^[\da-f-]{36}$/i.test(candidate) || typeof row.workspace_uris !== "string") continue;
    let uris: unknown;
    try { uris = JSON.parse(row.workspace_uris); } catch { continue; }
    if (!Array.isArray(uris) || !uris.includes(expected)) continue;
    const path = join(root, "conversations", `${candidate}.db`);
    if (!owned(path)) continue;
    if (!id && start !== undefined) {
      try {
        // An internal child may share the workspace and start immediately.
        if (row.parent_conversation_id) continue;
        const created = statSync(path).birthtimeMs;
        if (created < start - 1_000 || created > start + 5_000) continue;
      } catch { continue; }
    }
    matches.push(path);
  }
  if (matches.length === 1 && (id || rows.length < 256)) return { path: matches[0]! };
  return { ambiguous: matches.length > 1 || rows.length === 256 };
}

/** The length-delimited protobuf fields of a known, bounded step variant. */
function* wireFields(buffer: Uint8Array, wanted: number): Generator<Uint8Array> {
  let offset = 0;
  const varint = (): number | undefined => {
    let number = 0;
    for (let shift = 0; offset < buffer.length && shift <= 63; shift += 7) {
      const byte = buffer[offset++]!;
      number += (byte & 127) * 2 ** shift;
      if (byte < 128) return number;
    }
    return undefined;
  };
  while (offset < buffer.length) {
    const tag = varint();
    if (!tag) return;
    switch (tag & 7) {
      case 0: if (varint() === undefined) return; break;
      case 1: offset += 8; break;
      case 2: {
        const length = varint();
        if (length === undefined || length > buffer.length - offset) return;
        if (Math.floor(tag / 8) === wanted) yield buffer.subarray(offset, offset + length);
        offset += length;
        break;
      }
      case 5: offset += 4; break;
      default: return;
    }
  }
}

function wireText(buffer: Uint8Array, field: number): string | undefined {
  const value = wireFields(buffer, field).next().value;
  return value?.length ? Buffer.from(value).toString("utf8") : undefined;
}

function stepText(type: number, payload?: Uint8Array): string | undefined {
  const tool = tools.get(type);
  if (tool) return `Tool · ${tool}`;
  if (!payload || (type !== 14 && type !== 15)) return undefined;
  // CortexStep.user_input (19) → user_response (2)
  // CortexStep.planner_response (20) → modified_response (8) or response (1)
  const role = type === 14 ? "User" : "Assistant";
  const body = wireFields(payload, type === 14 ? 19 : 20).next().value;
  if (!body) return undefined;
  const text = type === 14 ? wireText(body, 2) : wireText(body, 8) ?? wireText(body, 1);
  const lines = text ? [`${role} · ${text}`] : [];
  if (type === 15) {
    // PlannerResponse.tool_calls (7) → ChatToolCall.name (2).
    for (const call of wireFields(body, 7)) {
      const name = wireText(call, 2);
      if (name) lines.push(`Tool · ${name}`);
    }
  }
  return lines.join("\n") || undefined;
}

export type AgyStep = Readonly<{ idx: number; text: string | undefined }>;

export function queryAgySteps(path: string, since: number, limit: number): AgyStep[] | undefined {
  return readOnlySqlite(path, (db) => db.prepare(`
    SELECT idx, step_type, CASE WHEN step_format = 0 AND step_type IN (14, 15)
      AND length(step_payload) <= ? THEN step_payload END AS content
    FROM steps WHERE idx >= ? ORDER BY idx DESC LIMIT ?
  `).all(MAX_STEP_BYTES, since, limit).reverse().map((row) => ({
    idx: Number(row.idx),
    text: stepText(Number(row.step_type), row.content instanceof Uint8Array ? row.content : undefined),
  })));
}
