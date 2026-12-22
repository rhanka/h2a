import { homedir } from "node:os";
import { convOwners, guardConvWriters, type RemoteSessionLite } from "./conv-guard.js";
import { NativeHostCapabilityMismatchError, NativeLaunchAdmissionError,
  type NativeStartResult, type NativeStateProbe } from "./native-host.js";
import { collectActiveWriters } from "./native-terminal/active-writers.js";
import { isConversationStoppedByOwner, isEntryStoppedByOwner, ownerStoppedRestartIdentity, resolveManagedHost,
  verifyOwnerStopAuthorityUnderLock, type ManagedHostProbeResult, type RegistryEntry,
  loadRegistry, type RegistryReadResult } from "./registry.js";
import { tryAcquireResumeLaunchClaim } from "./relaunch.js";
import { localSessionName, parseManagedSessionName } from "./tmux.js";

export type StrictOwnerStopResumeOptions = Readonly<{
  fromOwnerStop?: string; stopRevision?: string; claude?: string | boolean;
  codex?: string | boolean; muse?: string | boolean; agy?: string | boolean;
  vibe?: string | boolean; remoteControl?: string | boolean;
} & Partial<Record<"json" | "attach" | "replace" | "tmux" | "last" | "fork" | "forkSession" |
  "llmGateway" | "gw" | "noLlmGateway" | "noGw" | "bare" | "noBare" | "noRemoteControl", boolean>>>;
type StrictFail = Readonly<{ ok: false; code: string; message: string }>;
type VerifiedLaunch = Extract<ReturnType<typeof ownerStoppedRestartIdentity>, { state: "verified" }>["launch"];
export type StrictResumeMode = Readonly<{ active: false; reject?: StrictFail }> | (Readonly<{ active: true }> & (
  StrictFail | Readonly<{
    ok: true; entry: RegistryEntry; convId: string; managedName: string;
    opId: string; revision: number; launch: VerifiedLaunch;
  }>
));

const fail = (code: string, message: string): StrictFail => ({ ok: false, code, message });
const af = (code: string, message: string): StrictResumeMode => ({ active: true, ok: false, code, message });
const hasOverride = (o: StrictOwnerStopResumeOptions): boolean => Boolean(
  o.replace === true || o.claude !== undefined || o.codex !== undefined ||
  o.muse !== undefined || o.agy !== undefined || o.vibe !== undefined || o.last === true ||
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
  if (!active) return opts.fork || opts.forkSession
    ? { active: false, reject: fail("override-rejected", "--fork/--fork-session is unsupported on resume.") }
    : { active: false };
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
  if (matches.length === 0) return {
    active: true, ...(hostFail(target, resolveManagedHost(target, read)) ??
      fail("target-not-found", `cannot resume ${target}: no matching local-native owner-stopped entry.`)),
  };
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
  return { active: true, ok: true, entry, convId: id.convId, managedName: entry.tmuxSession!, launch: id.launch, opId,
    revision };
}
type StrictLaunchDeps = Readonly<{ res: Extract<StrictResumeMode, { active: true; ok: true }>; registryPath: string;
  probeNativeSession: (n: string) => ManagedHostProbeResult; nativeSessionState: (n: string) => NativeStateProbe;
  fetchRemoteSessions?: () => Promise<ReadonlyArray<RemoteSessionLite>>; killSession: (name: string) => boolean;
  prepareLaunch: () => Promise<StrictFail | Readonly<{ cwd: string; args: readonly string[] }>>;
  startSession: (cwd: string, argv: readonly string[], slug: string, bc: () => void) => NativeStartResult;
  enroll?: (started: NativeStartResult) => void; }>;
function checkSyncWriters(d: StrictLaunchDeps, read: RegistryReadResult): StrictFail | undefined {
  const { entry: se, convId, managedName, launch } = d.res;
  const st = d.nativeSessionState(managedName);
  if (st.state === "unknown") return fail("host-unknown", `cannot resume ${managedName}: ${st.reason}.`);
  if (st.state === "found" && st.session.status !== "exited") return fail("target-live", `${managedName} is live.`);
  if (st.state === "found" && (st.session as { processGroupEmpty?: boolean }).processGroupEmpty === false)
    return fail("stop-unconfirmed", `cannot resume ${managedName}: group active.`);
  if (read.state === "unknown") return fail("registry-unknown", `cannot resume ${se.id}: ${read.reason}.`);
  if (read.unreadable.some((r) => r.convId === convId)) return fail("registry-unknown", `unreadable row (${convId}).`);
  for (const e of read.entries) {
    if (e.kind !== "local-native" || e.id === se.id || e.convId !== convId) continue;
    const name = e.tmuxSession ?? localSessionName(e.id);
    const probe = d.probeNativeSession(name);
    if (probe === "unknown") return fail("host-unknown", `native probe unknown (${name}).`);
    if (probe === "live") return fail("competing-writer", `conversation ${convId} active in ${name}.`);
  }
  const owners = convOwners(convId, { cwd: launch.cwd, excludeId: se.id, registryPath: d.registryPath });
  if (owners === "unknown") return fail("registry-unknown", `unreadable registry for ${convId}.`);
  const hard = owners.find((o) => !o.suspect);
  return hard ? fail("competing-writer", `conversation ${convId} active: ${hard.detail}.`) : undefined;
}
export async function executeStrictOwnerStopLaunch(
  d: StrictLaunchDeps): Promise<StrictFail | Readonly<{ ok: true; started: NativeStartResult }>> {
  const { entry: se, convId, managedName, launch, opId, revision } = d.res;
  const claim = tryAcquireResumeLaunchClaim(convId);
  if (!claim) return fail("competing-writer", `conversation ${convId} restart is already in progress.`);
  let refused: StrictFail | undefined;
  try {
    const read = loadRegistry(d.registryPath);
    if ((refused = checkSyncWriters(d, read))) return refused;
    if (!(await guardConvWriters({ convId, cwd: launch.cwd, excludeId: se.id, registryPath: d.registryPath,
      ...(d.fetchRemoteSessions ? { fetchRemoteSessions: d.fetchRemoteSessions } : {}) })))
      return fail("competing-writer", `conversation ${convId} already has a live writer.`);
    const w = await collectActiveWriters({ home: homedir(), registryRead: read, convIds: new Set([convId]) });
    const ext = w.externalByConvId.get(convId);
    const activeErr = !w.tmuxKnown ? fail("host-unknown", `tmux probe failed (${w.tmuxReason ?? "unknown"}).`)
      : ext ? fail(ext.source === "unknown" ? "host-unknown" : "competing-writer", `${ext.detail}.`) : undefined;
    if (activeErr) return activeErr;
    const prepared = await d.prepareLaunch();
    if ("ok" in prepared) return prepared;
    const revalidate = (): void => {
      const locked = verifyOwnerStopAuthorityUnderLock(se.id, opId, revision, d.res, { path: d.registryPath });
      const err = locked.ok ? checkSyncWriters(d, loadRegistry(d.registryPath)) : locked;
      if (err) throw ((refused = err), new Error(err.message));
    };
    revalidate();
    const started = d.startSession(prepared.cwd, prepared.args,
      parseManagedSessionName(managedName)?.slug ?? se.id, revalidate);
    const post = verifyOwnerStopAuthorityUnderLock(se.id, opId, revision, d.res, { path: d.registryPath });
    if (!post.ok) {
      let killed = false;
      try {
        killed = d.killSession(started.name);
      } catch { /* unproven rollback; the re-probe below decides */ }
      const probe = d.nativeSessionState(started.name);
      const absent = probe.state === "absent" || (probe.state === "found" && probe.session.status === "exited" &&
        (probe.session as { processGroupEmpty?: boolean }).processGroupEmpty !== false);
      if (killed && absent) return fail(post.code, post.message);
      return fail("rollback-unresolved", `${started.name} may still live: rollback unproven; reconciliation required.`);
    }
    d.enroll?.(started);
    return { ok: true, started };
  } catch (err) {
    if (refused) return refused;
    if (err instanceof NativeLaunchAdmissionError) return fail(
      err.diagnostic.code === "native-inventory-unknown" ? "host-unknown"
        : err.diagnostic.id && err.diagnostic.id !== managedName ? "competing-writer" : "target-live",
      err.message);
    if (err instanceof NativeHostCapabilityMismatchError) return fail("native-host-capability-mismatch", err.message);
    return fail("launch-failed", err instanceof Error ? err.message : String(err));
  } finally {
    claim.release();
  }
}
