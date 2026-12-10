/** Strict recognition of Claude Code's first account-switch dialog (AS-01).
 * Per RULING §Q3: only profiles 2.1.339/2.1.340, complete dialog structure,
 * exactly one ❯ marker. No controller, no input. */

export const ACCOUNT_SWITCH_PROFILES = Object.freeze(["2.1.339", "2.1.340"] as const);
export type AccountSwitchProfile = (typeof ACCOUNT_SWITCH_PROFILES)[number];
export const ACCOUNT_SWITCH_SELECTION_MARKER = "❯";

const FRAME_RE = /[│┃║─]/gu;
const LABEL = "([^\\s]+@[^\\s]+)";
const QUESTION_RE = /^This session belongs to another account$/;
const ACCOUNTS_RE = new RegExp(`^${LABEL} is signed in(?:\\. This session was created by | · created by )${LABEL}\\.$`);
const FOOTER_RE = /^Enter to confirm · Esc to cancel$/;
const OPTION_RE = /^(❯\s*)?([1-4])\.\s+(\S.*?)$/;
const OPTION_SHAPES: readonly RegExp[] = [
  /^Exit Claude Code$/,
  /^Change login$/,
  new RegExp(`^Copy this session to ${LABEL} and continue$`),
  new RegExp(`^Continue, and don't ask again for ${LABEL} → ${LABEL}$`),
];

export type AccountSwitchRefusal = "not-detected" | "unknown-version" | "options-mismatch" | "no-selection" | "ambiguous-selection" | "accounts-unreadable" | "account-pair-mismatch";

export type AccountSwitchOption = Readonly<{ index: 1 | 2 | 3 | 4; label: string; selected: boolean }>;

export type AccountSwitchDialog = Readonly<{
  version: AccountSwitchProfile;
  kind: "first-dialog";
  source: string;
  destination: string;
  options: readonly AccountSwitchOption[];
  selectedOption: number;
}>;

export type AccountSwitchMatch = Readonly<{ ok: true; dialog: AccountSwitchDialog }> | Readonly<{ ok: false; reason: AccountSwitchRefusal }>;

function refuse(reason: AccountSwitchRefusal): AccountSwitchMatch {
  return { ok: false, reason };
}

function isProfile(version: string): version is AccountSwitchProfile {
  return (ACCOUNT_SWITCH_PROFILES as readonly string[]).includes(version);
}

function rows(screen: string): string[] {
  const lines = screen.split(/\r?\n/).map((line) => line.replace(FRAME_RE, "").trim());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lastIndexMatching(lines: readonly string[], re: RegExp, from = lines.length - 1): number {
  for (let i = from; i >= 0; i -= 1) if (re.test(lines[i]!)) return i;
  return -1;
}

/** Recognize the first account-switch dialog. Returns match or refusal reason. */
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
  const selected = options.filter((o) => o.selected);
  if (selected.length === 0) return refuse("no-selection");
  if (selected.length > 1) return refuse("ambiguous-selection");
  const source = accounts[2]!;
  const destination = accounts[1]!;
  const copied = labelled[2]?.[1];
  const continued = labelled[3];
  if (copied !== destination) return refuse("account-pair-mismatch");
  if (continued?.[1] !== source || continued[2] !== destination) return refuse("account-pair-mismatch");
  return {
    ok: true,
    dialog: { version, kind: "first-dialog", source, destination, options, selectedOption: selected[0]!.index },
  };
}
