// Test-only fault-injection preload for mcp-soak (r2 §6.1).
// Loaded via NODE_OPTIONS=--import=<url>. Completely inert when
// H2A_SOAK_FAULT_CONFIG is unset. Never imported by production code.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

function loadConfig() {
  const raw = process.env.H2A_SOAK_FAULT_CONFIG;
  if (!raw || raw.trim().length === 0) return null;
  const trimmed = raw.trim();
  const text = trimmed.startsWith("{") ? trimmed : fs.readFileSync(trimmed, "utf8");
  const parsed = JSON.parse(text);
  return {
    fsErrors: Array.isArray(parsed.fsErrors) ? parsed.fsErrors : [],
    fsLatencyMs: Number.isFinite(parsed.fsLatencyMs) ? Math.max(0, parsed.fsLatencyMs) : 0,
    timingLogPath: typeof parsed.timingLogPath === "string" ? parsed.timingLogPath : null,
    blockMs: Number.isFinite(parsed.blockMs) ? Math.max(0, parsed.blockMs) : 0
  };
}

const config = loadConfig();

if (config) {
  const origAppendSync = fs.appendFileSync.bind(fs);

  const recordTiming = (entry) => {
    if (!config.timingLogPath) return;
    try {
      origAppendSync(config.timingLogPath, `${JSON.stringify({ ts: Date.now(), pid: process.pid, ...entry })}\n`, "utf8");
    } catch {
      // Best-effort fault trace logging only.
    }
  };

  const targetPath = (arg) => {
    if (typeof arg === "string") return arg;
    if (arg instanceof URL) return arg.pathname;
    if (Buffer.isBuffer(arg)) return arg.toString("utf8");
    return "";
  };

  const matchRule = (op, pathArg) => {
    const path = targetPath(pathArg);
    if (!path) return null;
    for (const rule of config.fsErrors) {
      if (Array.isArray(rule.ops) && rule.ops.length > 0 && !rule.ops.includes(op)) continue;
      if (typeof rule.match === "string" && path.includes(rule.match)) return { rule, path };
    }
    return null;
  };

  const makeFsError = (code, op, path) => {
    const err = new Error(`${code}: injected soak fault on ${op} '${path}'`);
    err.code = code;
    err.syscall = op;
    err.path = path;
    return err;
  };

  const busyWait = (ms) => {
    if (ms <= 0) return;
    const until = Date.now() + ms;
    while (Date.now() < until) { /* intentional synthetic delay */ }
  };

  const syncOps = ["readFileSync", "writeFileSync", "statSync", "lstatSync", "openSync", "mkdirSync", "unlinkSync", "renameSync"];
  for (const op of syncOps) {
    const original = fs[op];
    if (typeof original !== "function") continue;
    fs[op] = function soakWrappedSync(...args) {
      const hit = matchRule(op, args[0]);
      if (hit) {
        const delayMs = Number.isFinite(hit.rule.delayMs) ? Math.max(0, hit.rule.delayMs) : config.fsLatencyMs;
        if (delayMs > 0) busyWait(delayMs);
        recordTiming({ op, path: hit.path, code: hit.rule.code, delayMs });
        throw makeFsError(hit.rule.code, op, hit.path);
      }
      if (config.fsLatencyMs > 0) busyWait(config.fsLatencyMs);
      return original.apply(this, args);
    };
  }

  const asyncOps = ["readFile", "writeFile", "stat", "lstat", "open", "mkdir", "unlink", "rename"];
  for (const op of asyncOps) {
    const originalPromise = fsp[op];
    if (typeof originalPromise === "function") {
      fsp[op] = async function soakWrappedPromise(...args) {
        const hit = matchRule(op, args[0]);
        if (hit) {
          const delayMs = Number.isFinite(hit.rule.delayMs) ? Math.max(0, hit.rule.delayMs) : config.fsLatencyMs;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          recordTiming({ op, path: hit.path, code: hit.rule.code, delayMs });
          throw makeFsError(hit.rule.code, op, hit.path);
        }
        if (config.fsLatencyMs > 0) await new Promise((r) => setTimeout(r, config.fsLatencyMs));
        return originalPromise.apply(this, args);
      };
    }

    const originalCb = fs[op];
    if (typeof originalCb === "function") {
      fs[op] = function soakWrappedCb(...args) {
        const hit = matchRule(op, args[0]);
        const cb = args[args.length - 1];
        if (hit && typeof cb === "function") {
          const delayMs = Number.isFinite(hit.rule.delayMs) ? Math.max(0, hit.rule.delayMs) : config.fsLatencyMs;
          const finish = () => {
            recordTiming({ op, path: hit.path, code: hit.rule.code, delayMs });
            cb(makeFsError(hit.rule.code, op, hit.path));
          };
          if (delayMs > 0) setTimeout(finish, delayMs);
          else queueMicrotask(finish);
          return undefined;
        }
        return originalCb.apply(this, args);
      };
    }
  }

  if (config.blockMs > 0 && process.platform !== "win32") {
    process.on("SIGUSR2", () => {
      const start = Date.now();
      busyWait(config.blockMs);
      recordTiming({ op: "syntheticBlock", durationMs: Date.now() - start });
    });
  }

  syncBuiltinESMExports();
}
