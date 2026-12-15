// Conductor-switch lot 01 (gate Q): the shipped handover template
// must carry the exact sentropic.conductor-handover/v1 contract of
// plan §2.3 — closed front-matter fields in order, mandatory body
// headings in order, literal NONE in every (empty) section, and the
// 16,384-byte / 120-line limits stated in the template itself.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const templateUrl = new URL("../../../docs/handover/template.md", import.meta.url);

const expectedFields = [
  "format", "handover_id", "role_id", "source_instance", "source_run",
  "source_claim_ref", "target_profile", "target_model", "scope",
  "created_at", "cutoff_at", "revision", "previous_handover", "coverage"
];

const expectedHeadings = [
  "## 1. Mandate",
  "## 2. Owner decisions",
  "## 3. Current state",
  "## 4. Active lanes",
  "## 5. Dependencies",
  "## 6. Open decisions and blockers",
  "## 7. Next actions",
  "## 8. Operating loop",
  "## 9. Ownership and recovery",
  "## 10. Evidence",
  "## 11. Coverage and omissions"
];

test("templateContainsAllRequiredOperationalSections", () => {
  const text = readFileSync(templateUrl, "utf8");

  // The template states the publication limits and respects them.
  assert.match(text, /16,384/);
  assert.match(text, /120 lines/);
  assert.ok(Buffer.byteLength(text, "utf8") <= 16_384, "template exceeds 16,384 bytes");
  assert.ok(text.trimEnd().split("\n").length <= 120, "template exceeds 120 lines");

  // Closed front matter: exactly the required fields, in order.
  assert.ok(text.startsWith("---\n"), "template must start with front matter");
  const closing = text.indexOf("\n---\n", 4);
  assert.ok(closing > 0, "front matter must be closed");
  const entries = text.slice(4, closing).split("\n").map((line) => {
    const match = /^([a-z_]+): (.+)$/.exec(line);
    assert.ok(match, `malformed front-matter line: ${line}`);
    return [match[1], match[2]];
  });
  assert.deepEqual(entries.map(([key]) => key), expectedFields);
  const values = Object.fromEntries(entries);
  assert.equal(values.format, "sentropic.conductor-handover/v1");
  assert.equal(values.target_profile, "muse");
  assert.equal(values.coverage, "complete-window");
  assert.equal(values.previous_handover, "NONE");
  assert.match(values.revision, /^[1-9]\d*$/);

  // Mandatory body headings: exactly the required list, in order.
  const headings = text.match(/^## .*$/gm) ?? [];
  assert.deepEqual(headings, expectedHeadings);

  // Every template section is empty and therefore holds literal NONE.
  const sections = text.split(/^## /m).slice(1);
  assert.equal(sections.length, expectedHeadings.length);
  for (const [index, section] of sections.entries()) {
    const body = section.slice(section.indexOf("\n") + 1).trim();
    assert.equal(body, "NONE", `${expectedHeadings[index]} must contain literal NONE`);
  }

  // Entry representation guidance from §2.3 stays in the template.
  for (const classification of ["observed", "owner", "asserted", "proposed", "uncertain"]) {
    assert.match(text, new RegExp(`\\b${classification}\\b`));
  }
  assert.match(text, /320 UTF-8 bytes per/);
});
