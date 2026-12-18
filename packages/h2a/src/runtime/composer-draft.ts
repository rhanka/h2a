// Mirrored in h2a and h2a-runtime so each package can load independently.
const shortcuts = /^(?:· *)?\? for shortcuts(?: +⏵⏵ auto mode on)?$/i;
const layouts = [
  ["muse", /^ ?❯/, /^muse[\w.-]*(?: [\w.-]+)*(?: · [\w.-]+)* · [~/]\S*$/i],
  ["codex", /^ ?›/, /^(?:gpt[\w.-]*|codex|model|o\d[\w.-]*)(?: [\w.-]+)*(?: · [\w.-]+)* · [~/]\S*$/i],
  ["claude", /^ ?(?:❯|│ *>)/, /^(?:claude · [~/]\S*|(?:⏵⏵ *)?(?:auto mode on|bypass permissions on|plan mode on)(?: \(shift\+tab to cycle\))?)$/i],
  ["agy", /^ ?(?:│ *)?>/, shortcuts],
  ["vibe", /^ ?(?:│ *)?>/, /^shift\+tab to cycle(?: · \? for shortcuts)?(?: · [\w.-]+)?$/i],
] as const;

export type ComposerDraft = "occupied" | "clear" | "unsupported";

/** Rendered viewport only. A positive broker observation overrides screen evidence. */
export function detectComposerDraft(capture: string | undefined, profile?: string, occupied = false): ComposerDraft {
  if (occupied) return "occupied";
  const rows = (capture ?? "").split(/\r?\n/).map(row => row.replace(/ +$/, ""));
  while (rows.at(-1) === "") rows.pop();
  rows.reverse(); // Footer first, then the nearest prompt across eligible profiles.
  const footer = rows[0]?.trimStart() ?? "";
  const eligible = layouts.filter(([host]) => profile === undefined || host === profile);
  const start = rows.findIndex(row => eligible.some(([, prompt]) => prompt.test(row)));
  const line = rows[start] ?? "";
  const frames = eligible.filter(([host, , status]) =>
    status.test(footer) || (host !== "muse" && shortcuts.test(footer)));
  const layout = frames.find(([, prompt]) => prompt.test(line));
  if (!layout) {
    const partial = /^(?:muse|gpt|codex|claude|shift\+tab|\? for shortcuts)\b/i.test(footer);
    return frames.length > 0 || (start >= 0 && (profile || partial)) ? "occupied" : "unsupported";
  }
  const [host, prompt, status] = layout;
  const above = rows[start + 1] ?? "";
  // Only complete empty shapes qualify. Any other row, including a paste chip, vetoes.
  if (line.includes("│")) {
    const bottom = rows[1] ?? "";
    return start === 2 && /^ *│ *> *│$/.test(line) && /^ *╭─+╮$/.test(above) && /^ *╰─+╯$/.test(bottom)
      && line.length === above.length && line.length === bottom.length ? "clear" : "occupied";
  }
  if (line.replace(prompt, "") !== "") return "occupied";
  if (host === "claude" && /^─+$/.test(above)) return start === 2 && rows[1] === above ? "clear" : "occupied";
  // A prompt-shaped continuation after indented input cannot reset the editor.
  const prior = rows.slice(start + 1).find(row =>
    !/^(?:  |$)/.test(row) || status.test(row.trimStart()) || shortcuts.test(row.trimStart()));
  if (prompt.test(prior ?? "")) return "occupied";
  return start === 1 || (start === 2 && rows[1] === "") ? "clear" : "occupied";
}
