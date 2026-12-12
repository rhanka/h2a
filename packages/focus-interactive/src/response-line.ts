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
export function formatAnswerComment(comment: string | undefined): string {
  const text = (comment ?? '')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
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
    const label = index < 0 ? '' : options[index]!.label;
    const comment = index < 0 ? '' : formatAnswerComment(comments.get(q.id));
    return `${codes[i]} ${index < 0 ? '—' : optionCode(index)}${label ? ` — ${label}` : ''}${comment}`;
  }).join(' · ');
}
