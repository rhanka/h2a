/**
 * `h2a run <cli> --into <pane>`: replace the running CLI inside an existing
 * native PTY or local tmux pane and update its registry row and config pins
 * in place (no duplicate row, native/host/pgid fields kept).
 */
import { resolveConfigPath } from "./config.js";
import { guardConvWriters, type GuardConvWritersArgs } from "./conv-guard.js";
import { nativeSessionLiveness, nativeSessionState, softRespawnNativeSessionIfIncarnation } from "./native-host.js";
import { writePortfolioPin, type PinWriteResult } from "./portfolio-pin-writer.js";
import { readBootId, readProcessStartTime } from "./proc-identity.js";
import {
  checkOwnerStopUnderLock, coerceRegistryTool, loadRegistry, resolveRegistryPath, withRegistryLock,
  type LivenessOpts, type RegistryEntry, type RegistryTool,
} from "./registry.js";
import { tryAcquireResumeLaunchClaim } from "./relaunch.js";
import { localSessionName, respawnLocalSessionPane } from "./tmux.js";

const CLAUDE_ONLY_FIELDS = [
  "bare", "model", "effort", "gatewayMode", "gatewayProvenance",
  "remoteControlName", "launchConfigCapturedAt",
] as const;

export function findPaneEntryIndex(
  entries: ReadonlyArray<RegistryEntry>,
  pane: string,
): { index: number } | { error: string } {
  const exact = entries.flatMap((e, i) => (e.tmuxSession === pane || e.id === pane ? [i] : []));
  const resolved = exact.length > 0
    ? exact
    : entries.flatMap((e, i) => (e.tmuxSession === localSessionName(pane) ? [i] : []));
  if (resolved.length === 0) return { error: `unknown pane "${pane}"` };
  if (resolved.length === 1) return { index: resolved[0]! };
  const live = resolved.filter((i) => entries[i]!.endedAt === undefined);
  if (live.length === 1) return { index: live[0]! };
  return { error: `ambiguous pane "${pane}" (matched ${resolved.map((i) => entries[i]!.id).join(", ")})` };
}

/** Launch choices of the NEW CLI that survive resume/restore (mirrors `enrollFromRun`). */
export type SwapLaunchPins = Readonly<{
  model?: string; effort?: string; bare?: boolean;
  gatewayMode?: "gateway" | "direct"; gatewayProvenance?: "explicit";
}>;

export type IntoFlagOpts = Readonly<{
  headless?: boolean | undefined; vibeHeadless?: boolean | undefined; promptStdin?: boolean | undefined;
  count?: string | undefined; name?: string | undefined; background?: boolean | undefined; tmux?: boolean | undefined;
  json?: boolean | undefined; launchBudgetMs?: string | undefined;
}>;

/** Refuse `--into` flag combinations a swap cannot honour (checked before any launch path). */
export function intoFlagRefusal(opts: IntoFlagOpts): string | undefined {
  if (opts.headless || opts.vibeHeadless) return "--into cannot combine with a headless run (the target pane is interactive)";
  if (opts.promptStdin) return "--into cannot combine with --prompt-stdin";
  if (opts.count !== undefined && opts.count !== "1") return "--into swaps exactly one pane; --count > 1 is meaningless";
  if (opts.name !== undefined) return "--into keeps the existing pane name; --name is meaningless";
  if (opts.background) return "--into keeps the existing session class; --background is meaningless";
  if (opts.tmux) return "--into keeps the existing pane host; --tmux cannot re-host it";
  if (opts.json) return "--into does not emit the structured run result; --json is unsupported";
  if (opts.launchBudgetMs !== undefined) return "--into respawns in place without the start queue; --launch-budget-ms is meaningless";
  return undefined;
}

export function retoolRegistryEntryInPlace(args: {
  registryPath: string; pane: string; tool: RegistryTool;
  convId?: string; cwd?: string; launchPins?: SwapLaunchPins;
  pid?: number; pidStartTime?: number; pidBootId?: string; now?: string;
}): { ok: true; prev: RegistryEntry; entry: RegistryEntry } | { ok: false; reason: string } {
  type RetoolRes = { ok: true; prev: RegistryEntry; entry: RegistryEntry } | { ok: false; reason: string };
  return withRegistryLock<RetoolRes>(args.registryPath, (entries) => {
    const found = findPaneEntryIndex(entries, args.pane);
    if ("error" in found) return { entries, save: false, result: { ok: false, reason: found.error } };
    const prev = entries[found.index]!;
    const next: RegistryEntry = { ...prev, tool: args.tool, lastSeenAt: args.now ?? new Date().toISOString() };
    if (args.cwd !== undefined) next.cwd = args.cwd;
    if (args.convId !== undefined) next.convId = args.convId;
    else if (prev.tool !== args.tool) delete next.convId;
    if (args.pid !== undefined) {
      next.pid = args.pid;
      const startTime = args.pidStartTime ?? readProcessStartTime(args.pid);
      if (startTime !== undefined) next.pidStartTime = startTime; else delete next.pidStartTime;
      const bootId = args.pidBootId ?? readBootId();
      if (bootId !== undefined) next.pidBootId = bootId; else delete next.pidBootId;
    } else {
      // The respawn killed the old CLI: an unknown new pid must not keep the dead triple.
      delete next.pid; delete next.pidStartTime; delete next.pidBootId;
    }
    delete next.endedAt;
    for (const field of CLAUDE_ONLY_FIELDS) delete next[field];
    const pins = args.launchPins;
    if (pins?.model !== undefined) next.model = pins.model;
    if (pins?.effort !== undefined) next.effort = pins.effort;
    if (pins?.bare !== undefined) next.bare = pins.bare;
    if (pins?.gatewayMode !== undefined) next.gatewayMode = pins.gatewayMode;
    if (pins?.gatewayProvenance !== undefined) next.gatewayProvenance = pins.gatewayProvenance;
    // An explicit swap is an explicit relaunch of this pane: clear a durable
    // owner-stop posture like a named resume does (auto + reconciled intent).
    if (prev.restorePolicy === "manual" ||
        (prev.stopIntent !== undefined && prev.stopIntent.state !== "effect.reconciled")) {
      let revision = 0;
      for (const e of entries) {
        revision = Math.max(revision, e.restorePolicyRevision ?? 0, e.stopIntent?.revision ?? 0);
      }
      revision += 1;
      next.restorePolicy = "auto";
      next.restorePolicyUpdatedAt = next.lastSeenAt;
      next.restorePolicyRevision = revision;
      if (prev.stopIntent !== undefined) {
        next.stopIntent = { ...prev.stopIntent, revision, state: "effect.reconciled", updatedAt: next.lastSeenAt };
      }
    }
    const updated = [...entries];
    updated[found.index] = next;
    return { entries: updated, result: { ok: true, prev, entry: next } };
  });
}

export type SwapPaneDeps = Partial<{
  registryPath: string; configPath: string;
  probeNative: typeof nativeSessionState;
  respawnNative: typeof softRespawnNativeSessionIfIncarnation;
  respawnTmux: typeof respawnLocalSessionPane;
  retoolPin: typeof writePortfolioPin;
  acquireResumeClaim: typeof tryAcquireResumeLaunchClaim;
  guardWriters: typeof guardConvWriters;
  checkOwnerStop: typeof checkOwnerStopUnderLock;
  liveness: LivenessOpts;
  resumeClaimRoot: string;
  now: () => string;
  readStartTime: (pid: number) => number | undefined;
  readBoot: () => string | undefined;
}>;

export type SwapPaneResult =
  | { ok: true; name: string; host: "native" | "tmux"; entry: RegistryEntry; pinResult?: PinWriteResult; warnings?: string[] }
  | { ok: false; reason: string; swapped?: true; name?: string; host?: "native" | "tmux" };

const NO_PIN_REASONS = new Set(["config-not-found", "no-layout-groups", "group-not-found"]);
const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function swapPaneTool(args: {
  pane: string; profile: string; command: string; cwd?: string; convId?: string;
  force?: boolean; launchPins?: SwapLaunchPins;
  fetchRemoteSessions?: GuardConvWritersArgs["fetchRemoteSessions"];
  prepareResume?: (cwd: string) => boolean;
  buildArgs: (cwd: string, sessionName: string) => Promise<string[]> | string[];
  deps?: SwapPaneDeps;
}): Promise<SwapPaneResult> {
  const tool = coerceRegistryTool(args.profile);
  if (!tool) return { ok: false, reason: `unsupported tool "${args.profile}" for --into` };
  const deps = args.deps ?? {};
  const registryPath = deps.registryPath ?? resolveRegistryPath();
  const configPath = deps.configPath ?? resolveConfigPath();
  const loaded = loadRegistry(registryPath);
  if (loaded.state !== "ok") return { ok: false, reason: `local registry unreadable: ${loaded.reason}` };
  const found = findPaneEntryIndex(loaded.entries, args.pane);
  if ("error" in found) return { ok: false, reason: found.error };
  const prev = loaded.entries[found.index]!;
  if (prev.kind !== "local-native" && prev.kind !== "local-tmux") {
    return { ok: false, reason: `pane "${args.pane}" is kind "${prev.kind}" (expected local-native or local-tmux)` };
  }
  const host = prev.kind === "local-native" ? "native" : "tmux";
  const name = prev.tmuxSession ?? localSessionName(prev.id);
  const label = prev.label ?? prev.id;
  const cwd = args.cwd ?? prev.cwd;
  const metadata = { ...(args.convId !== undefined ? { resumeId: args.convId } : {}), sessionClass: prev.sessionClass ?? "human" };
  const retoolPin = deps.retoolPin ?? writePortfolioPin;
  let claim: ReturnType<typeof tryAcquireResumeLaunchClaim>;
  try {
    // Resume protections in the normal `h2a run` order: claim, prepare, guard.
    // The target pane's own row is excluded — the respawn replaces that writer.
    if (args.convId !== undefined) {
      try {
        claim = (deps.acquireResumeClaim ?? tryAcquireResumeLaunchClaim)(
          args.convId, deps.resumeClaimRoot ? { root: deps.resumeClaimRoot } : undefined,
        );
      } catch (error) {
        return { ok: false, reason: `cannot claim conversation ${args.convId} for resume: ${errText(error)}` };
      }
      if (!claim) return { ok: false, reason: `conversation ${args.convId} is already being resumed; duplicate swap skipped` };
      if (args.prepareResume && !args.prepareResume(cwd)) {
        return { ok: false, reason: `resume preparation failed for conversation ${args.convId}` };
      }
      let allowed: boolean;
      try {
        allowed = await (deps.guardWriters ?? guardConvWriters)({
          convId: args.convId, cwd, excludeId: prev.id, registryPath,
          ...(deps.liveness ?? { nativeSessionLiveness }),
          ...(args.force ? { force: true } : {}),
          ...(args.fetchRemoteSessions ? { fetchRemoteSessions: args.fetchRemoteSessions } : {}),
        });
      } catch (error) {
        return { ok: false, reason: `single-writer guard failed for conversation ${args.convId}: ${errText(error)}` };
      }
      if (!allowed) return { ok: false, reason: `conversation ${args.convId} already has a live writer (--force overrides)` };
    }
    // Pin feasibility first: a duplicate conv must refuse before the old CLI dies.
    let pinExists = false;
    if (prev.convId) {
      let preflight: PinWriteResult;
      try {
        preflight = retoolPin({
          configPath, action: "retool", convId: prev.convId,
          ...(args.convId !== undefined ? { newConvId: args.convId } : {}), profile: tool, dryRun: true,
        });
      } catch (error) {
        return { ok: false, reason: `config pin preflight failed: ${errText(error)}` };
      }
      if (preflight.ok) pinExists = true;
      else if (!NO_PIN_REASONS.has(preflight.reason)) {
        return { ok: false, reason: `config pin preflight failed: ${preflight.reason}` };
      }
    }
    let cliArgs: string[];
    try {
      cliArgs = await args.buildArgs(cwd, name);
    } catch (error) {
      return { ok: false, reason: `cannot build launch arguments: ${errText(error)}` };
    }
    // Owner-stop recheck under lock, immediately before the respawn.
    if (args.convId !== undefined) {
      let stopCheck: ReturnType<typeof checkOwnerStopUnderLock>;
      try {
        stopCheck = (deps.checkOwnerStop ?? checkOwnerStopUnderLock)(
          { convId: args.convId, id: prev.id, managedName: name }, { path: registryPath },
        );
      } catch (error) {
        return { ok: false, reason: `owner-stop recheck failed: ${errText(error)}` };
      }
      if (stopCheck.state === "unknown") {
        return { ok: false, reason: `local registry state is unknown (${stopCheck.reason}); refusing resume (fail closed)` };
      }
      if (stopCheck.stoppedByOwner) {
        return { ok: false, reason: `conversation ${args.convId} is stopped-by-owner (use \`h2a resume <name> --attach\` to explicitly resume it)` };
      }
    }
    let pid: number | undefined;
    try {
      if (host === "native") {
        const probe = (deps.probeNative ?? nativeSessionState)(name);
        if (probe.state !== "found" || probe.session.status !== "running") {
          return { ok: false, reason: `native pane "${name}" is not running (state: ${probe.state})` };
        }
        const respawned = (deps.respawnNative ?? softRespawnNativeSessionIfIncarnation)(
          tool, args.command, cwd, cliArgs, label,
          { name, generation: probe.session.generation, incarnation: probe.session.incarnation,
            ...(probe.session.socketPath ? { socketPath: probe.session.socketPath } : {}) },
          metadata,
        );
        pid = respawned.agentPid ?? respawned.pid;
      } else {
        pid = (deps.respawnTmux ?? respawnLocalSessionPane)(
          name, tool, args.command, cwd, cliArgs, label, metadata,
        ).workerPid;
      }
    } catch (error) {
      return { ok: false, reason: `respawn failed for pane "${name}": ${errText(error)}` };
    }
    // From here the pane already runs the new CLI: failures must say so.
    const swappedStale = (detail: string): SwapPaneResult => ({
      ok: false, swapped: true, name, host,
      reason: `pane "${name}" already runs ${tool}, but the registry update failed: ${detail} (registry still names ${prev.tool})`,
    });
    const pidStartTime = pid !== undefined && deps.readStartTime ? deps.readStartTime(pid) : undefined;
    const pidBootId = pid !== undefined && deps.readBoot ? deps.readBoot() : undefined;
    let updated: ReturnType<typeof retoolRegistryEntryInPlace>;
    try {
      updated = retoolRegistryEntryInPlace({
        registryPath, pane: prev.id, tool, cwd,
        ...(args.convId !== undefined ? { convId: args.convId } : {}),
        ...(args.launchPins ? { launchPins: args.launchPins } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(pidStartTime !== undefined ? { pidStartTime } : {}),
        ...(pidBootId !== undefined ? { pidBootId } : {}),
        ...(deps.now ? { now: deps.now() } : {}),
      });
    } catch (error) {
      return swappedStale(errText(error));
    }
    if (!updated.ok) return swappedStale(updated.reason);
    let pinResult: PinWriteResult | undefined;
    const warnings: string[] = [];
    if (prev.convId) {
      try {
        const raw = retoolPin({
          configPath, action: "retool", convId: prev.convId,
          ...(args.convId !== undefined ? { newConvId: args.convId } : {}), profile: tool,
        });
        if (raw.ok || !NO_PIN_REASONS.has(raw.reason)) pinResult = raw;
      } catch (error) {
        warnings.push(`registry updated, but config pin update failed: ${errText(error)}`);
      }
    }
    if (pinExists && args.convId === undefined) {
      warnings.push(
        `pinned pane swapped without --resume: the pin still points at the previous conversation ${prev.convId}; ` +
        "restore will target it until the new conversation is pinned",
      );
    }
    return {
      ok: true, name, host, entry: updated.entry,
      ...(pinResult ? { pinResult } : {}), ...(warnings.length > 0 ? { warnings } : {}),
    };
  } finally {
    claim?.release();
  }
}
