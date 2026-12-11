import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (process.argv[2]) {
  const { withLockSync } = await import("../../dist/runtime/local-files/locks.js");
  const registry = join(process.argv[2], "registry");
  const file = join(registry, "instances.jsonl");
  const row = JSON.stringify({ id: "claude:concurrent", name: "x".repeat(200) }) + "\n";
  withLockSync(join(registry, ".lock"), () => {
    fs.appendFileSync(file, row.slice(0, 169));
    process.send("partial");
    // Keep the writer process alive and its registry lock held until explicit release.
    while (!fs.existsSync(join(registry, "finish-append"))) sleep(10);
    fs.appendFileSync(file, row.slice(169));
  });
  process.disconnect();
} else {
  let lockDeadline;
  process.prependListener("message", (message) => {
    if (message.kind === "resolve_identity") lockDeadline = BigInt(message.deadlineNs);
  });
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (/\/identity\/commits\/[^/]+\.tmp\./.test(path)) {
      sleep(Math.max(0, Number(lockDeadline - process.hrtime.bigint()) / 1e6) + 100);
    }
    return sync(fd);
  };
  syncBuiltinESMExports();
  const send = process.send.bind(process);
  process.send = (message, ...args) => {
    if (message.kind === "identity_resolved") setTimeout(() => send(message, ...args), 75);
    else return send(message, ...args);
  };
}
