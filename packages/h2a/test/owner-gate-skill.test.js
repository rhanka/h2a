import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { NATIVE_QUESTION_GUIDANCE } from '../dist/hosts/native-questions.js';

// Owner gates have one full procedure: the h2a skill section below. The
// harness entry points only link to it. These checks pin its safety clauses,
// the links, and the removal of wording that sent reminders into a dialog.
const read = path => fs.readFileSync(new URL(`../skills/${path}`, import.meta.url), 'utf8').replace(/\s+/g, ' ');
const skills = ['h2a/SKILL.md', 'harness/SKILL.md', 'harness/using-harness/SKILL.md', 'harness/track-report/SKILL.md'];

function ownerGateSection() {
  const text = fs.readFileSync(new URL('../skills/h2a/SKILL.md', import.meta.url), 'utf8');
  const start = text.indexOf('## Owner gates across sessions');
  assert.ok(start >= 0, 'the h2a skill keeps the owner-gate section');
  const end = text.indexOf('\n## ', start + 1);
  return text.slice(start, end < 0 ? undefined : end).replace(/\s+/g, ' ');
}

test('the h2a owner-gate section is the single full procedure', () => {
  const section = ownerGateSection();
  for (const clause of [
    /blocks this session's work now/,
    /A decision that blocks nothing now is not a gate\. Record it for async review/,
    /status row .{0,40}is not a question/,
    /track decision new --kind commitment --title "OWNER GATE <id> — <action>"/,
    /track decision ls --outcome pending --format json/,
    /sends nothing to the target while the gate question is open or its state is unknown/,
    /A reminder is an owner alert, never input typed into the target/,
    /OWNER GATE ALERT <id>/,
    /`question-planned`/,
    /only after the target or the owner reports that the question failed, closed or is not displayed/,
    /`recipient_not_live`/,
    /`h2a_blockage_raise`/,
    /`reminders-unavailable`/,
    /`maxRelaunches`/,
    /`overdue`/,
    /`AskUserQuestion` blocks the conductor/,
    /`request_user_input_async`/,
    /`missing`, `unavailable`, `peer-reported` and `trace-verified`/,
    /never records a GO/
  ]) assert.match(section, clause);
});

test('owner-gate entry points link to the single procedure', () => {
  for (const path of skills.slice(1)) {
    assert.match(read(path), /\*\*Owner gates across sessions\*\* in the h2a skill/, `${path} links the h2a procedure`);
  }
  assert.match(read('harness/using-harness/SKILL.md'), /A decision that blocks nothing now is not a gate/);
  const harness = read('harness/SKILL.md');
  assert.match(harness, /Use h2a only for the initial cross-session request/);
  assert.match(harness, /Reminders go to the owner in the conductor's session/);
});

test('no owner-gate text sends reminders or follow-up traffic into a dialog', () => {
  for (const path of skills) {
    const text = read(path);
    for (const banned of [/remind about an (?:already )?open question/i, /cross-session reminders/i, /known-safe/i,
      /attention question/i, /ticking loop/i, /full-journal discovery/i, /native-unqualified/i,
      /unexpected terminal state/i, /only for a safe destination/i]) {
      assert.doesNotMatch(text, banned, `${path}: ${banned}`);
    }
  }
});

test('the track report never offers a session-bound gate as a D-number reply', () => {
  const text = read('harness/track-report/SKILL.md');
  assert.match(text, /`answer in <session> · question <evidence level>`/);
  assert.match(text, /Give it no `D` number and keep it out of the reply line/);
  assert.match(text, /`vas y` and `D1 A` never answer a session-bound gate/);
});

const SHIPPED_ROLE_RULE_MD =
  "**When conducting an owner request, collect and trace it.** Relay the authorized words verbatim, with their source. Never interpret, summarize, translate, select an extract, classify, propose a solution or draft a question. Send qualification, analysis, proposals and disambiguation to a separate max-effort analyst. Relay that analyst's questions and decision dossiers unchanged. Track the owner's exact reply. If a source or route is missing, report the pending reference and reason. Continue authorized operational coordination.";
const SHIPPED_ROLE_RULE_PLAIN = SHIPPED_ROLE_RULE_MD.replaceAll('**', '');
const OWNER_DECISIONS_MD =
  "**Owner decisions (DEC-120):** Q1 (« A : max littéral ») — require literal `max` on a permitted model; if none is available, work waits even when an `xhigh` seat is free (never silently substitute `xhigh`). Q2 (« A : toi seul ») — only the owner selects an extract when boundaries are unclear; an instruction to send an extract never expands permission to the surrounding turn.";
const OWNER_DECISIONS_PLAIN = OWNER_DECISIONS_MD.replaceAll('**', '');

function extractBoundedBlock(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, `missing bounded block ${startMarker}..${endMarker}`);
  return text.slice(start + startMarker.length, end);
}

test('the h2a skill places the verbatim owner-request role boundary and labelled Q1/Q2 decisions before human-question guidance', () => {
  const raw = fs.readFileSync(new URL('../skills/h2a/SKILL.md', import.meta.url), 'utf8');
  const boundaryIdx = raw.indexOf('When conducting an owner request, collect and trace it.');
  const questionsIdx = raw.indexOf('## Questions for the human');
  assert.ok(boundaryIdx >= 0 && questionsIdx >= 0 && boundaryIdx < questionsIdx,
    'owner-request role boundary must precede ## Questions for the human');
  const flat = raw.replace(/\s+/g, ' ');
  const ruleIdx = flat.indexOf(SHIPPED_ROLE_RULE_MD);
  const decIdx = flat.indexOf(OWNER_DECISIONS_MD);
  assert.ok(ruleIdx >= 0, 'h2a/SKILL.md must carry DESIGN-r2 §5 shipped wording verbatim');
  assert.ok(decIdx > ruleIdx, 'labelled Q1/Q2 paragraph must follow the verbatim rule in h2a/SKILL.md');
  assert.ok(raw.includes('If a source or route is missing, report the pending reference and reason.'),
    'h2a/SKILL.md must keep the fail-closed missing-source sentence');
  assert.ok(raw.includes(NATIVE_QUESTION_GUIDANCE), 'h2a/SKILL.md must keep NATIVE_QUESTION_GUIDANCE byte-identical');
  for (const clause of [
    /Owning the gate record and follow-up does not grant authorship/,
    /use the resolved conductor rather than guessing from a role label/,
    /never summarize an owner request or an analyst's question or dossier/
  ]) assert.match(flat, clause);
});

test('conductor exception precedes reversible choices in using-harness and drafting in present-decision while preserving original dossier rules', () => {
  const usingHarness = fs.readFileSync(new URL('../skills/harness/using-harness/SKILL.md', import.meta.url), 'utf8');
  const excIdx = usingHarness.search(/Conductor exception for owner requests/i);
  const revIdx = usingHarness.indexOf('## Reversible and irreversible decisions');
  assert.ok(excIdx >= 0 && revIdx >= 0 && excIdx < revIdx,
    'conductor exception must precede ## Reversible and irreversible decisions in using-harness');
  const flatHarness = usingHarness.replace(/\s+/g, ' ');
  const harnessRuleIdx = flatHarness.indexOf(SHIPPED_ROLE_RULE_MD);
  const harnessDecIdx = flatHarness.indexOf(OWNER_DECISIONS_MD);
  assert.ok(harnessRuleIdx >= 0, 'using-harness/SKILL.md must carry the verbatim shipped rule');
  assert.ok(harnessDecIdx > harnessRuleIdx, 'using-harness/SKILL.md must place the identical Q1/Q2 paragraph after the rule');
  assert.match(flatHarness, /autonomous reversible choices are limited to authorized operational coordination/);
  assert.ok(usingHarness.includes(NATIVE_QUESTION_GUIDANCE), 'using-harness/SKILL.md must keep NATIVE_QUESTION_GUIDANCE byte-identical');

  const presentDecision = fs.readFileSync(new URL('../../track/skills/present-decision/SKILL.md', import.meta.url), 'utf8');
  const roleIdx = presentDecision.search(/separate max-effort analyst/);
  const titlesIdx = presentDecision.indexOf('## Titles first');
  assert.ok(roleIdx >= 0 && titlesIdx >= 0 && roleIdx < titlesIdx,
    'analyst/conductor role boundary must precede ## Titles first in present-decision');
  const flatPresent = presentDecision.replace(/\s+/g, ' ');
  assert.match(flatPresent, /separate max-effort analyst sizes, drafts, repairs and produces the dossier/);
  assert.match(flatPresent, /conductor relays the analyst's material unchanged and follows up/);
  assert.match(flatPresent, /Track writer records/);
  for (const originalClause of [
    'agent inconvenience never justifies one.',
    'no meaningful security, privacy, data-loss, frozen-contract or cross-owner impact',
    'When an owner preference is missing, decide alone (or keep it configurable), state the assumption within existing authorization, and ask for option confirmation if needed.',
    'Two moderate triggers also qualify; explain the concrete owner impact, not the trigger.',
    '**R1** Focus builder only, never hand-made HTML/SVG/Mermaid;',
    '**R4** check every diagram at 412 px (overflow blocks delivery);',
    '**R6** architecture cards name repo/package;',
    '**R7** Zones/cards carry non-empty `kicker` and `subtitle`/`body`.'
  ]) {
    assert.ok(flatPresent.includes(originalClause), `present-decision/SKILL.md must preserve original rule: ${originalClause}`);
  }
});

test('sibling skills, vocabulary, decisions and shared blocks align verbatim on the rule and Q1/Q2 paragraph', () => {
  const harnessRaw = fs.readFileSync(new URL('../skills/harness/SKILL.md', import.meta.url), 'utf8');
  const harness = harnessRaw.replace(/\s+/g, ' ');
  assert.match(harness, /\*\*Owner-request role boundary\*\* in the h2a skill/);
  assert.match(harness, /separate max-effort analyst/);
  assert.ok(harnessRaw.includes(NATIVE_QUESTION_GUIDANCE), 'harness/SKILL.md must keep NATIVE_QUESTION_GUIDANCE byte-identical');

  const dossierRaw = fs.readFileSync(new URL('../skills/decision-dossier/SKILL.md', import.meta.url), 'utf8');
  const dossier = dossierRaw.replace(/\s+/g, ' ');
  assert.match(dossier, /\*\*Owner-request role boundary\*\* in the h2a skill/);
  assert.ok(dossier.includes(OWNER_DECISIONS_MD), 'decision-dossier/SKILL.md must carry the identical labelled Q1/Q2 paragraph');
  const focusRaw = fs.readFileSync(new URL('../../focus/skills/focus/SKILL.md', import.meta.url), 'utf8');
  assert.equal(
    extractBoundedBlock(dossierRaw, '<!-- FOCUS-WRITING-START -->', '<!-- FOCUS-WRITING-END -->'),
    extractBoundedBlock(focusRaw, '<!-- FOCUS-WRITING-START -->', '<!-- FOCUS-WRITING-END -->'),
    'decision-dossier/SKILL.md must keep FOCUS-WRITING block byte-identical to focus/SKILL.md'
  );

  const runRaw = fs.readFileSync(new URL('../skills/h2a-run/SKILL.md', import.meta.url), 'utf8');
  const runSkill = runRaw.replace(/\s+/g, ' ');
  assert.match(runSkill, /Preserve an explicit model or version pin verbatim/);
  assert.ok(runSkill.includes('Translate Claude\'s "max" intent to `xhigh` (except for owner-request analysis).'),
    'h2a-run/SKILL.md must exempt owner-request analysis from translating Claude max to xhigh');
  assert.ok(runSkill.includes(SHIPPED_ROLE_RULE_MD), 'h2a-run/SKILL.md must carry the verbatim shipped rule');
  assert.ok(runSkill.includes(OWNER_DECISIONS_MD), 'h2a-run/SKILL.md must carry the identical labelled Q1/Q2 paragraph');
  assert.ok(runSkill.indexOf(SHIPPED_ROLE_RULE_MD) < runSkill.indexOf(OWNER_DECISIONS_MD));
  assert.ok(runRaw.includes(NATIVE_QUESTION_GUIDANCE), 'h2a-run/SKILL.md must keep NATIVE_QUESTION_GUIDANCE byte-identical');

  const trackOp = fs.readFileSync(new URL('../../track/skills/track-operation/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.match(trackOp, /record only the classification, title, type, or decision supplied by the separate max-effort analyst or the owner/);

  for (const docRel of ['../../../VOCABULARY.md', '../../../DECISIONS.md']) {
    const doc = fs.readFileSync(new URL(docRel, import.meta.url), 'utf8').replace(/\s+/g, ' ').replaceAll('**', '');
    const rIdx = doc.indexOf(SHIPPED_ROLE_RULE_PLAIN);
    const dIdx = doc.indexOf(OWNER_DECISIONS_PLAIN);
    assert.ok(rIdx >= 0, `${docRel} must carry the verbatim shipped rule`);
    assert.ok(dIdx > rIdx, `${docRel} must place the identical Q1/Q2 paragraph after the rule`);
  }
});
