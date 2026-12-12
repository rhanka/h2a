/** CLI upgrade watch: the running identity of one registry session (#838 W4).
 *
 * Two sources describe the same process, and neither is taken on its word: the exe
 * link (`readlink /proc/<pid>/exe`, whose path names the version for the
 * vendor-installed claude) and the Claude session file
 * (`~/.claude/sessions/<pid>.json`, vendor-internal, so every field is validated).
 * READ-ONLY: two `/proc/<pid>/stat` probes, one readlink and file reads — no binary,
 * no `/proc/<pid>/environ`, no `cmdline`, no PTY, no session file written.
 *
 * FENCING. The living start (`starttime`, field 22 of `/proc/<pid>/stat`) is probed
 * before and after the collection, so a process that moved is a reused pid. The file
 * is then fenced on `pid` AND on `procStart` against the registry `startTime` (epoch
 * ms) at its native millisecond — no tolerance, and one identifier never declares a
 * session locked. An explicit disagreement is a reused pid, so the exe link describes
 * ANOTHER process: `unknown`, no conversation id (design A1.1); contradictions are
 * judged before the optional fields. Silence is not a disagreement — a missing,
 * unparseable or field-less file yields no id but does not condemn the exe path,
 * whose version stays the reference (A1.4). Sources naming different versions
 * contradict: `unknown`, never the louder one and never masked by `exe-replaced`.
 * `status` answers only whether the VERSION is known; a fenced conversation id stands
 * on its own, because a resume target (A1.1) and a version (A1.4) are separate facts.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isStrictSemver, type CliName } from "./upgrade-watch.js";

export type RunningIdentityStatus = "ok" | "exe-replaced" | "unknown";
/** Source of the reported version; absent when none is known. */
export type RunningEvidence = "exe-path" | "session-file";
/** The only file operations this reader may use; injectable so a test fakes disk. */
export interface RunningIdentityFs { readlinkSync(path: string): string; readFileSync(path: string): string }
export interface RunningIdentityTarget {
  readonly cli: CliName;
  readonly pid: number;
  /** Process start recorded by the machine registry, epoch ms: the fence. */
  readonly startTime: number;
  /** Directory holding `<pid>.json`; defaults to `~/.claude/sessions`. */
  readonly sessionsDir?: string;
}
export interface RunningIdentity {
  readonly cli: CliName;
  readonly pid: number;
  readonly status: RunningIdentityStatus;
  readonly version?: string;
  readonly evidence?: RunningEvidence;
  /** Exe target, without the ` (deleted)` suffix the kernel appends. */
  readonly exePath?: string;
  /** Conversation id: Claude only, and only while the fence holds. */
  readonly sessionId?: string;
  readonly sessionKind?: string;
  readonly detail?: string;
}

const DELETED_SUFFIX = " (deleted)";
const defaultRunningIdentityFs: RunningIdentityFs = Object.freeze({
  readlinkSync: (path: string) => readlinkSync(path),
  readFileSync: (path: string) => readFileSync(path, "utf8"),
});
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An epoch instant from a number, a numeric string or an ISO-8601 string. */
function epochMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== "string" || value === "") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) > 0 ? Number(value) : undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** `starttime` (field 22) of `/proc/<pid>/stat`, in clock ticks since boot: the
 * kernel's own precision, which two process generations can never share. Counted
 * from the last `)`, since `comm` may hold spaces and parentheses. */
function procStartTicks(fs: RunningIdentityFs, pid: number): string | undefined {
  let text: string; try { text = fs.readFileSync(`/proc/${pid}/stat`); } catch { return undefined; }
  const close = text.lastIndexOf(")"); const field = text.slice(close + 2).split(/\s+/)[22 - 3];
  return close < 0 ? undefined : field !== undefined && /^\d+$/.test(field) ? field : undefined;
}

/** Version named by an exe path, in the ONLY attested layout: the vendor claude
 * install, `.../versions/<v>` itself or `.../versions/<v>/claude`. No other CLI names
 * a version that way, and a `versions` segment elsewhere in the tree attests nothing. */
function exePathVersion(cli: CliName, exePath: string): string | undefined {
  if (cli !== "claude") return undefined;
  const parts = exePath.split(/[\\/]+/).filter((part) => part !== "");
  const last = parts.at(-1); const candidate = last === "claude" && parts.at(-3) === "versions" ? parts.at(-2) : parts.at(-2) === "versions" ? last : undefined;
  return candidate !== undefined && isStrictSemver(candidate) ? candidate : undefined;
}

type SessionProbe =
  | { readonly state: "silent" | "mismatch"; readonly detail: string }
  | { readonly state: "fenced"; readonly sessionId: string; readonly kind?: string; readonly version?: string };

/** The session file, validated field by field, then fenced on pid AND procStart.
 * Contradictions come before the optional fields, and both identifiers are required. */
function probeSessionFile(fs: RunningIdentityFs, cli: CliName, path: string, pid: number, startTime: number): SessionProbe {
  if (cli !== "claude") return { state: "silent", detail: `no per-process session file is known for ${cli}` };
  let text: string; try { text = fs.readFileSync(path); } catch { return { state: "silent", detail: `no session file at ${path}` }; }
  let parsed: unknown; try { parsed = JSON.parse(text); } catch { return { state: "silent", detail: `session file at ${path} is not valid JSON` }; }
  if (!isRecord(parsed)) return { state: "silent", detail: `session file at ${path} is not an object` };
  const filePid = typeof parsed.pid === "number" ? parsed.pid : undefined; const procStart = epochMs(parsed.procStart);
  if (filePid !== undefined && filePid !== pid) return { state: "mismatch", detail: `session file at ${path} describes pid ${filePid}, not ${pid}` };
  if (procStart !== undefined && procStart !== startTime) return { state: "mismatch", detail: `session file at ${path} records procStart ${procStart}, registry start ${startTime}: the pid was reused` };
  const sessionId = typeof parsed.sessionId === "string" && parsed.sessionId.trim() !== "" ? parsed.sessionId : undefined;
  if (sessionId === undefined) return { state: "silent", detail: `session file at ${path} has no usable sessionId` };
  if (filePid !== pid || procStart === undefined) return { state: "silent", detail: `session file at ${path} records no usable pid and procStart: the session is not fenced` };
  const kind = typeof parsed.kind === "string" && parsed.kind !== "" ? parsed.kind : undefined;
  const version = typeof parsed.version === "string" && isStrictSemver(parsed.version) ? parsed.version : undefined;
  return { state: "fenced", sessionId, ...(kind === undefined ? {} : { kind }), ...(version === undefined ? {} : { version }) };
}

function verdict(target: RunningIdentityTarget, status: RunningIdentityStatus, detail: string | undefined, rest: Omit<RunningIdentity, "cli" | "pid" | "status" | "detail"> = {}): RunningIdentity {
  return Object.freeze({ cli: target.cli, pid: target.pid, status, ...rest, ...(detail === undefined ? {} : { detail }) });
}

/** Running identity of one registry session. `status` answers whether the running
 * version is known; a `sessionId` is present only when the fence holds. */
export function readRunningIdentity(target: RunningIdentityTarget, fs: RunningIdentityFs = defaultRunningIdentityFs): RunningIdentity {
  const { pid } = target;
  if (!Number.isSafeInteger(pid) || pid <= 0) return verdict(target, "unknown", `pid ${pid} is not a live process id`);
  if (!Number.isFinite(target.startTime) || target.startTime <= 0) return verdict(target, "unknown", `the registry records no start for pid ${pid}, so nothing can be fenced`);
  const linkPath = `/proc/${pid}/exe`;
  const startBefore = procStartTicks(fs, pid);
  if (startBefore === undefined) return verdict(target, "unknown", `no readable /proc/${pid}/stat: the living start of pid ${pid} is not locked`);
  let link: string; try { link = fs.readlinkSync(linkPath); } catch { return verdict(target, "unknown", `no exe link at ${linkPath}: the process is gone`); }
  const replaced = link.endsWith(DELETED_SUFFIX);
  const exePath = replaced ? link.slice(0, -DELETED_SUFFIX.length) : link;
  const probe = probeSessionFile(fs, target.cli, join(target.sessionsDir ?? join(homedir(), ".claude", "sessions"), `${pid}.json`), pid, target.startTime);
  const startAfter = procStartTicks(fs, pid);
  const ids = { exePath, ...(probe.state === "fenced" ? { sessionId: probe.sessionId, ...(probe.kind === undefined ? {} : { sessionKind: probe.kind }) } : {}) };
  // The pid changed generation under the reader: neither source speaks for it.
  if (startAfter !== startBefore) return verdict(target, "unknown", `the start of pid ${pid} moved from ${startBefore} to ${startAfter ?? "nothing"} while it was read: the pid was reused`);
  if (probe.state === "mismatch") return verdict(target, "unknown", probe.detail, ids);
  const fromPath = exePathVersion(target.cli, exePath); const fromFile = probe.state === "fenced" ? probe.version : undefined;
  if (fromPath !== undefined && fromFile !== undefined && fromPath !== fromFile) return verdict(target, "unknown", `the exe path says ${fromPath}, the session file says ${fromFile}`, ids);
  if (replaced) return verdict(target, "exe-replaced", `the exe link of pid ${pid} ends in (deleted): ${exePath}`, ids);
  const version = fromPath ?? fromFile;
  const silent = probe.state === "silent" ? probe.detail : undefined;
  if (version === undefined) return verdict(target, "unknown", `no version in ${exePath}${silent === undefined ? "" : `; ${silent}`}`, ids);
  return verdict(target, "ok", silent, { ...ids, version, evidence: fromPath === undefined ? "session-file" : "exe-path" });
}
