import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";

import type {
  NativeTerminalControllerLease,
  NativeTerminalControllerActivity,
  NativeTerminalControllerOptions,
  NativeTerminalControllerState,
  NativeTerminalCreateOptions,
  NativeTerminalHost,
  NativeTerminalHistoryPage,
  NativeTerminalObserverAttachment,
  NativeTerminalScreenSnapshot,
  NativeTerminalRemoteAcquireResult,
  NativeTerminalReplay,
  NativeTerminalSessionState,
} from "./host.js";
import {
  NATIVE_TERMINAL_DEFAULT_REQUEST_TIMEOUT_MS,
  NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
  NATIVE_TERMINAL_MAX_FRAME_BYTES,
  NATIVE_TERMINAL_PROTOCOL_VERSION,
  NATIVE_TERMINAL_SOFT_RESPAWN_REQUEST_TIMEOUT_MS,
  NativeTerminalRemoteError,
  applicationForeground,
  parseNativeTerminalResponse,
  type NativeTerminalPing,
  type NativeTerminalRequest,
  type NativeTerminalRespawnOptions,
  type NativeTerminalStopSignal,
} from "./protocol.js";
import {
  inspectPrivateNativeTerminalSocket,
  sameNativeTerminalSocket,
} from "./socket-path.js";

type PendingRequest = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
};

function withApplicationForeground(state: NativeTerminalSessionState): NativeTerminalSessionState {
  return { ...state, ...applicationForeground(state) };
}

export class NativeTerminalRequestTimeoutError extends Error {
  readonly operation: NativeTerminalRequest["operation"];
  readonly timeoutMs: number;

  constructor(
    operation: NativeTerminalRequest["operation"],
    timeoutMs: number,
  ) {
    super(`terminal host ${operation} request timed out after ${timeoutMs}ms`);
    this.name = "NativeTerminalRequestTimeoutError";
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export class NativeTerminalClient {
  readonly #socket: Socket;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<string, PendingRequest>();
  #buffer = "";
  #closed = false;

  private constructor(socket: Socket, requestTimeoutMs: number) {
    this.#socket = socket;
    this.#requestTimeoutMs = requestTimeoutMs;
    socket.setNoDelay(true);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#onData(chunk));
    socket.on("error", (error) => this.#fail(error));
    // The host's end-of-stream ends this connection: no response can follow
    // it, and from the next tick on Node turns every write into an EPIPE until
    // 'close' arrives, a loop iteration or more later. Failing closed only on
    // 'close' let a request issued in between reject with Node's raw "This
    // socket has been ended by the other party" instead of this client's own
    // closed-connection error, and kept requests in flight waiting for nothing.
    socket.on("end", () => this.#fail(new Error("terminal host connection closed")));
    socket.on("close", () => this.#fail(new Error("terminal host connection closed")));
  }

  static async connect(
    socketPath: string,
    options: {
      connectTimeoutMs?: number;
      requestTimeoutMs?: number;
    } = {},
  ): Promise<NativeTerminalClient> {
    const expected = await inspectPrivateNativeTerminalSocket(socketPath);
    const connectTimeoutMs = options.connectTimeoutMs ?? 1_000;
    const requestTimeoutMs =
      options.requestTimeoutMs ?? NATIVE_TERMINAL_DEFAULT_REQUEST_TIMEOUT_MS;
    for (const [label, value] of [
      ["connectTimeoutMs", connectTimeoutMs],
      ["requestTimeoutMs", requestTimeoutMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${label} must be a positive safe integer`);
      }
    }
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("terminal host connection timed out"));
      }, connectTimeoutMs);
      timeout.unref();
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.removeListener("connect", onConnect);
        socket.destroy();
        reject(error);
      };
      const onConnect = (): void => {
        void inspectPrivateNativeTerminalSocket(socketPath).then(
          (connected) => {
            if (settled) return;
            if (!sameNativeTerminalSocket(expected, connected)) {
              settled = true;
              clearTimeout(timeout);
              socket.destroy();
              reject(
                new Error("terminal host socket changed while connecting"),
              );
              return;
            }
            settled = true;
            clearTimeout(timeout);
            socket.removeListener("error", onError);
            resolve(new NativeTerminalClient(socket, requestTimeoutMs));
          },
          onError,
        );
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
  }

  ping(timeoutMs = this.#requestTimeoutMs): Promise<NativeTerminalPing> {
    return this.#request("ping", undefined, timeoutMs) as Promise<NativeTerminalPing>;
  }

  async create(options: NativeTerminalCreateOptions): Promise<NativeTerminalSessionState> {
    return withApplicationForeground(await this.#request("create", options) as NativeTerminalSessionState);
  }

  async list(): Promise<ReadonlyArray<NativeTerminalSessionState>> {
    const sessions = await this.#request("list") as ReadonlyArray<NativeTerminalSessionState>;
    return sessions.map(withApplicationForeground);
  }

  async state(id: string): Promise<NativeTerminalSessionState> {
    return withApplicationForeground(await this.#request("state", { id }) as NativeTerminalSessionState);
  }

  async readOutput(
    id: string,
    afterSeq: number,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<NativeTerminalReplay> {
    const replay = await this.#request(
      "read-output",
      { id, afterSeq },
      timeoutMs,
    ) as NativeTerminalReplay;
    return replay.state === undefined ? replay : { ...replay, state: withApplicationForeground(replay.state) };
  }

  /** Pane display: the current screen of a session (host `screenSnapshot`). */
  async snapshot(
    id: string,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<NativeTerminalScreenSnapshot & { readonly state?: NativeTerminalSessionState }> {
    const snapshot = await this.#request("snapshot", { id }, timeoutMs) as NativeTerminalScreenSnapshot & {
      readonly state?: NativeTerminalSessionState;
    };
    return snapshot.state === undefined ? snapshot : { ...snapshot, state: withApplicationForeground(snapshot.state) };
  }

  /** Pane display: a page of the history above the screen of a session. */
  readHistory(
    id: string,
    options: { beforeLine?: number; count: number; atSeq?: number },
    timeoutMs = NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
  ): Promise<NativeTerminalHistoryPage> {
    return this.#request("read-history", { id, ...options }, timeoutMs) as Promise<NativeTerminalHistoryPage>;
  }

  attachObserver(id: string): Promise<NativeTerminalObserverAttachment> {
    return this.#request("attach-observer", { id }) as Promise<NativeTerminalObserverAttachment>;
  }

  acquireController(
    id: string,
    controllerId: string,
    activity: NativeTerminalControllerActivity = "human",
    options: NativeTerminalControllerOptions = {},
  ): Promise<NativeTerminalControllerLease> {
    return this.#request("acquire-controller", { id, controllerId, activity, ...options }) as Promise<NativeTerminalControllerLease>;
  }

  setControllerResponder(
    lease: NativeTerminalControllerLease,
    enabled: boolean,
  ): Promise<{ readonly responderFromSeq?: number } | null> {
    return this.#request("set-controller-responder", { lease, enabled }) as Promise<
      { readonly responderFromSeq?: number } | null
    >;
  }

  acquireAutomationControllerIfNoRecentHuman(
    id: string,
    controllerId: string,
    activityWindowMs: number,
  ): Promise<NativeTerminalControllerLease> {
    return this.#request(
      "acquire-controller-if-no-recent-human",
      { id, controllerId, activityWindowMs },
    ) as Promise<NativeTerminalControllerLease>;
  }

  acquireRemoteControllerIfNoRecentHuman(
    id: string,
    controllerId: string,
    activityWindowMs: number,
  ): Promise<NativeTerminalRemoteAcquireResult> {
    return this.#request(
      "acquire-remote-controller-if-no-recent-human",
      { id, controllerId, activityWindowMs },
    ) as Promise<NativeTerminalRemoteAcquireResult>;
  }

  releaseController(lease: NativeTerminalControllerLease): Promise<NativeTerminalControllerState> {
    return this.#request("release-controller", { lease }) as Promise<NativeTerminalControllerState>;
  }

  async submitClaudeExit(lease: NativeTerminalControllerLease, expected: {
    generation: string; incarnation: string; pid: number; birth: string; sessionId: string; foregroundRevision: number;
  }): Promise<void> {
    await this.#request("submit-claude-exit", { lease, expected });
  }

  chatControl(lease: NativeTerminalControllerLease, action: unknown): Promise<unknown> {
    return this.#request("chat-control", { lease, action });
  }

  async validateRemoteOperation(
    lease: NativeTerminalControllerLease, operation: "sx.input" | "sx.permission",
    decision?: "allow-once" | "allow-always" | "deny",
  ): Promise<boolean> {
    return await this.#request("validate-remote-operation", { lease, operation, decision }) === true;
  }

  async write(lease: NativeTerminalControllerLease, data: string): Promise<void> {
    await this.#request("write", { lease, data });
  }

  writeIfSeq(lease: NativeTerminalControllerLease, expectedSeq: number, data: string): Promise<ReturnType<NativeTerminalHost["writeIfSeq"]>> {
    return this.#request("write-if-seq", { lease, expectedSeq, data }) as Promise<ReturnType<NativeTerminalHost["writeIfSeq"]>>;
  }

  async resize(lease: NativeTerminalControllerLease, cols: number, rows: number): Promise<void> {
    await this.#request("resize", { lease, cols, rows });
  }

  stop(
    lease: NativeTerminalControllerLease,
    signal?: NativeTerminalStopSignal,
  ): Promise<NativeTerminalSessionState> {
    return this.#request(
      "stop",
      signal === undefined ? { lease } : { lease, signal },
    ) as Promise<NativeTerminalSessionState>;
  }

  stopIfIncarnation(
    id: string,
    generation: string,
    incarnation: string,
    signal?: NativeTerminalStopSignal,
  ): Promise<NativeTerminalSessionState> {
    return this.#request(
      "stop-if-incarnation",
      signal === undefined
        ? { id, generation, incarnation }
        : { id, generation, incarnation, signal },
    ) as Promise<NativeTerminalSessionState>;
  }

  stopPaneIfCurrent(fence: import("./protocol.js").NativePaneStopFence): Promise<NativeTerminalSessionState> {
    return this.#request("stop-pane-if-current", fence) as Promise<NativeTerminalSessionState>;
  }

  respawnIfIncarnation(
    options: NativeTerminalRespawnOptions,
    timeoutMs = NATIVE_TERMINAL_SOFT_RESPAWN_REQUEST_TIMEOUT_MS,
  ): Promise<NativeTerminalSessionState> {
    return this.#request(
      "respawn-if-incarnation",
      options,
      timeoutMs,
    ) as Promise<NativeTerminalSessionState>;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#socket.destroy();
    this.#fail(new Error("terminal host client closed"));
  }

  #request(
    operation: NativeTerminalRequest["operation"],
    params?: Readonly<Record<string, unknown>>,
    timeoutMs = this.#requestTimeoutMs,
  ): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("terminal host client is closed"));
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(
        new RangeError("terminal host request timeout must be a positive safe integer"),
      );
    }
    const id = randomUUID();
    const request: NativeTerminalRequest = params === undefined
      ? { version: NATIVE_TERMINAL_PROTOCOL_VERSION, id, operation }
      : { version: NATIVE_TERMINAL_PROTOCOL_VERSION, id, operation, params };
    const frame = `${JSON.stringify(request)}\n`;
    if (Buffer.byteLength(frame) > NATIVE_TERMINAL_MAX_FRAME_BYTES) {
      return Promise.reject(new RangeError("terminal host request exceeds the frame limit"));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        reject(new NativeTerminalRequestTimeoutError(operation, timeoutMs));
      }, timeoutMs);
      timeout.unref();
      this.#pending.set(id, { resolve, reject, timeout });
      this.#socket.write(frame, (error) => {
        if (!error) return;
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        clearTimeout(pending.timeout);
        reject(error);
      });
    });
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.length === 0) continue;
      if (Buffer.byteLength(line) > NATIVE_TERMINAL_MAX_FRAME_BYTES) {
        this.#socket.destroy(new Error("terminal host response exceeds the frame limit"));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.#socket.destroy(new Error("terminal host returned invalid JSON"));
        return;
      }
      let response;
      try {
        response = parseNativeTerminalResponse(parsed);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.#fail(
          new Error(`terminal host returned an invalid response: ${detail}`),
        );
        this.#socket.destroy();
        return;
      }
      const pending = this.#pending.get(response.id);
      if (!pending) continue;
      this.#pending.delete(response.id);
      clearTimeout(pending.timeout);
      if (response.ok) pending.resolve(response.result);
      else pending.reject(new NativeTerminalRemoteError(response.error));
    }
    if (Buffer.byteLength(this.#buffer) > NATIVE_TERMINAL_MAX_FRAME_BYTES) {
      this.#socket.destroy(new Error("terminal host response exceeds the frame limit"));
    }
  }

  #fail(error: Error): void {
    if (!this.#closed) this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.#pending.clear();
  }
}
