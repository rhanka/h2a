/**
 * Ruling focus-illustration, increment 1: a dossier must carry at least one QUALIFYING illustration,
 * and an inline `image` section may supply it under `schemaVersion: 2`.
 *
 * The reproducer first. A v2 dossier that carries prose and three `image/png` sources but references
 * none of them from a section stays refused: an unreferenced source is evidence, never an
 * illustration. The same dossier with one `image` section pointing at a valid source passes.
 *
 * Everything here is fictitious test data: the PNG and SVG payloads are synthetic one-byte images.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { DecisionDossierDocument } from "../src/model.js";
import {
  hasIllustration,
  isValidImageSource,
  validateDecisionDossierDocument,
} from "../src/validation/index.js";

const MISSING_ILLUSTRATION_MESSAGE =
  "A Focus decision dossier needs at least one illustration; add a 'diagram', 'chart', or 'image' section (referencing sources[].id), or in schemaVersion 2 an annex 'table' block under annexes[].blocks[].";

/** A 1x1 PNG, encoded inline so the fixture carries no binary asset. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=",
  "base64",
);

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

interface SourceSeed {
  readonly id: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
  readonly dimensions?: { readonly width: number; readonly height: number };
}

const source = ({ id, mediaType, bytes, dimensions }: SourceSeed): Record<string, unknown> => ({
  id,
  title: `Source ${id}`,
  origin: { uri: `urn:fixture:${id}` },
  mediaType,
  encoding: "base64",
  data: bytes.toString("base64"),
  sha256: digestOf(bytes),
  size: bytes.length,
  ...(dimensions === undefined
    ? mediaType.startsWith("image/")
      ? { width: 1, height: 1, alt: `Illustration ${id}` }
      : {}
    : { ...dimensions, alt: `Illustration ${id}` }),
});

const PROSE = {
  kind: "prose",
  id: "context",
  targetRef: "context",
  markdown: "Ce dossier factice sert de support aux tests d'illustration.",
};

const QUESTION = {
  kind: "question",
  id: "choice",
  targetRef: "choice",
  question: "Faut-il retenir cette option ?",
  state: "validated",
  recommendedAnswer: "Oui.",
  answer: "Oui.",
};

/**
 * The exact reproducer named by the ruling: prose, one question, and three `image/png` sources that
 * no section references. The dossier is structurally valid — only the illustration rule refuses it.
 */
const unreferencedImages = (): DecisionDossierDocument =>
  ({
    ref: "decision:illustration",
    subject: "illustration",
    title: "Dossier factice sans illustration référencée",
    hash: "sha256:fictif-illustration",
    cursor: "count:2",
    sections: [PROSE, QUESTION],
    interactions: [],
    provenance: { source: "track:fictif", readAt: "2026-01-01T00:00:00.000Z" },
    amendmentTrace: [],
    schemaVersion: 2,
    sources: [
      source({ id: "capture-a", mediaType: "image/png", bytes: PNG_BYTES }),
      source({ id: "capture-b", mediaType: "image/png", bytes: PNG_BYTES }),
      source({ id: "capture-c", mediaType: "image/png", bytes: PNG_BYTES }),
    ],
    citations: [],
    evidenceGroups: [],
    annexes: [],
  }) as unknown as DecisionDossierDocument;

const imageSection = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: "image",
  id: "schema-change",
  targetRef: "schema-change",
  sourceId: "capture-a",
  alt: "Écran de validation factice",
  caption: "L'écran de validation factice après la migration.",
  ...overrides,
});

/** The rescuing edit: one `image` section referencing a valid source satisfies the rule. */
const withImageSection = (
  doc: DecisionDossierDocument,
  overrides: Record<string, unknown> = {},
): DecisionDossierDocument =>
  ({
    ...doc,
    sections: [...doc.sections, imageSection(overrides)],
  }) as unknown as DecisionDossierDocument;

const codes = (result: { ok: boolean; issues?: readonly { code: string }[] }): string[] =>
  result.ok ? [] : (result.issues ?? []).map((issue) => issue.code);

describe("illustration presence: the reproducer", () => {
  it("refuses a v2 dossier whose three PNG sources no section references", () => {
    const doc = unreferencedImages();
    expect(doc.sources).toHaveLength(3);
    expect(doc.sections.some((section) => section.kind === "image")).toBe(false);

    const result = validateDecisionDossierDocument(doc);
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(["missing_illustration"]);
    expect(result.ok ? "" : result.issues[0].message).toBe(MISSING_ILLUSTRATION_MESSAGE);
  });

  it("passes the same dossier once one image section references a valid source", () => {
    const result = validateDecisionDossierDocument(withImageSection(unreferencedImages()));
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("reports hasIllustration exactly as the gate decides", () => {
    expect(hasIllustration(unreferencedImages())).toBe(false);
    expect(hasIllustration(withImageSection(unreferencedImages()))).toBe(true);
  });
});

describe("illustration presence: qualifying kinds", () => {
  it("accepts a v2 annex table block", () => {
    const doc = {
      ...unreferencedImages(),
      annexes: [
        {
          id: "compare",
          title: "Comparatif factice",
          summary: "Comparatif du coût annuel des deux options retenues.",
          backRefs: [],
          blocks: [{ kind: "table", columns: ["Option", "Coût"], rows: [["Reprise", "12 400"]] }],
        },
      ],
    } as unknown as DecisionDossierDocument;
    expect(codes(validateDecisionDossierDocument(doc))).toEqual([]);
  });

  it("accepts a diagram section", () => {
    const doc = {
      ...unreferencedImages(),
      sections: [
        {
          kind: "diagram",
          id: "flow",
          targetRef: "flow",
          syntax: "plantuml",
          source: "@startuml\nA -> B\n@enduml",
          alt: "Un flux factice de A vers B.",
        },
        QUESTION,
      ],
    } as unknown as DecisionDossierDocument;
    expect(codes(validateDecisionDossierDocument(doc))).toEqual([]);
  });

  it("exempts a report", () => {
    const doc = { ...unreferencedImages(), kind: "report" } as unknown as DecisionDossierDocument;
    const result = validateDecisionDossierDocument(doc);
    expect(codes(result)).not.toContain("missing_illustration");
  });

  it("exempts a zero-illustration dossier read in history mode", () => {
    const result = validateDecisionDossierDocument(unreferencedImages(), { mode: "history" });
    expect(codes(result)).toEqual([]);
  });

  it("keeps a v1 dossier on the diagram-only rule and carries the new code", () => {
    const doc = {
      ref: "decision:v1",
      subject: "v1",
      title: "Dossier v1 factice",
      hash: "sha256:fictif-v1",
      cursor: "count:2",
      sections: [PROSE, QUESTION],
      interactions: [],
      provenance: { source: "track:fictif", readAt: "2026-01-01T00:00:00.000Z" },
      amendmentTrace: [],
    } as unknown as DecisionDossierDocument;
    const result = validateDecisionDossierDocument(doc);
    expect(codes(result)).toEqual(["missing_illustration"]);
  });
});

describe("illustration presence: the image section refusals", () => {
  const refusalOf = (doc: DecisionDossierDocument): string[] => codes(validateDecisionDossierDocument(doc));

  it("refuses an image section whose sourceId resolves to no source", () => {
    const doc = withImageSection(unreferencedImages(), { sourceId: "absent" });
    expect(refusalOf(doc)).toContain("unresolved_image_source");
  });

  it("refuses an image section pointing at a non-image media type", () => {
    const doc = unreferencedImages() as unknown as { sources: Record<string, unknown>[] } & DecisionDossierDocument;
    const text = Buffer.from("Texte factice de preuve.", "utf8");
    doc.sources = [
      ...(doc.sources as unknown as Record<string, unknown>[]),
      source({ id: "note", mediaType: "application/pdf", bytes: text }),
    ];
    expect(refusalOf(withImageSection(doc, { sourceId: "note" }))).toContain(
      "unsupported_image_media_type",
    );
  });

  it("refuses an image source whose embedded bytes are absent", () => {
    const doc = unreferencedImages() as unknown as { sources: Record<string, unknown>[] } & DecisionDossierDocument;
    const sources = doc.sources as unknown as Record<string, unknown>[];
    doc.sources = sources.map((entry) =>
      entry.id === "capture-a"
        ? {
            id: "capture-a",
            title: "Source capture-a",
            origin: { uri: "https://example.invalid/capture-a.png" },
            mediaType: "image/png",
            encoding: "base64",
            data: "",
            sha256: digestOf(PNG_BYTES),
            size: 0,
            width: 1,
            height: 1,
            alt: "Illustration distante",
          }
        : entry,
    );
    expect(refusalOf(withImageSection(doc))).toContain("missing_or_remote_image_data");
  });

  it("refuses an SVG illustration that embeds script or remote references", () => {
    const doc = unreferencedImages() as unknown as { sources: Record<string, unknown>[] } & DecisionDossierDocument;
    const hostile = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      "utf8",
    );
    doc.sources = [
      ...(doc.sources as unknown as Record<string, unknown>[]),
      source({ id: "svg", mediaType: "image/svg+xml", bytes: hostile }),
    ];
    expect(refusalOf(withImageSection(doc, { sourceId: "svg" }))).toContain(
      "unsupported_image_media_type",
    );
  });

  it("refuses an illustration whose source carries no provenance", () => {
    const doc = unreferencedImages() as unknown as { sources: Record<string, unknown>[] } & DecisionDossierDocument;
    const sources = doc.sources as unknown as Record<string, unknown>[];
    doc.sources = sources.map((entry) => {
      if (entry.id !== "capture-a") return entry;
      const { origin: _origin, title: _title, ...rest } = entry;
      return rest;
    });
    expect(refusalOf(withImageSection(doc))).toContain("missing_image_provenance");
  });
});

describe("isValidImageSource", () => {
  it("accepts the embedded PNG the schema admits", () => {
    const doc = unreferencedImages();
    const sources = (doc as unknown as { sources: readonly unknown[] }).sources;
    expect(isValidImageSource(sources[0] as never)).toBe(true);
  });

  it("refuses a remote URI standing in for embedded bytes", () => {
    expect(
      isValidImageSource({
        id: "remote",
        title: "Source remote",
        origin: { uri: "https://example.invalid/remote.png" },
        mediaType: "image/png",
        encoding: "base64",
        data: "",
        sha256: digestOf(PNG_BYTES),
        size: 0,
      } as never),
    ).toBe(false);
  });

  it("refuses an absent source", () => {
    expect(isValidImageSource(undefined)).toBe(false);
  });
});
