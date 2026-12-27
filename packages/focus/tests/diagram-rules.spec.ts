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
const workflow = diagram("workflow", "generic@2", "node", { name });

describe("decision dossier diagram rules", () => {
  it.each([0, 1])("accepts an architecture diagram at section index %i and a supplementary workflow", index => {
    const sections = [...accessibleDossierFixture.sections, workflow];
    sections.splice(index, 0, architecture);
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections }).ok).toBe(true);
  });

  it("accepts the only diagram after a question or after two prose sections", () => {
    const [intro, question, ...remaining] = accessibleDossierFixture.sections.filter(
      (section) => section.kind !== "diagram",
    );
    for (const sections of [
      [intro, question, architecture, ...remaining],
      [intro, { ...intro, id: "second-intro", targetRef: "second-intro" }, architecture, question, ...remaining],
    ]) {
      const result = checkFocusArtifact({ ...accessibleDossierFixture, sections });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  });

  it("accepts a standalone workflow without requiring an architecture diagram (R6)", () => {
    const sections = [workflow, ...accessibleDossierFixture.sections];
    const result = checkFocusArtifact({ ...accessibleDossierFixture, sections });
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts the atlas workflow before or after questions (R6)", () => {
    const sections = accessibleDossierFixture.sections.filter(section => section.kind !== "diagram");
    for (const placed of [[workflow, ...sections], [...sections, workflow]]) {
      const result = checkFocusArtifact({ ...accessibleDossierFixture, sections: placed });
      expect(result.ok, JSON.stringify(result)).toBe(true);
    }
  });

  it("accepts a workflow after two prose sections in an informational report", () => {
    const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    report.sections.push(workflow);
    const result = checkFocusArtifact(report);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});
