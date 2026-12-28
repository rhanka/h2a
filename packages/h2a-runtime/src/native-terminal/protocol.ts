import type {
  NativeTerminalControllerLease,
  NativeTerminalCreateOptions,
} from "./host.js";

export const NATIVE_TERMINAL_PROTOCOL_VERSION = 1 as const;
export const APPLICATION_FACET_VERSION = 1 as const;

export type ApplicationForeground = Readonly<{
  applicationFacet: "cli" | "shell" | "other" | "unknown";
  applicationIncarnation: string | null;
  foregroundProcessGroup: number | null;
  foregroundRevision: number;
}>;

export const UNKNOWN_APPLICATION_FOREGROUND: ApplicationForeground = Object.freeze({
  applicationFacet: "unknown",
  applicationIncarnation: null,
  foregroundProcessGroup: null,
  foregroundRevision: 0,
});

/** Interpret an additive state from a protocol-v1 host, including older peers. */
export function applicationForeground(state: Partial<ApplicationForeground>): ApplicationForeground {
  const { applicationFacet, applicationIncarnation, foregroundProcessGroup, foregroundRevision } = state;
  if (applicationFacet === undefined || foregroundRevision === undefined ||
      !Number.isSafeInteger(foregroundRevision) || foregroundRevision < 0) return UNKNOWN_APPLICATION_FOREGROUND;
  const validGroup = typeof foregroundProcessGroup === "number" &&
    Number.isSafeInteger(foregroundProcessGroup) && foregroundProcessGroup > 0;
  const validIncarnation = typeof applicationIncarnation === "string" && applicationIncarnation.length > 0;
  switch (applicationFacet) {
    case "cli":
    case "other":
      if (validGroup && validIncarnation) {
        return { applicationFacet, applicationIncarnation, foregroundProcessGroup, foregroundRevision };
      }
      break;
    case "shell":
      if (validGroup && applicationIncarnation === null) {
        return { applicationFacet, applicationIncarnation, foregroundProcessGroup, foregroundRevision };
      }
      break;
    case "unknown":
      return {
        applicationFacet, foregroundRevision,
        applicationIncarnation: validIncarnation ? applicationIncarnation : null,
        foregroundProcessGroup: validGroup ? foregroundProcessGroup : null,
      };
  }
  return UNKNOWN_APPLICATION_FOREGROUND;
}
export const NATIVE_TERMINAL_MAX_REPLAY_BYTES_PER_SESSION = 4 * 1024 * 1024;
// JSON escaping can expand one replay byte to six wire bytes (for example NUL).
export const NATIVE_TERMINAL_MAX_FRAME_BYTES = 32 * 1024 * 1024;
export const NATIVE_TERMINAL_DEFAULT_MAX_SESSIONS = 256;
export const NATIVE_TERMINAL_MAX_SESSIONS = 256;
/** The helper sends this minimum to older hosts. New hosts also enforce it for older callers. */
export const NATIVE_TERMINAL_AUTOMATION_ACTIVITY_FLOOR_MS = 4_000;
export const NATIVE_TERMINAL_DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
/**
 * Soft child respawn may wait up to a bounded graceful-stop timeout plus
 * SIGKILL escalation before spawning the replacement CLI inside the same PTY.
 */
export const NATIVE_TERMINAL_SOFT_RESPAWN_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Interactive replay reads may legitimately serialize a multi-megabyte
 * scrollback. Keep the short generic control timeout above, but give the
 * terminal-follow path its own budget before it reconnects and resumes.
 */
export const NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS = 30_000;
export const NATIVE_TERMINAL_HEALTH_TIMEOUT_MS = 1_000;
export const NATIVE_TERMINAL_MAX_ERROR_MESSAGE_CHARS = 1_024;
export const NATIVE_TERMINAL_MAX_IDENTIFIER_CHARS = 128;
export const NATIVE_TERMINAL_MAX_CONNECTIONS = 64;
export const NATIVE_TERMINAL_MAX_PENDING_RESPONSES_PER_CONNECTION = 64;
export const NATIVE_TERMINAL_MAX_PENDING_RESPONSE_BYTES_PER_CONNECTION =
  NATIVE_TERMINAL_MAX_FRAME_BYTES;
export const NATIVE_TERMINAL_MAX_PENDING_RESPONSE_BYTES_TOTAL =
  2 * NATIVE_TERMINAL_MAX_FRAME_BYTES;

export const NATIVE_TERMINAL_STOP_SIGNALS = [
  "SIGHUP",
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
] as const;
export type NativeTerminalStopSignal =
  (typeof NATIVE_TERMINAL_STOP_SIGNALS)[number];

export function isNativeTerminalStopSignal(
  value: unknown,
): value is NativeTerminalStopSignal {
  return (
    typeof value === "string" &&
    (NATIVE_TERMINAL_STOP_SIGNALS as readonly string[]).includes(value)
  );
}

export type NativeTerminalOperation =
  | "ping"
  | "create"
  | "list"
  | "state"
  | "read-output"
  | "attach-observer"
  | "acquire-controller"
  | "set-controller-responder"
  | "acquire-controller-if-no-recent-human"
  | "acquire-remote-controller-if-no-recent-human"
  | "release-controller"
  | "submit-claude-exit"
  | "chat-control"
  | "validate-remote-operation"
  | "write"
  | "write-if-seq"
  | "resize"
  | "stop"
  | "stop-if-incarnation"
  | "stop-pane-if-current"
  | "respawn-if-incarnation"
  | "snapshot"
  | "read-history";

export type NativePaneStopFence = Readonly<{
  id: string;
  generation: string;
  incarnation: string;
  controllerEpoch: number;
  foregroundRevision: number;
}>;

/** Lines of history one `read-history` request may return. */
export const NATIVE_TERMINAL_MAX_HISTORY_PAGE_LINES = 1_000;

export type NativeTerminalRequest = Readonly<{
  version: typeof NATIVE_TERMINAL_PROTOCOL_VERSION;
  id: string;
  operation: NativeTerminalOperation;
  params?: Readonly<Record<string, unknown>>;
}>;

export type NativeTerminalSuccessResponse = Readonly<{
  version: typeof NATIVE_TERMINAL_PROTOCOL_VERSION;
  id: string;
  ok: true;
  result: unknown;
}>;

export type NativeTerminalErrorResponse = Readonly<{
  version: typeof NATIVE_TERMINAL_PROTOCOL_VERSION;
  id: string;
  ok: false;
  error: Readonly<{
    code: "invalid-request" | "operation-failed";
    message: string;
  }>;
}>;

export type NativeTerminalResponse =
  | NativeTerminalSuccessResponse
  | NativeTerminalErrorResponse;

export type NativeTerminalPing = Readonly<{
  applicationFacetVersion?: typeof APPLICATION_FACET_VERSION;
  launchFence?: boolean;
  softRespawn?: boolean;
  shellGuardedRespawn?: boolean;
  /** The host consumes and scrubs a create `redactFile` (#1140); a client must not send one to a host without it. */
  redactFile?: boolean;
  /** Advertise only if Claude can atomically verify identity, idleness and its active prompt, including during Remote Control. */
  claudeGuardedExit?: boolean;
  hostIsolated?: boolean;
  /** Pane display: the host serves `snapshot` and `read-history`. */
  screenSnapshot?: boolean;
  generation: string;
  hostPid: number;
  protocolVersion: typeof NATIVE_TERMINAL_PROTOCOL_VERSION;
}>;

export type NativeTerminalRespawnOptions = Readonly<{
  id: string;
  generation: string;
  incarnation: string;
  command: string;
  args: ReadonlyArray<string>;
  cwd: string;
  env: Readonly<Record<string, string>>;
  signal?: NativeTerminalStopSignal;
  timeoutMs?: number;
  shellRevision?: number;
}>;

export type NativeTerminalCreateParams = NativeTerminalCreateOptions;
export type NativeTerminalLeaseParams = Readonly<{
  lease: NativeTerminalControllerLease;
}>;

export class NativeTerminalRemoteError extends Error {
  readonly code: NativeTerminalErrorResponse["error"]["code"];

  constructor(error: NativeTerminalErrorResponse["error"]) {
    super(error.message);
    this.name = "NativeTerminalRemoteError";
    this.code = error.code;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseNativeTerminalResponse(
  value: unknown,
): NativeTerminalResponse {
  if (!isRecord(value)) throw new TypeError("response must be an object");
  if (value.version !== NATIVE_TERMINAL_PROTOCOL_VERSION) {
    throw new TypeError("unsupported terminal protocol version");
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > NATIVE_TERMINAL_MAX_IDENTIFIER_CHARS
  ) {
    throw new TypeError(
      `response id must be a non-empty string of at most ${NATIVE_TERMINAL_MAX_IDENTIFIER_CHARS} characters`,
    );
  }
  if (value.ok === true) {
    if (!Object.prototype.hasOwnProperty.call(value, "result")) {
      throw new TypeError("successful response must include a result");
    }
    return value as NativeTerminalSuccessResponse;
  }
  if (value.ok !== false) {
    throw new TypeError("response ok must be a boolean");
  }
  if (!isRecord(value.error)) {
    throw new TypeError("error response must include an error object");
  }
  if (
    value.error.code !== "invalid-request" &&
    value.error.code !== "operation-failed"
  ) {
    throw new TypeError("terminal response error code is invalid");
  }
  if (
    typeof value.error.message !== "string" ||
    value.error.message.length === 0 ||
    value.error.message.length > NATIVE_TERMINAL_MAX_ERROR_MESSAGE_CHARS
  ) {
    throw new TypeError(
      `terminal response error message must contain 1-${NATIVE_TERMINAL_MAX_ERROR_MESSAGE_CHARS} characters`,
    );
  }
  return value as NativeTerminalErrorResponse;
}

export function parseNativeTerminalRequest(value: unknown): NativeTerminalRequest {
  if (!isRecord(value)) throw new TypeError("request must be an object");
  if (value.version !== NATIVE_TERMINAL_PROTOCOL_VERSION) {
    throw new TypeError("unsupported terminal protocol version");
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    value.id.length > NATIVE_TERMINAL_MAX_IDENTIFIER_CHARS
  ) {
    throw new TypeError(
      `request id must be a non-empty string of at most ${NATIVE_TERMINAL_MAX_IDENTIFIER_CHARS} characters`,
    );
  }
  const operations: ReadonlySet<string> = new Set<NativeTerminalOperation>([
    "ping",
    "create",
    "list",
    "state",
    "read-output",
    "attach-observer",
    "acquire-controller",
    "set-controller-responder",
    "acquire-controller-if-no-recent-human",
    "acquire-remote-controller-if-no-recent-human",
    "release-controller",
    "chat-control",
    "validate-remote-operation",
    "write",
    "write-if-seq",
    "resize",
    "stop",
    "stop-if-incarnation",
    "stop-pane-if-current",
    "respawn-if-incarnation",
    "snapshot",
    "read-history",
  ]);
  if (typeof value.operation !== "string" || !operations.has(value.operation)) {
    throw new TypeError("unknown terminal operation");
  }
  if (value.params !== undefined && !isRecord(value.params)) {
    throw new TypeError("request params must be an object");
  }
  return value as NativeTerminalRequest;
}
