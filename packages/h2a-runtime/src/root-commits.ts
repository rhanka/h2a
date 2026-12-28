/**
 * Git arguments that list the root commits of the revisions with their `Rewritten-From` trailer.
 * A history rewrite records the previous id of each root commit there, so the workspace id survives it.
 */
export const rootCommitsLogArgs = (revisions: readonly string[] = ["HEAD"]): string[] => [
  "-c",
  "trailer.separators=:",
  "log",
  "--encoding=UTF-8",
  "--no-show-signature",
  "--no-color",
  "--max-parents=0",
  "--format=%H %(trailers:key=Rewritten-From,valueonly,separator=%x2C)",
  ...revisions,
];

/**
 * Root commits used for the workspace id, from the output of {@link rootCommitsLogArgs}:
 * a rewritten root counts as its original one, then ids are de-duplicated, sorted and joined.
 * Anything but exactly one full lower-case commit id (40 or 64 digits) in the trailer is ignored; an empty value does not count.
 */
export function rootCommitsFromLog(log: string): string {
  const roots = new Set<string>();
  for (const line of log.split(/\r?\n/)) {
    const [, commit, trailer] = /^([0-9a-f]{64}|[0-9a-f]{40})(?: (.*))?$/.exec(line.trim()) ?? [];
    if (!commit) continue;
    const values = (trailer ?? "").split(",").map((value) => value.trim()).filter(Boolean);
    const original = values.length === 1 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(values[0]!) ? values[0]! : commit;
    roots.add(original);
  }
  return [...roots].sort().join(",");
}
