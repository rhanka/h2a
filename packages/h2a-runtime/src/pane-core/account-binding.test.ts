import { describe, expect, it } from "vitest";
import { reduceAccount, type AccountObservationV1 } from "./account.js";
import { bindAccountKey, bindAccountKeys, seatOfPath, withReserveSeats, type SeatBindingV1 } from "./account-binding.js";

// Fictitious seats and paths: no real home, seat reference or account.
const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const seats: SeatBindingV1[] = [
  { home: "/run/seats/seat-plum", seatRef: "seat:plum", profile: "codex" },
  { home: "/run/seats/seat-pear/", seatRef: "seat:pear", profile: "codex" },
  { home: "/run/seats/seat-fig", seatRef: "seat:fig", profile: "claude" },
];
const reserve = { pools: { codex: 4, claude: 3 }, assigned: { codex: 2 } };
const seen = (key: string, path: string, fields: Partial<AccountObservationV1> = {}): AccountObservationV1 =>
  ({ key, signal: "limit", observedAt: iso(0), source: "fixture", evidenceRef: `${path}#${iso(0)}`, ...fields });
const plumRollout = "/run/seats/seat-plum/home/.codex/sessions/rollout-a.jsonl";
const pearRollout = "/run/seats/seat-pear/home/.codex/sessions/rollout-b.jsonl";
const figTranscript = "/run/seats/seat-fig/config/projects/orchard/session.jsonl";

describe("pane-core account-binding", () => {
  it("keeps the limit_id of Codex, so a window shared by two seats appears once", () => {
    const full = { signal: "usage" as const, window: "weekly", usedPercent: 100, resetsAt: iso(600) };
    const bound = bindAccountKeys([seen("codex", plumRollout, full), seen("codex", pearRollout, { ...full, observedAt: iso(5) })], seats);
    expect(bound.map((reading) => reading.key)).toEqual(["codex", "codex"]);
    const row = withReserveSeats(reduceAccount("codex", bound, T0 + 600_000), bound, seats, reserve);
    expect(row).toMatchObject({ key: "codex", state: "exhausted", nextResetAt: iso(600), windows: [{ kind: "weekly" }], seats: { assigned: 2, pool: 4 } });
  });

  it("derives the seat from the home path when the provider names no account", () => {
    const bound = bindAccountKey(seen("unknown", figTranscript, { window: "five_hour", resetsAt: iso(90) }), seats);
    expect(bound).toMatchObject({ key: "seat:fig", evidenceRef: `${figTranscript}#${iso(0)}` });
    expect(withReserveSeats(reduceAccount("seat:fig", [bound], T0 + 60_000), [bound], seats, reserve))
      .toMatchObject({ state: "exhausted", nextResetAt: iso(90), seats: { assigned: 0, pool: 3 } });
    expect(seatOfPath("/run/seats/seat-pear/home/.codex/x", seats)?.seatRef).toBe("seat:pear");
    const nested = [...seats, { home: "/run/seats/seat-plum/home/inner", seatRef: "seat:inner", profile: "codex" }];
    expect(seatOfPath("/run/seats/seat-plum/home/inner/.codex/x", nested)?.seatRef).toBe("seat:inner");
  });

  it("leaves an unbound observation on account unknown, without seats", () => {
    for (const path of ["/home/grower/.claude/projects/orchard/session.jsonl", "/run/seats/seat-plumtree/home/x", "runs/orchard/output.log"]) {
      expect(bindAccountKey(seen("unknown", path), seats).key).toBe("unknown");
    }
    expect(seatOfPath("/run/seats/seat-plum", [{ home: "", seatRef: "seat:none", profile: "codex" }])).toBeUndefined();
    const unbound = [seen("unknown", "runs/orchard/output.log")];
    expect(withReserveSeats(reduceAccount("unknown", unbound, T0), unbound, seats, reserve)).not.toHaveProperty("seats");
    const muse = seen("seat:quince", "/run/seats/seat-quince/home/x");
    const quince = [...seats, { home: "/run/seats/seat-quince", seatRef: "seat:quince", profile: "muse" }];
    expect(withReserveSeats(reduceAccount("seat:quince", [muse], T0), [muse], quince, reserve)).not.toHaveProperty("seats");
  });
});
