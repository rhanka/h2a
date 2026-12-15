import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
export type DesktopCode =
  | "DESKTOP_READY" | "KEYRING_LOCKED" | "KEYRING_UNAVAILABLE" | "KEYRING_TIMEOUT"
  | "KEYRING_CONFIG_INVALID" | "KEYRING_PROBE_INVALID";
export type DesktopResult = { readonly ok: boolean; readonly exitCode: number; readonly code: DesktopCode };
export type NativeReply = { readonly code: number; readonly stdout: string; readonly stderr: string;
  readonly timedOut?: boolean; readonly tooLarge?: boolean };
export type NativeRun = (file: string, args: readonly string[],
  opts: { readonly timeoutMs: number; readonly env: Record<string, string> }) => NativeReply;
export type DesktopDeps = { readonly env: Readonly<Record<string, string | undefined>>;
  readonly run?: NativeRun; readonly now?: () => number; readonly spawn?: typeof spawnSync };
const [BUSCTL, SERVICE] = ["/usr/bin/busctl", "org.freedesktop.secrets"] as const;
const PER_CALL_MS = 400, TOTAL_MS = 900;
const result = (code: DesktopCode, exitCode: number): DesktopResult => ({ ok: exitCode === 0, exitCode, code });
const clean = (v: string | undefined): string => v !== undefined && v !== "" && !/[\s\x00-\x1f\x7f]/.test(v) ? v : "";
const parseReply = (stdout: string, variant: boolean): boolean | undefined => {
  const m = (variant ? /^v b (true|false)\n?$/ : /^b (true|false)\n?$/).exec(stdout);
  return m === null ? undefined : m[1] === "true";
};
const validUnixBus = (v: string): boolean => {
  if (!v.startsWith("unix:") || v.includes(";")) return false;
  const seen = new Set<string>();
  let endpoint = "";
  for (const part of v.slice(5).split(",")) {
    const i = part.indexOf("=");
    const key = i < 0 ? "" : part.slice(0, i);
    const value = i < 0 ? "" : part.slice(i + 1);
    if (value === "" || seen.has(key) || !["path", "abstract", "guid"].includes(key)) return false;
    seen.add(key);
    if (key === "guid" && !/^[0-9a-fA-F]{32}$/.test(value)) return false;
    if (key !== "guid" && !/^(?:[0-9A-Za-z._/\\*-]|%(?!00)[0-9a-fA-F]{2})+$/.test(value)) return false;
    if (key === "path" && !isAbsolute(value.replace(/^%2[fF]/, "/"))) return false;
    if ((key === "path" || key === "abstract") && endpoint === "") endpoint = value;
    else if (key === "path" || key === "abstract") return false;
  }
  return endpoint !== "";
};
const defaultRun = (spawn: typeof spawnSync): NativeRun => (file, args, opts) => {
  const r = spawn(file, [...args], { encoding: "utf8", timeout: opts.timeoutMs, killSignal: "SIGKILL",
    maxBuffer: 4096, shell: false, env: opts.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const err = (r.error as NodeJS.ErrnoException | undefined)?.code;
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "",
    timedOut: err === "ETIMEDOUT", tooLarge: err === "ENOBUFS" || err === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" };
};
export function checkDesktop(deps: DesktopDeps): DesktopResult {
  const rawCollection = clean(deps.env.H2A_SECRET_COLLECTION);
  const collection = /^\/[A-Za-z0-9_]+(\/[A-Za-z0-9_]+)*$/.test(rawCollection) ? rawCollection : "";
  const rawBus = deps.env.DBUS_SESSION_BUS_ADDRESS;
  const busInvalid = rawBus !== undefined && rawBus !== "" &&
    (/[\s\x00-\x1f\x7f]/.test(rawBus) || !validUnixBus(rawBus));
  const busAddress = busInvalid ? "" : clean(rawBus);
  const runtimeDir = clean(deps.env.XDG_RUNTIME_DIR);
  if (collection === "" || busInvalid || (runtimeDir !== "" && !isAbsolute(runtimeDir)) ||
    (busAddress === "" && runtimeDir === "")) {
    return result("KEYRING_CONFIG_INVALID", 78);
  }
  const env: Record<string, string> = { H2A_SECRET_COLLECTION: collection };
  if (busAddress !== "") env.DBUS_SESSION_BUS_ADDRESS = busAddress;
  if (runtimeDir !== "") env.XDG_RUNTIME_DIR = runtimeDir;
  const run = deps.run ?? defaultRun(deps.spawn ?? spawnSync);
  const now = deps.now ?? (() => performance.now());
  const start = now();
  const call = (tail: readonly string[]): NativeReply | undefined => {
    const remaining = Math.floor(TOTAL_MS - (now() - start));
    if (remaining < 1) return undefined;
    const timeoutMs = Math.min(PER_CALL_MS, remaining);
    const reply = run(BUSCTL, ["--user", "--no-pager", "--no-legend", "--auto-start=no",
      "--allow-interactive-authorization=no", `--timeout=${timeoutMs}ms`, ...tail], { timeoutMs, env });
    const overflow = reply.tooLarge === true || reply.stdout.length > 4096 || reply.stderr.length > 4096;
    return !overflow && (reply.timedOut === true || now() - start > TOTAL_MS) ? undefined : reply;
  };
  const classify = (reply: NativeReply, variant: boolean): DesktopResult | boolean => {
    if (reply.tooLarge === true || reply.stdout.length > 4096 || reply.stderr.length > 4096)
      return result("KEYRING_PROBE_INVALID", 78);
    if (reply.timedOut === true) return result("KEYRING_TIMEOUT", 75);
    if (reply.code !== 0) return result("KEYRING_UNAVAILABLE", 75);
    const parsed = parseReply(reply.stdout, variant);
    return parsed === undefined ? result("KEYRING_PROBE_INVALID", 78) : parsed;
  };
  const first = call(["call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
    "NameHasOwner", "s", SERVICE]);
  if (first === undefined) return result("KEYRING_TIMEOUT", 75);
  const present = classify(first, false);
  if (present !== true) return typeof present === "boolean" ? result("KEYRING_UNAVAILABLE", 75) : present;
  const second = call(["call", SERVICE, collection, "org.freedesktop.DBus.Properties", "Get",
    "ss", "org.freedesktop.Secret.Collection", "Locked"]);
  if (second === undefined) return result("KEYRING_TIMEOUT", 75);
  const locked = classify(second, true);
  return typeof locked !== "boolean" ? locked : locked ? result("KEYRING_LOCKED", 75) : result("DESKTOP_READY", 0);
}
