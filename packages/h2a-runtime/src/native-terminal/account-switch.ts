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
 * - the dialog must be COMPLETE — the question line, the signed-in pair, the
 *   four options in their exact order and exact wording, and the confirmation
 *   footer, all read as one block at the bottom of the screen. A text match
 *   buried in scrollback never reaches the footer, so it is never a match;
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

/**
 * Terminal presentation metadata — box drawing and the horizontal rule of the
 * footer — is stripped before matching. Account characters are never touched:
 * no case folding, no domain or substring matching.
 */
const FRAME_RE = /[│┃║─]/gu;
/** A label is one visible token, so it cannot swallow the wording around it. */
const LABEL = "([^\\s]+@[^\\s]+)";
const QUESTION_RE = /^This session belongs to another account$/;
const ACCOUNTS_RE = new RegExp(
  `^${LABEL} is signed in(?:\\. This session was created by | · created by )${LABEL}\\.$`,
);
const FOOTER_RE = /^Enter to confirm · Esc to cancel$/;
const OPTION_RE = /^(❯\s*)?([1-4])\.\s+(\S.*?)$/;
const OPTION_SHAPES: readonly RegExp[] = [
  /^Exit Claude Code$/,
  /^Change login$/,
  new RegExp(`^Copy this session to ${LABEL} and continue$`),
  new RegExp(`^Continue, and don't ask again for ${LABEL} → ${LABEL}$`),
];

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

function refuse(reason: AccountSwitchRefusal): AccountSwitchMatch {
  return { ok: false, reason };
}

function isProfile(version: string): version is AccountSwitchProfile {
  return (ACCOUNT_SWITCH_PROFILES as readonly string[]).includes(version);
}

/** Screen rows without framing, trailing blanks dropped. */
function rows(screen: string): string[] {
  const lines = screen.split(/\r?\n/).map((line) => line.replace(FRAME_RE, "").trim());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Last index matching `re`, searched upward from `from`. */
function lastIndexMatching(lines: readonly string[], re: RegExp, from = lines.length - 1): number {
  for (let i = from; i >= 0; i -= 1) if (re.test(lines[i]!)) return i;
  return -1;
}

/**
 * Recognize the first account-switch dialog on a screen.
 *
 * `screen` is the text of a captured frame, `version` the Claude Code version
 * the host reports for that session. Both are required: the version selects the
 * validated profile, and the screen is matched against it in full.
 */
export function detectAccountSwitchDialog(screen: string, version: string): AccountSwitchMatch {
  if (!isProfile(version)) return refuse("unknown-version");
  const lines = rows(screen);

  const questionAt = lastIndexMatching(lines, QUESTION_RE);
  if (questionAt < 0) return refuse("not-detected");
  const footerAt = lastIndexMatching(lines, FOOTER_RE);
  if (footerAt < questionAt) return refuse("not-detected");

  const body = lines.slice(questionAt + 1, footerAt);
  const accountsAt = body.findIndex((line) => ACCOUNTS_RE.test(line));
  if (accountsAt < 0) return refuse("accounts-unreadable");
  const accounts = ACCOUNTS_RE.exec(body[accountsAt]!)!;

  const optionRows = body.slice(accountsAt + 1).filter((line) => line !== "");
  if (optionRows.length !== OPTION_SHAPES.length) return refuse("options-mismatch");
  const options: AccountSwitchOption[] = [];
  const labelled: Array<RegExpExecArray | undefined> = [];
  for (const [i, line] of optionRows.entries()) {
    const option = OPTION_RE.exec(line);
    if (!option || Number(option[2]) !== i + 1) return refuse("options-mismatch");
    const shape = OPTION_SHAPES[i]!.exec(option[3]!);
    if (!shape) return refuse("options-mismatch");
    labelled[i] = shape;
    options.push({ index: (i + 1) as 1 | 2 | 3 | 4, label: option[3]!, selected: option[1] !== undefined });
  }

  const selected = options.filter((option) => option.selected);
  if (selected.length === 0) return refuse("no-selection");
  if (selected.length > 1) return refuse("ambiguous-selection");

  const source = accounts[2]!;
  const destination = accounts[1]!;
  // The copy option names the signed-in account, the continue option the pair:
  // a dialog whose options disagree with its own header is not recognizable.
  const copied = labelled[2]?.[1];
  const continued = labelled[3];
  if (copied !== destination) return refuse("account-pair-mismatch");
  if (continued?.[1] !== source || continued[2] !== destination) return refuse("account-pair-mismatch");

  return {
    ok: true,
    dialog: {
      version,
      kind: "first-dialog",
      source,
      destination,
      options,
      selectedOption: selected[0]!.index,
    },
  };
}
