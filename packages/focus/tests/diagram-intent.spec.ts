import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import { canonicalJson } from "../src/editing/digest.js";
import type { InlineDiagramNode } from "../src/model.js";
import { fnv1a64Hex, validateDiagramIntent } from "../src/validation/diagram-intent.js";
import { validateDecisionDossierStructure, validateFocusDocument } from "../src/validation/index.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const makeExt = (payload: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
  const source = canonicalJson(payload);
  return { namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: fnv1a64Hex(source), source, ...overrides };
};
const sceneSection = (profile: string, type: string, extensions: unknown[] = [], extra: Record<string, unknown> = {}): InlineDiagramNode => ({
  kind: "diagram", id: "fig-intent", targetRef: "fig-intent", syntax: "mermaid", source: "A scene with one node.", alt: "Diagramme.",
  scene: { documentId: "document:fig-intent", schemaVersion: { major: 1, minor: 1 }, revision: 0, profileRefs: [profile], entities: { "entity:a": { id: "entity:a", profile, type, attributes: { name: { kind: "text", value: "Alpha" } } }, ...extra }, relations: {}, ports: {}, typeDefinitions: {}, resources: {}, extensions },
});

describe("legacy workflow drawing", () => {
  const legacy = sceneSection("process@1", "step");
  const untyped = { ...legacy, scene: undefined, source: 'flowchart LR\n  a["Alpha"]' };
  const processIntent = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier autonome sans composant d'architecture." });
  it.each([
    ["explicit process profile with intent", sceneSection("process@1", "step", [processIntent])],
    ["mixed profiles", { ...legacy, scene: { ...legacy.scene, profileRefs: ["generic@2", "process@1"] } }],
    ["legacy records under an allowed profile ref", { ...legacy, scene: { ...legacy.scene, profileRefs: ["generic@2"] } }],
    ["Mermaid flowchart", untyped],
    ["Mermaid graph with a comment", { ...untyped, source: '%% Workflow\r\n  graph LR\r\n  a["Alpha"]' }],
    ["Mermaid flowchart inside a multi-line directive", { ...untyped, source: '%%{\nflowchart LR\n%% }%%\na["Alpha"]\nb["Beta"]\na -->|then| b' }],
    ["legacy flowchart scene", { ...legacy, scene: { ...sceneSection("generic@1", "node").scene, flowchart: true } }],
    ["scene without profile refs", { ...legacy, scene: { entities: {} }, source: untyped.source }],
  ] as const)("refuses %s through the artifact gate", (_name, section) => {
    const doc = { ...accessibleDossierFixture, sections: [section, ...accessibleDossierFixture.sections] };
    expect(checkFocusArtifact(doc, { skipReadability: true })).toMatchObject({
      ok: false,
      issues: [{
        path: "$.sections[0]",
        code: "diagram-workflow-profile-refused",
        message: 'Diagram "fig-intent": the step workflow drawing (process@1) is no longer accepted. Use the atlas presentation: a generic@2 scene with sentropic:diagram-presentation@2.',
      }],
    });
    expect(validateDecisionDossierStructure(doc).ok).toBe(true);
  });

  it("keeps the old intent readable and routes new process-flow intents to generic@2", () => {
    const section = sceneSection("process@1", "step", [processIntent]);
    const doc = { ...accessibleDossierFixture, sections: [section, ...accessibleDossierFixture.sections] };
    expect(validateFocusDocument(doc, { mode: "history" }).ok).toBe(true);
    expect(validateDiagramIntent(section, "$.sections[0]").ok).toBe(false);
    expect(validateDiagramIntent(sceneSection("generic@2", "node", [processIntent]), "$.sections[0]").ok).toBe(true);
  });
});

describe("R6 diagram-intent router and JCS/fnv1a64 verification", () => {
  it.each([["generic@2", "node", "process-flow"], ["sequence@1", "participant", "actor-sequence"], ["state@1", "state", "state-lifecycle"], ["erd@1", "entity", "data-model"]])(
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
      sceneSection("generic@2", "node", [makeExt(p, { contentHash: "fnv1a64:0000000000000000" })]),
      sceneSection("generic@2", "node", [makeExt(p, { source: nonJcs, contentHash: fnv1a64Hex(nonJcs) })]),
      sceneSection("generic@2", "node", [makeExt(p), makeExt(p)]),
      sceneSection("archi@2", "component", []),
      sceneSection("generic@2", "node", []),
      sceneSection("generic@2", "node", []),
    ]) expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    // Through checkFocusArtifact: archi@2 without intent is always refused; pre-L4 non-archi@2 without intent stays accepted until L4 template/ds migration; read-only structure validation preserves published dossiers.
    const archiNoIntent = sceneSection("archi@2", "component", []);
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [archiNoIntent, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    expect(validateDecisionDossierStructure({ ...accessibleDossierFixture, sections: [archiNoIntent, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [sceneSection("generic@2", "node", []), ...accessibleDossierFixture.sections] }).ok).toBe(true);
  });
  it("refuses archi@2 records inside a non-architecture diagram", () => {
    const ext = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier sans aucune boîte de composant." });
    const mixed = sceneSection("generic@2", "node", [ext], { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } });
    expect(validateDiagramIntent(mixed, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [mixed, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
  });
  it("enforces allowedProfiles, archi@2 presence, ports and scene presence for architecture and non-architecture intents", () => {
    const archiPayload = { contract: "engram-diagram-intents-1", purpose: "architecture-components", justification: "Architecture des composants applicatifs vérifiée." };
    const archiExt = makeExt(archiPayload);
    const procExt = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier autonome sans composant d'architecture." });
    const mermaidArchi: InlineDiagramNode = { kind: "diagram", id: "fig-m", targetRef: "fig-m", syntax: "mermaid", source: `%% sentropic:diagram-intent ${canonicalJson(archiPayload)}\nsequenceDiagram\n  A->>B: Message`, alt: "Diagramme." };
    const emptyRefs = sceneSection("generic@2", "node", [procExt]);
    (emptyRefs.scene as Record<string, unknown>).profileRefs = [];
    const archiPort = sceneSection("generic@2", "node", [procExt]);
    (archiPort.scene as Record<string, unknown>).ports = { "port:p1": { id: "port:p1", profile: "archi@2", type: "port", owner: "entity:a", name: "p", direction: "in", attributes: {} } };
    const stateInProc = sceneSection("generic@2", "node", [procExt], { "entity:g": { id: "entity:g", profile: "state@1", type: "state", attributes: { name: { kind: "text", value: "Card" } } } });
    const archimateInProc = sceneSection("generic@2", "node", [procExt], { "entity:am": { id: "entity:am", profile: "archimate@2", type: "node", attributes: { name: { kind: "text", value: "Comp" } } } });
    const fakeArchiRefs = sceneSection("generic@2", "node", [archiExt]);
    (fakeArchiRefs.scene as Record<string, unknown>).profileRefs = ["archi@2", "generic@2"];
    for (const bad of [
      sceneSection("generic@2", "node", [archiExt]),
      sceneSection("generic@2", "node", [archiExt]),
      fakeArchiRefs,
      mermaidArchi,
      emptyRefs,
      archiPort,
      stateInProc,
      archimateInProc,
    ]) {
      expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [bad, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
  it("enforces diagram intent on late diagrams in a report", () => {
    const baseReport = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    const p = { contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux autonome vérifié dans un rapport." };
    const nonJcs = `{ "purpose": "process-flow", "contract": "engram-diagram-intents-1", "justification": "Flux autonome vérifié dans un rapport." }`;
    const validProc = sceneSection("generic@2", "node", [makeExt(p)]);
    const reportOk = { ...baseReport, sections: [...baseReport.sections, validProc] };
    expect(validateFocusDocument(reportOk).ok).toBe(true);
    expect(checkFocusArtifact(reportOk).ok).toBe(true);
    for (const badSection of [
      sceneSection("archi@2", "component", []),
      sceneSection("generic@2", "node", [makeExt(p, { contentHash: "fnv1a64:0000000000000000" })]),
      sceneSection("generic@2", "node", [makeExt(p, { source: nonJcs, contentHash: fnv1a64Hex(nonJcs) })]),
      sceneSection("generic@2", "node", [makeExt(p)], { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } }),
    ]) {
      const badReport = { ...baseReport, sections: [...baseReport.sections, badSection] };
      expect(validateFocusDocument(badReport)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact(badReport)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
});
