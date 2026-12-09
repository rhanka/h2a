/**
 * Strict recognition of Claude Code's first account-switch dialog (AS-01).
 *
 * RULING account-switch-dialog, §Q3 « Dialog recognition ». After the owner
 * switches the claude.ai account, Claude Code opens a blocking dialog in every
 * hosted session: « This session belongs to another account », with four
 * options, the first one — Exit Claude Code — preselected. Automated
 * continuation is only permissible over a screen that is recognized
 * UNEQUIVOCALLY, so this module is built to refuse:
 *
 * - only the validated version profiles are recognized; an unknown or missing
 *   Claude Code version is a refusal, never a forward-compatible guess;
 * - the dialog must be COMPLETE — the question line, the signed-in pair, and
 *   the four options in their exact order and exact wording, in one unbroken
 *   block at the bottom of the screen (a text match buried in scrollback is
 *   never a match);
 * - exactly one `❯` marker must sit on an option line: none or several is a
 *   refusal, because the cursor position decides what Enter would do.
 *
 * Nothing here reads a live terminal, holds a controller lease or sends input.
 * The caller receives a matched dialog plus the two displayed account labels,
 * and decides — under its own policy — whether anything may happen at all.
 */

/** The validated Claude Code profiles. Any other version is refused. */
export const ACCOUNT_SWITCH_PROFILES = Object.freeze(["2.1.339", "2.1.340"] as const);
export type AccountSwitchProfile = (typeof ACCOUNT_SWITCH_PROFILES)[number];

/** Selection marker Claude Code draws on the focused option. */
export const ACCOUNT_SWITCH_SELECTION_MARKER = "❯";

const QUESTION_RE = /^\s*This session belongs to another account\s*$/;
const ACCOUNTS_RE =
  /^\s*(?<destination>[^\s@│┃║|]+@[^\s@│┃║|]+) is signed in\. This session was created by (?<source>[^\s@│┃║|]+)\.\s*$/;
const FOOTER_RE = /^\s*Enter to confirm · Esc to cancel\s*$/;
const OPTION_RE =
  /^\s*(?<marker>❯\s*)?(?<index>[1-4])\.\s+(?<label>\S.*?)\s*$/;

export type AccountSwitchRefusal =
  | "not-detected"
  | "unknown-version"
  | "options-mismatch"
  | "no-selection"
  | "ambiguous-selection"
  | "accounts-unreadable"
  | "account-pair-mismatch";

export type AccountSwitchOption = Readonly<{
  index: 1 | 2 | 3 | 4;
  label: string;
  /** True when `❯` sits on this option. */
  selected: boolean;
}>;

export type AccountSwitchDialog = Readonly<{
  version: AccountSwitchProfile;
  kind: "first-dialog";
  /** Displayed label of the account that created the session. */
  source: string;
  /** Displayed label of the account currently signed in. */
  destination: string;
  options: readonly AccountSwitchOption[];
  /** Index of the option carrying the `❯` marker. */
  selectedOption: number;
}>;

export type AccountSwitchMatch =
  | Readonly<{ ok: true; dialog: AccountSwitchDialog }>
  | Readonly<{ ok: false; reason: AccountSwitchRefusal }>;

/** The exact option wording of a profile, with the labels left free. */
const OPTION_SHAPES: readonly RegExp[] = [
  /^Exit Claude Code$/,
  /^Change login$/,
  /^Copy this session to (?<account>[^\s@│┃║|]+@[^\s@│┃║|]+) and continue$/,
  /^Continue, and don't ask again for (?<source>[^\s@│┃║|]+@[^\s@│┃║|]+) → (?<destination>[^\s@│┃║|]+@[^\s@│┃║|]+)$/,
];

function refuse(reason: AccountSwitchRefusal): AccountSwitchMatch {
  return { ok: false, reason };
}

function isProfile(version: string): version is AccountSwitchProfile {
  return (ACCOUNT_SWITCH_PROFILES as readonly string[]).includes(version);
}

/** The screen without its trailing blank rows (framing lines are kept). */
function bottomBlock(screen: string): string[] {
  const lines = screen.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines;
}

/** Last index of the lines matching `re`, searched from `from` downward. */
function lastIndexMatching(lines: readonly string[], re: RegExp, from = lines.length - 1): number {
  for (let i = from; i >= 0; i -= 1) if (re.test(lines[i]!)) return i;
  return -1;
}
