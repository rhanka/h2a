import {
  isConversationStoppedByOwner, isEntryStoppedByOwner, ownerStoppedRestartIdentity, resolveManagedHost,
  type ManagedHostProbeResult, type RegistryEntry, type RegistryReadResult,
} from "./registry.js";

export type StrictOwnerStopResumeOptions = Readonly<{
  fromOwnerStop?: string; stopRevision?: string; claude?: string | boolean;
  codex?: string | boolean; remoteControl?: string | boolean;
} & Partial<Record<"json" | "attach" | "replace" | "tmux" | "last" | "fork" | "forkSession" |
  "llmGateway" | "gw" | "noLlmGateway" | "noGw" | "bare" | "noBare" | "noRemoteControl", boolean>>>;
type StrictFail = Readonly<{ ok: false; code: string; message: string }>;
type VerifiedLaunch = Extract<ReturnType<typeof ownerStoppedRestartIdentity>, { state: "verified" }>["launch"];
export type StrictResumeMode = Readonly<{ active: false; reject?: StrictFail }> | (Readonly<{ active: true }> & (
  StrictFail | Readonly<{
    ok: true; entry: RegistryEntry; convId: string; managedName: string; opId: string; revision: number;
    launch: VerifiedLaunch;
  }>
));

const fail = (code: string, message: string): StrictFail => ({ ok: false, code, message });
const af = (code: string, message: string): StrictResumeMode => ({ active: true, ok: false, code, message });
const hasOverride = (o: StrictOwnerStopResumeOptions): boolean => Boolean(
  o.replace === true || o.claude !== undefined || o.codex !== undefined || o.last === true ||
  o.fork === true || o.forkSession === true || o.tmux === true || o.remoteControl !== undefined ||
  o.noRemoteControl === true || o.llmGateway !== undefined || o.gw !== undefined || o.noLlmGateway === true ||
  o.noGw === true || o.bare !== undefined || o.noBare === true || (o.attach === true && o.json === true),
);
const hostFail = (t: string, h: ReturnType<typeof resolveManagedHost>): StrictFail | undefined =>
  h.state === "ambiguous" ? fail("ambiguous-host", `cannot resume ${t}: ambiguous local hosts.`)
    : h.state === "unknown" ? fail("registry-unknown", `cannot resume ${t}: ${h.reason}.`)
    : h.state === "recorded" && h.kind !== "local-native"
      ? fail("unsupported-host", `cannot resume ${t}: requires local-native.`) : undefined;
const score = (e: RegistryEntry): number =>
  (e.endedAt === undefined ? 1e9 : 0) + (e.stopIntent?.revision ?? e.restorePolicyRevision ?? 0);

/** Validate strict owner-stopped named resume options, registry authority, and host absence (`#997` Lot E). */
export function resolveStrictOwnerStopResume(
  slug: string | undefined, opts: StrictOwnerStopResumeOptions,
  deps: { loadRegistry: () => RegistryReadResult; probeNativeSession: (n: string) => ManagedHostProbeResult;
    currentBootId?: string; },
): StrictResumeMode {
  const active = opts.fromOwnerStop !== undefined || opts.stopRevision !== undefined || opts.json === true;
  if (!active) {
    return opts.fork === true || opts.forkSession === true
      ? { active: false, reject: fail("override-rejected", "--fork/--fork-session is unsupported on resume.") }
      : { active: false };
  }
  if (hasOverride(opts)) return af("override-rejected", "strict resume rejects overrides.");
  const target = slug?.trim();
  if (!target) return af("missing-target", "strict resume requires an explicit session id.");
  const opId = opts.fromOwnerStop?.trim();
  const rawRev = opts.stopRevision?.trim();
  const revision = rawRev && /^[1-9]\d*$/.test(rawRev) ? Number(rawRev) : NaN;
  if (!opId || !Number.isSafeInteger(revision) || revision < 1) {
    return af("invalid-owner-stop-args", "requires --from-owner-stop and positive --stop-revision.");
  }
  const read = deps.loadRegistry();
  if (read.state === "unknown") return af("registry-unknown", `cannot resume ${target}: ${read.reason}.`);
  const matches = read.entries.filter((e) => e.kind === "local-native" && e.role === undefined &&
    e.sessionClass !== "background" && (e.endedAt === undefined || e.stopIntent !== undefined) &&
    (e.id === target || e.tmuxSession === target));
  if (matches.length === 0) {
    return { active: true, ...(hostFail(target, resolveManagedHost(target, read)) ??
      fail("target-not-found", `cannot resume ${target}: no matching local-native owner-stopped entry.`)) };
  }
  if (matches.some((e) => e.id !== matches[0]!.id)) return af("ambiguous-target", `ambiguous ${target}.`);
  const entry = matches.reduce((a, b) => (score(b) > score(a) ? b : a));
  const hf = hostFail(target, resolveManagedHost(entry.tmuxSession ?? entry.id, read));
  if (hf) return { active: true, ...hf };
  if (!entry.stopIntent || !isEntryStoppedByOwner(entry, { currentBootId: deps.currentBootId })) {
    return af("stop-unconfirmed", `cannot resume ${target}: no active owner-stop posture.`);
  }
  if (entry.stopIntent.opId !== opId) return af("stop-operation-mismatch", `opId mismatch (${opId}).`);
  const id = ownerStoppedRestartIdentity(entry);
  if (id.state !== "verified") return af(id.state, `cannot resume ${target}: ${id.state}.`);
  const conv = isConversationStoppedByOwner(read.entries, {
    id: entry.id, convId: id.convId, ...(entry.tmuxSession ? { managedName: entry.tmuxSession } : {}),
  }, { currentBootId: deps.currentBootId });
  if (entry.stopIntent.revision !== revision || entry.restorePolicyRevision !== revision || conv.revision > revision) {
    return af("stop-revision-stale", `cannot resume ${target}: stop revision ${revision} is stale.`);
  }
  const probe = deps.probeNativeSession(entry.tmuxSession!);
  if (probe === "unknown") return af("host-unknown", `cannot resume ${target}: host unknown.`);
  if (probe === "live") return af("target-live", `cannot resume ${target}: session is live.`);
  return {
    active: true, ok: true, entry, convId: id.convId, managedName: entry.tmuxSession!,
    launch: id.launch, opId, revision,
  };
}
