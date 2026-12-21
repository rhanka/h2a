/**
 * `h2a run <cli> --into <pane>`: replace the running CLI inside an existing
 * native PTY or local tmux pane and update its registry row and config pins
 * in place (no duplicate row, native/host/pgid fields kept).
 */
import { resolveConfigPath } from "./config.js";
import { nativeSessionState, softRespawnNativeSessionIfIncarnation } from "./native-host.js";
import { writePortfolioPin, type PinWriteResult } from "./portfolio-pin-writer.js";
import { readBootId, readProcessStartTime } from "./proc-identity.js";
import {
  coerceRegistryTool, loadRegistry, resolveRegistryPath, withRegistryLock,
  type RegistryEntry, type RegistryTool,
} from "./registry.js";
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
  headless?: boolean; vibeHeadless?: boolean; promptStdin?: boolean;
  count?: string; name?: string; background?: boolean; tmux?: boolean;
  json?: boolean; launchBudgetMs?: string;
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
  now: () => string;
  readStartTime: (pid: number) => number | undefined;
  readBoot: () => string | undefined;
}>;

export type SwapPaneResult =
  | { ok: true; name: string; host: "native" | "tmux"; entry: RegistryEntry; pinResult?: PinWriteResult }
  | { ok: false; reason: string };

export async function swapPaneTool(args: {
  pane: string; profile: string; command: string; cwd?: string; convId?: string;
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
  const cliArgs = await args.buildArgs(cwd, name);
  let pid: number | undefined;
  if (host === "native") {
    const probe = (deps.probeNative ?? nativeSessionState)(name);
    if (probe.state !== "found" || probe.session.status !== "running") {
      return { ok: false, reason: `native pane "${name}" is not running (state: ${probe.state})` };
    }
    const respawned = (deps.respawnNative ?? softRespawnNativeSessionIfIncarnation)(
      args.profile, args.command, cwd, cliArgs, label,
      { name, generation: probe.session.generation, incarnation: probe.session.incarnation,
        ...(probe.session.socketPath ? { socketPath: probe.session.socketPath } : {}) },
      metadata,
    );
    pid = respawned.agentPid ?? respawned.pid;
  } else {
    pid = (deps.respawnTmux ?? respawnLocalSessionPane)(
      name, args.profile, args.command, cwd, cliArgs, label, metadata,
    ).workerPid;
  }
  const pidStartTime = pid !== undefined && deps.readStartTime ? deps.readStartTime(pid) : undefined;
  const pidBootId = pid !== undefined && deps.readBoot ? deps.readBoot() : undefined;
  const updated = retoolRegistryEntryInPlace({
    registryPath, pane: prev.id, tool,
    ...(args.convId !== undefined ? { convId: args.convId } : {}),
    ...(pid !== undefined ? { pid } : {}),
    ...(pidStartTime !== undefined ? { pidStartTime } : {}),
    ...(pidBootId !== undefined ? { pidBootId } : {}),
    ...(deps.now ? { now: deps.now() } : {}),
  });
  if (!updated.ok) return updated;
  let pinResult: PinWriteResult | undefined;
  if (prev.convId) {
    const raw = (deps.retoolPin ?? writePortfolioPin)({
      configPath, action: "retool", convId: prev.convId,
      ...(args.convId !== undefined ? { newConvId: args.convId } : {}),
      profile: tool,
    });
    if (raw.ok || (raw.reason !== "config-not-found" && raw.reason !== "no-layout-groups" && raw.reason !== "group-not-found")) {
      pinResult = raw;
    }
  }
  return { ok: true, name, host, entry: updated.entry, ...(pinResult ? { pinResult } : {}) };
}
