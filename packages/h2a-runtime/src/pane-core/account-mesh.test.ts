import { describe, expect, it } from "vitest";
import { reduceAccount, type AccountObservationV1 } from "./account.js";
import { gatewayLedgerObservations, meshAccountObservations, type GatewayLedgerEntryV1 } from "./account-mesh.js";

// Fictitious accounts and ledger rows: no real account id, label or session.
const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const at = (minutes: number): number => T0 + minutes * 60_000;
const mesh = (minute: number, status: string, accountId = "acct-plum"): AccountObservationV1[] =>
  meshAccountObservations([{ accountId, status }], at(minute), "llm-mesh:accounts");
const row = (state: string, limitMinute: number | undefined, updatedMinute: number, id = "ref-pear", limited = id): GatewayLedgerEntryV1 =>
  ({ account: { id }, state, updatedAt: iso(updatedMinute), ...(limitMinute === undefined ? {} : { lastRateLimit: { at: iso(limitMinute), account: { id: limited } } }) });
const ledger = (...entries: GatewayLedgerEntryV1[]): AccountObservationV1[] => gatewayLedgerObservations(entries, "gateway:/v1/sessions");

describe("pane-core account-mesh", () => {
  it("reads an llm-mesh cooldown with an unknown reset, lifted when the account reads active again", () => {
    const cooling = mesh(0, "cooldown");
    expect(cooling).toEqual([{ key: "acct-plum", signal: "cooldown", observedAt: iso(0), source: "llm-mesh-status", evidenceRef: "llm-mesh:accounts#acct-plum" }]);
    expect(reduceAccount("acct-plum", cooling, at(600))).toMatchObject({ state: "cooldown", nextResetAt: null, recheck: false });
    expect(reduceAccount("acct-plum", [...cooling, ...mesh(2, "active")], at(3))).toMatchObject({ state: "unknown", recheck: false });
    expect(reduceAccount("acct-plum", [...mesh(2, "active"), ...mesh(4, "cooldown")], at(5)).state).toBe("cooldown");
  });

  it("reads reauth_required, and neither disabled nor an account without an id", () => {
    expect(reduceAccount("acct-plum", mesh(0, "reauth_required"), at(1)).state).toBe("reauth_required");
    expect(reduceAccount("acct-plum", [...mesh(0, "reauth_required"), ...mesh(1, "active")], at(2)).state).toBe("unknown");
    expect([...mesh(0, "disabled"), ...mesh(0, "paused"), ...mesh(0, "cooldown", "")]).toEqual([]);
    const both = meshAccountObservations([{ accountId: "acct-plum", status: "active" }, { accountId: "acct-fig", status: "cooldown" }], at(0), "m");
    expect(both.map((reading) => [reading.key, reading.signal])).toEqual([["acct-plum", "usable"], ["acct-fig", "cooldown"]]);
  });

  it("reads the gateway ledger: a rate-limited session is a cooldown on the refused account, reset unknown", () => {
    const limited = ledger(row("rate-limited", 3, 3), row("idle", undefined, 9, "ref-fig"), row("rate-limited", 4, 4, "unselected"));
    expect(limited).toEqual([{ key: "ref-pear", signal: "cooldown", observedAt: iso(3), source: "gateway-ledger", evidenceRef: `gateway:/v1/sessions#${iso(3)}` }]);
    expect(reduceAccount("ref-pear", limited, at(900))).toMatchObject({ state: "cooldown", nextResetAt: null });
    const settled = ledger(row("idle", 3, 8));
    expect(settled).toMatchObject([{ key: "ref-pear", signal: "usable", observedAt: iso(8) }]);
    expect(reduceAccount("ref-pear", [...limited, ...settled], at(9)).state).toBe("unknown");
    expect(ledger(row("active", 3, 8), row("idle", 3, 3), row("idle", 3, 8, "unselected", "ref-pear"))).toEqual([]);
  });

  it("lets a source lift its own cooldown only, and never a quota or a ban", () => {
    const meshCooldown = mesh(0, "cooldown", "ref-pear");
    expect(reduceAccount("ref-pear", [...meshCooldown, ...ledger(row("idle", 1, 8))], at(9)).state).toBe("cooldown");
    const full: AccountObservationV1 = { key: "acct-plum", signal: "usage", window: "weekly", usedPercent: 100, resetsAt: iso(600), observedAt: iso(0), source: "codex-rollout", evidenceRef: "r" };
    expect(reduceAccount("acct-plum", [full, ...mesh(5, "active")], at(6))).toMatchObject({ state: "exhausted", nextResetAt: iso(600) });
    const banned: AccountObservationV1 = { key: "acct-plum", signal: "banned", observedAt: iso(0), source: "llm-mesh-status", evidenceRef: "r" };
    expect(reduceAccount("acct-plum", [banned, ...mesh(5, "active")], at(6)).state).toBe("banned");
  });
});
