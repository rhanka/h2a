/**
 * Unit specs for the read-only Focus CLI driver (`@sentropic/focus/cli`, Focus-M1 L3).
 *
 * Runs the CLI `run([...])` end-to-end against the L2 `.track` fixture event log
 * (`tests/.track/events.jsonl`, decision `01JFOCUSDECISION00000000000`, workspace `focus`) for each
 * `--format` (terminal / md / html), asserting legacy dossiers refuse presentation with readable
 * diagnostics and no stdout. Also asserts the non-zero exit codes + clear stderr message on a missing
 * decision-id, an unknown decision, a missing --workspace, and an unknown --format. READ-ONLY: the
 * CLI never writes a track event (the fixture is unchanged between runs).
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { Track, EventStore } from "@sentropic/track";

import { FOCUS_THEME_MAX_CSS_BYTES } from "../src/index.js";
import { run } from "../src/cli/index.js";
import { validateDecisionDossierForPresentation } from "../src/validation/index.js";

const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020.js") as new (opts: { strict: boolean }) => {
  compile: (schema: unknown) => ((value: unknown) => boolean) & { errors: unknown[] | null };
};
const validateV1Schema = new Ajv2020({ strict: false }).compile(
  require("../schemas/decision-dossier-document.v1.schema.json"),
);

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = mkdtempSync(join(tmpdir(), "focus-read-fixture-"));
const eventsPath = join(fixtureDir, "events.jsonl");
copyFileSync(join(here, ".track", "events.jsonl"), eventsPath);
afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));
const DECISION_ID = "01JFOCUSDECISION00000000000";

/** Capture stdout + stderr into buffers so the CLI can be asserted without touching globals. */
function capture(): {
  out: string;
  err: string;
  deps: { out: (t: string) => void; error: (t: string) => void };
} {
  const sink = { out: "", err: "" };
  return {
    get out() {
      return sink.out;
    },
    get err() {
      return sink.err;
    },
    deps: {
      out: (t: string) => {
        sink.out += t;
      },
      error: (t: string) => {
        sink.err += `${t}\n`;
      },
    },
  };
}

const baseArgs = (format: string): string[] => [
  DECISION_ID,
  "--workspace",
  "focus",
  "--events-path",
  eventsPath,
  "--format",
  format,
];

// The frozen log is a historical dossier: it predates presentation metadata and carries no figure.
// Readability is checked before the figure invariant, so these tests still see the readability
// refusal they pin. This one adds the figure the invariant asks for (P13), proving the same log then
// reaches the readability diagnostic instead of stopping on `missing_figure_section`.
const eventsWithFigure = (): string => {
  const withFigure = join(fixtureDir, "events-with-figure.jsonl");
  const events = readFileSync(eventsPath, "utf8").trimEnd().split("\n");
  const created = JSON.parse(events[0]);
  created.payload.dossier.diagram = {
    sourceRef: "engram:diag-focus-l2",
    renderComponent: "GanttChart",
    alt: "Lecture des dossiers de décision depuis le journal track.",
  };
  events[0] = JSON.stringify(created);
  writeFileSync(withFigure, `${events.join("\n")}\n`);
  return withFigure;
};

describe("focus CLI — blocks legacy decision presentation without inventing missing information", () => {
  it.each(["terminal", "md", "html", "json"])("still refuses %s on readability, not on the figure rule, once the historical dossier carries the required figure", async (format) => {
    const c = capture();
    expect(await run([DECISION_ID, "--workspace", "focus", "--events-path", eventsWithFigure(), "--format", format], c.deps)).toBe(1);
    expect(c.out).toBe("");
    expect(c.err).toContain("missing_owner_request");
    expect(c.err).not.toContain("missing_figure_section");
  });
});

describe("focus CLI — error handling (non-zero + clear stderr)", () => {
  it("exits 2 with a usage message when the <decision-id> is missing", async () => {
    const c = capture();
    const code = await run(["--workspace", "focus", "--events-path", eventsPath], c.deps);
    expect(code).toBe(2);
    expect(c.err).toContain("Missing <decision-id>");
    expect(c.out).toBe("");
  });

  it("exits 2 with a usage message when --workspace is missing", async () => {
    const c = capture();
    const code = await run([DECISION_ID, "--events-path", eventsPath], c.deps);
    expect(code).toBe(2);
    expect(c.err).toContain("Missing --workspace");
  });

  it("exits 2 with a usage message on an unknown --format", async () => {
    const c = capture();
    const code = await run(
      [DECISION_ID, "--workspace", "focus", "--events-path", eventsPath, "--format", "pdf"],
      c.deps,
    );
    expect(code).toBe(2);
    expect(c.err).toContain('Unknown --format "pdf"');
  });

  it("exits 3 with a not-found message on an unknown decision id", async () => {
    const c = capture();
    const code = await run(
      [
        "01JNOSUCHDECISION0000000000",
        "--workspace",
        "focus",
        "--events-path",
        eventsPath,
        "--format",
        "terminal",
      ],
      c.deps,
    );
    expect(code).toBe(3);
    expect(c.err).toContain("not found");
    expect(c.out).toBe("");
  });
});

describe("focus CLI — readable Track decisions", () => {
  it.each(["terminal", "md", "html", "default"])("renders %s, escapes HTML and leaves the log untouched", async (format) => {
    const path = join(mkdtempSync(join(fixtureDir, "readable-" + format + "-")), "events.jsonl");
    const track = new Track(new EventStore(path), { by: "owner" });
    const target = track.createItem({ kind: "feature", title: "Garden shed", workspace: "garden" });
    const dossier = JSON.parse(readFileSync(new URL("./readable-track.fixture.json", import.meta.url), "utf8"));
    const id = track.createDecision({ decisionKind: "orientation", title: "Choose the garden shed location", workspace: "garden", targets: [target], dossier });
    const before = readFileSync(path, "utf8");
    const c = capture();
    const args = [id, "--workspace", "garden", "--events-path", path];
    if (format !== "default") args.push("--format", format);
    expect(await run(args, c.deps)).toBe(0);
    expect(c.err).toBe("");
    expect(c.out).toContain("Choose the garden shed location");
    expect(c.out).toContain(dossier.readability.ownerRequestQuote);
    expect(c.out).toContain("A short walk and a clear terrace view.");
    expect(c.out).toContain("préco: Along the side wall, because");
    if (format === "html") {
      expect(c.out).toContain('&lt;script&gt;alert(&quot;shed&quot;)&lt;/script&gt; &amp; comfort');
      expect(c.out).not.toContain('<script>');
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("focus CLI — --format json (U-19)", () => {
  it("emits a presentation-validated v1 DecisionDossierDocument and leaves the log untouched", async () => {
    const path = join(mkdtempSync(join(fixtureDir, "readable-json-")), "events.jsonl");
    const track = new Track(new EventStore(path), { by: "owner" });
    const target = track.createItem({ kind: "feature", title: "Garden shed", workspace: "garden" });
    const dossier = JSON.parse(readFileSync(new URL("./readable-track.fixture.json", import.meta.url), "utf8"));
    const id = track.createDecision({ decisionKind: "orientation", title: "Choose the garden shed location", workspace: "garden", targets: [target], dossier });
    const before = readFileSync(path, "utf8");
    const c = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", path, "--format", "json"], c.deps)).toBe(0);
    expect(c.err).toBe("");
    expect(c.out.endsWith("}\n")).toBe(true);
    const doc = JSON.parse(c.out) as Record<string, unknown>;
    // v1 is selected by the ABSENCE of schemaVersion (decision-dossier-document.v2.schema.json).
    expect("schemaVersion" in doc).toBe(false);
    expect(doc.title).toBe("Choose the garden shed location");
    expect(validateDecisionDossierForPresentation(doc).ok).toBe(true);
    expect(validateV1Schema(doc), JSON.stringify(validateV1Schema.errors)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("focus CLI — --theme-css & --theme-id", () => {
  it("inlines validated theme CSS after base styles, sets data-theme with --theme-id, and keeps default output identical when absent", async () => {
    const dir = mkdtempSync(join(fixtureDir, "theme-cli-"));
    const events = join(dir, "events.jsonl");
    const track = new Track(new EventStore(events), { by: "owner" });
    const target = track.createItem({ kind: "feature", title: "Garden shed", workspace: "garden" });
    const dossier = JSON.parse(readFileSync(new URL("./readable-track.fixture.json", import.meta.url), "utf8"));
    const id = track.createDecision({ decisionKind: "orientation", title: "Choose the garden shed location", workspace: "garden", targets: [target], dossier });

    const baseline = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html"], baseline.deps)).toBe(0);
    expect(baseline.out).not.toContain("data-focus-theme");
    expect(baseline.out).not.toContain("data-theme=");

    const cssPath = join(dir, "devmtl.css");
    const css = `:root, [data-theme="devmtl"] { --st-semantic-surface-default: #0b0e14; }`;
    writeFileSync(cssPath, css, "utf8");

    const noId = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html", "--theme-css", cssPath], noId.deps)).toBe(0);
    expect(noId.out).toContain(`<style data-focus-theme>${css}</style>`);
    expect(noId.out.indexOf("<style>")).toBeGreaterThan(-1);
    expect(noId.out.indexOf("<style data-focus-theme>")).toBeGreaterThan(noId.out.indexOf("<style>"));
    expect(noId.out.match(/<article\b[^>]*>/)?.[0]).not.toContain("data-theme=");

    const withId = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html", "--theme-css", cssPath, "--theme-id", "devmtl"], withId.deps)).toBe(0);
    expect(withId.out.indexOf("<style>")).toBeGreaterThan(-1);
    expect(withId.out.indexOf("<style data-focus-theme>")).toBeGreaterThan(withId.out.indexOf("<style>"));
    expect(withId.out.match(/<article\b[^>]*>/)?.[0]).toContain('data-theme="devmtl"');
    expect(withId.out).toContain(`<style data-focus-theme>${css}</style>`);
  });

  it("exits non-zero with clear stderr on unsafe, missing, or oversized CSS", async () => {
    const dir = mkdtempSync(join(fixtureDir, "theme-cli-bad-"));
    const events = join(dir, "events.jsonl");
    const track = new Track(new EventStore(events), { by: "owner" });
    const target = track.createItem({ kind: "feature", title: "Garden shed", workspace: "garden" });
    const dossier = JSON.parse(readFileSync(new URL("./readable-track.fixture.json", import.meta.url), "utf8"));
    const id = track.createDecision({ decisionKind: "orientation", title: "Choose the garden shed location", workspace: "garden", targets: [target], dossier });

    for (const [name, content] of [
      ["import.css", `@import "https://evil.example/x.css";`],
      ["ext-url.css", `body { background: url(https://evil.example/bg.png); }`],
      ["image-set.css", `body{background-image:image-set("https://example.invalid/a.png" 1x)}`],
      ["webkit-image-set.css", `main{background-image:-webkit-image-set("https://example.invalid/b.png" 1x)}`],
      ["image-set-var.css", `:root{--leak:"https://example.invalid/c.png"} body{background-image:image-set(var(--leak) 1x)}`],
      ["image-fn.css", `body{background-image:image("https://example.invalid/d.png")}`],
      ["cross-fade.css", `body{background-image:cross-fade("https://example.invalid/e.png", "data:image/png;base64,AA")}`],
      ["src-fn.css", `body{background-image:src("https://example.invalid/f.png")}`],
      ["escaped-image-set.css", `body{background-image:\\69 mage-set("https://example.invalid/a.png" 1x)}`],
      ["close-style.css", `body { color: red; }</style><script>alert(1)</script>`],
      ["huge.css", `/* ${"x".repeat(FOCUS_THEME_MAX_CSS_BYTES)} */`],
    ] as const) {
      const badPath = join(dir, name);
      writeFileSync(badPath, content, "utf8");
      const c = capture();
      expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html", "--theme-css", badPath], c.deps)).toBe(1);
      expect(c.out).toBe("");
      expect(c.err.length).toBeGreaterThan(0);
    }

    const missing = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html", "--theme-css", join(dir, "missing.css")], missing.deps)).toBe(1);
    expect(missing.out).toBe("");

    const missingVal = capture();
    expect(await run([id, "--workspace", "garden", "--events-path", events, "--format", "html", "--theme-css"], missingVal.deps)).toBe(2);
  });
});
