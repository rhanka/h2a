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
    const [intro, question, ...remaining] = accessibleDossierFixture.sections;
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

  it("refuses a workflow without a component, architecture or deployment diagram", () => {
    const processWithUnusedProfile = {
      ...process,
      scene: { ...process.scene, profileRefs: ["process@1", "archimate@2"] },
    };
    for (const workflow of [process, processWithUnusedProfile]) {
      const sections = [workflow, ...accessibleDossierFixture.sections];
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections })).toMatchObject({
        ok: false,
        issues: [{ path: "$.sections[0].scene.profileRefs", code: "diagram_architecture_required" }],
      });
    }
  });

  it("accepts a workflow after two prose sections in an informational report", () => {
    const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    report.sections.push(process);
    const result = checkFocusArtifact(report);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});
