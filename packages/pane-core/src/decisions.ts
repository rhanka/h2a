/**
 * Decision targets: one typed target per decision row, sanctioned before any host call, and the link policy.
 *
 * Pure and browser-safe: the host injects `realpath`, `stat`, the resolver and its allowlists.
 */
/** A file inside a sanctioned root, the root by its policy name: no absolute path leaves the station. */
export type PaneFileRefV1 = Readonly<{ root: string; relPath: string }>;

export type DecisionTargetV1 = Readonly<
  | ({ kind: "markdown" } & PaneFileRefV1) | { kind: "dossier"; url: string } | { kind: "dossier"; file: PaneFileRefV1 }
  | { kind: "question"; sessionRef: string } | { kind: "none"; reason: string }>;

/** `ref`: a path, a URL, or a ref for the resolver. `question`: an unanswered Q&A, with its askers still live in the viewer's scope. */
export type DecisionTargetRow = Readonly<{ ref?: string | undefined; question?: Readonly<{ liveAskers: readonly string[] }> | undefined }>;

/**
 * `roots`: sanctioned roots by name (journal repository, docs roots), as real POSIX paths. `hosts`: exact dossier hosts.
 * `realpath`: undefined when unresolved. `stat`: undefined when unreadable. `resolve`: a ref to a URL or a path, when a resolver knows it.
 */
export type DecisionTargetPolicy = Readonly<{
  roots: Readonly<Record<string, string>>; hosts: readonly string[];
  realpath: (path: string) => string | undefined;
  stat: (realPath: string) => Readonly<{ file: boolean; size: number }> | undefined;
  resolve?: ((ref: string) => string | undefined) | undefined;
}>;

/** A markdown file or a local render is a target only as a regular file under this size. */
export const DECISION_FILE_MAX_BYTES = 512 * 1024;

const hasScheme = (ref: string): boolean => /^[a-z][a-z0-9+.-]*:/i.test(ref);
const isFileRef = (ref: string): boolean => !hasScheme(ref) && /\.(md|html?)$/i.test(ref);

export function decisionTargetOf(row: DecisionTargetRow, policy: DecisionTargetPolicy): DecisionTargetV1 {
  const none = (reason: string): DecisionTargetV1 => ({ kind: "none", reason });
  const given = row.ref?.trim();
  if (!given) {
    if (!row.question) return none("no-target");
    const [asker, ...others] = row.question.liveAskers;
    return asker === undefined ? none("asker-ended") : others.length > 0 ? none("ambiguous-asker") : { kind: "question", sessionRef: asker };
  }
  const ref = isFileRef(given) || hasScheme(given) ? given : policy.resolve?.(given);
  if (ref === undefined) return none("unresolved-ref");
  if (isFileRef(ref)) {
    const rootOf = (path: string) => Object.entries(policy.roots).find(([, root]) => path.startsWith(`${root}/`));
    const real = policy.realpath(ref), home = real === undefined ? undefined : rootOf(real);
    if (real === undefined || home === undefined) return none(real === undefined && rootOf(ref) ? "missing-file" : "outside-repo");
    const stat = policy.stat(real);
    if (!stat?.file) return none("not-a-file");
    if (stat.size >= DECISION_FILE_MAX_BYTES) return none("too-large");
    const file = { root: home[0], relPath: real.slice(home[1].length + 1) };
    return /\.md$/i.test(ref) ? { kind: "markdown", ...file } : { kind: "dossier", file };
  }
  let url: URL | undefined;
  try { url = new URL(ref); } catch { url = undefined; }
  if (!url || !/^https?:$/.test(url.protocol)) return none("unresolved-ref");
  if (url.protocol !== "https:" || url.username || url.password || !policy.hosts.includes(url.host)) return none("unsanctioned-host");
  return { kind: "dossier", url: url.href };
}

/** What crosses the relay: a local render stays on the station, so no file path and no `file:` URL leaves it. */
export const remoteTargetOf = (target: DecisionTargetV1): DecisionTargetV1 =>
  (target.kind === "dossier" && "file" in target ? { kind: "none", reason: "station-only" } : target);

/** The station's path of a sanctioned file; undefined when the policy no longer names its root or the path climbs out of it. */
export function decisionFilePath(file: PaneFileRefV1, policy: Pick<DecisionTargetPolicy, "roots">): string | undefined {
  const root = Object.hasOwn(policy.roots, file.root) ? policy.roots[file.root] : undefined;
  return root === undefined || file.relPath.split("/").some((part) => part === "" || part === "." || part === "..") ? undefined : `${root}/${file.relPath}`;
}
