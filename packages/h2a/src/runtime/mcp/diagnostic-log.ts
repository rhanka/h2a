/**
 * mcp-serve diagnostic routing (#873): diagnostics go to stderr, which is
 * correct on a pipe (hosts, probes, identity-worker forwarding) but paints
 * over someone else's TUI when stderr is an inherited terminal (Muse). Off
 * a TTY the target stream is returned untouched; on a TTY, lines go to a
 * bounded owner-only log under the h2a state directory instead. The sink is
 * passive: a log failure drops the line, never throws, never uses the TTY.
 */
import { closeSync, fchmodSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { Writable } from "node:stream";

/** Env override for the diagnostic log path (must be absolute). */
export const MCP_SERVE_DIAGNOSTIC_LOG_ENV = "H2A_MCP_SERVE_DIAGNOSTIC_LOG";
/** Default cap per log segment; one rotated `.1` segment is also kept. */
export const MCP_SERVE_DIAGNOSTIC_LOG_MAX_BYTES = 1024 * 1024;

export interface DiagnosticRouteOptions {
  /** Injected TTY check; defaults to the target stream's own `isTTY`. */
  readonly isTTY?: boolean;
  readonly logPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxBytes?: number;
}
type WriteTarget = { write(chunk: string): unknown; readonly isTTY?: unknown };

/** `$XDG_STATE_HOME/h2a/mcp-serve.log` (existing h2a state convention). */
export function diagnosticLogPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env[MCP_SERVE_DIAGNOSTIC_LOG_ENV]?.trim();
  if (override && isAbsolute(override)) return override;
  const xdg = env.XDG_STATE_HOME?.trim();
  const home = env.HOME?.trim();
  const stateHome = xdg && isAbsolute(xdg) ? xdg : join(home && isAbsolute(home) ? home : homedir(), ".local", "state");
  return join(stateHome, "h2a", "mcp-serve.log");
}
/** True when routed diagnostics would hit a TTY (explicit option wins). */
export function diagnosticIsTTY(target: { readonly isTTY?: unknown }, options: DiagnosticRouteOptions = {}): boolean {
  return options.isTTY ?? target.isTTY === true;
}
/** Passthrough off-TTY; bounded owner-only log appends on a TTY. Never throws. */
export function createDiagnosticWriter(target: WriteTarget, options: DiagnosticRouteOptions = {}): (line: string) => void {
  if (!diagnosticIsTTY(target, options)) {
    return (line) => { try { target.write(line); } catch { /* never break the caller */ } };
  }
  const path = options.logPath ?? diagnosticLogPath(options.env ?? process.env);
  const maxBytes = options.maxBytes ?? MCP_SERVE_DIAGNOSTIC_LOG_MAX_BYTES;
  let fd: number | undefined;
  let size = 0;
  let failed = false;
  const open = (): boolean => {
    if (fd !== undefined) return true;
    if (failed) return false;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      fd = openSync(path, "a", 0o600);
      fchmodSync(fd, 0o600);
      size = fstatSync(fd).size;
      return true;
    } catch { failed = true; return false; }
  };
  return (line) => {
    try {
      if (!open() || fd === undefined) return;
      const buf = Buffer.from(line, "utf8");
      if (size > 0 && size + buf.length > maxBytes) {
        closeSync(fd); fd = undefined; renameSync(path, `${path}.1`);
        if (!open() || fd === undefined) return;
      }
      writeSync(fd, buf);
      size += buf.length;
    } catch { /* best-effort diagnostics: drop, never reach the TTY */ }
  };
}
const WRAPPED = Symbol("h2a.diagnosticWrapped");

/** Wrap a diagnostic stream; unchanged off-TTY and when already wrapped. */
export function wrapDiagnosticStream<T extends WriteTarget>(target: T, options: DiagnosticRouteOptions = {}): T {
  if ((target as { [WRAPPED]?: unknown })[WRAPPED] === true || !diagnosticIsTTY(target, options)) return target;
  const write = createDiagnosticWriter(target, { ...options, isTTY: true });
  const wrapped = new Writable({
    write(chunk, _encoding, callback) {
      write(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      callback();
    }
  }) as unknown as T & { [WRAPPED]: boolean };
  wrapped[WRAPPED] = true;
  return wrapped;
}
