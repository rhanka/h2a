// Loaded only by the fixture mcp-serve processes. Never invoke the wake hook.
import { ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import "../../dist/index.js";
import { NotificationDispatcher } from "../../dist/runtime/mcp/notifications.js";
import { SessionRegistry } from "../../dist/runtime/mcp/sessions.js";
import { applyRecordingErrors, writePidLater } from "./wake-diagnostics.mjs";

// Observe the real helper invocation and result without replacing its driver.
const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, options);
  if (options.args.includes("drive") && options.args.some(arg => arg.endsWith("/native-terminal/op.js"))) {
    appendFileSync(role + ".attempts", "1");
    this.stdout.on("data", chunk => appendFileSync(role + ".outcomes", chunk));
  }
  return result;
};
const role = process.argv.includes("native") ? "reader" : process.env.H2A_NATIVE_TARGET_SESSION ? "companion" : "provider";
if (process.argv[2] === "mcp-serve") writeFileSync(role + ".launch", JSON.stringify({
  args: process.argv.slice(2),
  binding: process.env.H2A_NATIVE_PRESENCE_BINDING,
  cli: process.env.H2A_NATIVE_PRESENCE_PID,
  target: process.env.H2A_NATIVE_TARGET_SESSION,
}));
// Diagnostics only, best effort and off the startup path: lets a failed
// fixture barrier probe this process.
if (process.argv[2] === "mcp-serve") writePidLater(role + ".pid", process.pid);
if (role === "reader") {
  if (existsSync("wake-auto")) process.argv[process.argv.indexOf("native")] = "auto";
  process.stdin.once("end", () => writeFileSync("reader.eof", ""));
  const deadline = Date.now() + 25_000;
  while (!existsSync("start-reader")) {
    if (Date.now() > deadline) throw Error("reader launch barrier timed out");
    await delay(20);
  }
  // Hold repair for the boundary test, leaving the ordinary notification timer running.
  const heartbeat = SessionRegistry.prototype.scheduleHeartbeat;
  SessionRegistry.prototype.scheduleHeartbeat = function (...args) {
    if (!existsSync("hold-repair")) return heartbeat.apply(this, args);
  };
}
const { tick, setOnInboxArrival } = NotificationDispatcher.prototype;
NotificationDispatcher.prototype.setOnInboxArrival = function (fn) {
  if (fn) appendFileSync(role + ".arms", "1");
  return setOnInboxArrival.call(this, fn);
};
let opened;
NotificationDispatcher.prototype.tick = function (...args) {
  if (role === "reader" && existsSync("change-target")) {
    process.env.H2A_NATIVE_TARGET_SESSION = "h2a-elsewhere";
    writeFileSync("changed", "");
  }
  // Diagnostics only: rethrows the exact original value; the capped record is deferred.
  applyRecordingErrors(tick, this, args, role + ".tick-error");
  const [own] = this.followedSessions;
  if (own && !opened) {
    opened = own;
    writeFileSync(role + ".open", JSON.stringify(own));
  }
  if (!opened) return;
  if (!own && !this.registry.holds(opened.sessionId)) writeFileSync(role + ".retired", "");
  if (role === "reader" && existsSync("close-reader") && !existsSync("closed")) {
    this.registry.close(opened.sessionId);
    writeFileSync("closed", "");
  }
  appendFileSync(role + ".ticks", ".");
};
