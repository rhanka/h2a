// Loaded only by the two fixture mcp-serve processes. Never invoke the wake hook.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import "../../dist/index.js";
import { NotificationDispatcher } from "../../dist/runtime/mcp/notifications.js";
import { SessionRegistry } from "../../dist/runtime/mcp/sessions.js";

const role = process.argv.includes("native") ? "reader" : "provider";
if (role === "reader") {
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
  tick.apply(this, args);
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
