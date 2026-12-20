// MR-06b (MCP Reliability v1.1, INV-17, Owner decision D7): tool admission gate.
//
// Contract: docs/contracts/mcp-reliability-v1.md section 12 (Tool admission).
// Plan: INVENTORY-AND-PLAN-r3.md section 7.9 and the MR-06b row of section 9.2.
//
// The gate compares the golden tool list (docs/contracts/golden/mcp-tools.json)
// with the merge base. Every ADDED name must carry an admission card at
// docs/contracts/tool-admissions/<tool_name>.md (40 lines at most) with the
// fixed fields of contract section 12, including a non-empty architect
// recommendation (field 8) and an owner verdict (field 9: one of
// admit-default | admit-opt-in | fold-into:<tool> | reject, plus the Track
// decision id and the date). The served placement (field 7) must agree with
// the verdict. Removals, consolidations that reduce names, aliases with a
// removal date and fields added to existing tools are outside the gate.
//
// The gate logic lives in this test file (like mcp-error-registry.test.js), so
// the increment adds no production lines: the plan row for MR-06b is
// "0 (test, docs)". The merge base defaults to origin/main, the same default
// as scripts/check-prod-lines.mjs; H2A_ADMISSION_BASE overrides it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const GOLDEN = "docs/contracts/golden/mcp-tools.json";
const CARDS_DIR = "docs/contracts/tool-admissions";
const TEMPLATE = join(CARDS_DIR, "TEMPLATE.md");
const VERDICTS = ["admit-default", "admit-opt-in", "reject"];
const FOLD = /^fold-into:[a-z][a-z0-9_]*$/;
const TRACK_ID = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;
const DATE = /\b\d{4}-\d{2}-\d{2}\b/;

function readGolden(dir) {
  return JSON.parse(readFileSync(join(dir, GOLDEN), "utf8"));
}

function mergeBase(dir) {
  const ref = process.env.H2A_ADMISSION_BASE ?? "origin/main";
  return execFileSync("git", ["merge-base", "HEAD", ref], { cwd: dir, encoding: "utf8" }).trim();
}

function goldenAt(dir, ref) {
  const out = execFileSync("git", ["show", `${ref}:${GOLDEN}`], { cwd: dir, encoding: "utf8" });
  return JSON.parse(out);
}

function cardPath(dir, name) {
  return join(dir, CARDS_DIR, `${name}.md`);
}

// Parse one admission card. Returns { ok, errors, verdict, placement, lines }.
// A card is well formed when it carries the nine fixed fields of contract
// section 12, at most 40 lines, a non-empty architect recommendation and an
// owner verdict with a Track decision id and a date. The verdict and
// recommendation tokens are anchored to the first word of the field value
// (review BLOCKING-1): a template placeholder list ("a | b | ...") or leading
// prose is refused, and an empty or unrecognised placement fails closed when
// the verdict is admit-default or admit-opt-in.
export function parseCard(text) {
  const errors = [];
  const lines = text.split("\n");
  if (lines.length > 40) errors.push(`card has ${lines.length} lines (40 at most)`);
  // The value of a field is the text right after its label separator.
  const fieldValue = (label) => {
    const re = new RegExp(`^\\s*(?:\\d+\\.\\s*)?${label}(?:\\s*\\([^)]*\\))?\\s*[:.]\\s*(.*)$`, "i");
    for (const raw of lines) {
      const m = re.exec(raw.replace(/\*\*/g, ""));
      if (m) return m[1].trim();
    }
    return null;
  };
  for (const label of ["need", "fold check", "host bound", "lock profile", "catalogue cost", "host matrix", "placement", "architect recommendation", "owner verdict"]) {
    if (fieldValue(label) === null) errors.push(`field missing: ${label}`);
  }
  // One allowed token, anchored at the start of the value; a "|" placeholder
  // list or any leading prose refuses the field instead of matching later.
  const TOKEN = /^(admit-default|admit-opt-in|fold-into:[a-z][a-z0-9_]*|reject)(?![a-z0-9_-])/;
  const anchoredToken = (value) => {
    if (!value || value.includes("|")) return null;
    const m = TOKEN.exec(value);
    return m ? m[1] : null;
  };
  const recommendation = fieldValue("architect recommendation");
  if (recommendation !== null && !anchoredToken(recommendation)) {
    errors.push("architect recommendation is not one of admit-default | admit-opt-in | fold-into:<tool> | reject");
  }
  const verdictValue = fieldValue("owner verdict");
  let verdict = null;
  if (verdictValue !== null) {
    verdict = anchoredToken(verdictValue);
    if (!verdict) errors.push("owner verdict is empty or not one of the admitted values");
    if (verdict && !TRACK_ID.test(verdictValue)) errors.push("owner verdict carries no Track decision id");
    if (verdict && !DATE.test(verdictValue)) errors.push("owner verdict carries no date");
  }
  const placementValue = fieldValue("placement");
  let placement = null;
  if (placementValue !== null) {
    // Match the leading value right after "placement:" (review MINOR-1).
    if (/^opt-in\b/i.test(placementValue)) placement = "admit-opt-in";
    else if (/^default\b/i.test(placementValue)) placement = "admit-default";
    else if (verdict === "admit-default" || verdict === "admit-opt-in") {
      // Fail closed (review BLOCKING-1): an empty or unrecognised placement on
      // a served verdict is a parse error, not a skipped agreement check.
      errors.push("placement is empty or not one of default catalogue | opt-in toolset");
    }
  }
  return { ok: errors.length === 0, errors, verdict, placement, lines: lines.length };
}

// The gate itself: given a base golden list, a head golden list and a card
// reader, return the list of refusal messages (empty = pass).
export function admissionRefusals({ base, head, readCard }) {
  const refusals = [];
  const baseNames = new Set(base);
  for (const name of head) {
    if (baseNames.has(name)) continue;
    let card;
    try {
      card = readCard(name);
    } catch {
      refusals.push(`${name}: added to the golden list with no admission card (INV-17)`);
      continue;
    }
    if (!card) {
      refusals.push(`${name}: added to the golden list with no admission card (INV-17)`);
      continue;
    }
    const parsed = parseCard(card);
    for (const error of parsed.errors) refusals.push(`${name}: ${error}`);
    if (parsed.ok) {
      if (parsed.verdict === "reject" || FOLD.test(parsed.verdict ?? "")) {
        refusals.push(`${name}: verdict is ${parsed.verdict} but the name was added to the served catalogue`);
      } else if (parsed.placement && parsed.placement !== parsed.verdict) {
        refusals.push(`${name}: placement ${parsed.placement} differs from the owner verdict ${parsed.verdict}`);
      }
    }
  }
  return refusals;
}

function readCardFrom(dir) {
  return (name) => {
    const path = cardPath(dir, name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  };
}

test("the admission card template exists with the nine fixed fields of contract section 12", () => {
  const path = join(root, TEMPLATE);
  assert.ok(existsSync(path), `${TEMPLATE} does not exist: the MR-06b card template is absent`);
  // The template carries placeholder verdict values; only the nine fixed fields
  // are required of it. Real cards are checked for a filled verdict by the
  // well-formedness and gate tests below.
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  assert.ok(lines.length <= 40, `template has ${lines.length} lines (40 at most)`);
  for (const label of ["need", "fold check", "host bound", "lock profile", "catalogue cost", "host matrix", "placement", "architect recommendation", "owner verdict"]) {
    const re = new RegExp(`^\\s*(?:\\d+\\.\\s*)?${label}(?:\\s*\\([^)]*\\))?\\s*[:.]`, "im");
    assert.ok(re.test(text.replace(/\*\*/g, "")), `template field missing: ${label}`);
  }
});

test("every card in docs/contracts/tool-admissions is well formed", () => {
  const dir = join(root, CARDS_DIR);
  assert.ok(existsSync(dir), `${CARDS_DIR} does not exist`);
  const cards = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "TEMPLATE.md" && f !== "README.md");
  for (const file of cards) {
    const parsed = parseCard(readFileSync(join(dir, file), "utf8"));
    assert.deepEqual(parsed.errors, [], `${file}:\n  ${parsed.errors.join("\n  ")}`);
  }
});

test("the gate refuses an added name with no card, an empty verdict, or a placement that differs from the verdict", () => {
  const base = ["h2a_alpha", "h2a_beta"];
  const card = (verdict, placement) => [
    "# Admission card: h2a_gamma",
    "",
    "1. need: the conductor lane needs a gamma probe.",
    "2. fold check: h2a_alpha cannot carry it (different caller).",
    "3. host bound: under 25 s, no job.",
    "4. lock profile: read-only through a snapshot.",
    "5. catalogue cost: +1 tool, 200 schema bytes.",
    "6. host matrix: all hosts covered; live validation on Claude Code and Muse Code.",
    `7. placement: ${placement}`,
    "8. architect recommendation: admit-default, one sentence reason.",
    `9. owner verdict: ${verdict} (Track 01MA85K4Y1094ZQQJ2H9TK83VD, 2026-12-19).`,
    ""
  ].join("\n");
  const cases = [
    { name: "no card", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => null, expect: /no admission card/ },
    { name: "empty verdict", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("", "default catalogue"), expect: /owner verdict is empty/ },
    { name: "placement differs", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("admit-default", "opt-in toolset"), expect: /differs from the owner verdict/ },
    { name: "reject but served", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("reject", "default catalogue"), expect: /verdict is reject/ },
    { name: "fold-into but served", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("fold-into:h2a_alpha", "default catalogue"), expect: /verdict is fold-into/ },
    { name: "removal needs no card", head: ["h2a_alpha"], readCard: () => null, expect: null },
    { name: "complete card passes", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("admit-default", "default catalogue"), expect: null },
    { name: "opt-in card passes", head: ["h2a_alpha", "h2a_beta", "h2a_gamma"], readCard: () => card("admit-opt-in", "opt-in toolset"), expect: null }
  ];
  for (const c of cases) {
    const refusals = admissionRefusals({ base, head: c.head, readCard: c.readCard });
    if (c.expect === null) assert.deepEqual(refusals, [], `${c.name}: expected no refusal, got ${refusals.join("; ")}`);
    else assert.ok(refusals.some((r) => c.expect.test(r)), `${c.name}: expected a refusal matching ${c.expect}, got ${JSON.stringify(refusals)}`);
  }
});

// Review BLOCKING-1 (REVIEW-1208): the verdict and recommendation parsing must
// be anchored to the single token immediately following the label, template
// placeholders and prose must be refused, and an empty or unrecognised
// placement must fail closed instead of skipping the agreement check.
test("the gate refuses a placeholder or prose verdict, a prose recommendation, and an empty or unrecognised placement", () => {
  const base = ["h2a_alpha", "h2a_beta"];
  const head = ["h2a_alpha", "h2a_beta", "h2a_gamma"];
  const card = ({ verdict, recommendation, placement }) => [
    "# Admission card: h2a_gamma",
    "",
    "1. need: the conductor lane needs a gamma probe.",
    "2. fold check: h2a_alpha cannot carry it (different caller).",
    "3. host bound: under 25 s, no job.",
    "4. lock profile: read-only through a snapshot.",
    "5. catalogue cost: +1 tool, 200 schema bytes.",
    "6. host matrix: all hosts covered; live validation on Claude Code and Muse Code.",
    `7. placement: ${placement}`,
    `8. architect recommendation: ${recommendation}`,
    `9. owner verdict: ${verdict}`,
    ""
  ].join("\n");
  const ID = "(Track 01MA85K4Y1094ZQQJ2H9TK83VD, 2026-12-19)";
  const filled = { verdict: `admit-default ${ID}`, recommendation: "admit-default, one sentence reason.", placement: "default catalogue" };
  const cases = [
    { name: "template placeholder verdict", card: card({ ...filled, verdict: `admit-default | admit-opt-in | fold-into:<tool> | reject ${ID}` }), expect: /owner verdict/ },
    { name: "prose verdict", card: card({ ...filled, verdict: `pending owner review of admit-default ${ID}` }), expect: /owner verdict/ },
    { name: "prose recommendation", card: card({ ...filled, recommendation: "pending architect review of admit-default" }), expect: /architect recommendation/ },
    { name: "empty placement", card: card({ ...filled, placement: "" }), expect: /placement/ },
    { name: "unrecognised placement", card: card({ ...filled, placement: "TBD" }), expect: /placement/ },
    { name: "valid card still passes", card: card(filled), expect: null }
  ];
  for (const c of cases) {
    const refusals = admissionRefusals({ base, head, readCard: () => c.card });
    if (c.expect === null) assert.deepEqual(refusals, [], `${c.name}: expected no refusal, got ${refusals.join("; ")}`);
    else assert.ok(refusals.some((r) => c.expect.test(r)), `${c.name}: expected a refusal matching ${c.expect}, got ${JSON.stringify(refusals)}`);
  }
});

test("every name added to the golden list since the merge base carries an admission card", () => {
  const base = mergeBase(root);
  const refusals = admissionRefusals({
    base: goldenAt(root, base),
    head: readGolden(root),
    readCard: readCardFrom(root)
  });
  assert.deepEqual(refusals, [], `tool admission gate (INV-17) refusals:\n  ${refusals.join("\n  ")}`);
});
