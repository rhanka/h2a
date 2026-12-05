import { describe, expect, it } from "vitest";
import { planIntent, runIntent, type HostPorts, type PaneIntentV1, type PaneSnapshotV1 } from "./index.js";

const at = Date.UTC(2026, 1, 5, 12);
const snapshot: PaneSnapshotV1 = { schemaVersion: 1, tier: "named", generatedAt: at,
  sessions: [{ ref: "s-cond", origin: "h2a-launched", lifecycle: "live" }, { ref: "s-ended", origin: "external", lifecycle: "closed", closedAt: at - 1 }],
  decisions: [
    { ref: "d-plan", target: { kind: "markdown", root: "journal", relPath: "docs/plan.md" } },
    { ref: "d-dossier", target: { kind: "dossier", url: "https://claude.ai/public/artifacts/orchard" } },
    { ref: "d-render", target: { kind: "dossier", file: { root: "journal", relPath: "out/dossier.html" } } },
    { ref: "d-ask", sessionRef: "s-cond", target: { kind: "question", sessionRef: "s-cond" } },
    { ref: "d-late", target: { kind: "question", sessionRef: "s-ended" } },
    { ref: "d-lost", target: { kind: "question", sessionRef: "s-gone" } },
    { ref: "d-none", target: { kind: "none", reason: "outside-repo" } }] };
const activate = (decisionRef: string): PaneIntentV1 => ({ schemaVersion: 1, kind: "activate-decision", decisionRef });
const reason = (intent: unknown, from = snapshot) => { const plan = planIntent(from, intent as PaneIntentV1); return plan.ok ? "planned" : plan.reason; };

describe("pane-core ports", () => {
  it("plans one host action per target and per session focus", () => {
    expect(planIntent(snapshot, activate("d-plan"))).toEqual({ ok: true, action: { port: "view", file: { root: "journal", relPath: "docs/plan.md" } } });
    expect(planIntent(snapshot, activate("d-dossier"))).toEqual({ ok: true, action: { port: "open", url: "https://claude.ai/public/artifacts/orchard" } });
    expect(planIntent(snapshot, activate("d-render"))).toEqual({ ok: true, action: { port: "open", file: { root: "journal", relPath: "out/dossier.html" } } });
    expect(planIntent(snapshot, activate("d-ask"))).toEqual({ ok: true, action: { port: "focus", sessionRef: "s-cond" } });
    expect(planIntent(snapshot, { schemaVersion: 1, kind: "focus-session", sessionRef: "s-cond" })).toEqual({ ok: true, action: { port: "focus", sessionRef: "s-cond" } });
  });

  it("refuses with a named reason and plans nothing from a read-only or coarse snapshot", () => {
    expect(["d-none", "d-late", "d-lost", "d-absent"].map((ref) => reason(activate(ref)))).toEqual(["outside-repo", "asker-ended", "asker-ended", "unknown-decision"]);
    expect(["s-ended", "s-gone"].map((sessionRef) => reason({ schemaVersion: 1, kind: "focus-session", sessionRef }))).toEqual(["session-closed", "unknown-session"]);
    expect([undefined, { ...activate("d-plan"), schemaVersion: 2 }].map((intent) => reason(intent))).toEqual(Array(2).fill("unsupported-version"));
    expect(reason(activate("d-plan"), { ...snapshot, schemaVersion: 2 })).toBe("unsupported-version");
    expect([{ schemaVersion: 1, kind: "stop-session", sessionRef: "s-cond" }, { schemaVersion: 1, kind: "activate-decision", decisionRef: 7 },
      { schemaVersion: 1, kind: "focus-session" }].map((intent) => reason(intent))).toEqual(Array(3).fill("malformed-intent"));
    expect(reason(activate("d-plan"), { ...snapshot, tier: "coarse", decisions: undefined })).toBe("unknown-decision");
  });

  it("runs a plan through the host ports and calls none on a refusal", () => {
    const calls: unknown[] = [];
    const ports: HostPorts = { view: (file) => calls.push(["view", file]) > 0, open: (target) => calls.push(["open", target]) > 0, focus: (ref) => calls.push(["focus", ref]) > 0 };
    const run = (ref: string, host = ports) => runIntent(planIntent(snapshot, activate(ref)), host);
    expect(["d-plan", "d-dossier", "d-render", "d-ask"].map((ref) => run(ref).outcome)).toEqual(["shown", "opened", "opened", "focused"]);
    expect(run("d-none")).toEqual({ outcome: "refused", reason: "outside-repo" });
    expect(calls).toEqual([["view", { root: "journal", relPath: "docs/plan.md" }], ["open", { url: "https://claude.ai/public/artifacts/orchard" }],
      ["open", { file: { root: "journal", relPath: "out/dossier.html" } }], ["focus", "s-cond"]]);
    const deaf: HostPorts = { view: () => false, open: () => false, focus: () => false };
    expect(["d-plan", "d-dossier", "d-ask"].map((ref) => run(ref, deaf))).toEqual(["unreadable-file", "opener-unavailable", "focus-unavailable"].map((why) => ({ outcome: "refused", reason: why })));
  });
});
