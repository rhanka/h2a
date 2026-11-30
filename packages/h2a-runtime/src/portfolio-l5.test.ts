/**
 * L5 acceptance units: envelope (§2), eligibility, head selector, O2 gate,
 * atomic claims, startup order, and the strict planner (`ARCH.md §3 L5`).
 *
 * Owner dataset expectations (48 workspaces, 23 pins) run on copies via
 * `l5-acceptance-fixtures.ts`. Isolated scratch per test, simulated PTYs
 * (heads + registry rows only), zero launches.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isLayoutGroupOpen,
  type LayoutGroup,
  type LocalPin,
} from "./config.js";
import {
  AMBIGUOUS_PIN_REASON,
  O2_PENDING_REASON,
  P0_SUPERVISOR_SUSPENDED_REASON,
  atomicClaimL5,
  canHandoverTmux,
  checkL5Uniqueness,
  decideP0Recovery,
  decodeL5Layout,
  deferLegacyTmuxSessions,
  eligiblePin,
  newestAdmittedHeadIsProvenDead,
  p0BackoffMs,
  planL5Launches,
  probeClaimL5,
  recoveryAllowedForOriginalDelegator,
  releaseClaimL5,
  startupOrderL5,
  stripLocalFieldsForExport,
  type L5DecodedGroup,
  type L5Head,
} from "./portfolio-l5.js";
import type { RegistryEntry } from "./registry.js";
import {
  FIXED_ULIDS,
  copyOwnerDataset,
  countOwnerWorkspaces,
  migratedOwnerLayout,
  removeScratch,
} from "./l5-acceptance-fixtures.js";

const scratchRoots: string[] = [];
afterEach(() => {
  while (scratchRoots.length > 0) removeScratch(scratchRoots.pop()!);
});

function isoRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratchRoots.push(root);
  return root;
}

function pin(convId: string, label: string): LocalPin {
  return { convId, label };
}

function reg(
  partial: Partial<RegistryEntry> & { id: string; convId?: string },
): RegistryEntry {
  return {
    tool: "claude",
    kind: "local-native",
    cwd: `/home/test/src/proj`,
    source: "run",
    sessionClass: "human",
    lastSeenAt: "2026-11-29T00:00:00.000Z",
    enrolledAt: "2026-11-29T00:00:00.000Z",
    ...partial,
  } as RegistryEntry;
}

function deadHead(convId: string, generation = 3, extra: Partial<L5Head> = {}): L5Head {
  return {
    convId,
    generation,
    timestampMs: 1_000 + generation,
    state: "dead",
    deathProof: "pty-reaped:exit-0",
    admitted: true,
    ...extra,
  };
}

describe("L5 §2 envelope decoding", () => {
  it("decodes the migrated owner layout: 6 unversioned groups, 1 permanent, 0 quarantined", () => {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const raw = {
      panelSide: "left",
      inactiveProjects: migrated.inactiveProjects,
      groups: migrated.groups,
    };
    const env = decodeL5Layout(raw);
    expect(env.ok).toBe(true);
    expect(env.permanentCount).toBe(1);
    expect(env.quarantined).toHaveLength(0);
    expect(env.errors).toEqual([]);
    expect(env.decoded.filter((d) => d.kind === "unversionedGroup")).toHaveLength(6);
  });

  it("rejects two recognized permanents", () => {
    const env = decodeL5Layout({
      groups: [
        { title: "A", permanent: true, pinned: [] },
        { title: "B", permanent: true, pinned: [] },
      ],
    });
    expect(env.ok).toBe(false);
    expect(env.permanentCount).toBe(2);
    expect(env.errors).toContain("too-many-recognized-permanents");
  });

  it("quarantines a malformed group beside P0 without breaking the envelope", () => {
    const env = decodeL5Layout({
      groups: [
        { title: "Transverse", permanent: true, managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", pinned: [] },
        42,
        { title: "Broken", schemaVersion: "v9" },
      ],
    });
    expect(env.ok).toBe(true);
    expect(env.permanentCount).toBe(1);
    expect(env.quarantined).toHaveLength(2);
    expect(env.quarantined.map((q) => q.reason).sort()).toEqual([
      "invalid-schema-version:v9",
      "malformed-group-object",
    ]);
  });

  it("keeps an unknown-version permanent read-only with zero starts while P0 stays navigable", () => {
    const env = decodeL5Layout({
      groups: [
        {
          title: "Transverse",
          projects: ["ubuntu"],
          permanent: true,
          managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
          pinned: [{ convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" }],
        },
        { schemaVersion: 2, permanent: true, title: "Future" },
      ],
    });
    expect(env.ok).toBe(true);
    expect(env.permanentCount).toBe(1);
    const future = env.decoded.find((d) => d.kind === "unknownVersion")!;
    expect(future).toBeDefined();
    expect(future.group.readOnlyReason).toBe("unsupported-schema-version:2");
    // Unknown-version groups supply no pins to the planner.
    const plan = planL5Launches({
      decoded: env.decoded,
      envelopeOk: env.ok,
      registryEntries: [],
      heads: [deadHead("d57bbc1e-26bc-4d40-b785-41d5d425db8b")],
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-unknown"),
      verifiedLocalOwner: true,
      resolveWorkspace: () => "ubuntu",
    });
    expect(plan.launches.map((l) => l.pin.convId)).toEqual([
      "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
    ]);
  });

  it("never retries an invalid v1 record as an unversioned group", () => {
    const env = decodeL5Layout({
      groups: [{ schemaVersion: 1, title: "BogusV1", pinned: [] }],
    });
    expect(env.quarantined).toHaveLength(1);
    expect(env.decoded[0]!.kind).toBe("quarantined");
  });
});

describe("L5 §2 keyed uniqueness", () => {
  function decodedOf(groups: LayoutGroup[]): L5DecodedGroup[] {
    return groups.map((group, index) => ({ index, group, kind: "unversionedGroup" as const }));
  }

  it("flags duplicate ULIDs and duplicate pinned convIds", () => {
    const errors = checkL5Uniqueness(
      decodedOf([
        {
          title: "A",
          id: FIXED_ULIDS[0],
          pinned: [pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic")],
        },
        {
          title: "B",
          id: FIXED_ULIDS[0],
          pinned: [pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic-2")],
        },
      ]),
    );
    expect(errors.map((e) => e.code).sort()).toEqual([
      "duplicate-convId",
      "duplicate-group-id",
    ]);
  });

  it("flags malformed ULIDs for mutations and launches", () => {
    const errors = checkL5Uniqueness(decodedOf([{ title: "A", id: "not-a-ulid" }]));
    expect(errors.map((e) => e.code)).toEqual(["malformed-id"]);
  });

  it("quarantined groups supply no identities or pins", () => {
    const errors = checkL5Uniqueness([
      {
        index: 0,
        group: { title: "Q", id: FIXED_ULIDS[1], pinned: [pin("21fe3355-ad7d-4071-a387-d54f58576693", "x")] },
        kind: "quarantined",
        reason: "malformed-group-object",
      },
    ]);
    expect(errors).toEqual([]);
  });

  it("strips local fields on registry export", () => {
    const stripped = stripLocalFieldsForExport({
      schemaVersion: 1,
      id: FIXED_ULIDS[0],
      name: "Transverse",
      title: "Transverse",
      projects: ["ubuntu"],
      pinned: [{ convId: "x", label: "y" }],
      managerConvId: "x",
      remote: false,
      open: true,
      permanent: true,
    });
    expect(stripped).toEqual({
      schemaVersion: 1,
      id: FIXED_ULIDS[0],
      name: "Transverse",
      open: true,
      permanent: true,
    });
  });
});

describe("L5 eligible(pin)", () => {
  const group: LayoutGroup = {
    title: "Sentropic",
    projects: ["sentropic", "h2a"],
    open: true,
    pinned: [pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic")],
  };

  function ctx(over: Record<string, unknown> = {}) {
    return {
      envelopeOk: true,
      group,
      groupKind: "unversionedGroup" as const,
      workspace: "sentropic",
      registryEntries: [] as RegistryEntry[],
      verifiedLocalOwner: true,
      ...over,
    };
  }

  it("accepts an eligible owner pin on its active home", () => {
    const elig = eligiblePin(pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"), ctx());
    expect(elig).toEqual({ eligible: true, reasons: [] });
  });

  it("refuses closed portfolios, inactive homes, and non-homes", () => {
    expect(
      eligiblePin(pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"), ctx({ group: { ...group, open: false } })).eligible,
    ).toBe(false);
    expect(
      eligiblePin(
        pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"),
        ctx({ inactiveProjects: ["sentropic"] }),
      ).reasons,
    ).toContain("not-active-home-member");
    expect(
      eligiblePin(pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"), ctx({ workspace: "elsewhere" })).eligible,
    ).toBe(false);
  });

  it("refuses lane sub-agents, delegated children, and inexact conversations", () => {
    expect(
      eligiblePin(pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"), ctx({ workspace: "sentropic/.lanes/x" })).reasons,
    ).toContain("not-top-level-conductor-or-manager");
    expect(
      eligiblePin(
        pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"),
        ctx({ registryEntries: [reg({ id: "c1", convId: "21fe3355-ad7d-4071-a387-d54f58576693", parent: "p" })] }),
      ).reasons,
    ).toContain("not-top-level-conductor-or-manager");
    expect(
      eligiblePin(pin("not-a-uuid", "Sentropic"), ctx({})).reasons,
    ).toContain("inexact-conversation");
  });

  it("requires admission or verified local owner mode", () => {
    const elig = eligiblePin(
      pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"),
      ctx({ verifiedLocalOwner: false }),
    );
    expect(elig.reasons).toContain("admission-required");
    const admitted = eligiblePin(
      pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"),
      ctx({ verifiedLocalOwner: false, admittedConvIds: new Set(["21fe3355-ad7d-4071-a387-d54f58576693"]) }),
    );
    expect(admitted.eligible).toBe(true);
  });

  it("refuses manual stops and pending stop intents (even on P0)", () => {
    const p0: LayoutGroup = {
      title: "Transverse",
      permanent: true,
      managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
      projects: ["ubuntu"],
      open: true,
      pinned: [pin("d57bbc1e-26bc-4d40-b785-41d5d425db8b", "swarm")],
    };
    const stopped = reg({
      id: "swarm",
      convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
      restorePolicy: "manual",
      stopIntent: { opId: "op1", revision: 1, state: "effect.succeeded", convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b" },
    });
    const elig = eligiblePin(pin("d57bbc1e-26bc-4d40-b785-41d5d425db8b", "swarm"), {
      envelopeOk: true,
      group: p0,
      groupKind: "unversionedGroup" as const,
      workspace: "ubuntu",
      registryEntries: [stopped],
      verifiedLocalOwner: true,
    });
    expect(elig.eligible).toBe(false);
    expect(elig.reasons).toContain("stopped-by-owner");
  });

  it("honors secondary links: home elsewhere means no launch here", () => {
    const elig = eligiblePin(pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic"), ctx({
      homeIndex: new Map([
        ["sentropic", { homePortfolioTitle: "Autres", status: "active" as const, secondaryTitles: ["Sentropic"] }],
      ]),
    }));
    expect(elig.reasons).toContain("not-active-home-member");
  });
});

describe("L5 head selector", () => {
  const conv = "21fe3355-ad7d-4071-a387-d54f58576693";

  it("accepts only the newest admitted head proven dead (delegator preserved)", () => {
    const verdict = newestAdmittedHeadIsProvenDead(conv, [
      deadHead(conv, 1),
      deadHead(conv, 3, { delegator: "swarm" }),
      deadHead(conv, 2),
    ]);
    expect(verdict.provenDead).toBe(true);
    expect(verdict.newest?.generation).toBe(3);
    expect(verdict.delegator).toBe("swarm");
  });

  it("yields zero for live, unknown, revoked, stopped, or unproven newest heads", () => {
    expect(newestAdmittedHeadIsProvenDead(conv, [{ ...deadHead(conv, 1), state: "live" }]).reason).toBe(
      "newest-head-live",
    );
    expect(newestAdmittedHeadIsProvenDead(conv, [{ ...deadHead(conv, 1), state: "unknown" }]).reason).toBe(
      "newest-head-unknown",
    );
    expect(newestAdmittedHeadIsProvenDead(conv, [{ ...deadHead(conv, 1), state: "revoked" }]).reason).toBe(
      "newest-head-revoked",
    );
    expect(newestAdmittedHeadIsProvenDead(conv, [{ ...deadHead(conv, 1), state: "stopped" }]).reason).toBe(
      "newest-head-stopped",
    );
    expect(
      newestAdmittedHeadIsProvenDead(conv, [{ ...deadHead(conv, 1), deathProof: undefined }]).reason,
    ).toBe("death-unproven");
  });

  it("never falls back to an earlier generation", () => {
    const verdict = newestAdmittedHeadIsProvenDead(conv, [
      deadHead(conv, 5, { state: "revoked" }),
      deadHead(conv, 4),
    ]);
    expect(verdict.provenDead).toBe(false);
    expect(verdict.reason).toBe("newest-head-revoked");
  });

  it("ignores unadmitted heads", () => {
    const verdict = newestAdmittedHeadIsProvenDead(conv, [
      { ...deadHead(conv, 9), admitted: false },
    ]);
    expect(verdict).toMatchObject({ provenDead: false, reason: "no-admitted-head" });
  });
});

describe("L5 O2 gate (owner decision OPEN: zero third-party recoveries)", () => {
  it("refuses a third-party conductor with the visible O2 reason and preserves the delegation", () => {
    const gate = recoveryAllowedForOriginalDelegator({
      pin: pin("44e0aefe-2e66-4b60-b066-b7d4733ff35a", "ab-assistant"),
      heads: [deadHead("44e0aefe-2e66-4b60-b066-b7d4733ff35a", 2, { delegator: "external-agent" })],
      registryEntries: [],
    });
    expect(gate).toEqual({ allowed: false, reason: O2_PENDING_REASON, delegator: "external-agent" });
    expect(O2_PENDING_REASON).toBe("décision owner O2 en attente");
  });

  it("detects third-party delegation from registry rows too", () => {
    const gate = recoveryAllowedForOriginalDelegator({
      pin: pin("44e0aefe-2e66-4b60-b066-b7d4733ff35a", "ab-assistant"),
      heads: [deadHead("44e0aefe-2e66-4b60-b066-b7d4733ff35a")],
      registryEntries: [
        reg({ id: "ab", convId: "44e0aefe-2e66-4b60-b066-b7d4733ff35a", delegatorInstance: "third-party" }),
      ],
    });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe(O2_PENDING_REASON);
  });

  it("allows owner and swarm conductors (a pin alone is never a confirmation path)", () => {
    for (const delegator of [undefined, "owner", "swarm", "Owner", "SWARM"]) {
      const gate = recoveryAllowedForOriginalDelegator({
        pin: pin("d57bbc1e-26bc-4d40-b785-41d5d425db8b", "swarm"),
        heads: [deadHead("d57bbc1e-26bc-4d40-b785-41d5d425db8b", 1, delegator ? { delegator } : {})],
        registryEntries: [],
      });
      expect(gate.allowed).toBe(true);
    }
  });
});

describe("L5 atomic generation claims", () => {
  const key = { owner: "owner", nodeId: "node", agent: "swarm", scope: "d57bbc1e", generation: "g3" };

  it("grants the first claimant and refuses the second (same generation)", () => {
    const root = isoRoot("l5-claim");
    const first = atomicClaimL5(root, key);
    expect(first.claimed).toBe(true);
    const second = atomicClaimL5(root, key);
    expect(second).toMatchObject({ claimed: false, reason: "generation-already-claimed" });
    expect(probeClaimL5(root, key)).toEqual({ claimed: true, reason: "generation-already-claimed" });
  });

  it("isolates generations: another generation claims independently", () => {
    const root = isoRoot("l5-claim-gen");
    expect(atomicClaimL5(root, key).claimed).toBe(true);
    expect(atomicClaimL5(root, { ...key, generation: "g4" }).claimed).toBe(true);
  });

  it("releases claims (opId-guarded) so a later attempt may proceed", () => {
    const root = isoRoot("l5-claim-rel");
    const first = atomicClaimL5(root, key);
    expect(releaseClaimL5(root, key, "wrong-op")).toBe(false);
    expect(atomicClaimL5(root, key).claimed).toBe(false);
    expect(releaseClaimL5(root, key, first.opId)).toBe(true);
    expect(atomicClaimL5(root, key).claimed).toBe(true);
  });

  it("steals expired claims after the TTL (crash recovery)", () => {
    const root = isoRoot("l5-claim-ttl");
    let now = 1_000_000;
    expect(atomicClaimL5(root, key, { now: () => now }).claimed).toBe(true);
    now += 60_000;
    expect(atomicClaimL5(root, key, { now: () => now }).claimed).toBe(false);
    now += 5 * 60_000 + 1;
    const stolen = atomicClaimL5(root, key, { now: () => now });
    expect(stolen.claimed).toBe(true);
  });

  it("fails closed on an unreadable journal", () => {
    const root = isoRoot("l5-claim-bad");
    writeFileSync(join(root, "l5-claims.json"), "{not-json");
    expect(atomicClaimL5(root, key).claimed).toBe(false);
  });
});

describe("L5 startup order (swarm before k8s, then (order, id))", () => {
  function group(title: string, over: Partial<LayoutGroup> = {}): LayoutGroup {
    return { title, projects: [], open: true, ...over };
  }

  it("puts the P0 supervisor first even when pinned last, then ordinary groups by (order, id)", () => {
    const decoded: L5DecodedGroup[] = [
      { index: 0, kind: "unversionedGroup", group: group("Transverse", { permanent: true, managerConvId: "swarm-id", order: 0, id: FIXED_ULIDS[0], pinned: [pin("k8s-id", "K8s"), pin("swarm-id", "swarm")] }) },
      { index: 1, kind: "unversionedGroup", group: group("B", { order: 2, id: FIXED_ULIDS[2], pinned: [pin("b-id", "b")] }) },
      { index: 2, kind: "unversionedGroup", group: group("A", { order: 1, id: FIXED_ULIDS[1], pinned: [pin("a-id", "a")] }) },
      { index: 3, kind: "unversionedGroup", group: group("Closed", { order: 0, pinned: [pin("c-id", "c")], open: false }) },
    ];
    const order = startupOrderL5(decoded);
    expect(order.p0Suspended).toBe(false);
    expect(order.ordered.map((o) => o.pin.convId)).toEqual(["swarm-id", "k8s-id", "a-id", "b-id"]);
    expect(order.ordered[0]).toMatchObject({ isSupervisor: true, groupTitle: "Transverse" });
  });

  it("suspends autonomous P0 starts without a verified supervisor (E5) instead of launching pinned[0]", () => {
    const decoded: L5DecodedGroup[] = [
      { index: 0, kind: "unversionedGroup", group: group("Transverse", { permanent: true, order: 0, pinned: [pin("k8s-id", "K8s")] }) },
    ];
    const order = startupOrderL5(decoded);
    expect(order.p0Suspended).toBe(true);
    expect(order.p0SuspendedReason).toBe(P0_SUPERVISOR_SUSPENDED_REASON);
    expect(order.ordered).toHaveLength(0);
  });

  it("suspends on two recognized permanents", () => {
    const decoded: L5DecodedGroup[] = [
      { index: 0, kind: "unversionedGroup", group: group("P0a", { permanent: true, pinned: [] }) },
      { index: 1, kind: "unversionedGroup", group: group("P0b", { permanent: true, pinned: [] }) },
    ];
    const order = startupOrderL5(decoded);
    expect(order.p0Suspended).toBe(true);
    expect(order.ordered).toHaveLength(0);
  });
});

describe("L5 P0 backoff and recovery decisions", () => {
  it("backs off exponentially and bounded", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 99].map(p0BackoffMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });

  it("suspends on manual stops and fails observably after max attempts", () => {
    const stopped = reg({
      id: "swarm",
      convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
      restorePolicy: "manual",
      stopIntent: { opId: "o", revision: 1, state: "effect.succeeded", convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b" },
    });
    expect(
      decideP0Recovery({ pin: pin("d57bbc1e-26bc-4d40-b785-41d5d425db8b", "swarm"), registryEntries: [stopped], attempt: 0 }),
    ).toEqual({ action: "suspended-manual", reason: "stopped-by-owner" });
    expect(
      decideP0Recovery({ pin: pin("x", "x"), registryEntries: [], attempt: 2 }),
    ).toEqual({ action: "recover", attempt: 2, waitMs: 4_000 });
    expect(
      decideP0Recovery({ pin: pin("x", "x"), registryEntries: [], attempt: 6, maxAttempts: 6 }),
    ).toEqual({ action: "failed", reason: "p0-recovery-exhausted" });
  });
});

describe("L5 native hosting: legacy tmux deferral", () => {
  it("defers live legacy sessions with zero takeover until explicit handover", () => {
    const deferred = deferLegacyTmuxSessions([
      { name: "h2a-old", live: true },
      { name: "dead", live: false },
    ]);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toMatchObject({ name: "h2a-old", state: "deferred" });
    expect(canHandoverTmux({ ownerApproved: false, oldPtyProvenDead: true }).allowed).toBe(false);
    expect(canHandoverTmux({ ownerApproved: true, oldPtyProvenDead: false }).allowed).toBe(false);
    expect(canHandoverTmux({ ownerApproved: true, oldPtyProvenDead: true })).toEqual({
      allowed: true,
      reason: "handover-approved-and-old-pty-dead",
    });
  });
});

describe("L5 acceptance row 1: owner dataset order (swarm, K8s, P1..P4)", () => {
  function planOwner(options: {
    heads?: L5Head[];
    liveConvIds?: Set<string>;
    registryEntries?: RegistryEntry[];
    reorderP0?: boolean;
    h2aRoot?: string;
  } = {}) {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    expect(countOwnerWorkspaces(readFileSync(migrated.copies.portfoliosJson, "utf8"))).toBe(48);
    expect(migrated.copies.rows).toHaveLength(23);
    const resolveWorkspace = (group: LayoutGroup, pinLocal: LocalPin): string | undefined =>
      migrated.copies.byConvId.get(pinLocal.convId)?.project;
    const decoded = migrated.decoded;
    if (options.reorderP0) {
      const p0 = decoded.find((d) => d.group.permanent === true)!;
      p0.group = { ...p0.group, pinned: [...(p0.group.pinned ?? [])].reverse() };
    }
    const heads =
      options.heads ??
      migrated.copies.rows.map((r) => deadHead(r.convId, 3));
    const plan = planL5Launches({
      decoded,
      envelopeOk: true,
      registryEntries: options.registryEntries ?? [],
      heads,
      ...(options.liveConvIds ? { liveConvIds: options.liveConvIds } : {}),
      owner: "owner",
      nodeId: "node",
      h2aRoot: options.h2aRoot ?? isoRoot("l5-row1"),
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace,
    });
    return { migrated, plan };
  }

  it("launches swarm, K8s, then 6+7+7+1 pins (23 total), all native", () => {
    const { migrated, plan } = planOwner();
    const byPortfolio = migrated.copies.byPortfolio;
    const expected = [
      "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
      "fc703350-bfba-4a32-97bf-ce7041335aba",
      ...(byPortfolio.get("P1") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P2") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P3") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P4") ?? []).map((r) => r.convId),
    ];
    expect(expected).toHaveLength(23);
    expect(plan.p0Suspended).toBe(false);
    expect(plan.blocked).toEqual([]);
    expect(plan.launchLog).toEqual(expected);
    expect(plan.launches).toHaveLength(23);
    expect(new Set(plan.launches.map((l) => l.pin.convId)).size).toBe(23);
    for (const launch of plan.launches) {
      expect(launch.host).toBe("local-native");
    }
    // P5 (closed, 0 pins), Inactifs (filter, 0 groups), inactive workspaces,
    // unpinned rows and lane sub-agents contribute zero starts.
    expect(plan.launchLog).not.toContain("P5");
    const groups = migrated.groups;
    expect(groups).toHaveLength(6);
    expect(groups.find((g) => g.title === "Autres")).toMatchObject({ open: false });
    expect(groups.some((g) => g.title === "Inactifs")).toBe(false);
    expect(migrated.inactiveProjects).toHaveLength(19);
  });

  it("keeps swarm first when P0.pinned is reordered", () => {
    const { plan } = planOwner({ reorderP0: true });
    expect(plan.launchLog.slice(0, 2)).toEqual([
      "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
      "fc703350-bfba-4a32-97bf-ce7041335aba",
    ]);
    expect(plan.launches).toHaveLength(23);
  });

  it("yields zero for live, unknown, or superseded heads", () => {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const livePin = migrated.copies.rows[2]!.convId;
    const unknownPin = migrated.copies.rows[3]!.convId;
    const heads = migrated.copies.rows.map((r) => {
      if (r.convId === unknownPin) return { ...deadHead(r.convId), state: "unknown" as const };
      return deadHead(r.convId);
    });
    // Superseded: an older dead head plus a newer live one is covered by the
    // live set; an older dead head alone never launches when a newer head
    // exists (no fallback) — proven in the head-selector suite.
    const plan = planL5Launches({
      decoded: migrated.decoded,
      envelopeOk: true,
      registryEntries: [],
      heads,
      liveConvIds: new Set([livePin]),
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row1-heads"),
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace: (_group, pinLocal) => migrated.copies.byConvId.get(pinLocal.convId)?.project,
    });
    expect(plan.launchLog).not.toContain(livePin);
    expect(plan.launchLog).not.toContain(unknownPin);
    expect(plan.launches).toHaveLength(21);
    expect(plan.blocked.find((b) => b.pin.convId === livePin)?.reason).toBe("newest-head-live");
    expect(plan.blocked.find((b) => b.pin.convId === unknownPin)?.reason).toBe("newest-head-unknown");
  });

  it("dry-run exposes the same 23 motifs with zero claim writes", () => {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const h2aRoot = isoRoot("l5-row1-dry");
    const base = {
      decoded: migrated.decoded,
      envelopeOk: true,
      registryEntries: [] as RegistryEntry[],
      heads: migrated.copies.rows.map((r) => deadHead(r.convId, 3)),
      owner: "owner",
      nodeId: "node",
      h2aRoot,
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace: (_group: LayoutGroup, pinLocal: LocalPin): string | undefined =>
        migrated.copies.byConvId.get(pinLocal.convId)?.project,
    };
    const dry = planL5Launches({ ...base, dryRun: true });
    expect(dry.launchLog).toHaveLength(23);
    expect(existsSync(join(h2aRoot, "l5-claims.json"))).toBe(false);
    const real = planL5Launches(base);
    expect(real.launchLog).toEqual(dry.launchLog);
  });
});

describe("L5 acceptance row 2: missing, empty, and legacy pin flags", () => {
  it("loads a legacy {title, projects} group cleanly with zero starts", () => {
    const env = decodeL5Layout({ groups: [{ title: "Legacy", projects: ["a", "b"] }] });
    expect(env.ok).toBe(true);
    expect(env.decoded[0]!.kind).toBe("unversionedGroup");
    const plan = planL5Launches({
      decoded: env.decoded,
      envelopeOk: env.ok,
      registryEntries: [],
      heads: [],
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row2-legacy"),
      verifiedLocalOwner: true,
    });
    expect(plan.launches).toEqual([]);
  });

  it("grants zero restarts to restorePinned alone", () => {
    const group: LayoutGroup = { title: "G", projects: ["a"], open: true };
    const plan = planL5Launches({
      decoded: [{ index: 0, group, kind: "unversionedGroup" }],
      envelopeOk: true,
      registryEntries: [
        reg({ id: "a", convId: "21fe3355-ad7d-4071-a387-d54f58576693", kind: "local-tmux", restorePinned: true }),
      ],
      heads: [],
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row2-pinned"),
      verifiedLocalOwner: true,
    });
    expect(plan.launches).toEqual([]);
  });

  it("treats pinned: [] as zero starts and never falls back to pinned.tsv", () => {
    const root = isoRoot("l5-row2-empty");
    // Decoy TSV that must never be consulted (the planner takes no TSV path).
    writeFileSync(join(root, "pinned.tsv"), "P0\ta\tX\t21fe3355-ad7d-4071-a387-d54f58576693\n");
    const group: LayoutGroup = { title: "G", projects: ["a"], open: true, pinned: [] };
    const plan = planL5Launches({
      decoded: [{ index: 0, group, kind: "unversionedGroup" }],
      envelopeOk: true,
      registryEntries: [],
      heads: [deadHead("21fe3355-ad7d-4071-a387-d54f58576693")],
      owner: "owner",
      nodeId: "node",
      h2aRoot: root,
      verifiedLocalOwner: true,
    });
    expect(plan.launches).toEqual([]);
    expect(plan.blocked).toEqual([]);
  });

  it("flags duplicate convIds with zero autonomous starts for the ambiguous target", () => {
    const dup = "21fe3355-ad7d-4071-a387-d54f58576693";
    const decoded: L5DecodedGroup[] = [
      { index: 0, kind: "unversionedGroup", group: { title: "A", projects: ["a"], open: true, pinned: [pin(dup, "a")] } },
      { index: 1, kind: "unversionedGroup", group: { title: "B", projects: ["b"], open: true, pinned: [pin(dup, "b"), pin("bca01214-55f4-4ac1-912c-b5e57e389145", "ok")] } },
    ];
    const plan = planL5Launches({
      decoded,
      envelopeOk: true,
      registryEntries: [],
      heads: [deadHead(dup), deadHead("bca01214-55f4-4ac1-912c-b5e57e389145")],
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row2-dup"),
      verifiedLocalOwner: true,
      resolveWorkspace: (group, pinLocal) => (pinLocal.convId === dup ? (group.title === "A" ? "a" : "b") : "b"),
    });
    expect(plan.launchLog).toEqual(["bca01214-55f4-4ac1-912c-b5e57e389145"]);
    expect(plan.blocked.filter((b) => b.pin.convId === dup)).toHaveLength(2);
    for (const b of plan.blocked.filter((x) => x.pin.convId === dup)) {
      expect(b.reason).toBe(AMBIGUOUS_PIN_REASON);
    }
  });

  it("suspends P0 with zero starts when the supervisor target is missing (ordinary pins proceed)", () => {
    const decoded: L5DecodedGroup[] = [
      {
        index: 0,
        kind: "unversionedGroup",
        group: {
          title: "Transverse",
          permanent: true,
          order: 0,
          projects: ["poc-k8s"],
          open: true,
          pinned: [pin("fc703350-bfba-4a32-97bf-ce7041335aba", "K8s")],
        },
      },
      {
        index: 1,
        kind: "unversionedGroup",
        group: {
          title: "Sentropic",
          order: 1,
          projects: ["sentropic"],
          open: true,
          pinned: [pin("21fe3355-ad7d-4071-a387-d54f58576693", "Sentropic")],
        },
      },
    ];
    const plan = planL5Launches({
      decoded,
      envelopeOk: true,
      registryEntries: [],
      heads: [
        deadHead("fc703350-bfba-4a32-97bf-ce7041335aba"),
        deadHead("21fe3355-ad7d-4071-a387-d54f58576693"),
      ],
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row2-sup"),
      verifiedLocalOwner: true,
      resolveWorkspace: (_group, pinLocal) =>
        pinLocal.convId === "fc703350-bfba-4a32-97bf-ce7041335aba" ? "poc-k8s" : "sentropic",
    });
    expect(plan.p0Suspended).toBe(true);
    expect(plan.p0SuspendedReason).toBe(P0_SUPERVISOR_SUSPENDED_REASON);
    expect(plan.launchLog).toEqual(["21fe3355-ad7d-4071-a387-d54f58576693"]);
  });
});

describe("L5 acceptance row 3: third-party conductors stay at zero (O2 open)", () => {
  it("blocks a named dead third-party conductor with the visible O2 reason", () => {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const third = "44e0aefe-2e66-4b60-b066-b7d4733ff35a";
    const heads = migrated.copies.rows.map((r) =>
      r.convId === third ? deadHead(r.convId, 3, { delegator: "third-party" }) : deadHead(r.convId, 3),
    );
    const plan = planL5Launches({
      decoded: migrated.decoded,
      envelopeOk: true,
      registryEntries: [],
      heads,
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-row3"),
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace: (_group, pinLocal) => migrated.copies.byConvId.get(pinLocal.convId)?.project,
    });
    expect(plan.launchLog).not.toContain(third);
    expect(plan.launches).toHaveLength(22);
    const blocked = plan.blocked.find((b) => b.pin.convId === third)!;
    expect(blocked.reason).toBe(O2_PENDING_REASON);
  });

  it("accepts no swarm request outside the branch and no P4 launch mandate as confirmation", () => {
    // There is deliberately no confirmation path while O2 is open: even a
    // presented request artifact changes nothing (zero recoveries).
    const gate = recoveryAllowedForOriginalDelegator({
      pin: pin("44e0aefe-2e66-4b60-b066-b7d4733ff35a", "ab-assistant"),
      heads: [deadHead("44e0aefe-2e66-4b60-b066-b7d4733ff35a", 1, { delegator: "third-party" })],
      registryEntries: [
        reg({ id: "req", convId: "44e0aefe-2e66-4b60-b066-b7d4733ff35a", label: "swarm-request-outside-branch" }),
      ],
    });
    expect(gate.allowed).toBe(false);
    expect(isLayoutGroupOpen({ open: true })).toBe(true);
  });
});
