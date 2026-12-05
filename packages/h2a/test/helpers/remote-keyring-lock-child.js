// LH-W22 increment 8 — child process of the keyring agent lock proofs.
//
// argv[2] is the config dir. The child imports the compiled lock module, tries
// to take the agent lock of that keyring, writes `acquired` or
// `refused:<reason>` on stdout, then waits for its stdin to close and exits
// WITHOUT releasing: only the operating system gives the lock back.

import { acquireAgentLock } from "../../dist/runtime/remote-agent/keyring-lock.js";

const result = await acquireAgentLock({ configDir: process.argv[2] });
process.stdout.write(result.ok ? "acquired\n" : `refused:${result.reason}\n`);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
