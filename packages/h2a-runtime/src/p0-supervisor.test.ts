/**
 * P0 workstation supervisor: bounded backoff recovery independent of views,
 * manual suspension without loops, observable failure state. Simulated PTYs
 * (injected probe/launch/registry), isolated claims. Zero real launches.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { O2_PENDING_REASON, p0BackoffMs, type L5Head } from "./portfolio-l5.js";
import { P0Supervisor, type P0ProbeState } from "./p0-supervisor.js";
import { removeScratch } from "./l5-acceptance-fixtures.js";

const scratchRoots: string[] = [];
afterEach(() => {
  while (scratchRoots.length > 0) removeScratch(scratchRoots.pop()!);
});

function isoRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratchRoots.push(root);
  return root;
}

const SWARM = "f0000000-0000-4000-8000-000000000931";
const K8S = "f0000000-0000-4000-8000-000000001074";

function deadHead(convId: string, generation = 1, extra: Partial<L5Head> = {}): L5Head {
  return {
    convId,
    generation,
    state: "dead",
    deathProof: "pty-reaped",
    admitted: true,
    ...extra,
  };
}

describe("P0 supervisor", () => {
  it("recovers unexpected exits with bounded backoff, then observes live and releases", () => {
    const h2aRoot = isoRoot("l5-p0");
    let now = 10_000_000;
    const probes = new Map<string, P0ProbeState>([
      [SWARM, "dead"],
      [K8S, "dead"],
    ]);
    const launches: Array<{ convId: string; generation: string }> = [];
    const sup = new P0Supervisor({
      owner: "owner",
      nodeId: "node",
      h2aRoot,
      pins: [
        { convId: SWARM, label: "swarm" },
        { convId: K8S, label: "K8s" },
      ],
      verifiedLocalOwner: true,
      now: () => now,
      probe: (pin) => probes.get(pin.convId) ?? "unknown",
      headsFor: (pin) => [deadHead(pin.convId, 1)],
      readRegistry: () => [],
      launch: (pin, generation) => {
        launches.push({ convId: pin.convId, generation });
        return { ok: true, reason: "launched" };
      },
    });
    const first = sup.tick();
    expect(launches).toHaveLength(2);
    expect(first.find((s) => s.convId === SWARM)).toMatchObject({
      status: "recovering",
      attempt: 1,
      nextRetryMs: p0BackoffMs(0),
    });
    // Before the backoff elapses: no new launch.
    now += 500;
    sup.tick();
    expect(launches).toHaveLength(2);
    // Pins observed live: live state, claims released (a later death claims anew).
    probes.set(SWARM, "live");
    probes.set(K8S, "live");
    const live = sup.tick();
    expect(live.find((s) => s.convId === SWARM)).toMatchObject({ status: "live", attempt: 0 });
    probes.set(SWARM, "dead");
    now += 60_000;
    sup.tick();
    expect(launches.filter((l) => l.convId === SWARM)).toHaveLength(2);
  });

  it("suspends manual stops without any relaunch loop (even swarm)", () => {
    const h2aRoot = isoRoot("l5-p0-manual");
    let launches = 0;
    const sup = new P0Supervisor({
      owner: "owner",
      nodeId: "node",
      h2aRoot,
      pins: [{ convId: SWARM, label: "swarm" }],
      verifiedLocalOwner: true,
      probe: () => "dead",
      headsFor: (pin) => [deadHead(pin.convId)],
      readRegistry: () => [
        { convId: SWARM, restorePolicy: "manual", stopIntent: { state: "effect.succeeded" } },
      ],
      launch: () => {
        launches += 1;
        return { ok: true, reason: "launched" };
      },
    });
    for (let i = 0; i < 5; i += 1) sup.tick();
    expect(launches).toBe(0);
    expect(sup.getState()).toMatchObject([
      { convId: SWARM, status: "suspended-manual", lastReason: "stopped-by-owner" },
    ]);
  });

  it("surfaces an observable failed state after exhausting bounded attempts", () => {
    const h2aRoot = isoRoot("l5-p0-fail");
    let now = 20_000_000;
    let launches = 0;
    const sup = new P0Supervisor({
      owner: "owner",
      nodeId: "node",
      h2aRoot,
      pins: [{ convId: K8S, label: "K8s" }],
      verifiedLocalOwner: true,
      maxAttempts: 3,
      now: () => now,
      probe: () => "dead",
      headsFor: (pin) => [deadHead(pin.convId)],
      readRegistry: () => [],
      launch: () => {
        launches += 1;
        return { ok: false, reason: "spawn-error" };
      },
    });
    for (let i = 0; i < 3; i += 1) {
      sup.tick();
      now += 60_000;
    }
    sup.tick();
    expect(launches).toBe(3);
    expect(sup.getState()).toMatchObject([
      { convId: K8S, status: "failed", lastReason: "p0-recovery-exhausted" },
    ]);
  });

  it("holds one creation per generation when two supervisors race (claim serializes)", () => {
    const h2aRoot = isoRoot("l5-p0-race");
    const launches: string[] = [];
    const make = () =>
      new P0Supervisor({
        owner: "owner",
        nodeId: "node",
        h2aRoot,
        pins: [{ convId: SWARM, label: "swarm" }],
        verifiedLocalOwner: true,
        probe: () => "dead",
        headsFor: (pin) => [deadHead(pin.convId, 7)],
        readRegistry: () => [],
        launch: (pin) => {
          launches.push(pin.convId);
          return { ok: true, reason: "launched" };
        },
      });
    make().tick();
    make().tick();
    expect(launches).toEqual([SWARM]);
  });

  it("parks third-party conductors as o2-pending with the visible reason", () => {
    const h2aRoot = isoRoot("l5-p0-o2");
    let launches = 0;
    const sup = new P0Supervisor({
      owner: "owner",
      nodeId: "node",
      h2aRoot,
      pins: [{ convId: K8S, label: "K8s" }],
      verifiedLocalOwner: true,
      probe: () => "dead",
      headsFor: (pin) => [deadHead(pin.convId, 1, { delegator: "third-party" })],
      readRegistry: () => [],
      launch: () => {
        launches += 1;
        return { ok: true, reason: "launched" };
      },
    });
    sup.tick();
    expect(launches).toBe(0);
    expect(sup.getState()).toMatchObject([
      { convId: K8S, status: "o2-pending", lastReason: O2_PENDING_REASON },
    ]);
  });
});
