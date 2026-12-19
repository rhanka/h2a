/** Stable, visible decision/option codes. Unanswered questions never imply consent. */
export function optionCode(index: number): string {
  let code = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) code = String.fromCharCode(65 + (n - 1) % 26) + code;
  return code;
}

/** Keep authored decision numbers, including gaps, and avoid collisions with generated codes. */
export function decisionCodes(questions: readonly { id: string }[]): string[] {
  const explicit = (id: string) => /^D[1-9]\d*$/i.test(id) ? id.toUpperCase() : null;
  const reserved = new Set(questions.map(q => explicit(q.id)));
  let next = 1;
  return questions.map(q => {
    const code = explicit(q.id);
    if (code) return code;
    while (reserved.has(`D${next}`)) next++;
    return `D${next++}`;
  });
}

/**
 * The owner's free comment on one decision. A comment is only meaningful next
 * to an answer, so an unanswered decision never carries one in the copied line.
 * Its text must not be able to cut the copied line: control and BiDi characters
 * fold to spaces, `·` (the decision separator) becomes `/` and the parentheses
 * that close the comment become brackets.
 */
const UNSAFE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

/**
 * An option label as copied into the response line. Like a comment it must not cut
 * the line: control and BiDi characters fold to spaces, `·` becomes `/`, every
 * whitespace run (any Unicode space: NBSP, U+202F, tab...) collapses to one space and
 * the edges are trimmed; only then does any `(commentaire :` opener, whatever its case
 * or spacing, become `[commentaire :`, so no label can forge a comment and
 * `parseResponseLine()` reads back exactly this text.
 */
export function formatOptionLabel(label: string | undefined): string {
  return (label ?? '').replace(UNSAFE, ' ').replace(/·/g, '/')
    .replace(/\s+/g, ' ').trim().replace(/\((?=\s*commentaire\s*:)/gi, '[');
}

export function formatAnswerComment(comment: string | undefined): string {
  const text = (comment ?? '')
    .replace(UNSAFE, ' ')
    .replace(/[()]/g, bracket => bracket === '(' ? '[' : ']')
    .replace(/·/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? ` (commentaire : ${text})` : '';
}

/**
 * YAML plain scalar when safe, otherwise a double-quoted scalar (JSON string syntax is
 * valid YAML, control characters included). Empty stays explicit so a missing note can
 * never read back as a null.
 */
export function yamlScalar(value: string): string {
  const plain = /^[A-Za-z0-9_][A-Za-z0-9 ._\/:+\\-]*$/.test(value)
    && !/\s$/.test(value) && !/:\s/.test(value) && !/:$/.test(value)
    && !/^(?:true|false|null|~|yes|no|on|off)$/i.test(value) && !/^-?\d+(?:\.\d+)?$/.test(value)
    && !/^[-+]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+)$/.test(value)
    && !/^[-+]?\d+(?:\.\d*)?[eE][-+]?\d+$/.test(value);
  return value === '' ? '""' : plain ? value : JSON.stringify(value);
}

/** Local ISO timestamp with offset, e.g. 2026-12-09T19:00:00+01:00. */
export function localIsoTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset(), sign = offset >= 0 ? '+' : '-', abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * The global copy of every decision as YAML: one entry per question in document order.
 * An unanswered decision reads `sans-reponse`; the note is the owner's free comment on
 * that question, carried whether or not a choice was made.
 */
export function decisionsYaml(
  dossierId: string,
  answeredAt: string,
  questions: readonly { id: string }[],
  selections: ReadonlyMap<string, string>,
  comments: ReadonlyMap<string, string> = new Map(),
): string {
  return [
    `dossier: ${yamlScalar(dossierId)}`,
    `answeredAt: ${yamlScalar(answeredAt)}`,
    'decisions:',
    ...questions.flatMap(q => [
      `  - id: ${yamlScalar(q.id)}`,
      `    choice: ${yamlScalar(selections.get(q.id) ?? 'sans-reponse')}`,
      `    note: ${yamlScalar(comments.get(q.id) ?? '')}`,
    ]),
  ].join('\n');
}

export function responseLine(
  questions: readonly { id: string }[],
  optionSets: readonly { questionId: string; options: readonly { id: string; label?: string }[] }[],
  selections: ReadonlyMap<string, string>,
  comments: ReadonlyMap<string, string> = new Map(),
): string {
  const codes = decisionCodes(questions);
  return questions.map((q, i) => {
    const options = optionSets.filter(s => s.questionId === q.id).flatMap(s => s.options);
    const index = options.findIndex(o => o.id === selections.get(q.id));
    const label = index < 0 ? '' : formatOptionLabel(options[index]!.label);
    const comment = index < 0 ? '' : formatAnswerComment(comments.get(q.id));
    return `${codes[i]} ${index < 0 ? '—' : optionCode(index)}${label ? ` — ${label}` : ''}${comment}`;
  }).join(' · ');
}

/** One decision read back from an owner response line; `option: null` means `—` (unanswered). */
export interface ParsedAnswer {
  code: string;
  option: string | null;
  label: string | null;
  note: string | null;
}

const ANSWER = /^(D[1-9]\d*) (?:([A-Z]+)|—)(?: — (.+?))?(?: \(commentaire : ([^()]*)\))?$/i;
const OPTION = /^[A-Z]+$/;
const SEPARATOR = / · (?=D[1-9]\d* (?:[A-Z]+|—)(?: |$))/i;
/** The dossier's copyable answer label « Réponse : », read once before the first answer (any spacing). */
const LABEL = /^\s*r[ée]ponse\s*:/i;

/**
 * Inverse of `responseLine()`: answers separated by ` · ` or line breaks, each
 * `CODE OPTION|— [— LABEL] [(commentaire : NOTE)]`, optionally after one leading
 * `Réponse :` label (the dossier answer line). Codes are case-insensitive,
 * option codes are not. Any segment that is not an answer makes the whole text
 * prose, which yields no decision: a partial read never binds.
 */
export function parseResponseLine(text: string): ParsedAnswer[] {
  const segments = text.replace(LABEL, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).flatMap(line => line.split(SEPARATOR));
  const answers: ParsedAnswer[] = [];
  for (const segment of segments) {
    const match = ANSWER.exec(segment);
    if (!match || (match[2] !== undefined && !OPTION.test(match[2]))) return [];
    answers.push({
      code: match[1]!.toUpperCase(),
      option: match[2] ?? null,
      label: match[3] ?? null,
      note: match[4] ?? null,
    });
  }
  return answers;
}
