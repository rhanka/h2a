import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (process.argv[2]) {
  const { withLockSync } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks");
  const registry = join(process.argv[2], "registry");
  const file = join(registry, "instances.jsonl");
  const row = JSON.stringify({ id: "claude:concurrent", name: "x".repeat(200) }) + "\n";
  withLockSync(join(registry, ".lock"), () => {
    fs.appendFileSync(file, row.slice(0, 169));
    process.send("partial");
    // Keep the writer process alive and its registry lock held until explicit release.
    while (!fs.existsSync(join(registry, "finish-append"))) sleep(10);
    fs.appendFileSync(file, row.slice(169));
    // A second in-flight append whose torn tail fails JSON parsing with a
    // message other than an unterminated string. The completed row keeps the
    // registration shape (an `id`) a real concurrent writer appends.
    fs.appendFileSync(file, '{"id":"claude:second","name":"x"');
    process.send("partial2");
    while (!fs.existsSync(join(registry, "finish-append-2"))) sleep(10);
    fs.appendFileSync(file, "}\n");
  });
  process.disconnect();
} else {
  let lockDeadline;
  let storeRoot;
  process.prependListener("message", (message) => {
    if (message.kind === "resolve_identity") {
      lockDeadline = BigInt(message.deadlineNs);
      storeRoot = message.request?.root;
    }
  });
  const sync = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    const path = fs.readlinkSync(`/proc/self/fd/${fd}`);
    if (/\/identity\/commits\/[^/]+\.tmp\./.test(path)) {
      const startedNs = process.hrtime.bigint();
      const delayedMs = Math.max(0, Number(lockDeadline - startedNs) / 1e6) + 100;
      sleep(delayedMs);
      if (storeRoot) {
        // Instrument the trigger: the test asserts this marker exists and
        // that the wake time crossed the initial lock deadline.
        fs.appendFileSync(join(storeRoot, "fsync-delay.jsonl"), JSON.stringify({
          deadlineNs: lockDeadline.toString(), startedNs: startedNs.toString(),
          wokeNs: process.hrtime.bigint().toString(), delayedMs
        }) + "\n");
      }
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
