import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import type { DiagramNode, InlineDiagramNode } from "../src/model.js";
import { validateDiagramIntent } from "../src/validation/diagram-intent.js";
import { validateDecisionDossierStructure, validateFocusDocument } from "../src/validation/index.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const intentOf = (payload: Record<string, unknown>) => ({ contract: "engram-diagram-intents-1", justification: "Flux métier autonome sans composant d'architecture.", purpose: "process-flow", ...payload });
const sceneSection = (profile: string, type: string, intent: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}): InlineDiagramNode => ({
  kind: "diagram", id: "fig-intent", targetRef: "fig-intent", syntax: "mermaid", source: 'flowchart LR\n  a["Alpha"]', alt: "Diagramme.",
  ...(intent !== undefined ? { diagramIntent: intent as InlineDiagramNode["diagramIntent"] } : {}),
  scene: { documentId: "document:fig-intent", schemaVersion: { major: 1, minor: 1 }, revision: 0, profileRefs: [profile], entities: { "entity:a": { id: "entity:a", profile, type, attributes: { name: { kind: "text", value: "Alpha" } } }, ...extra }, relations: {}, ports: {}, typeDefinitions: {}, resources: {}, extensions: [] },
});

describe("diagram intent carried by section.diagramIntent", () => {
  it.each([["process@1", "step", "process-flow"], ["sequence@1", "participant", "actor-sequence"], ["state@1", "state", "state-lifecycle"], ["erd@1", "entity", "data-model"]])(
    "accepts standalone %s (%s) without an architecture diagram",
    (profile, type, purpose) => {
      const s = sceneSection(profile, type, intentOf({ purpose }));
      expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: false, viewKind: null });
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [s, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    },
  );
  it("routes architecture purposes incl. archimate@2 drawing profile", () => {
    const intent = intentOf({ justification: "Composants gérés par h2a, sentropic et un stockage objet tiers impliqués dans la vérification et la publication Focus.", purpose: "architecture-components", subjectRepos: ["h2a"] });
    expect(validateDiagramIntent(sceneSection("archimate@2", "application-component", intent), "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
    expect(validateDiagramIntent(sceneSection("archi@2", "component", intent), "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
  });
  it("refuses missing intent, bad justification, unknown purpose and invalid keys", () => {
    for (const bad of [
      sceneSection("archi@2", "component", undefined),
      sceneSection("process@1", "step", undefined),
      sceneSection("process@1", "step", intentOf({ justification: "short" })),
      sceneSection("process@1", "step", intentOf({ purpose: "unknown-purpose" })),
      sceneSection("process@1", "step", { ...intentOf({}), extra: 1 }),
    ]) {
      expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [bad, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(validateDecisionDossierStructure({ ...accessibleDossierFixture, sections: [bad, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    }
  });
  it("refuses the Mermaid header and the scene extension (single carrier)", () => {
    const withHeader = { ...sceneSection("process@1", "step", intentOf({})), source: '%% sentropic:diagram-intent {"contract":"engram-diagram-intents-1","justification":"Flux métier autonome sans composant d architecture.","purpose":"process-flow"}\nflowchart LR\n  a["Alpha"]' };
    expect(validateDiagramIntent(withHeader, "$.sections[0]").ok).toBe(false);
    const withExt = sceneSection("process@1", "step", intentOf({}));
    (withExt.scene as Record<string, unknown>).extensions = [{ namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: "fnv1a64:0000000000000000", source: "{}" }];
    const extRes = validateDiagramIntent(withExt, "$.sections[0]");
    expect(extRes.ok).toBe(false);
    if (!extRes.ok) expect(extRes.issues[0]?.message).toMatch(/diagramIntent/);
    const headerRes = validateDiagramIntent(withHeader, "$.sections[0]");
    if (!headerRes.ok) expect(headerRes.issues[0]?.message).toMatch(/diagramIntent/);
  });
  it("refuses each parallel carrier with its own message and the section field as the only path", () => {
    const withHeader = { ...sceneSection("process@1", "step", intentOf({})), source: '%% sentropic:diagram-intent {"contract":"engram-diagram-intents-1"}\nflowchart LR\n  a["Alpha"]' };
    const headerRes = validateDiagramIntent(withHeader, "$.sections[0]");
    expect(headerRes.ok).toBe(false);
    if (!headerRes.ok) {
      expect(headerRes.issues[0]).toMatchObject({ path: "$.sections[0].source", code: "archi_intent_invalid" });
      expect(headerRes.issues[0]?.message).toMatch(/Refused Mermaid header.*section\.diagramIntent/);
    }
    const withExt = sceneSection("process@1", "step", intentOf({}));
    (withExt.scene as Record<string, unknown>).extensions = [{ namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: "fnv1a64:0000000000000000", source: "{}" }];
    const extRes = validateDiagramIntent(withExt, "$.sections[0]");
    expect(extRes.ok).toBe(false);
    if (!extRes.ok) {
      expect(extRes.issues[0]).toMatchObject({ path: "$.sections[0].scene.extensions", code: "archi_intent_invalid" });
      expect(extRes.issues[0]?.message).toMatch(/Refused scene extension sentropic:diagram-intent@1.*section\.diagramIntent/);
    }
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [withHeader, ...accessibleDossierFixture.sections] })).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid", path: "$.sections[0].source" }] });
  });
  it("refuses archi@2 records inside a non-architecture diagram", () => {
    const mixed = sceneSection("process@1", "step", intentOf({}), { "entity:leak": { id: "entity:leak", profile: "archi@2", type: "component", attributes: { name: { kind: "text", value: "Leak" } } } });
    expect(validateDiagramIntent(mixed, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
  });
  it("enforces allowedProfiles and scene presence for architecture and non-architecture intents", () => {
    const archi = intentOf({ purpose: "architecture-components", justification: "Architecture des composants applicatifs vérifiée." });
    const emptyRefs = sceneSection("process@1", "step", intentOf({}));
    (emptyRefs.scene as Record<string, unknown>).profileRefs = [];
    const archiPort = sceneSection("process@1", "step", intentOf({}));
    (archiPort.scene as Record<string, unknown>).ports = { "port:p1": { id: "port:p1", profile: "archi@2", type: "port", owner: "entity:a", name: "p", direction: "in", attributes: {} } };
    const genericInProc = sceneSection("process@1", "step", intentOf({}), { "entity:g": { id: "entity:g", profile: "generic@2", type: "node", attributes: { name: { kind: "text", value: "Card" } } } });
    const fakeArchiRefs = sceneSection("generic@2", "node", archi);
    (fakeArchiRefs.scene as Record<string, unknown>).profileRefs = ["archi@2", "generic@2"];
    const sceneLessArchi: InlineDiagramNode = { kind: "diagram", id: "fig-m", targetRef: "fig-m", syntax: "mermaid", source: 'flowchart LR\n  a["Alpha"]', alt: "Diagramme.", diagramIntent: archi as InlineDiagramNode["diagramIntent"] };
    for (const bad of [
      sceneSection("process@1", "step", archi),
      sceneSection("generic@2", "node", archi),
      fakeArchiRefs,
      sceneLessArchi,
      emptyRefs,
      archiPort,
      genericInProc,
    ]) {
      expect(validateDiagramIntent(bad, "$.sections[0]")).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
  it("enforces validateDiagramIntent on ReportDocument while keeping diagram_placement decision-only", () => {
    const baseReport = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    const validProc = sceneSection("process@1", "step", intentOf({ justification: "Flux autonome vérifié dans un rapport." }));
    const reportOk = { ...baseReport, sections: [...baseReport.sections, validProc] };
    expect(validateFocusDocument(reportOk).ok).toBe(true);
    expect(checkFocusArtifact(reportOk).ok).toBe(true);
    for (const badSection of [sceneSection("archi@2", "component", undefined), sceneSection("process@1", "step", intentOf({ justification: "short" }))]) {
      const badReport = { ...baseReport, sections: [...baseReport.sections, badSection] };
      expect(validateFocusDocument(badReport)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });
});

describe("diagram intent is mandatory on every diagram section", () => {
  const flow: DiagramNode = { kind: "diagram", id: "semer-arroser", targetRef: "semer-arroser", syntax: "mermaid", source: 'flowchart LR\n  semer["Semer"]\n  arroser["Arroser"]\n  semer -->|puis| arroser', alt: "Semer, puis arroser." };
  const intendedFlow: DiagramNode = { ...flow, id: "semer-arroser-intent", targetRef: "semer-arroser-intent", diagramIntent: intentOf({ justification: "Flux métier du semis sans composant applicatif." }) };

  it("refuses a scene-less process diagram with no intent, in a decision dossier and in a report", () => {
    for (const doc of [
      { ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] },
      (() => { const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8")); return { ...report, sections: [...report.sections, flow] }; })(),
    ]) {
      expect(validateFocusDocument(doc)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
      expect(checkFocusArtifact(doc)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
  });

  it("names the section field and the purpose family in the refusal message", () => {
    const result = validateFocusDocument({ ...accessibleDossierFixture, sections: [flow, ...accessibleDossierFixture.sections] });
    const [first] = (result as { issues: readonly { message: string }[] }).issues;
    expect(first!.message).toMatch(/diagramIntent/);
    expect(first!.message).toMatch(/process-flow/);
    expect(first!.message).toMatch(/architecture-components/);
  });

  it("accepts the same process diagram once it declares process-flow in the section field", () => {
    const decision = { ...accessibleDossierFixture, sections: [intendedFlow, ...accessibleDossierFixture.sections] };
    expect(validateFocusDocument(decision).ok).toBe(true);
    expect(checkFocusArtifact(decision).ok).toBe(true);
    const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8"));
    expect(checkFocusArtifact({ ...report, sections: [...report.sections, intendedFlow] }).ok).toBe(true);
  });

  it("requires the intent on reference diagrams and accepts them with process-flow", () => {
    const reference: DiagramNode = { kind: "diagram", id: "fin", targetRef: "fin", sourceRef: "ext:fin-2026", renderComponent: "Figure", alt: "Échéancier financier." };
    const intended: DiagramNode = { ...reference, diagramIntent: intentOf({ justification: "Échéancier financier sans composant applicatif." }) };
    for (const doc of [
      { ...accessibleDossierFixture, sections: [reference, ...accessibleDossierFixture.sections] },
      (() => { const report = JSON.parse(readFileSync(new URL("./fixtures/benchmark-report.json", import.meta.url), "utf8")); return { ...report, sections: [...report.sections, reference] }; })(),
    ]) {
      expect(validateFocusDocument(doc)).toMatchObject({ ok: false, issues: [{ code: "archi_intent_invalid" }] });
    }
    expect(validateFocusDocument({ ...accessibleDossierFixture, sections: [intended, ...accessibleDossierFixture.sections] }).ok).toBe(true);
    expect(checkFocusArtifact({ ...accessibleDossierFixture, sections: [intended, ...accessibleDossierFixture.sections] }).ok).toBe(true);
  });
});
