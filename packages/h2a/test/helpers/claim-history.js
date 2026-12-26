import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Historical (including conflicting or damaged) rows are fixtures, never live writes.
export function seedClaimHistory(root, event) {
  const dir = join(root, "governance");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "conductor-claims.jsonl"), JSON.stringify(event) + "\n");
}

// Append a hash-chained version-1 claim/release fixture row with direct-stdio providerEvidence.
export function seedVerifiedClaim(root, event) {
  const dir = join(root, "governance");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "conductor-claims.jsonl");
  let prev = Buffer.alloc(0);
  try { prev = readFileSync(file); } catch { /* empty journal */ }
  const revision = createHash("sha256").update(prev).digest("hex");
  const type = event.type ?? "claim";
  const row = {
    version: 1,
    revision,
    decisionId: randomUUID(),
    type,
    workspaceId: event.workspaceId,
    gitCommonDir: event.gitCommonDir,
    instance: event.instance,
    at: event.at,
    sessionId: event.sessionId ?? "sess:main",
    ...(type === "release" ? { receiver: event.receiver ?? event.instance, switchId: event.switchId ?? `reconcile-${randomUUID()}` } : {}),
    providerEvidence: event.providerEvidence ?? fixtureAttachment(event.instance).providerEvidence
  };
  appendFileSync(file, JSON.stringify(row) + "\n");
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

export function fixtureCheckout(main, lane) {
  const git = (...args) => execFileSync("git", args, {
    cwd: main, env: { PATH: process.env.PATH, HOME: main }, stdio: "pipe",
  });
  git("init", "-q");
  fixtureCommit(main);
  if (lane) git("worktree", "add", "-qb", "fixture-lane", lane);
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
