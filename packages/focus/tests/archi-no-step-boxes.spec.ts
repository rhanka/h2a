import { describe, expect, it } from "vitest";
import { checkFocusArtifact } from "../src/artifact/index.js";
import { canonicalJson } from "../src/editing/digest.js";
import type { InlineDiagramNode } from "../src/model.js";
import { ARCHI2_REFUSED_ENTITY_TYPES, validateDiagramIntent } from "../src/validation/diagram-intent.js";
import { fnv1a64Hex } from "../src/validation/diagram-intent.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const intentExt = (purpose: string) => {
  const source = canonicalJson({ contract: "engram-diagram-intents-1", justification: "Flux métier autonome sans composant d'architecture.", purpose });
  return { namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: fnv1a64Hex(source), source };
};

type Rec = { profile: string; type: string; name: string };
const rec = (id: string, profile: string, type: string, name: string) => ({
  id,
  profile,
  type,
  attributes: { name: { kind: "text", value: name } },
});

const scene = (entities: readonly Rec[], relations: readonly { id: string; profile: string; type: string }[] = []) => ({
  documentId: "document:fig",
  schemaVersion: { major: 1, minor: 1 },
  revision: 0,
  profileRefs: [...new Set(entities.map((e) => e.profile))],
  entities: Object.fromEntries(entities.map((e) => [e.id, rec(e.id, e.profile, e.type, e.name)])),
  relations: Object.fromEntries(
    relations.map((r) => [
      r.id,
      { ...r, endpoints: [{ role: "source", target: entities[0]?.id ?? "entity:x" }, { role: "target", target: entities[1]?.id ?? "entity:y" }], attributes: {} },
    ]),
  ),
  ports: {},
  typeDefinitions: {},
  resources: {},
  extensions: [],
});

const diagram = (id: string, purpose: string, entities: readonly Rec[], relations: readonly { id: string; profile: string; type: string }[] = []): InlineDiagramNode => ({
  kind: "diagram",
  id,
  targetRef: id,
  syntax: "mermaid",
  source: 'flowchart LR\n  a["Alpha"]',
  alt: "Diagramme.",
  scene: { ...scene(entities, relations), extensions: [intentExt(purpose)] },
});

const componentsDossier = (section: InlineDiagramNode) => checkFocusArtifact({ ...accessibleDossierFixture, sections: [section, ...accessibleDossierFixture.sections] });

describe("R1 interim gate — an architecture diagram never boxes a step/behaviour element", () => {
  it("refuses a fictive architecture diagram with a Virement process box", () => {
    const s = diagram("virement-archi", "architecture-components", [
      { id: "entity:crm", profile: "archimate@2", type: "application-component", name: "CRM" },
      { id: "entity:virement", profile: "archimate@2", type: "business-process", name: "Virement" },
    ]);
    const result = componentsDossier(s);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      {
        path: '$.sections[0].scene.entities["entity:virement"]',
        code: "archi2-foreign-record-disallowed",
        message: expect.stringContaining("process diagram"),
        subjectRef: "entity:virement",
      },
    ]);
    expect(JSON.stringify(result.issues)).not.toContain("archi2-profile-required");
  });

  it("accepts the same content as a process@1 process-flow diagram", () => {
    const s = diagram("virement-process", "process-flow", [
      { id: "entity:recois", profile: "process@1", type: "step", name: "Reçois l'ordre" },
      { id: "entity:execute", profile: "process@1", type: "step", name: "Exécute le virement" },
    ]);
    const result = componentsDossier(s);
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });

  it("accepts a pure component architecture diagram", () => {
    const s = diagram("archi-ok", "architecture-components", [
      { id: "entity:crm", profile: "archi@2", type: "application-component", name: "CRM" },
      { id: "entity-store", profile: "archi@2", type: "data-object", name: "Registre" },
      { id: "entity-grp", profile: "archi@2", type: "grouping", name: "Domaine" },
    ]);
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
  });

  it.each(ARCHI2_REFUSED_ENTITY_TYPES)("refuses archimate@2 behaviour type %s in an architecture view", (type) => {
    const s = diagram("behaviour-box", "architecture-deployment", [{ id: "entity:b", profile: "archimate@2", type, name: "B" }]);
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({
      ok: false,
      issues: [{ code: "archi2-foreign-record-disallowed", subjectRef: "entity:b" }],
    });
  });

  it("refuses behaviour types in a mixed-ERD architecture view too", () => {
    const s = diagram("mixed", "architecture-mixed-erd", [
      { id: "entity-app", profile: "archimate@2", type: "application-component", name: "App" },
      { id: "entity-fn", profile: "archimate@2", type: "business-function", name: "Contrôler" },
    ]);
    const result = componentsDossier(s);
    expect(result.issues.map((i) => i.code)).toEqual(["archi2-foreign-record-disallowed"]);
    expect(result.issues[0]?.path).toBe('$.sections[0].scene.entities["entity-fn"]');
  });

  it("accepts an archimate@2 flow arrow between two components (data transfer)", () => {
    const s = diagram(
      "edge-flow",
      "architecture-components",
      [
        { id: "entity:a", profile: "archimate@2", type: "application-component", name: "A" },
        { id: "entity:b", profile: "archimate@2", type: "application-component", name: "B" },
      ],
      [{ id: "relation:r1", profile: "archimate@2", type: "flow" }],
    );
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
    expect(componentsDossier(s).ok).toBe(true);
  });

  it("refuses a triggering arrow between two archimate@2 components", () => {
    const s = diagram(
      "edge-trigger",
      "architecture-components",
      [
        { id: "entity:a", profile: "archimate@2", type: "application-component", name: "A" },
        { id: "entity:b", profile: "archimate@2", type: "application-component", name: "B" },
      ],
      [{ id: "relation:r1", profile: "archimate@2", type: "triggering" }],
    );
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({
      ok: false,
      issues: [{ path: '$.sections[0].scene.relations["relation:r1"]', code: "archi2-edge-class-disallowed", subjectRef: "relation:r1" }],
    });
  });

  it("passes intent validation for an archimate@2 component view without a behaviour box", () => {
    const s = diagram("archimate-intent", "architecture-components", [
      { id: "entity:app", profile: "archimate@2", type: "application-component", name: "App" },
      { id: "entity:data", profile: "archimate@2", type: "data-object", name: "Registre" },
    ]);
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true, viewKind: "component" });
    expect(JSON.stringify(componentsDossier(s))).not.toContain("archi2-profile-required");
  });

  it("refuses generic@2 node boxes in an architecture view with archi_intent_invalid", () => {
    const s = diagram(
      "generic-archi",
      "architecture-components",
      [
        { id: "entity:n1", profile: "generic@2", type: "node", name: "Boîte A" },
        { id: "entity:n2", profile: "generic@2", type: "node", name: "Boîte B" },
      ],
      [{ id: "relation:l1", profile: "generic@2", type: "link" }],
    );
    const result = componentsDossier(s);
    expect(result.ok).toBe(false);
    expect(result.issues.map((i) => i.code)).toEqual(["archi_intent_invalid"]);
  });

  it("keeps the legend and legend-key records admitted in an archimate@2 architecture view", () => {
    const s = diagram("legend", "architecture-components", [
      { id: "entity:app", profile: "archimate@2", type: "application-component", name: "App" },
      { id: "entity:legend", profile: "generic@2", type: "legend", name: "Légende" },
      { id: "entity:key", profile: "generic@2", type: "legend-key", name: "Clé" },
    ]);
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true });
  });

  it("suggests the component that offers a refused service", () => {
    const s = diagram("service", "architecture-deployment", [
      { id: "entity:svc", profile: "archimate@2", type: "application-service", name: "Service de paiement" },
    ]);
    const result = componentsDossier(s);
    expect(result.issues).toEqual([
      {
        path: '$.sections[0].scene.entities["entity:svc"]',
        code: "archi2-foreign-record-disallowed",
        message: expect.stringContaining("use application-component or application-interface for the component that offers it"),
        subjectRef: "entity:svc",
      },
    ]);
  });

  it("never guesses from labels: a component typed box labelled Virement passes", () => {
    const s = diagram("label", "architecture-components", [
      { id: "entity:virement", profile: "archi@2", type: "application-component", name: "Virement" },
    ]);
    expect(validateDiagramIntent(s, "$.sections[0]")).toMatchObject({ ok: true, isArchitecture: true });
  });

  it("sorts diagnostics deterministically by path then code", () => {
    const s = diagram(
      "sorted",
      "architecture-components",
      [
        { id: "entity:z", profile: "archimate@2", type: "business-event", name: "Z" },
        { id: "entity:a", profile: "archimate@2", type: "business-process", name: "A" },
      ],
      [{ id: "relation:r9", profile: "archimate@2", type: "triggering" }],
    );
    const paths = componentsDossier(s).issues.map((i) => i.path);
    expect(paths).toEqual([...paths].sort());
  });
});
