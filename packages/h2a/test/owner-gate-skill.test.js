import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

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

test('the h2a skill places the owner-request role boundary before human-question guidance', () => {
  const raw = fs.readFileSync(new URL('../skills/h2a/SKILL.md', import.meta.url), 'utf8');
  const boundaryIdx = raw.indexOf('When conducting an owner request, collect and trace it.');
  const questionsIdx = raw.indexOf('## Questions for the human');
  assert.ok(boundaryIdx >= 0 && questionsIdx >= 0 && boundaryIdx < questionsIdx,
    'owner-request role boundary must precede ## Questions for the human');
  const flat = raw.replace(/\s+/g, ' ');
  for (const clause of [
    /Relay the authorized words verbatim, with their source/,
    /Never interpret, summarize, translate, select an extract, classify, propose a solution or draft a question/,
    /Only the owner selects an extract when boundaries are unclear/,
    /separate max-effort analyst running at literal `max`/,
    /leave work waiting even when an `xhigh` seat is free/,
    /Relay that analyst's questions and decision dossiers unchanged/,
    /Continue authorized operational coordination/,
    /Owning the gate record and follow-up does not grant authorship/,
    /use the resolved conductor rather than guessing from a role label/,
    /never summarize an owner request or an analyst's question or dossier/
  ]) assert.match(flat, clause);
});

test('conductor exception precedes reversible choices in using-harness and drafting in present-decision', () => {
  const usingHarness = fs.readFileSync(new URL('../skills/harness/using-harness/SKILL.md', import.meta.url), 'utf8');
  const excIdx = usingHarness.search(/Conductor exception for owner requests/i);
  const revIdx = usingHarness.indexOf('## Reversible and irreversible decisions');
  assert.ok(excIdx >= 0 && revIdx >= 0 && excIdx < revIdx,
    'conductor exception must precede ## Reversible and irreversible decisions in using-harness');
  const flatHarness = usingHarness.replace(/\s+/g, ' ');
  assert.match(flatHarness, /presents that analyst's questions and decision dossiers unchanged/);
  assert.match(flatHarness, /autonomous reversible choices are limited to authorized operational coordination/);

  const presentDecision = fs.readFileSync(new URL('../../track/skills/present-decision/SKILL.md', import.meta.url), 'utf8');
  const roleIdx = presentDecision.search(/separate max-effort analyst/);
  const titlesIdx = presentDecision.indexOf('## Titles first');
  assert.ok(roleIdx >= 0 && titlesIdx >= 0 && roleIdx < titlesIdx,
    'analyst/conductor role boundary must precede ## Titles first in present-decision');
  const flatPresent = presentDecision.replace(/\s+/g, ' ');
  assert.match(flatPresent, /separate max-effort analyst sizes, drafts, repairs and produces the dossier/);
  assert.match(flatPresent, /conductor relays the analyst's material unchanged and follows up/);
  assert.match(flatPresent, /Track writer records/);
});

test('sibling skills link the owner-request role boundary, preserve pins, and record only supplied classifications', () => {
  const harness = read('harness/SKILL.md');
  assert.match(harness, /\*\*Owner-request role boundary\*\* in the h2a skill/);
  assert.match(harness, /separate max-effort analyst/);

  const dossier = read('decision-dossier/SKILL.md');
  assert.match(dossier, /\*\*Owner-request role boundary\*\* in the h2a skill/);
  assert.match(dossier, /separate max-effort analyst \(literal `max`\)/);

  const runSkill = read('h2a-run/SKILL.md');
  assert.match(runSkill, /Preserve an explicit model or version pin verbatim/);
  assert.match(runSkill, /require literal `max` on a permitted model.*never silently substitute `xhigh`/);

  const trackOp = fs.readFileSync(new URL('../../track/skills/track-operation/SKILL.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  assert.match(trackOp, /record only the classification, title, type, or decision supplied by the separate max-effort analyst or the owner/);
});
