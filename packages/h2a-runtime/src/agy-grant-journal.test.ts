import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  advanceAgySlotSync,
  bindAgyProvisionerGrantSync,
  consumeAndReserveAgyGrantSync,
  handoffAgyGoSync,
  persistDurablePrivate,
  readAgyGrantJournalSync,
  revokeAgyGrantSync,
  type AgyGrantJournalDeps,
  type AgySlotState,
} from "./agy-grant-journal.js";
import { h2aTrustApprovalsPath, h2aTrustAuditPath, OnboardingLaunchError } from "./onboarding-core.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture(laneName = "lane-a") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "h2a-agy-journal-test-")));
  tempDirs.push(root);
  const home = join(root, "home");
  const xdgConfig = join(root, "config");
  const xdgState = join(root, "state");
  const journalDir = join(root, "supervisor-state");
  const repoDir = join(home, "src", "repo");
  mkdirSync(repoDir, { recursive: true, mode: 0o755 });
  mkdirSync(xdgConfig, { recursive: true, mode: 0o700 });
  mkdirSync(xdgState, { recursive: true, mode: 0o700 });
  const env: Record<string, string> = { HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_STATE_HOME: xdgState };
  const repo = realpathSync(repoDir);
  const scopeRoot = realpathSync(dirname(repo));
  const git = (args: string[], input?: string) =>
    execFileSync("git", ["-C", repo, ...args], {
      env: { ...env, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
      input,
    }).trim();
  git(["init", "--quiet"]);
  const tree = git(["mktree"], "");
  const identity = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = git(
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    `tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nfixture\n`,
  );
  const addLane = (name: string) => {
    const lane = join(scopeRoot, name);
    git(["worktree", "add", "--quiet", "--detach", lane, commit]);
    return realpathSync(lane);
  };
  const lane = addLane(laneName);
  const journalPath = join(journalDir, "agy-grant-journal.json");
  let nowMs = 1_700_000_000_000;
  const deps = (overrides: Partial<AgyGrantJournalDeps> = {}): AgyGrantJournalDeps => ({
    enabled: true,
    journalPath,
    now: () => nowMs,
    env,
    ...overrides,
  });
  const reserveInput = (runId: string, path = lane, incarnation = "inc-1") => ({
    runId,
    actor: "fixture-conductor",
    scopeRoot,
    path,
    requestFingerprint: `fp-${runId}-${incarnation}`,
    policyBinding: "agy-hydrogen-canary@1:sha256:fixture",
    bootId: "boot-fixture-0001",
    unitName: `h2a-agy-${runId}.scope`,
    incarnation,
    deadlineMs: nowMs + 1_800_000,
  });
  const approvalsFile = h2aTrustApprovalsPath(env);
  const auditFile = h2aTrustAuditPath(env);
  const settingsFile = join(home, ".gemini", "antigravity-cli", "settings.json");
  for (const file of [approvalsFile, auditFile, settingsFile]) mkdirSync(dirname(file), { recursive: true });
  return {
    root,
    home,
    repo,
    scopeRoot,
    lane,
    journalDir,
    journalPath,
    env,
    approvalsFile,
    auditFile,
    settingsFile,
    addLane,
    addWorktree: (target: string) => git(["worktree", "add", "--quiet", "--detach", target, commit]),
    deps,
    reserveInput,
    now: () => nowMs,
    advanceNow: (ms: number) => {
      nowMs += ms;
      return nowMs;
    },
  };
}

describe("AGY provisioner binding and single-slot durable grant journal (inc. 2)", () => {
  it("stays dark by default on every journal operation before touching disk", () => {
    const fx = makeFixture();
    const darkDeps: AgyGrantJournalDeps = { journalPath: fx.journalPath, env: fx.env, now: fx.now };
    const calls = [
      () => bindAgyProvisionerGrantSync({ runId: "r1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 }, darkDeps),
      () => consumeAndReserveAgyGrantSync(fx.reserveInput("r1"), darkDeps),
      () => advanceAgySlotSync({ runId: "r1", incarnation: "inc-1", target: "go-intent" }, darkDeps),
      () => handoffAgyGoSync({ runId: "r1", incarnation: "inc-1" }, () => "ack", darkDeps),
      () => readAgyGrantJournalSync(darkDeps),
    ];
    for (const call of calls) {
      expect(call).toThrowError(expect.objectContaining({ code: "agy-run-trust-disabled" }));
    }
    // Inc 8b: revocation is a safe no-op while the journal is disabled.
    expect(() => revokeAgyGrantSync("r1", darkDeps)).not.toThrow();
    expect(existsSync(fx.journalDir)).toBe(false);
  });

  it("binds a fresh linked worktree outside lane mounts without altering host trust files", () => {
    const fx = makeFixture();
    writeFileSync(fx.settingsFile, JSON.stringify({ trustedWorkspaces: [fx.repo] }));
    writeFileSync(fx.approvalsFile, JSON.stringify({ version: 1, agy: { subtrees: [fx.repo], exact: [] } }));
    writeFileSync(fx.auditFile, `${JSON.stringify({ cli: "agy", action: "approve", scope: "subtree", path: fx.repo })}\n`);
    const snapshot = (dir: string) =>
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .sort()
        .map((entry) => {
          const full = join(dir, entry);
          return [entry, statSync(full).isFile() ? readFileSync(full) : null];
        });
    const homeBefore = snapshot(fx.home);

    const bound = bindAgyProvisionerGrantSync(
      { runId: "run-1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    const laneStat = statSync(fx.lane, { bigint: true });
    expect(bound).toMatchObject({
      runId: "run-1",
      actor: "fixture-conductor",
      scopeRoot: fx.scopeRoot,
      path: fx.lane,
      repo: fx.repo,
      gitCommonDir: realpathSync(join(fx.repo, ".git")),
      dev: laneStat.dev,
      ino: laneStat.ino,
      state: "available",
    });
    expect(statSync(fx.journalDir).mode & 0o777).toBe(0o700);
    expect(statSync(fx.journalPath).mode & 0o777).toBe(0o600);
    expect(snapshot(fx.home)).toEqual(homeBefore);

    // Duplicate runId cannot overwrite an existing bound grant.
    expect(() =>
      bindAgyProvisionerGrantSync(
        { runId: "run-1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 120_000 },
        fx.deps(),
      ),
    ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
  });

  it("rejects journal paths inside lane mounts or repo, invalid worktrees, and owner refusals", () => {
    const fx = makeFixture();
    const insideLane = join(fx.lane, "state", "journal.json");
    const insideRepo = join(fx.repo, "state", "journal.json");
    const insideGit = join(fx.repo, ".git", "journal.json");
    for (const badJournal of [insideLane, insideRepo, insideGit]) {
      expect(() =>
        bindAgyProvisionerGrantSync(
          { runId: "r-bad-j", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
          fx.deps({ journalPath: badJournal }),
        ),
      ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
      expect(existsSync(dirname(badJournal))).toBe(badJournal === insideGit);
    }

    const alias = join(fx.scopeRoot, "lane-alias");
    symlinkSync(fx.lane, alias);
    for (const badPath of [fx.repo, fx.scopeRoot, alias, `${fx.lane}/.`]) {
      expect(() =>
        bindAgyProvisionerGrantSync(
          { runId: "r-bad-p", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: badPath, expiresAtMs: fx.now() + 60_000 },
          fx.deps(),
        ),
      ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
    }

    writeFileSync(fx.approvalsFile, JSON.stringify({ agy: { refused: [fx.scopeRoot] } }));
    expect(() =>
      bindAgyProvisionerGrantSync(
        { runId: "r-refused", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
        fx.deps(),
      ),
    ).toThrowError(expect.objectContaining({ code: "cli-trust-refused" }));
  });

  it("binds a linked worktree nested inside the repository as an internal lane", () => {
    const fx = makeFixture();
    const nested = join(fx.repo, "internal-lane");
    fx.addWorktree(nested);
    const nestedStat = statSync(nested, { bigint: true });
    expect(bindAgyProvisionerGrantSync(
      { runId: "r-nested", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: nested, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    )).toMatchObject({
      runId: "r-nested",
      path: nested,
      repo: fx.repo,
      gitCommonDir: realpathSync(join(fx.repo, ".git")),
      dev: nestedStat.dev,
      ino: nestedStat.ino,
      state: "available",
    });
  });

  it("consumes a grant atomically into the sole slot and prevents double consumption even after settlement and expiry", () => {
    const fx = makeFixture("lane-1");
    const lane2 = fx.addLane("lane-2");
    bindAgyProvisionerGrantSync(
      { runId: "run-1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    bindAgyProvisionerGrantSync(
      { runId: "run-2", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: fx.now() + 120_000 },
      fx.deps(),
    );

    const reserved = consumeAndReserveAgyGrantSync(fx.reserveInput("run-1", fx.lane, "inc-1"), fx.deps());
    expect(reserved.slot).toMatchObject({
      runId: "run-1",
      incarnation: "inc-1",
      state: "reserved",
      settingsHash: reserved.trust.audit.settingsHash,
    });
    expect(JSON.parse(reserved.trust.settingsJson)).toEqual({ trustedWorkspaces: [fx.lane] });
    expect(reserved.trust.audit.settingsWritten).toBe(false);

    // Second run fails because the sole global slot is occupied, and its grant stays available.
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-2", lane2, "inc-2"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "agy-slot-unavailable" }),
    );
    expect(readAgyGrantJournalSync(fx.deps()).grants["run-2"]?.state).toBe("available");

    // Reusing run-1 while slot is occupied also fails.
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-1", fx.lane, "inc-1b"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "agy-slot-unavailable" }),
    );

    // Full lifecycle: reserved -> go-intent -> go-accepted -> stopping -> settled.
    expect(advanceAgySlotSync({ runId: "run-1", incarnation: "inc-1", target: "go-intent" }, fx.deps())?.state).toBe("go-intent");
    expect(advanceAgySlotSync({ runId: "run-1", incarnation: "inc-1", target: "go-accepted" }, fx.deps())?.state).toBe("go-accepted");
    expect(advanceAgySlotSync({ runId: "run-1", incarnation: "inc-1", target: "stopping" }, fx.deps())?.state).toBe("stopping");
    expect(
      advanceAgySlotSync(
        { runId: "run-1", incarnation: "inc-1", target: "settled", emptyProven: true, endpointsClosed: true },
        fx.deps(),
      ),
    ).toBeNull();

    // After clean settlement, run-1 CANNOT be consumed a second time, even after expiry.
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-1", fx.lane, "inc-1c"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "cli-workspace-not-trusted" }),
    );
    fx.advanceNow(90_000);
    const reopened = readAgyGrantJournalSync(fx.deps());
    expect(reopened.slot).toBeNull();
    expect(reopened.tombstones["run-1"]).toMatchObject({ runId: "run-1", state: "consumed" });
    expect(() =>
      bindAgyProvisionerGrantSync(
        { runId: "run-1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
        fx.deps(),
      ),
    ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));

    // Meanwhile run-2 (whose grant was not burned) can now reserve the freed sole slot.
    const second = consumeAndReserveAgyGrantSync(fx.reserveInput("run-2", lane2, "inc-2"), fx.deps());
    expect(second.slot).toMatchObject({ runId: "run-2", state: "reserved" });
  });

  it("retains capacity in quarantine on unproven settlement and enforces no-start proof rules", () => {
    const fx = makeFixture("lane-q");
    const lane2 = fx.addLane("lane-q2");
    bindAgyProvisionerGrantSync(
      { runId: "run-q1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    bindAgyProvisionerGrantSync(
      { runId: "run-q2", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );

    // No-start settlement IS valid from reserved before GO intent.
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-q1", fx.lane, "inc-q1"), fx.deps());
    expect(
      advanceAgySlotSync(
        { runId: "run-q1", incarnation: "inc-q1", target: "settled", noStartProven: true, endpointsClosed: true },
        fx.deps(),
      ),
    ).toBeNull();
    // Tombstone still prevents consuming run-q1 twice after no-start settlement.
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-q1", fx.lane, "inc-q1b"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "cli-workspace-not-trusted" }),
    );

    // Once go-intent is persisted, noStartProven CANNOT settle: slot quarantines and retains capacity!
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-q2", lane2, "inc-q2"), fx.deps());
    advanceAgySlotSync({ runId: "run-q2", incarnation: "inc-q2", target: "go-intent" }, fx.deps());
    expect(() =>
      advanceAgySlotSync(
        { runId: "run-q2", incarnation: "inc-q2", target: "settled", noStartProven: true, endpointsClosed: true },
        fx.deps(),
      ),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("quarantined");

    // Missing emptyProven or endpointsClosed keeps slot quarantined.
    expect(() =>
      advanceAgySlotSync(
        { runId: "run-q2", incarnation: "inc-q2", target: "settled", emptyProven: true, endpointsClosed: false },
        fx.deps(),
      ),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("quarantined");

    // Only explicit verified stop (emptyProven + endpointsClosed) clears quarantine.
    expect(
      advanceAgySlotSync(
        { runId: "run-q2", incarnation: "inc-q2", target: "settled", emptyProven: true, endpointsClosed: true },
        fx.deps(),
      ),
    ).toBeNull();
  });

  it("rechecks directory identity, owner refusals, and revocations under the journal fence", () => {
    const fx = makeFixture("lane-rev");
    const lane2 = fx.addLane("lane-repl");
    bindAgyProvisionerGrantSync(
      { runId: "run-rev", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    revokeAgyGrantSync("run-rev", fx.deps());
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-rev", fx.lane, "inc-1"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "cli-workspace-not-trusted" }),
    );
    expect(readAgyGrantJournalSync(fx.deps()).slot).toBeNull();

    // Replaced worktree directory (changed inode) after bind fails consume cleanly.
    bindAgyProvisionerGrantSync(
      { runId: "run-repl", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    renameSync(lane2, `${lane2}-old`);
    mkdirSync(lane2);
    writeFileSync(join(lane2, ".git"), readFileSync(join(`${lane2}-old`, ".git")));
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-repl", lane2, "inc-2"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "cli-workspace-not-trusted" }),
    );
    expect(readAgyGrantJournalSync(fx.deps()).slot).toBeNull();

    // Owner refusal added after reservation blocks advancing to go-intent.
    const lane3 = fx.addLane("lane-go-refuse");
    bindAgyProvisionerGrantSync(
      { runId: "run-go", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane3, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-go", lane3, "inc-3"), fx.deps());
    writeFileSync(fx.approvalsFile, JSON.stringify({ agy: { refused: [lane3] } }));
    expect(() =>
      advanceAgySlotSync({ runId: "run-go", incarnation: "inc-3", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "cli-trust-refused" }));

    // Revoking an active slot moves it to stopping without releasing capacity.
    revokeAgyGrantSync("run-go", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
  });

  it("survives crashes before and after flush on reopen without double start or early release", () => {
    const fx = makeFixture("lane-crash");
    bindAgyProvisionerGrantSync(
      { runId: "run-c1", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );

    // 1. Crash BEFORE rename during consumeAndReserve (stray .tmp left behind): prior durable state stays intact.
    expect(() =>
      consumeAndReserveAgyGrantSync(
        fx.reserveInput("run-c1", fx.lane, "inc-c1"),
        fx.deps({
          persist: (targetPath) => {
            writeFileSync(`${targetPath}.99999.orphan.tmp`, '{"truncated":', { mode: 0o600 });
            throw new Error("simulated crash before rename");
          },
        }),
      ),
    ).toThrow("simulated crash before rename");
    const afterPreCommitCrash = readAgyGrantJournalSync(fx.deps());
    expect(afterPreCommitCrash.slot).toBeNull();
    expect(afterPreCommitCrash.grants["run-c1"]?.state).toBe("available");
    expect(afterPreCommitCrash.tombstones["run-c1"]).toBeUndefined();

    // 2. Crash AFTER durable commit during consumeAndReserve: reopen sees committed reservation & tombstone!
    expect(() =>
      consumeAndReserveAgyGrantSync(
        fx.reserveInput("run-c1", fx.lane, "inc-c1"),
        fx.deps({
          persist: (targetPath, content) => {
            persistDurablePrivate(targetPath, content);
            throw new Error("simulated crash after fsync");
          },
        }),
      ),
    ).toThrow("simulated crash after fsync");
    const afterCommitCrash = readAgyGrantJournalSync(fx.deps());
    expect(afterCommitCrash.slot).toMatchObject({ runId: "run-c1", incarnation: "inc-c1", state: "reserved" });
    expect(afterCommitCrash.grants["run-c1"]?.state).toBe("consumed");
    expect(afterCommitCrash.tombstones["run-c1"]).toMatchObject({ runId: "run-c1", state: "consumed" });

    // Retry after post-commit crash CANNOT consume the grant twice or double-reserve.
    expect(() => consumeAndReserveAgyGrantSync(fx.reserveInput("run-c1", fx.lane, "inc-c1-retry"), fx.deps())).toThrowError(
      expect.objectContaining({ code: "agy-slot-unavailable" }),
    );

    // 3. Crash BEFORE rename during settlement: slot stays stopping, NO early release!
    advanceAgySlotSync({ runId: "run-c1", incarnation: "inc-c1", target: "go-intent" }, fx.deps());
    advanceAgySlotSync({ runId: "run-c1", incarnation: "inc-c1", target: "stopping" }, fx.deps());
    expect(() =>
      advanceAgySlotSync(
        { runId: "run-c1", incarnation: "inc-c1", target: "settled", emptyProven: true, endpointsClosed: true },
        fx.deps({
          persist: () => {
            throw new Error("simulated crash before settlement flush");
          },
        }),
      ),
    ).toThrow("simulated crash before settlement flush");
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
  });

  it("fails closed on corrupt, truncated, schema-invalid, symlinked, or world-readable journals", () => {
    const fx = makeFixture("lane-corrupt");
    bindAgyProvisionerGrantSync(
      { runId: "run-ok", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    const validRaw = readFileSync(fx.journalPath, "utf8");

    // Truncated JSON
    writeFileSync(fx.journalPath, validRaw.slice(0, 20), { mode: 0o600 });
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));

    // Wrong schema version
    writeFileSync(fx.journalPath, JSON.stringify({ schema: "h2a.agy-grant-journal.v99", slot: null, grants: {}, tombstones: {} }), {
      mode: 0o600,
    });
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));

    // Inconsistent journal: consumed grant without tombstone
    const parsed = JSON.parse(validRaw) as { schema: string; slot: null; grants: Record<string, { state: string }>; tombstones: Record<string, unknown> };
    parsed.grants["run-ok"]!.state = "consumed";
    writeFileSync(fx.journalPath, JSON.stringify(parsed), { mode: 0o600 });
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));

    // Unsafe permissions (0644)
    writeFileSync(fx.journalPath, validRaw, { mode: 0o600 });
    chmodSync(fx.journalPath, 0o644);
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    chmodSync(fx.journalPath, 0o600);

    // Symlinked journal file
    const decoy = join(fx.root, "decoy.json");
    writeFileSync(decoy, validRaw, { mode: 0o600 });
    rmSync(fx.journalPath);
    symlinkSync(decoy, fx.journalPath);
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
  });

  it("serializes journal access under real kernel flock and times out fail-closed when contended", async () => {
    const fx = makeFixture("lane-flock");
    bindAgyProvisionerGrantSync(
      { runId: "run-lock", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    const lockFile = `${fx.journalPath}.lock`;
    const holder = spawn("/bin/bash", ["-c", '( flock 9; printf "LOCKED\\n"; IFS= read -r _ ) 9<>"$LOCK"'], {
      env: { LOCK: lockFile },
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await new Promise<void>((resolveLocked, rejectLocked) => {
        let out = "";
        holder.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("LOCKED")) resolveLocked();
        });
        holder.once("error", rejectLocked);
        holder.once("close", (code) => {
          if (!out.includes("LOCKED")) rejectLocked(new Error(`flock holder exited ${code}`));
        });
      });

      // Contended admission fails closed with typed timeout error without consuming grant.
      let caught: unknown;
      try {
        consumeAndReserveAgyGrantSync(fx.reserveInput("run-lock", fx.lane, "inc-lock"), fx.deps({ lockTimeoutMs: 120 }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(OnboardingLaunchError);
      expect((caught as OnboardingLaunchError).code).toBe("cli-start-lock-timeout");
      expect((caught as OnboardingLaunchError).toRunFailure("run-lock")).toMatchObject({
        kind: "h2a.run.failure",
        state: "not-started",
        code: "cli-start-lock-timeout",
      });
    } finally {
      holder.stdin.end("release\n");
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise<void>((done) => holder.once("close", () => done()));
      }
    }

    // Once external flock releases, consumption succeeds cleanly.
    const admitted = consumeAndReserveAgyGrantSync(fx.reserveInput("run-lock", fx.lane, "inc-lock"), fx.deps());
    expect(admitted.slot).toMatchObject({ runId: "run-lock", state: "reserved" });
  });

  it("caps slot deadline by grant expiry and revalidates worktree identity and grant expiry before GO", () => {
    const fx = makeFixture("lane-f1-a");
    const lane2 = fx.addLane("lane-f1-b");
    const lane3 = fx.addLane("lane-f1-c");
    const lane4 = fx.addLane("lane-f1-d");
    const lane5 = fx.addLane("lane-f1-e");

    // 1. Long caller deadline is capped by shorter grant.expiresAtMs; expiry blocks go-intent.
    const exp1 = fx.now() + 5_000;
    bindAgyProvisionerGrantSync(
      { runId: "run-f1-exp", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: exp1 },
      fx.deps(),
    );
    const res1 = consumeAndReserveAgyGrantSync(fx.reserveInput("run-f1-exp", fx.lane, "inc-1"), fx.deps());
    expect(res1.slot.deadlineMs).toBe(exp1);
    fx.advanceNow(5_000);
    expect(() =>
      advanceAgySlotSync({ runId: "run-f1-exp", incarnation: "inc-1", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(
      advanceAgySlotSync({ runId: "run-f1-exp", incarnation: "inc-1", target: "settled", noStartProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 2. Grant expiry after go-intent blocks go-accepted (even if slot.deadlineMs were inflated on disk).
    const exp2 = fx.now() + 5_000;
    bindAgyProvisionerGrantSync(
      { runId: "run-f1-exp2", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: exp2 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f1-exp2", lane2, "inc-2"), fx.deps());
    advanceAgySlotSync({ runId: "run-f1-exp2", incarnation: "inc-2", target: "go-intent" }, fx.deps());
    const inflated = JSON.parse(readFileSync(fx.journalPath, "utf8")) as { slot: { deadlineMs: number } };
    inflated.slot.deadlineMs = exp2 + 600_000;
    writeFileSync(fx.journalPath, `${JSON.stringify(inflated)}\n`, { mode: 0o600 });
    fx.advanceNow(5_000);
    expect(() =>
      advanceAgySlotSync({ runId: "run-f1-exp2", incarnation: "inc-2", target: "go-accepted" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(
      advanceAgySlotSync({ runId: "run-f1-exp2", incarnation: "inc-2", target: "settled", emptyProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 3. Explicit slot.deadlineMs shorter than grant.expiresAtMs blocks go-intent at slot deadline.
    bindAgyProvisionerGrantSync(
      { runId: "run-f1-short", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane3, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    const shortDeadline = fx.now() + 3_000;
    const res3 = consumeAndReserveAgyGrantSync(
      { ...fx.reserveInput("run-f1-short", lane3, "inc-3"), deadlineMs: shortDeadline },
      fx.deps(),
    );
    expect(res3.slot.deadlineMs).toBe(shortDeadline);
    fx.advanceNow(3_000);
    expect(() =>
      advanceAgySlotSync({ runId: "run-f1-short", incarnation: "inc-3", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(
      advanceAgySlotSync({ runId: "run-f1-short", incarnation: "inc-3", target: "settled", noStartProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 4. Replaced worktree directory (new inode) after reservation blocks go-intent.
    bindAgyProvisionerGrantSync(
      { runId: "run-f1-swap", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane4, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f1-swap", lane4, "inc-4"), fx.deps());
    renameSync(lane4, `${lane4}-old`);
    mkdirSync(lane4);
    writeFileSync(join(lane4, ".git"), readFileSync(join(`${lane4}-old`, ".git")));
    expect(() =>
      advanceAgySlotSync({ runId: "run-f1-swap", incarnation: "inc-4", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
    expect(
      advanceAgySlotSync({ runId: "run-f1-swap", incarnation: "inc-4", target: "settled", noStartProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 5. Broken .git backlink after go-intent blocks go-accepted.
    bindAgyProvisionerGrantSync(
      { runId: "run-f1-git", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane5, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f1-git", lane5, "inc-5"), fx.deps());
    advanceAgySlotSync({ runId: "run-f1-git", incarnation: "inc-5", target: "go-intent" }, fx.deps());
    writeFileSync(join(lane5, ".git"), "gitdir: /nonexistent/broken-worktree\n");
    expect(() =>
      advanceAgySlotSync({ runId: "run-f1-git", incarnation: "inc-5", target: "go-accepted" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
  });

  it("preserves quarantined state on revoke/advance and rejects invalid or unknown slot targets", () => {
    const fx = makeFixture("lane-f2-a");
    const lane2 = fx.addLane("lane-f2-b");
    bindAgyProvisionerGrantSync(
      { runId: "run-f2", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f2", fx.lane, "inc-f2"), fx.deps());
    advanceAgySlotSync({ runId: "run-f2", incarnation: "inc-f2", target: "go-intent" }, fx.deps());
    expect(() =>
      advanceAgySlotSync({ runId: "run-f2", incarnation: "inc-f2", target: "settled", emptyProven: false, endpointsClosed: true }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("quarantined");

    // Revoking a quarantined slot must NOT downgrade quarantine to stopping.
    revokeAgyGrantSync("run-f2", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("quarantined");

    // Advancing quarantined -> stopping or any unknown runtime target must fail closed without poisoning journal.
    for (const badTarget of ["stopping", "go-intent", "go-accepted", "reserved", "quarantined", "bogus-state"] as unknown as AgySlotState[]) {
      expect(() =>
        advanceAgySlotSync({ runId: "run-f2", incarnation: "inc-f2", target: badTarget }, fx.deps()),
      ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
      expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("quarantined");
    }

    // Verified stop settles quarantine, then check invalid transitions across other lifecycle states.
    expect(
      advanceAgySlotSync({ runId: "run-f2", incarnation: "inc-f2", target: "settled", emptyProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    bindAgyProvisionerGrantSync(
      { runId: "run-f2b", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f2b", lane2, "inc-f2b"), fx.deps());
    for (const badTarget of ["go-accepted", "reserved", "unexpected"] as unknown as AgySlotState[]) {
      expect(() =>
        advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: badTarget }, fx.deps()),
      ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    }
    advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: "go-intent" }, fx.deps());
    for (const badTarget of ["go-intent", "reserved", "unexpected"] as unknown as AgySlotState[]) {
      expect(() =>
        advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: badTarget }, fx.deps()),
      ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    }
    advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: "go-accepted" }, fx.deps());
    for (const badTarget of ["go-intent", "go-accepted", "reserved"] as unknown as AgySlotState[]) {
      expect(() =>
        advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: badTarget }, fx.deps()),
      ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    }
    advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: "stopping" }, fx.deps());
    for (const badTarget of ["go-intent", "go-accepted", "reserved", "stopping", "unexpected"] as unknown as AgySlotState[]) {
      expect(() =>
        advanceAgySlotSync({ runId: "run-f2b", incarnation: "inc-f2b", target: badTarget }, fx.deps()),
      ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    }
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
  });

  it("rejects dangling, external, and lane-pointing symlinked journal ancestors before mkdirSync", () => {
    const fx = makeFixture("lane-f3");
    const assertJournalError = (fn: () => unknown) => {
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OnboardingLaunchError);
      expect((caught as OnboardingLaunchError).code).toBe("agy-grant-journal-error");
    };

    // 1. Dangling symlink ancestor must throw typed OnboardingLaunchError, never raw ENOENT.
    const danglingTarget = join(fx.root, "does-not-exist");
    const danglingLink = join(fx.root, "dangling-link");
    symlinkSync(danglingTarget, danglingLink);
    const danglingJournal = join(danglingLink, "sub", "journal.json");
    assertJournalError(() =>
      bindAgyProvisionerGrantSync(
        { runId: "r-f3-dangling", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
        fx.deps({ journalPath: danglingJournal }),
      ),
    );
    assertJournalError(() => readAgyGrantJournalSync(fx.deps({ journalPath: danglingJournal })));
    expect(existsSync(danglingTarget)).toBe(false);

    // 2. External symlink ancestor pointing outside mounts must NOT mkdirSync through the symlink before failing.
    const extTarget = join(fx.root, "external-target");
    mkdirSync(extTarget, { mode: 0o700 });
    const extLink = join(fx.root, "external-link");
    symlinkSync(extTarget, extLink);
    const extJournal = join(extLink, "newdir", "journal.json");
    assertJournalError(() =>
      bindAgyProvisionerGrantSync(
        { runId: "r-f3-ext", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
        fx.deps({ journalPath: extJournal }),
      ),
    );
    assertJournalError(() => readAgyGrantJournalSync(fx.deps({ journalPath: extJournal })));
    expect(existsSync(join(extTarget, "newdir"))).toBe(false);

    // 3. Symlinked ancestor with an existing subdir on target still refuses without creating nested subdir.
    mkdirSync(join(extTarget, "existing"), { mode: 0o700 });
    const nestedExtJournal = join(extLink, "existing", "nested", "journal.json");
    assertJournalError(() => readAgyGrantJournalSync(fx.deps({ journalPath: nestedExtJournal })));
    expect(existsSync(join(extTarget, "existing", "nested"))).toBe(false);

    // 4. Symlinked ancestor pointing inside a lane refuses without creating directories in the lane.
    const laneLink = join(fx.root, "lane-link");
    symlinkSync(fx.lane, laneLink);
    const laneLinkJournal = join(laneLink, "sneaky-state", "journal.json");
    assertJournalError(() =>
      bindAgyProvisionerGrantSync(
        { runId: "r-f3-lane", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
        fx.deps({ journalPath: laneLinkJournal }),
      ),
    );
    expect(existsSync(join(fx.lane, "sneaky-state"))).toBe(false);

    // 5. Regular-file ancestor fails closed with typed error rather than raw ENOTDIR.
    const fileAnc = join(fx.root, "regular-file-anc");
    writeFileSync(fileAnc, "not-a-dir", { mode: 0o600 });
    assertJournalError(() => readAgyGrantJournalSync(fx.deps({ journalPath: join(fileAnc, "sub", "journal.json") })));
  });

  it("fails closed in loadJournal on missing or malformed slot, grant, and tombstone fields", () => {
    const fx = makeFixture("lane-f5");
    bindAgyProvisionerGrantSync(
      { runId: "run-f5", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f5", fx.lane, "inc-f5"), fx.deps());
    const validRaw = readFileSync(fx.journalPath, "utf8");

    const mutateAndAssertRejected = (mutate: (doc: Record<string, unknown>) => void) => {
      const doc = JSON.parse(validRaw) as Record<string, unknown>;
      mutate(doc);
      writeFileSync(fx.journalPath, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
      let caught: unknown;
      try {
        readAgyGrantJournalSync(fx.deps());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OnboardingLaunchError);
      expect((caught as OnboardingLaunchError).code).toBe("agy-grant-journal-error");
    };

    // Corrupt slot fields (including concrete Finding 5 scenario: missing slot.path).
    mutateAndAssertRejected((d) => { d.slot = "not-an-object"; });
    mutateAndAssertRejected((d) => { delete (d.slot as Record<string, unknown>).path; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).path = 42; });
    mutateAndAssertRejected((d) => { delete (d.slot as Record<string, unknown>).scopeRoot; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).actor = ""; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).dev = 123; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).ino = "not-digits"; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).state = "bogus"; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).deadlineMs = "12345"; });
    mutateAndAssertRejected((d) => { (d.slot as Record<string, unknown>).path = "/some/other/path"; });
    mutateAndAssertRejected((d) => { delete (d.tombstones as Record<string, unknown>)["run-f5"]; });

    // Corrupt grant fields.
    mutateAndAssertRejected((d) => { delete ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).expiresAtMs; });
    mutateAndAssertRejected((d) => { delete ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).path; });
    mutateAndAssertRejected((d) => { ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).scopeRoot = ""; });
    mutateAndAssertRejected((d) => { ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).actor = null; });
    mutateAndAssertRejected((d) => { delete ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).repo; });
    mutateAndAssertRejected((d) => { delete ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).gitCommonDir; });
    mutateAndAssertRejected((d) => { ((d.grants as Record<string, Record<string, unknown>>)["run-f5"]!).dev = 99; });

    // Corrupt tombstone fields.
    mutateAndAssertRejected((d) => { (d.tombstones as Record<string, unknown>)["run-f5"] = "bad"; });
    mutateAndAssertRejected((d) => { ((d.tombstones as Record<string, Record<string, unknown>>)["run-f5"]!).runId = "wrong"; });
    mutateAndAssertRejected((d) => { ((d.tombstones as Record<string, Record<string, unknown>>)["run-f5"]!).state = "available"; });
    mutateAndAssertRejected((d) => { delete ((d.tombstones as Record<string, Record<string, unknown>>)["run-f5"]!).atMs; });
    mutateAndAssertRejected((d) => { delete ((d.tombstones as Record<string, Record<string, unknown>>)["run-f5"]!).expiresAtMs; });
  });

  it("linearises GO intent, verifier acceptance, and revocation under a single journal flock", () => {
    const fx = makeFixture("lane-f6-a");
    const lane2 = fx.addLane("lane-f6-b");
    const lane3 = fx.addLane("lane-f6-c");

    // 1. Holds exclusive flock across go-intent persistence -> verifier acceptance -> go-accepted -> onAccepted release.
    bindAgyProvisionerGrantSync(
      { runId: "run-f6a", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f6a", fx.lane, "inc-f6a"), fx.deps());
    const events: string[] = [];
    const result = handoffAgyGoSync(
      { runId: "run-f6a", incarnation: "inc-f6a" },
      (intentSlot, now) => {
        events.push(`accept:${intentSlot.state}`);
        expect(intentSlot.state).toBe("go-intent");
        expect(JSON.parse(readFileSync(fx.journalPath, "utf8")).slot.state).toBe("go-intent");
        expect(() => revokeAgyGrantSync("run-f6a", fx.deps({ lockTimeoutMs: 80 }))).toThrowError(
          expect.objectContaining({ code: "cli-start-lock-timeout" }),
        );
        return { nonce: "nonce-1", acceptedAt: now };
      },
      fx.deps(),
      (committed, ack) => {
        events.push(`release:${committed.state}:${ack.nonce}`);
        expect(committed.state).toBe("go-accepted");
        expect(JSON.parse(readFileSync(fx.journalPath, "utf8")).slot.state).toBe("go-accepted");
        expect(() => revokeAgyGrantSync("run-f6a", fx.deps({ lockTimeoutMs: 80 }))).toThrowError(
          expect.objectContaining({ code: "cli-start-lock-timeout" }),
        );
      },
    );
    expect(result.slot.state).toBe("go-accepted");
    expect(result.accepted.nonce).toBe("nonce-1");
    expect(events).toEqual(["accept:go-intent", "release:go-accepted:nonce-1"]);

    // Once fenced handoff releases flock, revocation is linearised cleanly after acceptance.
    revokeAgyGrantSync("run-f6a", fx.deps());
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("stopping");
    expect(
      advanceAgySlotSync({ runId: "run-f6a", incarnation: "inc-f6a", target: "settled", emptyProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 2. Verifier abort leaves go-intent durably persisted, skips onAccepted, and prevents GO resend.
    bindAgyProvisionerGrantSync(
      { runId: "run-f6b", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane2, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f6b", lane2, "inc-f6b"), fx.deps());
    let releaseCalled = false;
    expect(() =>
      handoffAgyGoSync(
        { runId: "run-f6b", incarnation: "inc-f6b" },
        () => { throw new Error("verifier EOF"); },
        fx.deps(),
        () => { releaseCalled = true; },
      ),
    ).toThrow("verifier EOF");
    expect(releaseCalled).toBe(false);
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-intent");
    expect(() =>
      handoffAgyGoSync({ runId: "run-f6b", incarnation: "inc-f6b" }, () => "retry", fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    expect(
      advanceAgySlotSync({ runId: "run-f6b", incarnation: "inc-f6b", target: "settled", emptyProven: true, endpointsClosed: true }, fx.deps()),
    ).toBeNull();

    // 3. Expiry during verifier acceptance prevents go-accepted commit and skips onAccepted.
    bindAgyProvisionerGrantSync(
      { runId: "run-f6c", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: lane3, expiresAtMs: fx.now() + 5_000 },
      fx.deps(),
    );
    consumeAndReserveAgyGrantSync(fx.reserveInput("run-f6c", lane3, "inc-f6c"), fx.deps());
    let releaseCalledC = false;
    expect(() =>
      handoffAgyGoSync(
        { runId: "run-f6c", incarnation: "inc-f6c" },
        () => {
          fx.advanceNow(5_000);
          return "late-ack";
        },
        fx.deps(),
        () => { releaseCalledC = true; },
      ),
    ).toThrowError(expect.objectContaining({ code: "agy-slot-unavailable" }));
    expect(releaseCalledC).toBe(false);
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("go-intent");
  });

  it("samples clock and revalidates worktree/policy after flock and rejects scopeRoot or sibling-lane journals", async () => {
    const fx = makeFixture("lane-f7-a");
    const siblingInScope = fx.addLane("lane-f7-sib");
    const externalLanesDir = join(fx.root, "external-lanes");
    mkdirSync(externalLanesDir, { recursive: true, mode: 0o700 });
    const siblingOut = join(externalLanesDir, "sibling-out");
    fx.addWorktree(siblingOut);
    const siblingOutReal = realpathSync(siblingOut);
    const siblingOutNested = join(siblingOutReal, "nested-repo");
    mkdirSync(join(siblingOutNested, ".git"), { recursive: true, mode: 0o700 });

    // 1. Journal inside scopeRoot (new or pre-existing 0700 dir) or inside sibling lanes (in or out of scopeRoot, even under a nested .git) is rejected before mkdirSync.
    const scopeExisting = join(fx.scopeRoot, "state-0700");
    mkdirSync(scopeExisting, { mode: 0o700 });
    const badLocations = [
      { path: join(fx.scopeRoot, "state-new", "journal.json"), preExists: false },
      { path: join(scopeExisting, "journal.json"), preExists: true },
      { path: join(siblingInScope, "state", "journal.json"), preExists: false },
      { path: join(siblingOutReal, "state", "journal.json"), preExists: false },
      { path: join(siblingOutNested, "state", "journal.json"), preExists: false },
    ];
    for (const loc of badLocations) {
      expect(() =>
        bindAgyProvisionerGrantSync(
          { runId: "r-f7-loc", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
          fx.deps({ journalPath: loc.path }),
        ),
      ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
      expect(existsSync(dirname(loc.path))).toBe(loc.preExists);
    }

    // 2. Clock sampled AFTER acquiring flock: if clock advances past expiry while waiting on flock, bind fails closed.
    mkdirSync(fx.journalDir, { recursive: true, mode: 0o700 });
    const lockFile = `${fx.journalPath}.lock`;
    writeFileSync(lockFile, "", { mode: 0o600 });
    const runWhileLocked = async (script: string, extraEnv: Record<string, string>, fn: () => void) => {
      const holder = spawn("/bin/bash", ["-c", `( flock 9; printf "LOCKED\\n"; sleep 0.3; ${script} ) 9<>"$LOCK"`], {
        env: { LOCK: lockFile, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        await new Promise<void>((resolveLocked, rejectLocked) => {
          let out = "";
          holder.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString("utf8");
            if (out.includes("LOCKED")) resolveLocked();
          });
          holder.once("error", rejectLocked);
          holder.once("close", (code) => {
            if (!out.includes("LOCKED")) rejectLocked(new Error(`flock holder exited ${code}`));
          });
        });
        fn();
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          await new Promise<void>((done) => holder.once("close", () => done()));
        }
      }
    };

    const marker = join(fx.root, "clock-advanced");
    const t0 = fx.now();
    await runWhileLocked('printf "1" > "$MARKER"', { MARKER: marker }, () => {
      expect(() =>
        bindAgyProvisionerGrantSync(
          { runId: "run-f7-clock", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: t0 + 5_000 },
          fx.deps({ now: () => (existsSync(marker) ? t0 + 60_000 : t0), lockTimeoutMs: 5_000 }),
        ),
      ).toThrowError(expect.objectContaining({ code: "cli-workspace-not-trusted" }));
    });
    expect(readAgyGrantJournalSync(fx.deps()).grants["run-f7-clock"]).toBeUndefined();

    // 3. Owner refusal added while waiting on flock is observed under flock and blocks bind.
    const refusalPayload = JSON.stringify({ agy: { refused: [fx.lane] } });
    await runWhileLocked('printf "%s" "$PAYLOAD" > "$APPROVALS"', { PAYLOAD: refusalPayload, APPROVALS: fx.approvalsFile }, () => {
      expect(() =>
        bindAgyProvisionerGrantSync(
          { runId: "run-f7-refusal", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
          fx.deps({ lockTimeoutMs: 5_000 }),
        ),
      ).toThrowError(expect.objectContaining({ code: "cli-trust-refused" }));
    });
    expect(readAgyGrantJournalSync(fx.deps()).grants["run-f7-refusal"]).toBeUndefined();
  });

  it("covers remaining refusal paths: dir mode, flock/lock-file guards, slot mismatches, missing bindings, and unknown revoke", () => {
    const fx = makeFixture("lane-f4");
    bindAgyProvisionerGrantSync(
      { runId: "run-f4", actor: "fixture-conductor", scopeRoot: fx.scopeRoot, path: fx.lane, expiresAtMs: fx.now() + 60_000 },
      fx.deps(),
    );

    // 1. Directory-mode guard (non-private 0755 journal directory must fail closed).
    chmodSync(fx.journalDir, 0o755);
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    chmodSync(fx.journalDir, 0o700);

    // 2. cli-start-lock-unavailable guards: missing flock tool, symlinked lock file, world-readable lock file.
    expect(() =>
      readAgyGrantJournalSync(fx.deps({ flockCandidates: ["/nonexistent/flock"] })),
    ).toThrowError(expect.objectContaining({ code: "cli-start-lock-unavailable" }));

    const lockFile = `${fx.journalPath}.lock`;
    chmodSync(lockFile, 0o644);
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "cli-start-lock-unavailable" }));
    chmodSync(lockFile, 0o600);

    const lockDecoy = join(fx.root, "lock-decoy");
    writeFileSync(lockDecoy, "", { mode: 0o600 });
    rmSync(lockFile);
    symlinkSync(lockDecoy, lockFile);
    expect(() => readAgyGrantJournalSync(fx.deps())).toThrowError(expect.objectContaining({ code: "cli-start-lock-unavailable" }));
    rmSync(lockFile);

    // 3. Invalid journalPath syntax and invalid clock fail closed with agy-grant-journal-error.
    for (const badPath of ["relative/journal.json", `${fx.journalDir}/../supervisor-state/agy-grant-journal.json`, `${fx.journalDir}/bad*.json`]) {
      expect(() => readAgyGrantJournalSync(fx.deps({ journalPath: badPath }))).toThrowError(
        expect.objectContaining({ code: "agy-grant-journal-error" }),
      );
    }
    expect(() => readAgyGrantJournalSync(fx.deps({ now: () => Number.NaN }))).toThrowError(
      expect.objectContaining({ code: "agy-grant-journal-error" }),
    );

    // 4. Unknown-grant revocation is a safe no-op (inc 8b bridge).
    expect(() => revokeAgyGrantSync("unknown-run-id", fx.deps())).not.toThrow();

    // 5. Missing/invalid reservation bindings refuse without consuming the grant or occupying the slot.
    const baseReserve = fx.reserveInput("run-f4", fx.lane, "inc-f4");
    const badReservations = [
      { ...baseReserve, requestFingerprint: "" },
      { ...baseReserve, policyBinding: "" },
      { ...baseReserve, bootId: "" },
      { ...baseReserve, unitName: "" },
      { ...baseReserve, incarnation: "" },
      { ...baseReserve, deadlineMs: fx.now() },
      { ...baseReserve, deadlineMs: fx.now() - 1 },
      { ...baseReserve, deadlineMs: fx.now() + 0.5 },
    ];
    for (const bad of badReservations) {
      expect(() => consumeAndReserveAgyGrantSync(bad, fx.deps())).toThrowError(
        expect.objectContaining({ code: "cli-workspace-not-trusted" }),
      );
    }
    expect(readAgyGrantJournalSync(fx.deps()).slot).toBeNull();
    expect(readAgyGrantJournalSync(fx.deps()).grants["run-f4"]?.state).toBe("available");

    // 6. Slot runId/incarnation mismatch (both when slot is empty and when slot is occupied).
    expect(() =>
      advanceAgySlotSync({ runId: "run-f4", incarnation: "inc-f4", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    consumeAndReserveAgyGrantSync(baseReserve, fx.deps());
    expect(() =>
      advanceAgySlotSync({ runId: "wrong-run", incarnation: "inc-f4", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    expect(() =>
      advanceAgySlotSync({ runId: "run-f4", incarnation: "wrong-inc", target: "go-intent" }, fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    expect(() =>
      handoffAgyGoSync({ runId: "run-f4", incarnation: "wrong-inc" }, () => "ack", fx.deps()),
    ).toThrowError(expect.objectContaining({ code: "agy-grant-journal-error" }));
    expect(readAgyGrantJournalSync(fx.deps()).slot?.state).toBe("reserved");
  });
});
