import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import { canonicalJson } from "../src/editing/digest.js";
import type { InlineDiagramNode } from "../src/model.js";
import { fnv1a64Hex, validateDiagramIntent } from "../src/validation/diagram-intent.js";
import { validateFocusDocument } from "../src/validation/index.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const makeExt = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
  const source = canonicalJson(payload);
  return { namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: fnv1a64Hex(source), source, ...overrides };
};
const sceneSection = (profile: string, type: string, extensions: unknown[] = [], extra: Record<string, unknown> = {}): InlineDiagramNode => ({
  kind: "diagram", id: "fig-intent", targetRef: "fig-intent", syntax: "mermaid", source: 'flowchart LR\n  a["Alpha"]', alt: "Diagramme.",
  scene: { documentId: "document:fig-intent", schemaVersion: { major: 1, minor: 1 }, revision: 0, profileRefs: [profile], entities: { "entity:a": { id: "entity:a", profile, type, attributes: { name: { kind: "text", value: "Alpha" } } }, ...extra }, relations: {}, ports: {}, typeDefinitions: {}, resources: {}, extensions },
});

describe("R6 diagram-intent router and JCS/fnv1a64 verification", () => {
  it.each([["process@1", "step", "process-flow"], ["sequence@1", "participant", "actor-sequence"], ["state@1", "state", "state-lifecycle"], ["erd@1", "entity", "data-model"]])(
    "accepts standalone %s (%s) without an architecture diagram",
    (profile, type, purpose) => {
      const s = sceneSection(profile, type, [makeExt({ contract: "engram-diagram-intents-1", purpose, justification: "Flux métier autonome sans composant d'architecture." })]);
      expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: false, viewKind: null });
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [s, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    },
  );
  it("matches the r3 witness fnv1a64 digest and routes architecture purposes", () => {
    const ext = makeExt({ contract: "engram-diagram-intents-1", justification: "Composants gérés par h2a, sentropic et un stockage objet tiers impliqués dans la vérification et la publication Focus.", purpose: "architecture-components", subjectRepos: ["h2a"] });
    expect(ext.contentHash).toBe("fnv1a64:f9b7fde50468cf0c");
    expect(validateDiagramIntent(sceneSection("archi@2", "component", [ext]), "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
  });
  it("refuses JCS non-canonical source, fnv1a64 tamper despite validation:validated, duplicate extension, or missing intent", () => {
    const p = { contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux autonome vérifié par empreinte JCS." };
    const nonJcs = `{ "purpose": "process-flow", "contract": "engram-diagram-intents-1", "justification": "Flux autonome vérifié par empreinte JCS." }`;
    for (const bad of [
      sceneSection("process@1", "step", [makeExt(p, { contentHash: "fnv1a64:0000000000000000" })]),
      sceneSection("process@1", "step", [makeExt(p, { source: nonJcs, contentHash: fnv1a64Hex(nonJcs) })]),
      sceneSection("process@1", "step", [makeExt(p), makeExt(p)]),
      sceneSection("archi@2", "component", []),
    ]) expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
  });
  it("refuses archi@2 records inside a non-architecture diagram", () => {
    const ext = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier sans aucune boîte de composant." });
    const mixed = sceneSection("process@1", "step", [ext], { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } });
    expect(validateDiagramIntent(mixed, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [mixed, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
  });
  it("enforces validateDiagramIntent on ReportDocument while keeping diagram_placement decision-only", () => {
    const baseReport = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    const p = { contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux autonome vérifié dans un rapport." };
    const nonJcs = `{ "purpose": "process-flow", "contract": "engram-diagram-intents-1", "justification": "Flux autonome vérifié dans un rapport." }`;
    const validProc = sceneSection("process@1", "step", [makeExt(p)]);
    const reportOk = { ...baseReport, sections: [...baseReport.sections, validProc] };
    expect(validateFocusDocument(reportOk).ok).toBe(true);
    expect(checkFocusArtifact(reportOk).ok).toBe(true);
    for (const badSection of [
      sceneSection("archi@2", "component", []),
      sceneSection("process@1", "step", [makeExt(p, { contentHash: "fnv1a64:0000000000000000" })]),
      sceneSection("process@1", "step", [makeExt(p, { source: nonJcs, contentHash: fnv1a64Hex(nonJcs) })]),
      sceneSection("process@1", "step", [makeExt(p)], { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } }),
    ]) {
      const badReport = { ...baseReport, sections: [...baseReport.sections, badSection] };
      expect(validateFocusDocument(badReport)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact(badReport)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
});
