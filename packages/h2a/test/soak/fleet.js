// Fake host fleet spawning real built MCP processes over stdio (r1 §6.2, r2 §6.1).
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { assertWorkPath } from "@sentropic/h2a-runtime/scoped-temp";

const FAULT_PRELOAD_URL = pathToFileURL(join(import.meta.dirname, "fault-preload.mjs")).href;

export function createDisposableEnv(baseDir, extra = {}) {
  const safeBase = assertWorkPath(baseDir);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(safeBase, "home"),
    TMPDIR: join(safeBase, "tmp"),
    TMP: join(safeBase, "tmp"),
    TEMP: join(safeBase, "tmp"),
    XDG_RUNTIME_DIR: join(safeBase, "run"),
    XDG_CONFIG_HOME: join(safeBase, "config"),
    XDG_STATE_HOME: join(safeBase, "state"),
    XDG_CACHE_HOME: join(safeBase, "cache"),
    H2A_ROOT: join(safeBase, "store"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(safeBase, "no-bus")}`,
    H2A_MCP_CENTRAL: "1",
    H2A_MCP_CENTRAL_ATTACH_ONLY: "1",
    ...extra
  };
  for (const key of ["HOME", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "H2A_ROOT"]) {
    mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  return env;
}

export function startMcpClient({
  hostProfile,
  command = process.execPath,
  args,
  env,
  cwd,
  timeoutMs = 5000,
  faultConfig = null
}) {
  const childEnv = { ...env };
  if (faultConfig) {
    const existing = childEnv.NODE_OPTIONS ? `${childEnv.NODE_OPTIONS} ` : "";
    childEnv.NODE_OPTIONS = `${existing}--import=${FAULT_PRELOAD_URL}`;
    childEnv.H2A_SOAK_FAULT_CONFIG = typeof faultConfig === "string" ? faultConfig : JSON.stringify(faultConfig);
  }
  const child = spawn(command, args, {
    cwd: cwd ?? env.HOME,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"]
  });

  let nextId = 1;
  let closing = false;
  let closed = false;
  let exitedBeforeEof = false;
  let exitCode = null;
  let signal = null;
  let stderr = "";
  let initializeLatencyMs = null;
  let initializeResult = null;
  let initializeError = null;
  let listChangedCount = 0;
  const notifications = [];
  const errors = [];
  const pending = new Map();

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      errors.push(`non_json_stdout: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }
    if (msg.id === null && msg.error) {
      initializeError = msg.error;
      errors.push(`rpc_error: ${msg.error.message ?? JSON.stringify(msg.error)}`);
      rejectAllPending(new Error(msg.error.message ?? "rpc_error"));
      return;
    }
    if (msg.method) {
      notifications.push(msg);
      if (msg.method === "notifications/tools/list_changed") listChangedCount++;
    }
  });

  const exited = once(child, "close").then(([code, sig]) => {
    closed = true;
    exitCode = code;
    signal = sig;
    if (!closing) exitedBeforeEof = true;
    rl.close();
    rejectAllPending(new Error(`process_exited:${code ?? sig}`));
    return { code, signal: sig };
  });

  const sendRaw = (payload) => {
    if (closed || !child.stdin.writable) return false;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  };

  const request = (method, params = {}, reqTimeoutMs = timeoutMs) => {
    if (closed) return Promise.reject(new Error(`process_already_exited:${exitCode ?? signal}`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`rpc_timeout:${method}:${reqTimeoutMs}ms`));
      }, reqTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      if (!sendRaw({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`stdin_closed:${method}`));
      }
    });
  };

  const initialize = async (reqTimeoutMs = timeoutMs) => {
    const start = performance.now();
    try {
      const response = await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: `soak-${hostProfile.id}`, version: "1.0.0" }
      }, reqTimeoutMs);
      initializeLatencyMs = Math.round(performance.now() - start);
      if (response.error) {
        initializeError = response.error;
        return { ok: false, latencyMs: initializeLatencyMs, error: response.error };
      }
      initializeResult = response.result;
      sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
      return { ok: true, latencyMs: initializeLatencyMs, result: response.result };
    } catch (error) {
      initializeLatencyMs = Math.round(performance.now() - start);
      initializeError = initializeError ?? { message: error instanceof Error ? error.message : String(error) };
      return { ok: false, latencyMs: initializeLatencyMs, error: initializeError };
    }
  };

  const listTools = (reqTimeoutMs = timeoutMs) => request("tools/list", {}, reqTimeoutMs);
  const callTool = (name, toolArgs = {}, reqTimeoutMs = timeoutMs) =>
    request("tools/call", { name, arguments: toolArgs }, reqTimeoutMs);

  const close = async (graceMs = 1500) => {
    if (closed) return { code: exitCode, signal };
    closing = true;
    try { child.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => {
      if (!closed) {
        try { child.kill("SIGTERM"); } catch { /* already exited */ }
      }
    }, graceMs);
    const killTimer = setTimeout(() => {
      if (!closed) {
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
      }
    }, graceMs + 1000);
    timer.unref?.();
    killTimer.unref?.();
    try {
      return await exited;
    } finally {
      clearTimeout(timer);
      clearTimeout(killTimer);
    }
  };

  const waitForExit = async (waitMs = 500) => {
    if (closed) return true;
    const timer = new Promise((resolve) => {
      const id = setTimeout(() => resolve(false), waitMs);
      id.unref?.();
    });
    return Promise.race([exited.then(() => true), timer]);
  };

  return {
    host: hostProfile.id,
    child,
    initialize,
    listTools,
    callTool,
    waitForExit,
    close,
    snapshot: () => ({
      host: hostProfile.id,
      transport: hostProfile.transport,
      initialized: initializeResult !== null,
      initializeLatencyMs,
      initializeError,
      listChangedCount,
      notificationsCount: notifications.length,
      errors: [...errors],
      stderr: stderr.slice(0, 2000),
      exitedBeforeEof,
      exitCode,
      signal
    })
  };
}

export function createFleet({ hostProfile, size = 1, ...clientOptions }) {
  const clients = [];
  for (let i = 0; i < size; i++) {
    clients.push(startMcpClient({ hostProfile, ...clientOptions }));
  }
  return {
    clients,
    closeAll: () => Promise.all(clients.map((c) => c.close()))
  };
}
