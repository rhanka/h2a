/**
 * The launch itself: `startJob` must TAKE the slot lease, not merely be able to.
 *
 * Without this, "a lease is taken at launch" is a claim about code someone read.
 * tmux and the gateway are mocked so nothing is spawned and no live service is
 * touched; everything else — the registry write, the lease write, the pane CPU
 * baseline — is the real path.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceStorePortsV1 } from "./lane-store.js";

const startLocalSession = vi.hoisted(() => vi.fn());
const startHeadlessSession = vi.hoisted(() => vi.fn());
const paneTreeCpuMs = vi.hoisted(() => vi.fn());
const paneProcessObservation = vi.hoisted(() => vi.fn());

vi.mock("./tmux.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tmux.js")>();
  return {
    ...actual,
    tmuxAvailable: () => true,
    startLocalSession,
    startHeadlessSession,
    startH2aWindow: () => true,
    localSessionPanePid: () => 4242,
    paneTreeCpuMs,
    paneProcessObservation,
  };
});

// No gateway session is acquired for a test launch (and no live gateway is called).
vi.mock("./gateway-host/daemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gateway-host/daemon.js")>();
  return {
    ...actual,
    meshRunning: () => false,
    acquireLlmMeshSessionEnv: async () => null,
  };
});

// The released cluster-mesh has no workspace-store leaf yet: the probe result is the test's fake binding.
const probeLaneStore = vi.hoisted(() => vi.fn());
vi.mock("./lane-store.js", async (importOriginal) => ({ ...await importOriginal<typeof import("./lane-store.js")>(), probeLaneStore }));
const { startJob } = await import("./index.js");
const { queryLanes, recordLane } = await import("./lane-journal.js");
const { attachLaneStore, laneAuthority } = await import("./lane-store.js");
const { listJobs } = await import("./registry.js");
const { SessionLeaseStore, resolveSessionLeasePath } = await import("./session-lease.js");

const SCRATCH_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".test-scratch",
  "session-lease-launch",
);

let scratch: string;
let previousHome: string | undefined;

beforeEach(() => {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  scratch = mkdtempSync(join(SCRATCH_ROOT, "s-"));
  previousHome = process.env.REMOTE_CLI_CONFIG_HOME;
  process.env.REMOTE_CLI_CONFIG_HOME = scratch;
  startLocalSession.mockReturnValue({
    name: "h2a-job-x",
    slug: "job-x",
    agentPane: "%99",
  });
  startHeadlessSession.mockReturnValue({
    name: "h2a-job-x",
    slug: "job-x",
    agentPane: "%99",
  });
  paneTreeCpuMs.mockReturnValue(12_345);
  paneProcessObservation.mockReturnValue({
    cpuMs: 12_345,
    worker: undefined,
    procView: { currentBootId: "", processes: [] },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  if (previousHome === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
  else process.env.REMOTE_CLI_CONFIG_HOME = previousHome;
  rmSync(scratch, { recursive: true, force: true });
});

/** In-memory store ports fenced like sentropic's local broker: replayed lease, G to G+1 takeover, host-confirmed release and collection. */
function fakeStore(host: ReturnType<typeof laneAuthority>) {
  const leases: { id: string; tree: string; lane: string; generations: number[]; released?: boolean }[] = [];
  const ok = <T>(value: T) => ({ ok: true as const, value });
  const fail = (code: "stale_generation" | "detach_required") => ({ ok: false as const, error: { code, message: code } });
  const held = (id: string, generation: number) => leases.find(lease => lease.id === id && lease.generations.at(-1) === generation);
  const ports: WorkspaceStorePortsV1 = {
    ensure: async (lockHash, _recipe, scope, requestId) => ok({ version: 1, scope, storeKey: lockHash, treeGeneration: `tree-${lockHash}`, reservationId: `reservation-${requestId}`, expiresAtMs: 60_000 }),
    lease: async (handle, owner, generation) => {
      const prior = leases.find(lease => lease.lane === owner.laneId && lease.tree === handle.treeGeneration && !lease.released);
      if (prior && prior.generations.at(-1) !== generation) return fail("stale_generation");
      const lease = prior ?? { id: `lease-${leases.length}`, tree: handle.treeGeneration, lane: owner.laneId, generations: [generation] };
      if (!prior) leases.push(lease);
      return ok({ leaseId: lease.id, mount: { kind: "local", readOnly: true, path: `/fixture-store/${lease.tree}/node_modules` } });
    },
    transfer: async (id, expected, next) => {
      const lease = leases.find(item => item.id === id && !item.released);
      if (lease?.generations.at(-1) === next && lease.generations.at(-2) === expected) return ok(undefined);
      if (!lease || next !== expected + 1 || lease.generations.at(-1) !== expected) return fail("stale_generation");
      return ok(void lease.generations.push(next));
    },
    renew: async (id, generation) => held(id, generation) ? ok({ expiresAtMs: 60_000 }) : fail("stale_generation"),
    release: async (id, generation) => {
      const lease = held(id, generation);
      if (!lease || (!lease.released && !host.detached(lease))) return fail(lease ? "detach_required" : "stale_generation");
      return ok(void (lease.released = true));
    },
    gc: async () => {
      const kept = new Set(leases.filter(lease => !lease.released || !host.collectable({ treeGeneration: lease.tree })).map(lease => lease.tree)).size;
      return ok({ reclaimed: new Set(leases.map(lease => lease.tree)).size - kept, pending: 0, protected: kept, blocked: 0, bytes: 0 });
    },
  };
  return { ports, leases };
}

describe("startJob and the slot lease", () => {
  it("keeps one recoverable lane and one store pin when the agy precheck fails, and replays onto both", async () => {
    const repo = join(scratch, "repo"), scope = { tenant: "fixture", repo: "fixture" }, at = new Date().toISOString();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: repo, encoding: "utf8" });
    execFileSync("git", ["init", "-q", repo]);
    git("commit", "-q", "--allow-empty", "-m", "fixture");
    expect(await (await vi.importActual<typeof import("./lane-store.js")>("./lane-store.js")).probeLaneStore()).toMatchObject({ unavailable: expect.any(String) });
    const store = fakeStore(laneAuthority());
    probeLaneStore.mockResolvedValue({ ports: store.ports, identify: () => ({ lockHash: "f".repeat(64), recipe: {}, scope }) });
    const job = { id: "job-agy", tool: "agy" as const, kind: "local-tmux" as const, cwd: repo, enrolledAt: at, lastSeenAt: at, source: "run" as const,
      role: "job" as const, jobState: "running" as const, task: "fixture task", originCwd: repo, jobScratchpad: scratch };
    for (let attempt = 0; attempt < 2; attempt++) { // The second pass replays the same job.
      expect(await startJob(job)).toMatchObject({ started: false });
      expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
      expect(store.leases).toMatchObject([{ id: "lease-0", generations: [1] }]);
      expect(queryLanes().lanes).toMatchObject([{ id: "job-agy", state: "closed-uncollected", close_reason: "precheck-failed", ownership: "managed", resume_possible: true, lease: { id: "lease-0", generation: 1 } }]);
    }
    const lane = { id: "job-agy", cwd: queryLanes().lanes[0]!.worktree };
    // A fenced takeover keeps the reference: the successor generation replays onto the same lease.
    expect(await store.ports.transfer("lease-0", 1, 2)).toMatchObject({ ok: true });
    recordLane({ ...lane, generation: 2 });
    expect(await attachLaneStore({ ...lane, ownership: "managed" }, probeLaneStore)).toMatchObject({ leaseId: "lease-0" });
    expect(await attachLaneStore({ ...lane, ownership: "caller" }, probeLaneStore)).toEqual({ unavailable: "caller_owned" });
    // Release waits for every reader's detach, predecessors included. Collection also waits for the final close and the merged PR.
    recordLane({ ...lane, detached: ["lease-0:2"], pr_merged: true });
    expect(await store.ports.release("lease-0", 2)).toMatchObject({ error: { code: "detach_required" } });
    recordLane({ ...lane, detached: ["lease-0:1"] });
    expect(await store.ports.release("lease-0", 2)).toEqual({ ok: true, value: undefined });
    expect(await store.ports.gc(scope, 0, true)).toMatchObject({ value: { protected: 1, reclaimed: 0 } });
    recordLane({ ...lane, close_reason: "merged", resume_possible: false });
    expect(await store.ports.gc(scope, 0, true)).toMatchObject({ value: { protected: 0, reclaimed: 1 } });
  });

  it("takes the lease as part of the launch, seeded with the pane's CPU baseline", async () => {
    const result = await startJob({
      id: "job-x",
      tool: "codex",
      kind: "local-tmux",
      cwd: scratch,
      enrolledAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      source: "run",
      role: "job",
      jobState: "running",
      task: "do the thing",
      headless: true,
      originCwd: scratch,
      explicitCwd: scratch, // used as-is: no git worktree is created for the test
    });

    expect(result.started).toBe(true);
    expect(listJobs().map((j) => j.id)).toContain("job-x");

    const lease = new SessionLeaseStore(resolveSessionLeasePath(), {
      now: () => new Date().toISOString(),
    }).forSession("job-x");
    expect(lease).toBeDefined();
    expect(lease!.holder).toBe("h2a:startJob");
    expect(lease!.workspace).toBe(scratch);
    // The baseline is the pane's process TREE, read at launch — the first
    // supervising pass needs it to compute a rate rather than guess.
    expect(lease!.sample?.cpuMs).toBe(12_345);
  });

  it("records the delegating instance as the holder when the launch has one", async () => {
    await startJob({
      id: "job-y",
      tool: "codex",
      kind: "local-tmux",
      cwd: scratch,
      enrolledAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      source: "run",
      role: "job",
      jobState: "running",
      headless: true,
      originCwd: scratch,
      explicitCwd: scratch,
      delegatorInstance: "host:cond",
    });

    const lease = new SessionLeaseStore(resolveSessionLeasePath(), {
      now: () => new Date().toISOString(),
    }).forSession("job-y");
    expect(lease?.holder).toBe("host:cond");
  });
});
