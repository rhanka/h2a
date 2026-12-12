import { describe, expect, it } from "vitest";
import { decisionTargetOf, runDecisionAction, type DecisionTargetV1 } from "./decisions.js";

const files = new Map([["/repo/docs/plan.md", "/repo/docs/plan.md"], ["/repo/link.md", "/etc/orchard.md"],
  ["/repo/out/dossier.html", "/repo/out/dossier.html"], ["/etc/x.md", "/etc/x.md"]]);
const policy = { roots: ["/repo"], hosts: ["claude.ai"], realpath: (path: string) => files.get(path) };
const target = (ref: string): DecisionTargetV1 => decisionTargetOf({ ref }, policy);

describe("pane-core decisions", () => {
  it("types a markdown file inside the journal repository and refuses a path outside it, named", () => {
    expect(target("/repo/docs/plan.md")).toEqual({ kind: "markdown", path: "/repo/docs/plan.md" });
    for (const ref of ["/etc/x.md", "/repo/link.md", "docs/plan.md"]) expect(target(ref)).toEqual({ kind: "none", reason: "outside-repo" });
    expect(target("/repo/docs/gone.md")).toEqual({ kind: "none", reason: "missing-file" });
  });

  it("types a dossier only for https on an exact allowed host, or a contained local render", () => {
    expect(target("https://claude.ai/public/artifacts/orchard")).toEqual({ kind: "dossier", url: "https://claude.ai/public/artifacts/orchard" });
    expect(target("/repo/out/dossier.html")).toEqual({ kind: "dossier", url: "file:///repo/out/dossier.html" });
    for (const ref of ["http://claude.ai/a", "https://claude.ai.example/a", "https://grower:pw@claude.ai/a"]) {
      expect(target(ref)).toEqual({ kind: "none", reason: "unsanctioned-host" });
    }
    expect(target("negotiation-0042")).toEqual({ kind: "none", reason: "unresolved-ref" });
  });

  it("types a question on its live asker, and says why a row has nothing to open", () => {
    expect(decisionTargetOf({ question: true, liveAsker: "h2a-orchard" }, policy)).toEqual({ kind: "question", sessionRef: "h2a-orchard" });
    expect(decisionTargetOf({ question: true }, policy)).toEqual({ kind: "none", reason: "asker-ended" });
    expect(decisionTargetOf({}, policy)).toEqual({ kind: "none", reason: "no-target" });
  });

  it("runs each target through its host port and calls none on a refusal", () => {
    const calls: string[] = [];
    const ports = {
      view: (path: string) => calls.push(`view ${path}`) > 0,
      open: (url: string) => calls.push(`open ${url}`) > 0,
      focus: (sessionRef: string) => void calls.push(`focus ${sessionRef}`),
    };
    expect(runDecisionAction(target("/repo/docs/plan.md"), ports)).toEqual({ outcome: "shown" });
    expect(runDecisionAction(target("https://claude.ai/public/artifacts/orchard"), ports)).toEqual({ outcome: "opened" });
    expect(runDecisionAction({ kind: "question", sessionRef: "h2a-orchard" }, ports)).toEqual({ outcome: "focused" });
    expect(runDecisionAction(target("/etc/x.md"), ports)).toEqual({ outcome: "refused", reason: "outside-repo" });
    expect(runDecisionAction(target("/repo/docs/plan.md"), { ...ports, view: () => false })).toEqual({ outcome: "refused", reason: "unreadable-file" });
    expect(calls).toEqual(["view /repo/docs/plan.md", "open https://claude.ai/public/artifacts/orchard", "focus h2a-orchard"]);
  });
});
