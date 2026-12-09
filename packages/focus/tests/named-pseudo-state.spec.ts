/**
 * Contract trap `focus.state1-named-pseudo-state` (architect ruling
 * named-pseudo-state, verdict (a) — blocking refusal).
 *
 * `initial` and `final` are lifecycle pseudo-states the DS draws as unlabeled
 * dots. A `state@1` entity carrying a business `name` or `label` on such a kind
 * therefore renders without its authored domain state: the decision dossier
 * silently loses « Épinglée »/« Livrable ». The refusal lives in the
 * `state@1` scene gate inside `packages/focus` validation, so the h2a dossier
 * build fails closed upstream and DS stays a pure renderer.
 */

import { describe, expect, it } from "vitest";

import { checkFocusArtifact } from "../src/artifact/index.js";
import type { DecisionDossierDocument, InlineDiagramNode } from "../src/model.js";
import { validateDecisionDossierDocument } from "../src/validation/index.js";
import { accessibleDossierFixture } from "./readability.fixture.js";

const NAME = "Épinglée";
const LABEL = "Livrable";

const MESSAGE = (id: string, kind: string, label: string): string =>
  `state@1 entity "${id}" of kind "${kind}" cannot carry name/label "${label}": initial and final pseudo-states render as unlabeled dots. Model "${label}" as a regular state connected to an unlabeled "${kind}" pseudo-state.`;

const text = (value: string): { kind: "text"; value: string } => ({ kind: "text", value });

interface EntityAttributes {
  readonly name?: { kind: "text"; value: string };
  readonly label?: { kind: "text"; value: string };
  readonly kind: { kind: "enum"; value: string };
}

const entity = (id: string, attributes: EntityAttributes) => ({
  id,
  profile: "state@1",
  type: "state",
  attributes,
});

/**
 * One state@1 scene carrying the given entities. `profileRefs` is omitted when
 * `refs` is false: a direct scene producer may declare the profile only on its
 * entities, and the refusal must not depend on the declaration surface.
 */
const sceneSection = (entities: Record<string, unknown>, refs = true): InlineDiagramNode => ({
  kind: "diagram",
  id: "lifecycle",
  targetRef: "lifecycle",
  syntax: "mermaid",
  source: "flowchart LR\n  a[\"Garden shed\"]",
  alt: "Cycle de vie du dossier.",
  scene: {
    documentId: "document:lifecycle",
    schemaVersion: { major: 1, minor: 1 },
    revision: 0,
    ...(refs ? { profileRefs: ["state@1"] } : {}),
    entities,
    relations: {},
    ports: {},
    typeDefinitions: {},
    resources: {},
    extensions: [],
  },
});

/**
 * The readable fixture with its one diagram swapped for the state@1 scene, so an
 * acceptance assertion on `.ok` exercises this rule and not the readability gate.
 * The scene is placed first, which is a valid diagram position.
 */
const dossier = (entities: Record<string, unknown>, refs = true): DecisionDossierDocument => {
  const figureless = accessibleDossierFixture.sections.filter((section) => section.kind !== "diagram");
  return { ...accessibleDossierFixture, sections: [sceneSection(entities, refs), ...figureless] };
};

const namedPseudoIssues = (entities: Record<string, unknown>, refs = true) => {
  const result = validateDecisionDossierDocument(dossier(entities, refs));
  return result.ok ? [] : [...result.issues].filter((issue) => issue.code === "FOCUS_STATE1_NAMED_PSEUDO_STATE");
};

const accepted = (entities: Record<string, unknown>, refs = true) => {
  const result = checkFocusArtifact(dossier(entities, refs));
  return result.ok ? true : { ok: result.ok, issues: result.issues.map((issue) => issue.code) };
};

describe("focus.state1-named-pseudo-state (ruling named-pseudo-state)", () => {
  it("refuses an initial pseudo-state carrying a name", () => {
    const entities = { "entity:pinned": entity("entity:pinned", { name: text(NAME), kind: { kind: "enum", value: "initial" } }) };
    expect(namedPseudoIssues(entities)).toEqual([expect.objectContaining({ message: MESSAGE("entity:pinned", "initial", NAME) })]);
    expect(checkFocusArtifact(dossier(entities))).toMatchObject({
      ok: false,
      issues: [{ code: "FOCUS_STATE1_NAMED_PSEUDO_STATE", message: MESSAGE("entity:pinned", "initial", NAME) }],
    });
  });

  it("refuses a final pseudo-state carrying a label", () => {
    const entities = { "entity:delivered": entity("entity:delivered", { label: text(LABEL), kind: { kind: "enum", value: "final" } }) };
    expect(namedPseudoIssues(entities)).toEqual([expect.objectContaining({ message: MESSAGE("entity:delivered", "final", LABEL) })]);
    expect(checkFocusArtifact(dossier(entities))).toMatchObject({
      ok: false,
      issues: [{ code: "FOCUS_STATE1_NAMED_PSEUDO_STATE", message: MESSAGE("entity:delivered", "final", LABEL) }],
    });
  });

  it("accepts an initial or final pseudo-state with no name and with a blank name", () => {
    const bare = {
      "entity:start": entity("entity:start", { kind: { kind: "enum", value: "initial" } }),
      "entity:end": entity("entity:end", { kind: { kind: "enum", value: "final" } }),
    };
    const blank = {
      "entity:start": entity("entity:start", { name: text("  "), label: text(""), kind: { kind: "enum", value: "initial" } }),
      "entity:end": entity("entity:end", { label: text(" \n "), kind: { kind: "enum", value: "final" } }),
    };
    for (const entities of [bare, blank]) {
      expect(namedPseudoIssues(entities)).toEqual([]);
      expect(accepted(entities)).toBe(true);
    }
  });

  it("refuses a named pseudo-state whose scene omits profileRefs", () => {
    const entities = { "entity:pinned": entity("entity:pinned", { name: text(NAME), kind: { kind: "enum", value: "initial" } }) };
    expect(namedPseudoIssues(entities, false)).toEqual([expect.objectContaining({ message: MESSAGE("entity:pinned", "initial", NAME) })]);
    expect(checkFocusArtifact(dossier(entities, false))).toMatchObject({
      ok: false,
      issues: [{ code: "FOCUS_STATE1_NAMED_PSEUDO_STATE", message: MESSAGE("entity:pinned", "initial", NAME) }],
    });
  });

  it("accepts a normal state carrying a name", () => {
    const entities = { "entity:open": entity("entity:open", { name: text(NAME), kind: { kind: "enum", value: "normal" } }) };
    expect(namedPseudoIssues(entities)).toEqual([]);
    expect(accepted(entities)).toBe(true);
  });
});
