/**
 * Named resume: which conversation a managed session of a given name carries.
 *
 * Only an exact recorded conversation id counts: the row's own, or the one its
 * owner stop recorded. A label, a newest-wins tie or a row of another
 * workspace or CLI is never evidence, so an ambiguous name is refused.
 */
import { isExactConversationId, isManagedLocalKind, type RegistryEntry } from "./registry.js";

export type NamedResumeRefusal = "resume-name-unknown" | "resume-conversation-unrecorded" | "resume-name-ambiguous";
export type NamedResume =
  | { readonly ok: true; readonly convId: string }
  | { readonly ok: false; readonly code: NamedResumeRefusal; readonly detail: string };

export function resolveNamedResume(
  entries: readonly RegistryEntry[],
  target: { readonly name: string; readonly profile: string; readonly cwd: string },
): NamedResume {
  const rows = entries.filter((entry) =>
    isManagedLocalKind(entry.kind) && entry.role === undefined && entry.tool === target.profile &&
    entry.cwd === target.cwd && (entry.id === target.name || entry.label === target.name));
  const where = `${target.profile} session "${target.name}" in ${target.cwd}`;
  if (rows.length === 0) return { ok: false, code: "resume-name-unknown", detail: `no managed ${where}` };
  const convIds = new Set(rows.flatMap((entry) =>
    [entry.convId, entry.stopIntent?.convId].filter((convId) => isExactConversationId(convId, entry.label))));
  if (new Set(rows.map((entry) => entry.id)).size > 1 || convIds.size > 1) {
    return { ok: false, code: "resume-name-ambiguous",
      detail: `${rows.length} rows and ${convIds.size} conversations match ${where}; resume one with -r <convId>` };
  }
  const [convId] = convIds;
  return convId === undefined
    ? { ok: false, code: "resume-conversation-unrecorded", detail: `no conversation id is recorded for ${where}` }
    : { ok: true, convId };
}
