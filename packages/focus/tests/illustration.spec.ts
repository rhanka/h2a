/**
 * Ruling focus-illustration, increment 1a: the inline `image` section and the presence rule.
 *
 * The reproducer first. A v2 dossier that carries prose and three image sources but references
 * none of them from a section stays refused: an unreferenced source is evidence, never an
 * illustration. The same dossier with one `image` section pointing at a valid source passes.
 *
 * Everything here is fictitious test data: the image payloads are synthetic one-pixel assets.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { DecisionDossierDocument } from "../src/model.js";
import {
  hasIllustration,
  isValidImageSource,
  validateDecisionDossierDocument,
  validateFocusDocument,
} from "../src/validation/index.js";

const MISSING_ILLUSTRATION_MESSAGE =
  "A Focus decision dossier needs at least one illustration; add a 'diagram' section, or in schemaVersion 2 an 'image' section referencing a valid sources[] entry or an annex 'table' block under annexes[].blocks[].";

/** A 1x1 PNG, encoded inline so no fixture carries a binary asset. */
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=",
  "base64",
);
/** Minimal 1x1 headers for the other ruled rasters: only the sniffed signature matters here. */
const JPEG_BYTES = Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0]);
const GIF_BYTES = Buffer.concat([Buffer.from("GIF89a", "ascii"), Buffer.from([1, 0, 1, 0])]);
const WEBP_BYTES = ((): Buffer => {
  const bytes = Buffer.alloc(30);
  bytes.write("RIFF", 0, "ascii"); bytes.write("WEBP", 8, "ascii"); bytes.write("VP8X", 12, "ascii");
  return bytes;
})();
const RASTER_SEEDS = [
  { id: "raster-png", mediaType: "image/png", bytes: PNG_BYTES },
  { id: "raster-jpeg", mediaType: "image/jpeg", bytes: JPEG_BYTES },
  { id: "raster-webp", mediaType: "image/webp", bytes: WEBP_BYTES },
  { id: "raster-gif", mediaType: "image/gif", bytes: GIF_BYTES },
] as const;

interface SourceSeed {
  readonly id: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
}

const source = ({ id, mediaType, bytes }: SourceSeed): Record<string, unknown> => ({
  id,
  title: `Source ${id}`,
  origin: { uri: `urn:fixture:${id}` },
  mediaType,
  encoding: "base64",
  data: bytes.toString("base64"),
  sha256: createHash("sha256").update(bytes).digest("hex"),
  size: bytes.length,
  ...(mediaType.startsWith("image/") ? { width: 1, height: 1, alt: `Illustration ${id}` } : {}),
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

/** The ruling's reproducer: three image sources, none referenced by any section. */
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
  sourceId: "capture-a",
  alt: "Écran de validation factice",
  caption: "L'écran de validation factice après la migration.",
  ...overrides,
});

const withImageSection = (
  doc: DecisionDossierDocument,
  overrides: Record<string, unknown> = {},
): DecisionDossierDocument =>
  ({ ...doc, sections: [...doc.sections, imageSection(overrides)] }) as unknown as DecisionDossierDocument;

const codes = (result: { ok: boolean; issues?: readonly { code: string }[] }): string[] =>
  result.ok ? [] : (result.issues ?? []).map((issue) => issue.code);

describe("illustration presence: the reproducer", () => {
  it("refuses a v2 dossier whose three PNG sources no section references", () => {
    const doc = unreferencedImages();
    const sources = (doc as unknown as { sources: readonly { mediaType: string }[] }).sources;
    expect(sources).toHaveLength(3);
    expect(sources.every((entry) => entry.mediaType === "image/png")).toBe(true);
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
    expect(codes(validateFocusDocument(doc))).not.toContain("missing_illustration");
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
    expect(codes(validateDecisionDossierDocument(doc))).toEqual(["missing_illustration"]);
  });
});

describe("the image section shape", () => {
  it("refuses an image section carrying an unknown field", () => {
    const result = validateDecisionDossierDocument(
      withImageSection(unreferencedImages(), { href: "https://example.invalid/a.png" }),
    );
    expect(codes(result)).toContain("unknown_field");
  });

  it("refuses a blank caption", () => {
    const result = validateDecisionDossierDocument(
      withImageSection(unreferencedImages(), { caption: "   " }),
    );
    expect(codes(result)).toContain("invalid_type");
  });

  it("refuses a blank alt", () => {
    const result = validateDecisionDossierDocument(
      withImageSection(unreferencedImages(), { alt: "   " }),
    );
    expect(codes(result)).toContain("invalid_type");
  });
});

/** Appends one source, so a refusal can be aimed at a source the fixture does not yet carry. */
const withSource = (doc: DecisionDossierDocument, seed: SourceSeed): DecisionDossierDocument =>
  ({
    ...doc,
    sources: [...(doc as unknown as { sources: readonly unknown[] }).sources, source(seed)],
  }) as unknown as DecisionDossierDocument;

const TEXT_BYTES = Buffer.from("Texte factice de preuve.", "utf8");
const svgBytes = (markup: string): Buffer => Buffer.from(markup, "utf8");

describe("the image section semantic refusals", () => {
  const refusalOf = (doc: DecisionDossierDocument): string[] => codes(validateDecisionDossierDocument(doc));

  it("refuses a sourceId that resolves to no source", () => {
    const issues = refusalOf(withImageSection(unreferencedImages(), { sourceId: "absent" }));
    expect(issues).toContain("unresolved_image_source");
    // A dangling reference is also no illustration at all.
    expect(issues).toContain("missing_illustration");
  });

  it("refuses a source whose media type is not an image", () => {
    const doc = withSource(unreferencedImages(), { id: "note", mediaType: "text/plain", bytes: TEXT_BYTES });
    expect(refusalOf(withImageSection(doc, { sourceId: "note" }))).toEqual([
      "unsupported_image_media_type",
      "missing_illustration",
    ]);
  });

  it("accepts each valid embedded raster once referenced", () => {
    for (const seed of RASTER_SEEDS) {
      const doc = withSource(unreferencedImages(), seed);
      expect(codes(validateDecisionDossierDocument(withImageSection(doc, { sourceId: seed.id }))), seed.mediaType).toEqual([]);
    }
  });

  it("refuses a signature mismatch for each raster format as unsupported_image_media_type", () => {
    // Every declared raster over foreign bytes: the magic header decides, never image_metadata.
    for (const seed of RASTER_SEEDS) {
      const doc = withSource(unreferencedImages(), { id: `fake-${seed.id}`, mediaType: seed.mediaType, bytes: TEXT_BYTES });
      const issues = refusalOf(withImageSection(doc, { sourceId: `fake-${seed.id}` }));
      expect(issues, seed.mediaType).toContain("unsupported_image_media_type");
      expect(issues, seed.mediaType).not.toContain("image_metadata");
      expect(issues, seed.mediaType).toContain("missing_illustration");
    }
    // Cross-labelled rasters mismatch too: PNG bytes declared as JPEG, and conversely.
    const crossed = withSource(unreferencedImages(), { id: "crossed", mediaType: "image/jpeg", bytes: PNG_BYTES });
    expect(refusalOf(withImageSection(crossed, { sourceId: "crossed" }))).toContain("unsupported_image_media_type");
  });

  it("refuses an SVG illustration that embeds a script", () => {
    const doc = withSource(unreferencedImages(), {
      id: "svg-script",
      mediaType: "image/svg+xml",
      bytes: svgBytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    });
    expect(refusalOf(withImageSection(doc, { sourceId: "svg-script" }))).toContain(
      "unsupported_image_media_type",
    );
  });

  it("refuses an SVG illustration that reaches the network", () => {
    const doc = withSource(unreferencedImages(), {
      id: "svg-remote",
      mediaType: "image/svg+xml",
      bytes: svgBytes('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.invalid/x.png"/></svg>'),
    });
    expect(refusalOf(withImageSection(doc, { sourceId: "svg-remote" }))).toContain(
      "unsupported_image_media_type",
    );
  });

  it("refuses an SVG illustration carrying an inline handler", () => {
    const doc = withSource(unreferencedImages(), {
      id: "svg-handler",
      mediaType: "image/svg+xml",
      bytes: svgBytes('<svg xmlns="http://www.w3.org/2000/svg"><rect onload="alert(1)"/></svg>'),
    });
    expect(refusalOf(withImageSection(doc, { sourceId: "svg-handler" }))).toContain(
      "unsupported_image_media_type",
    );
  });

  it("refuses an SVG illustration embedding a foreignObject or a javascript URI", () => {
    for (const [id, markup] of [
      ["svg-foreign", '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><p>factice</p></foreignObject></svg>'],
      ["svg-js", '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="1" height="1"/></a></svg>'],
    ] as const) {
      const doc = withSource(unreferencedImages(), { id, mediaType: "image/svg+xml", bytes: svgBytes(markup) });
      expect(refusalOf(withImageSection(doc, { sourceId: id })), id).toContain("unsupported_image_media_type");
    }
  });

  it("refuses every SVG source in this increment, inert, referenced or not", () => {
    // Transitional rule: no SVG validator yet, so no SVG source is admitted at all.
    const inert = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    const referenced = withSource(unreferencedImages(), { id: "svg-clean", mediaType: "image/svg+xml", bytes: svgBytes(inert) });
    expect(refusalOf(withImageSection(referenced, { sourceId: "svg-clean" }))).toContain("unsupported_image_media_type");
    expect(isValidImageSource(source({ id: "svg-clean", mediaType: "image/svg+xml", bytes: svgBytes(inert) }) as never)).toBe(false);
    // An unreferenced SVG refuses even when a diagram already qualifies the dossier.
    const qualified = {
      ...unreferencedImages(),
      sections: [{
        kind: "diagram", id: "flow", targetRef: "flow", syntax: "plantuml",
        source: "@startuml\nA -> B\n@enduml", alt: "Un flux factice de A vers B.",
      }, QUESTION],
    } as unknown as DecisionDossierDocument;
    const stray = withSource(qualified, { id: "svg-stray", mediaType: "image/svg+xml", bytes: svgBytes(inert) });
    expect(refusalOf(stray)).toContain("unsupported_image_media_type");
    const scripted = source({
      id: "svg-script", mediaType: "image/svg+xml",
      bytes: svgBytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    });
    expect(isValidImageSource(scripted as never)).toBe(false);
  });
});

/**
 * Provenance and payload guards are guards, not accidents: the evidence shape already refuses a
 * source with no `origin`, an empty `data` or bytes whose digest does not match, so such a dossier
 * never reaches the semantic layer with a printable source. These cases pin the predicates anyway:
 * the day a carrier lets such a source through, the illustration rule must already say no.
 */
describe("the illustration provenance and payload guards", () => {
  const pngSource = (id: string): Record<string, unknown> => source({ id, mediaType: "image/png", bytes: PNG_BYTES });

  it("treats a source with no provenance as not an illustration", () => {
    const withoutOrigin = pngSource("orphan");
    delete withoutOrigin.origin;
    expect(isValidImageSource(withoutOrigin as never)).toBe(false);
  });

  it("treats a blank provenance field as no provenance", () => {
    for (const origin of [{ uri: "   " }, { repo: "r", revision: "v", path: "  " }]) {
      expect(isValidImageSource({ ...pngSource("blank"), origin } as never)).toBe(false);
    }
  });

  it("treats an empty payload as not an illustration", () => {
    expect(isValidImageSource({ ...pngSource("empty"), data: "", size: 0 } as never)).toBe(false);
  });

  it("treats a remote URL standing in for the payload as not an illustration", () => {
    const base = pngSource("remote");
    for (const data of ["https://example.invalid/a.png", "data:image/png;base64,AAAA", "file:///home/a.png"]) {
      expect(isValidImageSource({ ...base, data } as never)).toBe(false);
    }
  });

  it("refuses an absent source", () => {
    expect(isValidImageSource(undefined)).toBe(false);
  });
});

describe("source-level image validation and diagnostic precedence", () => {
  const rawDoc = (mutate: (doc: Record<string, unknown>) => void): DecisionDossierDocument => {
    const doc = JSON.parse(JSON.stringify(withImageSection(unreferencedImages()))) as Record<string, unknown>;
    mutate(doc);
    return doc as DecisionDossierDocument;
  };
  const firstSource = (doc: Record<string, unknown>): Record<string, unknown> =>
    (doc.sources as Record<string, unknown>[])[0]!;

  it("emits missing_image_provenance through the full validator, never masked", () => {
    for (const mutate of [
      (doc: Record<string, unknown>) => { delete firstSource(doc).origin; },
      (doc: Record<string, unknown>) => { firstSource(doc).origin = { uri: "   " }; },
    ]) {
      expect(codes(validateDecisionDossierDocument(rawDoc(mutate)))).toContain("missing_image_provenance");
    }
  });

  it("emits missing_or_remote_image_data for absent, remote and malformed carriers", () => {
    for (const mutate of [
      (doc: Record<string, unknown>) => { delete firstSource(doc).data; },
      (doc: Record<string, unknown>) => { firstSource(doc).data = ""; },
      (doc: Record<string, unknown>) => { firstSource(doc).data = "https://example.invalid/a.png"; },
      (doc: Record<string, unknown>) => { firstSource(doc).data = "file:///home/a.png"; },
      (doc: Record<string, unknown>) => { firstSource(doc).data = "!!!not-base64!!!"; },
      (doc: Record<string, unknown>) => { firstSource(doc).encoding = "utf8"; },
    ]) {
      expect(codes(validateDecisionDossierDocument(rawDoc(mutate)))).toContain("missing_or_remote_image_data");
    }
  });

  it("emits both contractual diagnostics when provenance and carrier are both absent", () => {
    const doc = rawDoc((value) => { delete firstSource(value).origin; delete firstSource(value).data; });
    const found = codes(validateDecisionDossierDocument(doc));
    expect(found).toContain("missing_image_provenance");
    expect(found).toContain("missing_or_remote_image_data");
  });

  it("refuses an embedded image larger than 64 KiB, referenced or not", () => {
    const large = Buffer.concat([PNG_BYTES, Buffer.alloc(65_537 - PNG_BYTES.length)]);
    const referenced = withSource(unreferencedImages(), { id: "large", mediaType: "image/png", bytes: large });
    expect(codes(validateDecisionDossierDocument(withImageSection(referenced, { sourceId: "large" })))).toContain("embedded_image_too_large");
    // Unreferenced counts too: a qualifying diagram does not excuse an invalid image source.
    const qualified = {
      ...unreferencedImages(),
      sections: [{
        kind: "diagram", id: "flow", targetRef: "flow", syntax: "plantuml",
        source: "@startuml\nA -> B\n@enduml", alt: "Un flux factice de A vers B.",
      }, QUESTION],
    } as unknown as DecisionDossierDocument;
    const stray = withSource(qualified, { id: "large-stray", mediaType: "image/png", bytes: large });
    expect(codes(validateDecisionDossierDocument(stray))).toContain("embedded_image_too_large");
    expect(isValidImageSource(source({ id: "large", mediaType: "image/png", bytes: large }) as never)).toBe(false);
  });
});
