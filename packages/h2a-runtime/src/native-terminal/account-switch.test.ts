/**
 * AS-01 — strict recognition of the first account-switch dialog.
 *
 * RULING account-switch-dialog, §Q3 « Dialog recognition »: only the two
 * validated Claude Code profiles are recognized, and only on a COMPLETE dialog
 * — the question line, the signed-in pair, the four options in their exact
 * order and wording, and exactly one unambiguous selection marker. Anything
 * else yields no match, so the caller can only notify.
 *
 * The fixtures are sanitized captures of the real dialog: same layout, same
 * option wording and ordering, same `❯` selection marker, with fictitious
 * account labels.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ACCOUNT_SWITCH_PROFILES,
  detectAccountSwitchDialog,
  type AccountSwitchDialog,
} from "./account-switch.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "account-switch");

function fixture(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

/** A matched dialog, or a failed expectation naming the refusal reason. */
function matched(screen: string, version: string): AccountSwitchDialog {
  const result = detectAccountSwitchDialog(screen, version);
  if (!result.ok) throw new Error(`expected a match, refused: ${result.reason}`);
  return result.dialog;
}

function refusal(screen: string, version: string): string {
  const result = detectAccountSwitchDialog(screen, version);
  if (result.ok) throw new Error("expected a refusal, got a match");
  return result.reason;
}

describe("AS-01 — validated version profiles", () => {
  it("declares exactly the two validated Claude Code versions", () => {
    expect([...ACCOUNT_SWITCH_PROFILES]).toEqual(["2.1.339", "2.1.340"]);
  });

  it("refuses an unknown version on a valid screen (no forward-compatible guess)", () => {
    expect(refusal(fixture("claude-2.1.339-first-dialog.txt"), "2.1.341")).toBe("unknown-version");
    expect(refusal(fixture("claude-2.1.340-first-dialog.txt"), "2.1.338")).toBe("unknown-version");
    expect(refusal(fixture("claude-2.1.339-first-dialog.txt"), "")).toBe("unknown-version");
  });
});

describe("AS-01 — both validated versions, both cursor positions", () => {
  it("reads the accounts and the selection of the 2.1.339 capture", () => {
    const dialog = matched(fixture("claude-2.1.339-first-dialog.txt"), "2.1.339");
    expect(dialog).toMatchObject({
      version: "2.1.339",
      source: "bob@example.test",
      destination: "alice@example.test",
      selectedOption: 1,
    });
    expect(dialog.options.map((o) => o.index)).toEqual([1, 2, 3, 4]);
  });

  it("reads option 4 as selected once the cursor reached it", () => {
    const dialog = matched(fixture("claude-2.1.339-first-dialog-option-4-selected.txt"), "2.1.339");
    expect(dialog.selectedOption).toBe(4);
    expect(dialog.source).toBe("dave@example.test");
    expect(dialog.destination).toBe("carol@example.test");
  });

  it("reads the framed 2.1.340 capture, cursor on Exit Claude Code", () => {
    const dialog = matched(fixture("claude-2.1.340-first-dialog.txt"), "2.1.340");
    expect(dialog).toMatchObject({ source: "bob@example.test", destination: "alice@example.test" });
    expect(dialog.selectedOption).toBe(1);
  });

  it("reads the framed 2.1.340 capture with option 4 selected", () => {
    const dialog = matched(fixture("claude-2.1.340-first-dialog-option-4-selected.txt"), "2.1.340");
    expect(dialog).toMatchObject({
      selectedOption: 4,
      source: "dave@example.test",
      destination: "carol@example.test",
    });
  });

  it("ignores a composer drawn below the dialog and keeps an unambiguous selection", () => {
    const screen = `${fixture("claude-2.1.340-first-dialog.txt")}\n❯ \n`;
    expect(matched(screen, "2.1.340").selectedOption).toBe(1);
  });
});

describe("AS-01 — drift and incomplete rendering are refused", () => {
  const base = fixture("claude-2.1.339-first-dialog.txt");

  it("refuses a screen without the dialog (ordinary prompt or scrollback)", () => {
    expect(refusal("Claude Code\n❯ ready\n", "2.1.339")).toBe("not-detected");
    expect(refusal("", "2.1.339")).toBe("not-detected");
    // The question line buried in scrollback, with no dialog structure below it.
    const scrollback = `This session belongs to another account\n${"history line\n".repeat(40)}❯ ready\n`;
    expect(refusal(scrollback, "2.1.339")).toBe("not-detected");
  });

  it("refuses altered wording and altered option ordering", () => {
    expect(refusal(base.replace("Change login", "Change account"), "2.1.339")).toBe("options-mismatch");
    expect(
      refusal(base.replace("  2. Change login\n  3.", "  2. Copy this session to alice@example.test and continue\n  3."), "2.1.339"),
    ).toBe("options-mismatch");
    const swapped = base
      .replace("❯ 1. Exit Claude Code\n  2. Change login", "❯ 2. Change login\n  1. Exit Claude Code");
    expect(refusal(swapped, "2.1.339")).toBe("options-mismatch");
  });

  it("refuses an incomplete rendering (missing option or missing question)", () => {
    expect(refusal(base.replace(/.*3\. Copy this session.*\n/, ""), "2.1.339")).toBe("options-mismatch");
    expect(refusal(base.replace("This session belongs to another account\n", ""), "2.1.339")).toBe(
      "not-detected",
    );
  });

  it("refuses an ambiguous or absent selection marker", () => {
    const both = base.replace("  2. Change login", "❯ 2. Change login");
    expect(refusal(both, "2.1.339")).toBe("ambiguous-selection");
    const none = base.replace("❯ 1. Exit Claude Code", "  1. Exit Claude Code");
    expect(refusal(none, "2.1.339")).toBe("no-selection");
  });

  it("refuses a marker that is not on an option line", () => {
    const offOption = base.replace("  Enter to confirm · Esc to cancel", "❯ Enter to confirm · Esc to cancel");
    expect(refusal(offOption, "2.1.339")).toBe("options-mismatch");
  });

  it("refuses identical source and destination accounts", () => {
    const same = base.replace("was created by bob@example.test", "was created by alice@example.test");
    expect(refusal(same, "2.1.339")).toBe("account-pair-mismatch");
  });

  it("refuses a truncated or otherwise unreadable signed-in line", () => {
    expect(
      refusal(base.replace("  alice@example.test is signed in. This session was created by bob@example.test.", ""), "2.1.339"),
    ).toBe("accounts-unreadable");
    expect(
      refusal(
        base.replace(
          "  alice@example.test is signed in. This session was created by bob@example.test.",
          "  alice@example.test is signed in. This session was created by bob@exam",
        ),
        "2.1.339",
      ),
    ).toBe("accounts-unreadable");
  });

  it("refuses a dialog whose label sits above an unrelated screen", () => {
    const fromAnother = `This session belongs to another account\n❯ ready\n`;
    expect(refusal(fromAnother, "2.1.339")).toBe("not-detected");
  });
});

describe("AS-01 — the committed captures stay fictitious and sanitized", () => {
  it("names only example.test accounts and keeps the selection marker", () => {
    for (const name of readdirSync(FIXTURES).filter((entry) => entry.endsWith(".txt"))) {
      const text = fixture(name);
      expect(text).toContain("This session belongs to another account");
      expect(text.split("\n").filter((line) => line.includes("❯"))).toHaveLength(1);
      const labels = text.match(/[^\s@→│]+@[^\s.→│]+/g) ?? [];
      expect(labels.length).toBeGreaterThan(0);
      for (const label of labels) expect(`${label}.test`).toMatch(/^[^\s@]+@example\.test$/);
    }
  });
});
