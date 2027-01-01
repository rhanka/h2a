import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { checkFocusArtifact } from "@sentropic/focus/artifact";
import { runCli } from "../dist/index.js";
import { parseNativeToml } from "../dist/hosts/native-toml.js";

const REPO_ROOT = new URL("../../../", import.meta.url);
const FOCUS_SKILL_URL = new URL("../../focus/skills/focus/SKILL.md", import.meta.url);
const PRESENT_DECISION_DIR = new URL("../../track/skills/present-decision/", import.meta.url);
const DECISION_DOSSIER_SKILL_URL = new URL("../skills/decision-dossier/SKILL.md", import.meta.url);
const CLAUDE_PLUGIN_URL = new URL("../.claude-plugin/plugin.json", import.meta.url);
const CODEX_PLUGIN_URL = new URL("../.codex-plugin/plugin.json", import.meta.url);
const PROMPTS_FIXTURE_URL = new URL("./fixtures/decision-dossier-prompts.json", import.meta.url);
const GENERATOR_SCRIPT = new URL("../../../scripts/generate-plugin-declarations.mjs", import.meta.url).pathname;

const START_MARKER = "<!-- FOCUS-WRITING-START -->";
const END_MARKER = "<!-- FOCUS-WRITING-END -->";

const FORBIDDEN_WRITING_PATTERNS = [
  /\bh2a\b/i,
  /\bh2a_focus_\w+/i,
  /\bfocus\s+(?:template|check|build|publish|get|status|serve|feedback)\b/i,
  /\btrack\s+decision\b/i,
  /\bartifacts_\w+\b/i,
  /\bnode\s+packages\//i,
  /\bsentropic\.h2a\b/i
];

function extractBoundedWritingBlock(markdown, label) {
  const start = markdown.indexOf(START_MARKER);
  assert.notEqual(start, -1, `${label}: missing ${START_MARKER}`);
  assert.equal(
    markdown.indexOf(START_MARKER, start + START_MARKER.length),
    -1,
    `${label}: duplicate ${START_MARKER}`
  );
  const end = markdown.indexOf(END_MARKER);
  assert.notEqual(end, -1, `${label}: missing ${END_MARKER}`);
  assert.equal(
    markdown.indexOf(END_MARKER, end + END_MARKER.length),
    -1,
    `${label}: duplicate ${END_MARKER}`
  );
  assert.ok(end > start, `${label}: ${END_MARKER} must follow ${START_MARKER}`);
  return markdown.slice(start + START_MARKER.length, end);
}

function captureStreams(cwd) {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (chunk) => void (stdout += chunk) },
    stderr: { write: (chunk) => void (stderr += chunk) },
    cwd: () => cwd,
    get stdoutText() {
      return stdout;
    },
    get stderrText() {
      return stderr;
    }
  };
}

test("focus/SKILL.md delimits a neutral writing block with FOCUS-WRITING-START/FOCUS-WRITING-END while naive full extraction fails neutrality", () => {
  const focusSkill = readFileSync(FOCUS_SKILL_URL, "utf8");

  // Proof that naive extraction of focus/SKILL.md leaks CLI commands / h2a references.
  assert.ok(
    FORBIDDEN_WRITING_PATTERNS.some((pattern) => pattern.test(focusSkill)),
    "naive full extraction of focus/SKILL.md must fail neutrality (outside the bounded block)"
  );

  const writingBlock = extractBoundedWritingBlock(focusSkill, "packages/focus/skills/focus/SKILL.md");
  assert.ok(writingBlock.trim().length > 200, "writing block must carry the full writing rules");
  assert.match(writingBlock, /ownerRequestQuote/);
  assert.match(writingBlock, /stakesLevel/);
  assert.match(writingBlock, /readingBudgetMinutes/);
  assert.match(writingBlock, /20 words per sentence, 60 per paragraph/);
  assert.match(writingBlock, /25 words per sentence, 80 per block/);
  assert.match(writingBlock, /quantities, dates, durations and percentages in digits/);
  assert.match(writingBlock, /sourceRef.*renderComponent/);
  assert.match(writingBlock, /buildDossierViews/);
  assert.doesNotMatch(writingBlock, /\bdiagramType\b/);
  assert.doesNotMatch(writingBlock, /unless the dossier also\s+shows architecture/i);
  assert.match(writingBlock, /sentropic:diagram-intent@1/);
  assert.match(writingBlock, /engram:archi@2/);
  assert.match(writingBlock, /ownershipScope/);
  assert.match(writingBlock, /qualifiedPath/);
  assert.match(writingBlock, /dataPayload/);

  for (const pattern of FORBIDDEN_WRITING_PATTERNS) {
    assert.doesNotMatch(
      writingBlock,
      pattern,
      `bounded writing block in focus/SKILL.md must be tool/command-neutral (matched ${pattern})`
    );
  }
});

test("decision-dossier SKILL.md sends the page to the design-system module and calls no h2a Focus tool", () => {
  const skill = readFileSync(DECISION_DOSSIER_SKILL_URL, "utf8");
  assert.match(skill, /^---\r?\n[\s\S]*?^name:\s*decision-dossier\s*$[\s\S]*?^description:\s*\S+[\s\S]*?\r?\n---/m);

  // Only the prefix is named, to forbid it. No tool name and no h2a focus command remains.
  assert.match(skill, /Call no tool whose name starts with `h2a_focus_`/);
  assert.doesNotMatch(skill, /\bh2a_focus_[a-z]/);
  assert.doesNotMatch(skill, /\bh2a\s+focus\s+(?:template|check|build|publish|get|status|serve|feedback)\b/);
  assert.doesNotMatch(skill, /FOCUS-WRITING/);

  // An exact published version: a range or a local archive would not build the same page everywhere.
  assert.match(skill, /^Module: `@sentropic\/decision-dossier@\d+\.\d+\.\d+`$/m);
  for (const step of ["check", "build", "verify"]) assert.match(skill, new RegExp(`^\\d\\. \`${step}\` the `, "m"));
  assert.match(skill, /does not prove who made the page and gives no right to publish/);
  assert.doesNotMatch(skill, /\/home\//);
  assert.match(skill, /\*\*simple\*\* for steps, \*\*ArchiMate\*\* for an architecture, \*\*atlas\*\*/);
  assert.match(skill, /lengths below are advice: a longer text is never a reason to refuse/);
  assert.match(skill, /this manual checks no design/);

  // Effort sizing stays in present-decision, without a copy of its criteria table.
  assert.match(skill, /present-decision/);
  assert.doesNotMatch(skill, /\|\s*Owner criterion\s*\|\s*Request\/source\s*\|/);

  // Delivery: nothing checks automatically yet, so another reader is required.
  assert.match(skill, /No publication guard checks these pages yet/);
  assert.match(skill, /`check` and `verify` have both accepted/);
  assert.match(skill, /Never make a page or a diagram by hand, in HTML, SVG or Mermaid/);
  assert.match(skill, /If there is no request, do not present the dossier/);
  assert.match(skill, /not the author, must read the page before it is sent to the owner/);
  assert.match(skill, /Access stays restricted to the named readers/);
  assert.match(skill, /signed-out visitor, who must see nothing/);
  assert.match(skill, /publish no dossier there/);
  assert.match(skill, /Do not go back to the old Focus tools/);
  assert.match(skill, /360, 390, 412 and 1440 px/);

  // Only the owner's explicit answer counts, and one writer records it.
  assert.match(skill, /records nothing by itself/);
  assert.match(skill, /single Track writer/);
  assert.match(skill, /native question tool/);

  // The penalty log was ordered by the owner: his words stay as they are.
  assert.match(skill, /https:\/\/claude\.ai\/artifact\/LQBHoQ32fZ3x2jSutjDvfw/);
  assert.match(skill, /1 point additionnel de pénalité/);
  assert.match(skill, /10 points de penalité/);
  assert.match(skill, /conductor never writes or publishes a decision page/i);
  assert.match(skill, /withdrawn dossier is taken out of reach/i);

  execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], { cwd: REPO_ROOT.pathname, stdio: "pipe" });
});

test("the h2a and Focus skills send new owner dossiers to decision-dossier", () => {
  const h2aSkill = readFileSync(new URL("../skills/h2a/SKILL.md", import.meta.url), "utf8");
  assert.doesNotMatch(h2aSkill, /h2a_focus_|\bh2a focus\b/);
  assert.match(h2aSkill, /Use the `decision-dossier` skill/);
  const focusSkill = readFileSync(FOCUS_SKILL_URL, "utf8");
  assert.match(focusSkill, /^description: .*Abandoned for new owner dossiers/m);
  assert.match(focusSkill, /^> Abandoned for owner dossiers/m);
});

test("present-decision removes h2a tools while preserving the Q8 criteria table and response-line boundary", () => {
  const files = ["SKILL.md", "assets/dossier-template.md", "assets/self-audit.md"];
  for (const rel of files) {
    const content = readFileSync(new URL(rel, PRESENT_DECISION_DIR), "utf8");
    assert.doesNotMatch(content, /\bh2a_focus_\w+/, `present-decision/${rel} must not name h2a focus MCP tools`);
    assert.doesNotMatch(content, /\bh2a\s+focus\b/, `present-decision/${rel} must not name h2a focus CLI commands`);
  }

  const skill = readFileSync(new URL("SKILL.md", PRESENT_DECISION_DIR), "utf8");
  assert.match(skill, /assets\/owner-criteria\.template\.md/);
  assert.match(skill, /never a claude\.ai artifact/i);
  assert.match(skill, /native design-system page/i);
  assert.match(skill, /standalone|autonome/i);
  assert.match(skill, /response line|ligne de réponse/i);
  assert.match(skill, /never record approval|never records? (?:a )?decision/i);

  const criteria = readFileSync(new URL("assets/owner-criteria.template.md", PRESENT_DECISION_DIR), "utf8");
  assert.match(criteria, /\|\s*Owner criterion\s*\|\s*Request\/source\s*\|\s*Addressed by\s*\|\s*Gap or departure\s*\|/);
});

test("templates and skill texts never impose En bref, In short or En mots simples", () => {
  const banned = /En bref|In short|En mots simples/;
  for (const url of [
    new URL("../focus-kit/dossier.template.json", import.meta.url),
    new URL("../focus-kit/dossier.evidence.template.json", import.meta.url),
  ]) {
    assert.doesNotMatch(readFileSync(url, "utf8"), banned, `${url.pathname} must not impose a takeaway label`);
  }
  const skillTexts = [FOCUS_SKILL_URL, DECISION_DOSSIER_SKILL_URL];
  for (const rel of ["SKILL.md", "assets/dossier-template.md", "assets/self-audit.md", "assets/native-questions.md", "assets/owner-gates.md", "assets/owner-criteria.template.md"]) {
    skillTexts.push(new URL(rel, PRESENT_DECISION_DIR));
  }
  for (const url of skillTexts) {
    assert.doesNotMatch(readFileSync(url, "utf8"), banned, `${url.pathname} must never generate a takeaway label`);
  }
});

test("present-decision never pins a diagram variant to a page width", () => {
  // Variant selection is measured per diagram (focus-kit/src/diagram-fit.js):
  // "wide near 800" contradicts it and turns the 800 px self-audit check into a false failure.
  for (const rel of ["SKILL.md", "assets/dossier-template.md", "assets/self-audit.md"]) {
    const url = new URL(rel, PRESENT_DECISION_DIR);
    assert.doesNotMatch(readFileSync(url, "utf8"), /wide near 800/, `${url.pathname} must not pin a variant to a page width`);
  }
});

test("decision-dossier skill is declared by plugin manifests and installable across hosts", () => {
  const claudeManifest = JSON.parse(readFileSync(CLAUDE_PLUGIN_URL, "utf8"));
  const codexManifest = JSON.parse(readFileSync(CODEX_PLUGIN_URL, "utf8"));
  assert.equal(claudeManifest.skills, "./skills/");
  assert.equal(codexManifest.skills, "./skills/");

  const recipeRule = "Call no tool whose name starts with";

  for (const host of ["claude", "codex", "gemini", "agy", "muse", "vibe"]) {
    const cwd = mkdtempSync(join(tmpdir(), `h2a-decision-dossier-${host}-`));
    try {
      const streams = captureStreams(cwd);
      const rc = runCli(["install-skills", "--host", host, "--scope", "project"], streams);
      assert.equal(rc, 0, `${host}: ${streams.stderrText}`);
      const report = JSON.parse(streams.stdoutText);
      const h2aSource = report.sources.find((s) => s.source === "h2a");
      assert.ok(
        h2aSource?.skills?.some((s) => s.name === "decision-dossier"),
        `${host}: decision-dossier must be reported under h2a source`
      );
      const isToml = host === "gemini" || host === "agy";
      const installedPath = report.installed.find((p) =>
        isToml ? p.endsWith(`${sep}decision-dossier.toml`) : p.endsWith(`${sep}decision-dossier${sep}SKILL.md`)
      );
      assert.ok(installedPath, `${host}: expected decision-dossier installed artifact`);
      const raw = readFileSync(installedPath, "utf8");
      const content = isToml ? parseNativeToml(raw).prompt : raw;
      assert.ok(content.includes(recipeRule), `${host}: installed decision-dossier must forbid the h2a Focus tools`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("frozen 20-prompt evaluation corpus covers decision/report/evidence/diagram and HTML rendering alone never establishes gate validity", () => {
  assert.equal(existsSync(PROMPTS_FIXTURE_URL), true, "test/fixtures/decision-dossier-prompts.json must exist");
  const corpus = JSON.parse(readFileSync(PROMPTS_FIXTURE_URL, "utf8"));
  assert.equal(corpus.schemaVersion, 1);
  assert.ok(Array.isArray(corpus.prompts), "corpus.prompts must be an array");
  assert.equal(corpus.prompts.length, 20, "corpus must contain exactly 20 frozen prompts");

  const ids = new Set();
  const categories = new Map();
  for (const item of corpus.prompts) {
    assert.equal(typeof item.id, "string");
    assert.ok(item.id.length > 0 && !ids.has(item.id), `duplicate or empty prompt id: ${item.id}`);
    ids.add(item.id);
    assert.ok(["decision", "report", "evidence", "diagram"].includes(item.category), `unexpected category: ${item.category}`);
    categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
    assert.ok(["fr", "en"].includes(item.locale), `unexpected locale: ${item.locale}`);
    assert.ok(["decision", "report"].includes(item.expectedDocumentType), `unexpected documentType: ${item.expectedDocumentType}`);
    assert.equal(typeof item.prompt, "string");
    assert.ok(item.prompt.trim().length >= 30, `prompt ${item.id} is too short`);
  }

  for (const requiredCategory of ["decision", "report", "evidence", "diagram"]) {
    assert.ok((categories.get(requiredCategory) ?? 0) >= 4, `category ${requiredCategory} must be well represented`);
  }

  // Gate authority proof: HTML output alone is never validity; invalid JSON fails checkFocusArtifact.
  const invalidDoc = {
    ref: "collision-id",
    subject: "Invalid sample",
    title: "Invalid sample — gate must refuse",
    hash: "draft:1",
    cursor: "draft:1",
    readability: {
      ownerRequestQuote: "Check that the gate rejects collisions.",
      stakes: "Avoid accepting broken anchors.",
      stakesLevel: "low",
      readingBudgetMinutes: 2
    },
    sections: [
      // A decision dossier carries at least one figure (P13); this one is here so the gate's refusal
      // is the anchor collision under test, not the absence of a figure.
      {
        kind: "diagram",
        id: "diag-gate",
        targetRef: "diag-gate",
        sourceRef: "engram:diag-gate-collision",
        renderComponent: "GanttChart",
        alt: "Gate refusal sample figure: one documented anchor collision."
      },
      { kind: "prose", id: "collision-id", targetRef: "collision-id", markdown: "En bref : Collision sur doc.ref." }
    ],
    interactions: [],
    provenance: { source: "test:gate", readAt: "2026-11-21T00:00:00Z" },
    amendmentTrace: []
  };
  const gateVerdict = checkFocusArtifact(invalidDoc);
  assert.equal(gateVerdict.ok, false, "invalid dossier must be refused by checkFocusArtifact");
  assert.ok(
    gateVerdict.issues.some((i) => i.code === "focus-anchor-equals-document-ref"),
    "gate must report structured R6 refusal"
  );
});

test("present-decision and its assets propose only the three native diagrams", () => {
  for (const rel of ["SKILL.md", "assets/dossier-template.md", "assets/self-audit.md"]) {
    const text = readFileSync(new URL(rel, PRESENT_DECISION_DIR), "utf8");
    assert.match(text, /simple/i, rel);
    assert.match(text, /ArchiMate/, rel);
    assert.match(text, /atlas/i, rel);
    assert.doesNotMatch(text, /(?:generic|archimate|archi|sequence|state|erd|dataflow|process)@\d|diagram-intent|DecisionDossierDocument/, rel);
  }
  assert.match(readFileSync(new URL("assets/self-audit.md", PRESENT_DECISION_DIR), "utf8"), /360.*390.*412.*1440/);
  assert.match(readFileSync(new URL("SKILL.md", PRESENT_DECISION_DIR), "utf8"), /Use only three diagrams: simple for steps, ArchiMate for architecture, atlas/);
});
