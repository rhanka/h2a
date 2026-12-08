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
      sceneSection("process@1", "step", []),
      sceneSection("generic@2", "node", []),
    ]) expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    // Through checkFocusArtifact: the intent is required on every diagram section, archi@2 or not;
    // read-only structure validation preserves already published dossiers.
    for (const noIntent of [sceneSection("archi@2", "component", []), sceneSection("process@1", "step", []), sceneSection("generic@2", "node", [])]) {
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [noIntent, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(validateDecisionDossierStructure({ ...accessibleDossierFixture, sections: [noIntent, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    }
  });
  it("refuses archi@2 records inside a non-architecture diagram", () => {
    const ext = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier sans aucune boîte de composant." });
    const mixed = sceneSection("process@1", "step", [ext], { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } });
    expect(validateDiagramIntent(mixed, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [mixed, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
  });
  it("enforces allowedProfiles, archi@2 presence, ports and scene presence for architecture and non-architecture intents", () => {
    const archiPayload = { contract: "engram-diagram-intents-1", purpose: "architecture-components", justification: "Architecture des composants applicatifs vérifiée." };
    const archiExt = makeExt(archiPayload);
    const procExt = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier autonome sans composant d'architecture." });
    const mermaidArchi: InlineDiagramNode = { kind: "diagram", id: "fig-m", targetRef: "fig-m", syntax: "mermaid", source: `%% sentropic:diagram-intent ${canonicalJson(archiPayload)}\nflowchart LR\n  a["Alpha"]`, alt: "Diagramme." };
    const emptyRefs = sceneSection("process@1", "step", [procExt]);
    (emptyRefs.scene as Record<string, unknown>).profileRefs = [];
    const archiPort = sceneSection("process@1", "step", [procExt]);
    (archiPort.scene as Record<string, unknown>).ports = { "port:p1": { id: "port:p1", profile: "archi@2", type: "port", owner: "entity:a", name: "p", direction: "in", attributes: {} } };
    const genericInProc = sceneSection("process@1", "step", [procExt], { "entity:g": { id: "entity:g", profile: "generic@2", type: "node", attributes: { name: { kind: "text", value: "Card" } } } });
    const archimateInProc = sceneSection("process@1", "step", [procExt], { "entity:am": { id: "entity:am", profile: "archimate@2", type: "node", attributes: { name: { kind: "text", value: "Comp" } } } });
    const fakeArchiRefs = sceneSection("generic@2", "node", [archiExt]);
    (fakeArchiRefs.scene as Record<string, unknown>).profileRefs = ["archi@2", "generic@2"];
    for (const bad of [
      sceneSection("process@1", "step", [archiExt]),
      sceneSection("generic@2", "node", [archiExt]),
      fakeArchiRefs,
      mermaidArchi,
      emptyRefs,
      archiPort,
      genericInProc,
      archimateInProc,
    ]) {
      expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [bad, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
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

describe("R6 diagram-intent is mandatory on every diagram section", () => {
  const procExt = makeExt({ contract: "engram-diagram-intents-1", purpose: "process-flow", justification: "Flux métier du semis sans composant applicatif." });
  const flow = { kind: "diagram" as const, id: "semer-arroser", targetRef: "semer-arroser", syntax: "mermaid" as const, source: 'flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser', alt: "Semer, puis arroser." };
  const intendedFlow = { ...flow, id: "semer-arroser-intent", targetRef: "semer-arroser-intent", source: `%% sentropic:diagram-intent ${canonicalJson({ contract: "engram-diagram-intents-1", justification: "Flux métier du semis sans composant applicatif.", purpose: "process-flow" })}\n${flow.source}` };

  it("refuses a scene-less process diagram with no intent, in a decision dossier and in a report", () => {
    for (const doc of [
      { ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] },
      (() => { const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8")); return { ...report, sections: [...report.sections, flow] }; })(),
    ]) {
      expect(validateFocusDocument(doc)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact(doc)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });

  it("names the expected declaration and the purpose family in the refusal message", () => {
    const result = validateFocusDocument({ ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] });
    const [first] = (result as { issues: readonly { message: string }[] }).issues;
    expect(first!.message).toMatch(/sentropic:diagram-intent/);
    expect(first!.message).toMatch(/process-flow/);
    expect(first!.message).toMatch(/architecture-components/);
  });

  it("accepts the same process diagram once it declares process-flow", () => {
    const decision = { ...accessibleDossierFixture, sections: [intendedFlow, ...accessibleDossierFixture.sections] };
    expect(validateFocusDocument(decision).ok).toBe(true);
    expect(checkFocusArtifact(decision).ok).toBe(true);
    const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    expect(checkFocusArtifact({ ...report, sections: [...report.sections, intendedFlow] }).ok).toBe(true);
  });

  it("refuses a reference diagram (sourceRef + renderComponent) that declares no intent", () => {
    // R6 has no host-side escape: the reference carries no source at all, so there is nowhere to
    // declare the purpose and the figure would otherwise publish with no stated finality.
    const reference = { kind: "diagram" as const, id: "fin", targetRef: "fin", sourceRef: "ext:fin-2026", renderComponent: "Figure", alt: "Échéancier financier." };
    const coded = { code: "diagram_intent_required", message: expect.stringMatching(/sentropic:diagram-intent/) };
    for (const doc of [
      { ...accessibleDossierFixture, sections: [reference, ...accessibleDossierFixture.sections] },
      (() => { const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8")); return { ...report, sections: [...report.sections, reference] }; })(),
    ]) {
      expect(validateFocusDocument(doc)).toMatchObject({ ok: false, issues: [coded] });
      expect(checkFocusArtifact(doc)).toMatchObject({ ok: false, issues: [coded] });
    }
  });

  it("refuses an architecture scene whose intent is absent while the process intent stays valid", () => {
    const archiNoIntent = sceneSection("archi@2", "component", []);
    const withProcess = sceneSection("process@1", "step", [procExt]);
    for (const bad of [archiNoIntent, withProcess]) {
      const ext = (bad.scene as Record<string, unknown>).extensions;
      (bad.scene as Record<string, unknown>).extensions = Array.isArray(ext) ? ext.filter((e) => (e as Record<string, unknown>).namespace !== "sentropic:diagram-intent") : [];
      expect(validateFocusDocument({ ...accessibleDossierFixture, sections: [bad, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
});
