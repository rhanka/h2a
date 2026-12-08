import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import type { InlineDiagramNode } from "../src/model.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

/** R6 purpose extension; every diagram section declares what it draws. */
const intentOf = (purpose: "process-flow" | "architecture-components", justification: string, mermaid = false) => {
  const source = JSON.stringify({ contract: "engram-diagram-intents-1", justification, purpose });
  if (mermaid) return `%% sentropic:diagram-intent ${source}\n`;
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(source)) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return { namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: `fnv1a64:${h.toString(16).padStart(16, "0")}`, source } as const;
};

const diagram = (id: string, profile: string, type: string, attributes: Record<string, unknown>): InlineDiagramNode => {
  const entityId = `entity:${id}`;
  return {
    kind: "diagram",
    id,
    targetRef: id,
    syntax: "mermaid",
    source: `${intentOf("process-flow", "Abri de jardin décrit comme un flux d'étapes du scénario.", true)}flowchart LR\n${id}["Garden shed"]`,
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
      extensions: [
        profile === "archi@2"
          ? intentOf("architecture-components", "Composants applicatifs du scénario de l'abri de jardin.")
          : intentOf("process-flow", "Abri de jardin décrit comme un flux d'étapes du scénario."),
      ],
    },
  };
};

const name = { kind: "text", value: "Garden shed" };
const architecture = diagram("layout", "archi@2", "component", {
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
      source: `${intentOf("process-flow", "Semer puis arroser : un enchaînement d'étapes du potager.", true)}flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser`,
      alt: "Semer, puis arroser.",
    };
    const placed = checkFocusArtifact({ ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] });
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    const misplaced = checkFocusArtifact({ ...accessibleDossierFixture, sections: [...accessibleDossierFixture.sections, flow] });
    expect(misplaced).toMatchObject({
      ok: false,
      issues: [{ path: `$.sections[${accessibleDossierFixture.sections.length}]`, code: "diagram_placement" }],
    });
  });

  it("accepts the same scene-less flow once an architecture diagram is present", () => {
    const flow = {
      kind: "diagram" as const,
      id: "semer-arroser",
      targetRef: "semer-arroser",
      syntax: "mermaid" as const,
      source: `${intentOf("process-flow", "Semer puis arroser : un enchaînement d'étapes du potager.", true)}flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser`,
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
