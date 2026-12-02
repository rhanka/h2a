// Owner rule, 2026-11-28: one independent review by default (code and design),
// never the author, on another model; a design needs a max-model reviewer; a
// second leg only on explicit request. These tests pin the skill text and the
// harness recorder default to that rule so a "≥2 legs by default" wording or
// default cannot come back unnoticed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { handleMethodVerb } from "../src/vendor/harness/cli/method-verbs.js";
import { HARNESS_SKILLS } from "../src/vendor/harness/skills/manifest.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(resolve(HERE, rel), "utf8");
const REVIEW = read("../skills/harness/review/SKILL.md");
const BRAINSTORM = read("../skills/harness/brainstorm/SKILL.md");

const TWO_BY_DEFAULT = /≥ ?2|>= ?2|at least two|require two|two eligible legs/i;

function recordReview(flags) {
  const lines = [];
  const code = handleMethodVerb(["review", "target"], { json: true, ...flags }, (l) => lines.push(l));
  assert.equal(code, 0);
  return JSON.parse(lines.join("\n"));
}

test("harness/review requires one independent leg by default, not two", () => {
  assert.doesNotMatch(REVIEW, TWO_BY_DEFAULT);
  assert.match(REVIEW, /\*\*One independent review is enough\*\*, for code and for design alike/);
  assert.match(REVIEW, /\*\*The author is never its own reviewer\.\*\*/);
  assert.match(REVIEW, /\*\*The reviewer runs on another model than the author\.\*\*/);
  assert.match(REVIEW, /`completed` requires one eligible completed leg — two only when a second leg was explicitly\s+requested/);
});

test("harness/review requires a max-model reviewer for a design target", () => {
  assert.match(REVIEW, /\*\*A design target needs a max-model reviewer\.\*\*/);
  assert.match(REVIEW, /most capable model reachable now, at its profile's maximum effort/);
  assert.match(REVIEW, /`claude-fable-5-2`\) is reviewed\s+by Carbon \(`gemini-4-carbon`\) or Astra 6\.2 \(`gpt-6\.2-astra`\)/);
  assert.match(REVIEW, /target-kind: code\|design/);
});

test("harness/review admits a second leg only on explicit request", () => {
  assert.match(REVIEW, /\*\*A second leg only when someone explicitly asks for it\*\*/);
  assert.match(REVIEW, /second-leg-requested-by/);
});

test("harness/brainstorm asks for one max-model review, not a two-peer panel", () => {
  assert.doesNotMatch(BRAINSTORM, TWO_BY_DEFAULT);
  assert.match(BRAINSTORM, /\*\*one independent adversarial review by a max model\*\*/);
});

test("the harness skill manifest no longer advertises a two-peer review", () => {
  for (const name of ["review", "brainstorm"]) {
    const entry = HARNESS_SKILLS.find((s) => s.name === name);
    assert.ok(entry, `${name} is in the manifest`);
    assert.doesNotMatch(entry.summary, TWO_BY_DEFAULT);
  }
});

test("harness review records one peer by default and two only with --consensus", () => {
  assert.equal(recordReview({}).detail.peers, 1);
  assert.equal(recordReview({}).detail.consensus, false);
  assert.equal(recordReview({ consensus: true }).detail.peers, 2);
  assert.equal(recordReview({ consensus: true, peers: "3" }).detail.peers, 3);
});
