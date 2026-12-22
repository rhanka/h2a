import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canonicalModule, readMoved } from "../../../scripts/moved-source.mjs";
import { paneIsReady } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";

// Invented rendered rows, including the blank spacer used by some terminal widths.
const muse = "  muse-spark-1.3-contributor · high · ~/orchard";
const codex = "  gpt-5 high · /work/orchard";
const claude = "  ⏵⏵ auto mode on (shift+tab to cycle)";
const shortcuts = "  ? for shortcuts";
const vibe = "  shift+tab to cycle · ? for shortcuts · deepseek-4.1-flash";
const box = (body) => `╭────────────────╮\n${body}\n╰────────────────╯`;
const rule = "──────────────────";

test("current_composer_draft_beats_ready_glyph_and_old_prompts", async () => {
  const screen = `❯\n${muse}\n◆ Result\n❯ unfinished note\n${muse}`;
  assert.equal(paneIsReady(screen, "muse"), true);
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  assert.equal(detectComposerDraft(screen, "muse"), "occupied");
  assert.equal(detectComposerDraft(screen), "occupied");
  assert.equal(detectComposerDraft(`❯ old question\n◆ Result\n ❯\n${muse}`, "muse"), "clear");
  assert.equal(detectComposerDraft(`❯\n${muse}`, "muse", true), "occupied");
});

for (const [profile, prompt, footer, paste] of [
  ["muse", "❯", muse, "[Pasted text #1 +12 lines]"],
  ["codex", "›", codex, "[Pasted Content 512 chars]"],
  ["claude", "❯", claude, "[Pasted text #2 +7 lines]"],
  ["agy", ">", shortcuts, "[Pasted Content 83 chars]"],
  ["vibe", ">", vibe, "[Pasted text #1 +4 lines]"],
]) {
  test(`${profile} bounds the active composer at the footer`, async () => {
    const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
    const history = `${prompt} ${paste}\n${footer}\nCompleted.\n`;
    const clean = `${history}${prompt}  \r\n${footer}\r\n  \r\n`;
    assert.equal(detectComposerDraft(clean, profile), "clear");
    assert.equal(detectComposerDraft(clean), "clear");
    const adjacent = `${prompt} ${paste}\n${footer}\n${prompt}\n${footer}`;
    assert.equal(detectComposerDraft(adjacent, profile), "clear");
    assert.equal(detectComposerDraft(adjacent), "clear");
    for (const body of [
      " unfinished", " Ready", ` ${paste}`, "\n  wrapped note", "\n\nsecond paragraph",
      `\n  ${paste}`, ` first line\n  ${prompt}`, ` first line\n${prompt}`,
      ` first line\n  second line\n\n${prompt}`, `\n  ${paste}\n${prompt}`,
      "\n" + "  wrapped\n".repeat(64) + "  last row", "\u200b",
    ]) {
      const active = `${history}${prompt}${body}\n${footer}`;
      assert.equal(detectComposerDraft(active, profile), "occupied");
      assert.equal(detectComposerDraft(active), "occupied");
    }
    for (const clipped of [
      `${prompt} unfinished`, `${prompt}\n  wrapped`, `  only the tail\n${footer}`,
      `${prompt}\n${footer}\n  unexpected row`, `${prompt}\n${footer.slice(0, 6)}`,
      `${prompt}\n  ${paste}`,
    ]) {
      assert.equal(detectComposerDraft(clipped, profile), "occupied");
      assert.equal(detectComposerDraft(clipped), "occupied", clipped);
    }
  });
}

test("unlabelled frames and clipped status lines still identify a composer", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  for (const screen of [
    `${rule}\n❯ unfinished\n${rule}`, `❯\n${muse}\n❯`,
    box("│ > unfinished   │"), "❯\n  ⏵⏵ a", ">\n  ? fo", ">\n  shif",
    "❯ unfinished\n· ? for", "❯\n  [Pasted text #1 +12 lines]",
    "›\no3 ·", "›\nmodel ·", "❯\nauto mode", "❯\nbypass permissions", "❯\nplan mode",
  ]) assert.equal(detectComposerDraft(screen), "occupied", screen);
});

test("a scrolled Muse draft survives a clipped or annotated footer", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  for (const screen of [
    "  wrapped line 1\n  wrapped line 2\n  muse-spark-1.3 · high ·",
    `  wrapped line 1\n${muse} [Pasted text #3 +4 lines]`,
  ]) {
    assert.equal(detectComposerDraft(screen, "muse"), "occupied");
    assert.equal(detectComposerDraft(screen), "occupied");
  }
});

test("a trailing prompt cannot erase wrapped or scrolled input", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  for (const first of ["❯ first line\nunindented continuation", "  line 2\n  line 3"]) {
    const screen = `${first}\n❯\n${muse}`;
    assert.equal(detectComposerDraft(screen, "muse"), "occupied");
    assert.equal(detectComposerDraft(screen), "occupied");
  }
});

test("agy requires matching rules and a complete two-line status", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  const footer = " ? for shortcuts    auto  · Gemini 4 Hydrogen · xhigh\n         (Google AI Ultra)";
  const clean = ` ${rule}\n >\n ${rule}\n${footer}`;
  for (const profile of ["agy", undefined]) {
    assert.equal(detectComposerDraft(clean, profile), "clear");
    assert.equal(detectComposerDraft(clean.replace(">", ">   Auto mode: edits auto-approved"), profile), "occupied");
    for (const clipped of [clean.replace(">", "> unfinished"), clean.replace(rule, "──"),
      clean.split("\n").slice(0, -1).join("\n"), `${clean}\n  another row`]) {
      assert.equal(detectComposerDraft(clipped, profile), "occupied");
    }
  }
});

test("framed prompts require complete borders and no continuation", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  for (const [profile, footer] of [["agy", shortcuts], ["vibe", vibe], ["claude", "? for shortcuts    ⏵⏵ auto mode on"]]) {
    const framed = (body) => `${box(body)}\n${footer}`;
    const clean = framed("│ >              │");
    assert.equal(detectComposerDraft(clean, profile), "clear");
    assert.equal(detectComposerDraft(clean.replace("╰──", "╰"), profile), "occupied");
    assert.equal(detectComposerDraft(clean.replace("│ >              │", "│ > │"), profile), "occupied");
    assert.equal(detectComposerDraft(clean.slice(clean.indexOf("\n") + 1), profile), "occupied");
    assert.equal(detectComposerDraft(framed("│ > note         │"), profile), "occupied");
    assert.equal(detectComposerDraft(framed("│ >              │\n│   another line │"), profile), "occupied");
    assert.equal(detectComposerDraft(framed("│ > note         │\n│ >              │"), profile), "occupied");
  }
  const ruled = (body) => `${rule}\n❯${body}\n${rule}\n· ? for shortcuts`;
  assert.equal(detectComposerDraft(ruled(""), "claude"), "clear");
  assert.equal(detectComposerDraft(ruled("\n  still here"), "claude"), "occupied");
});

test("only qualified layouts can return clear", async () => {
  const { detectComposerDraft } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/composer-draft");
  assert.equal(detectComposerDraft(` ❯\n\n${muse}`), "clear");
  assert.equal(detectComposerDraft(`›\n\n${codex}`, "codex"), "clear");
  assert.equal(detectComposerDraft("❯\nclaude · ~/orchard", "claude"), "clear");
  assert.equal(detectComposerDraft("›\n? for shortcuts", "codex"), "clear");
  assert.equal(detectComposerDraft("› old example\nCompleted.\n❯\n? for shortcuts"), "clear");
  assert.equal(detectComposerDraft(`  clipped continuation\n${muse}`), "occupied");
  assert.equal(detectComposerDraft("❯ unfinished\nmuse-spark-1.3 · high ·"), "occupied");
  assert.equal(detectComposerDraft(`❯ unfinished\n›\n${muse}`), "occupied");
  for (const screen of ["❯", "❯\n  see the docs · ~/orchard", "❯\n  ? for shortcuts",
    `❯\n  [Pasted Content 52 chars] · ~/orchard\n${muse}`, `❯\n${muse} [Pasted text #3 +4 lines]`]) {
    assert.equal(detectComposerDraft(screen, "muse"), "occupied");
  }
  for (const profile of ["shell", "opencode", "gemini", "mistral", "unknown"]) {
    assert.equal(detectComposerDraft(`❯ hello\n${muse}`, profile), "unsupported");
  }
  for (const screen of ["", "Welcome", "model training", "museum notes", "shift schedule",
    "The docs say ❯ means ready", "❯", "› old example\nSome prose"]) {
    assert.equal(detectComposerDraft(screen), "unsupported");
  }
  assert.equal(detectComposerDraft("Welcome to Muse Code", "muse"), "unsupported");
  assert.equal(detectComposerDraft(undefined, "muse"), "unsupported");
});

test("the independent packages ship identical detectors", () => {
  assert.equal(canonicalModule(readMoved("runtime/composer-draft.ts")),
    canonicalModule(readFileSync(new URL("../../h2a-runtime/src/composer-draft.ts", import.meta.url), "utf8")));
});
