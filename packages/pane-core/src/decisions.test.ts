import { describe, expect, it } from "vitest";
import { DECISION_FILE_MAX_BYTES, decisionFilePath, decisionTargetOf, readPaneSnapshot, remoteTargetOf, type DecisionTargetPolicy, type DecisionTargetV1 } from "./index.js";

const files = new Map<string, { real: string; file: boolean; size: number }>([
  ["/repo/docs/plan.md", { real: "/repo/docs/plan.md", file: true, size: 2_048 }],
  ["/repo/link.md", { real: "/etc/orchard.md", file: true, size: 10 }],
  ["/repo/out/dossier.html", { real: "/repo/out/dossier.html", file: true, size: 90_000 }],
  ["/etc/x.md", { real: "/etc/x.md", file: true, size: 10 }],
  ["/srv/docs/guide.md", { real: "/srv/docs/guide.md", file: true, size: DECISION_FILE_MAX_BYTES - 1 }],
  ["/srv/docs/atlas.md", { real: "/srv/docs/atlas.md", file: true, size: DECISION_FILE_MAX_BYTES }],
  ["/repo/docs/folder.md", { real: "/repo/docs/folder.md", file: false, size: 0 }],
]);
const policy: DecisionTargetPolicy = {
  roots: { journal: "/repo", docs: "/srv/docs" }, hosts: ["claude.ai"],
  realpath: (path) => files.get(path)?.real,
  stat: (real) => [...files.values()].find((entry) => entry.real === real),
  resolve: (ref) => ({ "negotiation-0042": "https://claude.ai/public/artifacts/orchard", "negotiation-0043": "/repo/out/dossier.html" })[ref],
};
const target = (ref: string): DecisionTargetV1 => decisionTargetOf({ ref }, policy);
const none = (reason: string) => ({ kind: "none", reason });

describe("pane-core decision targets", () => {
  it("types a markdown file inside a sanctioned root by root name and relative path", () => {
    expect(target("/repo/docs/plan.md")).toEqual({ kind: "markdown", root: "journal", relPath: "docs/plan.md" });
    expect(target(" /srv/docs/guide.md ")).toEqual({ kind: "markdown", root: "docs", relPath: "guide.md" });
    for (const ref of ["/etc/x.md", "/repo/link.md", "docs/plan.md", "/repo-next/plan.md"]) expect(target(ref)).toEqual(none("outside-repo"));
    expect(target("/repo/docs/gone.md")).toEqual(none("missing-file"));
    expect(target("/repo/docs/folder.md")).toEqual(none("not-a-file"));
    expect(target("/srv/docs/atlas.md")).toEqual(none("too-large"));
  });

  it("types a dossier only for https on an exact allowed host, or a contained local render", () => {
    expect(target("https://claude.ai/public/artifacts/orchard")).toEqual({ kind: "dossier", url: "https://claude.ai/public/artifacts/orchard" });
    expect(target("/repo/out/dossier.html")).toEqual({ kind: "dossier", file: { root: "journal", relPath: "out/dossier.html" } });
    for (const ref of ["http://claude.ai/a", "https://claude.ai.example/a", "https://grower:pw@claude.ai/a", "https://claude.ai:8443/a"]) expect(target(ref)).toEqual(none("unsanctioned-host"));
    expect(target("negotiation-0042")).toEqual({ kind: "dossier", url: "https://claude.ai/public/artifacts/orchard" });
    expect(target("negotiation-0043")).toEqual({ kind: "dossier", file: { root: "journal", relPath: "out/dossier.html" } });
    for (const ref of ["negotiation-0099", "file:///repo/out/dossier.html", "javascript:alert(1)"]) expect(target(ref)).toEqual(none("unresolved-ref"));
    expect(decisionTargetOf({ ref: "negotiation-0042" }, { ...policy, resolve: undefined })).toEqual(none("unresolved-ref"));
  });

  it("types a question on its one live asker, and says why a row has nothing to open", () => {
    expect(decisionTargetOf({ question: { liveAskers: ["s-orchard"] } }, policy)).toEqual({ kind: "question", sessionRef: "s-orchard" });
    expect(decisionTargetOf({ question: { liveAskers: [] } }, policy)).toEqual(none("asker-ended"));
    expect(decisionTargetOf({ question: { liveAskers: ["s-orchard", "s-grove"] } }, policy)).toEqual(none("ambiguous-asker"));
    expect(decisionTargetOf({ ref: "  " }, policy)).toEqual(none("no-target"));
  });

  it("keeps a local render on the station and resolves a file only inside a named root", () => {
    expect(remoteTargetOf(target("/repo/out/dossier.html"))).toEqual(none("station-only"));
    for (const ref of ["/repo/docs/plan.md", "https://claude.ai/public/artifacts/orchard", "/etc/x.md"]) expect(remoteTargetOf(target(ref))).toEqual(target(ref));
    expect(decisionFilePath({ root: "journal", relPath: "docs/plan.md" }, policy)).toBe("/repo/docs/plan.md");
    for (const file of [{ root: "attic", relPath: "plan.md" }, { root: "journal", relPath: "../etc/x.md" }, { root: "journal", relPath: "/etc/x.md" },
      { root: "toString", relPath: "plan.md" }, { root: "journal", relPath: "docs/./plan.md" }]) expect(decisionFilePath(file, policy)).toBeUndefined();
    const wire = (decisions: unknown) => readPaneSnapshot({ schemaVersion: 1, tier: "named", generatedAt: 0, sessions: [], decisions });
    expect([wire([{ ref: "d1", target: target("/repo/docs/plan.md") }]).ok, ...[{}, [{ ref: "d1" }], [{ ref: 7, target: {} }], [{ ref: "d1", target: "open" }]].map((bad) => wire(bad))])
      .toEqual([true, ...Array(4).fill({ ok: false, reason: "malformed-decision" })]);
  });
});
