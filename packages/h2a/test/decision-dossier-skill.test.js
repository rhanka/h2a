import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { checkFocusArtifact } from "@sentropic/focus/artifact";
import { fnv1a64Hex, validateDiagramIntent } from "@sentropic/focus/validate";
import { canonicalJson } from "@sentropic/focus/editing";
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

test("decision-dossier SKILL.md exists, embeds the Écrire block byte-for-byte, keeps Quand as a pointer, and stays MCP-only in Faire", () => {
  assert.equal(existsSync(DECISION_DOSSIER_SKILL_URL), true, "packages/h2a/skills/decision-dossier/SKILL.md must exist");
  const focusSkill = readFileSync(FOCUS_SKILL_URL, "utf8");
  const dossierSkill = readFileSync(DECISION_DOSSIER_SKILL_URL, "utf8");

  assert.match(dossierSkill, /^---\r?\n[\s\S]*?^name:\s*decision-dossier\s*$[\s\S]*?^description:\s*\S+[\s\S]*?\r?\n---/m);

  // Byte-exact Écrire block imported from focus/SKILL.md.
  const sourceBlock = extractBoundedWritingBlock(focusSkill, "packages/focus/skills/focus/SKILL.md");
  const copiedBlock = extractBoundedWritingBlock(dossierSkill, "packages/h2a/skills/decision-dossier/SKILL.md");
  assert.equal(
    Buffer.compare(Buffer.from(sourceBlock, "utf8"), Buffer.from(copiedBlock, "utf8")),
    0,
    "decision-dossier Écrire block must be byte-identical to focus/SKILL.md writing block"
  );
  for (const pattern of FORBIDDEN_WRITING_PATTERNS) {
    assert.doesNotMatch(copiedBlock, pattern, `copied Écrire block must stay neutral (matched ${pattern})`);
  }

  // Quand section: pointer to present-decision without copying its criteria table or full checklist.
  assert.match(dossierSkill, /present-decision/);
  assert.match(dossierSkill, /decide-and-trace|decide \+ trace|décision tracée/i);
  assert.match(dossierSkill, /quick ask|question rapide/i);
  assert.doesNotMatch(dossierSkill, /\|\s*Owner criterion\s*\|\s*Request\/source\s*\|/);

  // Faire section: MCP tools only, covering full lifecycle + Step 4 safety rules.
  const afterWriting = dossierSkill.slice(dossierSkill.indexOf(END_MARKER) + END_MARKER.length);
  for (const requiredTool of [
    /h2a_focus_template/,
    /h2a_focus_check/,
    /h2a_focus_build/,
    /h2a_focus_submit_build/,
    /h2a_focus_build_result/,
    /h2a_focus_get/,
    /h2a_focus_status/,
    /artifact_comments_/,
    /h2a_send/
  ]) {
    assert.match(afterWriting, requiredTool, `Faire section must reference MCP tool ${requiredTool}`);
  }
  assert.doesNotMatch(afterWriting, /\bh2a_focus_publish\b/, "Faire section must not reference non-existent h2a_focus_publish tool");

  // No shell CLI invocations for h2a focus in Faire.
  assert.doesNotMatch(afterWriting, /\bnode\s+packages\/h2a\/dist\/bin\.js\b/);
  assert.doesNotMatch(afterWriting, /\bh2a\s+focus\s+(?:template|check|build|publish|get|status|serve|feedback)\b/);

  // Single Track writer handoff + response line boundary.
  assert.match(afterWriting, /Track/i);
  assert.match(afterWriting, /response line|ligne de réponse/i);
  assert.match(afterWriting, /never records?|ne vaut jamais|does not record/i);

  // Step 4 safety rules: announce federation/space, keep restricted, no automatic publish on time-series render.
  assert.match(afterWriting, /federation/i);
  assert.match(afterWriting, /space|workspace/i);
  assert.match(afterWriting, /restricted/);
  assert.match(afterWriting, /time-series|temporal|temporel/i);
  assert.match(afterWriting, /never auto|no automatic|aucun envoi automatique|do not automatically/i);

  // Generator check must pass byte-identically.
  execFileSync(process.execPath, [GENERATOR_SCRIPT, "--check"], {
    cwd: REPO_ROOT.pathname,
    stdio: "pipe"
  });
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
  assert.match(skill, /bound[- ]surface|surface liée/i);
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

  const focusWriting = extractBoundedWritingBlock(readFileSync(FOCUS_SKILL_URL, "utf8"), "focus/SKILL.md");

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
      assert.equal(
        Buffer.compare(
          Buffer.from(extractBoundedWritingBlock(content, `${host} installed decision-dossier`), "utf8"),
          Buffer.from(focusWriting, "utf8")
        ),
        0,
        `${host}: installed decision-dossier must preserve byte-exact writing block`
      );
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

test("decision-dossier skill documents diagram profiles, R6 intent table, R10 proof, penalty log, and a valid engram:archi@2 witness", async () => {
  const dossierSkill = readFileSync(DECISION_DOSSIER_SKILL_URL, "utf8");
  const presentSkill = readFileSync(new URL("SKILL.md", PRESENT_DECISION_DIR), "utf8");

  // Diagram profile availability on 0.21.0: generic@2/archimate@2 active; archi@2 explicitly pending L3 (>= 0.22).
  assert.match(dossierSkill, /generic@2.*archimate@2.*AVAILABLE/i);
  assert.match(dossierSkill, /archi@2.*PENDING.*0\.22/i);
  assert.doesNotMatch(dossierSkill, /archi@2[^\n]*\*\*AVAILABLE/i);
  assert.match(dossierSkill, /sequence@1.*AVAILABLE.*Required profile when diagramming actor-to-actor exchanges/i);
  assert.match(dossierSkill, /state@1.*AVAILABLE/i);
  assert.match(dossierSkill, /erd@1.*AVAILABLE/i);
  assert.doesNotMatch(dossierSkill, /upcoming lot/i);
  assert.match(dossierSkill, /process@1.*FORBIDDEN.*actor-to-actor.*sequence@1/i);
  assert.match(presentSkill, /sequence@1/);
  assert.match(presentSkill, /state@1/);

  // Rules R5, R6, R7 and verbatim penalty log entries.
  assert.match(dossierSkill, /\*\*R5\b/);
  assert.match(dossierSkill, /https:\/\/claude\.ai\/artifact\/LQBHoQ32fZ3x2jSutjDvfw/);
  assert.match(dossierSkill, /1 point additionnel de pénalité/);
  assert.match(dossierSkill, /COMMENTABLE/i);
  assert.match(dossierSkill, /\*\*R6\b/);
  assert.match(dossierSkill, /origin\s*\{?\s*repo,\s*path\s*\}?/i);
  assert.match(dossierSkill, /\*\*R7\b/);
  assert.match(dossierSkill, /R7 container occurrence:e\.<zone> requires non-empty kicker and subtitle text/);
  assert.match(dossierSkill, /10 points de penalité/);
  assert.match(dossierSkill, /conductor never writes or publishes a decision page/i);
  assert.match(dossierSkill, /withdrawn dossier is taken out of reach/i);

  // R6 intent table, editorial review of justification, and R10 full-viewport proof.
  assert.doesNotMatch(dossierSkill, /Requires an architecture diagram in the same dossier/i);
  assert.match(dossierSkill, /engram-diagram-intents-1/);
  assert.match(dossierSkill, /architecture-components/);
  assert.match(dossierSkill, /process-flow/);
  assert.match(dossierSkill, /justification/i);
  assert.match(dossierSkill, /360.*412.*1440/);
  assert.match(dossierSkill, /scrollWidth\s*<=\s*(?:window\.)?innerWidth/);
  assert.match(presentSkill, /sentropic:diagram-intent@1/);
  assert.match(presentSkill, /justification/i);
  assert.match(presentSkill, /360.*412.*1440/);
  assert.match(presentSkill, /scrollWidth\s*<=\s*(?:window\.)?innerWidth/);

  // Present-decision assets (dossier-template.md & self-audit.md) stay synced with L2 + 0.21.0/L3 boundary.
  const templateAsset = readFileSync(new URL("assets/dossier-template.md", PRESENT_DECISION_DIR), "utf8");
  const auditAsset = readFileSync(new URL("assets/self-audit.md", PRESENT_DECISION_DIR), "utf8");
  for (const [label, text] of [["dossier-template.md", templateAsset], ["self-audit.md", auditAsset]]) {
    assert.match(text, /sentropic:diagram-intent@1/, `${label} must document sentropic:diagram-intent@1`);
    assert.match(text, /engram:archi@2/, `${label} must document engram:archi@2`);
    assert.match(text, /0\.22|L3/, `${label} must mark engram:archi@2 pending L3 (>= 0.22)`);
    assert.match(text, /justification/i, `${label} must document editorial review of justification`);
  }
  assert.match(auditAsset, /360.*412.*1440/, "self-audit.md must require R10 full-viewport proof at 360, 412, 1440 px");
  assert.match(auditAsset, /scrollWidth\s*<=\s*(?:window\.)?innerWidth/, "self-audit.md must assert scrollWidth <= window.innerWidth");
  assert.doesNotMatch(auditAsset, /390\/~800/, "self-audit.md must replace stale 390/~800 check with R10 proof");

  // Extract the active 0.21.0 R7 generic@2 example and verify it compiles through diagram-views.mjs.
  const r7Match = dossierSkill.match(/```json\r?\n((?:(?!```)[\s\S])*?"profileRefs":\s*\[\s*"generic@2"\s*\](?:(?!```)[\s\S])*?)\r?\n```/);
  assert.ok(r7Match, "decision-dossier SKILL.md must include a compiling generic@2 JSON scene example for 0.21.0");
  const r7Scene = JSON.parse(r7Match[1]);
  const presExt = r7Scene.extensions.find((e) => e.namespace === "sentropic:diagram-presentation");
  assert.ok(presExt, "generic@2 example must include sentropic:diagram-presentation");
  const pres = JSON.parse(presExt.source);
  const containers = Object.values(r7Scene.entities).filter((e) => e.type === "container");
  assert.ok(containers.length > 0, "generic@2 example must contain at least one zone container");
  for (const c of containers) {
    assert.ok(pres.entities[c.id]?.text?.kicker?.trim(), `${c.id} must have non-empty kicker`);
    assert.ok(pres.entities[c.id]?.text?.subtitle?.trim(), `${c.id} must have non-empty subtitle`);
  }
  const { resolveDiagramScene, drawDiagram } = await import("../focus-kit/diagram-views.mjs");
  const r7Section = { kind: "diagram", id: "r7-skill-example", targetRef: "r7-skill-example", syntax: "mermaid", source: "The embedded scene is authoritative.", alt: "Exemple d'architecture R7 conforme.", scene: r7Scene };
  const r7Resolved = resolveDiagramScene(r7Section);
  const { drawing: r7Drawing } = drawDiagram({ ...r7Section, scene: r7Resolved });
  assert.match(r7Drawing.wide.expandedSvg, /^<svg\b/);
  assert.match(r7Drawing.narrow.expandedSvg, /^<svg\b/);

  // A 0.21.0 non-architecture scene carrying sentropic:diagram-intent@1 must also compile and keep its intent.
  const intentPayload = canonicalJson({ contract: "engram-diagram-intents-1", justification: "Flux métier séquentiel autonome sans composant d'architecture.", purpose: "process-flow" });
  const procIntentExt = { namespace: "sentropic:diagram-intent", schemaVersion: "1", scope: { kind: "document" }, validation: "validated", contentHash: fnv1a64Hex(intentPayload), source: intentPayload };
  const procSection = {
    kind: "diagram", id: "proc-intent", targetRef: "proc-intent", syntax: "mermaid", source: 'flowchart LR\n  a["Semer"] -->|puis| b["Arroser"]', alt: "Flux métier avec intention.",
    scene: { documentId: "document:proc-intent", schemaVersion: { major: 1, minor: 1 }, revision: 0, profileRefs: ["process@1"], typeDefinitions: {}, entities: { "entity:a": { id: "entity:a", profile: "process@1", type: "step", attributes: { name: { kind: "text", value: "Semer" } } }, "entity:b": { id: "entity:b", profile: "process@1", type: "step", attributes: { name: { kind: "text", value: "Arroser" } } } }, relations: { "relation:r1": { id: "relation:r1", profile: "process@1", type: "transition", endpoints: [{ role: "source", target: "entity:a" }, { role: "target", target: "entity:b" }], attributes: { label: { kind: "text", value: "puis" } } } }, ports: {}, resources: {}, extensions: [procIntentExt] },
  };
  const procResolved = resolveDiagramScene(procSection);
  assert.ok(procResolved.extensions.some((e) => e.namespace === "sentropic:diagram-intent"), "resolved scene preserves sentropic:diagram-intent");
  const { drawing: procDrawing, entry: procEntry } = drawDiagram({ ...procSection, scene: procResolved });
  assert.match(procDrawing.wide.expandedSvg, /^<svg\b/);
  assert.match(procDrawing.narrow.expandedSvg, /^<svg\b/);
  assert.ok(procEntry.scene.extensions.some((e) => e.namespace === "sentropic:diagram-intent"), "views entry preserves sentropic:diagram-intent");

  // Extract the pending-L3 archi@2 witness JSON block from SKILL.md and verify its JCS/fnv1a64 intent and R1-R5 shape.
  const match = dossierSkill.match(/```json\r?\n((?:(?!```)[\s\S])*?"profileRefs":\s*\[\s*"archi@2"(?:(?!```)[\s\S])*?)\r?\n```/);
  assert.ok(match, "decision-dossier SKILL.md must include an engram:archi@2 JSON witness");
  const scene = JSON.parse(match[1]);
  const section = { kind: "diagram", id: "archi-witness", targetRef: "archi-witness", syntax: "mermaid", source: "The embedded scene is authoritative.", alt: "Témoin archi@2 conforme.", scene };
  const intentRes = validateDiagramIntent(section, "$.sections[0]");
  assert.equal(intentRes.ok, true, JSON.stringify(intentRes));
  assert.equal(intentRes.isArchitecture, true);
  assert.equal(intentRes.viewKind, "component");
  const intentExt = scene.extensions.find((e) => e.namespace === "sentropic:diagram-intent");
  assert.equal(intentExt?.contentHash, "fnv1a64:f9b7fde50468cf0c");
  const scopes = new Set(Object.values(scene.entities).map((e) => e.attributes?.ownershipScope?.value).filter(Boolean));
  assert.deepEqual([...scopes].sort(), ["other-repo", "third-party", "this-repo"]);
  const keyringArrows = Object.values(scene.relations).filter((r) => r.profile === "archi@2" && r.type === "calls" && r.endpoints?.some((ep) => ep.target === "entity:svc-keyring"));
  assert.ok(keyringArrows.length >= 2, "archi@2 witness must demonstrate component reuse (>= 2 data-flow arrows on 1 entity)");
});
