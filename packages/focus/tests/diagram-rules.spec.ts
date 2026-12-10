import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import type { InlineDiagramNode } from "../src/model.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const diagram = (id: string, profile: string, type: string, attributes: Record<string, unknown>): InlineDiagramNode => {
  const entityId = `entity:${id}`;
  return {
    kind: "diagram",
    id,
    targetRef: id,
    syntax: "mermaid",
    source: `flowchart LR\n${id}["Garden shed"]`,
    alt: "Garden shed.",
    scene: {
      documentId: `document:${id}`,
      schemaVersion: { major: 1, minor: 1 },
      revision: 0,
      profileRefs: [profile],
      entities: { [entityId]: { id: entityId, profile, type, attributes } },
      relations: {},
      ports: {},
      typeDefinitions: {},
      resources: {},
      extensions: [],
    },
  };
};

const name = { kind: "text", value: "Garden shed" };
const architecture = diagram("layout", "archimate@2", "node", {
  name,
  layer: { kind: "enum", value: "technology" },
});
const process = diagram("workflow", "process@1", "step", { name });

describe("decision dossier diagram rules", () => {
  it.each([0, 1])("accepts an architecture diagram at section index %i and a supplementary workflow", index => {
    const sections = [...accessibleDossierFixture.sections, process];
    sections.splice(index, 0, architecture);
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections }).ok).toBe(true);
  });

  it("refuses the first diagram after a question or after two prose sections", () => {
    // The figure is removed here so the placement refusal is the only issue; otherwise the
    // fixture's own opening diagram would also trip `diagram_placement` at index 2.
    const [intro, question, ...remaining] = accessibleDossierFixture.sections.filter(
      (section) => section.kind !== "diagram",
    );
    for (const sections of [
      [intro, question, architecture, ...remaining],
      [intro, { ...intro, id: "second-intro", targetRef: "second-intro" }, architecture, question, ...remaining],
    ]) {
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections })).toMatchObject({
        ok: false,
        issues: [{ path: "$.sections[2]", code: "diagram_placement" }],
      });
    }
  });

  it("accepts a standalone workflow without requiring an architecture diagram (R6)", () => {
    const sections = [process, ...accessibleDossierFixture.sections];
    const result = checkFocusArtifact({ ...accessibleDossierFixture, sections });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts a scene-less Mermaid flow at check time when placed before questions (R6)", () => {
    const flow = {
      kind: "diagram" as const,
      id: "semer-arroser",
      targetRef: "semer-arroser",
      syntax: "mermaid" as const,
      source: 'flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser',
      alt: "Semer, puis arroser.",
    };
    const placed = checkFocusArtifact({ ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] });
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    // Appended after a copy without its figure, so the only first diagram is the misplaced flow.
    const figureless = accessibleDossierFixture.sections.filter((section) => section.kind !== "diagram");
    const misplaced = checkFocusArtifact({ ...accessibleDossierFixture, sections: [...figureless, flow] });
    expect(misplaced).toMatchObject({
      ok: false,
      issues: [{ path: `$.sections[${figureless.length}]`, code: "diagram_placement" }],
    });
  });

  it("accepts the same scene-less flow once an architecture diagram is present", () => {
    const flow = {
      kind: "diagram" as const,
      id: "semer-arroser",
      targetRef: "semer-arroser",
      syntax: "mermaid" as const,
      source: 'flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser',
      alt: "Semer, puis arroser.",
    };
    const sections = [architecture, flow, ...accessibleDossierFixture.sections];
    const result = checkFocusArtifact({ ...accessibleDossierFixture, sections });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts a workflow after two prose sections in an informational report", () => {
    const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    report.sections.push(process);
    const result = checkFocusArtifact(report);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});
