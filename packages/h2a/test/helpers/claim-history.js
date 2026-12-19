import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Historical (including conflicting or damaged) rows are fixtures, never live writes.
export function seedClaimHistory(root, event) {
  const dir = join(root, "governance");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "conductor-claims.jsonl"), JSON.stringify(event) + "\n");
}

// Build a reproducible fixture history without depending on the user's Git identity.
export function fixtureCommit(cwd, message = "fixture") {
  const git = (args, input) => execFileSync("git", args, { cwd, input, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd } }).trim();
  const tree = git(["write-tree"]);
  let parent = "";
  try { parent = "parent " + git(["rev-parse", "--verify", "--quiet", "HEAD"]) + "\n"; }
  catch (error) { if (error.status !== 1) throw error; }
  const person = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = git(["hash-object", "-t", "commit", "-w", "--stdin"],
    `tree ${tree}\n${parent}author ${person}\ncommitter ${person}\n\n${message}\n`);
  git(["update-ref", "HEAD", commit]);
}

// Isolate writer tests from PTY discovery. The transport tests exercise the kernel verifier.
export function fixtureAttachment(instance) {
  const host = instance.split(":")[0];
  return { providerTransport: "stdio", providerEvidence: {
    host, sessionClass: "human", origin: [], attachmentId: "attachment-" + host,
    launchId: "launch-" + host, attemptId: "attempt-" + host,
    agentProcessIdentity: { machineId: "fixture", bootId: "fixture", pidNamespace: "10", nsNet: "11", pid: 42, startTime: 123 },
  } };
}
export const fixtureProvider = session => fixtureAttachment(session.instance).providerEvidence;
