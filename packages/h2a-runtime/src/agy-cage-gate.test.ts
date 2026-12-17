import { describe, expect, it, vi } from "vitest";
import {
  AGY_CAGE_GATE_MAX_SLOTS,
  admitAgyCageRun,
  reconcileAgyCageGate,
  releaseAgyCageRun,
  resolveAgyCageGateDir,
  type AgyCageGateAdmission,
  type AgyCageGateDeps,
  type AgyCageGateReservation,
  type AgyCageGateStore,
} from "./agy-cage-gate.js";

type Held = "wrapper" | "native";
type FixtureInit = {
  readonly wrapper?: readonly number[];
  readonly native?: readonly number[];
  readonly queued?: readonly AgyCageGateReservation[];
  readonly alive?: readonly number[];
  readonly controls?: Readonly<Record<string, string>>;
};
type GateFixture = {
  readonly deps: AgyCageGateDeps;
  readonly held: Map<number, Held>;
  readonly pending: Map<string, AgyCageGateReservation>;
  heldBy(holder: Held): number;
  /** Resolve the oldest in-flight poll sleep, i.e. let waiters look again. */
  tick(): void;
};

/** Injected fleet fixture: the shared slot files, the queue entries, and pid liveness.
 *  No real flock, systemd, docker or host state is touched. */
function makeGateFixture(init: FixtureInit = {}): GateFixture {
  const held = new Map<number, Held>();
  for (const index of init.wrapper ?? []) held.set(index, "wrapper");
  for (const index of init.native ?? []) held.set(index, "native");
  const pending = new Map<string, AgyCageGateReservation>();
  for (const reservation of init.queued ?? []) pending.set(reservation.id, reservation);
  const alive = new Set<number>(init.alive ?? []);
  const sleepers: (() => void)[] = [];
  let clock = 1_000_000;
  const store: AgyCageGateStore = {
    takeSlot: (index) => {
      if (held.has(index)) return undefined;
      held.set(index, "native");
      return { index, fd: index };
    },
    dropSlot: (slot) => {
      held.delete(slot.index);
    },
    listReservations: () => [...pending.values()],
    putReservation: (reservation) => {
      pending.set(reservation.id, reservation);
    },
    dropReservation: (id) => {
      pending.delete(id);
    },
    readControl: (name) => init.controls?.[name],
  };
  const deps: AgyCageGateDeps = {
    store,
    lane: "c3-lane",
    ownerPid: 4242,
    now: () => clock,
    isAlive: (pid) => alive.has(pid),
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        sleepers.push(() => { clock += ms; resolve(); });
      }),
    pollMs: 1_000,
  };
  return {
    deps,
    held,
    pending,
    heldBy: (holder) => [...held.values()].filter((value) => value === holder).length,
    tick: () => {
      sleepers.shift()?.();
    },
  };
}

/** Observe a pending admission without awaiting it (a queued waiter must NOT settle). */
function track(admission: Promise<AgyCageGateAdmission>): { done: boolean; value?: AgyCageGateAdmission } {
  const state: { done: boolean; value?: AgyCageGateAdmission } = { done: false };
  void admission.then((value) => {
    state.done = true;
    state.value = value;
  });
  return state;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("AGY-CAGE-01 C3 shared fleet gate", () => {
  it("concurrent-admission-atomic: twelve simultaneous admissions stop at six and count each waiter once", async () => {
    // Start with a fresh sequence so the six waiters span 9 -> 10 even in isolation.
    vi.resetModules();
    const { admitAgyCageRun } = await import("./agy-cage-gate.js");
    const gate = makeGateFixture();
    const attempts = Array.from({ length: 12 }, () => track(admitAgyCageRun(gate.deps)));
    await flush();
    await flush();
    expect(attempts.filter((attempt) => attempt.done)).toHaveLength(6);
    expect(gate.held.size).toBe(6);
    expect(gate.pending.size).toBe(6);
    expect(new Set([...gate.pending.values()].map((entry) => entry.queuedAtMs)).size).toBe(1);
    const slots = attempts.flatMap((attempt) => (attempt.value?.ok ? [attempt.value.lease.slot.index] : []));
    expect(slots).toHaveLength(6);
    expect(new Set(slots).size).toBe(6);
    expect(gate.heldBy("native")).toBe(6);
    gate.held.delete(1);
    gate.tick();
    await flush();
    expect(attempts[6]?.value).toMatchObject({ ok: true, lease: { slot: { index: 1 } } });
    expect(attempts.filter((attempt) => attempt.done)).toHaveLength(7);
    expect(gate.held.size).toBe(6);
    expect(gate.pending.size).toBe(5);
    expect(new Set(attempts.flatMap((attempt) => (attempt.value?.ok ? [attempt.value.lease.slot.index] : []))).size).toBe(6);
  });

  it("seventh-agy-waits: a seventh AGY queues on the fleet's six shared slots and enters when one frees", async () => {
    expect(AGY_CAGE_GATE_MAX_SLOTS).toBe(6);
    expect(resolveAgyCageGateDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000)).toBe("/run/user/1000/agy-gate");
    expect(resolveAgyCageGateDir({})).toBeUndefined();
    expect(resolveAgyCageGateDir({ XDG_RUNTIME_DIR: "relative/run" })).toBeUndefined();
    const gate = makeGateFixture({ wrapper: [1, 2, 3, 4, 5, 6] });
    const seventh = track(admitAgyCageRun(gate.deps));
    await flush();
    await flush();
    expect(seventh.done).toBe(false);
    expect(gate.pending.size).toBe(1);
    expect(gate.held.size).toBe(6);
    gate.held.delete(4);
    gate.tick();
    await flush();
    expect(seventh.done).toBe(true);
    expect(seventh.value?.ok && seventh.value.lease.slot.index).toBe(4);
    expect(seventh.value?.ok && seventh.value.lease.waitedMs).toBe(1_000);
    expect(gate.held.get(4)).toBe("native");
    expect(gate.held.size).toBe(6);
    expect(gate.pending.size).toBe(0);
  });

  it("mixed-wrapper-native-cap-six: wrapper-held slots and h2a leases share one cap of six", async () => {
    const gate = makeGateFixture({ wrapper: [1, 2, 3, 4] });
    const fifth = await admitAgyCageRun(gate.deps);
    expect(fifth.ok && fifth.lease.slot.index).toBe(5);
    expect(gate.heldBy("wrapper")).toBe(4);
    expect(gate.heldBy("native")).toBe(1);
    const sixth = await admitAgyCageRun(gate.deps);
    expect(sixth.ok && sixth.lease.slot.index).toBe(6);
    expect(gate.held.size).toBe(6);
    const seventh = track(admitAgyCageRun(gate.deps));
    await flush();
    await flush();
    expect(seventh.done).toBe(false);
    expect(gate.held.size).toBe(6);
    expect(gate.pending.size).toBe(1);
    if (sixth.ok) releaseAgyCageRun(gate.deps, sixth.lease);
    expect(gate.held.size).toBe(5);
    gate.tick();
    await flush();
    expect(seventh.value?.ok && seventh.value.lease.slot.index).toBe(6);
    expect(gate.held.size).toBe(6);
    expect(gate.heldBy("native")).toBe(2);
  });

  it("cancel-waiter: cancelling a queued waiter drops its entry and frees its place", async () => {
    const gate = makeGateFixture({ wrapper: [1, 2, 3, 4, 5, 6] });
    const controller = new AbortController();
    const cancelling = track(admitAgyCageRun(gate.deps, { signal: controller.signal }));
    await flush();
    const survivor = track(admitAgyCageRun(gate.deps));
    await flush();
    expect(cancelling.done).toBe(false);
    expect(survivor.done).toBe(false);
    expect(gate.pending.size).toBe(2);
    controller.abort();
    gate.tick();
    await flush();
    expect(cancelling.done).toBe(true);
    expect(cancelling.value?.ok).toBe(false);
    expect(cancelling.value?.ok === false && cancelling.value.code).toBe("agy-gate-cancelled");
    expect(gate.pending.size).toBe(1);
    gate.held.delete(2);
    gate.tick();
    await flush();
    expect(survivor.value?.ok && survivor.value.lease.slot.index).toBe(2);
    expect(gate.pending.size).toBe(0);
    expect(gate.held.size).toBe(6);
  });

  it("dead-holder-reconciled: a confirmed-dead waiter is reclaimed, a live one keeps its place", async () => {
    const dead: AgyCageGateReservation = { id: "9001-dead", pid: 9001, lane: "orphan", queuedAtMs: 1 };
    const live: AgyCageGateReservation = { id: "9002-live", pid: 9002, lane: "busy", queuedAtMs: 2 };
    const gate = makeGateFixture({ wrapper: [1, 2, 3, 4, 5], queued: [dead, live], alive: [9002] });
    expect(reconcileAgyCageGate(gate.deps)).toEqual(["9001-dead"]);
    expect([...gate.pending.keys()]).toEqual(["9002-live"]);
    expect(reconcileAgyCageGate(gate.deps)).toEqual([]);
    const behindLive = track(admitAgyCageRun(gate.deps));
    await flush();
    await flush();
    expect(behindLive.done).toBe(false);
    expect(gate.held.has(6)).toBe(false);
    gate.pending.delete("9002-live");
    gate.pending.set("9003-dead", { id: "9003-dead", pid: 9003, lane: "orphan-again", queuedAtMs: 3 });
    gate.tick();
    await flush();
    expect(behindLive.value?.ok && behindLive.value.lease.slot.index).toBe(6);
    expect(gate.pending.size).toBe(0);
    expect(gate.held.size).toBe(6);
  });

  it("refuses an absent shared store and a mismatched wrapper directory", async () => {
    expect(await admitAgyCageRun({})).toMatchObject({ ok: false, code: "agy-gate-unavailable" });
    for (const path of ["/", "/run/user/1001", "/other"]) {
      expect(resolveAgyCageGateDir({ XDG_RUNTIME_DIR: path }, 1000)).toBeUndefined();
    }
  });

  it("does not publish a pre-cancelled waiter", async () => {
    const gate = makeGateFixture();
    const put = vi.spyOn(gate.deps.store!, "putReservation");
    expect(await admitAgyCageRun(gate.deps, { signal: AbortSignal.abort() })).toMatchObject({ code: "agy-gate-cancelled" });
    expect(put).not.toHaveBeenCalled();
  });

  it("rechecks quota before leasing a slot freed mid-wait", async () => {
    const controls: Record<string, string> = {};
    const gate = makeGateFixture({ wrapper: [1, 2, 3, 4, 5, 6], controls });
    const waiter = admitAgyCageRun(gate.deps);
    controls["quota-block"] = "2000 depleted";
    gate.held.delete(1);
    gate.tick();
    expect(await waiter).toMatchObject({ ok: false, code: "agy-gate-quota-blocked" });
    expect(gate.pending.size).toBe(0);
    expect(gate.held.has(1)).toBe(false);
  });
});
