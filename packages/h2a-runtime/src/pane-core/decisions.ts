/**
 * Pane decision rules: typed target · link policy, and the run through the host ports.
 *
 * Staging area of `@sentropic/pane-core` (decisions). Pure and browser-safe:
 * the host injects `realpath`, the allowlist and its ports (`view`, `open`, `focus`).
 */
export type DecisionTargetV1 = Readonly<
  | { kind: "markdown"; path: string } | { kind: "dossier"; url: string }
  | { kind: "question"; sessionRef: string } | { kind: "none"; reason: string }>;

/** `ref`: an absolute path, a URL, or a ref no resolver handles yet. `liveAsker`: the asking session, only while live. */
export type DecisionTargetRow = Readonly<{ ref?: string | undefined; question?: boolean | undefined; liveAsker?: string | undefined }>;

/** `roots`: sanctioned real paths (journal repository, docs roots). `hosts`: exact dossier hosts. `realpath`: undefined when unresolved. */
export type DecisionTargetPolicy = Readonly<{ roots: readonly string[]; hosts: readonly string[]; realpath: (path: string) => string | undefined }>;

export function decisionTargetOf(row: DecisionTargetRow, policy: DecisionTargetPolicy): DecisionTargetV1 {
  const none = (reason: string): DecisionTargetV1 => ({ kind: "none", reason });
  const ref = row.ref?.trim();
  if (!ref) {
    if (!row.question) return none("no-target");
    return row.liveAsker ? { kind: "question", sessionRef: row.liveAsker } : none("asker-ended");
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(ref) && /\.(md|html?)$/i.test(ref)) {
    const inside = (path: string): boolean => policy.roots.some((root) => path.startsWith(`${root}/`));
    const real = policy.realpath(ref);
    if (!real) return none(inside(ref) ? "missing-file" : "outside-repo");
    if (!inside(real)) return none("outside-repo");
    return /\.md$/i.test(ref) ? { kind: "markdown", path: real }
      : { kind: "dossier", url: `file://${real.split("/").map(encodeURIComponent).join("/")}` };
  }
  let url: URL | undefined;
  try { url = new URL(ref); } catch { url = undefined; }
  if (!url || !/^https?:$/.test(url.protocol)) return none("unresolved-ref");
  if (url.protocol !== "https:" || url.username || url.password || !policy.hosts.includes(url.hostname)) return none("unsanctioned-host");
  return { kind: "dossier", url: url.href };
}

/** Host ports of the pane: read-only viewer, opener with a fixed argv, session focus without takeover. */
export type DecisionHostPorts = Readonly<{ view: (path: string) => boolean; open: (url: string) => boolean; focus: (sessionRef: string) => void }>;

export type DecisionRunV1 = Readonly<{ outcome: "shown" | "opened" | "focused" } | { outcome: "refused"; reason: string }>;

/** Every run reports `shown`, `opened`, `focused` or a refusal that names its reason; a refusal calls no port. */
export function runDecisionAction(target: DecisionTargetV1, ports: DecisionHostPorts): DecisionRunV1 {
  if (target.kind === "markdown") return ports.view(target.path) ? { outcome: "shown" } : { outcome: "refused", reason: "unreadable-file" };
  if (target.kind === "dossier") return ports.open(target.url) ? { outcome: "opened" } : { outcome: "refused", reason: "opener-unavailable" };
  if (target.kind === "none") return { outcome: "refused", reason: target.reason };
  ports.focus(target.sessionRef);
  return { outcome: "focused" };
}
