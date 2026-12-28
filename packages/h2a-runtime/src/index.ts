#!/usr/bin/env node
import { assertWorkPath, scopedLaunchEnv, scopedTempDir, tmuxSocketEnv } from "./scoped-temp.mjs";
import { deferTmuxActivity } from "./tmux-activity.js";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Command, Help } from "commander";
import { launchVibeHeadless, type VibeDelegationCheck } from "./vibe-headless.js";
import { assertVibeKeyringSupervised, VIBE_SHARED_LOGIN_HELP, VibeKeyringError } from "./vibe-keyring.js";
import { journalLaneIntent, queryLanes, recordLane } from "./lane-journal.js";
import { attachLaneStore, probeLaneStore } from "./lane-store.js";
import { resolveSeatEnrollmentProvider } from "./cli-seat-codecs.js";
import { assertMuseRunDirectory, museIsolationOverride, MUSE_OUTER_FAILURE, MUSE_SANDBOX_VIOLATION } from "./muse-outer.js";
import { agyClaudeQuotaError, assertAgyClaudeBuildAllowed, detectAgyClaudeQuotaExhaustion, isAgyClaudeModel, normalizeAgyEffort, readAgyClaudeQuotaStatus, resolveAgyModel, resolveLaunchModelAlias, writeAgyClaudeQuotaStatus } from "./agy-claude.js";
import { shouldUseAgyCage } from "./agy-cage-policy.js";

import {
  applyRuntimeHelpGroups,
  groupRuntimeHelpItems,
} from "./cli-help-groups.js";
import { registerArchiveCommand } from "./archive-cli.js";
import { registerTrustCommand } from "./trust-cli.js";
import {
  formatTrustOwnerAlertLines,
  readTrustOwnerAlerts,
} from "./trust-alerts.js";
import {
  checkAgyQualifiedVersionWarning,
  classifyCliCommand,
  consumeCallerWorkspaceAttestation,
  OnboardingLaunchError,
  withAgyStartQueueSync,
  type PaneGuardMode,
} from "./onboarding-core.js";
import { checkProfileTrustPreflightSync, trustPreflightArgs, type ProfileTrustPreflight } from "./trust-preflight.js";
import { assertRunWorkspaceTrustedSync, ensureRunWorkspaceTrustSync } from "./run-trust.js";

/** A trust refusal is reported once, on the host's stderr, with the run-failure JSON when asked for it. */
function reportTrustRefusal(error: unknown, opts: { json?: boolean | undefined; name?: string | undefined }, cwd: string): boolean {
  if (!(error instanceof OnboardingLaunchError)) return false;
  process.stderr.write(`[h2a] ${error.message}\n`);
  if (error.hint) process.stderr.write(`[h2a] fix: ${error.hint}\n`);
  if (opts.json) process.stdout.write(`${JSON.stringify(error.toRunFailure(opts.name ?? slugify(cwd)))}\n`);
  process.exitCode = 1;
  return true;
}

// A human launch keeps the host's own consent flow: an untrusted folder or a protected root is reported, not refused. Policy and ledger refusals still throw.
function resolveHumanTrustPreflight(profile: string, cwd: string): ProfileTrustPreflight | undefined {
  const preflight = checkProfileTrustPreflightSync({ profile, cwd, softNativeRefusals: true });
  for (const line of formatTrustOwnerAlertLines(preflight?.alerts ?? [])) process.stderr.write(`[h2a] ${line}\n`);
  return preflight;
}
import {
  emitResumeArchiveNotices,
  emitResumeScheduleNotices,
  ensureClaudeSessionRestoredForResume,
  SessionArchiveError,
} from "./session-archive.js";

import {
  attach,
  createRemoteSession,
  getRemoteSession,
  listRemoteSessions,
  refreshRemoteSession,
  renameRemoteSession,
  sessionTerminalHealth,
  stopRemoteSession,
} from "./attach.js";
import {
  authHeaders,
  clearDefaultRemote,
  getDefaultRemote,
  getDefaultTarget,
  getDefaultTools,
  getH2aConfig,
  getJobMaxAgeHours,
  getMaxConcurrent,
  getLlmMeshRuntimeConfig,
  getTmuxProfileConfig,
  getTunnel,
  resolveConfigPath,
  setDefaultRemote,
  setDefaultTarget,
  migrateConfigHomeIfNeeded,
  setDefaultTools,
  setLlmMeshRuntimeConfig,
  setTmuxProfileConfig,
  setToken,
  setTunnel,
  type TunnelConfig,
} from "./config.js";
import {
  prepareCentralMcpForLaunch,
  prepareCentralMcpForRestore,
  resolveCentralMcpLogPath,
} from "./central-mcp.js";
import {
  CRASH_LOG_COMPONENTS,
  formatCrashLogHumanRow,
  installCliWitnessOnce,
  installCrashHandlers,
  readFileTailLines,
  redactCrashText,
  readRecentCrashLogs,
  resolveCrashLogDir,
} from "./crash-log.js";
import { readHostJournal, resolveHostJournalPath } from "./native-terminal/journal.js";
import { ensureConnected, stopTunnel } from "./tunnel.js";
import { detectToolAuth, KNOWN_TOOLS, partitionTools } from "./auth-tools.js";
import { transmittedSecrets, secretsSummary } from "./secrets.js";
import { localConvStat, remoteConvStat, alignment } from "./convsync.js";
import {
  gitAlignment,
  localAncestry,
  localGitStat,
  remoteGitStat,
} from "./gitdiff.js";
import { syncConversation, type SyncDirection } from "./sync.js";
import {
  attachLocalSession,
  attachPodTmux,
  capturePane,
  capturePaneVisible,
  clearPaneComposer,
  conductorRunning,
  currentTmuxSessionName,
  currentNativePtySessionName,
  currentTmuxSessionIs,
  ensureManagedTmuxProfile,
  ensureHeadlessTerminal,
  existingLocalSessionSlugs,
  fanoutLabels,
  findLocalSession,
  guardTmuxPaneBeforeInput,
  killLocalSession,
  localSessionGatewayEnvStatus,
  listLocalSessions,
  listH2aStatusSurfaces,
  listLocalSessionsWithDiagnostics,
  localSessionIdle,
  localSessionPanePid,
  localSessionPresent,
  localSessionName,
  ownedTmuxSessionsLeftToStop,
  paneProcessObservation,
  paneSessionAlive,
  paneTreeCpuMs,
  paneWorkerAttribution,
  paneWorkerAttributionFromView,
  paneWorkerPid,
  pasteLiteralBlock,
  sendEscapePane,
  submitPane,
  installH2aStatusSurface,
  managedSessionCandidates,
  parseManagedSessionName,
  openH2aStatusWindow,
  persistLaunchContext,
  readLaunchContext,
  readFleetProcView,
  relaunchInSession,
  resolveAgentPane,
  resolveAgentPaneForInstance,
  resolveLocalSession,
  sessionRelaunchSafety,
  runLocalCliForeground,
  sendKeysLiteral,
  sessionAttached,
  sessionAttachedCount,
  setLocalSessionDisplayName,
  slugify,
  cleanupHeadlessPromptFile,
  sessionExitOutput,
  interactiveExitRecordDir,
  startH2aWindow,
  startH2aWindowVerified,
  startHeadlessSession,
  startLocalSession,
  tmuxAvailable,
  uninstallH2aStatusSurface,
  type LocalSession,
  type StructuredReadinessFailure,
} from "./tmux.js";
import {
  deliverInitialPrompt,
  exitedLaunchReport,
  sleepSync,
  type PromptDeliveryResult,
} from "./prompt-delivery.js";
import { recordInjectionBestEffort } from "./injection-ledger.js";
import { startLaunchGuard, type LaunchGuard, type LaunchOwnership } from "./launch-guard.js";
import { buildLaunchContext } from "./launch-context.js";
import { forkNativeClaude } from "./fork-native-claude.js";
import {
  attachNativeSession,
  driveNativeInstruction,
  killNativeSessionIfIncarnation,
  killNativeSessionTree,
  nativeSidecarName,
  nativeHostAvailable,
  nativePromptDeliveryDeps,
  nativeSessionLiveness,
  nativeSessionPid,
  nativeSessionState,
  nativeSessionStateAsync,
  nativeTreeCpuMs,
  nativeWorkerPid,
  preflightNativeLaunch,
  resolveSessionHostKind,
  startNativeH2aSidecar,
  startNativeHeadlessSession,
  startNativeSession,
  startNativeSessionSingleShot,
  softRespawnNativeSessionIfIncarnation,
  waitForNativeRestartHealth,
  NativeHostCapabilityMismatchError,
  NativeHostSoftRespawnUnsupportedError,
  NativeLaunchAdmissionError,
  type NativeLaunchOwnership,
  type NativeSoftRespawnResult,
  type SessionHostKind,
} from "./native-host.js";
import {
  runRemoteAttachInRecoverySubprocess,
  withClientTerminalRecoverySubprocess,
} from "./native-terminal/attach-recovery.js";
import {
  executeNativeRestart,
  formatNativeRestartTable,
  NativeRestartError,
  type NativeRestartCandidate,
  type NativeRestartGatewayMode,
  type NativeRestartResult,
} from "./native-restart.js";
import { migrateTmuxNames, type TmuxNameMigrationMode } from "./tmux-name-migration.js";
import { projectStatusForH2a } from "./status-projection.js";
import {
  buildAgentLaunchArgs,
  buildAgentLaunchStdin,
  resolveCodexGitCommonDir,
  isAgentLaunchEffort,
  isAgentLaunchProfile,
  type AgentLaunchEffort,
} from "./agent-launch-args.js";
import { resolveGatewayModelAlias } from "./gateway-model-catalog/model-catalog.js";
import { deriveSessionClass, SESSION_CLASS_ENV, sessionClassFromEnv } from "./session-class.js";
import type { ProcView } from "./proc-cpu.js";
import {
  isRelaunchKillable,
  planRelaunch,
  relaunchContinuationPrompt,
  scrubbedRetypeCommand,
  prepareGatewayRetypeCommand,
  tryAcquireResumeLaunchClaim,
  wakeRelaunchedSession,
} from "./relaunch.js";
import {
  isHumanFacingSession,
  legacySessionEvidence,
  readConversationCustomTitle,
  readLastLayout,
  reconcileRunConvIds,
  restore as restoreLayout,
  restoreStation,
  type LegacySessionEvidence,
  type RestoreOptions,
} from "./restore.js";
import {
  getLayoutConfig,
  isLayoutGroupOpen,
  layoutGroupKey,
  matchLayoutGroupsByQuery,
  setLayoutGroupOpen,
} from "./config.js";
import {
  resumeLaunchConfigCaptureEnv,
  resumeLaunchConfigCaptureFailure,
} from "./resume-launch-config.js";
import { humanOutputText } from "./human-output.js";
export type { PaneSwitch } from "./portfolio-pin-writer.js";
import { writePortfolioPin } from "./portfolio-pin-writer.js";
import { resolvePinnedLaunchEntries } from "./resume-launch-options.js";
import { executeStrictOwnerStopLaunch, resolveStrictOwnerStopResume, type StrictOwnerStopResumeOptions }
  from "./owner-stop-resume.js";
import {
  defaultListClaudeSessions,
  defaultListProcProcesses,
  defaultListTmuxPanes,
  extractConvIdsFromCommandString,
  extractResumedConvIdFromArgv,
  isClaudeProcessArgv,
  type ClaudeSessionRecord,
  type ProcProcessInfo,
  type TmuxPaneProbeResult,
} from "./native-terminal/active-writers.js";
import { isNonClaudePaneTool, refreshPaneConvId, resolvePaneConvId, type PaneStoreFile } from "./pane-session.js";
import {
  isManagedLocalKind,
  advanceJob,
  checkOwnerStopUnderLock,
  coerceRegistryTool,
  enroll,
  enrollFromRun,
  finalizeOwnerStopIntent,
  isExactConversationId,
  isLive,
  listJobs,
  listLocalForLs,
  loadRegistry,
  loadRegistryWithDiagnostics,
  persistReconciledConvIds,
  probeNativeSession,
  probeTmuxSession,
  recordOwnerStopIntent,
  registryEntriesForNativeTarget,
  selectActiveStopRow,
  type ManagedHostProbeResult,
  resolveLocalTmuxSessionForName,
  resolveManagedHost,
  tryClaimSlot,
  unreadableRegistryRowsForTarget,
  withRegistryLock,
  resolveRegistryPath,
  type RegistryEntry,
  type RegistryTool,
  type ThrottleInfo,
} from "./registry.js";
import {
  captureLaunchConfig,
  isRemoteControlName,
  MEMORY_MAX_ENV,
  replayLaunchConfig,
} from "./launch-config-capture.js";
import {
  auditSessionLeaseFleet,
  countLiveSessionLeases,
  SessionLeaseStore,
  decideSessionBeat,
  isSessionLeaseAlive,
  isSessionLeaseAbandoned,
  isSessionLeaseDeadBoot,
  planLeaseSupervision,
  reclaimProposals,
  resolveSessionLeasePath,
  type SessionLease,
  type SessionLeaseFleetAudit,
  type SessionLeaseWorker,
} from "./session-lease.js";
import {
  aimdEffectiveCap,
  assertDelegateEffort,
  assertSafeName,
  buildDelegateArgs,
  buildJobRows,
  buildRemoteDelegate,
  buildThrottleResumeArgs,
  canDelegateAtDepth,
  childDepthEnvValue,
  clampDepth,
  clampRemoteDepthBudget,
  conductorAdvisory,
  DEFAULT_MAX_CONCURRENT,
  DEPTH_ENV,
  inheritedDepthBudget,
  isDelegateType,
  isThrottleResumeDue,
  jitteredBackoffMs,
  JOB_ID_ENV,
  jobArtifactPath,
  jobDir,
  planNextStarts,
  planThrottleStep,
  readJobResult,
  THROTTLE_MAX_ATTEMPTS,
  reconcileRemoteJobs,
  renderJobsTable,
  resolveJobCwd,
  runTrackMirror,
  sweepStaleJobs,
  trackItemNewArgs,
  trackItemRealizeArgs,
  type DelegateType,
  resolveDelegateLinks,
} from "./delegate.js";
import { detectThrottle, THROTTLE_TAIL_LINES } from "./throttle-signatures.js";
import {
  interactiveResumeNudge,
  planInteractiveResume,
  type InteractiveResumePlan,
  type InteractiveSession,
  type InteractiveThrottleInfo,
} from "./interactive-throttle.js";
import { promptProfileMenu, shouldShowProfileMenu } from "./profile-menu.js";
import {
  DEFAULT_FANOUT_MAX,
  mapWithConcurrency,
  planRemoteFanout,
  type RemoteFanoutMember,
} from "./fanout.js";
import {
  authenticateJobEnvelopes,
  buildDecisionReply,
  dropEnvelope,
  emitJobDone,
  envelopeFileName,
  isAwaitingDecision,
  jobInstance,
  parentInstance,
  pendingDecisions,
  readInboxEnvelopes,
  renderPendingDecisions,
  repliedDecisionJobIds,
  type ExpectedInstanceResolver,
} from "./h2a-jobs.js";
import {
  buildConductorTask,
  computeDurableWorkspaceId,
  normalizeRootCommits,
  detectAvailableHosts,
  freshestLaunchEnvelope,
  h2aReportsLiveConductor,
  markLaunchEnvelopeProcessed,
  readLastLaunchAt,
  readLaunchEnvelopes,
  recordLaunchAt,
  selectHost,
  shouldLaunch,
  type ConductorLaunchRequest,
} from "./conductor-launch.js";
import { defaultLocalH2aRoot } from "./h2a-bridge.js";
import { operatorBreak as operatorBreakToCore } from "./identity-operator-break.js";
// identity-cull is imported lazily at its verb below: cull.js needs the
// core identity fence (`@sentropic/h2a`), which must never become a
// load-time edge of this barrel — isolated installs of this package have
// no core beside them.
import { guardConvWriters } from "./conv-guard.js";
import { intoFlagRefusal, swapPaneTool } from "./run-into.js";
import { nativeAgentPresence, NativeSessionEmptyPtyError } from "./native-agent-presence.js";
import {
  handleClaudeHook,
  installClaudeHooks,
  manualEnroll,
  readStdin,
} from "./enroll.js";
import { probePodCredHealth, softRefreshSession } from "./soft-refresh.js";
import { checkPodLiveness, deadPodAdvisory } from "./pod-liveness.js";
import {
  claudeExpiryAdvisory,
  claudeTokenExpiry,
  supervisorAdvisory,
  SUPERVISOR_HEARTBEAT_FILE,
} from "./cred-health.js";
import { forwardSessionPort } from "./forward.js";
import { buildBrowserOpenPlan } from "./browser.js";
import { remoteSessionIdFromInstance, sendH2aPing } from "./h2a-ping.js";
import {
  inspectProfileAuth,
  type AuthDiagnosticsStatus,
} from "./auth-diagnostics.js";
import { AuthRefreshError, ensureProfileAuthFresh } from "./auth-refresh.js";
import {
  AuthBundleMissingError,
  assertRequiredAuthBundle,
  collectProfileAuth,
} from "./auth-bundle.js";
import {
  findProjectedAgent,
  projectRemoteAgentInspect,
  projectRemoteAgents,
} from "./agents-projection.js";
import {
  coerceCliProfileName,
  isCliProfile,
  resolveProfile,
  resumeArgsFor,
} from "./profiles.js";
import { getLoginCommand, runInteractiveLogin } from "./auth-login.js";
import {
  buildWorkspaceArchive,
  uploadWorkspaceArchive,
} from "./workspace-sync.js";
import {
  emptyMetrics,
  readSyncStatus,
  type SyncStatus,
} from "./sync-status.js";
import {
  acquireWorkspaceLock,
  createWorkspace,
  deleteWorkspace,
  downloadWorkspaceExport,
  listWorkspaces,
  lockHolderId,
  readBaseSnapshot,
  readWorkspaceMarker,
  releaseWorkspaceLock,
  writeBaseSnapshot,
  writeWorkspaceMarker,
} from "./workspace.js";
import { mergeWorkspaceArchive } from "./workspace-merge.js";
import { restoreSessionsToLocal, type OnConflict } from "./session-restore.js";
import { run } from "./run.js";
import {
  pluginAdd,
  pluginAddInstaller,
  pluginLs,
  pluginSync,
  pluginSyncCheck,
  reconcileSessionPlugins,
} from "./plugin.js";
import { syncSkills } from "./skills-sync.js";
import { smokeRemoteProfile } from "./smoke.js";
import { migrateForward, migrateBack } from "./migrate.js";
import {
  listMigrationCandidates,
  humanSize,
  humanAge,
} from "./migrate-candidates.js";
import {
  acquireLease,
  createLineage,
  handoffLease,
  isIncarnationSuspended,
  listLineages,
  resumeLocalIncarnation,
  suspendLocalIncarnation,
  updateLineage,
  type LineageId,
} from "./lineage-lease.js";
import { checkReadiness } from "./readiness.js";
import { registerRemovedSentropicCommand } from "./sentropic/cli.js";
import { registerClusterCommand } from "./sentropic/cluster-registry.js";
import { createInterface } from "node:readline";
const H2A_RUN_API_VERSION = "h2a.run/v1";
const STRUCTURED_LAUNCH_PHASE_PREFIX = "[h2a] h2a.run.phase/v1 ";
const H2A_RUNTIME_VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

import {
  CLI_PROFILES,
  gatewayModeForProfile,
  profileUsesLlmMeshGateway,
  resolveResumedGatewayMode,
  type CliProfile,
} from "./protocol-local.js";
import { assertManualLaunch, D2_MANUAL_ARGS, isD2ProxiedClaude, quoteArgvForShell } from "./d2-manual-permissions.js";
import {
  readLlmMeshConfig,
  updateLlmMeshRoutingConfig,
  validateModelRewrites,
} from "./gateway-host/config-file.js";
import {
  startGateway,
  stopGateway,
  readGatewayPid,
  llmMeshLogPath,
  replaceAnthropicGatewayEnvironment,
  acquireLlmMeshSessionEnv,
  checkLocalGatewayModels,
} from "./gateway-host/daemon.js";
import {
  describeLlmMeshRoutingConfig,
  parseLlmMeshRoutingConfig,
  preferredRoutingConfig,
  strategyRoutingConfig,
} from "./routing-preferences.js";

const KNOWN_PROFILE_HELP = `${CLI_PROFILES.join(", ")} (aliases: claude-code, antigravity, gemini-cli, mistralcli, muse-code, mistral-vibe)`;

export const packageName = "@sentropic/h2a-runtime";
export const H2A_RUNTIME_CLI_API_VERSION = 1;

export {
  DISPOSABLE_ALLOWLIST,
  MIN_CLOSED_AGE_MS,
  PROTECTED_IGNORED,
  REAP_DISABLED_SENTINEL,
} from "./wt-reap-types.js";
export type { LaneFactsV1, ReapGate, ReapGateInput, ReapLaneV1, ReapVerdict, ReapVerdictName } from "./wt-reap-types.js";
export { classifyLane, reapEnabled } from "./wt-reap-core.js";
export { reapCandidateReport } from "./wt-reap.js";
export type { ReapReport, ReapReportRow } from "./wt-reap.js";

export { run } from "./run.js";
export type { RunOptions, RunResult } from "./run.js";
export {
  executeNativeRestart,
  formatNativeRestartTable,
  nativeMcpRelaunchInstruction,
  NativeRestartError,
} from "./native-restart.js";
export {
  NativeHostSoftRespawnUnsupportedError,
  softRespawnNativeSessionIfIncarnation,
  isRestartPromptAlive,
  waitForNativeRestartHealth,
} from "./native-host.js";
export { checkLocalGatewayModels } from "./gateway-host/daemon.js";
export type {
  NativeRestartCandidate,
  NativeRestartDependencies,
  NativeRestartFailure,
  NativeRestartGatewayDisplay,
  NativeRestartGatewayMode,
  NativeRestartGatewayOption,
  NativeRestartHealthCheckContext,
  NativeRestartHealthCheckResult,
  NativeRestartInstructionOutcome,
  NativeRestartRequest,
  NativeRestartResult,
  NativeRestartSessionResult,
  NativeRestartSkipReason,
  NativeRestartSnapshot,
  NativeRestartStrategy,
} from "./native-restart.js";
export {
  AGENT_LAUNCH_EFFORTS,
  AGENT_LAUNCH_PROFILES,
  AGENT_LAUNCH_PROMPT_MAX_BYTES,
  assertAgentLaunchModel,
  assertAgentLaunchPrompt,
  buildAgentLaunchArgs,
  buildAgentLaunchStdin,
  isAgentLaunchEffort,
  isAgentLaunchProfile,
} from "./agent-launch-args.js";
export type {
  AgentLaunchArgsOptions,
  AgentLaunchEffort,
  AgentLaunchProfile,
} from "./agent-launch-args.js";
export {
  attach,
  createRemoteSession,
  getRemoteSession,
  listRemoteSessions,
  refreshRemoteSession,
  renameRemoteSession,
  stopRemoteSession,
} from "./attach.js";
export type { AttachOptions, AttachResult } from "./attach.js";
export { inspectProfileAuth } from "./auth-diagnostics.js";
export type {
  AuthDiagnosticsResult,
  AuthDiagnosticsStatus,
} from "./auth-diagnostics.js";
export { AuthRefreshError, ensureProfileAuthFresh } from "./auth-refresh.js";
export {
  AuthBundleMissingError,
  assertRequiredAuthBundle,
  collectProfileAuth,
} from "./auth-bundle.js";
export type { AuthBundle } from "./auth-bundle.js";
export {
  resolveProfile,
  coerceCliProfileName,
  isCliProfile,
  withResume,
  type ProfileConfig,
} from "./profiles.js";
export { smokeRemoteProfile } from "./smoke.js";
export type {
  SmokeRemoteProfileOptions,
  SmokeRemoteProfileResult,
} from "./smoke.js";
export { migrateForward, migrateBack } from "./migrate.js";
export type {
  MigrateForwardOptions,
  MigrateForwardResult,
  MigrateBackOptions,
  MigrateBackResult,
} from "./migrate.js";
export {
  pluginAdd,
  pluginAddInstaller,
  pluginLs,
  pluginSync,
  pluginSyncCheck,
  reconcileSessionPlugins,
  parseMcpSpec,
  parseMcpSpecs,
  detectMcpBins,
  upsertCodexMcpServer,
  mergeClaudeMcpServers,
  buildPodSyncScript,
} from "./plugin.js";

type ProfileOpts = {
  resume?: string | true;
  port?: number;
  remote?: string;
  target?: "k3s" | "scaleway-kapsule" | "gke";
  auth?: boolean;
  authRefresh?: boolean;
  sync?: boolean;
  workspaceId?: string;
  /** WP6 — fan out N concurrent REMOTE sessions (each on its own RWX subPath). */
  count?: number;
  /** Base label for the fan-out fleet names (default: cwd basename). */
  name?: string;
  /** WP7 — add the headful-browser noVNC sidecar to this session. */
  browser?: boolean;
  /** Override the session-agent container image (fully-qualified registry ref). */
  agentImage?: string;
  /** Explicit remote gateway opt-in (--llm-gateway/--gw). Only `true` is
   * transmitted; direct is the default and needs no flag. */
  llmGateway?: boolean;
  gw?: boolean;
  noLlmGateway?: boolean;
  noGw?: boolean;
};

type ProfileCliOpts = ProfileOpts & {
  local?: boolean;
  workspace?: boolean;
};

type AuthDiagnosticOpts = {
  authRefresh?: boolean;
};

type SmokeOpts = {
  remote?: string;
  target?: "k3s" | "scaleway-kapsule" | "gke";
  timeout?: number;
  auth?: boolean;
  authRefresh?: boolean;
};

type RefreshOpts = {
  profile?: string;
  auth?: boolean;
  authRefresh?: boolean;
  name?: string;
};

function describeAuthStatus(status: AuthDiagnosticsStatus): string {
  if (status.checked) return `ok: ${status.command}`;
  return `skipped: ${status.reason}`;
}

function resumeStartupArgs(
  profileName: string,
  resume: string | true,
): string[] {
  if (!isCliProfile(profileName)) return [];
  return resumeArgsFor(resolveProfile(profileName), resume);
}

/**
 * WP6 — REMOTE fan-out: create N concurrent remote sessions, each on its OWN
 * workspace subPath of the ONE shared RWX volume (each member does its own
 * `createWorkspace` → distinct server-assigned workspaceId → distinct subPath;
 * NEVER one PVC per session). The same credential bundle is reused across the
 * fleet (one auth). Creation is bounded-concurrent (cap = the fleet size,
 * itself <= DEFAULT_FANOUT_MAX). NEVER auto-attaches — a fleet has no single
 * terminal to take over; prints a summary table and the per-session attach
 * hints, mirroring the LOCAL `h2a run --count` contract. Reconcile/cleanup
 * of dead members reuses the existing `h2a ls`/`jobs` reconciliation against
 * `listRemoteSessions` (a dead Pod simply drops off the live list). Returns the
 * created (id,name) pairs; throws only on a setup error before fan-out.
 */
async function startRemoteFanout(
  remote: string,
  profileName: string,
  members: ReadonlyArray<RemoteFanoutMember>,
  spec: {
    target: ProfileOpts["target"];
    startupArgs: readonly string[];
    credentials?: Readonly<Record<string, string>>;
    llmGateway?: boolean;
  },
): Promise<void> {
  const target = spec.target ?? getDefaultTarget();
  // Bound the creation burst by the fleet size (already <= the fan-out cap).
  const results = await mapWithConcurrency(
    members,
    members.length,
    async (member) => {
      // Each member gets its OWN workspace → its OWN subPath on the shared RWX
      // volume (server assigns the workspaceId). This is the single-session
      // wiring repeated N times, never a shared tree.
      const ws = await createWorkspace(remote, {
        displayName: member.workspaceName,
      });
      const session = await createRemoteSession(remote, {
        profile: profileName,
        target,
        workspaceId: ws.id,
        displayName: member.name,
        ...(spec.startupArgs.length > 0
          ? { startupArgs: spec.startupArgs }
          : {}),
        ...(spec.credentials ? { credentials: spec.credentials } : {}),
        ...(spec.llmGateway === true ? { llmGateway: true } : {}),
      });
      recordLane({ id: session.id, cwd: null, scope: process.cwd() });
      return { name: member.name, sessionId: session.id, workspaceId: ws.id };
    },
  );
  const ok = results.flatMap((r) =>
    r.status === "fulfilled" ? [r.value] : [],
  );
  const failed = members.filter((_m, i) => results[i]!.status === "rejected");
  // Summary table (reuses the same aligned plain-text style as `jobs ls`).
  const rows = results.map((r, i) => {
    const member = members[i]!;
    if (r.status === "fulfilled") {
      return [
        member.name,
        r.value.sessionId,
        r.value.workspaceId,
        "created",
      ].join("\t");
    }
    return [
      member.name,
      "-",
      "-",
      `FAILED: ${(r.reason as Error).message}`,
    ].join("\t");
  });
  process.stdout.write(
    `NAME\tSESSION\tWORKSPACE\tSTATUS\n${rows.join("\n")}\n`,
  );
  process.stderr.write(
    `[h2a] ${ok.length}/${members.length} remote ${profileName} sessions created on ${remote} (shared RWX, subPath per session)\n`,
  );
  if (ok.length > 0) {
    process.stderr.write(
      `[h2a] attach one with: h2a attach <session>   (list: h2a ls)\n`,
    );
  }
  if (failed.length > 0) {
    process.stderr.write(
      `[h2a] ${failed.length} session(s) failed to create — re-run --count for the shortfall, or check the control-plane\n`,
    );
    process.exitCode = 1;
  }
}

function extractResumeConvId(
  explicitResume: unknown,
  commandArgs: ReadonlyArray<string>,
): string | undefined {
  if (typeof explicitResume === "string" && explicitResume.trim().length > 0) {
    return explicitResume.trim();
  }
  for (let i = 0; i < commandArgs.length; i++) {
    const arg = commandArgs[i];
    if (arg === "--resume" && typeof commandArgs[i + 1] === "string") {
      return commandArgs[i + 1]!.trim();
    }
    if (typeof arg === "string" && arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (value.length > 0) return value;
    }
  }
  return undefined;
}

function prepareClaudeResumeRestore(
  toolOrProfile: string | undefined,
  explicitResume: unknown,
  commandArgs: ReadonlyArray<string>,
  cwd: string,
  suppressScheduleBanner = false,
): boolean {
  const isResumeInvocation =
    (explicitResume !== undefined && explicitResume !== false) ||
    commandArgs.some(
      (arg) => arg === "--resume" || arg === "-r" || arg.startsWith("--resume="),
    );
  const shouldEmitScheduleBanner = isResumeInvocation && !suppressScheduleBanner;
  const normalized = toolOrProfile?.trim().toLowerCase();
  if (normalized !== "claude" && normalized !== "claude-code") {
    if (shouldEmitScheduleBanner) {
      emitResumeScheduleNotices();
    }
    return true;
  }
  const convId = extractResumeConvId(explicitResume, commandArgs);
  if (!convId) {
    if (shouldEmitScheduleBanner) {
      emitResumeScheduleNotices();
    }
    return true;
  }
  try {
    const outcome = ensureClaudeSessionRestoredForResume({ convId, cwd });
    emitResumeArchiveNotices(outcome, process.stderr, {
      suppressScheduleBanner: !shouldEmitScheduleBanner,
    });
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`h2a resume: archive auto-restore failed for ${convId}: ${msg}\n`);
    if (shouldEmitScheduleBanner) {
      emitResumeScheduleNotices();
    }
    process.exitCode = error instanceof SessionArchiveError ? error.exitCode : 2;
    return false;
  }
}

async function runProfile(
  profileName: string,
  opts: ProfileOpts,
  commandArgs: readonly string[] = [],
): Promise<void> {
  assertWorkPath(process.cwd());
  // WP6 — validate --count up front (a malformed value must fail loudly, not
  // silently fall through to a single session).
  if (opts.count !== undefined) {
    if (!Number.isInteger(opts.count) || opts.count < 1) {
      throw new Error("--count must be a whole number >= 1");
    }
    if (opts.count > 1 && !opts.remote) {
      throw new Error(
        "--count > 1 is a REMOTE fan-out — it needs a configured remote (use `h2a run --count` for LOCAL tmux fan-out)",
      );
    }
  }
  if (opts.remote) {
    await ensureConnected(opts.remote);
    let credentials: Readonly<Record<string, string>> | undefined;
    if (opts.auth !== false && isCliProfile(profileName)) {
      if (opts.authRefresh !== false) {
        const result = await ensureProfileAuthFresh(profileName);
        if (result.checked) {
          process.stderr.write(`[h2a] auth status ok: ${result.command}\n`);
        }
      }
      const bundle = await collectProfileAuth(profileName);
      assertRequiredAuthBundle(profileName, bundle);
      if (Object.keys(bundle).length > 0) credentials = bundle;
    }
    const resumeArgs =
      opts.resume !== undefined
        ? resumeStartupArgs(profileName, opts.resume)
        : [];
    if (opts.resume !== undefined && resumeArgs.length === 0) {
      throw new Error(
        `profile "${profileName}" has no verified resume argv; start it without -r/--resume`,
      );
    }
    // Remote sessions are direct unless the gateway is explicitly asked for.
    // Only an explicit --gw/--llm-gateway transmits the opt-in; the server
    // ignores a globally configured gateway URL without it.
    let remoteGatewayMode: "auto" | "gateway" | "direct";
    try {
      remoteGatewayMode = gatewayModeFromOptions(opts);
    } catch (error) {
      throw new Error(`[h2a] ${(error as Error).message}.`);
    }
    if (remoteGatewayMode === "gateway" && !profileUsesLlmMeshGateway(profileName)) {
      throw new Error(
        `[h2a] --llm-gateway/--gw is unsupported for ${profileName}; this gateway is Anthropic-compatible and only Claude profiles consume it.`,
      );
    }
    const remoteGatewayChoice =
      remoteGatewayMode === "gateway" ? { llmGateway: true as const } : {};
    const startupArgs = [...resumeArgs, ...commandArgs];

    // WP6 — REMOTE fan-out: --count N spawns N concurrent remote sessions, each
    // on its OWN workspace subPath of the shared RWX volume. count<=1 falls
    // through to the single-session path below unchanged.
    const count = opts.count ?? 1;
    if (count > 1) {
      // A fan-out is N FRESH conversations on N DISTINCT workspaces — resuming
      // one conv into N would corrupt it, --sync seeds ONE cwd into ONE
      // workspace (ambiguous for N), and an explicit --workspace pins ONE
      // subPath (collides for N). Mirror the LOCAL --count guards.
      if (opts.resume !== undefined) {
        throw new Error(
          "--count > 1 cannot combine with -r/--resume (each fanned session is a fresh conversation on its own workspace)",
        );
      }
      if (opts.sync) {
        throw new Error(
          "--count > 1 cannot combine with --sync (one cwd cannot seed N distinct remote workspaces unambiguously)",
        );
      }
      if (opts.workspaceId) {
        throw new Error(
          "--count > 1 cannot reuse a single mapped workspace (each session needs its OWN subPath); run from an unmapped dir or use --no-workspace",
        );
      }
      const base = opts.name ?? basename(process.cwd());
      const members = planRemoteFanout({
        base,
        count,
        max: DEFAULT_FANOUT_MAX,
      });
      await startRemoteFanout(opts.remote, profileName, members, {
        target: opts.target,
        startupArgs,
        ...(credentials ? { credentials } : {}),
        ...remoteGatewayChoice,
      });
      return;
    }

    let archive: Buffer | undefined;
    if (opts.sync) {
      process.stderr.write(
        `[h2a] packing ${process.cwd()} (respecting .gitignore)\n`,
      );
      archive = await buildWorkspaceArchive(process.cwd());
      process.stderr.write(
        `[h2a] workspace archive: ${(archive.byteLength / 1024).toFixed(0)} KiB\n`,
      );
    }
    const session = await createRemoteSession(opts.remote, {
      profile: profileName,
      target: opts.target ?? getDefaultTarget(),
      ...(startupArgs.length > 0 ? { startupArgs } : {}),
      ...(credentials ? { credentials } : {}),
      ...(opts.sync ? { workspaceSync: true } : {}),
      ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      ...(opts.browser ? { metadata: { browser: true } } : {}),
      ...(opts.agentImage ? { agentImage: opts.agentImage } : {}),
      ...remoteGatewayChoice,
    });
    recordLane({ id: session.id, cwd: null, scope: process.cwd() });
    if (archive) {
      await uploadWorkspaceArchive(opts.remote, session.id, archive);
      process.stderr.write(
        `[h2a] uploaded workspace to ${opts.remote}/sessions/${session.id}/workspace\n`,
      );
    }
    if (credentials) {
      process.stderr.write(
        `[h2a] sending ${profileName} creds to ${opts.remote}: ${Object.keys(credentials).join(", ")}\n`,
      );
      process.stderr.write(
        `[h2a] (use --no-auth to start without credentials)\n`,
      );
    }
    const remoteBaseUrl = opts.remote;
    process.stderr.write(
      `[h2a] attached to ${remoteBaseUrl}/sessions/${session.id}\n`,
    );
    const code = await runRemoteAttachInRecoverySubprocess(
      async () => {
        const attachSession = await attach({
          baseUrl: remoteBaseUrl,
          sessionId: session.id,
        });
        await attachSession.finished;
      },
      { baseUrl: remoteBaseUrl, sessionId: session.id },
    );
    if (typeof code === "number" && code !== 0) {
      process.exitCode = code;
    }
    return;
  }
  if (!prepareClaudeResumeRestore(profileName, opts.resume, commandArgs, process.cwd())) {
    return;
  }
  const runExit = await withClientTerminalRecoverySubprocess(async () => {
    const runOptions: import("./run.js").RunOptions = {
      profile: profileName,
      ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(commandArgs.length > 0 ? { startupArgs: commandArgs } : {}),
    };
    const gatewayMode = gatewayModeFromOptions(opts);
    if (gatewayMode === "gateway" && !profileUsesLlmMeshGateway(profileName)) {
      throw new Error(`--llm-gateway/--gw is unsupported for ${profileName}`);
    }
    // Resolve local PTY routing before spawning, just as for managed sessions.
    // Restore the caller's native auth even if acquisition or spawning fails.
    const restoreEnv = replaceAnthropicGatewayEnvironment(process.env, captureAnthropicGatewayEnvironment());
    let result: Awaited<ReturnType<typeof run>>;
    try {
      const proxied = gatewayMode === "gateway" && profileUsesLlmMeshGateway(profileName);
      const startupArgs = proxied ? [...commandArgs, ...D2_MANUAL_ARGS] : undefined;
      if (startupArgs) assertManualLaunch(startupArgs);
      await injectLlmMeshGatewayEnv(gatewayMode, false, undefined, profileName);
      result = await run({ ...runOptions, ...(startupArgs ? { startupArgs } : {}), gatewayMode: gatewayMode === "gateway" ? "gateway" : "direct" });
    } finally {
      restoreEnv();
    }
    process.stderr.write(
      `[h2a] session ${result.sessionId} attach at http://127.0.0.1:${result.port}\r\n`,
    );
    const { exitCode } = await result.exit;
    return exitCode;
  });
  process.exitCode = runExit;
}

async function refreshProfileSession(
  baseUrl: string,
  sessionId: string,
  opts: RefreshOpts,
): Promise<void> {
  const remoteProfile = (await getRemoteSession(baseUrl, sessionId)).session
    .profile;
  const requestedProfile = opts.profile ?? remoteProfile;
  if (
    opts.profile &&
    coerceCliProfileName(opts.profile) !== coerceCliProfileName(remoteProfile)
  ) {
    process.stderr.write(
      `[h2a] warning: --profile ${opts.profile} does not match the session profile ${remoteProfile}; bundling ${opts.profile} credentials anyway\n`,
    );
  }
  const profileName = coerceCliProfileName(requestedProfile);
  if (!profileName) {
    throw new Error(
      `Unknown profile "${requestedProfile}". Known: ${KNOWN_PROFILE_HELP}`,
    );
  }

  let credentials: Readonly<Record<string, string>> | undefined;
  if (opts.auth !== false) {
    if (opts.authRefresh !== false) {
      const result = await ensureProfileAuthFresh(profileName);
      if (result.checked) {
        process.stderr.write(`[h2a] auth status ok: ${result.command}\n`);
      }
    }
    const bundle = await collectProfileAuth(profileName);
    assertRequiredAuthBundle(profileName, bundle);
    if (Object.keys(bundle).length > 0) credentials = bundle;
  }

  if (!credentials || Object.keys(credentials).length === 0) {
    process.stderr.write(
      `[h2a] no credentials to refresh for session ${sessionId} (${profileName})\n`,
    );
    return;
  }

  const response = await refreshRemoteSession(
    baseUrl,
    sessionId,
    credentials,
    fetch,
    opts.name,
  );
  process.stderr.write(
    `[h2a] refresh ${response.accepted ? "accepted" : "rejected"} for ${response.sessionId}` +
      (opts.name ? ` (renamed → ${opts.name})` : "") +
      "\n",
  );
}

async function pushAllProfiles(
  baseUrl: string,
  sessionId: string,
  opts: { authRefresh?: boolean },
): Promise<void> {
  const merged: Record<string, string> = {};
  const sent: string[] = [];
  for (const profile of CLI_PROFILES) {
    if (opts.authRefresh !== false) {
      try {
        await ensureProfileAuthFresh(profile);
      } catch {
        // a profile that fails its preflight is simply skipped in --all mode
        continue;
      }
    }
    const bundle = await collectProfileAuth(profile);
    if (Object.keys(bundle).length === 0) continue;
    Object.assign(merged, bundle);
    sent.push(profile);
  }
  if (sent.length === 0) {
    process.stderr.write(
      `[h2a] no local credentials found for any profile; nothing to push\n`,
    );
    return;
  }
  process.stderr.write(
    `[h2a] sending creds for ${sent.join(", ")} to ${baseUrl}/sessions/${sessionId}: ${Object.keys(merged).join(", ")}\n`,
  );
  const response = await refreshRemoteSession(baseUrl, sessionId, merged);
  process.stderr.write(
    `[h2a] push ${response.accepted ? "accepted" : "rejected"} for ${response.sessionId}\n`,
  );
}

/** Validate `--watch <minutes>`: a whole number of minutes >= 1. */
export function parseWatchMinutes(raw: string): number {
  const minutes = Number(raw);
  if (!Number.isInteger(minutes) || minutes < 1) {
    throw new Error(
      `--watch needs a whole number of minutes >= 1 (got "${raw}")`,
    );
  }
  return minutes;
}

// ---------------------------------------------------------------------------
// Slice 2 — creds SUPERVISOR heartbeat + advisories (additive, zero-risk).
// ---------------------------------------------------------------------------

/** The creds-supervisor heartbeat file under the remote-cli config dir. */
function supervisorHeartbeatPath(): string {
  // Same config dir the rest of remote-cli uses (honors REMOTE_CLI_CONFIG_HOME
  // in tests). Reuses resolveConfigPath's directory.
  return join(resolveConfigPath(), "..", SUPERVISOR_HEARTBEAT_FILE);
}

/** Touch the heartbeat file (best-effort): the `refresh --watch` loop calls it each pass. */
function writeSupervisorHeartbeat(nowMs: number = Date.now()): void {
  try {
    const path = supervisorHeartbeatPath();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `${new Date(nowMs).toISOString()}\n`, "utf8");
  } catch {
    // best-effort: a heartbeat write failure must NEVER break the refresh pass.
  }
}

/** The heartbeat file's mtime in ms, or undefined when absent/unreadable. */
function readSupervisorHeartbeatMtime(): number | undefined {
  try {
    return statSync(supervisorHeartbeatPath()).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * The supervisor-staleness advisory for the LS surfaces. Reads the heartbeat
 * mtime and the configured watch interval (recorded alongside the heartbeat by
 * the watch loop) and asks the pure `supervisorAdvisory`. We only warn when an
 * interval is known (no interval ⇒ the user never started a watcher with a
 * recorded cadence; a MISSING heartbeat still warns). Returns undefined when
 * fresh / unknown-but-present.
 */
function supervisorStalenessAdvisory(
  now: number = Date.now(),
): string | undefined {
  const mtime = readSupervisorHeartbeatMtime();
  const intervalMs = readSupervisorIntervalMs();
  // No heartbeat at all → loud MISSING warning regardless of interval.
  if (mtime === undefined)
    return supervisorAdvisory(undefined, intervalMs ?? 0, now);
  if (intervalMs === undefined) return undefined; // present but cadence unknown
  return supervisorAdvisory(mtime, intervalMs, now);
}

/** Sidecar file recording the watch interval (ms) so `ls` can judge staleness. */
function supervisorIntervalPath(): string {
  return join(resolveConfigPath(), "..", "supervisor-interval-ms");
}

function writeSupervisorIntervalMs(intervalMs: number): void {
  try {
    const path = supervisorIntervalPath();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `${intervalMs}\n`, "utf8");
  } catch {
    // best-effort
  }
}

function readSupervisorIntervalMs(): number | undefined {
  try {
    const n = Number(readFileSync(supervisorIntervalPath(), "utf8").trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detection-only advisory for the LOCAL claude OAuth token expiry. Reads the
 * local `.claude/.credentials.json` and, when the token is expired / within the
 * warn window, returns a loud "run claude locally" message. NO auto-action and
 * NO change to what gets pushed — detection + advisory only (slice 2). Returns
 * undefined when fresh / absent.
 */
function localClaudeExpiryAdvisory(
  now: number = Date.now(),
): string | undefined {
  try {
    const raw = readFileSync(
      join(homedir(), ".claude", ".credentials.json"),
      "utf8",
    );
    return claudeExpiryAdvisory(claudeTokenExpiry(raw, now));
  } catch {
    return undefined; // no local claude creds → nothing to warn about
  }
}

type SoftRefreshAllOutcome = {
  sessionId: string;
  profile: string;
  status: "ok" | "unchanged" | "failed" | "skipped-dead";
  detail?: string;
};

/**
 * Unattended refresh passes (--all / --watch) must not abort on a flaky local
 * `auth status` preflight: the creds file local CLIs keep fresh is pushed
 * as-is, which is strictly better than letting the Pod's tokens expire.
 */
async function preflightOrWarn(profile: CliProfile): Promise<void> {
  try {
    const fresh = await ensureProfileAuthFresh(profile);
    if (fresh.checked) {
      process.stderr.write(`[h2a] auth status ok: ${fresh.command}\n`);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `[h2a] auth preflight failed (${detail.slice(0, 120)}) — pushing current creds anyway\n`,
    );
  }
}

/**
 * Soft-refresh EVERY live remote session (profile carried by each session).
 * Per-session errors don't stop the pass; ends with a recap (ok / unchanged /
 * failed) and returns the failure count. `hashes` carries the previous pass's
 * bundle hashes (sessionId -> sha256) so unchanged creds are a no-op WITHOUT
 * respawning the Pod CLI.
 */
export async function softRefreshAllSessions(
  url: string,
  opts: { authRefresh?: boolean },
  hashes: Map<string, string>,
): Promise<{ failed: number }> {
  // Slice 2: prove the watcher is alive THIS pass (heartbeat) + warn (detection
  // only) when the local claude OAuth token is expiring — both before any work,
  // so even a zero-session pass refreshes the heartbeat and surfaces the warning.
  writeSupervisorHeartbeat();
  const claudeWarn = localClaudeExpiryAdvisory();
  if (claudeWarn) process.stderr.write(`${claudeWarn}\n`);

  const sessions = await listRemoteSessions(url);
  if (sessions.length === 0) {
    process.stderr.write("[h2a] no live remote sessions to refresh\n");
    return { failed: 0 };
  }
  const preflighted = new Set<string>();
  const outcomes: SoftRefreshAllOutcome[] = [];
  for (const s of sessions) {
    const profile = coerceCliProfileName(s.profile);
    if (!profile) {
      outcomes.push({
        sessionId: s.id,
        profile: s.profile,
        status: "failed",
        detail: `unknown profile "${s.profile}"`,
      });
      continue;
    }
    // DEAD-POD GUARD: an Evicted/OOM/completed Pod (phase != Running) can't be
    // exec'd into — every push/probe/reconcile below would log a per-pass error.
    // Check the phase ONCE and SKIP with a single concise advisory. Running Pods
    // proceed exactly as before (one extra cheap `kubectl get pod` per pass).
    const tunnel = getTunnel();
    if (tunnel) {
      const liveness = checkPodLiveness(tunnel, `session-${s.id}`);
      if (!liveness.executable) {
        process.stderr.write(`${deadPodAdvisory(s.id, liveness.phase)}\n`);
        outcomes.push({
          sessionId: s.id,
          profile,
          status: "skipped-dead",
          detail: `pod ${liveness.phase || "gone"}`,
        });
        continue;
      }
    }
    try {
      if (opts.authRefresh !== false && !preflighted.has(profile)) {
        await preflightOrWarn(profile);
        preflighted.add(profile);
      }
      const previous = hashes.get(s.id);
      const result = await softRefreshSession(s.id, profile, {
        skipIfUnchanged: true,
        ...(previous !== undefined ? { previousHash: previous } : {}),
      });
      hashes.set(s.id, result.hash);
      // Slice 2: ADDITIONAL trigger — probe the cheap-to-check tools (gh/npm/
      // docker) in this live Pod; a 401 pushes that tool's creds via the SAME
      // mechanism. Best-effort: never fails the profile refresh outcome.
      try {
        const actions = await probePodCredHealth(s.id);
        for (const a of actions) {
          if (!a.health.ok) {
            process.stderr.write(
              `[h2a]   ${s.id}: ${a.health.reason}${a.pushed ? " — pushed" : ""}\n`,
            );
          }
        }
      } catch (probeError) {
        process.stderr.write(
          `[h2a]   ${s.id}: tool health probe skipped: ${String(probeError).slice(0, 120)}\n`,
        );
      }
      // Slice 3: ADDITIONAL trigger — compare the local desired-state manifest
      // hash with the Pod's recorded sidecar; on drift, re-run the EXISTING
      // buildPodSyncScript (an extra trigger, not a new push). Best-effort.
      try {
        reconcileSessionPlugins(s.id, profile);
      } catch (driftError) {
        process.stderr.write(
          `[h2a]   ${s.id}: plugin drift reconcile skipped: ${String(driftError).slice(0, 120)}\n`,
        );
      }
      outcomes.push({
        sessionId: s.id,
        profile,
        status: result.changed ? "ok" : "unchanged",
      });
    } catch (error) {
      outcomes.push({
        sessionId: s.id,
        profile,
        status: "failed",
        detail: (error instanceof Error ? error.message : String(error)).slice(
          0,
          200,
        ),
      });
    }
  }
  const failed = outcomes.filter((o) => o.status === "failed").length;
  process.stderr.write(
    `[h2a] soft refresh recap — ${outcomes.length} session(s), ${failed} failed:\n`,
  );
  for (const o of outcomes) {
    process.stderr.write(
      `  ${o.sessionId} (${o.profile}) ${o.status}${o.detail ? ` — ${o.detail}` : ""}\n`,
    );
  }
  return { failed };
}

/** One gated soft-refresh pass for a single session (used by --watch <id>). */
async function softRefreshOneGated(
  url: string,
  sessionId: string,
  opts: RefreshOpts,
  hashes: Map<string, string>,
): Promise<{ failed: number }> {
  // Slice 2: heartbeat + claude-expiry detection on every gated pass too.
  writeSupervisorHeartbeat();
  const claudeWarn = localClaudeExpiryAdvisory();
  if (claudeWarn) process.stderr.write(`${claudeWarn}\n`);
  try {
    const profileName =
      opts.profile ?? (await getRemoteSession(url, sessionId)).session.profile;
    const profile = coerceCliProfileName(profileName);
    if (!profile) throw new Error(`Unknown profile "${profileName}"`);
    // DEAD-POD GUARD: skip a non-Running (Evicted/OOM/completed) Pod with a
    // single advisory instead of hammering exec each pass. Running = unchanged.
    const liveTunnel = getTunnel();
    if (liveTunnel) {
      const liveness = checkPodLiveness(liveTunnel, `session-${sessionId}`);
      if (!liveness.executable) {
        process.stderr.write(`${deadPodAdvisory(sessionId, liveness.phase)}\n`);
        return { failed: 0 };
      }
    }
    if (opts.authRefresh !== false) {
      await preflightOrWarn(profile);
    }
    const previous = hashes.get(sessionId);
    const result = await softRefreshSession(sessionId, profile, {
      skipIfUnchanged: true,
      ...(previous !== undefined ? { previousHash: previous } : {}),
    });
    hashes.set(sessionId, result.hash);
    // Slice 2: ADDITIONAL trigger — pod-side 401 probe→push for gh/npm/docker.
    try {
      const actions = await probePodCredHealth(sessionId);
      for (const a of actions) {
        if (!a.health.ok) {
          process.stderr.write(
            `[h2a]   ${sessionId}: ${a.health.reason}${a.pushed ? " — pushed" : ""}\n`,
          );
        }
      }
    } catch (probeError) {
      process.stderr.write(
        `[h2a]   ${sessionId}: tool health probe skipped: ${String(probeError).slice(0, 120)}\n`,
      );
    }
    // Slice 3: ADDITIONAL trigger — plugin/MCP drift reconcile (manifest hash
    // mismatch → re-run the EXISTING buildPodSyncScript). Best-effort.
    try {
      reconcileSessionPlugins(sessionId, profile);
    } catch (driftError) {
      process.stderr.write(
        `[h2a]   ${sessionId}: plugin drift reconcile skipped: ${String(driftError).slice(0, 120)}\n`,
      );
    }
    process.stderr.write(
      `[h2a] ${sessionId} (${profile}) ${result.changed ? "refreshed" : "unchanged"}\n`,
    );
    return { failed: 0 };
  } catch (error) {
    process.stderr.write(
      `[h2a] ${sessionId} refresh failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}\n`,
    );
    return { failed: 1 };
  }
}

/**
 * Foreground refresh loop for `--watch <minutes>`: pass, sleep, repeat. NO
 * daemonization, no pid file — the user runs it in a dedicated tmux window.
 * Each pass is timestamped on stderr; SIGINT (Ctrl-C) stops it cleanly with a
 * message and exit 0. Pass failures are logged and the loop keeps going.
 */
export async function watchRefreshLoop(
  minutes: number,
  pass: () => Promise<{ failed: number }>,
  // injectable so tests never emit a real SIGINT inside the test runner
  signals: {
    on(event: "SIGINT", listener: () => void): unknown;
    removeListener(event: "SIGINT", listener: () => void): unknown;
  } = process,
): Promise<number> {
  let stopped = false;
  let wake: (() => void) | undefined;
  const onSigint = () => {
    stopped = true;
    wake?.();
  };
  signals.on("SIGINT", onSigint);
  try {
    while (!stopped) {
      process.stderr.write(
        `[h2a] refresh pass — ${new Date().toISOString()}\n`,
      );
      try {
        await pass();
      } catch (error) {
        process.stderr.write(
          `[h2a] refresh pass failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}\n`,
        );
      }
      if (stopped) break;
      process.stderr.write(
        `[h2a] next pass in ${minutes} min (Ctrl-C to stop)\n`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, minutes * 60_000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
  } finally {
    signals.removeListener("SIGINT", onSigint);
  }
  process.stderr.write("[h2a] watch stopped (SIGINT)\n");
  return 0;
}

/**
 * P4 — the conductor's FOREGROUND watch loop (NO daemon, NO pid file — run it in
 * a dedicated tmux window, exactly like `watchRefreshLoop` / `h2a bridge
 * --watch`). Each pass is timestamped; SIGINT (Ctrl-C) stops it cleanly with a
 * message and exit 0. A pass failure is logged and the loop keeps going. The
 * `pass` is the conductor pass (reconcile + start `pending` jobs under the cap);
 * `signals` is injectable so tests never emit a real SIGINT.
 */
export async function conductLoop(
  minutes: number,
  pass: () => Promise<{ started: number; finished: number }>,
  signals: {
    on(event: "SIGINT", listener: () => void): unknown;
    removeListener(event: "SIGINT", listener: () => void): unknown;
  } = process,
): Promise<number> {
  let stopped = false;
  let wake: (() => void) | undefined;
  const onSigint = () => {
    stopped = true;
    wake?.();
  };
  signals.on("SIGINT", onSigint);
  try {
    while (!stopped) {
      process.stderr.write(
        `[h2a] conduct pass — ${new Date().toISOString()}\n`,
      );
      try {
        const { started, finished } = await pass();
        process.stderr.write(
          `[h2a] conduct: ${started} started, ${finished} finished this pass\n`,
        );
      } catch (error) {
        process.stderr.write(
          `[h2a] conduct pass failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}\n`,
        );
      }
      if (stopped) break;
      process.stderr.write(
        `[h2a] next conduct pass in ${minutes} min (Ctrl-C to stop)\n`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, minutes * 60_000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
  } finally {
    signals.removeListener("SIGINT", onSigint);
  }
  process.stderr.write("[h2a] conduct stopped (SIGINT)\n");
  return 0;
}

// ---------------------------------------------------------------------------
// P4 — startJob: the EFFECTIVE launch (local tmux / remote Pod) of one job,
// factored out of the `delegate` action so BOTH `delegate` (when a slot is free)
// and the conductor (draining the `pending` queue) launch jobs the same way.
// ---------------------------------------------------------------------------

export type StartJobResult =
  | { started: true; target: "local" | "remote"; detail: string }
  | { started: false; error: string };

/**
 * Launch a job that is enrolled in the registry (typically `pending`): spawn the
 * agent (local detached tmux, or a Pod), advance the registry entry to
 * `running`, mirror it under track (best-effort), and propagate the spawn-depth
 * budget to the child via `REMOTE_DELEGATE_DEPTH`. The launch params are read
 * from the entry's queued-launch fields (tool/task/headless/remoteTarget/
 * originCwd/explicitCwd/depthBudget/trackWp), set at `delegate` time.
 *
 * Never throws: any spawn/registry error is returned as `{started:false}` so the
 * conductor loop keeps going. For remote, the per-job workspace is created here
 * (so a queued remote job doesn't hold a workspace while waiting).
 */
export async function startJob(job: RegistryEntry): Promise<StartJobResult> {
  const task = job.task ?? "";
  const headless = job.headless === true;
  const trackWp = job.trackWp;
  if (job.tool === "vibe") {
    try { assertVibeKeyringSupervised(); }
    catch (error) { return { started: false, error: (error as Error).message }; }
  }
  // Mirror the job under track as soon as it actually starts (best-effort).
  const mirrorNew = () => {
    if (trackWp) {
      runTrackMirror(
        trackItemNewArgs(trackWp, {
          id: job.id,
          ...(job.task !== undefined ? { task: job.task } : {}),
        }),
        job.originCwd ?? process.cwd(),
      );
    }
  };

  // --- REMOTE (P2 path), now also queue-driven. -----------------------------
  if (job.remoteTarget !== undefined) {
    try {
      const url = job.remoteTarget;
      await ensureConnected(url);
      // If originCwd has a workspace marker, reuse that workspace so the pod
      // finds the repo/files already pushed there (e.g. after `remote workspace
      // link + push`). Otherwise create a fresh per-job workspace.
      const originMarker = job.originCwd
        ? readWorkspaceMarker(job.originCwd)
        : undefined;
      const ws = originMarker
        ? { id: originMarker.workspaceId }
        : await createWorkspace(url, { displayName: `job-${job.id}` });
      const remoteArgs = buildRemoteDelegate(
        job.tool,
        task,
        headless,
        job.model,
        job.effort,
      );
      // Bundle local CLI credentials (e.g. ~/.claude/.credentials.json for
      // "claude", ~/.codex/auth.json for "codex") so the pod has them at start.
      // Best-effort: a missing bundle is not fatal — the session starts without
      // credentials (user can `h2a refresh` the job later if needed).
      let jobCredentials: Readonly<Record<string, string>> | undefined;
      if (isCliProfile(remoteArgs.profile)) {
        try {
          const bundle = await collectProfileAuth(remoteArgs.profile);
          if (Object.keys(bundle).length > 0) jobCredentials = bundle;
        } catch {
          // best-effort — don't block job launch on auth errors
        }
      }
      const session = await createRemoteSession(url, {
        profile: remoteArgs.profile,
        target: getDefaultTarget(),
        workspaceId: ws.id,
        displayName: `job-${job.id}`,
        ...(remoteArgs.startupArgs.length > 0
          ? { startupArgs: remoteArgs.startupArgs }
          : {}),
        ...(jobCredentials ? { credentials: jobCredentials } : {}),
      });
      recordLane({ id: job.id, cwd: null, scope: job.originCwd, conductor: job.delegatorInstance ?? job.callbackTo });
      enroll({
        id: job.id,
        tool: job.tool,
        kind: "remote",
        cwd: ws.id,
        source: "remote",
        sessionClass: "background",
        label: job.id,
        remoteId: session.id,
        role: "job",
        jobState: "running",
        ...(job.delegationOrigin !== undefined
          ? { delegationOrigin: job.delegationOrigin }
          : {}),
        ...(job.delegatorInstance !== undefined
          ? { delegatorInstance: job.delegatorInstance }
          : {}),
        ...(job.delegatorTmuxSession !== undefined
          ? { delegatorTmuxSession: job.delegatorTmuxSession }
          : {}),
        // Persist originCwd so reconcile reads result.json under the right dir
        // (H2) regardless of the conductor's cwd.
        ...(job.originCwd !== undefined ? { originCwd: job.originCwd } : {}),
      });
      mirrorNew();
      return {
        started: true,
        target: "remote",
        detail: `${url}/sessions/${session.id} (workspace ${ws.id})`,
      };
    } catch (err) {
      return { started: false, error: (err as Error).message };
    }
  }

  // --- LOCAL (P1 path), now also queue-driven. ------------------------------
  // Honor the job's RECORDED host kind (a pending job enqueued before the
  // native default keeps tmux); jobs without a local kind take the default.
  const jobHostKind: "local-tmux" | "local-native" =
    job.kind === "local-native" || job.kind === "local-tmux"
      ? job.kind
      : resolveSessionHostKind({}) === "native"
        ? "local-native"
        : "local-tmux";
  if (jobHostKind === "local-tmux" && !tmuxAvailable()) {
    return { started: false, error: "tmux is not installed locally" };
  }
  if (jobHostKind === "local-native") {
    const native = nativeHostAvailable();
    if (!native.ok) {
      return {
        started: false,
        error: `the native PTY host is unavailable: ${native.reason} (delegate with --tmux to use tmux)`,
      };
    }
  }
  const originCwd = job.originCwd ?? process.cwd();
  const jobScratchpad = job.jobScratchpad ?? process.env.H2A_SESSION_SCRATCHPAD ?? "";
  let argv: { command: string; args: string[] };
  try {
    argv = buildDelegateArgs(job.tool, task, headless, job.model, job.effort);
  } catch (err) {
    return { started: false, error: (err as Error).message };
  }
  let runCwd: string;
  let isolated: boolean;
  const conductor = job.delegatorInstance ?? job.callbackTo;
  try {
    ({ runCwd, isolated } = resolveJobCwd(originCwd, job.id, {
      scratchpad: jobScratchpad,
      intent: (id, cwd) => journalLaneIntent({ id, cwd, scope: originCwd, conductor }),
      ...(job.explicitCwd !== undefined
        ? { explicitCwd: job.explicitCwd }
        : {}),
    }));
  } catch (err) {
    return { started: false, error: (err as Error).message };
  }
  // An explicit or non-Git cwd stays caller-owned: h2a never attaches to it or removes it.
  const lane = { id: job.id, cwd: runCwd, scope: originCwd, conductor, ownership: isolated ? "managed" as const : "caller" as const };
  recordLane(lane);
  // Pin the shared dependency tree right after the checkout. An unavailable store keeps the private install.
  await attachLaneStore(lane, probeLaneStore);
  try {
    const preflight = checkProfileTrustPreflightSync({ profile: job.tool, cwd: runCwd, ...(conductor ? { actor: { instance: conductor } } : {}) });
    if (preflight) {
      runCwd = preflight.realCwd;
      argv = { ...argv, args: [...argv.args, ...trustPreflightArgs(preflight)] };
    }
  } catch (err) {
    recordLane({ ...lane, close_reason: "precheck-failed" });
    return { started: false, error: err instanceof Error ? err.message : String(err) };
  }

  // Propagate the child's remaining spawn-depth budget through the env so a job
  // that itself runs `h2a delegate` inherits a DECREMENTED budget (depth=0 →
  // refuse). tmux inherits the spawning process's env, so set it around spawn.
  // ALSO stamp REMOTE_JOB_ID (H1): the spawned agent's claude SessionStart/End
  // hooks read it to resolve THIS job (they only get claude's conversation uuid,
  // not the job slug), so an interactive tmux job actually completes.
  const prevDepth = process.env[DEPTH_ENV];
  const prevJobId = process.env[JOB_ID_ENV];
  const prevScratchpad = process.env.H2A_SESSION_SCRATCHPAD;
  const selectedScratchpad = job.jobScratchpad ?? prevScratchpad;
  if (selectedScratchpad) process.env.H2A_SESSION_SCRATCHPAD = selectedScratchpad;
  else delete process.env.H2A_SESSION_SCRATCHPAD;
  process.env[DEPTH_ENV] = childDepthEnvValue(
    job.depthBudget ?? clampDepth(undefined),
  );
  process.env[JOB_ID_ENV] = job.id;
  // Gateway off unless explicitly asked: jobs never acquire the gateway.
  // A legacy llmMesh.enabled=true, a running service, enrolled accounts or a
  // parent env never select gateway routing for immediate or deferred jobs.
  // Strip any stale h2a routing vars so the child starts direct; a user-owned
  // ANTHROPIC_API_KEY survives for native authentication.
  const restoreGatewayEnvironment = replaceAnthropicGatewayEnvironment(
    process.env,
    undefined,
  );
  let tmuxSession: string;
  let workerPid: number | undefined;
  let agentPane: string | undefined;
  try {
    if (headless) {
      const dir = jobDir(originCwd, job.id, jobScratchpad);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const vibePrompt = job.tool === "vibe" ? task : undefined;
      const headlessArgs = job.tool === "vibe" ? argv.args.filter((_, i, a) => a[i] !== "-p" && a[i - 1] !== "-p") : argv.args;
      if (jobHostKind === "local-native") {
        const launched = startNativeHeadlessSession(
          job.tool,
          argv.command,
          runCwd,
          headlessArgs,
          join(dir, "result.json"),
          join(dir, "output.log"),
          job.id,
          vibePrompt,
          false,
          "background",
        );
        tmuxSession = launched.name;
        workerPid = nativeWorkerPid(launched.name);
      } else {
        const launched = startHeadlessSession(
          job.tool,
          argv.command,
          runCwd,
          headlessArgs,
          join(dir, "result.json"),
          join(dir, "output.log"),
          job.id,
          undefined,
          vibePrompt,
          false,
          "background",
        );
        tmuxSession = launched.name;
        agentPane = launched.agentPane;
        workerPid = launched.agentPane
          ? localSessionPanePid(launched.agentPane)
          : undefined;
      }
    } else if (jobHostKind === "local-native") {
      const launched = startNativeSession(
        job.tool,
        argv.command,
        runCwd,
        argv.args,
        job.id,
        { sessionClass: "background" },
      );
      tmuxSession = launched.name;
      workerPid = nativeWorkerPid(launched.name);
      const h2a = getH2aConfig(job.tool);
      startNativeH2aSidecar(tmuxSession, runCwd, h2a.command);
    } else {
      const launched = startLocalSession(
        job.tool,
        argv.command,
        runCwd,
        argv.args,
        job.id,
        undefined,
        { sessionClass: "background", attachedTerminal: true },
      );
      tmuxSession = launched.name;
      agentPane = launched.agentPane;
      workerPid = launched.agentPane
        ? localSessionPanePid(launched.agentPane)
        : undefined;
      const h2a = getH2aConfig();
      startH2aWindow(tmuxSession, runCwd, h2a.command);
    }
  } catch (err) {
    recordLane({ ...lane, close_reason: "launch-failed" });
    return { started: false, error: (err as Error).message };
  } finally {
    restoreGatewayEnvironment();
    if (prevDepth === undefined) delete process.env[DEPTH_ENV];
    else process.env[DEPTH_ENV] = prevDepth;
    if (prevJobId === undefined) delete process.env[JOB_ID_ENV];
    else process.env[JOB_ID_ENV] = prevJobId;
    if (prevScratchpad === undefined) delete process.env.H2A_SESSION_SCRATCHPAD;
    else process.env.H2A_SESSION_SCRATCHPAD = prevScratchpad;
  }

  enroll({
    id: job.id,
    tool: job.tool,
    kind: jobHostKind,
    cwd: runCwd,
    source: "run",
    sessionClass: "background",
    label: job.id,
    tmuxSession,
    ...(workerPid !== undefined ? { pid: workerPid } : {}),
    role: "job",
    jobState: "running",
    // Persist originCwd (H2): result.json/output.log live under originCwd, read
    // by reconcile/status/logs no matter where the conductor runs from.
    originCwd,
    jobScratchpad,
    ...(job.task !== undefined ? { task: job.task } : {}),
    ...(job.callbackTo !== undefined ? { callbackTo: job.callbackTo } : {}),
    ...(job.delegationOrigin !== undefined
      ? { delegationOrigin: job.delegationOrigin }
      : {}),
    ...(job.delegatorInstance !== undefined
      ? { delegatorInstance: job.delegatorInstance }
      : {}),
    ...(job.delegatorTmuxSession !== undefined
      ? { delegatorTmuxSession: job.delegatorTmuxSession }
      : {}),
  });
  // Take the SLOT lease for this session (machine-scoped). From here on the slot
  // is held only as long as something keeps beating it — a session that finishes
  // without dying stops beating and its slot is reported reclaimable after one
  // TTL, instead of the 994 minutes measured on the worst hoarder. Best-effort:
  // a lease hiccup must never break a launch that already happened.
  try {
    acquireSessionLease(job.id, {
      holder: job.delegatorInstance ?? "h2a:startJob",
      workspace: runCwd,
      ...(agentPane !== undefined ? { agentPane } : {}),
    });
  } catch {
    // the store is advisory — the job is running either way
  }
  mirrorNew();
  return {
    started: true,
    target: "local",
    detail: `${runCwd}${isolated ? " [worktree]" : ""}`,
  };
}

/**
 * Open the machine-scoped session-lease store. The clock is injected HERE, at
 * the call site, and never read inside the store: abandonment stays a reader's
 * computation against an instant the caller names.
 */
function sessionLeaseStore(): SessionLeaseStore {
  return new SessionLeaseStore(resolveSessionLeasePath(), {
    now: () => new Date().toISOString(),
  });
}

/**
 * Take the slot lease for a freshly launched session, seeding it with the pane's
 * current process-tree CPU so the FIRST supervising pass already has a baseline
 * to compute a rate against.
 */
export function acquireSessionLease(
  sessionId: string,
  opts: {
    holder: string;
    workspace?: string;
    agentPane?: string;
    worker?: SessionLeaseWorker;
  },
): SessionLease | undefined {
  // CPU baseline and worker identity share one /proc walk at acquire time.
  const observation = opts.agentPane ? paneProcessObservation(opts.agentPane) : undefined;
  const worker = opts.worker ?? observation?.worker;
  return sessionLeaseStore().acquire({
    sessionId,
    holder: opts.holder,
    ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
    ...(observation?.cpuMs !== undefined ? { cpuMs: observation.cpuMs } : {}),
    ...(worker !== undefined ? { worker } : {}),
  });
}

/** What one supervising pass over the session leases did. */
export type SessionLeaseSupervision = {
  beaten: string[];
  observed: string[];
  released: string[];
  /** Sessions whose pane could not be read — NOT beaten, and not judged dead. */
  unreadable: string[];
  proposals: ReturnType<typeof reclaimProposals>;
};

/**
 * One supervising pass: for every recorded lease, decide from the REGISTRY what
 * to do, then — for sessions still running — probe the pane's process tree and
 * beat only what is actually working. Everything else merely records its CPU
 * reading, so the abandonment clock keeps running.
 *
 * This pass NEVER kills, never sends a key, and never frees a slot on its own.
 * Its only output beyond the store is a list of PROPOSALS.
 */
export function superviseSessionLeases(
  sessions: ReadonlyArray<RegistryEntry>,
  now: string = new Date().toISOString(),
): SessionLeaseSupervision {
  const store = sessionLeaseStore();
  const result: SessionLeaseSupervision = {
    beaten: [],
    observed: [],
    released: [],
    unreadable: [],
    proposals: [],
  };
  const procView = readFleetProcView();
  // R3: prior-boot corpses are reaped silently before any proposal pass.
  store.reapDeadBootLeases(procView);
  const leases = store.readAll();
  const byId = new Map(leases.map((lease) => [lease.sessionId, lease]));
  for (const step of planLeaseSupervision(leases, sessions)) {
    const lease = byId.get(step.sessionId);
    if (lease === undefined) continue;
    try {
      if (step.action === "release") {
        store.release({ sessionId: lease.sessionId, token: lease.token });
        result.released.push(lease.sessionId);
        continue;
      }
      if (step.action === "leave") continue;
      const pane = step.tmuxSession ? resolveAgentPane(step.tmuxSession) : undefined;
      let currentLease = lease;
      // R1 lazy migration: old leases remain alive until this pass can resolve
      // their worker. Resolve from the pass-wide snapshot, never by spawning a
      // /proc walk for every lease.
      if (currentLease.worker === undefined && pane !== undefined) {
        const worker = paneWorkerAttributionFromView(pane, procView);
        if (worker !== undefined) {
          currentLease = store.populateWorker({
            sessionId: currentLease.sessionId,
            token: currentLease.token,
            worker,
          });
        }
      }
      if (!isSessionLeaseAlive(currentLease, procView, now)) {
        result.unreadable.push(currentLease.sessionId);
        continue;
      }
      const cpuMsNow = pane ? paneTreeCpuMs(pane) : undefined;
      const decision = decideSessionBeat({ lease: currentLease, cpuMsNow, now });
      if (decision.action === "beat" && cpuMsNow !== undefined) {
        store.heartbeat({ sessionId: currentLease.sessionId, token: currentLease.token, cpuMs: cpuMsNow });
        result.beaten.push(currentLease.sessionId);
      } else if (decision.action === "observe" && cpuMsNow !== undefined) {
        store.observe({ sessionId: currentLease.sessionId, token: currentLease.token, cpuMs: cpuMsNow });
        result.observed.push(currentLease.sessionId);
      } else {
        result.unreadable.push(currentLease.sessionId);
      }
    } catch {
      // a rejected write (raced re-acquisition, torn store) must not stop the pass
    }
  }
  result.proposals = reclaimProposals(store.readAll(), now, procView);
  return result;
}

/** Relaunch one managed session while its lease carries the bounded protection. */
export function relaunchSessionWithLease(input: {
  sessionId: string;
  tmuxSession: string;
  command: string;
  resolvingBoundMs?: number;
  mode?: PaneGuardMode;
  profile?: string;
}): boolean {
  const store = sessionLeaseStore();
  const lease = store.forSession(input.sessionId);
  const relaunchOpts =
    input.mode !== undefined || input.profile !== undefined
      ? {
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.profile !== undefined ? { profile: input.profile } : {}),
        }
      : undefined;
  if (lease === undefined) {
    return relaunchOpts
      ? relaunchInSession(input.tmuxSession, input.command, relaunchOpts)
      : relaunchInSession(input.tmuxSession, input.command);
  }
  const pane = resolveAgentPane(input.tmuxSession);
  const outcome = store.relaunch({
    sessionId: lease.sessionId,
    token: lease.token,
    ...(input.resolvingBoundMs !== undefined
      ? { resolvingBoundMs: input.resolvingBoundMs }
      : {}),
    act: () =>
      relaunchOpts
        ? relaunchInSession(input.tmuxSession, input.command, relaunchOpts)
        : relaunchInSession(input.tmuxSession, input.command),
    resolveWorker: () => (pane ? paneWorkerAttribution(pane) : undefined),
  });
  return outcome.succeeded;
}

/** One on-demand fleet-wide read-back audit; it never runs from rendering. */
export function auditLiveSessionLeases(
  sessions: ReadonlyArray<RegistryEntry> = listJobs(),
  now: string = new Date().toISOString(),
): SessionLeaseFleetAudit & { reaped: string[]; liveLeaseCount: number; procView: ProcView } {
  const store = sessionLeaseStore();
  const leases = store.readAll();
  const procView = readFleetProcView();
  const report = auditSessionLeaseFleet(
    sessions.map((session) => ({
      sessionId: session.id,
      ...(session.tmuxSession !== undefined ? { tmuxSession: session.tmuxSession } : {}),
      ...(session.jobState !== undefined ? { jobState: session.jobState } : {}),
    })),
    leases,
    listH2aStatusSurfaces(),
    procView,
    now,
  );
  const liveLeaseCount = countLiveSessionLeases(leases, procView, now);
  const reaped = store.reapDeadBootLeases(procView);
  return { ...report, reaped, liveLeaseCount, procView };
}

/** Human-readable duration for lease reporting ("41m", "2h13m"). */
function formatIdle(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * Reliability slice 1 — RESUME a throttled HEADLESS LOCAL job. Relaunch the SAME
 * job in the SAME `runCwd` it already ran in (its recorded `cwd` — NOT a fresh
 * worktree, so it continues the prior conversation in place) with the tool's
 * CONTINUE flag (`claude -p --continue` / `codex exec resume --last`, via the
 * safe argv `buildThrottleResumeArgs` — never `bash -lc` concat), redirecting to
 * the SAME result.json/output.log, then transition `throttled → running`. The
 * throttle bookkeeping is PRESERVED so a re-throttle bumps `attempts` (the cap is
 * enforced in reconcile). Never throws — a spawn error is returned as
 * `{started:false}` so the conductor keeps going.
 *
 * SCOPE: headless local only. Interactive resume (send-keys) and remote resume
 * (control-plane) are phase 2 — see the TODOs at the call site.
 */
export function resumeThrottledJob(job: RegistryEntry): StartJobResult {
  if (!isManagedLocalKind(job.kind) || job.headless !== true) {
    return {
      started: false,
      error: "throttle-resume is headless-local only (phase 1)",
    };
  }
  if (job.kind === "local-tmux" && !tmuxAvailable()) {
    return { started: false, error: "tmux is not installed locally" };
  }
  if (job.kind === "local-native") {
    const native = nativeHostAvailable();
    if (!native.ok) {
      return {
        started: false,
        error: `the native PTY host is unavailable: ${native.reason}`,
      };
    }
  }
  const task = job.task ?? "";
  const originCwd = job.originCwd ?? process.cwd();
  // The job's recorded `cwd` IS the runCwd it ran in (the worktree, or the
  // explicit/origin dir). Resume in the SAME tree — continue, don't re-isolate.
  let runCwd = job.cwd;
  let argv: { command: string; args: string[] };
  try {
    argv = buildThrottleResumeArgs(job.tool, task, job.model, job.effort);
  } catch (err) {
    return { started: false, error: (err as Error).message };
  }
  try {
    const preflight = checkProfileTrustPreflightSync({ profile: job.tool, cwd: runCwd, ...(job.delegatorInstance ? { actor: { instance: job.delegatorInstance } } : {}) });
    if (preflight) { runCwd = preflight.realCwd; argv = { ...argv, args: [...argv.args, ...trustPreflightArgs(preflight)] }; }
  } catch (err) {
    return { started: false, error: err instanceof Error ? err.message : String(err) };
  }

  // Same env plumbing as startJob (depth budget + REMOTE_JOB_ID). Provider
  // credentials remain owned by the native CLI or by llm-mesh.
  const prevDepth = process.env[DEPTH_ENV];
  const prevJobId = process.env[JOB_ID_ENV];
  const prevScratchpad = process.env.H2A_SESSION_SCRATCHPAD;
  const selectedScratchpad = job.jobScratchpad ?? prevScratchpad;
  if (selectedScratchpad) process.env.H2A_SESSION_SCRATCHPAD = selectedScratchpad;
  else delete process.env.H2A_SESSION_SCRATCHPAD;
  process.env[DEPTH_ENV] = childDepthEnvValue(
    job.depthBudget ?? clampDepth(undefined),
  );
  process.env[JOB_ID_ENV] = job.id;
  let tmuxSession: string;
  let workerPid: number | undefined;
  try {
    const dir = jobDir(originCwd, job.id, job.jobScratchpad);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (job.kind === "local-native") {
      const launched = startNativeHeadlessSession(
        job.tool,
        argv.command,
        runCwd,
        argv.args,
        join(dir, "result.json"),
        join(dir, "output.log"),
        job.id,
        undefined,
        false,
        "background",
      );
      tmuxSession = launched.name;
      workerPid = nativeWorkerPid(launched.name);
    } else {
      const launched = startHeadlessSession(
        job.tool,
        argv.command,
        runCwd,
        argv.args,
        join(dir, "result.json"),
        join(dir, "output.log"),
        job.id,
        undefined,
        undefined,
        false,
        "background",
      );
      tmuxSession = launched.name;
      workerPid = launched.agentPane
        ? localSessionPanePid(launched.agentPane)
        : undefined;
    }
  } catch (err) {
    return { started: false, error: (err as Error).message };
  } finally {
    if (prevDepth === undefined) delete process.env[DEPTH_ENV];
    else process.env[DEPTH_ENV] = prevDepth;
    if (prevJobId === undefined) delete process.env[JOB_ID_ENV];
    else process.env[JOB_ID_ENV] = prevJobId;
    if (prevScratchpad === undefined) delete process.env.H2A_SESSION_SCRATCHPAD;
    else process.env.H2A_SESSION_SCRATCHPAD = prevScratchpad;
  }

  // throttled → running, keeping the throttle bookkeeping (attempts/firstAt) so a
  // re-throttle on the resumed run accumulates toward the cap. Atomic.
  const advanced = advanceJob(job.id, "running");
  if (!advanced) {
    return {
      started: false,
      error: "could not transition throttled → running",
    };
  }
  enroll({
    id: job.id,
    tool: job.tool,
    kind: job.kind,
    cwd: runCwd,
    source: "run",
    sessionClass: "background",
    label: job.id,
    tmuxSession,
    ...(workerPid !== undefined ? { pid: workerPid } : {}),
    role: "job",
    jobState: "running",
    originCwd,
    ...(job.task !== undefined ? { task: job.task } : {}),
    ...(job.callbackTo !== undefined ? { callbackTo: job.callbackTo } : {}),
    ...(job.delegationOrigin !== undefined
      ? { delegationOrigin: job.delegationOrigin }
      : {}),
    ...(job.delegatorInstance !== undefined
      ? { delegatorInstance: job.delegatorInstance }
      : {}),
    ...(job.delegatorTmuxSession !== undefined
      ? { delegatorTmuxSession: job.delegatorTmuxSession }
      : {}),
    ...(job.throttle !== undefined ? { throttle: job.throttle } : {}),
  });
  return { started: true, target: "local", detail: `${runCwd} [resume]` };
}

function getConfiguredRemote(overrideUrl?: string): string {
  const remote = overrideUrl ?? getConfiguredRemoteOptional();
  if (!remote) {
    throw new Error(
      "No remote URL configured. Set one with `h2a config set <url>` (or `h2a install <url>`) or pass --remote/URL explicitly.",
    );
  }
  return remote;
}

function getConfiguredRemoteOptional(): string | undefined {
  try {
    return getDefaultRemote();
  } catch {
    return undefined;
  }
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/**
 * Resolve the tool list to bundle: `--with a,b` overrides the configured
 * default (`h2a config tools …`). Unknown tools are dropped with a warning.
 */
function resolveTools(withOpt?: string): string[] {
  const raw = withOpt
    ? withOpt
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : getDefaultTools();
  const { known, unknown } = partitionTools(raw);
  if (unknown.length > 0) {
    process.stderr.write(
      `[h2a] ignoring unknown tools: ${unknown.join(", ")} (known: ${KNOWN_TOOLS.join(", ")})\n`,
    );
  }
  return known;
}

/** Friendly project name for a session: displayName, else the workspace dir basename, else the id. */
function projectName(s: {
  displayName?: string;
  workspacePath?: string;
  id: string;
}): string {
  const dn = s.displayName?.trim();
  if (dn) return dn;
  if (s.workspacePath) {
    const base = s.workspacePath.replace(/\/+$/, "").split("/").pop();
    if (base) return base;
  }
  return s.id;
}

/** Local CLI binary for a profile (used by `h2a run`). */
const LOCAL_CLI: Readonly<Record<string, string>> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
  antigravity: "agy",
  muse: "muse",
  "muse-code": "muse",
  vibe: "vibe",
  "mistral-vibe": "vibe",
  gemini: "gemini",
  "gemini-cli": "gemini",
  mistral: "mistral",
  mistralcli: "mistral",
  opencode: "opencode",
  shell: "/bin/bash",
};

function localCliCommand(profile: string): string {
  return LOCAL_CLI[profile] ?? profile;
}

// Remote-control bridge name: MODEL_RE shape (agent-launch-args.ts).
const REMOTE_CONTROL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** CLI args to resume a specific conversation, per profile. */
export function localResumeArgs(
  profile: string,
  convId?: string,
  opts: { bare?: boolean; last?: boolean; remoteControlName?: string; manual?: boolean; cwd?: string; forkSession?: boolean } = {},
): string[] {
  if (opts.forkSession) {
    if (localCliCommand(profile) !== "claude") throw new Error("--fork-session requires Claude");
    if (!convId) throw new Error("--fork-session requires a conversation id");
    if (!opts.remoteControlName) throw new Error("--fork-session requires an h2a session name");
    if (opts.bare || opts.manual) throw new Error("--fork-session requires standard direct Claude");
  }
  switch (profile) {
    case "claude":
    case "claude-code": {
      const rcName = opts.remoteControlName;
      if (rcName !== undefined && !REMOTE_CONTROL_NAME_RE.test(rcName)) {
        throw new Error(`unusable --remote-control name "${rcName}" (use 1-128 letters, digits, '.', '_', ':', '/', '-', without a leading '-')`);
      }
      const args = [
        ...(opts.bare ? ["--bare"] : []),
        "--resume",
        ...(convId ? [convId] : []),
        ...(opts.forkSession ? ["--fork-session"] : []),
        ...(rcName !== undefined ? ["--remote-control", rcName] : []),
        ...(opts.manual ? D2_MANUAL_ARGS : []),
      ];
      if (opts.manual) assertManualLaunch(args, opts.cwd);
      return args;
    }
    case "codex":
      return [
        "resume",
        ...(opts.last && !convId ? ["--last"] : []),
        ...(convId ? [convId] : []),
      ];
    case "muse":
    case "muse-code": {
      // Owner rule: no implicit picker/most-recent for muse — an explicit
      // conversation id, or an explicit --last (`muse resume --last`).
      if (!convId && !opts.last) {
        throw new Error("muse resume requires a conversation id (or --last for the most recent session)");
      }
      return [
        "resume",
        ...(opts.last && !convId ? ["--last"] : []),
        ...(convId ? [convId] : []),
      ];
    }
    case "agy":
    case "antigravity": {
      // agy has no selector: a bare `--resume` fails (`flag needs an
      // argument`). Most-recent is `--continue`, only on explicit --last.
      if (convId) return ["--resume", convId];
      if (opts.last) return ["--continue"];
      throw new Error("agy resume requires a conversation id (or --last, which maps to agy --continue)");
    }
    case "vibe":
    case "mistral-vibe": {
      // vibe: explicit id → --resume <id>; explicit --last → -c. Never an
      // implicit bare --resume (picker) or -c (most recent) without --last.
      if (convId) return ["--resume", convId];
      if (opts.last) return ["-c"];
      throw new Error("vibe resume requires a conversation id (or --last, which maps to vibe -c)");
    }
    default:
      return [];
  }
}

export function localStartArgs(
  profile: string,
  opts: { bare?: boolean; manual?: boolean; cwd?: string } = {},
): string[] {
  switch (profile) {
    case "claude":
    case "claude-code": {
      const args = [...(opts.bare ? ["--bare"] : []), ...(opts.manual ? D2_MANUAL_ARGS : [])];
      if (opts.manual) assertManualLaunch(args, opts.cwd);
      return args;
    }
    default:
      return [];
  }
}

function gatewayModeFromOptions(opts: {
  llmGateway?: boolean | undefined;
  gw?: boolean | undefined;
  noLlmGateway?: boolean | undefined;
  noGw?: boolean | undefined;
}): "auto" | "gateway" | "direct" {
  const wantsGateway = opts.llmGateway === true || opts.gw === true;
  const wantsDirect =
    opts.llmGateway === false ||
    opts.gw === false ||
    opts.noLlmGateway === true ||
    opts.noGw === true;
  if (wantsGateway && wantsDirect) {
    throw new Error(
      "pass either --llm-gateway/--gw or --no-llm-gateway/--no-gw, not both",
    );
  }
  if (wantsGateway) return "gateway";
  if (wantsDirect) return "direct";
  return "auto";
}

/**
 * Whether a Claude launch under the llm-mesh gateway should carry `--bare`.
 *
 * `--bare` skips Claude Code onboarding but ALSO strips Claude's native tool
 * surface (hooks / skills / CLAUDE.md / LSP and, over the gateway, tools such as
 * SendMessage / CronCreate / Monitor / AskUserQuestion). It is only meaningful
 * for a Claude profile actually running under the gateway (the env probe below).
 *
 * RETURN-CONDITION (2026-09-18, owner): when the caller expresses no explicit
 * choice, DO NOT force `--bare` — keep the native tools. This default was
 * historically `true`. Flip DEFAULT_CLAUDE_BARE_UNDER_GATEWAY back to `true` (or
 * drop the option entirely) ONLY once the h2a equivalents for the objective
 * loop, SendMessage and AskUserQuestion are implemented AND demonstrated working
 * under the gateway. Until then `--bare` stays an explicit opt-in.
 */
export const DEFAULT_CLAUDE_BARE_UNDER_GATEWAY = false;

export function resolveClaudeBare(
  profile: string,
  explicit?: boolean,
  gatewayActive = Boolean(process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_AUTH_TOKEN),
): boolean {
  if (
    !profileUsesLlmMeshGateway(profile) ||
    !gatewayActive
  ) {
    return false;
  }
  return explicit ?? DEFAULT_CLAUDE_BARE_UNDER_GATEWAY;
}

/**
 * Explicit `--bare` / `--no-bare` choice from the run options, mirroring
 * `gatewayModeFromOptions`. Defensive against commander's `--no-bare` negation
 * (which sets `bare=false`) AND a separately-declared `noBare` flag. Returns
 * `undefined` when the operator expressed no choice (so the default applies).
 */
export function bareChoiceFromOptions(opts: {
  bare?: boolean;
  noBare?: boolean;
}): boolean | undefined {
  const wantsBare = opts.bare === true;
  const wantsNoBare = opts.bare === false || opts.noBare === true;
  if (wantsBare && wantsNoBare) {
    throw new Error("pass either --bare or --no-bare, not both");
  }
  if (wantsBare) return true;
  if (wantsNoBare) return false;
  return undefined;
}

/** Explicit `--remote-control [name]` / `--no-remote-control` choice, mirroring `bareChoiceFromOptions` (commander's --no-X negation sets remoteControl=false): value = that name; absent or bare flag = the session name; off = the flag is never emitted. */
export type RemoteControlChoice = { on: true; name?: string } | { on: false };

export const RESUME_REPLACE_DISABLED_MESSAGE =
  "Resume replacement is disabled for safety. Stop the intended session explicitly, then resume.";

export function remoteControlChoiceFromOptions(opts: {
  remoteControl?: string | boolean;
  noRemoteControl?: boolean;
}): RemoteControlChoice | undefined {
  const wantsOn =
    opts.remoteControl !== undefined && opts.remoteControl !== false;
  const wantsOff = opts.remoteControl === false || opts.noRemoteControl === true;
  if (wantsOn && wantsOff) {
    throw new Error(
      "pass either --remote-control or --no-remote-control, not both",
    );
  }
  if (wantsOff) return { on: false };
  if (!wantsOn) return undefined;
  const name =
    typeof opts.remoteControl === "string" ? opts.remoteControl.trim() : "";
  return name ? { on: true, name } : { on: true };
}

export async function injectLlmMeshGatewayEnv(
  mode: "auto" | "gateway" | "direct" = "auto",
  allowDirectFallback = true,
  clientSessionId?: string,
  profile?: string,
): Promise<string | undefined> {
  if (mode !== "gateway") {
    // Gateway off unless explicitly asked: auto resolves to direct BEFORE any
    // acquire/start. A legacy llmMesh.enabled=true, a running service, enrolled
    // accounts or a parent env never select gateway routing. A user-owned
    // ANTHROPIC_API_KEY is preserved for native authentication.
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    return undefined;
  }
  // A new local CLI session needs its own gateway token so account affinity is
  // keyed by that session's stable identity. The cached token remains useful
  // for callers that do not have a session identity (for example restore).
  let meshEnv = await acquireLlmMeshSessionEnv(undefined, clientSessionId, profile);
  if (!meshEnv) {
    const config = readLlmMeshConfig() ?? {};
    try {
      const result = await startGateway(config, { clientSessionId, ...(profile ? { profile } : {}) });
      meshEnv = {
        ANTHROPIC_BASE_URL: `http://localhost:${result.port}`,
        ANTHROPIC_AUTH_TOKEN: result.gatewayToken,
      };
      process.stderr.write(
        `[h2a] llm-mesh: gateway was stopped; started on ${meshEnv.ANTHROPIC_BASE_URL}\n`,
      );
    } catch (err) {
      if (allowDirectFallback && mode !== "gateway") {
        process.stderr.write(
          `[h2a] llm-mesh: gateway env unavailable (${String(err)}); Claude may ask for login.\n`,
        );
      }
    }
  }
  if (!meshEnv) {
    // A failed or disabled local gateway must not leak a stale H2A bearer into
    // a direct child. A user-owned API key remains untouched.
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    if (mode === "gateway") {
      throw new Error(
        "llm-mesh gateway is required but unavailable; no agent was started. Run `h2a llm-mesh start` or `h2a llm-mesh account enroll codex|cloud-code|muse|claude-code` first",
      );
    }
    if (allowDirectFallback) {
      process.stderr.write(
        "[h2a] llm-mesh: gateway unavailable; continuing with native authentication.\n",
      );
    }
    return undefined;
  }
  const alreadyCurrent =
    process.env.ANTHROPIC_BASE_URL === meshEnv.ANTHROPIC_BASE_URL &&
    process.env.ANTHROPIC_AUTH_TOKEN === meshEnv.ANTHROPIC_AUTH_TOKEN &&
    process.env.ANTHROPIC_API_KEY === undefined;
  // Claude Code treats ANTHROPIC_API_KEY as a user-supplied third-party key
  // and interrupts startup with a confirmation modal. The local gateway uses
  // the documented custom-base-url lane: AUTH_TOKEN only.
  delete process.env.ANTHROPIC_API_KEY;
  for (const [k, v] of Object.entries(meshEnv)) process.env[k] = v;
  if (!alreadyCurrent) {
    process.stderr.write(
      `[h2a] llm-mesh: injecting gateway env (${meshEnv.ANTHROPIC_BASE_URL})\n`,
    );
  }
  return meshEnv.ANTHROPIC_BASE_URL;
}

type PreparedNativeRestart = Readonly<{
  command: string;
  args: readonly string[];
  gatewayEnvironment: Readonly<{
    ANTHROPIC_BASE_URL?: string;
    ANTHROPIC_AUTH_TOKEN?: string;
    ANTHROPIC_API_KEY?: string;
  }>;
}>;

function captureAnthropicGatewayEnvironment(): PreparedNativeRestart["gatewayEnvironment"] {
  return {
    ...(process.env.ANTHROPIC_BASE_URL !== undefined
      ? { ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL }
      : {}),
    ...(process.env.ANTHROPIC_AUTH_TOKEN !== undefined
      ? { ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN }
      : {}),
    ...(process.env.ANTHROPIC_API_KEY !== undefined
      ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }
      : {}),
  };
}

export async function prepareNativeRestart(
  session: NativeRestartCandidate,
  mode: NativeRestartGatewayMode,
): Promise<PreparedNativeRestart> {
  if (mode === "gateway" && !profileUsesLlmMeshGateway(session.profile)) {
    throw new Error("gateway is unsupported for this profile");
  }
  const original = captureAnthropicGatewayEnvironment();
  const originalMax = process.env[MEMORY_MAX_ENV];
  const restore = replaceAnthropicGatewayEnvironment(process.env, original);
  try {
    const effectiveMode = gatewayModeForProfile(session.profile, mode);
    await injectLlmMeshGatewayEnv(
      effectiveMode,
      effectiveMode !== "gateway",
      session.name,
      session.profile,
    );
    const manual = isD2ProxiedClaude(session.profile, effectiveMode);
    const useBare = resolveClaudeBare(session.profile, session.bare);
    // J1 — replay what the launch carried: a verified pin wins over the
    // session name, a verified opt-out emits no flag, and a never-captured row
    // keeps the I0 default (label ?? id). The stamp alone tells "verified
    // absent" from "never recorded", so it alone picks the state.
    const replay = replayLaunchConfig(
      session.launchConfigCapturedAt === undefined
        ? { state: "unknown-legacy", remoteControlName: undefined, memoryMaxBytes: undefined }
        : {
            state:
              (session.remoteControlName ?? null) === null &&
              (session.memoryMaxBytes ?? null) === null
                ? "verified-absent"
                : "verified-present",
            remoteControlName: session.remoteControlName ?? null,
            memoryMaxBytes: session.memoryMaxBytes ?? null,
          },
    );
    // The cap rides the SAME saved/restored perimeter as the gateway env: it is
    // process-wide, and `native-restart` prepares N sessions in one invocation.
    if (replay.state === "verified-present" && replay.env[MEMORY_MAX_ENV] !== undefined) {
      process.env[MEMORY_MAX_ENV] = replay.env[MEMORY_MAX_ENV]!;
    }
    // The name that reaches argv: a verified pin itself, nothing for a verified
    // opt-out, and the I0 default when the row was never captured.
    const remoteControlName: string | undefined =
      replay.state === "config-unknown"
        ? (session.label ?? session.id)
        : replay.state === "verified-absent"
          ? undefined
          : (replay.remoteControlName ?? session.label ?? session.id);
    return {
      command: localCliCommand(session.profile),
      args: session.convId
        ? localResumeArgs(session.profile, session.convId, {
            bare: useBare, manual, cwd: session.cwd,
            ...(remoteControlName !== undefined ? { remoteControlName } : {}),
          })
        : localStartArgs(session.profile, { bare: useBare, manual, cwd: session.cwd }),
      gatewayEnvironment: captureAnthropicGatewayEnvironment(),
    };
  } finally {
    if (originalMax === undefined) delete process.env[MEMORY_MAX_ENV];
    else process.env[MEMORY_MAX_ENV] = originalMax;
    restore();
  }
}

function renderNativeRestartResult(
  result: NativeRestartResult,
  json: boolean,
): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const showTable =
    result.scope === "all" ||
    result.soft === true ||
    result.dryRun === true ||
    result.sessions.some(
      (row) =>
        row.state === "skipped" ||
        row.failure === "host-soft-restart-unsupported",
    );
  if (showTable) {
    process.stdout.write(formatNativeRestartTable(result));
    for (const row of result.sessions) {
      if (row.failure === "host-soft-restart-unsupported") {
        process.stderr.write(
          `[h2a] restart: ${row.id}: ${row.detail ?? "host-soft-restart-unsupported (pass --allow-hard to fall back to a hard restart)"}\n`,
        );
      }
    }
    return;
  }
  for (const row of result.sessions) {
    if (row.state === "completed") {
      if (row.restarted) {
        process.stderr.write(
          `[h2a] restarted native CLI ${row.id} (gateway=${row.gatewayMode})\n`,
        );
      }
      if (row.instructionSubmitted) {
        process.stderr.write(
          `[h2a] submitted MCP relaunch/attach instruction to ${row.id}; MCP health is not yet proven\n`,
        );
      }
      continue;
    }
    if (row.state === "failed") {
      process.stderr.write(
        `[h2a] restart failed for ${row.id} (${row.failure ?? "unknown"})\n`,
      );
    } else {
      process.stderr.write(
        `[h2a] restart did not touch ${row.id} because an earlier session failed\n`,
      );
    }
  }
}

export async function prepareStructuredGateway(
  mode: "auto" | "gateway" | "direct",
  inject: (
    mode: "auto" | "gateway" | "direct",
  ) => Promise<string | undefined> = (selectedMode) =>
    injectLlmMeshGatewayEnv(selectedMode, selectedMode !== "gateway"),
): Promise<string | undefined> {
  const gateway = await inject(mode);
  if (mode === "gateway" && !gateway) {
    throw new Error(
      "llm-mesh gateway is required but unavailable; no agent was started. Run `h2a llm-mesh start` or `h2a llm-mesh account enroll codex|cloud-code|muse|claude-code` first",
    );
  }
  return gateway;
}

export interface RestoreLlmMeshPreparationContext {
  readonly runtimeEnabled: boolean;
  readonly config: {
    readonly port?: number | undefined;
  } | null;
  readonly gatewayPid: number | null;
  readonly injectGateway: (
    mode: "auto" | "gateway" | "direct",
  ) => Promise<string | undefined>;
}

export async function prepareLlmMeshForRestore(
  opts: {
    dryRun?: boolean;
    mode?: "auto" | "gateway" | "direct";
  } = {},
  context: RestoreLlmMeshPreparationContext = {
    runtimeEnabled: getLlmMeshRuntimeConfig().enabled,
    config: readLlmMeshConfig(),
    gatewayPid: readGatewayPid() ?? null,
    injectGateway: (mode) =>
      injectLlmMeshGatewayEnv(mode, mode !== "gateway"),
  },
): Promise<void> {
  const mode = opts.mode ?? "auto";
  // Global enablement is not restore consent. Pinned sessions request --gw
  // individually through their launch command; only --gw prewarms globally.
  if (mode !== "gateway") return;
  const config = context.config ?? {};
  const port = config.port ?? 3002;
  const pid = context.gatewayPid;
  if (opts.dryRun) {
    process.stderr.write(
      pid
        ? `[h2a] llm-mesh: restore config enabled; gateway running (pid ${pid}, port ${port})\n`
        : `[h2a] llm-mesh: restore config enabled; gateway would be started on port ${port}\n`,
    );
    return;
  }
  const gateway = await prepareStructuredGateway(mode, context.injectGateway);
  if (gateway) {
    process.stderr.write(
      `[h2a] llm-mesh: restore context active (${gateway})\n`,
    );
  }
}

function registryEntriesForLocalTmuxTarget(
  target: string,
  local: LocalSession | undefined,
  // No default read: the caller owns the registry READ STATE (F2).
  entries: readonly RegistryEntry[],
): RegistryEntry[] {
  const parsedTarget = parseManagedSessionName(target);
  const canonicalSlug = local?.slug ?? parsedTarget?.slug ?? target;
  const tmuxSession = local?.name ?? target;
  const candidates = local
    ? [local.name]
    : parsedTarget
      ? [target]
      : managedSessionCandidates(canonicalSlug);
  return entries.filter((e) => {
    if (e.kind !== "local-tmux") return false;
    // Full managed names are exact targets; never reinterpret one as an id
    // or label that happens to share a prefix-shaped string.
    if (parsedTarget) {
      return (
        e.tmuxSession === tmuxSession ||
        (e.tmuxSession === undefined && e.id === canonicalSlug)
      );
    }
    return (
      e.id === target ||
      e.id === canonicalSlug ||
      e.label === target ||
      e.label === canonicalSlug ||
      e.tmuxSession === tmuxSession ||
      (e.tmuxSession !== undefined && candidates.includes(e.tmuxSession))
    );
  });
}

export function registryEntryForResumeTarget(
  target: string,
  local: LocalSession | undefined,
  // No default read: resume performs ONE registry read and hands the same
  // snapshot to this lookup AND the host resolver — an unknown read refuses
  // upstream instead of flattening into "no entry" here (F1/F2).
  entries: readonly RegistryEntry[],
  evidence: LegacySessionEvidence = legacySessionEvidence(
    homedir(),
    local === undefined ? listLocalSessions() : [local],
  ),
): RegistryEntry | undefined {
  const matches = [
    ...registryEntriesForLocalTmuxTarget(target, local, entries),
    // A persisted kind:"local-native" session has no tmux-side identity, so
    // the (deliberately tmux-scoped) filter above can never return it. This
    // second leg resolves it by its own persisted identity — without it,
    // resume falls through to the default-host path and a recorded native
    // session would be re-created on tmux. The host is then chosen from
    // entry.kind (never liveness) further down the resume verb.
    ...registryEntriesForNativeTarget(target, entries),
  ].filter((e) => {
    // Resume is a human-facing operation, not a promotion path. Share the
    // durable class test with restore so legacy human rows remain resumable,
    // while delegated jobs and explicit background launches stay excluded.
    if (e.role !== undefined) return false;
    return isHumanFacingSession(e, evidence);
  });
  const ids = new Set(matches.map((e) => e.id));
  if (ids.size !== 1) return undefined;
  return matches
    .slice()
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0];
}

type ManagedLocalTargetResolution =
  | { kind: "found"; name: string; local?: LocalSession }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "missing" }
  /** The LOCAL state could not be proven (registry unreadable / probe
   * failure): never "missing" — falling through to a remote homonym on an
   * unknown would aim the act at the wrong session (F2, fail closed). */
  | { kind: "unknown"; reason: string };

/**
 * Resolve tmux first, then the durable registry, without allowing a bare slug
 * that names both prefix generations to fall through to a remote session.
 */
function resolveManagedLocalTarget(
  target: string,
): ManagedLocalTargetResolution {
  // CONJUNCTION RULE (F2): "no local session" may only be concluded when
  // local absence is POSITIVELY known EVERYWHERE — the tmux inventory read
  // succeeded and has no session, the registry read succeeded and has no
  // row, and the native probe positively answered dead. ONE unknown
  // anywhere poisons the conjunction: the result is "unknown", never
  // "missing" (a destructive caller must refuse, not fall through).
  const tmuxView = listLocalSessionsWithDiagnostics();
  if (!tmuxView.known) {
    return {
      kind: "unknown",
      reason: `tmux inventory unavailable${tmuxView.reason ? ` (${tmuxView.reason})` : ""}`,
    };
  }
  const live = resolveLocalSession(target, tmuxView.sessions);
  if (live.kind === "found") {
    return { kind: "found", name: live.session.name, local: live.session };
  }
  if (live.kind === "ambiguous") {
    return {
      kind: "ambiguous",
      names: live.sessions.map((session) => session.name).sort(),
    };
  }
  const registryRead = loadRegistry();
  if (registryRead.state === "unknown") {
    // The durable record cannot be read: a local session may exist behind
    // this name — transported as "unknown", never flattened to "missing".
    return {
      kind: "unknown",
      reason: `registry read failed: ${registryRead.reason}`,
    };
  }
  const registered = resolveLocalTmuxSessionForName(
    target,
    registryRead.entries,
  );
  if (registered.kind === "found") {
    return { kind: "found", name: registered.name };
  }
  if (registered.kind === "ambiguous") {
    return { kind: "ambiguous", names: [...registered.names].sort() };
  }
  // Self-healing for native sessions: the native HOST is the terminal's
  // source of truth (the tmux-server twin). A registry row lost to a
  // pre-native h2a write (old validators drop kind:"local-native" rows on
  // rewrite) must not strand a live session, so probe the host directly.
  // The probe is 3-state: a FAILED probe is "unknown" (a live native
  // session cannot be ruled out), never a fall-through to "missing".
  for (const candidate of [target, localSessionName(slugify(target))]) {
    const alive = nativeSessionLiveness(candidate);
    if (alive === true) {
      return { kind: "found", name: candidate };
    }
    if (alive === "unknown") {
      return {
        kind: "unknown",
        reason: `native host probe failed for ${candidate}`,
      };
    }
  }
  return { kind: "missing" };
}

export type ResolveStopTargetMetadataOptions = Readonly<{
  resolution: {
    readonly state: "recorded" | "discovered";
    readonly kind: "local-native" | "local-tmux";
    readonly name: string;
  };
  first: string;
  targetSlug: string;
  localPath?: string;
  entries: readonly RegistryEntry[];
  home?: string;
  env?: NodeJS.ProcessEnv;
  probes?: Readonly<{
    reconcile?: (entries: readonly RegistryEntry[]) => { readonly resolvedSid: ReadonlyMap<string, string> };
    nativeSessionPid?: (name: string) => Promise<number | undefined>;
    listTmuxPanes?: (env: NodeJS.ProcessEnv) => Promise<TmuxPaneProbeResult>;
    listProcProcesses?: () => readonly ProcProcessInfo[] | undefined;
    listClaudeSessions?: (home: string, env: NodeJS.ProcessEnv) => readonly ClaudeSessionRecord[];
    readProcCwd?: (pid: number) => string | undefined;
    readFdLinks?: (pid: number) => readonly string[];
    readStartTime?: (pid: number) => number | undefined;
    listStoreFiles?: (roots: readonly string[]) => readonly PaneStoreFile[];
    bootTimeMs?: number | undefined;
  }>;
}>;

export type ResolvedStopTargetMetadata = Readonly<{
  matchedRow?: RegistryEntry;
  convId?: string;
  cwd?: string;
}>;

function readBootTimeMsForStop(): number | undefined {
  try {
    const raw = readFileSync("/proc/uptime", "utf8");
    const uptimeSec = Number.parseFloat(raw.split(/\s+/)[0] ?? "");
    if (!Number.isFinite(uptimeSec) || uptimeSec < 0) return undefined;
    return Date.now() - uptimeSec * 1000;
  } catch {
    return undefined;
  }
}

function defaultReadProcCwd(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const target = readlinkSync(`/proc/${pid}/cwd`);
    return target.length > 0 ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the active target row, live `convId`, and real `cwd` for `h2a stop`
 * BEFORE recording the durable `stopped-by-owner` intent and BEFORE signalling
 * (`ARCH.md §1 L3.1`).
 *
 * - Filters active rows strictly by `e.kind === resolution.kind && e.endedAt === undefined`
 *   so an old ended homonym with another `convId` can never hijack the stop.
 * - Preserves `localTarget.local?.path` for discovered sessions instead of falling
 *   back to `homedir()`.
 * - When a `run` row lacks `convId` or a session was discovered outside the
 *   registry, resolves the active `convId` via `reconcileRunConvIds`,
 *   `~/.claude/sessions/*.json`, `/proc` argv descendants, tmux pane start
 *   commands, and active PID-linked hook rows.
 */
export async function resolveStopTargetMetadata(
  opts: ResolveStopTargetMetadataOptions,
): Promise<ResolvedStopTargetMetadata> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const probes = opts.probes ?? {};

  const matchedRow = selectActiveStopRow(opts.entries, opts.resolution, opts.targetSlug);
  let convId: string | undefined =
    matchedRow && isExactConversationId(matchedRow.convId, matchedRow.label)
      ? matchedRow.convId
      : undefined;
  let cwd: string | undefined = matchedRow?.cwd ?? opts.localPath;

  if (convId === undefined && matchedRow !== undefined && matchedRow.source === "run") {
    try {
      const reconciled = (
        probes.reconcile ??
        ((rows: readonly RegistryEntry[]) =>
          reconcileRunConvIds(rows, (entryCwd, cid) =>
            readConversationCustomTitle(home, entryCwd, cid),
          ))
      )(opts.entries);
      const resolved = reconciled.resolvedSid.get(matchedRow.id);
      if (isExactConversationId(resolved, matchedRow.label)) {
        convId = resolved;
      }
    } catch {
      // Best-effort reconciliation; live process probes follow below.
    }
  }

  const checkNonClaudeLive = isNonClaudePaneTool(matchedRow?.tool);
  if (convId === undefined || cwd === undefined || checkNonClaudeLive) {
    const rootPids = new Set<number>();
    const paneStartCommands: string[] = [];
    if (matchedRow?.pid !== undefined && Number.isSafeInteger(matchedRow.pid) && matchedRow.pid > 1) {
      rootPids.add(matchedRow.pid);
    }

    if (opts.resolution.kind === "local-native") {
      try {
        const pid = await (
          probes.nativeSessionPid ??
          (async (name: string) => {
            const probe = await nativeSessionStateAsync(name);
            return probe.state === "found" && probe.session.status !== "exited"
              ? probe.session.pid
              : undefined;
          })
        )(opts.resolution.name);
        if (pid !== undefined && Number.isSafeInteger(pid) && pid > 1) {
          rootPids.add(pid);
        }
      } catch {
        // Best-effort native PID lookup.
      }
    } else if (opts.resolution.kind === "local-tmux") {
      try {
        const tmuxResult = await (probes.listTmuxPanes ?? defaultListTmuxPanes)(env);
        if (tmuxResult.known) {
          for (const pane of tmuxResult.panes) {
            if (pane.sessionName !== opts.resolution.name) continue;
            if (pane.panePid !== undefined && Number.isSafeInteger(pane.panePid) && pane.panePid > 1) {
              rootPids.add(pane.panePid);
            }
            if (cwd === undefined && pane.panePath) {
              cwd = pane.panePath;
            }
            if (pane.paneStartCommand) {
              paneStartCommands.push(pane.paneStartCommand);
            }
          }
        }
      } catch {
        // Best-effort tmux pane lookup.
      }
    }

    const procList =
      probes.listProcProcesses !== undefined
        ? probes.listProcProcesses()
        : defaultListProcProcesses();
    const procByPid = new Map<number, ProcProcessInfo>();
    const childrenByPpid = new Map<number, number[]>();
    if (procList !== undefined) {
      for (const proc of procList) {
        if (proc.state === "Z" || proc.state === "X") continue;
        procByPid.set(proc.pid, proc);
        const list = childrenByPpid.get(proc.ppid);
        if (list) list.push(proc.pid);
        else childrenByPpid.set(proc.ppid, [proc.pid]);
      }
    }

    const sessionPids = new Set<number>();
    const queue = [...rootPids];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (sessionPids.has(cur)) continue;
      sessionPids.add(cur);
      const children = childrenByPpid.get(cur);
      if (children) {
        for (const child of children) {
          if (!sessionPids.has(child)) queue.push(child);
        }
      }
    }

    const readCwd = probes.readProcCwd ?? defaultReadProcCwd;
    const bootTimeMs =
      probes.bootTimeMs !== undefined ? probes.bootTimeMs : readBootTimeMsForStop();
    const PID_REUSE_DRIFT_MS = 12 * 3600 * 1000;
    const CLOCK_TICKS_PER_SECOND = 100;

    if (sessionPids.size > 0) {
      // Source 1: `~/.claude/sessions/*.json` matched by exact session PID ancestry.
      const claudeSessions = (probes.listClaudeSessions ?? defaultListClaudeSessions)(home, env);
      const matchingClaude = claudeSessions
        .filter((rec) => {
          if (!sessionPids.has(rec.pid)) return false;
          if (procList !== undefined) {
            const proc = procByPid.get(rec.pid);
            if (proc === undefined) return false;
            if (proc.argv.length > 0 && !isClaudeProcessArgv(proc.argv)) return false;
            if (
              rec.startedAt !== undefined &&
              bootTimeMs !== undefined &&
              proc.startTimeTicks !== undefined
            ) {
              const procStartMs = bootTimeMs + (proc.startTimeTicks / CLOCK_TICKS_PER_SECOND) * 1000;
              if (Math.abs(procStartMs - rec.startedAt) > PID_REUSE_DRIFT_MS) return false;
            }
          }
          return true;
        })
        .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      if (matchingClaude.length > 0) {
        const best = matchingClaude[0]!;
        if (convId === undefined && best.sessionId.length > 0) {
          convId = best.sessionId;
        }
        if (cwd === undefined && best.cwd) {
          cwd = best.cwd;
        }
      }

      // Source 1b: non-Claude CLIs bound strictly to this pane's PID tree (overrides stale convId on /new).
      if (checkNonClaudeLive && matchedRow) {
        const paneConv = resolvePaneConvId({
          tool: matchedRow.tool,
          rootPids: sessionPids,
          ...(cwd !== undefined ? { cwd } : {}),
          home,
          env,
          ...(procList !== undefined ? { procs: procList } : {}),
          readCwd,
          ...(probes.readFdLinks !== undefined ? { readFdLinks: probes.readFdLinks } : {}),
          ...(probes.readStartTime !== undefined ? { readStartTime: probes.readStartTime } : {}),
          ...(probes.listStoreFiles !== undefined ? { listStoreFiles: probes.listStoreFiles } : {}),
          ...(bootTimeMs !== undefined ? { bootTimeMs } : {}),
        });
        if (paneConv.state === "found") convId = paneConv.convId;
      }

      // Source 2: `/proc` argv of Claude processes inside this session tree.
      if (convId === undefined) {
        for (const pid of sessionPids) {
          const proc = procByPid.get(pid);
          if (!proc || !isClaudeProcessArgv(proc.argv)) continue;
          const extracted = extractResumedConvIdFromArgv(proc.argv);
          if (extracted !== undefined) {
            convId = extracted;
            if (cwd === undefined) cwd = readCwd(pid);
            break;
          }
        }
      }
    }

    // Source 3: tmux pane start command (for `local-tmux`).
    if (convId === undefined) {
      for (const cmd of paneStartCommands) {
        const ids = extractConvIdsFromCommandString(cmd);
        if (ids.length > 0) {
          convId = ids[0];
          break;
        }
      }
    }

    // Source 4: active `local` hook rows with PID inside this session tree.
    if (convId === undefined && sessionPids.size > 0) {
      for (const e of opts.entries) {
        if (
          e.endedAt === undefined &&
          e.pid !== undefined &&
          sessionPids.has(e.pid) &&
          isExactConversationId(e.convId, e.label)
        ) {
          convId = e.convId;
          if (cwd === undefined && e.cwd) cwd = e.cwd;
          break;
        }
      }
    }

    // Source 5: real working directory from `/proc/<pid>/cwd` (prefer Claude process, then roots).
    if (cwd === undefined && sessionPids.size > 0) {
      for (const pid of sessionPids) {
        const proc = procByPid.get(pid);
        if (proc && isClaudeProcessArgv(proc.argv)) {
          const found = readCwd(pid);
          if (found !== undefined) {
            cwd = found;
            break;
          }
        }
      }
      if (cwd === undefined) {
        for (const pid of rootPids) {
          const found = readCwd(pid);
          if (found !== undefined) {
            cwd = found;
            break;
          }
        }
      }
    }
  }

  return {
    ...(matchedRow !== undefined ? { matchedRow } : {}),
    ...(convId !== undefined ? { convId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function reportAmbiguousLocalTarget(
  target: string,
  action: "attach" | "stop" | "resume" | "jobs attach" | "jobs logs",
  names: readonly string[],
): void {
  const choices = [...new Set(names)].sort();
  process.stderr.write(
    `[h2a] local session "${target}" is ambiguous; use an exact managed tmux name:\n` +
      choices.map((name) => `  h2a ${action} ${name}`).join("\n") +
      "\n",
  );
}

async function confirmReplace(slug: string): Promise<boolean> {
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) {
    return false;
  }
  const { createInterface: createPromisesInterface } =
    await import("node:readline/promises");
  const rl = createPromisesInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(`Type "replace ${slug}" to continue: `);
    return answer.trim() === `replace ${slug}`;
  } finally {
    rl.close();
  }
}

async function confirmRelaunchAll(): Promise<boolean> {
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) {
    return false;
  }
  const { createInterface: createPromisesInterface } =
    await import("node:readline/promises");
  const rl = createPromisesInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question('Type "RELAUNCH" to force-restart every listed session: ');
    return answer.trim() === "RELAUNCH";
  } finally {
    rl.close();
  }
}

function resolveUrlAndSessionId(
  first: string,
  second: string | undefined,
): { url: string; sessionId: string } {
  if (second !== undefined) {
    return { url: getConfiguredRemote(first), sessionId: second };
  }
  if (looksLikeUrl(first)) {
    throw new Error(
      `Missing session id. Usage: h2a <command> [url] <sessionId> (received URL "${first}" without session id).`,
    );
  }
  return { url: getConfiguredRemote(), sessionId: first };
}

function setAndReportDefaultRemote(url: string): void {
  const configured = setDefaultRemote(url);
  ensureManagedTmuxProfile(getTmuxProfileConfig().profile);
  process.stderr.write(`[h2a] default remote set to ${configured}\n`);
}

// Root commander error boundary (DEC-119): commander never prints its own
// error text. `outputError` is a no-op so the commander-built message (which
// echoes argv, possibly multi-line) is dropped; `exitOverride` writes a
// static message chosen ONLY from `err.code` — never `err.message`, never
// user-typed text. Registered on the ROOT program before any `.command()`
// so the whole tree inherits it via `copyInheritedSettings`.
function staticCommanderErrorForCode(code: string): string {
  switch (code) {
    case "commander.unknownOption":
      return "error: unknown option\n";
    case "commander.unknownCommand":
      return "error: unknown command\n";
    case "commander.excessArguments":
      return "error: too many arguments\n";
    case "commander.missingArgument":
      return "error: missing required argument\n";
    case "commander.optionMissingArgument":
      return "error: option argument missing\n";
    case "commander.missingMandatoryOptionValue":
      return "error: required option not specified\n";
    case "commander.conflictingOption":
      return "error: conflicting option\n";
    case "commander.invalidArgument":
      return "error: invalid argument\n";
    default:
      return "error: command error\n";
  }
}

function isCommanderNonErrorCode(code: string): boolean {
  return (
    code === "commander.help" ||
    code === "commander.helpDisplayed" ||
    code === "commander.version" ||
    code === "commander.executeSubCommandAsync"
  );
}

export type SeatConductorHook = (input: {
  readonly phase: "preflight" | "seat";
  readonly root: string;
  readonly profile: string;
  readonly cwd: string;
  readonly workspace?: string;
  readonly launched?: { readonly slug?: string; readonly pid?: number; readonly workerPid?: number };
  readonly launchStartedAtMs?: number;
}) => Promise<unknown>;

export async function main(argv: ReadonlyArray<string>, authorizeVibe?: VibeDelegationCheck, seatConductor?: SeatConductorHook): Promise<number> {
  if (argv[2] === "run" && (argv.includes("muse") || argv.includes("muse-code")) && museIsolationOverride(argv.slice(3))) {
    const error = "Muse isolation settings are owned by the h2a supervisor";
    process.stderr.write(`[h2a] ${MUSE_SANDBOX_VIOLATION}: ${error}\n`);
    if (argv.includes("--json")) process.stdout.write(`${JSON.stringify({
      kind: "h2a.run.failure", version: 1, state: "not-started",
      code: MUSE_SANDBOX_VIOLATION, error, retrySafe: false,
    })}\n`);
    return 2;
  }
  // Passive fatal-path witness on the real entry path (see
  // installCliWitnessOnce): observes via uncaughtExceptionMonitor, so the
  // default crash/exit behavior is unchanged.
  installCliWitnessOnce();
  // ②b — auto-migrate the config home remote-cli/ -> h2a/ on first run (backup +
  // compat symlink). Best-effort: never let it break a command. Runs once
  // (idempotent) before any config/registry read.
  try {
    const m = argv[2] === "jobs" && argv[3] === "lanes" ? { migrated: false, reason: "" } : migrateConfigHomeIfNeeded(Date.now());
    if (m.migrated) process.stderr.write(`[h2a] config home ${m.reason}\n`);
  } catch {
    /* legacy fallback keeps everything working */
  }

  if (
    shouldShowProfileMenu(
      argv,
      process.stdin.isTTY === true && process.stdout.isTTY === true,
    )
  ) {
    const profile = await promptProfileMenu(
      process.stdin,
      process.stderr,
      process.cwd(),
    );
    if (!profile) {
      process.stderr.write("[h2a] no profile selected\n");
      return 1;
    }
    return main([
      argv[0] ?? "node",
      argv[1] ?? "h2a",
      "run",
      profile,
      process.cwd(),
    ]);
  }

  const program = new Command();
  program
    .name("h2a")
    // The previous wording ("Wrap a local agent CLI … and expose its session for
    // h2a attach.") described h2a before the consolidation: it named only the
    // session-wrapper role and taught nothing about track, harness, focus or the
    // h2a protocol. See docs/TRANSITION.md § 1. Deliberately NOT claimed here:
    // that h2a is a native agent.
    //
    // An earlier version of this comment justified that omission by calling the
    // change "owner-approved but unshipped", citing an unpublished internal
    // study. Review was right to strike it: there is no reachable warrant for
    // the approval — no committed decision record, and the study is on no git
    // ref — so the claim could not be checked by anyone reading this file. An
    // uncheckable appeal to the owner's approval is the same defect as an
    // uncheckable citation to a study. The omission needs no warrant anyway:
    // h2a is not a native agent today, which is a fact about this binary.
    .description(
      "The unified sentropic CLI and core: start and return to agent work sessions " +
        "(local tmux or cluster), coordinate agents over the h2a protocol, and read " +
        "or record the work — one entry point for the surfaces that used to live in " +
        "the separate remote and track CLIs. The heavy session runtime loads on " +
        "demand. h2a runs and coordinates agents; it is not itself an agent.",
    )
    .version("0.0.0");

  // Root error boundary (DEC-119): commander never prints its own error
  // text. `outputError` is a no-op (commander message dropped);
  // `exitOverride` writes the static per-code message. Registered here —
  // before any `.command()` — so the whole tree inherits it through
  // `copyInheritedSettings`.
  program.configureOutput({
    writeErr: (str) => {
      process.stderr.write(str);
    },
    outputError: () => {},
  });
  program.showHelpAfterError(false);
  program.showSuggestionAfterError(false);
  program.exitOverride((err) => {
    if (isCommanderNonErrorCode(err.code)) throw err;
    process.stderr.write(staticCommanderErrorForCode(err.code));
    throw err;
  });

  const identityCommand = program
    .command("identity")
    .description("Inspect identity bindings or unlock a token-fenced identity lock");

  // Operator break delegates to the core CLI's hidden `__operator-break`
  // plumbing (same `h2a`-binary spawn pattern as central-mcp): this package
  // must not import `@sentropic/h2a`, and the relay keeps stdio/exit codes
  // byte-for-byte identical where core is installed.
  const operatorBreak = (lockPath: string, token: string, assertDead: boolean): void => {
    operatorBreakToCore(lockPath, token, assertDead, (code) => { process.exitCode = code; });
  };

  identityCommand
    .command("unlock")
    .description("Break identity/.lock by expected token through SUCC; refuse live holders; never kill a PID")
    .option("--root <path>", "h2a store root (default: H2A_ROOT or ~/h2a-workspace/.h2a)")
    .requiredOption("--token <token>", "expected LOCK token; legacy uses legacy- + SHA-256 of exact file bytes")
    .option("--assert-dead", "explicitly assert an undecidable holder has stopped; cannot override a live verdict")
    .action(async (opts: { root?: string; token: string; assertDead?: boolean }) => {
      const root = opts.root ?? process.env.H2A_ROOT ?? defaultLocalH2aRoot();
      await operatorBreak(join(root, "identity", ".lock"), opts.token, opts.assertDead === true);
    });

  program
    .command("lock")
    .description("Recover a succession lock by expected token; never kill a PID")
    .command("break")
    .description("Retire the expected LOCK through SUCC, without acquiring or republishing it")
    .requiredOption("--path <path>", "exact succession LOCK path")
    .requiredOption("--token <token>", "expected LOCK token (including synthetic legacy tokens)")
    .option("--assert-dead", "explicitly assert an undecidable holder has stopped; live holders are refused")
    .action(async (opts: { path: string; token: string; assertDead?: boolean }) => {
      await operatorBreak(opts.path, opts.token, opts.assertDead === true);
    });

  identityCommand
    .command("cull")
    .description("Emit a fail-closed DEF binding analysis packet (dry-run only)")
    .option("--dry-run", "read DEF/PIN and emit only an external proof packet (default)")
    .option("--execute", "refuse destructive execution; no bypass exists")
    .option("--root <path>", "DEF h2a root (default: H2A_ROOT or ~/h2a-workspace/.h2a)")
    .option("--output <path>", "new external directory for the proof packet")
    .action(async (opts: { dryRun?: boolean; execute?: boolean; root?: string; output?: string }) => {
      let cull: typeof import("./identity-cull/cull.js");
      try {
        cull = await import("./identity-cull/cull.js");
      } catch (error) {
        process.stderr.write(`[h2a] identity cull unavailable: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
        return;
      }
      if (opts.execute) {
        const refusal = cull.refuseCullExecution();
        process.stderr.write(`[h2a] identity cull refused: ${refusal.refusalCodes.join(", ")}\n`);
        process.exitCode = 2;
        return;
      }
      const defRoot = opts.root ?? process.env.H2A_ROOT ?? defaultLocalH2aRoot();
      const outputDir = assertWorkPath(opts.output ?? join(scopedTempDir(process.cwd(), "identity-cull"), randomUUID()));
      try {
        const result = cull.runIdentityCullDryRun({
          defRoot,
          pinRoot: join(homedir(), "src", "a2a-cli"),
          outputDir,
          operator: process.env.USER ?? "unknown",
        });
        process.stdout.write(`${JSON.stringify({ mode: "dry-run", packetDir: result.packetDir, componentCount: result.componentCount, cullSetSize: result.cullSetSize, keepReasonHistogram: result.keepReasonHistogram })}\n`);
      } catch (error) {
        process.stderr.write(`[h2a] identity cull dry-run failed: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
    });

  const tmuxCommand = program
    .command("tmux")
    .description("Manage h2a's local tmux naming and status surface");

  tmuxCommand
    .command("migrate-names")
    .description(
      "Plan, apply, or roll back legacy remote-* to h2a-* session names",
    )
    .option("--dry-run", "show the exact rename plan (default)")
    .option("--apply", "rename collision-free sessions and update the registry")
    .option("--rollback", "reverse the journalled migration")
    .action(
      (opts: { dryRun?: boolean; apply?: boolean; rollback?: boolean }) => {
        const selected = [opts.dryRun, opts.apply, opts.rollback].filter(Boolean);
        if (selected.length > 1) {
          process.stderr.write(
            "[h2a] choose exactly one of --dry-run, --apply, or --rollback\n",
          );
          process.exitCode = 2;
          return;
        }
        const mode: TmuxNameMigrationMode = opts.apply
          ? "apply"
          : opts.rollback
            ? "rollback"
            : "dry-run";
        const result = migrateTmuxNames(mode);
        for (const entry of result.entries) {
          process.stdout.write(
            `${entry.tmuxSessionId.padEnd(5)} ${entry.state.padEnd(11)} ${entry.oldName} -> ${entry.newName}` +
              `${entry.registryEntriesUpdated ? `  registry:${entry.registryEntriesUpdated}` : ""}\n`,
          );
        }
        for (const collision of result.collisions) {
          process.stderr.write(
            `[h2a] collision: ${collision.oldName} cannot become ${collision.newName}\n`,
          );
        }
        for (const warning of result.warnings) {
          process.stderr.write(`[h2a] ${warning}\n`);
        }
        process.stderr.write(
          `[h2a] tmux name migration ${mode}: ${result.changed} session(s) changed\n`,
        );
        if (result.collisions.length > 0 || result.warnings.length > 0) {
          process.exitCode = 2;
        }
      },
    );

  const tmuxStatusCommand = tmuxCommand
    .command("status")
    .description("Install or restore the h2a tmux status surface");

  tmuxStatusCommand
    .command("install [session]")
    .option("--all", "install on every currently managed h2a/legacy session")
    .action((session: string | undefined, opts: { all?: boolean }) => {
      const targets = opts.all
        ? listLocalSessions().map((item) => item.name)
        : session
          ? [session]
          : [];
      if (targets.length === 0) {
        process.stderr.write(
          "[h2a] tmux status install requires an exact session or --all\n",
        );
        process.exitCode = 2;
        return;
      }
      let installed = 0;
      for (const target of targets) {
        if (installH2aStatusSurface(target)) installed += 1;
      }
      process.stderr.write(
        `[h2a] installed status surface on ${installed} session(s)\n`,
      );
      if (installed !== targets.length) process.exitCode = 2;
    });

  tmuxStatusCommand
    .command("uninstall [session]")
    .option("--all", "restore captured options on every managed session")
    .action((session: string | undefined, opts: { all?: boolean }) => {
      const targets = opts.all
        ? listLocalSessions().map((item) => item.name)
        : session
          ? [session]
          : [];
      if (targets.length === 0) {
        process.stderr.write(
          "[h2a] tmux status uninstall requires an exact session or --all\n",
        );
        process.exitCode = 2;
        return;
      }
      let restored = 0;
      for (const target of targets) {
        if (uninstallH2aStatusSurface(target)) restored += 1;
      }
      process.stderr.write(
        `[h2a] restored prior status options on ${restored} session(s)\n`,
      );
      if (restored !== targets.length) process.exitCode = 2;
    });

  for (const [profileName, alias] of [
    ["codex", undefined],
    ["claude", "claude-code"],
    ["agy", "antigravity"],
    ["gemini", "gemini-cli"],
    ["mistral", "mistralcli"],
    ["muse", "muse-code"],
    ["vibe", "mistral-vibe"],
    ["opencode", undefined],
    ["shell", undefined],
  ] as const) {
    const cmd = program
      .command(profileName)
      .description(`Run ${profileName} via h2a`)
      .argument("[commandArgs...]", "Arguments passed to the wrapped CLI")
      .option(
        "-r, --resume [convId]",
        "resume the wrapped CLI's last conversation (or a specific one by id) using its native --continue/--resume flag",
      )
      .option(
        "-p, --port <port>",
        "expose the in-process control-plane on this port",
        (value: string) => Number(value),
      )
      .option(
        "--remote <url>",
        "override the control-plane URL (h2a defaults to the configured remote)",
      )
      .option(
        "--local",
        "run the CLI in-process via a local PTY instead of a remote session",
      )
      .option(
        "--sync",
        "seed the remote /workspace with the current directory (honors .gitignore)",
      )
      .option(
        "--no-workspace",
        "ignore the .remote/ mapping and use a throwaway workspace",
      )
      .option(
        "--target <target>",
        "remote session target: k3s, scaleway-kapsule, or gke",
        "k3s",
      )
      .option("--no-auth", "skip bundling local credentials")
      .option(
        "--no-auth-refresh",
        "skip local auth status preflight before bundling credentials",
      )
      .option(
        "--count <n>",
        `fan out N concurrent REMOTE sessions (named <base>-NN), each on its OWN workspace subPath of the shared RWX volume (cap ${DEFAULT_FANOUT_MAX}); never auto-attaches`,
        (value: string) => Number(value),
      )
      .option(
        "--name <label>",
        "base label for the --count fan-out fleet names (default: cwd basename)",
      )
      .option(
        "--browser",
        "add the headful-browser noVNC sidecar (WP7) — enables 2FA / authenticated-site flows from inside the pod",
      )
      .option(
        "--image <ref>",
        "override the session-agent container image (fully-qualified registry ref, e.g. rg.fr-par.scw.cloud/sentropic-geo/geo-acquisition:0.1.0)",
      )
      .option(
        "--llm-gateway",
        "route this remote session through the llm-mesh gateway (explicit opt-in; default is direct)",
      )
      .option("--gw", "alias for --llm-gateway")
      .option("--no-llm-gateway", "run this remote session without llm-mesh gateway env")
      .option("--no-gw", "alias for --no-llm-gateway")
      .action(
        async (commandArgs: string[] | undefined, opts: ProfileCliOpts) => {
          const { remote: remoteOverride, local, workspace, ...rest } = opts;
          if (local) {
            try {
              await runProfile(profileName, { ...rest }, commandArgs ?? []);
            } catch (err) {
              process.stderr.write(`[h2a] ${(err as Error).message}\n`);
              process.exitCode = 1;
            }
            return;
          }
          // WP6 — a fan-out (--count>1) needs N DISTINCT workspaces, so the cwd's
          // single .remote/ mapping must NOT pin every member to one subPath:
          // ignore the marker in that case (each member gets its own workspace).
          const fanout = (rest.count ?? 1) > 1;
          const marker =
            workspace === false || fanout
              ? undefined
              : readWorkspaceMarker(process.cwd());
          const remote = getConfiguredRemote(remoteOverride ?? marker?.remote);
          if (marker) {
            process.stderr.write(
              `[h2a] cwd mapped to ${marker.workspaceId} (reusing workspace)\n`,
            );
          }
          try {
            await runProfile(
              profileName,
              {
                ...rest,
                remote,
                ...(marker ? { workspaceId: marker.workspaceId } : {}),
              },
              commandArgs ?? [],
            );
          } catch (err) {
            process.stderr.write(`[h2a] ${(err as Error).message}\n`);
            process.exitCode = 1;
          }
        },
      );
    if (alias) cmd.alias(alias);
  }

  program
    .command("install <url>")
    .description(
      "Set default remote URL and apply h2a's managed local tmux profile",
    )
    .action((url: string) => {
      setAndReportDefaultRemote(url);
    });

  const workspaceCommand = program
    .command("workspace")
    .description(
      "Map the current project to a persistent remote workspace and sync files",
    );

  workspaceCommand
    .command("link")
    .description(
      "Create a persistent remote workspace and write the .remote/ mapping for the cwd",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option("--name <name>", "display name for the workspace")
    .action(async (opts: { remote?: string; name?: string }) => {
      const cwd = process.cwd();
      const existing = readWorkspaceMarker(cwd);
      if (existing) {
        process.stderr.write(
          `[h2a] ${cwd} already mapped to ${existing.workspaceId} (${existing.remote})\n`,
        );
        return;
      }
      const remote = getConfiguredRemote(opts.remote);
      const ws = await createWorkspace(
        remote,
        opts.name ? { displayName: opts.name } : {},
      );
      writeWorkspaceMarker(cwd, { remote, workspaceId: ws.id });
      process.stderr.write(
        `[h2a] linked ${cwd} -> ${ws.id} (wrote .remote/workspace.json)\n`,
      );
    });

  workspaceCommand
    .command("list [url]")
    .description("List persistent workspaces on a remote control-plane")
    .action(async (url: string | undefined) => {
      const remote = getConfiguredRemote(url);
      const workspaces = await listWorkspaces(remote);
      if (workspaces.length === 0) {
        process.stderr.write("[h2a] no workspaces\n");
        return;
      }
      const rows = workspaces.map((w) =>
        [w.id, w.createdAt, w.displayName ?? ""].join("\t"),
      );
      process.stdout.write(["ID\tCREATED\tDISPLAY", ...rows].join("\n") + "\n");
    });

  workspaceCommand
    .command("status")
    .description("Show the workspace mapping for the current directory")
    .action(() => {
      const marker = readWorkspaceMarker(process.cwd());
      if (!marker) {
        process.stdout.write(
          "[h2a] no workspace mapped for this directory (run `h2a workspace link`)\n",
        );
        return;
      }
      process.stdout.write(`workspace: ${marker.workspaceId}\n`);
      process.stdout.write(`remote: ${marker.remote}\n`);
    });

  const requireMarker = (cwd: string) => {
    const marker = readWorkspaceMarker(cwd);
    if (!marker) {
      throw new Error(
        "No workspace mapped for this directory. Run `h2a workspace link` first.",
      );
    }
    return marker;
  };

  const guardLock = async (
    remote: string,
    workspaceId: string,
    force: boolean,
  ): Promise<void> => {
    const lock = await acquireWorkspaceLock(
      remote,
      workspaceId,
      lockHolderId(),
    );
    if (!lock.acquired) {
      if (!force) {
        throw new Error(
          `Workspace ${workspaceId} is held by ${lock.holder} since ${lock.since}. ` +
            `Coordinate, or pass --force to override the soft lock.`,
        );
      }
      process.stderr.write(
        `[h2a] warning: overriding soft lock held by ${lock.holder} (--force)\n`,
      );
    }
  };

  workspaceCommand
    .command("push")
    .description(
      "Upload the current directory into the mapped workspace's persistent volume (honors .gitignore)",
    )
    .option("--force", "override a soft lock held by another editor")
    .action(async (opts: { force?: boolean }) => {
      const cwd = process.cwd();
      const marker = requireMarker(cwd);
      await guardLock(marker.remote, marker.workspaceId, opts.force ?? false);
      try {
        process.stderr.write(
          `[h2a] packing ${cwd} (respecting .gitignore)\n`,
        );
        const archive = await buildWorkspaceArchive(cwd);
        process.stderr.write(
          `[h2a] archive: ${(archive.byteLength / 1024).toFixed(0)} KiB -> ${marker.workspaceId}\n`,
        );
        // Reuse the --sync path via a throwaway session bound to the workspace:
        // the session-agent extracts the archive into the retained PVC, then the
        // shell exits and the session auto-cleans (the workspace PVC is kept).
        const session = await createRemoteSession(marker.remote, {
          profile: "shell",
          workspaceId: marker.workspaceId,
          workspaceSync: true,
          startupArgs: ["-c", "exit 0"],
        });
        await uploadWorkspaceArchive(marker.remote, session.id, archive);
        const attachCode = await runRemoteAttachInRecoverySubprocess(
          async () => {
            const attached = await attach({
              baseUrl: marker.remote,
              sessionId: session.id,
            });
            await attached.finished;
          },
          { baseUrl: marker.remote, sessionId: session.id },
        );
        if (typeof attachCode === "number" && attachCode !== 0) {
          process.exitCode = attachCode;
          return;
        }
        // The pushed tree is now the shared sync base.
        writeBaseSnapshot(cwd, archive);
        process.stderr.write(
          `[h2a] pushed ${cwd} to ${marker.workspaceId}\n`,
        );
      } finally {
        await releaseWorkspaceLock(marker.remote, marker.workspaceId);
      }
    });

  workspaceCommand
    .command("pull")
    .description(
      "Fetch the mapped workspace and 3-way merge it into the current directory",
    )
    .option("--force", "override a soft lock held by another editor")
    .option(
      "--restore-sessions",
      "also restore CLI conversation state (codex/claude/agy) into your local HOME",
    )
    .option(
      "--on-conflict <mode>",
      "for diverged conversations: backup | keep-local (default: block & report)",
    )
    .action(
      async (opts: {
        force?: boolean;
        restoreSessions?: boolean;
        onConflict?: string;
      }) => {
        const cwd = process.cwd();
        const marker = requireMarker(cwd);
        await guardLock(marker.remote, marker.workspaceId, opts.force ?? false);
        try {
          // Export the live /workspace via a bound session. The session-agent
          // uploads the export on startup (before the shell), so we keep the
          // shell alive, poll for the export, then stop the session explicitly —
          // otherwise the terminal.exited cleanup cascade would drop the export
          // before we could download it.
          const session = await createRemoteSession(marker.remote, {
            profile: "shell",
            workspaceId: marker.workspaceId,
            workspaceExport: true,
            startupArgs: ["-c", "sleep 120"],
          });
          let remoteArchive: Buffer | null = null;
          try {
            for (let attempt = 0; attempt < 60; attempt++) {
              remoteArchive = await downloadWorkspaceExport(
                marker.remote,
                session.id,
              );
              if (remoteArchive) break;
              await new Promise((r) => setTimeout(r, 1000));
            }
          } finally {
            // REMOTE identity from THIS pull's own marker record (F1
            // sorting): the local managed-host resolver has no remote leg —
            // the session id comes from the marker this flow created and is
            // stopped as the flow's own completion step, not re-resolved.
            await stopRemoteSession(marker.remote, session.id, "pull-complete");
          }
          if (!remoteArchive) {
            process.stderr.write(
              `[h2a] nothing to pull (workspace ${marker.workspaceId} produced no export)\n`,
            );
            return;
          }
          const result = mergeWorkspaceArchive({
            cwd,
            remoteArchive,
            baseArchive: readBaseSnapshot(cwd),
          });
          process.stderr.write(
            `[h2a] pull: ${result.tookRemote.length} from remote, ${result.keptLocal.length} kept local, ${result.merged.length} merged\n`,
          );
          if (result.conflicts.length > 0) {
            process.stderr.write(
              `[h2a] ${result.conflicts.length} conflict(s) (left with markers, resolve then re-run):\n`,
            );
            for (const f of result.conflicts) process.stderr.write(`  ${f}\n`);
            process.exitCode = 1;
            return;
          }
          // Clean merge → the remote tree is the new shared base.
          writeBaseSnapshot(cwd, remoteArchive);
          process.stderr.write(
            `[h2a] pulled ${marker.workspaceId} into ${cwd}\n`,
          );

          if (opts.restoreSessions) {
            const onConflict: OnConflict =
              opts.onConflict === "backup"
                ? "backup"
                : opts.onConflict === "keep-local"
                  ? "keep-local"
                  : "block";
            const home = process.env.HOME ?? "";
            let anyConflict = false;
            for (const profile of CLI_PROFILES) {
              const r = restoreSessionsToLocal({
                home,
                profile,
                remoteArchive,
                onConflict,
              });
              const touched =
                r.restored.length + r.backedUp.length + r.conflicts.length;
              if (touched === 0 && r.keptLocal.length === 0) continue;
              process.stderr.write(
                `[h2a] sessions(${profile}): ${r.restored.length} restored, ${r.backedUp.length} backed-up, ${r.keptLocal.length} kept, ${r.conflicts.length} conflict\n`,
              );
              for (const b of r.backedUp)
                process.stderr.write(`    backup ${b}\n`);
              if (r.conflicts.length > 0) {
                anyConflict = true;
                for (const c of r.conflicts)
                  process.stderr.write(`    conflict ${c}\n`);
              }
            }
            if (anyConflict) {
              process.stderr.write(
                `[h2a] diverged conversations left untouched. Re-run with --on-conflict backup (keep both) or keep-local.\n`,
              );
              process.exitCode = 1;
            }
          }
        } finally {
          await releaseWorkspaceLock(marker.remote, marker.workspaceId);
        }
      },
    );

  workspaceCommand
    .command("rm [workspaceId]")
    .description(
      "Delete a workspace (defaults to the cwd's mapped workspace) and its retained volume",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(
      async (workspaceId: string | undefined, opts: { remote?: string }) => {
        const marker = readWorkspaceMarker(process.cwd());
        const remote = getConfiguredRemote(opts.remote ?? marker?.remote);
        const id = workspaceId ?? marker?.workspaceId;
        if (!id) {
          throw new Error(
            "No workspace id given and no .remote/ mapping in this directory.",
          );
        }
        const deleted = await deleteWorkspace(remote, id);
        process.stderr.write(
          deleted
            ? `[h2a] deleted workspace ${id}\n`
            : `[h2a] workspace ${id} not found\n`,
        );
      },
    );

  workspaceCommand
    .command("gc")
    .description(
      "Garbage-collect stale workspace directories on the shared remote volume (dry-run unless --apply)",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--older-than <days>",
      "only directories with no activity for at least <days> days (default 30)",
    )
    .option(
      "--apply",
      "archive each candidate to the volume's .trash/ then delete it (asks for confirmation)",
    )
    .option("--yes", "skip the interactive confirmation (only with --apply)")
    .action(
      async (opts: {
        remote?: string;
        olderThan?: string;
        apply?: boolean;
        yes?: boolean;
      }) => {
        // Self-contained block (dynamic imports) so this command stays ONE
        // contiguous addition to index.ts — no shared import-list edits.
        const { requestWorkspaceGc } = await import("./workspace.js");
        const remote = getConfiguredRemote(opts.remote);
        // The configured remote is usually behind the on-demand tunnel — bring
        // it up like every other remote command does (ls/diff/sync/…).
        await ensureConnected(remote);
        const olderThanDays =
          opts.olderThan !== undefined ? Number(opts.olderThan) : 30;
        if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
          throw new Error("--older-than must be a whole number of days >= 1");
        }

        // ALWAYS show the dry-run first — even with --apply nothing is touched
        // before the candidate list has been printed (and confirmed).
        const dryRun = await requestWorkspaceGc(remote, { olderThanDays });
        if (dryRun.candidates.length === 0) {
          process.stderr.write(
            `[h2a] workspace gc: no candidates older than ${olderThanDays} day(s) — nothing to do\n`,
          );
          return;
        }
        process.stderr.write(
          `[h2a] workspace gc: ${dryRun.candidates.length} candidate(s) older than ${olderThanDays} day(s) (workspaces of known sessions are always kept):\n`,
        );
        process.stdout.write(
          [
            "ID\tSIZE\tLAST-MODIFIED",
            ...dryRun.candidates.map(
              (c) => `${c.id}\t${c.sizeH}\t${c.lastModified}`,
            ),
          ].join("\n") + "\n",
        );
        if (!opts.apply) {
          process.stderr.write(
            "[h2a] dry-run only — nothing was deleted. Re-run with --apply to archive these to the volume's .trash/ and remove them.\n",
          );
          return;
        }

        if (!opts.yes) {
          const { createInterface } = await import("node:readline/promises");
          const rl = createInterface({
            input: process.stdin,
            output: process.stderr,
          });
          const answer = (
            await rl.question(
              `[h2a] archive ${dryRun.candidates.length} director(y/ies) to on-volume .trash/ and DELETE them? [y/N] `,
            )
          )
            .trim()
            .toLowerCase();
          rl.close();
          if (answer !== "y" && answer !== "yes") {
            process.stderr.write("[h2a] aborted — nothing was deleted\n");
            return;
          }
        }

        const report = await requestWorkspaceGc(remote, {
          olderThanDays,
          apply: true,
        });
        // The janitor re-checks keep-list and age at apply time, so the applied
        // set can legitimately be smaller than the dry-run shown above.
        for (const c of report.candidates) {
          process.stderr.write(
            `[h2a] archived ${c.id} (${c.sizeH}) -> ${c.archivedTo ?? ".trash/"} then removed\n`,
          );
        }
        for (const f of report.failed ?? []) {
          process.stderr.write(
            `[h2a] FAILED ${f.id}: ${f.reason} — directory left untouched\n`,
          );
        }
        if ((report.failed ?? []).length > 0) process.exitCode = 1;
        if (report.candidates.length === 0) {
          process.stderr.write(
            "[h2a] nothing collected (candidates became active or protected since the dry-run)\n",
          );
        } else {
          process.stderr.write(
            `[h2a] workspace gc done: ${report.candidates.length} archived+removed (recoverable from the volume's .trash/)\n`,
          );
        }
      },
    );

  // `h2a sentropic` was removed; its verbs live under `h2a cluster` (owner order, 16/12).
  registerRemovedSentropicCommand(program);
  registerClusterCommand(program);

  const authCommand = program
    .command("auth")
    .description(
      "Inspect and manage the local CLI credentials h2a sends to sessions",
    );

  const printAuthStatus = async (
    profile: CliProfile,
    opts: AuthDiagnosticOpts,
  ): Promise<void> => {
    const result = await inspectProfileAuth(profile, {
      ...(opts.authRefresh !== undefined
        ? { authRefresh: opts.authRefresh }
        : {}),
    });
    process.stdout.write(`profile: ${result.profile}\n`);
    process.stdout.write(
      `auth status: ${describeAuthStatus(result.authStatus)}\n`,
    );
    process.stdout.write(`bundled files: ${result.bundledFiles.length}\n`);
    for (const file of result.bundledFiles) {
      process.stdout.write(`- ${file}\n`);
    }
  };

  authCommand
    .command("status [profile]")
    .description(
      "Show local auth status and which credential files would be sent. With --all, report every profile.",
    )
    .option("--all", "report every known CLI profile")
    .option(
      "--no-auth-refresh",
      "skip the local auth status preflight and only inspect bundled files",
    )
    .action(
      async (
        profileName: string | undefined,
        opts: AuthDiagnosticOpts & { all?: boolean },
      ) => {
        if (opts.all) {
          for (const profile of CLI_PROFILES) {
            await printAuthStatus(profile, opts);
            process.stdout.write("\n");
          }
          return;
        }
        if (!profileName) {
          throw new Error(
            "Specify a profile (e.g. `h2a auth status codex`) or pass --all.",
          );
        }
        const profile = coerceCliProfileName(profileName);
        if (!profile) {
          throw new Error(
            `Unknown profile "${profileName}". Known: ${KNOWN_PROFILE_HELP}`,
          );
        }
        await printAuthStatus(profile, opts);
      },
    );

  authCommand
    .command("login <profile>")
    .description(
      "Run the CLI's local login flow (for the not-yet-authenticated case), then show status",
    )
    .action(async (profileName: string) => {
      const profile = coerceCliProfileName(profileName);
      if (!profile) {
        throw new Error(
          `Unknown profile "${profileName}". Known: ${KNOWN_PROFILE_HELP}`,
        );
      }
      const loginCommand = getLoginCommand(profile);
      if (!loginCommand) {
        process.stderr.write(
          `[h2a] ${profile} has no scripted login. Run \`${profile}\` directly and complete its sign-in flow (browser / SSH-mode URL), then \`h2a auth status ${profile}\`.\n`,
        );
        return;
      }
      process.stderr.write(
        `[h2a] running ${loginCommand.command} ${loginCommand.args.join(" ")}\n`,
      );
      const code = await runInteractiveLogin(loginCommand);
      if (code !== 0) {
        process.stderr.write(
          `[h2a] login exited with code ${code}; check the output above.\n`,
        );
        process.exitCode = code;
        return;
      }
      await printAuthStatus(profile, {});
    });

  authCommand
    .command("push <urlOrSessionId> [sessionId]")
    .description(
      "Send local credentials to an existing remote session's Secret (the Pod is restarted). URL optional when a default remote is configured. Profile is auto-detected; --all sends every profile that has local creds.",
    )
    .option(
      "--profile <profile>",
      "override the auto-detected profile (rarely needed)",
    )
    .option("--all", "bundle and send every local profile's credentials")
    .option(
      "--soft",
      "push fresh creds INTO the running Pod + relaunch the CLI in place (no Pod recreate; keeps HOME + conversation; fixes the ~8h token logout)",
    )
    .option(
      "--no-auth-refresh",
      "skip the local auth status preflight before bundling",
    )
    .action(
      async (
        first: string,
        second: string | undefined,
        opts: RefreshOpts & { all?: boolean; soft?: boolean },
      ) => {
        const { url, sessionId } = resolveUrlAndSessionId(first, second);
        if (opts.soft) {
          await ensureConnected(url);
          const profile =
            opts.profile ??
            (await getRemoteSession(url, sessionId)).session.profile;
          const resolved = coerceCliProfileName(profile);
          if (!resolved) throw new Error(`Unknown profile "${profile}"`);
          if (opts.authRefresh !== false) {
            const fresh = await ensureProfileAuthFresh(resolved);
            if (fresh.checked)
              process.stderr.write(
                `[h2a] auth status ok: ${fresh.command}\n`,
              );
          }
          await softRefreshSession(sessionId, resolved);
          return;
        }
        if (opts.all) {
          await pushAllProfiles(url, sessionId, opts);
          return;
        }
        await refreshProfileSession(url, sessionId, opts);
      },
    );

  const checkAction = async (profileName: string, opts: SmokeOpts) => {
    const profile = coerceCliProfileName(profileName);
    if (!profile) {
      throw new Error(
        `Unknown profile "${profileName}". Known: ${KNOWN_PROFILE_HELP}`,
      );
    }
    const remote = getConfiguredRemote(opts.remote);
    const result = await smokeRemoteProfile({
      profile,
      baseUrl: remote,
      target: opts.target ?? getDefaultTarget(),
      timeoutMs: opts.timeout ?? 120_000,
      ...(opts.auth !== undefined ? { auth: opts.auth } : {}),
      ...(opts.authRefresh !== undefined
        ? { authRefresh: opts.authRefresh }
        : {}),
    });
    process.stdout.write(`profile: ${result.profile}\n`);
    process.stdout.write(`session: ${result.sessionId}\n`);
    process.stdout.write(`terminal: ${result.terminalId}\n`);
    process.stdout.write(`shell: ${result.shell}\n`);
    process.stdout.write("stopped: true\n");
  };

  const checkCommand = program
    .command("check <profile>")
    .alias("smoke")
    .description(
      "End-to-end probe: create a remote session for <profile>, wait for the Pod's terminal.opened, then stop it. Exits non-zero on failure.",
    )
    .option(
      "--remote [url]",
      "remote control-plane base URL, for example http://localhost:8080",
    )
    .option(
      "--target <target>",
      "remote session target: k3s, scaleway-kapsule, or gke",
      "k3s",
    )
    .option(
      "--timeout <ms>",
      "milliseconds to wait for terminal.opened",
      (value) => Number(value),
      120_000,
    )
    .option("--no-auth", "skip bundling local credentials")
    .option(
      "--no-auth-refresh",
      "skip local auth status preflight before bundling credentials",
    )
    .action(checkAction);
  void checkCommand;

  const configCommand = program
    .command("config")
    .description("Manage remote endpoint and local tmux profile configuration");

  configCommand
    .command("set <url>")
    .description("Set default remote URL (used when URL is not passed)")
    .action((url: string) => {
      setAndReportDefaultRemote(url);
    });

  configCommand
    .command("token <value>")
    .description(
      "Store the bearer token sent as Authorization on control-plane requests (overridden by $REMOTE_TOKEN)",
    )
    .action((value: string) => {
      setToken(value);
      process.stderr.write("[h2a] stored bearer token\n");
    });

  configCommand
    .command("target <target>")
    .description(
      "Set the default session target label (where the workload runs), e.g. scaleway-kapsule",
    )
    .action((target: string) => {
      setDefaultTarget(target);
      process.stderr.write(`[h2a] default target set to ${target}\n`);
    });

  configCommand
    .command("tools <list>")
    .description(
      `Set the default tool CLIs whose auth is bundled into deported sessions (comma-separated, known: ${KNOWN_TOOLS.join(", ")}; use "none" to clear)`,
    )
    .action((list: string) => {
      const requested =
        list.trim() === "none"
          ? []
          : list
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
      const { known, unknown } = partitionTools(requested);
      if (unknown.length > 0) {
        process.stderr.write(
          `[h2a] unknown tools ignored: ${unknown.join(", ")}\n`,
        );
      }
      setDefaultTools(known);
      process.stderr.write(
        `[h2a] default tools: ${known.length > 0 ? known.join(", ") : "(none)"}\n`,
      );
    });

  configCommand
    .command("tmux-profile <name>")
    .description(
      "Set the marker name for h2a's embedded tmux profile applied to local sessions",
    )
    .action((name: string) => {
      setTmuxProfileConfig({ profile: name });
      const profile = getTmuxProfileConfig().profile;
      ensureManagedTmuxProfile(profile);
      process.stderr.write(`[h2a] tmux profile set to ${profile}\n`);
    });

  configCommand
    .command("clear")
    .description("Clear default remote URL")
    .action(() => {
      clearDefaultRemote();
      process.stderr.write("[h2a] cleared default remote\n");
    });

  configCommand
    .command("show")
    .description(
      "Display configured default remote URL, managed tmux profile, and tunnel",
    )
    .action(() => {
      const remote = getDefaultRemote();
      process.stdout.write(
        remote ? `${remote}\n` : "[h2a] no default remote configured\n",
      );
      process.stdout.write(`target: ${getDefaultTarget()}\n`);
      const tools = getDefaultTools();
      if (tools.length > 0)
        process.stdout.write(`tools: ${tools.join(", ")}\n`);
      process.stdout.write(
        `llm-mesh: ${getLlmMeshRuntimeConfig().enabled ? "enabled" : "disabled"}\n`,
      );
      process.stdout.write(`tmux-profile: ${getTmuxProfileConfig().profile}\n`);
      const tunnel = getTunnel();
      if (tunnel) {
        process.stdout.write(
          `tunnel: kubectl -n ${tunnel.namespace} port-forward svc/${tunnel.service} ${tunnel.localPort}:${tunnel.remotePort}` +
            `${tunnel.kubeconfig ? ` (kubeconfig ${tunnel.kubeconfig})` : ""}\n`,
        );
      }
    });

  configCommand
    .command("tunnel")
    .description(
      "Configure how the CLI reaches the control-plane when there is no public ingress (kubectl port-forward, opened automatically on connect/attach/ls/migrate)",
    )
    .requiredOption(
      "--namespace <ns>",
      "namespace of the control-plane service",
    )
    .requiredOption("--service <svc>", "control-plane Service name")
    .option("--kubeconfig <path>", "kubeconfig path (~ is expanded)")
    .option(
      "--local-port <port>",
      "local port",
      (v: string) => parseInt(v, 10),
      8080,
    )
    .option(
      "--remote-port <port>",
      "service port",
      (v: string) => parseInt(v, 10),
      8080,
    )
    .action(
      (opts: {
        namespace: string;
        service: string;
        kubeconfig?: string;
        localPort: number;
        remotePort: number;
      }) => {
        const tunnel: TunnelConfig = {
          namespace: opts.namespace,
          service: opts.service,
          localPort: opts.localPort,
          remotePort: opts.remotePort,
          ...(opts.kubeconfig ? { kubeconfig: opts.kubeconfig } : {}),
        };
        setTunnel(tunnel);
        process.stderr.write(
          `[h2a] tunnel configured: kubectl -n ${tunnel.namespace} port-forward svc/${tunnel.service} ${tunnel.localPort}:${tunnel.remotePort}\n`,
        );
      },
    );

  // ---------------------------------------------------------------------------
  // connect / disconnect — manage the on-demand tunnel
  // ---------------------------------------------------------------------------

  program
    .command("connect")
    .description(
      "Ensure the control-plane is reachable, opening the configured tunnel if needed",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(async (opts: { remote?: string }) => {
      const url = getConfiguredRemote(opts.remote);
      await ensureConnected(url);
      process.stderr.write(`[h2a] connected: ${url}\n`);
    });

  program
    .command("disconnect")
    .description("Close the managed control-plane tunnel (if any)")
    .action(() => {
      const stopped = stopTunnel();
      process.stderr.write(
        stopped
          ? "[h2a] tunnel closed\n"
          : "[h2a] no managed tunnel was running\n",
      );
    });

  program
    .command("status")
    .description(
      "Unified view: local active CLI sessions + remote sessions (correlated by path, with agent health) + local tool auth",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(async (opts: { remote?: string }) => {
      const now = Date.now();
      const ACTIVE_MS = 10 * 60 * 1000;

      // Remote sessions + health, indexed by workspace path for correlation.
      const url = getConfiguredRemote(opts.remote);
      await ensureConnected(url);
      const remote = await listRemoteSessions(url);
      const health = new Map<string, string>();
      for (const s of remote)
        health.set(s.id, await sessionTerminalHealth(url, s.id));
      const remoteByPath = new Map<string, (typeof remote)[number]>();
      for (const s of remote)
        if (s.workspacePath) remoteByPath.set(s.workspacePath, s);
      const mark = (id: string): string => {
        const h = health.get(id);
        return h === "ready"
          ? "● ready"
          : h === "agent-down"
            ? "○ down"
            : "? unknown";
      };

      // LOCAL sessions (claude conversations), newest first; "●" = active <10min.
      const local = listMigrationCandidates();
      process.stdout.write("LOCAL sessions (claude):\n");
      if (local.length === 0) process.stdout.write("  (none)\n");
      for (const c of local) {
        const r = c.exists ? remoteByPath.get(c.path) : undefined;
        const dot = now - c.lastActivity < ACTIVE_MS ? "●" : "·";
        const tail = r
          ? `→ remote ${r.id} (${mark(r.id)})`
          : c.linked
            ? "(migrated, not live)"
            : "";
        process.stdout.write(
          `  ${dot} ${humanAge(c.lastActivity, now).padStart(4)} ago  ${c.path}${c.isGit ? "" : " [non-git]"}  ${tail}\n`,
        );
      }

      // REMOTE sessions (cluster), with health + mapped path.
      process.stdout.write(`\nREMOTE sessions @ ${url}:\n`);
      if (remote.length === 0) process.stdout.write("  (none)\n");
      for (const s of remote) {
        process.stdout.write(
          `  ${mark(s.id).padEnd(11)} ${projectName(s).padEnd(20)} ${(s.profile ?? "").padEnd(7)} ${s.id}  creds: ${secretsSummary(s.id)}\n`,
        );
      }

      // Local tool auth (what you can bundle into a deported session).
      process.stdout.write(
        "\nLOCAL tool auth (deport with --with / 'config tools'):\n",
      );
      for (const t of detectToolAuth()) {
        process.stdout.write(
          `  ${t.present ? "✓" : "·"} ${t.tool.padEnd(8)} ${t.present ? "authenticated" : `not set up — ${t.loginHint}`}\n`,
        );
      }
    });

  // ---------------------------------------------------------------------------
  // secrets — audit what auth/credentials were transmitted to a session
  // ---------------------------------------------------------------------------

  const secretsCommand = program
    .command("secrets")
    .description("Audit the credentials transmitted to remote sessions");

  secretsCommand
    .command("status [sessionId]")
    .description(
      "Show what auth/credentials each remote session received (live k8s Secret, key names only — values are never shown). Pass a sessionId for per-file detail.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(
      async (sessionId: string | undefined, opts: { remote?: string }) => {
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);

        if (sessionId) {
          const entries = transmittedSecrets(sessionId);
          if (entries === undefined) {
            process.stdout.write(
              `[h2a] cannot read secrets for ${sessionId} (no tunnel configured, or no auth Secret)\n`,
            );
            return;
          }
          process.stdout.write(
            `Secrets transmitted to ${sessionId} (live, names only):\n`,
          );
          if (entries.length === 0) {
            process.stdout.write("  (none)\n");
            return;
          }
          for (const e of entries) {
            process.stdout.write(
              `  ${e.path}${e.tool !== "?" ? `  [${e.tool}]` : ""}${e.broad ? "  ⚠ account-wide cloud credential" : ""}\n`,
            );
          }
          const broad = entries.filter((e) => e.broad).map((e) => e.tool);
          if (broad.length > 0) {
            process.stdout.write(
              `\n⚠ broad cloud credentials sent: ${[...new Set(broad)].join(", ")} — revoke by re-deporting without them (--with) if unintended.\n`,
            );
          }
          return;
        }

        const sessions = await listRemoteSessions(url);
        process.stdout.write(`Transmitted secrets per project @ ${url}:\n`);
        if (sessions.length === 0) {
          process.stdout.write("  (none)\n");
          return;
        }
        for (const s of sessions) {
          process.stdout.write(
            `  ${projectName(s).padEnd(22)} ${secretsSummary(s.id)}   (${s.id})\n`,
          );
        }
        process.stdout.write(
          "\n(⚠ = account-wide cloud cred. Detail: h2a secrets status <sessionId>.)\n",
        );
      },
    );

  // ---------------------------------------------------------------------------
  // diff — is the remote session aligned with the local one?
  // ---------------------------------------------------------------------------

  program
    .command("diff [sessionId]")
    .description(
      "Check whether each remote session is in sync with local — conversation log by default (--session), or git workspace state with --files (metrics/names only — content never transferred)",
    )
    .option("--session", "compare conversation logs (default)")
    .option(
      "--files",
      "compare the git state of the workspace instead: HEAD, branch, modified file names (local cwd vs Pod $WORKSPACE_PATH)",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(
      async (
        sessionId: string | undefined,
        opts: { session?: boolean; files?: boolean; remote?: string },
      ) => {
        if (opts.session && opts.files) {
          process.stderr.write(
            "[h2a] --session and --files are mutually exclusive\n",
          );
          process.exitCode = 1;
          return;
        }
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
        const all = await listRemoteSessions(url);
        const sessions = sessionId
          ? all.filter((s) => s.id === sessionId)
          : all;
        if (sessions.length === 0) {
          process.stdout.write("[h2a] no matching session\n");
          return;
        }
        const icon: Record<string, string> = {
          "in-sync": "✓ in-sync   ",
          "local-ahead": "↑ local-ahead",
          "remote-ahead": "↓ remote-ahead",
          diverged: "⚠ diverged  ",
          missing: "· n/a       ",
        };
        for (const s of sessions) {
          if (!s.workspacePath) {
            process.stdout.write(`  ${projectName(s)}: no workspace path\n`);
            continue;
          }
          if (opts.files) {
            const local = localGitStat(s.workspacePath);
            const remote = remoteGitStat(s.id);
            const ancestry =
              local && remote && local.head !== remote.head
                ? localAncestry(s.workspacePath, local.head, remote.head)
                : "unknown";
            const v = gitAlignment(local, remote, ancestry);
            process.stdout.write(
              `${(icon[v.state] ?? v.state).padEnd(14)} ${projectName(s).padEnd(18)} ${v.detail}\n`,
            );
            continue;
          }
          const local = localConvStat(s.workspacePath);
          const remote = remoteConvStat(s.id, s.workspacePath);
          const v = alignment(local, remote);
          process.stdout.write(
            `${(icon[v.state] ?? v.state).padEnd(14)} ${projectName(s).padEnd(18)} ${v.detail}\n`,
          );
        }
      },
    );

  // ---------------------------------------------------------------------------
  // sync — copy the conversation log between local and the session Pod
  // ---------------------------------------------------------------------------

  program
    .command("sync <sessionId>")
    .description(
      "Copy the conversation log between local and the session Pod (base64 over kubectl exec — content never printed). Guarded: refuses to overwrite the side that is ahead without --force; the overwritten file is backed up as .bak-<epoch> first.",
    )
    .option(
      "--session <direction>",
      "conversation sync direction: pull (Pod → local) or push (local → Pod)",
    )
    .option("--files", "not automated — use git on both sides")
    .option("--force", "override the ahead-guard (a backup is still taken)")
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option("--watch", "repeat the sync on a loop (Ctrl-C to stop)")
    .option(
      "--interval <seconds>",
      "seconds between sync passes in --watch mode (default: 30)",
      (v: string) => Number(v),
    )
    .action(
      async (
        sessionId: string,
        opts: {
          session?: string;
          files?: boolean;
          force?: boolean;
          remote?: string;
          watch?: boolean;
          interval?: number;
        },
      ) => {
        if (opts.files) {
          process.stderr.write(
            "[h2a] files: utilise git (commit/push des deux côtés) — non automatisé\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.session !== "push" && opts.session !== "pull") {
          process.stderr.write(
            "[h2a] usage: h2a sync <sessionId> --session <push|pull>\n",
          );
          process.exitCode = 1;
          return;
        }
        const direction: SyncDirection = opts.session;
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
        const session = (await listRemoteSessions(url)).find(
          (s) => s.id === sessionId,
        );
        if (!session?.workspacePath) {
          process.stderr.write(
            `[h2a] no session ${sessionId} with a workspace path\n`,
          );
          process.exitCode = 1;
          return;
        }
        const workspacePath = session.workspacePath;

        const runOnce = () => {
          const result = syncConversation({
            sessionId,
            workspacePath,
            direction,
            force: opts.force ?? false,
          });
          if (!result.ok) {
            process.stderr.write(`[h2a] refused: ${result.reason}\n`);
            return false;
          }
          if (result.backup) {
            process.stderr.write(`[h2a] backup: ${result.backup}\n`);
          }
          const lines =
            direction === "pull" ? result.lines.remote : result.lines.local;
          const mode = result.incremental ? " [incremental]" : "";
          process.stderr.write(
            `[h2a] ${direction === "pull" ? "pulled" : "pushed"} ${result.convId} (${lines} lines) → ${result.written}${mode}\n`,
          );
          if (direction === "push") {
            process.stderr.write(
              `[h2a] not relaunching the Pod CLI — relance la session pour charger : h2a refresh ${sessionId} --soft\n`,
            );
          }
          return true;
        };

        if (opts.watch) {
          const intervalSec = opts.interval ?? 30;
          process.stderr.write(
            `[h2a] sync --watch: syncing every ${intervalSec}s (Ctrl-C to stop)\n`,
          );
          let stopped = false;
          let wake: (() => void) | undefined;
          const onSigint = () => {
            stopped = true;
            wake?.();
          };
          process.on("SIGINT", onSigint);
          try {
            while (!stopped) {
              process.stderr.write(
                `[h2a] sync pass — ${new Date().toISOString()}\n`,
              );
              try {
                runOnce();
              } catch (err) {
                process.stderr.write(
                  `[h2a] sync pass error: ${(err as Error).message}\n`,
                );
              }
              if (stopped) break;
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, intervalSec * 1000);
                wake = () => {
                  clearTimeout(timer);
                  resolve();
                };
              });
              wake = undefined;
            }
          } finally {
            process.removeListener("SIGINT", onSigint);
          }
          process.stderr.write("[h2a] sync --watch stopped\n");
          return;
        }

        const ok = runOnce();
        if (!ok) process.exitCode = 1;
      },
    );

  // ---------------------------------------------------------------------------
  // sync-status — Phase B3: show the local sync status for the current session
  // ---------------------------------------------------------------------------

  program
    .command("sync-status")
    .description(
      "show sync status for the current session (reads ~/.remote/sync-status/<sessionId>.json)",
    )
    .option("--json", "output raw JSON")
    .option(
      "--session <id>",
      "session id (defaults to .remote/workspace.json marker)",
    )
    .action((opts: { json?: boolean; session?: string }) => {
      const marker = readWorkspaceMarker(process.cwd());
      const sessionId = opts.session ?? marker?.workspaceId;
      let status: SyncStatus;
      if (!sessionId) {
        // No session — synthesize a synced/safe-to-close placeholder
        status = {
          state: "synced",
          safeToClose: true,
          updatedAt: new Date().toISOString(),
          conv: emptyMetrics(),
          hot: emptyMetrics(),
          cold: emptyMetrics(),
        };
      } else {
        const persisted = readSyncStatus(sessionId);
        if (!persisted) {
          // No status file yet — unknown state. Default to pending/not-safe
          // (conservative): if even 1 byte of delta hasn't been ack'd, SAFE
          // TO CLOSE would be a false positive. The sync loop writes the file
          // on its first successful round-trip, so this only fires before the
          // first ack.
          status = {
            state: "pending",
            safeToClose: false,
            updatedAt: new Date().toISOString(),
            conv: emptyMetrics(),
            hot: emptyMetrics(),
            cold: emptyMetrics(),
          };
        } else {
          status = persisted;
        }
      }

      if (opts.json) {
        process.stdout.write(JSON.stringify(status, null, 2) + "\n");
        return;
      }

      // Human-readable output
      const safeLabel = status.safeToClose ? "YES" : "NO";
      const fmtMetrics = (label: string, m: typeof status.conv): string => {
        if (m.pendingCount === 0) return `  ${label.padEnd(6)} synced`;
        const kb = (m.pendingBytes / 1024).toFixed(0);
        return (
          `  ${label.padEnd(6)} ${m.pendingCount === 0 ? "synced" : "pending"}` +
          `  ${m.pendingCount} files / ${kb} KB` +
          (m.oldestPendingAge > 0 ? `  oldest ${m.oldestPendingAge}s` : "") +
          (m.estimatedCatchup > 0 ? `  ETA ${m.estimatedCatchup}s` : "")
        );
      };
      process.stdout.write(`State: ${status.state}\n`);
      process.stdout.write(`Safe to close: ${safeLabel}\n`);
      process.stdout.write(fmtMetrics("Conv:", status.conv) + "\n");
      process.stdout.write(fmtMetrics("Hot:", status.hot) + "\n");
      process.stdout.write(fmtMetrics("Cold:", status.cold) + "\n");
    });

  // ---------------------------------------------------------------------------
  // sync-files — Phase B2 incremental git-based file sync
  // ---------------------------------------------------------------------------

  program
    .command("sync-files")
    .description(
      "Push the current git workspace to the session pod incrementally (git bundle on first push, diff on subsequent). " +
        "Distinct from `h2a sync` which syncs conversations.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--session <id>",
      "session id to sync into (defaults to .remote/workspace.json marker)",
    )
    .option("--dry-run", "show what would be sent without uploading")
    .action(
      async (opts: { remote?: string; session?: string; dryRun?: boolean }) => {
        const cwd = process.cwd();
        const {
          isGitRepo: checkGit,
          getHeadSha,
          buildGitBundle,
          buildIncrementalManifest,
          buildUntrackedTarball,
        } = await import("./workspace-sync-incremental.js");

        if (!checkGit(cwd)) {
          process.stderr.write(
            "[h2a] sync-files: current directory is not a git repo\n",
          );
          process.exitCode = 1;
          return;
        }

        const headSha = getHeadSha(cwd);
        if (!headSha) {
          process.stderr.write(
            "[h2a] sync-files: cannot resolve HEAD — make at least one commit\n",
          );
          process.exitCode = 1;
          return;
        }

        const marker = readWorkspaceMarker(cwd);
        const remote = getConfiguredRemote(opts.remote ?? marker?.remote);
        // Resolve session id: explicit --session, or from marker
        const sessionId = opts.session ?? marker?.workspaceId;
        if (!sessionId) {
          process.stderr.write(
            "[h2a] sync-files: no session id — pass --session or run `h2a workspace link` first\n",
          );
          process.exitCode = 1;
          return;
        }

        await ensureConnected(remote);

        // Query CP for the known base commit.
        const baseRes = await fetch(
          `${remote.replace(/\/$/, "")}/sessions/${sessionId}/workspace/incremental/base`,
          { headers: authHeaders() },
        );
        let baseSha: string | null = null;
        if (baseRes.ok) {
          const baseJson = (await baseRes.json()) as {
            baseSha?: string | null;
          };
          baseSha = baseJson.baseSha ?? null;
        }

        if (opts.dryRun) {
          if (baseSha) {
            process.stderr.write(
              `[h2a] sync-files (dry-run): incremental push HEAD=${headSha} base=${baseSha}\n`,
            );
          } else {
            process.stderr.write(
              `[h2a] sync-files (dry-run): bootstrap push HEAD=${headSha} (no base on CP)\n`,
            );
          }
          return;
        }

        if (!baseSha) {
          // Bootstrap: upload full git bundle.
          process.stderr.write(
            `[h2a] sync-files: bootstrap — building git bundle (HEAD=${headSha})\n`,
          );
          const bundle = buildGitBundle(cwd);
          process.stderr.write(
            `[h2a] sync-files: bundle ${(bundle.byteLength / 1024).toFixed(0)} KiB → ${sessionId}\n`,
          );
          const uploadRes = await fetch(
            `${remote.replace(/\/$/, "")}/sessions/${sessionId}/workspace/incremental/bundle`,
            {
              method: "POST",
              headers: {
                "content-type": "application/octet-stream",
                ...authHeaders(),
              },
              body: bundle as unknown as BodyInit,
            },
          );
          if (!uploadRes.ok) {
            throw new Error(
              `bundle upload failed: ${uploadRes.status} ${uploadRes.statusText}`,
            );
          }
          // Record HEAD as the new base.
          const manifestRes = await fetch(
            `${remote.replace(/\/$/, "")}/sessions/${sessionId}/workspace/incremental`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...authHeaders(),
              },
              body: JSON.stringify({
                base: headSha,
                tracked: "",
                untrackedManifest: [],
                deleted: [],
                renames: [],
                modes: [],
              }),
            },
          );
          if (!manifestRes.ok) {
            throw new Error(
              `manifest record failed: ${manifestRes.status} ${manifestRes.statusText}`,
            );
          }
          process.stderr.write(
            `[h2a] sync-files: bootstrap complete, base=${headSha}\n`,
          );
          const { writeSyncStatus, emptyMetrics: em } =
            await import("./sync-status.js");
          writeSyncStatus(sessionId, {
            state: "synced",
            safeToClose: true,
            updatedAt: new Date().toISOString(),
            conv: em(),
            hot: em(),
            cold: em(),
          });
        } else {
          // Incremental push.
          process.stderr.write(
            `[h2a] sync-files: incremental push base=${baseSha} → HEAD=${headSha}\n`,
          );
          const manifest = buildIncrementalManifest(cwd, baseSha);
          const untrackedPaths = manifest.untrackedManifest.map((e) => e.path);
          const trackedBytes = Buffer.from(
            manifest.tracked,
            "base64",
          ).byteLength;
          process.stderr.write(
            `[h2a] sync-files: tracked diff ${(trackedBytes / 1024).toFixed(1)} KiB, ${untrackedPaths.length} untracked file(s)\n`,
          );

          // Upload manifest.
          const manifestRes = await fetch(
            `${remote.replace(/\/$/, "")}/sessions/${sessionId}/workspace/incremental`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...authHeaders(),
              },
              body: JSON.stringify(manifest),
            },
          );
          if (!manifestRes.ok) {
            throw new Error(
              `manifest upload failed: ${manifestRes.status} ${manifestRes.statusText}`,
            );
          }

          // Upload untracked tarball if any.
          if (untrackedPaths.length > 0) {
            const tarball = buildUntrackedTarball(cwd, untrackedPaths);
            const tarRes = await fetch(
              `${remote.replace(/\/$/, "")}/sessions/${sessionId}/workspace/incremental/untracked`,
              {
                method: "POST",
                headers: {
                  "content-type": "application/gzip",
                  ...authHeaders(),
                },
                body: tarball as unknown as BodyInit,
              },
            );
            if (!tarRes.ok) {
              throw new Error(
                `untracked upload failed: ${tarRes.status} ${tarRes.statusText}`,
              );
            }
          }

          process.stderr.write(
            `[h2a] sync-files: incremental complete, base=${headSha}\n`,
          );
          const { writeSyncStatus: wss, emptyMetrics: em2 } =
            await import("./sync-status.js");
          wss(sessionId, {
            state: "synced",
            safeToClose: true,
            updatedAt: new Date().toISOString(),
            conv: em2(),
            hot: em2(),
            cold: em2(),
          });
        }
      },
    );

  // ---------------------------------------------------------------------------
  // forward — expose a Pod port locally (UAT/UI control via kubectl port-forward)
  // ---------------------------------------------------------------------------

  program
    .command("forward <sessionId> <podPort> [localPort]")
    .description(
      "Expose a port of a session Pod on localhost via kubectl port-forward — reach a web UI running in the Pod (UAT/mail control, dev server) at http://localhost:<localPort>. Foreground until Ctrl-C.",
    )
    .option("--address <addr>", "local bind address (default 127.0.0.1)")
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(
      async (
        sessionId: string,
        podPort: string,
        localPort: string | undefined,
        opts: { address?: string; remote?: string },
      ) => {
        const port = Number(podPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          process.stderr.write(`[h2a] invalid pod port "${podPort}"\n`);
          process.exitCode = 1;
          return;
        }
        let local: number | undefined;
        if (localPort !== undefined) {
          local = Number(localPort);
          if (!Number.isInteger(local) || local < 1 || local > 65535) {
            process.stderr.write(
              `[h2a] invalid local port "${localPort}"\n`,
            );
            process.exitCode = 1;
            return;
          }
        }
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
        process.exitCode = await forwardSessionPort({
          sessionId,
          podPort: port,
          remoteUrl: url,
          ...(local !== undefined ? { localPort: local } : {}),
          ...(opts.address !== undefined ? { address: opts.address } : {}),
        });
      },
    );

  // ---------------------------------------------------------------------------
  // browser — WP7 noVNC headful browser-in-pod (2FA / authenticated sites)
  // ---------------------------------------------------------------------------

  const browserCommand = program
    .command("browser")
    .description(
      "Open a headful browser running INSIDE a session Pod (noVNC) to complete a 2FA / login challenge visually.",
    );

  browserCommand
    .command("open <sessionId>")
    .description(
      "Print the steps to open the headful browser view for a session: the " +
        "`h2a forward` command to run and the token-gated noVNC URL to open. " +
        "Default exposure is session-private (owner only, token-gated) and interactive (you drive the 2FA).",
    )
    .option("--local-port <port>", "local port to bind the forward to")
    .option(
      "--policy <policy>",
      "uat exposure policy: operator-only | session-private | public-expiring (default session-private)",
    )
    .option(
      "--ttl <ms>",
      "route TTL in ms (required for the public-expiring policy)",
    )
    .option("--view-only", "open a read-only mirror (cannot complete 2FA)")
    .action(
      (
        sessionId: string,
        opts: {
          localPort?: string;
          policy?: string;
          ttl?: string;
          viewOnly?: boolean;
        },
      ) => {
        let localPort: number | undefined;
        if (opts.localPort !== undefined) {
          localPort = Number(opts.localPort);
          if (
            !Number.isInteger(localPort) ||
            localPort < 1 ||
            localPort > 65535
          ) {
            process.stderr.write(
              `[h2a] invalid local port "${opts.localPort}"\n`,
            );
            process.exitCode = 1;
            return;
          }
        }
        const policy = opts.policy;
        if (
          policy !== undefined &&
          policy !== "operator-only" &&
          policy !== "session-private" &&
          policy !== "public-expiring"
        ) {
          process.stderr.write(
            `[h2a] invalid --policy "${policy}" (operator-only | session-private | public-expiring)\n`,
          );
          process.exitCode = 1;
          return;
        }
        let ttlMs: number | undefined;
        if (opts.ttl !== undefined) {
          ttlMs = Number(opts.ttl);
          if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
            process.stderr.write(`[h2a] invalid --ttl "${opts.ttl}"\n`);
            process.exitCode = 1;
            return;
          }
        }
        const plan = buildBrowserOpenPlan({
          sessionId,
          ...(policy !== undefined ? { exposurePolicy: policy } : {}),
          ...(localPort !== undefined ? { localPort } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          ...(opts.viewOnly ? { interactive: false } : {}),
        });
        if (!plan.ok) {
          process.stderr.write(`[h2a] ${plan.reason}\n`);
          process.exitCode = 1;
          return;
        }
        process.stdout.write(plan.instructions);
      },
    );

  // ---------------------------------------------------------------------------
  // migrate
  // ---------------------------------------------------------------------------

  const migrateCommand = program
    .command("migrate")
    .description(
      "Round-trip a local CLI session to a remote (SCW k8s) session and back",
    );

  migrateCommand
    .command("forward <profile>")
    .description(
      "Migrate the current terminal session to a remote k8s session for <profile>. " +
        "Links the cwd to a workspace (or reuses the existing one), pushes project files, " +
        "creates a remote session, and hands off this terminal to it. " +
        "Press Ctrl+P Ctrl+Q to detach without stopping the remote session.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--workspace <id>",
      "workspace id to bind (defaults to .remote/workspace.json or creates a new workspace)",
    )
    .option(
      "-r, --resume [convId]",
      "resume the most recent (or a specific) conversation on the remote CLI",
    )
    .option(
      "--no-attach",
      "create the remote session without hijacking this terminal; print the attach command instead (for bulk migration / reconnecting your own terminal)",
    )
    .option(
      "--reconnect",
      "revive a session on the EXISTING workspace without re-pushing files (preserves work done remotely) — use after an accidental exit (Ctrl+C/Ctrl+D) to bring the session back from its retained PVC with path parity + --resume",
    )
    .option(
      "--with <tools>",
      `comma-separated tool CLIs whose local auth to also bundle into the Pod (known: ${KNOWN_TOOLS.join(", ")}); defaults to 'h2a config tools'`,
    )
    .option(
      "--force",
      "migrate even if the conversation already has a live writer (risk: conversation .jsonl corruption)",
    )
    .action(
      async (
        profile: string,
        opts: {
          remote?: string;
          workspace?: string;
          resume?: string | true;
          attach?: boolean;
          reconnect?: boolean;
          with?: string;
          force?: boolean;
        },
      ) => {
        const remoteUrl = getConfiguredRemote(opts.remote);
        await ensureConnected(remoteUrl);
        // Single-writer guard: the conversation must not stay open locally (or
        // in another pod) while we deport it — stop the local session first
        // (`h2a stop <slug>`), or --force to take over anyway. A BARE -r
        // resumes "the most recent conversation", resolved inside
        // migrateForward AFTER this point — so resolve the same newest local
        // conversation HERE (localConvStat on the cwd; claude-family only,
        // it reads ~/.claude/projects) and guard it exactly like an explicit
        // convId. No local conversation → nothing to guard (unchanged).
        const guardConvId =
          typeof opts.resume === "string"
            ? opts.resume
            : opts.resume === true && coerceCliProfileName(profile) === "claude"
              ? localConvStat(process.cwd())?.convId
              : undefined;
        if (guardConvId !== undefined) {
          const ok = await guardConvWriters({
            convId: guardConvId,
            cwd: process.cwd(),
            ...(opts.force ? { force: true } : {}),
            fetchRemoteSessions: () => listRemoteSessions(remoteUrl),
          });
          if (!ok) {
            process.exitCode = 1;
            return;
          }
        }
        const tools = resolveTools(opts.with);
        await migrateForward({
          profile,
          remoteUrl,
          ...(opts.workspace ? { workspaceId: opts.workspace } : {}),
          ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
          // commander sets opts.attach=false for --no-attach (default true).
          ...(opts.attach === false ? { noAttach: true } : {}),
          ...(opts.reconnect ? { reconnect: true } : {}),
          ...(tools.length > 0 ? { tools } : {}),
        });
      },
    );

  migrateCommand
    .command("ls")
    .description(
      "List local CLI sessions that can be migrated (claude conversations under ~/.claude/projects)",
    )
    .action(() => {
      const now = Date.now();
      const candidates = listMigrationCandidates();
      if (candidates.length === 0) {
        process.stdout.write(
          "[h2a] no local claude sessions found under ~/.claude/projects\n",
        );
        return;
      }
      process.stdout.write("#    AGE    SIZE    CONVS  GIT  MIGRATED  PATH\n");
      candidates.forEach((c, i) => {
        const n = String(i + 1).padEnd(4);
        const age = humanAge(c.lastActivity, now).padEnd(6);
        const size = humanSize(c.sizeBytes).padEnd(7);
        const convs = String(c.convCount).padEnd(6);
        const git = (c.isGit ? "yes" : "no").padEnd(4);
        const mig = (c.linked ? "yes" : "no").padEnd(9);
        const missing = c.exists ? "" : "  (dir missing)";
        process.stdout.write(
          `${n} ${age} ${size} ${convs} ${git} ${mig} ${c.path}${missing}\n`,
        );
      });
      process.stdout.write(
        "\nMigrate one: cd <path> && h2a migrate forward claude --resume\n" +
          "Pick interactively: h2a migrate pick\n",
      );
    });

  migrateCommand
    .command("pick")
    .description(
      "Interactively select which local sessions to migrate to the remote cluster (git repos only)",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option("--profile <profile>", "CLI profile to start remotely", "claude")
    .option("--no-resume", "do not resume the conversation on the remote CLI")
    .option(
      "--with <tools>",
      `comma-separated tool CLIs whose auth to bundle (known: ${KNOWN_TOOLS.join(", ")}); defaults to 'h2a config tools'`,
    )
    .action(
      async (opts: {
        remote?: string;
        profile?: string;
        resume?: boolean;
        with?: string;
      }) => {
        const remoteUrl = getConfiguredRemote(opts.remote);
        await ensureConnected(remoteUrl);
        const profile = opts.profile ?? "claude";
        const tools = resolveTools(opts.with);
        const now = Date.now();
        const candidates = listMigrationCandidates().filter(
          (c) => c.exists && c.isGit,
        );
        if (candidates.length === 0) {
          process.stdout.write(
            "[h2a] no migratable git-backed sessions found\n",
          );
          return;
        }
        process.stdout.write("Local sessions you can migrate:\n\n");
        candidates.forEach((c, i) => {
          const age = humanAge(c.lastActivity, now).padStart(4);
          const size = humanSize(c.sizeBytes).padStart(6);
          const tag = c.linked ? " [already migrated]" : "";
          process.stdout.write(
            `  ${String(i + 1).padStart(2)}) ${age} ago  ${size}  ${c.path}${tag}\n`,
          );
        });
        const rl = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        const answer = await new Promise<string>((resolve) => {
          rl.question(
            "\nNumbers to migrate (e.g. 1,3,5 — empty to cancel): ",
            resolve,
          );
        });
        rl.close();
        const chosen = answer
          .split(/[\s,]+/)
          .map((s) => Number.parseInt(s, 10))
          .filter(
            (n) => Number.isInteger(n) && n >= 1 && n <= candidates.length,
          )
          .map((n) => candidates[n - 1]!);
        if (chosen.length === 0) {
          process.stdout.write("[h2a] nothing selected — cancelled\n");
          return;
        }
        for (const c of chosen) {
          process.stdout.write(`\n=== migrating ${c.path} ===\n`);
          try {
            await migrateForward({
              profile,
              remoteUrl,
              cwd: c.path,
              ...(opts.resume === false ? {} : { resume: true }),
              noAttach: true,
              ...(tools.length > 0 ? { tools } : {}),
            });
          } catch (err) {
            process.stderr.write(
              `[h2a] failed to migrate ${c.path}: ${String(err)}\n`,
            );
          }
        }
      },
    );

  migrateCommand
    .command("back")
    .description(
      "Pull the remote workspace and conversation state back to local, stop the remote session, " +
        "and print the command to resume the CLI locally. Does NOT spawn the local CLI.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--workspace <id>",
      "workspace id to pull (defaults to .remote/workspace.json)",
    )
    .option(
      "--on-conflict <mode>",
      "conflict resolution for diverged conversations: backup | keep-local (default: block)",
    )
    .option(
      "--lineage <id>",
      "lineage id to find the right remote session (lin_…); when set, the session matching this lineage is targeted instead of the most-recent one",
    )
    .action(
      async (opts: {
        remote?: string;
        workspace?: string;
        onConflict?: string;
        lineage?: string;
      }) => {
        const remoteUrl = getConfiguredRemote(opts.remote);
        const onConflict =
          opts.onConflict === "backup"
            ? ("backup" as const)
            : opts.onConflict === "keep-local"
              ? ("keep-local" as const)
              : ("block" as const);
        // --lineage: if provided, find the workspace and session that matches
        let workspaceId = opts.workspace;
        let knownSessionId: string | undefined;
        if (opts.lineage) {
          const lineageId = opts.lineage as LineageId;
          const lineages = listLineages(process.cwd());
          const match = lineages.find((l) => l.lineage === lineageId);
          if (match) {
            const lastWs = match.wsHistory[match.wsHistory.length - 1];
            if (lastWs && !workspaceId) {
              process.stderr.write(
                `[h2a] --lineage ${lineageId} → workspace history includes ${lastWs}\n`,
              );
            }
            if (match.incarnation.remote?.sessionId) {
              knownSessionId = match.incarnation.remote.sessionId;
              process.stderr.write(
                `[h2a] targeting session ${knownSessionId} (from lineage)\n`,
              );
            }
          } else {
            process.stderr.write(
              `[h2a] warning: lineage ${lineageId} not found locally; proceeding without lineage filter\n`,
            );
          }
        }
        await migrateBack({
          remoteUrl,
          ...(workspaceId ? { workspaceId } : {}),
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
          onConflict,
        });
      },
    );

  migrateCommand
    .command("to-remote [profile]")
    .description(
      "Phase A — migrate the current session to a remote k8s session, with lineage tracking and readiness check. " +
        "Extends `migrate forward`: checks readiness, creates/reuses a lineage, acquires the lease, " +
        "suspends the local incarnation, then delegates to `migrate forward` for the actual transfer.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--slug <name>",
      "tmux slug for the local incarnation id (defaults to cwd basename)",
    )
    .option(
      "--dry-run",
      "check readiness and plan the migration without executing it",
    )
    .option(
      "--with <tools>",
      `comma-separated tool CLIs whose local auth to also bundle (known: ${KNOWN_TOOLS.join(", ")})`,
    )
    .action(
      async (
        profile: string | undefined,
        opts: {
          remote?: string;
          slug?: string;
          dryRun?: boolean;
          with?: string;
        },
      ) => {
        const cwd = process.cwd();
        const resolvedProfile = profile ?? "claude";

        // Step 1: checkReadiness
        const readiness = checkReadiness({ cwd, profile: resolvedProfile });
        if (readiness.blockers.length > 0) {
          process.stderr.write(
            `[h2a] migration blocked:\n${readiness.blockers.map((b) => `  • ${b}`).join("\n")}\n`,
          );
          process.exitCode = 1;
          return;
        }
        if (readiness.warnings.length > 0) {
          process.stderr.write(
            `[h2a] readiness warnings:\n${readiness.warnings.map((w) => `  ⚠ ${w}`).join("\n")}\n`,
          );
        }
        process.stderr.write(
          `[h2a] readiness ok (mode: ${readiness.mode}, pending: ${readiness.pending.files} files / ${(readiness.pending.bytes / 1024).toFixed(0)} KiB)\n`,
        );

        // Step 2: compute durable workspace id (best-effort)
        let wsHex = "ws:unknown";
        try {
          const git = (args: string[]) =>
            spawnSync("git", args, {
              cwd,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
            });
          const roots = git(["rev-list", "--max-parents=0", "HEAD"]);
          if (roots.status === 0) {
            const rootCommitSHA = normalizeRootCommits(
              roots.stdout.split("\n"),
            );
            if (rootCommitSHA) {
              const dir = git(["rev-parse", "--git-dir"]);
              const common = git(["rev-parse", "--git-common-dir"]);
              const dirPath = dir.status === 0 ? dir.stdout.trim() : "";
              const commonPath =
                common.status === 0 ? common.stdout.trim() : "";
              const worktreeRelPath =
                dirPath && commonPath && dirPath !== commonPath
                  ? basename(dirPath)
                  : "";
              wsHex = computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath);
            }
          }
        } catch {
          // best-effort: use placeholder
        }

        // Step 3: create or reuse a lineage for this workspace+profile
        const existingLineages = listLineages(cwd);
        const existingLineage = existingLineages.find(
          (l) =>
            l.profile === resolvedProfile &&
            l.wsHistory.includes(wsHex) &&
            l.incarnation.remote === null,
        );
        const lineageRecord =
          existingLineage ??
          createLineage(resolvedProfile, "local", wsHex, cwd);
        const lineageId = lineageRecord.lineage;

        // Step 4: acquire lease for this local incarnation
        const localSlug = opts.slug ?? basename(cwd);
        const thisInstance = `claude:local:${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const TTL_MS = 300_000; // 5 minutes
        const leaseResult = acquireLease(
          lineageId,
          thisInstance,
          localSlug,
          "local",
          TTL_MS,
          cwd,
        );
        if ("error" in leaseResult) {
          process.stderr.write(
            `[h2a] lease conflict: lineage ${lineageId} is held by ${leaseResult.current.holder} (${leaseResult.current.location}) until ${leaseResult.current.expiresAt}\n` +
              `[h2a] wait for the lease to expire or use \`h2a migrate to-remote --force\` (not yet implemented)\n`,
          );
          process.exitCode = 1;
          return;
        }

        process.stderr.write(
          `[h2a] lineage: ${lineageId} (epoch ${leaseResult.epoch}, holder ${thisInstance})\n`,
        );

        if (opts.dryRun) {
          process.stderr.write(
            `[h2a] --dry-run: would call migrate forward ${resolvedProfile} (mode: ${readiness.mode})\n`,
          );
          process.stderr.write(
            `[h2a] dry-run complete — no session created, lease NOT handed off\n`,
          );
          // Release the lease on dry-run (we only acquired it to check)
          return;
        }

        // Step 5: suspend local incarnation BEFORE handoff
        suspendLocalIncarnation(lineageId, cwd);
        process.stderr.write(
          `[h2a] local incarnation suspended (sentinel written)\n`,
        );

        // Step 6: call existing migrate forward
        const remoteUrl = getConfiguredRemote(opts.remote);
        await ensureConnected(remoteUrl);
        const tools = resolveTools(opts.with);
        let sessionId: string | undefined;
        try {
          const result = await migrateForward({
            profile: resolvedProfile,
            remoteUrl,
            resume: true,
            noAttach: false,
            ...(tools.length > 0 ? { tools } : {}),
          });
          sessionId = result.sessionId;
        } catch (err) {
          // On error: resume local incarnation (undo suspend)
          resumeLocalIncarnation(lineageId, cwd);
          process.stderr.write(
            `[h2a] migrate forward failed: ${(err as Error).message}\n` +
              `[h2a] local incarnation resumed\n`,
          );
          process.exitCode = 1;
          return;
        }

        // Step 7: hand off lease to remote holder + persist remote incarnation
        const remoteHolder = `remote:pod:${sessionId ?? "unknown"}`;
        const handoffResult = handoffLease(
          lineageId,
          thisInstance,
          leaseResult.epoch,
          remoteHolder,
          sessionId ?? "unknown",
          "remote",
          TTL_MS,
          cwd,
        );
        if ("error" in handoffResult) {
          process.stderr.write(
            `[h2a] warning: lease handoff failed (${handoffResult.error}) — lease may be stale\n`,
          );
        } else {
          process.stderr.write(
            `[h2a] lease handed off to remote (epoch ${handoffResult.epoch})\n`,
          );
        }
        // Persist remote session id in the lineage record so `migrate back
        // --lineage <id>` can target it without listing all sessions.
        if (sessionId) {
          try {
            updateLineage(
              lineageId,
              {
                incarnation: {
                  local: null,
                  remote: { sessionId },
                },
              },
              cwd,
            );
          } catch {
            // best-effort: lineage may not exist yet on first migration
          }
        }

        // Step 8: summary
        process.stderr.write(
          `[h2a] migration complete:\n` +
            `  lineage:  ${lineageId}\n` +
            `  session:  ${sessionId ?? "unknown"}\n` +
            `  remote:   ${remoteUrl}\n`,
        );
      },
    );

  migrateCommand
    .command("to-local")
    .description(
      "Phase A — migrate the current remote session back to local, with lineage tracking. " +
        "Extends `migrate back`: finds the active remote lineage, acquires the local lease, " +
        "then delegates to `migrate back` for the actual transfer.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--slug <remoteSlug>",
      "remote session slug/id to migrate back (defaults to the active remote lineage)",
    )
    .option(
      "--dry-run",
      "check readiness and plan the migration without executing it",
    )
    .option(
      "--on-conflict <mode>",
      "conflict resolution for diverged conversations: backup | keep-local (default: block)",
    )
    .action(
      async (opts: {
        remote?: string;
        slug?: string;
        dryRun?: boolean;
        onConflict?: string;
      }) => {
        const cwd = process.cwd();

        // Step 1: checkReadiness (auth, repo)
        const readiness = checkReadiness({ cwd });
        const authBlocker = readiness.blockers.find((b) =>
          b.startsWith("auth:"),
        );
        const repoBlocker = readiness.blockers.find((b) =>
          b.startsWith("repo:"),
        );
        const toLocalBlockers = [authBlocker, repoBlocker].filter(
          (b): b is string => b !== undefined,
        );
        if (toLocalBlockers.length > 0) {
          process.stderr.write(
            `[h2a] migration blocked:\n${toLocalBlockers.map((b) => `  • ${b}`).join("\n")}\n`,
          );
          process.exitCode = 1;
          return;
        }

        // Step 2: find active remote lineage
        const lineages = listLineages(cwd);
        const remoteLineage = lineages.find(
          (l) => l.incarnation.remote !== null,
        );
        if (!remoteLineage) {
          process.stderr.write(
            `[h2a] no active remote lineage found in ${cwd}/.remote/lineages/\n` +
              `[h2a] run \`h2a migrate to-remote\` first, or check \`ls .remote/lineages/\`\n`,
          );
          process.exitCode = 1;
          return;
        }
        const lineageId = remoteLineage.lineage;
        process.stderr.write(
          `[h2a] found remote lineage ${lineageId} (session ${remoteLineage.incarnation.remote?.sessionId ?? "unknown"})\n`,
        );

        // Step 3: try to acquire the local lease
        const localSlug = basename(cwd);
        const thisInstance = `claude:local:${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const TTL_MS = 300_000;
        const leaseResult = acquireLease(
          lineageId,
          thisInstance,
          localSlug,
          "local",
          TTL_MS,
          cwd,
        );
        if ("error" in leaseResult) {
          const current = leaseResult.current;
          if (current.location === "remote") {
            process.stderr.write(
              `[h2a] un agent remote tient le lease ; attendez l'expiry (${current.expiresAt}) ou utilisez \`h2a migrate to-local --force\` pour forcer\n`,
            );
          } else {
            process.stderr.write(
              `[h2a] lease conflict: held by ${current.holder} until ${current.expiresAt}\n`,
            );
          }
          process.exitCode = 1;
          return;
        }

        process.stderr.write(
          `[h2a] lease acquired (epoch ${leaseResult.epoch}, holder ${thisInstance})\n`,
        );

        if (opts.dryRun) {
          process.stderr.write(
            `[h2a] --dry-run: would call migrate back (lineage ${lineageId})\n`,
          );
          process.stderr.write(
            `[h2a] dry-run complete — no session stopped, lease NOT committed\n`,
          );
          return;
        }

        // Step 4: reset suspend sentinel (local incarnation resumes)
        resumeLocalIncarnation(lineageId, cwd);
        process.stderr.write(
          `[h2a] local incarnation resumed (sentinel cleared)\n`,
        );

        // Step 5: call existing migrate back
        const remoteUrl = getConfiguredRemote(opts.remote);
        const onConflict =
          opts.onConflict === "backup"
            ? ("backup" as const)
            : opts.onConflict === "keep-local"
              ? ("keep-local" as const)
              : ("block" as const);
        try {
          await migrateBack({
            remoteUrl,
            onConflict,
          });
        } catch (err) {
          process.stderr.write(
            `[h2a] migrate back failed: ${(err as Error).message}\n`,
          );
          process.exitCode = 1;
          return;
        }

        // Step 6: summary
        process.stderr.write(
          `[h2a] to-local complete (lineage ${lineageId})\n`,
        );
      },
    );

  // ---------------------------------------------------------------------------
  // plugin — npm packages providing a CLI + an MCP server, for all agent CLIs
  // ---------------------------------------------------------------------------

  const pluginCommand = program
    .command("plugin")
    .description(
      "Install npm plugin packages (CLI + MCP server, e.g. @sentropic/track) for the agent CLIs — locally and in live remote session Pods",
    );

  pluginCommand
    .command("add <pkgOrName>")
    .description(
      "Register a plugin propagated to sessions. npm (default): `npm i -g <pkg>` + register its MCP server(s) with claude + codex + agy. " +
        '--curl <url> / --install "<shell>": a NON-npm tool, installed in each Pod on sync by piping an https script or running a shell command (e.g. a Go binary\'s install.sh). ' +
        "Without --mcp, every npm bin ending in -mcp is registered (track-mcp -> track), as `node <realpath>`.",
    )
    .option(
      "--mcp <name=bin>",
      "MCP server to register, as <name>=<bin> (repeatable; overrides the -mcp heuristic)",
      (value: string, prev: string[]) => [...prev, value],
      [] as string[],
    )
    .option(
      "--curl <url>",
      "install in Pods via `curl -fsSL <url> | bash` (non-npm)",
    )
    .option(
      "--install <shell>",
      "install in Pods by running this shell command (non-npm)",
    )
    .action(
      (
        pkgOrName: string,
        opts: { mcp: string[]; curl?: string; install?: string },
      ) => {
        if (opts.curl !== undefined && opts.install !== undefined) {
          process.stderr.write(
            "[h2a] pass only one of --curl / --install\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.curl !== undefined) {
          pluginAddInstaller(pkgOrName, { method: "curl", spec: opts.curl });
        } else if (opts.install !== undefined) {
          pluginAddInstaller(pkgOrName, {
            method: "script",
            spec: opts.install,
          });
        } else {
          pluginAdd(pkgOrName, opts.mcp);
        }
      },
    );

  pluginCommand
    .command("ls")
    .description(
      "List configured plugins: pkg, version, MCP servers, and where they are installed (local ok/missing; REMOTE = real per-Pod drift status when connected, else ?)",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--no-remote-check",
      "skip the live per-Pod drift probe (offline; REMOTE shows ?)",
    )
    .action(async (opts: { remote?: string; remoteCheck?: boolean }) => {
      // Real REMOTE status needs a connected control-plane + tunnel; offline it
      // falls back to `?`. --no-remote-check forces the offline/fast path.
      if (opts.remoteCheck === false) {
        await pluginLs();
        return;
      }
      let url: string | undefined;
      try {
        url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
      } catch {
        url = undefined; // not configured / can't connect → `?` fallback
      }
      await pluginLs(process.stdout, url);
    });

  pluginCommand
    .command("sync")
    .description(
      "Install every configured plugin into each live REMOTE session Pod (kubectl exec -> npm i -g) and register its MCP servers for the Pod's profile (claude/codex; others: TODO). " +
        "--check: do NOT converge — print a per-Pod drift report (ok/version-drift/missing/mcp-unregistered) and exit 1 on any drift. Needs the configured tunnel.",
    )
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .option(
      "--check",
      "read-only drift report (no convergence); exit 1 on any drift",
    )
    .action(async (opts: { remote?: string; check?: boolean }) => {
      const url = getConfiguredRemote(opts.remote);
      await ensureConnected(url);
      if (opts.check) {
        await pluginSyncCheck(url);
        return;
      }
      await pluginSync(url);
    });

  pluginCommand
    .command("sync-skills")
    .description(
      "Copy the LOCAL Claude Code skills + plugin cache into live session Pod(s) so remote claude sessions get the same capabilities. " +
        "Whitelist ONLY (relative to $HOME): .claude/skills, .claude/plugins/{installed_plugins.json,marketplaces,cache} — NEVER auth/settings/transcripts. " +
        "tar -> kubectl exec -i -> untar (argv only, archive on stdin); idempotent (overwrites in place). Needs the configured tunnel.",
    )
    .option("--pod <name>", "sync a single session (by id or session-<id>)")
    .option("--all", "sync every live session Pod")
    .option("--dry-run", "print the tar/exec plan; transfer nothing")
    .option(
      "--remote <url>",
      "control-plane URL (defaults to configured remote)",
    )
    .action(
      async (opts: {
        pod?: string;
        all?: boolean;
        dryRun?: boolean;
        remote?: string;
      }) => {
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
        const syncOpts: { pod?: string; all?: boolean; dryRun?: boolean } = {};
        if (opts.pod !== undefined) syncOpts.pod = opts.pod;
        if (opts.all !== undefined) syncOpts.all = opts.all;
        if (opts.dryRun !== undefined) syncOpts.dryRun = opts.dryRun;
        await syncSkills(url, syncOpts);
      },
    );

  program
    .command("resume [slug]")
    .description(
      "Resume a LOCAL session. Known sessions come from the registry; use --claude/--codex/--muse/--agy/--vibe from a repo to open that CLI's resume flow.",
    )
    .option(
      "--claude [convId]",
      "resume/enroll a Claude conversation from the current directory; omit convId to let Claude show its selector",
    )
    .option(
      "--codex [convId]",
      "resume/enroll a Codex conversation from the current directory; omit convId to let Codex show its selector",
    )
    .option(
      "--muse [convId]",
      "resume/enroll a Muse conversation from the current directory; convId is required — pass --last (muse resume --last) for the most recent session",
    )
    .option(
      "--agy [convId]",
      "resume/enroll an Antigravity conversation from the current directory; convId is required — pass --last (agy --continue) for the most recent conversation",
    )
    .option(
      "--vibe [convId]",
      "resume/enroll a Vibe conversation from the current directory; convId is required — pass --last (vibe -c) for the most recent session",
    )
    .option(
      "--last",
      "with --claude/--codex/--muse/--agy/--vibe, resume the most recent conversation for the current directory (codex/muse: resume --last; agy: --continue; vibe: -c) instead of naming a conversation id",
    )
    .option(
      "--attach",
      "attach after a successful resume, or attach an already-active session; " +
        "without --attach the resumed session is background and cannot approve trust",
    )
    .option(
      "--tmux",
      "host a BRAND-NEW resumed session in tmux instead of the native PTY host (permanent opt-in; native is only the default). An existing session never re-routes: it always resumes on its recorded host",
    )
    .option(
      "--replace",
      "DISABLED (#784): always fails before any act; stop the intended session explicitly, then resume",
    )
    .option(
      "--llm-gateway",
      "launch the CLI through the local llm-mesh gateway",
    )
    .option("--gw", "alias for --llm-gateway")
    .option("--no-llm-gateway", "launch without llm-mesh gateway env")
    .option("--no-gw", "alias for --no-llm-gateway")
    .option(
      "--bare",
      "opt into Claude Code bare mode under --gw (skips onboarding but strips native tools/hooks/skills); default keeps native tools",
    )
    .option(
      "--no-bare",
      "keep Claude's native tools under --gw (default; overrides a pinned --bare on resume/restore)",
    )
    .option(
      "--remote-control [name]",
      "restore the Claude remote-control bridge on resume (default); optional [name] overrides the session name",
    )
    .option(
      "--no-remote-control",
      "resume without the Claude remote-control bridge (claude profiles only)",
    )
    .option("--from-owner-stop <opId>", "strictly resume an owner-stopped native session matching this opId")
    .option("--stop-revision <revision>", "expected owner-stop policy revision")
    .option("--json", "emit structured h2a.resume.result JSON")
    .option("--fork", "rejected on resume")
    .option("--fork-session", "rejected on resume")
    .action(async (slug: string | undefined, opts: StrictOwnerStopResumeOptions) => {
        const emitJson = (p: Record<string, unknown>) => opts.json &&
          process.stdout.write(`${JSON.stringify({ kind: "h2a.resume.result", version: 1, ...p })}\n`);
        const failStrict = (code: string, error: string): undefined => {
          process.stderr.write(`[h2a] ${error}\n`);
          emitJson({ ok: false, state: "refused", code, error });
          process.exitCode = 1;
          return undefined;
        };
        const strictRes = resolveStrictOwnerStopResume(slug, opts, { loadRegistry, probeNativeSession });
        if (!strictRes.active && strictRes.reject) return failStrict(strictRes.reject.code, strictRes.reject.message);
        if (strictRes.active) {
          if (!strictRes.ok) return failStrict(strictRes.code, strictRes.message);
          const native = nativeHostAvailable();
          if (!native.ok) return failStrict("native-host-unavailable", native.reason);
          const { entry: se, convId, managedName, launch, opId, revision } = strictRes;
          const remoteUrl = getConfiguredRemoteOptional();
          const gwMode = resolveResumedGatewayMode(launch.tool, "auto", launch.gatewayMode, launch.gatewayProvenance);
          const useBare = resolveClaudeBare(launch.tool, launch.bare, gwMode === "gateway");
          const args = localResumeArgs(launch.tool, convId, {
            bare: useBare, manual: isD2ProxiedClaude(launch.tool, gwMode), cwd: launch.cwd,
            ...(launch.remoteControlName ? { remoteControlName: launch.remoteControlName } : {}),
          });
          const launched = await executeStrictOwnerStopLaunch({ res: strictRes, registryPath: resolveRegistryPath(),
            probeNativeSession, nativeSessionState, killSession: killNativeSessionTree,
            enroll: (started) => enrollFromRun({ profile: launch.tool, slug: se.id, tmuxSession: started.name,
              hostKind: "local-native", cwd: launch.cwd, convId, sessionClass: "background", bare: useBare,
              rearmRestorePolicy: false, ...(started.agentPid !== undefined ? { pid: started.agentPid } : {}) }),
            ...(remoteUrl ? { fetchRemoteSessions: () => listRemoteSessions(remoteUrl) } : {}),
            prepareLaunch: async () => {
              try {
                await injectLlmMeshGatewayEnv(gwMode, true, managedName, launch.tool);
                const pf = checkProfileTrustPreflightSync({ profile: launch.tool, cwd: launch.cwd });
                return { cwd: pf?.realCwd ?? launch.cwd, args: pf ? [...args, ...trustPreflightArgs(pf)] : args };
              } catch (err) {
                const code = reportTrustRefusal(err, {}, launch.cwd) ? "trust-refused" : "gateway-unavailable";
                return { ok: false, code, message: (err as Error).message };
              }
            },
            startSession: (cwd, argv, slug, beforeCreate) => startNativeSession(launch.tool,
              localCliCommand(launch.tool), cwd, argv, slug,
              { sessionClass: "background", resumeId: convId, refuseExisting: true, beforeCreate }) });
          if (!launched.ok) return failStrict(launched.code, launched.message);
          const { started } = launched;
          emitJson({ ok: true, state: "resumed", id: se.id, managedName: started.name, convId, opId, revision });
          return;
        }
        // #784: destructive replacement is disabled (fail-closed, RULING
        // resume-replace R1). Refuse BEFORE any registry read, probe, kill
        // or session creation; no name/PID/incarnation heuristic can lift it.
        if (opts.replace) {
          process.stderr.write(`[h2a] ${RESUME_REPLACE_DISABLED_MESSAGE}\n`);
          process.exitCode = 1;
          return;
        }
        // An explicit name is honoured verbatim or rejected, never trimmed,
        // blanked or replaced by a workspace-derived name.
        if (
          typeof opts.remoteControl === "string" &&
          !isRemoteControlName(opts.remoteControl)
        ) {
          process.stderr.write(
            `[h2a] unusable --remote-control name "${opts.remoteControl}" (use 1-128 letters, digits, '.', '_', ':', '/', '-', without a leading '-').\n`,
          );
          process.exitCode = 1;
          return;
        }
        // NOTE: tmux availability is checked AFTER host resolution below — a
        // `--tmux` flag must not block acting on an existing session whose
        // recorded host does not need tmux at all.
        const explicitProfiles = (
          ["claude", "codex", "muse", "agy", "vibe"] as const
        ).filter((name) => opts[name] !== undefined);
        if (explicitProfiles.length > 1) {
          process.stderr.write(
            "[h2a] pass only one of --claude, --codex, --muse, --agy, or --vibe.\n",
          );
          process.exitCode = 1;
          return;
        }
        const explicitProfile = explicitProfiles[0];
        const explicitRaw = explicitProfile ? opts[explicitProfile] : undefined;
        const explicitConvId =
          typeof explicitRaw === "string" ? explicitRaw.trim() : undefined;
        if (opts.last && !explicitProfile) {
          process.stderr.write(
            "[h2a] --last is only valid with --claude, --codex, --muse, --agy, or --vibe.\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.last && explicitConvId) {
          process.stderr.write(
            "[h2a] pass either a conversation id or --last, not both.\n",
          );
          process.exitCode = 1;
          return;
        }
        // Owner rule: muse/agy/vibe never resume implicitly (no picker, no
        // silent most-recent) — they take an explicit conversation id, or an
        // explicit --last mapped to each CLI's most-recent form.
        if (
          (explicitProfile === "muse" ||
            explicitProfile === "agy" ||
            explicitProfile === "vibe") &&
          !explicitConvId &&
          !opts.last
        ) {
          const lastForm =
            explicitProfile === "muse"
              ? "muse resume --last"
              : explicitProfile === "agy"
                ? "agy --continue"
                : "vibe -c";
          process.stderr.write(
            `[h2a] resume --${explicitProfile} requires a conversation id: pass \`h2a resume --${explicitProfile} <conversation-id>\`, or add --last to resume the most recent conversation explicitly (${lastForm}).\n`,
          );
          process.exitCode = 1;
          return;
        }
        if (slug === undefined && !explicitProfile) {
          process.stderr.write(
            "[h2a] resume needs a known session name, or `h2a resume --claude|--codex [conversation-id]` / `--muse|--agy|--vibe <conversation-id>` (or --last) from the repo directory.\n",
          );
          process.exitCode = 1;
          return;
        }
        emitResumeScheduleNotices();
        let gatewayMode: "auto" | "gateway" | "direct";
        let remoteControlChoice: RemoteControlChoice | undefined;
        try {
          gatewayMode = gatewayModeFromOptions(opts);
          remoteControlChoice = remoteControlChoiceFromOptions(opts);
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}.\n`);
          process.exitCode = 1;
          return;
        }
        const target = slug ?? slugify(process.cwd());
        // PRE-RESOLUTION tmux view — display + registry-lookup input ONLY,
        // never an act target: every act/attach/kill below derives from
        // resolveManagedHost's kind + name (F1). The rename makes any act on
        // it read as what it would be: acting on an unresolved object.
        const preResolutionTmux = resolveLocalSession(target);
        if (preResolutionTmux.kind === "ambiguous") {
          reportAmbiguousLocalTarget(
            target,
            "resume",
            preResolutionTmux.sessions.map((session) => session.name),
          );
          process.exitCode = 1;
          return;
        }
        const preResolutionTmuxView =
          preResolutionTmux.kind === "found"
            ? preResolutionTmux.session
            : undefined;
        const displaySlug =
          preResolutionTmuxView?.slug ??
          parseManagedSessionName(target)?.slug ??
          target;
        // ONE registry read for the whole resume: the entry lookup and the
        // host resolver consume the SAME snapshot. Resume can kill — an
        // unreadable registry refuses up front (F2), never "no entry".
        const registryRead = loadRegistry();
        if (registryRead.state === "unknown") {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: the local registry is unreadable (${registryRead.reason}); refusing a destructive act on an unproven host state.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const registryEntry = registryEntryForResumeTarget(
          target,
          preResolutionTmuxView,
          registryRead.entries,
        );
        const resolvedConvId =
          explicitProfile === "claude" && opts.last
            ? localConvStat(process.cwd())?.convId
            : explicitConvId;
        if (explicitProfile === "claude" && opts.last && !resolvedConvId) {
          process.stderr.write(
            `[h2a] cannot resume last Claude conversation: no local Claude conversation found for ${process.cwd()}.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const sameResumeIdentity = resolvedConvId !== undefined && registryEntry?.convId === resolvedConvId &&
          registryEntry?.cwd === process.cwd() && registryEntry?.tool === explicitProfile;
        const entry = explicitProfile
          ? {
              id: displaySlug,
              tool: explicitProfile,
              kind: (resolveSessionHostKind(opts) === "native"
                ? "local-native"
                : "local-tmux") as "local-tmux" | "local-native",
              cwd: process.cwd(),
              label: displaySlug,
              ...(resolvedConvId ? { convId: resolvedConvId } : {}),
              tmuxSession: localSessionName(displaySlug),
              enrolledAt: new Date().toISOString(),
              lastSeenAt: new Date().toISOString(),
              source: "run" as const,
              bare: sameResumeIdentity ? registryEntry?.bare : undefined,
              gatewayMode: sameResumeIdentity ? registryEntry?.gatewayMode : undefined,
              gatewayProvenance: sameResumeIdentity ? registryEntry?.gatewayProvenance : undefined,
            }
          : registryEntry;
        // WHICH host serves this resume — resolved BEFORE ANY act (F1): every
        // attach/kill/start below derives EXCLUSIVELY from this resolution's
        // kind + name over the ONE registry snapshot read above. An option
        // expresses an intent for a NEW session; it must NEVER win over the
        // recorded host of an EXISTING session. The symmetric resolver
        // consults BOTH persisted kinds (dual rows fail closed) and probes
        // only for unrecorded sessions (--tmux stays the permanent opt-in
        // creation switch — only the DEFAULT is native).
        // The resolver QUERY: recorded facts for a registry-backed entry; the
        // OBSERVED live identity (else the requested target) otherwise. A
        // synthesized explicit-profile entry's tmuxSession is an INTENT (the
        // canonical name a NEW session would take), not a recorded fact — it
        // must not hide an existing session living under a legacy name.
        const hostQuery =
          entry && !explicitProfile
            ? (entry.tmuxSession ?? entry.id)
            : (preResolutionTmuxView?.name ?? target);
        // The WHOLE read (not just `.entries`, PART A/A2): an unreadable
        // twin of `hostQuery` must poison this resolution BEFORE any act
        // below derives from it, never only surface at the pre-kill recheck.
        const hostResolution = resolveManagedHost(
          hostQuery,
          registryRead,
        );
        if (hostResolution.state === "ambiguous") {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: this managed identity is recorded/live on BOTH local hosts (${hostResolution.candidates.join(", ")}); refusing to pick one. Clean up the conflicting registry rows first.\n`,
          );
          process.exitCode = 1;
          return;
        }
        if (hostResolution.state === "unknown") {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: local host state is unknown (${hostResolution.reason}); refusing to guess a host.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const hostIsExisting =
          hostResolution.state === "recorded" ||
          hostResolution.state === "discovered";
        // Liveness ON THE RESOLVED HOST gates the acts below. 3-state: a
        // probe failure REFUSES (resume can kill) — never absence (F2).
        const actLiveness: ManagedHostProbeResult = hostIsExisting
          ? hostResolution.kind === "local-native"
            ? probeNativeSession(hostResolution.name)
            : probeTmuxSession(hostResolution.name)
          : "dead";
        if (actLiveness === "unknown") {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: the resolved local host state is unknown (probe failed); refusing a destructive act on an unproven host.\n`,
          );
          process.exitCode = 1;
          return;
        }
        // The ONE act target for every effect below (F1): the resolver's
        // exact kind + name, present only while the session is LIVE there.
        const liveActTarget = hostIsExisting && actLiveness === "live"
          ? { kind: hostResolution.kind, name: hostResolution.name }
          : undefined;
        if (
          opts.tmux === true &&
          hostIsExisting &&
          hostResolution.kind === "local-native"
        ) {
          process.stderr.write(
            `[h2a] --tmux ignored for ${displaySlug}: an existing session keeps its recorded host (--tmux only applies to a brand-new session).\n`,
          );
        }
        // A live NATIVE session can be an EMPTY PTY: the pty host outlives its
        // agent and keeps a bare login shell alive, so "running" is not "an
        // agent is running". Adoption is only correct when the host proves an
        // agent owns the foreground; otherwise resume must refuse with a typed
        // cause instead of printing an attach hint for a shell (B1).
        if (liveActTarget?.kind === "local-native" && !opts.replace) {
          const presence = (() => {
            const detail = nativeSessionState(liveActTarget.name);
            return detail.state === "found"
              ? nativeAgentPresence(detail.session)
              : nativeAgentPresence(undefined);
          })();
          if (presence.state === "empty") {
            const refusal = new NativeSessionEmptyPtyError(liveActTarget.name, presence.facet);
            process.stderr.write(`${refusal.toMessage()}\n`);
            process.exitCode = 1;
            return;
          }
          // Reconnecting preserves the running agent's class and restore policy.
          // A background row can be absent from the human resume lookup.
          if (opts.attach) {
            process.exitCode = attachNativeSession(liveActTarget.name);
          } else {
            process.stderr.write(`[h2a] attach: h2a attach ${displaySlug}\n`);
          }
          return;
        }
        // Idle is a TMUX pane concept; a live native session is conservatively
        // NOT idle (never auto-replaced without an explicit --replace).
        const actIdle =
          liveActTarget !== undefined && liveActTarget.kind === "local-tmux"
            ? localSessionIdle(liveActTarget.name)
            : false;
        if (
          !entry &&
          liveActTarget &&
          liveActTarget.kind === "local-tmux" &&
          !actIdle &&
          !opts.replace
        ) {
          process.stderr.write(
            `[h2a] local session ${displaySlug} already exists and does not look idle; no new CLI was started.\n`,
          );
          if (opts.attach || explicitProfile) {
            process.stderr.write(
              `[h2a] switching to existing session ${displaySlug}\n`,
            );
            // This gate is tmux-scoped (see condition); the attach targets
            // the RESOLVED exact name (F1).
            process.exitCode = attachLocalSession(liveActTarget.name);
            return;
          }
          process.stderr.write(
            `[h2a] attach: h2a attach ${displaySlug}\n`,
          );
          process.exitCode = 2;
          return;
        }
        if (!entry) {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: registry has no single local-tmux entry with profile, cwd and convId.\n`,
          );
          if (liveActTarget) {
            process.stderr.write(
              `[h2a] local session ${displaySlug} exists but cannot be relaunched without a recorded convId.\n`,
            );
            process.stderr.write(
              `[h2a] attach: h2a attach ${displaySlug}\n`,
            );
          } else {
            process.stderr.write(
              `[h2a] start explicitly: h2a resume ${displaySlug} --claude [convId]\n`,
            );
          }
          process.exitCode = 1;
          return;
        }
        const resumeSlug = entry.id;
        if (!entry.cwd || !entry.tool || (!entry.convId && !explicitProfile)) {
          process.stderr.write(
            `[h2a] cannot resume ${displaySlug}: registry entry is incomplete (need profile, cwd and convId).\n`,
          );
          process.exitCode = 1;
          return;
        }
        const profile = entry.tool;
        if (gatewayMode === "gateway" && !profileUsesLlmMeshGateway(profile)) {
          process.stderr.write(
            `[h2a] --llm-gateway/--gw is unsupported for ${profile}; this gateway is Anthropic-compatible and only Claude profiles consume it.\n`,
          );
          process.exitCode = 2;
          return;
        }
        if (
          remoteControlChoice !== undefined &&
          localCliCommand(profile) !== "claude"
        ) {
          process.stderr.write(
            `[h2a] --remote-control is unsupported for ${profile}; the remote-control bridge is Claude-only.\n`,
          );
          process.exitCode = 2;
          return;
        }
        // Claude remote control is ON by default (owner rule): absent choice = the session name; --no-remote-control omits the flag.
        const remoteControlName =
          remoteControlChoice?.on === false
            ? undefined
            : (remoteControlChoice?.name ?? resumeSlug);
        const effectiveGatewayMode = resolveResumedGatewayMode(
          profile, gatewayMode, entry.gatewayMode, entry.gatewayProvenance,
        );
        let gateway: string | undefined;
        // Resolve against the selected mode, not the parent's environment:
        // required gateway injection below must succeed before either launch.
        const useBare = resolveClaudeBare(
          profile,
          bareChoiceFromOptions(opts) ?? entry.bare,
          effectiveGatewayMode === "gateway",
        );
        const command = localCliCommand(profile);
        let args: string[];
        try {
          args = localResumeArgs(profile, entry.convId, {
            bare: useBare, manual: isD2ProxiedClaude(profile, effectiveGatewayMode), cwd: entry.cwd,
            last: Boolean(opts.last),
            ...(remoteControlName !== undefined ? { remoteControlName } : {}),
          });
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}.\n`);
          process.exitCode = 1;
          return;
        }
        if (args.length === 0) {
          process.stderr.write(
            !entry.convId
              ? `[h2a] cannot resume ${displaySlug}: unknown conversation id for ${profile} (refusing to fall back to --last/-c).\n`
              : `[h2a] cannot resume ${displaySlug}: profile "${profile}" has no verified local resume argv.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const resumeHost: SessionHostKind = hostIsExisting
          ? hostResolution.kind === "local-native"
            ? "native"
            : "local-tmux"
          : resolveSessionHostKind(opts);
        // Host availability is checked BEFORE any replace/kill step so a live
        // session can never be destroyed for a launch that cannot happen.
        if (resumeHost === "native") {
          const native = nativeHostAvailable();
          if (!native.ok) {
            process.stderr.write(
              `[h2a] the native PTY host is unavailable: ${native.reason}\n` +
                (hostIsExisting
                  ? "[h2a] the session keeps its recorded host; nothing was started.\n"
                  : "[h2a] pass --tmux to start the new session in tmux instead.\n"),
            );
            process.exitCode = 1;
            return;
          }
        } else if (!tmuxAvailable()) {
          process.stderr.write(
            "[h2a] tmux is not installed locally - resuming on the tmux host needs it (e.g. `sudo apt install tmux`).\n",
          );
          process.exitCode = 1;
          return;
        }
        if (
          liveActTarget &&
          liveActTarget.kind === "local-tmux" &&
          !actIdle &&
          !opts.replace
        ) {
          const gatewayEnvStatus =
            explicitProfile === "claude" &&
            liveActTarget.kind === "local-tmux" &&
            process.env.ANTHROPIC_BASE_URL &&
            process.env.ANTHROPIC_AUTH_TOKEN
              ? localSessionGatewayEnvStatus(liveActTarget.name, {
                  baseUrl: process.env.ANTHROPIC_BASE_URL,
                  authToken: process.env.ANTHROPIC_AUTH_TOKEN,
                })
              : "unknown";
          if (gatewayEnvStatus === "missing" || gatewayEnvStatus === "stale") {
            process.stderr.write(
              `[h2a] local session ${displaySlug} is running without current llm-mesh env (${gatewayEnvStatus}); not restarting an active session automatically.\n`,
            );
            process.stderr.write(
              `[h2a] to relaunch with gateway env, confirm explicitly: h2a resume ${displaySlug} --replace\n`,
            );
          }
          process.stderr.write(
            `[h2a] local session ${displaySlug} already exists and does not look idle; no new ${profile} was started.\n`,
          );
          if (opts.attach || explicitProfile) {
            if (
              explicitProfile &&
              liveActTarget.kind === "local-tmux" &&
              currentTmuxSessionIs(liveActTarget.name)
            ) {
              try {
                gateway = await injectLlmMeshGatewayEnv(effectiveGatewayMode, true, liveActTarget.name, profile);
              } catch (error) {
                process.stderr.write(`[h2a] ${(error as Error).message}\n`);
                process.exitCode = 1;
                return;
              }
              persistLaunchContext(
                liveActTarget.name,
                buildLaunchContext({
                  profile,
                  cwd: entry.cwd,
                  label: displaySlug,
                  ...(entry.convId ? { resumeId: entry.convId } : {}),
                }),
              );
              process.stderr.write(
                `[h2a] already inside ${displaySlug}; running ${profile} resume in this pane\n`,
              );
              process.exitCode = runLocalCliForeground(command, args, entry.cwd);
              return;
            }
            process.stderr.write(
              `[h2a] switching to existing session ${displaySlug}\n`,
            );
            // This gate is tmux-scoped (see condition); the attach targets
            // the RESOLVED exact name (F1).
            process.exitCode = attachLocalSession(liveActTarget.name);
            return;
          }
          process.stderr.write(
            `[h2a] attach: h2a attach ${displaySlug}\n`,
          );
          process.exitCode = 2;
          return;
        }
        if (entry.convId && !prepareClaudeResumeRestore(entry.tool, entry.convId, [], entry.cwd, true)) {
          return;
        }
        if (
          liveActTarget &&
          (liveActTarget.kind === "local-tmux" || opts.replace)
        ) {
          if (!actIdle && opts.replace) {
            process.stderr.write(
              `[h2a] local session ${displaySlug} does not look idle; --replace will kill ${liveActTarget.kind} session ${liveActTarget.name} before resuming${entry.convId ? ` ${entry.convId}` : ""}.\n`,
            );
          }
          if (!opts.replace) {
            process.stderr.write(
              `[h2a] local session ${displaySlug} already exists.\n`,
            );
            process.stderr.write(
              `[h2a] pane appears idle; replacing it will kill ${liveActTarget.kind} session ${liveActTarget.name} and resume${entry.convId ? ` conversation ${entry.convId}` : ""} in ${entry.cwd}.\n`,
            );
            process.stderr.write(
              `[h2a] If another CLI is still writing this conversation, replacing can corrupt the .jsonl.\n`,
            );
            if (!(await confirmReplace(displaySlug))) {
              process.stderr.write(
                `[h2a] takeover requires confirmation.\n`,
              );
              process.stderr.write(
                `[h2a] interactive: h2a resume ${displaySlug} --attach\n`,
              );
              process.stderr.write(
                `[h2a] run it from your terminal with --attach: without --attach the resumed\n`,
              );
              process.stderr.write(
                `[h2a] session is background and cannot approve trust.\n`,
              );
              process.stderr.write(
                `[h2a] explicit replace: h2a resume ${displaySlug} --replace\n`,
              );
              process.stderr.write(
                `[h2a] manual path: h2a stop ${displaySlug} --reason restart && ` +
                  `h2a resume ${displaySlug} --attach\n`,
              );
              process.exitCode = 1;
              return;
            }
          }
          // RECHECK immediately before the kill — the SAME resolver over a
          // FRESH read (never a tmux-only lookup): the identity must still
          // resolve to the SAME host + name and still be live there; any
          // drift (or an unknown) aborts without killing anything.
          const recheck = resolveManagedHost(hostQuery, loadRegistry());
          const recheckSameHost =
            (recheck.state === "recorded" || recheck.state === "discovered") &&
            recheck.kind === liveActTarget.kind &&
            recheck.name === liveActTarget.name;
          const recheckLiveness = recheckSameHost
            ? liveActTarget.kind === "local-native"
              ? probeNativeSession(liveActTarget.name)
              : probeTmuxSession(liveActTarget.name)
            : "unknown";
          if (!recheckSameHost || recheckLiveness !== "live") {
            process.stderr.write(
              `[h2a] local session ${displaySlug} changed state before replace; aborting.\n`,
            );
            process.exitCode = 1;
            return;
          }
          if (
            !opts.replace &&
            liveActTarget.kind === "local-tmux" &&
            !localSessionIdle(liveActTarget.name)
          ) {
            process.stderr.write(
              `[h2a] local session ${displaySlug} is no longer idle; aborting.\n`,
            );
            process.exitCode = 1;
            return;
          }
          if (entry.convId) {
            const ok = await guardConvWriters({
              convId: entry.convId,
              cwd: entry.cwd,
              excludeId: entry.id,
              fetchRemoteSessions: async () => {
                const url = getConfiguredRemoteOptional();
                return url ? await listRemoteSessions(url) : [];
              },
            });
            if (!ok) {
              process.exitCode = 1;
              return;
            }
          }
          // The kill derives from the RESOLVED kind + name only (F1): a
          // homonymous session on the OTHER host must never absorb it.
          const killed =
            liveActTarget.kind === "local-native"
              ? killNativeSessionTree(liveActTarget.name)
              : killLocalSession(liveActTarget.name);
          if (!killed) {
            process.stderr.write(
              `[h2a] local session ${displaySlug} could not be killed; no new ${profile} was started.\n`,
            );
            process.exitCode = 1;
            return;
          }
          process.stderr.write(
            `[h2a] replaced local session ${displaySlug} (${liveActTarget.name})\n`,
          );
        } else {
          if (entry.convId) {
            const ok = await guardConvWriters({
              convId: entry.convId,
              cwd: entry.cwd,
              excludeId: entry.id,
              fetchRemoteSessions: async () => {
                const url = getConfiguredRemoteOptional();
                return url ? await listRemoteSessions(url) : [];
              },
            });
            if (!ok) {
              process.exitCode = 1;
              return;
            }
          }
        }
        try {
          gateway = await injectLlmMeshGatewayEnv(effectiveGatewayMode, true, localSessionName(resumeSlug), profile);
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}\n`);
          process.exitCode = 1;
          return;
        }
        const sessionClass = deriveSessionClass({
          background: opts.attach !== true,
          humanTerminal:
            opts.attach === true &&
            process.stdin.isTTY === true &&
            process.stdout.isTTY === true,
          inheritedClass: sessionClassFromEnv(process.env[SESSION_CLASS_ENV]),
        });
        // #1135 (D2 kept): a detached resume of a recorded-human row is
        // downgraded to background; say so before the repo silently loses
        // its claimable conductor.
        const detachedHumanResume = opts.attach !== true && registryEntry?.sessionClass === "human";
        if (detachedHumanResume) {
          const conv = explicitProfile && entry.convId ? ` --${explicitProfile} ${entry.convId}` : "";
          process.stderr.write(
            `[h2a] warning: ${resumeSlug} was recorded as a human session; this detached resume relaunches it as background, so the repository will have no claimable conductor.\n` +
              `[h2a] To keep it claimable, run from your operator terminal: h2a resume ${resumeSlug}${conv} --attach\n`,
          );
        }
        let resumeCwd = entry.cwd;
        let resumeArgs = args;
        if (profile === "agy") {
          // Best-effort version warning only: building its scoped launch env
          // (a temp-dir mkdir under the workspace) must never fail the
          // resume it merely annotates.
          try {
            const verWarn = checkAgyQualifiedVersionWarning(command, undefined, {
              ...process.env, ...scopedLaunchEnv(process.env, resumeCwd, "agy-probe"),
            });
            if (verWarn) process.stderr.write(`[h2a] ${verWarn}\n`);
          } catch {}
        }
        try {
          const preflight = sessionClass === "background" ? checkProfileTrustPreflightSync({ profile, cwd: resumeCwd }) : resolveHumanTrustPreflight(profile, resumeCwd);
          if (preflight) {
            resumeCwd = preflight.realCwd;
            if (sessionClass === "background") {
              for (const line of formatTrustOwnerAlertLines(preflight.alerts)) {
                process.stderr.write(`[h2a] ${line}\n`);
              }
            }
            resumeArgs = [...args, ...trustPreflightArgs(preflight)];
          }
        } catch (error) {
          if (!reportTrustRefusal(error, {}, resumeCwd)) throw error;
          return;
        }
        // The native start REPORTS the pty leader, which is the launch wrapper —
        // never the agent (`nativeAgentPid`). The tmux twin has no pid at all
        // (enrollFromRun stamps it from its own pane).
        let resumedAgentPid: number | undefined;
        const { name } =
          resumeHost === "native"
            ? ((nativeStart) => {
                resumedAgentPid = nativeStart.agentPid;
                return nativeStart;
              })(startNativeSession(
                profile,
                command,
                resumeCwd,
                resumeArgs,
                resumeSlug,
                {
                  sessionClass,
                  ...(detachedHumanResume ? { refreshDisplayEnv: true } : {}),
                  refuseExisting: true,
                  ...(entry.convId ? { resumeId: entry.convId } : {}),
                },
              ))
            : startLocalSession(
                profile,
                command,
                resumeCwd,
                resumeArgs,
                resumeSlug,
                undefined,
                {
                  sessionClass,
                  ...(detachedHumanResume ? { refreshDisplayEnv: true } : {}),
                  attachedTerminal: true,
                  refuseExisting: true,
                },
              );
        enrollFromRun({
          profile,
          slug: resumeSlug,
          tmuxSession: name,
          // The ACTUAL host that just started the terminal — never a default.
          hostKind: resumeHost === "native" ? "local-native" : "local-tmux",
          cwd: entry.cwd,
          sessionClass,
          // A native row's pid IS the agent running in the pty (the host's own
          // pid says nothing about a writer); enroll stamps its start-time and
          // boot id beside it.
          ...(resumedAgentPid !== undefined ? { pid: resumedAgentPid } : {}),
          ...(entry.convId ? { convId: entry.convId } : {}),
          // Only an explicit CLI choice becomes a new proven pin; otherwise
          // the previous pin (if any) is preserved untouched by the merge.
          ...(gatewayMode !== "auto"
            ? { gatewayMode, gatewayProvenance: "explicit" as const }
            : {}),
          bare: useBare,
          // ARCH.md §1 L3.1: ONLY a successful explicit human named Resume rearms `auto`.
          rearmRestorePolicy: sessionClass === "human",
        });
        // J1 — capture what this resume DECIDED. A manual relaunch is also the
        // upgrade path of a never-captured row. Best-effort by design: a capture
        // failure must never fail a launch that already started — but it is
        // reported, because that row is what a later restart replays from.
        try {
          captureLaunchConfig({
            id: resumeSlug,
            ...resumeLaunchConfigCaptureEnv({
              choice: remoteControlChoice,
              chosenName: remoteControlName,
              priorCapturedAt: registryEntry?.launchConfigCapturedAt,
            }),
            path: resolveRegistryPath(),
          });
        } catch (error) {
          resumeLaunchConfigCaptureFailure(resumeSlug, error);
        }
        process.stderr.write(
          `[h2a] resumed local session ${resumeSlug} (${profile} resume${entry.convId ? ` ${entry.convId}` : ""} in ${entry.cwd})\n`,
        );
        if (gateway) {
          process.stderr.write(`[h2a] gateway active: ${gateway}\n`);
        }
        if (opts.attach) {
          process.exitCode =
            resumeHost === "native"
              ? attachNativeSession(name)
              : attachLocalSession(name);
          return;
        }
        process.stderr.write(`[h2a] attach: h2a attach ${resumeSlug}\n`);
        process.stderr.write(
          "[h2a] A background session cannot approve trust, even after you attach.\n" +
            "[h2a] For trust, safely stop this session, verify its writer has exited, then launch afresh from your terminal.\n" +
            `[h2a] Run h2a resume ${resumeSlug} --attach with the profile and conversation ID if needed.\n`,
        );
      },
    );

  program
    .command("run <profile> [path]")
    .description(
      "Start a LOCAL session in tmux (claude/codex/agy/…) in <path> (default: cwd), then attach this terminal by default. h2a applies its embedded scroll-safe tmux profile at launch; no ~/.tmux.conf is required. Manage it with `h2a ls`, `h2a attach <slug>`, and `h2a stop <slug>`. Detach with Ctrl-b d; the session keeps running.",
    )
    .option(
      "--no-attach",
      "start detached and print the attach command instead (for scripts / fan-out orchestration)",
    )
    .option(
      "--no-attached-terminal",
      "disable the persistent headless tmux client (legacy compatibility; cannot be used with --prompt-stdin)",
    )
    .option(
      "--tmux",
      "host the session in tmux instead of the native PTY host (native is the default; H2A_SESSION_HOST=tmux flips the default fleet-wide)",
    )
    .option(
      "-r, --resume <convId>",
      "resume a specific conversation in the CLI",
    )
    .option(
      "--force",
      "start even if the conversation already has a live writer (risk: conversation .jsonl corruption)",
    )
    .option(
      "--name <label>",
      "tmux session slug + tab label (default: workdir basename); use to keep multiple sessions of one project distinct",
    )
    .option(
      "--count <n>",
      "fan out N parallel agents (named <base>#1…#N) — run more than the per-project layout cap of claude/codex sessions",
    )
    .option(
      "--h2a",
      'also start the h2a MCP server in a side tmux window "h2a" (launcher contract: agent reachable/wakeable via ~/h2a-workspace/.h2a); config key `h2a: {enabled, command}` makes it the default',
    )
    .option("--no-h2a", "do not start the h2a MCP side window, overriding config")
    .option(
      "--prompt-stdin",
      "read the launch prompt from stdin (keeps it out of process argv)",
    )
    .option("--agent <agent>", "AGY agent override (for example: stp)")
    .option("--model <model>", "Claude/Codex/AGY or headless Vibe model override (e.g. claude-fable-5-2, gemini-4-carbon, gemini-4-argon-high, gpt-5.6-terra)")
    .option("--role <role>", "launch purpose: review|challenge|build; AGY Claude builds require explicit opt-in")
    .option("--allow-claude-build", "explicitly spend the reserved AGY Claude pool on a build")
    .option("--output-file <path>", "expected AGY Claude headless artifact; report missing or unchanged output at exit")
    .option(
      "--effort <level>",
      "reasoning effort: low|medium|high|xhigh (Claude, Codex and Muse also accept max, subject to model support. AGY: low|medium|high, gemini-4-carbon refuses max, claude-*-5-5 maps max to high)",
    )
    .option(
      "--headless",
      "run once and exit (Claude -p / Codex exec / AGY stream-json / Muse exec --prompt-file --json / Vibe --prompt-file), recording output under .h2a/runs/<name>",
    )
    .option(
      "--background",
      "classify this detached session as a background worker excluded from human restore",
    )
    .option("--interactive", "keep a detached Vibe prompt in interactive mode")
    .addHelpText("after", `\nVibe keyring launches use the workstation's vibe-keyring.json. ${VIBE_SHARED_LOGIN_HELP}\n`)
    .option("--idle-timeout-ms <ms>", "headless Vibe idle watchdog delay in milliseconds (default 120000)")
    .option("--max-duration-ms <ms>", "headless Vibe total run budget in milliseconds (default 3600000, ceiling 10800000)")
    .option("--completion-marker <marker>", "headless Vibe completion marker required on final line (default DONE)")
    .option("--max-resumes <count>", "headless Vibe bounded session resume attempts on missing marker (default 4, max 10)")
    .option("--json", "emit one machine-readable h2a.run.result object")
    .option(
      "--llm-gateway",
      "launch the CLI through the local llm-mesh gateway",
    )
    .option("--gw", "alias for --llm-gateway")
    .option("--no-llm-gateway", "launch without llm-mesh gateway env")
    .option("--no-gw", "alias for --no-llm-gateway")
    .option(
      "--bare",
      "opt into Claude Code bare mode under --gw (skips onboarding but strips native tools/hooks/skills); default keeps native tools",
    )
    .option(
      "--no-bare",
      "keep Claude's native tools under --gw (default; overrides a pinned --bare on resume/restore)",
    )
    .option(
      "--into <pane>",
      "replace the tool in an existing pane (native PTY or tmux session) and update its registry/pin entries in place; the pane keeps its host, name and session class",
    )
    .option(
      "--launch-budget-ms <ms>",
      "serialized start queue and launch wait budget in milliseconds",
    )
    .option(
      "--conductor",
      "seat the launched session as the repo conductor and retire the previous conductor (owner terminal only)",
    )
    .option(
      "--workspace <id|path>",
      "explicit workspace id or main-root path override for --conductor",
    )
    .action(
      async (
        profile: string,
        path: string | undefined,
        opts: {
          attach?: boolean;
          attachedTerminal?: boolean;
          tmux?: boolean;
          resume?: string;
          force?: boolean;
          name?: string;
          count?: string;
          h2a?: boolean;
          promptStdin?: boolean;
          agent?: string;
          model?: string;
          role?: string;
          allowClaudeBuild?: boolean;
          outputFile?: string;
          effort?: string;
          headless?: boolean;
          background?: boolean;
          json?: boolean;
          llmGateway?: boolean;
          gw?: boolean;
          noLlmGateway?: boolean;
          noGw?: boolean;
          bare?: boolean;
          noBare?: boolean;
          into?: string;
          launchBudgetMs?: string;
          idleTimeoutMs?: string;
          maxDurationMs?: string;
          completionMarker?: string;
          maxResumes?: string;
          interactive?: boolean;
          conductor?: boolean;
          workspace?: string;
        },
      ) => {
        // Vibe headless is opt-in (--headless) or an explicit build role. A
        // detached brief without a role keeps the interactive default so a CLI
        // resume stays possible.
        const vibeHeadless = profile === "vibe" && !opts.interactive &&
          (opts.headless || (opts.promptStdin && opts.attach === false && opts.role === "build"));
        const structuredLaunch =
          opts.promptStdin === true ||
          opts.agent !== undefined ||
          opts.model !== undefined ||
          opts.effort !== undefined ||
          opts.headless === true ||
          opts.background === true ||
          opts.json === true;
        if (coerceCliProfileName(profile) === "vibe" && (structuredLaunch || opts.interactive) && !vibeHeadless) {
          try { assertVibeKeyringSupervised(); }
          catch (error) {
            if (!(error instanceof VibeKeyringError)) throw error;
            if (opts.json) process.stdout.write(`${JSON.stringify({
              kind: "h2a.run.failure", version: 1, state: "not-started", launchId: opts.name,
              code: error.code, error: error.message, retrySafe: false,
            })}\n`);
            process.stderr.write(`[h2a] ${error.message}\n`);
            process.exitCode = 2;
            return;
          }
        }
        if (structuredLaunch && !isAgentLaunchProfile(profile)) {
          process.stderr.write(
            `[h2a] structured run supports only claude|codex|agy|muse (got "${profile}")\n`,
          );
          process.exitCode = 2;
          return;
        }
        try {
          if (profile === "agy") {
            const rawEffort = opts.effort;
            const effort = normalizeAgyEffort(rawEffort, opts.model);
            const model = resolveAgyModel(opts.model, rawEffort ?? effort);
            if (effort !== undefined) opts.effort = effort;
            if (model !== undefined) opts.model = model;
          } else if (!vibeHeadless) {
            const model = resolveLaunchModelAlias(opts.model);
            if (model !== undefined) opts.model = model;
          }
          assertAgyClaudeBuildAllowed({ profile, model: opts.model, role: opts.role, allowClaudeBuild: opts.allowClaudeBuild });
          if (opts.outputFile && !(profile === "agy" && isAgyClaudeModel(opts.model) && opts.headless)) {
            throw new Error("--output-file requires an AGY Claude headless run");
          }
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}\n`);
          if (opts.json) process.stdout.write(`${JSON.stringify({ kind: "h2a.run.failure", version: 1, state: "not-started",
            code: (error as { code?: string }).code ?? "invalid-agy-launch", error: (error as Error).message, retrySafe: false })}\n`);
          process.exitCode = 2;
          return;
        }
        if (opts.effort !== undefined && !isAgentLaunchEffort(opts.effort, profile)) {
          process.stderr.write(
            `[h2a] --effort must be low|medium|high|xhigh (Claude, Codex and Muse also accept max)\n`,
          );
          process.exitCode = 2;
          return;
        }
        if (opts.agent !== undefined && profile !== "agy") {
          process.stderr.write("[h2a] --agent is supported only for the AGY profile\n");
          process.exitCode = 2;
          return;
        }
        if (opts.workspace !== undefined && !opts.conductor) {
          process.stderr.write("[h2a] --workspace is only supported with --conductor\n");
          process.exitCode = 2;
          return;
        }
        if (opts.conductor && (opts.headless || opts.background || (opts.count !== undefined && opts.count !== "1"))) {
          process.stderr.write("[h2a] --conductor requires one interactive session (cannot combine with --headless, --background, or --count > 1)\n");
          process.exitCode = 2;
          return;
        }
        if (opts.conductor && !seatConductor) {
          process.stderr.write("[h2a] --conductor requires the h2a core CLI entrypoint\n");
          process.exitCode = 2;
          return;
        }
        if (opts.json && !opts.background) {
          process.stderr.write(
            "[h2a] --json launch requires --background (MCP launches are detached)\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.background && opts.attach !== false) {
          process.stderr.write(
            "[h2a] --background requires --no-attach\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.headless && opts.h2a === true) {
          process.stderr.write(
            "[h2a] --headless cannot combine with --h2a (the sidecar would keep a run-once session alive)\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.promptStdin && process.stdin.isTTY) {
          process.stderr.write("[h2a] --prompt-stdin requires piped stdin\n");
          process.exitCode = 2;
          return;
        }
        if (opts.promptStdin && opts.attachedTerminal === false) {
          process.stderr.write(
            "[h2a] --prompt-stdin requires the attached terminal; remove --no-attached-terminal.\n",
          );
          process.exitCode = 2;
          return;
        }
        let gatewayMode: "auto" | "gateway" | "direct";
        try {
          gatewayMode = gatewayModeFromOptions(opts);
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}.\n`);
          process.exitCode = 1;
          return;
        }
        if (gatewayMode === "gateway" && !profileUsesLlmMeshGateway(profile)) {
          process.stderr.write(
            `[h2a] --llm-gateway/--gw is unsupported for ${profile}; this gateway is Anthropic-compatible and only Claude profiles consume it.\n`,
          );
          process.exitCode = 2;
          return;
        }
        if (opts.interactive && (profile !== "vibe" || opts.headless)) {
          process.stderr.write("[h2a] --interactive is supported only for Vibe without --headless\n");
          process.exitCode = 2;
          return;
        }
        if (opts.idleTimeoutMs !== undefined && !vibeHeadless) {
          process.stderr.write("[h2a] --idle-timeout-ms requires a headless Vibe run\n");
          process.exitCode = 2;
          return;
        }
        if (opts.maxDurationMs !== undefined && !vibeHeadless) {
          process.stderr.write("[h2a] --max-duration-ms requires a headless Vibe run\n");
          process.exitCode = 2;
          return;
        }
        if ((opts.completionMarker !== undefined || opts.maxResumes !== undefined) && !vibeHeadless) {
          process.stderr.write("[h2a] --completion-marker/--max-resumes require a headless Vibe run\n");
          process.exitCode = 2;
          return;
        }
        if (opts.into !== undefined) {
          const refusal = intoFlagRefusal({
            headless: opts.headless, vibeHeadless, promptStdin: opts.promptStdin,
            count: opts.count, name: opts.name, background: opts.background,
            tmux: opts.tmux, json: opts.json, launchBudgetMs: opts.launchBudgetMs,
          });
          if (refusal) {
            process.stderr.write(`[h2a] ${refusal}\n`);
            process.exitCode = 2;
            return;
          }
        }
        if (vibeHeadless) {
          if (opts.role !== undefined && opts.role !== "build" && opts.role !== "review") {
            process.stderr.write("[h2a] Vibe headless is reserved for delegated builds and reviews\n");
            process.exitCode = 2;
            return;
          }
          if (opts.json && (!path || !isAbsolute(path))) {
            process.stderr.write("[h2a] --json launch requires an explicit absolute workspace path\n");
            process.exitCode = 2;
            return;
          }
          if (!opts.promptStdin || opts.resume || (opts.count !== undefined && opts.count !== "1")) {
            process.stderr.write("[h2a] Vibe headless requires one new session with --prompt-stdin\n");
            process.exitCode = 2;
            return;
          }
          // #913 increment 5: the CLI headless path asks the same preflight as the MCP launcher, before anything is resolved, and holds closed on an unreadable policy.
          const vibeWorkspace = path ? resolve(path) : process.cwd();
          try { checkProfileTrustPreflightSync({ profile: "vibe", cwd: vibeWorkspace, strictPolicy: true }); }
          catch (error) { if (!reportTrustRefusal(error, opts, vibeWorkspace)) throw error; return; }
          const result = await launchVibeHeadless({
            workspace: vibeWorkspace, name: opts.name ?? "", prompt: readFileSync(0, "utf8"),
            detached: opts.attach === false, h2aSidecar: opts.h2a === true,
            ...(opts.model ? { model: opts.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}),
            ...(opts.idleTimeoutMs !== undefined ? { idleTimeoutMs: Number(opts.idleTimeoutMs) } : {}),
            ...(opts.maxDurationMs !== undefined ? { maxDurationMs: Number(opts.maxDurationMs) } : {}),
            ...(opts.completionMarker !== undefined ? { completionMarker: opts.completionMarker } : {}),
            ...(opts.maxResumes !== undefined ? { maxResumes: /^\d+$/.test(opts.maxResumes) ? Number(opts.maxResumes) : Number.NaN } : {}),
          }, authorizeVibe);
          if (opts.json) process.stdout.write(`${JSON.stringify(result)}\n`);
          if (result.state === "not-started") {
            process.stderr.write(`[h2a] ${result.error}\n`);
            process.exitCode = 2;
          } else if (!opts.json) {
            process.stderr.write(`[h2a] Vibe headless ${opts.name} started\nOutput: ${result.logs.path}\nResult: ${result.result.path}\n`);
          }
          return;
        }
        if (opts.json && opts.name) {
          process.stderr.write(
            `${STRUCTURED_LAUNCH_PHASE_PREFIX}${JSON.stringify({
              launchId: opts.name,
              phase: "pre-creation",
            })}\n`,
          );
        }
        if (opts.into !== undefined) {
          const runModel = opts.model !== undefined ? (resolveGatewayModelAlias(opts.model) ?? opts.model) : undefined;
          const launchGatewayMode = resolveResumedGatewayMode(profile, gatewayMode, undefined, undefined);
          // Persist the new launch's pins like enrollFromRun; `bare` is only
          // known after gateway env injection inside buildArgs, so it fills
          // this shared holder before the registry retool reads it.
          const launchPins: {
            model?: string; effort?: string; bare?: boolean;
            gatewayMode?: "gateway" | "direct"; gatewayProvenance?: "explicit";
          } = {
            ...(runModel && (profile === "muse" || profile === "claude") ? { model: runModel } : {}),
            ...(opts.effort && profile === "muse" ? { effort: opts.effort } : {}),
            ...(gatewayMode !== "auto" ? { gatewayMode: launchGatewayMode, gatewayProvenance: "explicit" as const } : {}),
          };
          let swapped: Awaited<ReturnType<typeof swapPaneTool>>;
          try {
          swapped = await swapPaneTool({
            pane: opts.into,
            profile,
            command: localCliCommand(profile),
            ...(path ? { cwd: resolve(path) } : {}),
            ...(opts.resume !== undefined ? { convId: opts.resume } : {}),
            ...(opts.force ? { force: true } : {}),
            launchPins,
            fetchRemoteSessions: async () => {
              const url = getConfiguredRemoteOptional();
              return url ? await listRemoteSessions(url) : [];
            },
            prepareResume: (targetCwd) => prepareClaudeResumeRestore(profile, opts.resume, [], targetCwd),
            buildArgs: async (targetCwd, targetName) => {
              await injectLlmMeshGatewayEnv(launchGatewayMode, true, targetName, profile);
              const preflight = resolveHumanTrustPreflight(profile, targetCwd);
              const useBare = resolveClaudeBare(profile, bareChoiceFromOptions(opts));
              if (profile === "claude") launchPins.bare = useBare;
              const base = structuredLaunch && isAgentLaunchProfile(profile)
                ? buildAgentLaunchArgs({
                    profile,
                    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
                    ...(runModel !== undefined ? { model: runModel } : {}),
                    ...(opts.effort !== undefined ? { effort: opts.effort as AgentLaunchEffort } : {}),
                    ...(opts.resume !== undefined ? { resumeId: opts.resume } : {}),
                    ...(useBare ? { bare: true } : {}),
                    ...(isD2ProxiedClaude(profile, launchGatewayMode) ? { gatewayProxied: true, cwd: targetCwd } : {}),
                  })
                : opts.resume
                  ? localResumeArgs(profile, opts.resume, { bare: useBare, manual: isD2ProxiedClaude(profile, launchGatewayMode), cwd: targetCwd })
                  : localStartArgs(profile, { bare: useBare, manual: isD2ProxiedClaude(profile, launchGatewayMode), cwd: targetCwd });
              return [...base, ...trustPreflightArgs(preflight)];
            },
          });
          } catch (error) {
            process.stderr.write(`[h2a] cannot swap into ${opts.into}: ${(error as Error).message}\n`);
            process.exitCode = 1;
            return;
          }
          if (!swapped.ok) {
            process.stderr.write(swapped.swapped
              ? `[h2a] warning: ${swapped.reason}\n`
              : `[h2a] cannot swap into ${opts.into}: ${swapped.reason}\n`);
            process.exitCode = 1;
            return;
          }
          if (swapped.pinResult && !swapped.pinResult.ok) {
            process.stderr.write(`[h2a] warning: registry updated, but config pin update failed: ${swapped.pinResult.reason}\n`);
          }
          for (const warning of swapped.warnings ?? []) {
            process.stderr.write(`[h2a] warning: ${warning}\n`);
          }
          process.stderr.write(`[h2a] swapped ${swapped.name} (${swapped.entry.id}) to ${swapped.entry.tool}${swapped.entry.convId ? ` (--resume ${swapped.entry.convId})` : ""}\n`);
          if (opts.attach !== false) {
            process.exitCode = swapped.host === "native" ? attachNativeSession(swapped.name) : attachLocalSession(swapped.name);
          }
          return;
        }
        const sessionHost: SessionHostKind = resolveSessionHostKind(opts);
        if (sessionHost === "local-tmux") {
          if (!tmuxAvailable()) {
            process.stderr.write(
              "[h2a] tmux is not installed locally — `h2a run --tmux` needs it (e.g. `sudo apt install tmux`).\n",
            );
            process.exitCode = 1;
            return;
          }
        } else {
          const native = nativeHostAvailable();
          if (!native.ok) {
            process.stderr.write(
              `[h2a] the native PTY host is unavailable: ${native.reason}\n` +
                "[h2a] pass --tmux to host this session in tmux instead.\n",
            );
            process.exitCode = 1;
            return;
          }
        }
        let count = 1;
        if (opts.count !== undefined) {
          count = Number(opts.count);
          if (!Number.isInteger(count) || count < 1) {
            process.stderr.write(
              `[h2a] --count must be a whole number ≥ 1\n`,
            );
            process.exitCode = 1;
            return;
          }
          // Fanning out N agents on the SAME conversation = N writers on one
          // .jsonl (corruption). A fan-out is N FRESH conversations.
          if (count > 1 && opts.resume) {
            process.stderr.write(
              `[h2a] --count > 1 cannot combine with -r/--resume (each fanned agent is a fresh conversation; resuming one into N would corrupt it)\n`,
            );
            process.exitCode = 1;
            return;
          }
        }
        if (structuredLaunch && count !== 1) {
          process.stderr.write(
            "[h2a] structured prompt/model launch supports exactly one session\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.json && !opts.promptStdin) {
          process.stderr.write("[h2a] --json launch requires --prompt-stdin\n");
          process.exitCode = 2;
          return;
        }
        if (opts.json && (!path || !isAbsolute(path))) {
          process.stderr.write(
            "[h2a] --json launch requires an explicit absolute workspace path\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.json && !opts.name) {
          process.stderr.write("[h2a] --json launch requires --name\n");
          process.exitCode = 2;
          return;
        }
        if (opts.name) {
          try {
            assertSafeName(opts.name);
            if (opts.name.length > 64) {
              throw new Error("job/session name must be at most 64 characters");
            }
          } catch (error) {
            process.stderr.write(`[h2a] ${(error as Error).message}\n`);
            process.exitCode = 2;
            return;
          }
        }
        let launchBudgetMs: number | undefined;
        if (opts.launchBudgetMs !== undefined) {
          const parsedBudget = Number(opts.launchBudgetMs);
          if (!Number.isSafeInteger(parsedBudget) || parsedBudget < 1_000 || parsedBudget > 600_000) {
            process.stderr.write("[h2a] --launch-budget-ms must be an integer between 1000 and 600000\n");
            process.exitCode = 2;
            return;
          }
          launchBudgetMs = parsedBudget;
        }
        let cwd = path ? resolve(path) : process.cwd();
        try {
          assertWorkPath(cwd);
          if (opts.outputFile) assertWorkPath(resolve(cwd, opts.outputFile));
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}\n`);
          process.exitCode = 2;
          return;
        }
        // count==1 keeps the exact prior behaviour (label = opts.name, which may
        // be undefined -> slug derives from cwd). count>1 fans out distinct
        // labels <base>#k from the name or the cwd basename.
        const labels: Array<string | undefined> =
          count > 1
            ? fanoutLabels(opts.name ?? basename(cwd), count)
            : [opts.name];
        const resumeClaim = opts.resume
          ? tryAcquireResumeLaunchClaim(opts.resume)
          : undefined;
        if (opts.resume && !resumeClaim) {
          process.stderr.write(
            `[h2a] conversation ${opts.resume} is already being resumed; duplicate launch request skipped.\n`,
          );
          return;
        }
        // Covers the entire attempt, including an already-created agent when
        // sidecar selection fails. Component-level refusals cannot clear it.
        let creationAttempted = false;
        const onCreateAttempt = (): void => {
          creationAttempted = true;
          if (opts.json && opts.name) {
            process.stderr.write(`${STRUCTURED_LAUNCH_PHASE_PREFIX}${JSON.stringify({
              launchId: opts.name, phase: "creation-attempted",
            })}\n`);
          }
        };
        try {
        // A caller's tmux may live in host temporary storage. Select the
        // managed server before inventory, and carry the same selection into
        // subsequent probes and children.
        if (process.env.TMUX || process.env.TMUX_TMPDIR) {
          const tmuxEnv = tmuxSocketEnv();
          if (!tmuxEnv.TMUX) {
            process.env.TMUX_TMPDIR = tmuxEnv.TMUX_TMPDIR;
            delete process.env.TMUX;
            delete process.env.TMUX_PANE;
          }
        }
        // No separate preflight fork: the in-process name probe below prepares
        // the host for a native run. The single-shot launch still performs its
        // fenced admission with a fresh inventory before creating any session.
        void preflightNativeLaunch;
        const reservedTmuxSlugs = existingLocalSessionSlugs(labels, cwd);
        // The inventory and this decision are separate reads: a structured
        // launch can leave a name visible just before its last tmux process
        // exits. Re-probe every canonical/legacy spelling and reclaim the slug
        // only when ALL probes positively report death. A live or unknown
        // spelling remains reserved, so probe failure can never authorize a
        // second writer.
        const tmuxExistence = reservedTmuxSlugs.map((slug) => {
          const probes = managedSessionCandidates(slug).map((name) =>
            probeTmuxSession(name),
          );
          const probe: ManagedHostProbeResult = probes.includes("live")
            ? "live"
            : probes.includes("unknown")
              ? "unknown"
              : "dead";
          return { slug, probe };
        });
        const unknownTmuxSlugs = tmuxExistence
          .filter((probed) => probed.probe === "unknown")
          .map((probed) => probed.slug);
        if (unknownTmuxSlugs.length > 0) {
          for (const slug of unknownTmuxSlugs) {
            process.stderr.write(
              `[h2a] cannot start ${slug}: tmux host state is unknown (the probe failed) — refusing to reclaim an unproven session name.\n`,
            );
          }
          process.exitCode = 1;
          return;
        }
        const existingTmuxSlugs = tmuxExistence
          .filter((probed) => probed.probe === "live")
          .map((probed) => probed.slug);
        // Native existence is THREE-state (the resolver's probe vocabulary):
        // a probe FAILURE is "unknown", never absence. Treating a thrown
        // probe as "no session" would let `run --tmux --resume` start a tmux
        // twin over a live-but-unprovable native writer (sol-F3): the same
        // fail-closed rule as resolveManagedHost's rule 4 applies — refuse
        // to launch on an unprovable host state.
        const nativeExistence = await Promise.all(labels
          .map((label) => slugify(label ?? cwd))
          .map(async (slug) => {
            const detail = sessionHost === "native"
              ? await nativeSessionStateAsync(localSessionName(slug), true)
              : nativeSessionState(localSessionName(slug));
            const probe: ManagedHostProbeResult = detail.state === "unknown" ? "unknown"
              : detail.state === "found" && detail.session.status === "running" ? "live" : "dead";
            return { slug, probe, reason: detail.state === "unknown" ? detail.reason : undefined };
          }));
        const unknownNativeSlugs = nativeExistence
          .filter((probed) => probed.probe === "unknown");
        if (unknownNativeSlugs.length > 0) {
          for (const { slug, reason } of unknownNativeSlugs) {
            process.stderr.write(
              `[h2a] cannot start ${slug}: native host state is unknown: ${reason}. Refusing to risk a second writer (fail closed). Inspect the named endpoint permissions and owning process identity, restore probe access, then retry; do not remove sockets or locks while ownership is unproven.\n`,
            );
          }
          if (opts.json && opts.name) {
            const failure = new NativeLaunchAdmissionError({ code: "native-inventory-unknown",
              hosts: unknownNativeSlugs.map(({ slug, reason }) => ({ id: localSessionName(slug), reason })) });
            process.stdout.write(`${JSON.stringify(failure.toRunFailure(opts.name))}\n`);
          }
          process.exitCode = 1;
          return;
        }
        const existingNativeSlugs = nativeExistence
          .filter((probed) => probed.probe === "live")
          .map((probed) => probed.slug);
        const existingLocalSessions = [
          ...new Set([...existingTmuxSlugs, ...existingNativeSlugs]),
        ];
        if (existingLocalSessions.length > 0) {
          for (const slug of existingLocalSessions) {
            process.stderr.write(
              `[h2a] local session ${slug} already exists; no new ${profile} was started.\n`,
            );
            process.stderr.write(`[h2a] attach: h2a attach ${slug}\n`);
            if (existingNativeSlugs.includes(slug)) {
              process.stderr.write(`[h2a] take over an attached terminal: h2a attach ${slug} --takeover\n`);
            }
            process.stderr.write(
              `[h2a] stop first: h2a stop ${slug} --reason restart\n`,
            );
          }
          process.exitCode = 1;
          return;
        }
        if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
          process.stderr.write(`[h2a] workspace is not an existing directory: ${cwd}\n`);
          process.exitCode = 2;
          return;
        }
        const conductorRoot = process.env.H2A_ROOT ?? defaultLocalH2aRoot();
        const conductorLaunchStartedAtMs = Date.now();
        if (opts.conductor) {
          try {
            const info = await seatConductor!({
              phase: "preflight", root: conductorRoot, profile, cwd,
              ...(opts.workspace ? { workspace: opts.workspace } : {}),
            }) as { evictingGrantees?: Array<{ grantId?: string; grantee?: string }> } | undefined;
            for (const evicting of info?.evictingGrantees ?? []) {
              process.stderr.write(
                `[h2a] --conductor will retire current conductor ${evicting.grantee} (grant ${evicting.grantId})\n`,
              );
            }
          } catch (error) {
            process.stderr.write(`[h2a] --conductor preflight failed: ${(error as Error).message}\n`);
            process.exitCode = 2;
            return;
          }
        }
        let initialPrompt: string | undefined;
        if (opts.promptStdin) {
          initialPrompt = readFileSync(0, "utf8");
        }
        // Single-writer guard: refuse to resume a conversation another live
        // session (local registry / remote pod) is already writing.
        if (opts.resume) {
          if (
            typeof opts.resume === "string" &&
            !prepareClaudeResumeRestore(profile, opts.resume, [], cwd)
          ) {
            return;
          }
          // Reuse this operation's certified name verdict for that SAME
          // session. Other conversation owners still require their own probe.
          // Creation rechecks the complete inventory and name admission at
          // the host, so this snapshot never authorizes a colliding create.
          const nativeLivenessByName = new Map(nativeExistence.map(({ slug, probe }) =>
            [localSessionName(slug), probe === "dead" ? false : probe === "live" ? true : "unknown"] as const));
          const ok = await guardConvWriters({
            convId: opts.resume,
            cwd,
            nativeSessionLiveness: name => nativeLivenessByName.get(name) ?? nativeSessionLiveness(name),
            ...(opts.force ? { force: true } : {}),
            fetchRemoteSessions: async () => {
              const url = getConfiguredRemoteOptional();
              return url ? await listRemoteSessions(url) : [];
            },
          });
          if (!ok) {
            process.exitCode = 1;
            return;
          }
        }
        // By default launches are direct. --llm-gateway/--gw opts into the
        // local gateway for any profile that consumes Anthropic-compatible env.
        // Self-heal (2026-10 outage): conflicting pinned rows are probed and
        // provably-dead ones pruned before the resume continues; a surviving
        // conflict is a fatal naming the ids in cause (resume-launch-options.ts).
        const resumeResolution = opts.resume
          ? resolvePinnedLaunchEntries({ convId: opts.resume, cwd, tool: profile })
          : { state: "ok" as const, entries: [] as RegistryEntry[], prunedIds: [] as string[] };
        if (resumeResolution.state === "unreadable") {
          throw new Error("cannot recover pinned launch options: registry unreadable");
        }
        if (resumeResolution.state === "conflict") {
          throw new Error(resumeResolution.reason);
        }
        for (const prunedId of resumeResolution.prunedIds) {
          process.stderr.write(
            `[h2a] pruned dead registry row ${prunedId} that pinned conflicting launch options for this resume\n`,
          );
        }
        // Conflicting pins have already failed closed above. For agreeing
        // pins, prefer the proven choice over an equivalent legacy row.
        const pinnedLaunch = resumeResolution.entries.find(entry => entry.gatewayProvenance === "explicit")
          ?? resumeResolution.entries[0];
        const launchGatewayMode = resolveResumedGatewayMode(
          profile, gatewayMode, pinnedLaunch?.gatewayMode, pinnedLaunch?.gatewayProvenance,
        );
        const command = localCliCommand(profile);
        // A detached/background or run-once launch is a worker, even when its
        // agent later emits a Claude SessionStart hook. Stamp this through tmux
        // so that hook cannot reclassify it as a human session.
        const sessionClass =
          profile === "agy"
            ? deriveSessionClass({
                background:
                  opts.background === true ||
                  opts.attach !== true ||
                  opts.promptStdin === true ||
                  count > 1,
                headless: opts.headless === true,
                humanTerminal:
                  opts.attach !== false &&
                  process.stdin.isTTY === true &&
                  process.stdout.isTTY === true,
                inheritedClass: sessionClassFromEnv(process.env[SESSION_CLASS_ENV]),
              })
            : deriveSessionClass({
                background: opts.background === true,
                headless: opts.headless === true,
                humanTerminal: opts.attachedTerminal !== false,
              });
        // The panel also restores AGY via run --no-attach.
        const refreshDisplayEnv = profile === "agy" && opts.attach === false &&
          !opts.background && !opts.headless && !opts.promptStdin && count === 1;
        let trustPreflight: ProfileTrustPreflight | undefined;
        if (profile === "agy") {
          // Best-effort version warning only: building its scoped launch env
          // (a temp-dir mkdir under the workspace) must never fail the
          // launch it merely annotates.
          try {
            const verWarn = checkAgyQualifiedVersionWarning(command, undefined, {
              ...process.env, ...scopedLaunchEnv(process.env, cwd, "agy-probe"),
            });
            if (verWarn) process.stderr.write(`[h2a] ${verWarn}\n`);
          } catch {}
        }
        try {
          const callerWorkspace =
            profile === "agy" && sessionClass === "background"
              ? consumeCallerWorkspaceAttestation({
                  token: process.env.H2A_RUN_CALLER_WORKSPACE_TOKEN,
                  launchToken: process.env.H2A_RUN_LAUNCH_TOKEN,
                  launchId: opts.name,
                  profile,
                  cwd,
                  env: process.env,
                })
              : undefined;
          const autoTrustRun = !opts.background && !opts.headless && !opts.promptStdin;
          let autoTrusted = false;
          try {
            trustPreflight = sessionClass === "background"
              ? checkProfileTrustPreflightSync({ profile, cwd, ...(callerWorkspace ? { callerWorkspace } : {}) })
              : resolveHumanTrustPreflight(profile, cwd);
          } catch (error) {
            if (autoTrustRun && error instanceof OnboardingLaunchError && error.code === "cli-workspace-not-trusted") {
              ensureRunWorkspaceTrustSync(profile, cwd, process.env);
              autoTrusted = true;
              trustPreflight = checkProfileTrustPreflightSync({ profile, cwd, ...(callerWorkspace ? { callerWorkspace } : {}) });
            } else {
              throw error;
            }
          }
          if (trustPreflight) {
            cwd = trustPreflight.realCwd;
            if (sessionClass === "background") {
              for (const line of formatTrustOwnerAlertLines(trustPreflight.alerts)) {
                process.stderr.write(`[h2a] ${line}\n`);
              }
            }
          }
          if (autoTrustRun && !autoTrusted) {
            ensureRunWorkspaceTrustSync(profile, cwd, process.env);
          }
          // A headless launch in a folder the CLI does not trust must refuse
          // here, once, with the run-failure report below: it otherwise dies
          // inside the launched CLI with no report at all. Other launches
          // keep the CLI's own consent flow and gain no new refusal. A grant,
          // ledger or settings-override coverage already authorizes the
          // folder without a native entry.
          if (!trustPreflight || (trustPreflight.coverage === "native" && !trustPreflight.needsSettingsOverride)) {
            assertRunWorkspaceTrustedSync(profile, cwd, process.env, { headless: opts.headless === true });
          }
        } catch (error) {
          if (!reportTrustRefusal(error, opts, cwd)) throw error;
          return;
        }
        let activeGateway: string | undefined;
        const h2a = getH2aConfig(sessionHost === "native" ? profile : undefined);
        const h2aSidecar = opts.h2a ?? h2a.enabled;
        if (opts.headless && h2aSidecar) {
          process.stderr.write(
            "[h2a] --headless requires --no-h2a (a sidecar would keep the run-once session alive)\n",
          );
          process.exitCode = 2;
          return;
        }
        if (opts.headless && !opts.name) {
          process.stderr.write("[h2a] --headless requires --name\n");
          process.exitCode = 2;
          return;
        }
        const centralMcp = await prepareCentralMcpForLaunch({ root: cwd, profile, cwd });
        if (centralMcp?.status === "degraded") {
          process.stderr.write(
            `[h2a] central MCP unavailable, falling back to per-session sidecar: ${centralMcp.reason}\n`,
          );
        }
        const started: Array<{
          name: string;
          slug: string;
          pane?: string;
          pid?: number;
          workerPid?: number;
          socketPath?: string;
          h2aSidecar: boolean;
          outputLog?: string;
          resultJson?: string;
          promptDelivery?: PromptDeliveryResult;
        }> = [];
        for (const label of labels) {
          const clientSessionId = localSessionName(slugify(label ?? cwd));
          try {
            if (structuredLaunch) {
              activeGateway = await prepareStructuredGateway(
                launchGatewayMode,
                (selectedMode) =>
                  injectLlmMeshGatewayEnv(selectedMode, selectedMode !== "gateway", clientSessionId, profile),
              );
            } else {
              activeGateway = await injectLlmMeshGatewayEnv(launchGatewayMode, true, clientSessionId, profile);
            }
          } catch (error) {
            process.stderr.write(`[h2a] ${(error as Error).message}\n`);
            process.exitCode = 1;
            return;
          }
          const useBare = resolveClaudeBare(profile, bareChoiceFromOptions(opts) ?? pinnedLaunch?.bare);
          // Preserve the conversation's bare pin, including absence on a
          // legacy row: materializing it only on the new row creates a conflict.
          const enrollmentBare = pinnedLaunch && bareChoiceFromOptions(opts) === undefined
            ? pinnedLaunch.bare
            : useBare;
          // H0 (#662): normalize readable gateway aliases (argon-high, carbon,
          // fable-5.2, wonder, wonder-full, spark) to their exact canonical
          // model id. Unknown names pass through unchanged for exact-model
          // validation downstream.
          const runModel =
            opts.model !== undefined
              ? (resolveGatewayModelAlias(opts.model) ?? opts.model)
              : undefined;
          let args: string[];
          try {
            args =
              structuredLaunch && isAgentLaunchProfile(profile)
                ? buildAgentLaunchArgs({
                    profile,
                    ...(initialPrompt !== undefined
                      ? { prompt: initialPrompt }
                      : {}),
                    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
                    ...(runModel !== undefined ? { model: runModel } : {}),
                    ...(opts.effort !== undefined
                      ? { effort: opts.effort as AgentLaunchEffort }
                      : {}),
                    ...(opts.resume !== undefined
                      ? { resumeId: opts.resume }
                      : {}),
                    ...(opts.headless ? { headless: true } : {}),
                    ...(useBare ? { bare: true } : {}),
                    ...(profile === "codex" && cwd
                      ? (() => {
                          const gitCommonDir = resolveCodexGitCommonDir(cwd, homedir());
                          return gitCommonDir ? { gitCommonDir } : {};
                        })()
                      : {}),
                    ...(isD2ProxiedClaude(profile, launchGatewayMode) ? { gatewayProxied: true, cwd } : {}),
                  })
                : opts.resume
                  ? localResumeArgs(profile, opts.resume, { bare: useBare, manual: isD2ProxiedClaude(profile, launchGatewayMode), cwd })
                  : localStartArgs(profile, { bare: useBare, manual: isD2ProxiedClaude(profile, launchGatewayMode), cwd });
          } catch (error) {
            process.stderr.write(`[h2a] ${(error as Error).message}\n`);
            process.exitCode = 2;
            return;
          }
          args = [...args, ...trustPreflightArgs(trustPreflight)];
          if (opts.resume && args.length === 0) {
            process.stderr.write(
              `[h2a] profile "${profile}" has no verified local resume argv; start it without -r/--resume\n`,
            );
            process.exitCode = 1;
            return;
          }
          // ARCH.md §1 L3.1: recheck durable `stopped-by-owner` under registry lock
          // immediately before creating any PTY. Only explicit `h2a resume <name>`
          // lifts an owner stop (including on P0).
          if (opts.resume !== undefined) {
            const stopCheck = checkOwnerStopUnderLock({
              convId: opts.resume,
              ...(label !== undefined ? { id: slugify(label), managedName: clientSessionId } : {}),
            });
            if (stopCheck.state === "unknown") {
              process.stderr.write(
                `[h2a] cannot launch ${label ?? opts.resume}: local registry state is unknown (${stopCheck.reason}); refusing resume (fail closed).\n`,
              );
              process.exitCode = 1;
              return;
            }
            if (stopCheck.stoppedByOwner) {
              process.stderr.write(
                `[h2a] cannot launch ${label ?? opts.resume}: conversation ${opts.resume} ` +
                  `is stopped-by-owner (use \`h2a resume <name> --attach\` from your terminal ` +
                  `to explicitly resume it).\n`,
              );
              process.exitCode = 1;
              return;
            }
          }
          let name: string;
          let slug: string;
          // R3 P1: pid/identity returned by the single-shot launch; the
          // re-probes below prefer these and skip their forks.
          let launchedPid: number | undefined;
          let launchedWorkerPid: number | undefined;
          let outputLog: string | undefined;
          let resultJson: string | undefined;
          let agentPane: string | undefined;
          let promptFile: string | undefined;
          let promptDelivery: PromptDeliveryResult | undefined;
          let launchGuard: LaunchGuard | undefined;
          let launchOwnership: LaunchOwnership | undefined;
          const usesSharedHeadlessWrapper = profile === "codex" || profile === "claude";
          // Taken before any session is created: an end-record dated earlier
          // belongs to a previous launch of the same slug.
          const launchStartedAtMs = Date.now();
          // Stop what this launch owns. An owned tmux session that is provably
          // GONE is already stopped: it is released from the guard's ownership
          // first, because the guard's pane-and-pid fence cannot attest a pane
          // that no longer exists and would record "cleanup-failed" for a
          // session nobody can find. Whatever is still present stays fenced.
          const stopOwnedLaunch = (guard: LaunchGuard): boolean => {
            if (launchOwnership?.host === "tmux") {
              const left = ownedTmuxSessionsLeftToStop(launchOwnership.sessions);
              if (left.length !== launchOwnership.sessions.length) {
                launchOwnership = { host: "tmux", sessions: left };
                guard.own(launchOwnership);
              }
            }
            return guard.stop();
          };
          if (opts.headless) {
            if (profile === "muse") cwd = realpathSync(cwd);
            const runDir = assertWorkPath(join(cwd, ".h2a", "runs", label!));
            if (profile === "muse") {
              try {
                assertMuseRunDirectory(cwd, runDir);
              } catch (error) {
                process.stderr.write(`[h2a] ${MUSE_OUTER_FAILURE}: ${(error as Error).message}\n`);
                if (opts.json) process.stdout.write(`${JSON.stringify({
                  kind: "h2a.run.failure", version: 1, state: "not-started",
                  code: MUSE_OUTER_FAILURE, error: (error as Error).message, retrySafe: false,
                })}\n`);
                process.exitCode = 2;
                return;
              }
            }
            mkdirSync(runDir, { recursive: true });
            outputLog = join(runDir, "output.log");
            resultJson = join(runDir, "result.json");
            // Name admission above has completed. Retire the previous result
            // before returning a path or starting the new run-once supervisor.
            if (usesSharedHeadlessWrapper || profile === "agy" || profile === "muse") {
              rmSync(resultJson, { force: true });
            }
            const agyReview = profile === "agy" && opts.role === "review";
            const agyCage = shouldUseAgyCage({ profile, role: opts.role, headless: true, model: runModel ?? opts.model, effort: opts.effort, worktree: cwd });
            const headlessPromptInput =
              structuredLaunch && isAgentLaunchProfile(profile)
                ? buildAgentLaunchStdin({
                    profile,
                    ...(initialPrompt !== undefined
                      ? { prompt: initialPrompt }
                      : {}),
                    headless: true,
                  })
                : initialPrompt;
            if (sessionHost === "native") {
              ({ name, slug, promptFile } = startNativeHeadlessSession(
                profile,
                command,
                cwd,
                args,
                resultJson,
                outputLog,
                label!,
                headlessPromptInput,
                structuredLaunch,
                sessionClass,
                onCreateAttempt,
                structuredLaunch ? (owned: NativeLaunchOwnership) => {
                  launchOwnership = { host: "native", sessions: [owned] };
                  launchGuard = startLaunchGuard(runDir, launchOwnership);
                } : undefined,
                opts.outputFile ? resolve(cwd, opts.outputFile) : undefined,
                undefined,
                launchBudgetMs,
                agyReview,
                agyCage,
              ));
            } else {
              ({ name, slug, agentPane, promptFile } = startHeadlessSession(
                profile,
                command,
                cwd,
                args,
                resultJson,
                outputLog,
                label!,
                getTmuxProfileConfig().profile,
                headlessPromptInput,
                structuredLaunch,
                sessionClass,
                onCreateAttempt,
                opts.outputFile ? resolve(cwd, opts.outputFile) : undefined,
                launchBudgetMs,
                agyReview,
                agyCage,
              ));
            }
          } else if (sessionHost === "native") {
            // One in-process async operation, with a fresh admission inventory;
            // returns pid/identity so the re-probes below are skipped.
            ({ name, slug, pid: launchedPid, workerPid: launchedWorkerPid } = await startNativeSessionSingleShot(
              profile,
              command,
              cwd,
              args,
              label,
              {
                onCreateAttempt,
                ...(opts.resume !== undefined ? { resumeId: opts.resume } : {}),
                ...(initialPrompt !== undefined
                  ? { terminateOnAgentExit: true }
                  : {}),
                ...(structuredLaunch ? { refuseExisting: true } : {}),
                ...(structuredLaunch && initialPrompt !== undefined ? { beforeCreate: (owned: NativeLaunchOwnership) => {
                  launchOwnership = { host: "native", sessions: [owned] };
                  launchGuard = startLaunchGuard(join(cwd, ".h2a", "runs", slugify(label ?? cwd)), launchOwnership);
                } } : {}),
                sessionClass,
                ...(refreshDisplayEnv ? { refreshDisplayEnv: true } : {}),
                ...(launchBudgetMs !== undefined ? { launchBudgetMs } : {}),
              },
            ));
          } else {
            ({ name, slug, agentPane } = startLocalSession(
              profile,
              command,
              cwd,
              args,
              label,
              getTmuxProfileConfig().profile,
              {
                onCreateAttempt,
                ...(opts.resume !== undefined
                  ? { resumeId: opts.resume }
                  : {}),
                ...(h2aSidecar ? { h2aCommand: h2a.command } : {}),
                ...(initialPrompt !== undefined
                  ? { terminateOnAgentExit: true }
                  : {}),
                ...(structuredLaunch ? { refuseExisting: true } : {}),
                attachedTerminal: opts.attachedTerminal !== false,
                sessionClass,
                ...(refreshDisplayEnv ? { refreshDisplayEnv: true } : {}),
                ...(launchBudgetMs !== undefined ? { launchBudgetMs } : {}),
              },
            ));
          }
          const rollbackBookkeepingFailure = (
            code: "launch-pid-unverified" | "launch-sidecar-unready" | "launch-agent-exited" | "launch-receipt-failed",
            detail: string, step?: string,
          ): void => {
            cleanupHeadlessPromptFile(promptFile);
            const nativeStopped = (id: string, socketPath?: string): boolean => {
              const probe = nativeSessionState(id, socketPath);
              return probe.state === "absent" || (probe.state === "found" && probe.session.status === "exited");
            };
            let stopped = false;
            try {
              // Use the ownership captured by this launch, without re-resolving the name.
              stopped = launchGuard ? stopOwnedLaunch(launchGuard) : sessionHost === "native"
                ? killNativeSessionTree(name) : killLocalSession(name);
              if (stopped) {
                stopped = launchOwnership?.host === "native"
                  ? launchOwnership.sessions.every(({ name, socketPath }) => nativeStopped(name, socketPath))
                  : sessionHost === "native"
                    ? nativeStopped(name) && nativeStopped(nativeSidecarName(name))
                    : localSessionPresent(name) === false;
              }
            } catch (error) {
              stopped = false;
              detail += `; rollback failed: ${error instanceof Error ? error.message : String(error)}`;
            }
            const error = `${detail} for ${slug}; ${stopped ? "the partial session was stopped" : "could not confirm the partial session stopped"}`;
            process.stderr.write(`[h2a] ${error}\n`);
            if (opts.json) process.stdout.write(`${JSON.stringify({
              kind: "h2a.run.failure", version: 1, launchId: slug, code, error,
              state: stopped ? "stopped" : "unknown", stopped, retrySafe: false,
              ...(step !== undefined ? { step } : {}),
              prompt: { delivered: promptDelivery?.state === "working" },
            })}\n`);
            process.exitCode = 1;
          };
          if (structuredLaunch && sessionHost !== "native" && !agentPane) {
            rollbackBookkeepingFailure("launch-pid-unverified", "could not capture the exact agent pane", "pid-unverified");
            return;
          }
          if (structuredLaunch && !opts.headless && initialPrompt !== undefined) {
            if (sessionHost !== "native") {
              const ownedPid = localSessionPanePid(agentPane!);
              if (ownedPid === undefined) {
                rollbackBookkeepingFailure("launch-pid-unverified", "could not attest the created tmux pane", "pid-unverified");
                return;
              }
              launchOwnership = { host: "tmux", sessions: [{ name, pane: agentPane!, pid: ownedPid }] };
              launchGuard = startLaunchGuard(join(cwd, ".h2a", "runs", slug), launchOwnership);
            }
          }
          let h2aSidecarStarted = false;
          if (h2aSidecar) {
            let readinessFailure: StructuredReadinessFailure | undefined;
            const onReadinessFailure = (failure: StructuredReadinessFailure) => { readinessFailure = failure; };
            const startNativeSidecar = () => startNativeH2aSidecar(name, cwd, h2a.command, {
              onCreateAttempt,
              ...(structuredLaunch ? { verified: true, onFailure: onReadinessFailure } : {}),
              ...(structuredLaunch && initialPrompt !== undefined && !opts.headless
                ? { exitTailPath: join(interactiveExitRecordDir(cwd, slug), "exit.tail") } : {}),
              ...(launchGuard && launchOwnership?.host === "native" ? { beforeCreate: (owned: NativeLaunchOwnership) => {
                if (launchOwnership?.host === "native") {
                  launchOwnership.sessions.push(owned);
                  launchGuard!.own(launchOwnership);
                }
              } } : {}),
            });
            if (structuredLaunch) {
              let thrown = "";
              try {
                h2aSidecarStarted = sessionHost === "native" ? startNativeSidecar()
                  : Boolean(await startH2aWindowVerified(name, cwd, h2a.command, agentPane!,
                      process.stderr, { onFailure: onReadinessFailure }));
              } catch (error) {
                thrown = `: ${error instanceof Error ? error.message : String(error)}`;
              }
              if (!h2aSidecarStarted) {
                const agentExited = readinessFailure?.step === "agent-exited";
                const step = readinessFailure?.step ?? (thrown ? "sidecar-error" : "unknown");
                rollbackBookkeepingFailure(
                  agentExited ? "launch-agent-exited" : "launch-sidecar-unready",
                  readinessFailure?.detail ?? `required h2a sidecar did not become ready${thrown}`,
                  step,
                );
                return;
              }
            } else {
              h2aSidecarStarted = sessionHost === "native" ? startNativeSidecar() : startH2aWindow(name, cwd, h2a.command);
            }
            if (h2aSidecarStarted) {
              if (h2a.stockMuseCompanion) {
                process.stderr.write(
                  `[h2a] The companion has a separate agent:… inbox. Run h2a sessions --muse ${name} for both addresses. ` +
                  "Use the verified Muse sendTo address with h2a send. If split/unbound, check the provider's --host muse --auto-open and inherited launch binding.\n",
                );
              }
              process.stderr.write(sessionHost === "native"
                ? `[h2a] h2a sidecar session started for ${slug} (${h2a.command})\n`
                : `[h2a] h2a window started in ${slug} (${h2a.command})\n`);
            }
          }
          if (!opts.headless && initialPrompt !== undefined) {
            // NEVER paste-and-hope: `tmux new-session -d` returns before the
            // agent TUI draws anything, and a prompt sent into that window is
            // echoed by the raw terminal and then discarded. Delivery is
            // OBSERVED — brief seen in a real composer, then real work — because
            // reporting "started" over a lost brief is what left a lane inert
            // for 33 minutes on 2026-07-28.
            promptDelivery = sessionHost === "native"
              ? deliverInitialPrompt(
                  name,
                  initialPrompt,
                  nativePromptDeliveryDeps(sleepSync),
                  { profile, sessionKey: `native:${name}` },
                )
              : deliverInitialPrompt(agentPane!, initialPrompt, {
                  capturePane: capturePaneVisible,
                  clearComposer: clearPaneComposer,
                  pasteBlock: pasteLiteralBlock,
                  submit: submitPane,
                  sendEscape: sendEscapePane,
                  cpuMs: paneTreeCpuMs,
                  sleep: sleepSync,
                  now: () => Date.now(),
                  // A pane whose session is GONE is an agent exit, not a
                  // capture-pane defect; its own end-record is the exit output.
                  sessionAlive: paneSessionAlive,
                  exitedOutput: () => sessionExitOutput(cwd, slug, launchStartedAtMs),
                }, { profile, sessionKey: `tmux:${name}` });
            if (promptDelivery.state !== "working") {
              const quotaDiagnostic = promptDelivery.state === "submitted-idle" ? "" : `${promptDelivery.reason}\n${promptDelivery.capture ?? ""}`;
              const quotaVerdict = profile === "agy" && isAgyClaudeModel(opts.model)
                ? detectAgyClaudeQuotaExhaustion(quotaDiagnostic) : { exhausted: false };
              const quotaFailure = profile === "agy" && isAgyClaudeModel(opts.model) &&
                promptDelivery.state === "provider-blocked" && promptDelivery.providerError
                ? promptDelivery.providerError : quotaVerdict.exhausted
                  ? agyClaudeQuotaError(quotaVerdict.signature!, quotaDiagnostic) : undefined;
              if (quotaFailure) try { writeAgyClaudeQuotaStatus(quotaFailure.quota); } catch { /* Response still carries the observation. */ }
              cleanupHeadlessPromptFile(promptFile);
              // Only claim the session is gone when the kill actually reported
              // success. "nothing is left running" over an unchecked call is the
              // same wider-than-its-evidence claim this change exists to remove,
              // and a surviving partial session is precisely the idle lane the
              // operator was just told could not happen.
              // OWN-CLEANUP, deliberately NOT resolver-derived (F1 sorting):
              // `name`/`sessionHost` are the session and host THIS command
              // just created; re-resolving could refuse and leak the partial.
              const stopped =
                launchGuard ? stopOwnedLaunch(launchGuard) : sessionHost === "native"
                  ? killNativeSessionTree(name)
                  : killLocalSession(name);
              const detail =
                promptDelivery.state === "submitted-idle"
                  ? `the brief was submitted but the agent never started working ` +
                    `(${Math.round(promptDelivery.cpuDeltaMs)}ms of CPU): it is not "started"`
                  : promptDelivery.reason;
              // An EXITED agent gets its own report, but never an assumed stop:
              // a vanished agent pane does not prove the session ended (its side
              // window can outlive it), so `stopped` is the cleanup's real result.
              const exitedReport = promptDelivery.state === "exited"
                ? exitedLaunchReport({ slug, sessionName: name, reason: promptDelivery.reason,
                    capture: promptDelivery.capture, waitedMs: promptDelivery.waitedMs, stopped })
                : undefined;
              process.stderr.write(
                exitedReport
                  ? exitedReport.stderr
                  : `[h2a] the initial prompt did not reach ${slug}: ${detail}\n` +
                    (promptDelivery.state === "host-modal"
                      ? `[h2a] fix: ${promptDelivery.hint}\n`
                      : "") +
                    (stopped
                      ? `[h2a] the partial session was stopped, so nothing is left running idle\n`
                      : `[h2a] WARNING: stopping the partial session FAILED — ${name} may still be alive; ` +
                        `list it with h2a ls and stop it with h2a stop ${slug} --reason failed-launch\n`) +
                    (promptDelivery.state !== "submitted-idle" &&
                    promptDelivery.capture
                      ? `[h2a] last screen:\n${promptDelivery.capture}\n`
                      : ""),
              );
              process.exitCode = 1;
              if (opts.json && promptDelivery.state === "host-modal" && promptDelivery.code) {
                process.stdout.write(`${JSON.stringify({
                  kind: "h2a.run.failure", version: 1, state: "host-modal", code: promptDelivery.code,
                  launchId: slug, error: promptDelivery.reason, hint: promptDelivery.hint,
                  stopped, retrySafe: false, prompt: { delivered: false },
                })}\n`);
              } else if (opts.json && (promptDelivery.state === "provider-blocked" || quotaFailure)) {
                process.stdout.write(`${JSON.stringify({ kind: "h2a.run.failure", version: 1,
                  state: "provider-blocked", launchId: slug, error: quotaFailure?.message ?? (promptDelivery.state === "submitted-idle" ? "agent idle after submission" : promptDelivery.reason),
                  stopped, retrySafe: false, prompt: { delivered: promptDelivery.state === "provider-blocked", ...("waitedMs" in promptDelivery ? { waitedMs: promptDelivery.waitedMs } : {}) },
                  ...(quotaFailure ? { code: quotaFailure.code, error: quotaFailure.message, quota: quotaFailure.quota,
                    resetsAt: quotaFailure.resetsAt, retryable: false, model: opts.model } : {}),
                })}\n`);
              } else if (opts.json && exitedReport) {
                process.stdout.write(`${JSON.stringify(exitedReport.json)}\n`);
              }
              return;
            }
          }
          const reportHeadlessCompletion = (): boolean => {
            if (!opts.headless || !resultJson) return false;
            try {
              let completed = JSON.parse(readFileSync(resultJson, "utf8"));
              // The previous result was removed before this supervisor started.
              // Filesystem and wall-clock timestamps cannot prove generation.
              let wrapperMessage: string | undefined;
              if (usesSharedHeadlessWrapper) {
                const { state, exitCode } = completed;
                if ((state !== "done" && state !== "failed") || !Number.isInteger(exitCode)) return false;
                let lastLine: string | undefined;
                if (state === "failed" && outputLog) {
                  try {
                    const line = readFileSync(outputLog, "utf8").trimEnd().split(/\r?\n/).at(-1);
                    if (line) lastLine = redactCrashText(line);
                  } catch {} // The result still reports the exit if the log is unavailable.
                }
                wrapperMessage = `${profile} run ${state} (exit code ${exitCode})`;
                if (lastLine) wrapperMessage += `: ${lastLine}`;
                completed = {
                  kind: state === "done" ? "h2a.run.completion" : "h2a.run.failure",
                  version: 1, state, exitCode,
                  ...(state === "failed" ? { error: wrapperMessage, lastLine, retrySafe: false } : {}),
                };
              } else if (!["h2a.run.failure", "h2a.run.completion"].includes(completed.kind)) return false;
              recordLane({ id: slug, cwd, close_reason: completed.state === "done" ? "done" : "failed" });
              launchGuard?.complete();
              if (opts.json) process.stdout.write(`${JSON.stringify({ ...completed, launchId: slug, result: { path: resultJson }, logs: { path: outputLog } })}\n`);
              else process.stderr.write(`[h2a] ${wrapperMessage ?? completed.error ?? (profile === "muse" ? "Muse" : "AGY") + " run completed"}\n`);
              process.exitCode = completed.state === "done" ? 0 : 1;
              return true;
            } catch { return false; } // Still running; the durable result may appear later.
          };
          if ((profile === "agy" || profile === "muse") && opts.headless && resultJson) {
            // A fast provider refusal may finish before the host PID probe.
            // Return that typed completion rather than a misleading PID error.
            for (let attempt = 0; attempt < 5; attempt++) {
              if (reportHeadlessCompletion()) return;
              sleepSync(50);
            }
          }
          // R3 P1: prefer the pid/identity returned by the single-shot
          // launch (no fork); fall back to probes only when absent (e.g.
          // tmux path or adopted pre-existing session without a fresh pid).
          const pid =
            sessionHost === "native"
              ? (launchedPid ?? nativeSessionPid(name))
              : agentPane
                ? localSessionPanePid(agentPane)
                : undefined;
          const workerPid =
            sessionHost === "native"
              ? (launchedWorkerPid ?? nativeWorkerPid(name))
              : agentPane !== undefined
                ? paneWorkerPid(agentPane)
                : undefined;
          if (structuredLaunch && pid === undefined) {
            // The supervisor can publish and exit DURING the PID probe.
            if (reportHeadlessCompletion()) return;
            rollbackBookkeepingFailure("launch-pid-unverified",
              "could not verify the agent pane pid", "pid-unverified");
            return;
          }
          try {
            launchGuard?.complete();
          } catch (error) {
            rollbackBookkeepingFailure("launch-receipt-failed",
              `could not publish the started receipt: ${error instanceof Error ? error.message : String(error)}`);
            return;
          }
          // Auto-enroll in the live-session registry (feeds `h2a ls`/`restore`).
          // A CLI choice or a proven pin for this exact convId/cwd/tool
          // survives enrollment under a new name. Legacy/auto stays unpinned.
          enrollFromRun({
            profile,
            slug,
            tmuxSession: name,
            // The ACTUAL host that just started the terminal — never a default.
            hostKind: sessionHost === "native" ? "local-native" : "local-tmux",
            ...(pid !== undefined ? { pid } : {}),
            ...(workerPid !== undefined ? { workerPid } : {}),
            cwd,
            sessionClass,
            ...(opts.resume !== undefined ? { convId: opts.resume } : {}),
            ...(gatewayMode !== "auto" || pinnedLaunch?.gatewayProvenance === "explicit"
              ? { gatewayMode: launchGatewayMode, gatewayProvenance: "explicit" as const }
              : {}),
            ...(runModel && (profile === "muse" || profile === "claude") ? { model: runModel } : {}),
            ...(opts.effort && profile === "muse" ? { effort: opts.effort } : {}),
            ...(enrollmentBare !== undefined ? { bare: enrollmentBare } : {}),
          });
          if (opts.resume === undefined && isNonClaudePaneTool(profile) && (workerPid ?? pid) !== undefined) {
            const paneRoot = workerPid ?? pid!;
            refreshPaneConvId({ id: slug, tool: profile, cwd, pid: paneRoot }, [paneRoot]);
          }
          const nativeOwnerSocket = launchOwnership?.host === "native"
            ? launchOwnership.sessions.find(owned => owned.name === name)?.socketPath : undefined;
          started.push({
            name,
            slug,
            ...(nativeOwnerSocket ? { socketPath: nativeOwnerSocket } : {}),
            ...(agentPane !== undefined ? { pane: agentPane } : {}),
            h2aSidecar: h2aSidecarStarted,
            ...(pid !== undefined ? { pid } : {}),
            ...(workerPid !== undefined ? { workerPid } : {}),
            ...(outputLog !== undefined ? { outputLog } : {}),
            ...(resultJson !== undefined ? { resultJson } : {}),
            ...(promptDelivery !== undefined ? { promptDelivery } : {}),
          });
          // The writer is now durable in the registry. End the short critical
          // section before a foreground attach can keep this command alive.
          resumeClaim?.release();
        }
        if (count > 1) {
          process.stderr.write(
            `[h2a] ${started.length} ${profile} agents started in ${cwd}: ${started.map((s) => s.slug).join(", ")}\n` +
              `[h2a] attach one with: h2a attach <slug>\n`,
          );
          return; // never auto-attach a fleet
        }
        const only = started[0]!;
        if (opts.json) {
          process.stdout.write(
            `${JSON.stringify({
              kind: "h2a.run.result",
              version: 1,
              apiVersion: H2A_RUN_API_VERSION,
              runtimeVersion: H2A_RUNTIME_VERSION,
              ok: true,
              state: "started",
              session: {
                ...(only.socketPath ? { socketPath: only.socketPath } : {}),
                id: only.slug,
                tmuxSession: only.name,
                host: sessionHost === "native" ? "native" : "tmux",
                profile,
                ...(opts.model ? { model: opts.model, modelSource: "launch-argument", effectiveModel: "unknown" } : {}),
                ...(profile === "agy" && isAgyClaudeModel(opts.model) ? { quota: readAgyClaudeQuotaStatus() } : {}),
                workspace: cwd,
                mode: opts.headless ? "headless" : "interactive",
                background: opts.background === true,
                gateway: activeGateway ? "gateway" : "direct",
                h2aSidecar: only.h2aSidecar,
                ...(only.pane !== undefined ? { pane: only.pane } : {}),
                ...(only.pid !== undefined ? { pid: only.pid } : {}),
                // `pid` is the launch WRAPPER. Measured 2026-07-29: it showed 0s
                // of CPU after 37s while its codex child had burned 13s, so a
                // liveness check on `pid` alone reports a working agent as dead.
                // Name the process that actually works, and say it is distinct.
                ...(only.workerPid !== undefined
                  ? { workerPid: only.workerPid }
                  : {}),
              },
              attach: opts.headless
                ? null
                : { command: "h2a", args: ["attach", only.slug] },
              ...(trustPreflight?.trustedWorkspacesAdded?.length
                ? {
                    trustedWorkspacesAdded: trustPreflight.trustedWorkspacesAdded,
                    agyTrust: { mode: "settings-override", settingsFileModified: false, addedPaths: trustPreflight.trustedWorkspacesAdded },
                  }
                : {}),
              // What was OBSERVED, not what was attempted: the brief was seen in
              // a real composer, submitted, and the agent's CPU then moved.
              ...(only.promptDelivery?.state === "working"
                ? {
                    prompt: {
                      delivered: true,
                      waitedMs: only.promptDelivery.waitedMs,
                      cpuDeltaMs: Math.round(only.promptDelivery.cpuDeltaMs),
                    },
                  }
                : {}),
              ...(only.outputLog !== undefined
                ? {
                    logs: { path: only.outputLog },
                    result: { path: only.resultJson },
                  }
                : {}),
            })}\n`,
          );
          return;
        }
        process.stderr.write(
          `[h2a] local session ${only.slug} started (${profile}${opts.resume ? ` --resume ${opts.resume}` : ""} in ${cwd})\n`,
        );
        if (opts.conductor) {
          try {
            const seated = await seatConductor!({
              phase: "seat", root: conductorRoot, profile, cwd,
              ...(opts.workspace ? { workspace: opts.workspace } : {}),
              launched: {
                slug: only.slug,
                ...(only.pid !== undefined ? { pid: only.pid } : {}),
                ...(only.workerPid !== undefined ? { workerPid: only.workerPid } : {}),
              },
              launchStartedAtMs: conductorLaunchStartedAtMs,
            }) as {
              grant?: { grantId?: string; grantee?: { instance?: string } };
              released?: Array<{ instance?: string }>;
              revoked?: Array<{ grantId?: string; grantee?: string }>;
              superseded?: Array<{ instance?: string }>;
            } | undefined;
            if (seated?.grant?.grantee?.instance) {
              const retired = [
                ...(seated.released ?? []).map(r => `released ${r.instance}`),
                ...(seated.revoked ?? []).map(r => `revoked grant ${r.grantId} (${r.grantee})`),
                ...(seated.superseded ?? []).map(r => `superseded ${r.instance}`),
              ];
              process.stderr.write(
                `[h2a] conductor seat granted to ${seated.grant.grantee.instance} ` +
                `(grant: ${seated.grant.grantId}` +
                (retired.length > 0 ? `; retired: ${retired.join("; ")}` : "") +
                `)\n`,
              );
            }
          } catch (error) {
            process.stderr.write(`[h2a] --conductor failed: ${(error as Error).message}\n`);
            process.exitCode = 2;
            return;
          }
        }
        // Single local runs hand off the terminal by default: there is no value
        // in making users type a second `h2a attach <slug>` command. Commander
        // sets opts.attach=false only for --no-attach.
        if (opts.attach === false) {
          process.stderr.write(
            `[h2a] attach with: h2a attach ${only.slug}\n`,
          );
          return;
        }
        process.exitCode =
          sessionHost === "native"
            ? attachNativeSession(only.name)
            : attachLocalSession(only.name);
        return;
        } catch (error) {
          if (error instanceof OnboardingLaunchError) {
            process.stderr.write(`[h2a] ${error.message}\n`);
            if (error.hint) process.stderr.write(`[h2a] fix: ${error.hint}\n`);
            if (opts.json) {
              const launchId = opts.name ?? slugify(cwd);
              const payload = creationAttempted
                ? { ...error.toRunFailure(launchId), creationAttempted: true, retrySafe: false }
                : error.toRunFailure(launchId);
              process.stdout.write(`${JSON.stringify(payload)}\n`);
            }
            process.exitCode = 1;
            return;
          }
          if (!(error instanceof NativeHostCapabilityMismatchError || error instanceof NativeLaunchAdmissionError) || creationAttempted) throw error;
          process.stderr.write(`[h2a] ${error.message}\n`);
          if (opts.json && opts.name) process.stdout.write(`${JSON.stringify(error.toRunFailure(opts.name))}\n`);
          process.exitCode = 1;
        } finally {
          resumeClaim?.release();
        }
      },
    );

  // ---------------------------------------------------------------------------
  // delegate — spawn a cross-type agent (claude/codex/agy) as a LOCAL job (P1)
  // ---------------------------------------------------------------------------

  program
    .command("delegate <type> <task>")
    .description(
      "Delegate a task to a LIVE agent (claude/codex/agy) in a detached tmux session, primed with <task> (passed as a single argv — never shell-concatenated) and with the h2a side-window so the parent/master dialogue works. Returns a job id. Supervise with `h2a jobs`; drain the queue with `h2a jobs conduct`. `--remote` runs the job CONCURRENTLY in a SCW Pod on the shared RWX volume (subPath per job). Beyond the concurrency cap (default 16) the job is QUEUED (pending) and started by the conductor as slots free.",
    )
    .option(
      "--remote [url]",
      "run the job in a SCW Pod (concurrent; isolated by a per-job workspace subPath on the shared RWX volume) instead of a local tmux session; optional control-plane URL (default: the configured remote)",
    )
    .option(
      "--tmux",
      "host the local job in tmux instead of the native PTY host (native is the default)",
    )
    .option(
      "--cwd <path>",
      "run the agent in this directory as-is (default: a dedicated git worktree under .h2a/jobs/<id>/wt when cwd is a repo, else cwd). Local only.",
    )
    .option(
      "--name <label>",
      "job id / tmux slug (letters/digits/_/-; default: <type>-<random>)",
    )
    .option(
      "--headless",
      "run-once-exit batch mode: claude -p / codex exec, stdout→output.log, write result.json, then END the session (no live agent; agy has no headless mode)",
    )
    .option(
      "--on-done <h2a-instance>",
      "h2a instance to notify with a `job.done` envelope when the job ends, and the parent for the decision channel (e.g. claude:remote:abc / claude:job:foo). Alias: --parent.",
    )
    .option(
      "--parent <h2a-instance>",
      "alias of --on-done: the delegating parent's h2a instance (callback + decision recipient)",
    )
    .option(
      "--max-concurrent <n>",
      "concurrency cap for this delegation decision (default: config maxConcurrent / REMOTE_MAX_CONCURRENT / 16). Beyond `running` jobs at the cap, this job is QUEUED (pending).",
    )
    .option(
      "--max-depth <d>",
      "spawn-depth budget granted to this job (clamp 1–3, default 1, à la Hermes). A LOCAL job inherits a DECREMENTED budget via REMOTE_DELEGATE_DEPTH; at 0 a nested `delegate` refuses. With --remote the budget is clamped to 1 (no env channel reaches the Pod yet → a job-in-a-Pod does not re-delegate).",
    )
    .option(
      "--track <wpId>",
      "mirror this job as a track item under workpackage <wpId> (`track item new --parent`, realized on done/failed). Best-effort: skipped silently if track is absent.",
    )
    .option(
      "--model <model>",
      "model override for the spawned agent (claude: --model; codex: -m; agy: --model). E.g. claude-fable-5-2, claude-sonnet-4-6, claude-opus-4-8, gemini-4-carbon, o3.",
    )
    .option(
      "--effort <level>",
      "reasoning-effort override (Claude --effort and Codex model_reasoning_effort accept low|medium|high|xhigh|max).",
    )
    .action(
      async (
        type: string,
        task: string,
        opts: {
          remote?: string | boolean;
          tmux?: boolean;
          cwd?: string;
          name?: string;
          headless?: boolean;
          onDone?: string;
          parent?: string;
          maxConcurrent?: string;
          maxDepth?: string;
          track?: string;
          model?: string;
          effort?: string;
        },
      ) => {
        if (!isDelegateType(type)) {
          process.stderr.write(
            `[h2a] unknown agent type "${type}" (use: claude | codex | agy)\n`,
          );
          process.exitCode = 1;
          return;
        }
        // Which local host runs this job's terminal (native default, --tmux
        // per job, H2A_SESSION_HOST=tmux fleet-wide). Recorded on the job
        // entry so the conductor honors it at (re)launch time.
        const delegateLocalHostKind: "local-tmux" | "local-native" =
          resolveSessionHostKind(opts) === "native"
            ? "local-native"
            : "local-tmux";
        const jobType: DelegateType = type;
        try {
          if (jobType === "vibe") assertVibeKeyringSupervised();
          assertDelegateEffort(jobType, opts.effort);
        } catch (err) {
          process.stderr.write(`[h2a] ${(err as Error).message}\n`);
          process.exitCode = 1;
          return;
        }
        const jobId =
          opts.name ?? `${jobType}-${Math.random().toString(36).slice(2, 8)}`;
        // Parent h2a instance to notify on done + answer decisions (best-effort),
        // exact delegating session (tmux, or the native PTY host running this
        // process) and the parent link, written inside or outside tmux
        // (inc5-5 gap 5). See resolveDelegateLinks.
        const {
          callbackTo,
          delegatorTmuxSession,
          parent: parentLink,
        } = resolveDelegateLinks(opts, {
          tmuxSession: currentTmuxSessionName(),
          nativeSession: currentNativePtySessionName(),
        });
        try {
          assertSafeName(jobId);
        } catch (err) {
          process.stderr.write(`[h2a] ${(err as Error).message}\n`);
          process.exitCode = 1;
          return;
        }

        // --- Spawn-depth guard (P4). A `delegate` invoked FROM a job inherits a
        // budget via REMOTE_DELEGATE_DEPTH; at 0 it must refuse (runaway-tree
        // guard, à la Hermes max_spawn_depth). Top-level: the requested
        // --max-depth (clamped 1–3) is the budget.
        const requestedDepth =
          opts.maxDepth !== undefined
            ? Number.parseInt(opts.maxDepth, 10)
            : undefined;
        const depthBudget = inheritedDepthBudget(requestedDepth, process.env);
        if (!canDelegateAtDepth(depthBudget)) {
          process.stderr.write(
            "[h2a] spawn-depth budget exhausted (REMOTE_DELEGATE_DEPTH=0) — this job has reached its --max-depth and may not delegate further.\n",
          );
          process.exitCode = 1;
          return;
        }

        // --- Concurrency cap (P4). The cap applies to BOTH local and remote
        // (shared RWX is multi-node; no CSI packing limit). Beyond `running`
        // jobs at the cap, ENQUEUE the job (jobState:"pending") instead of
        // launching it; the conductor (`h2a jobs conduct`) starts it later.
        const cap =
          opts.maxConcurrent !== undefined
            ? Number.parseInt(opts.maxConcurrent, 10)
            : (getMaxConcurrent() ?? DEFAULT_MAX_CONCURRENT);
        const effectiveCap =
          Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_MAX_CONCURRENT;

        const isRemote = opts.remote !== undefined && opts.remote !== false;
        // REMOTE depth clamp: no env channel reaches the Pod (see
        // clampRemoteDepthBudget), so a remote job can't enforce a budget > 1 →
        // record AT MOST 1 (a job-in-a-Pod doesn't re-delegate). Local keeps 1–3.
        const recordedDepthBudget = isRemote
          ? clampRemoteDepthBudget(depthBudget)
          : depthBudget;
        let remoteTarget: string | undefined;
        if (isRemote) {
          try {
            remoteTarget = getConfiguredRemote(
              typeof opts.remote === "string" ? opts.remote : undefined,
            );
          } catch (err) {
            process.stderr.write(`[h2a] ${(err as Error).message}\n`);
            process.exitCode = 1;
            return;
          }
        } else if (!tmuxAvailable()) {
          process.stderr.write(
            "[h2a] tmux is not installed locally — local `h2a delegate` needs it (use --remote for a Pod).\n",
          );
          process.exitCode = 1;
          return;
        }

        // Enroll the job FIRST as `pending`, carrying the full queued-launch spec
        // so the conductor can launch it later from the registry alone. Reuses
        // the atomic write. Best-effort: a registry hiccup must not crash the CLI.
        const explicitCwd =
          !isRemote && opts.cwd !== undefined ? resolve(opts.cwd) : undefined;
        try {
          enroll({
            id: jobId,
            tool: jobType,
            kind: isRemote ? "remote" : delegateLocalHostKind,
            cwd: isRemote ? `job-${jobId}` : process.cwd(),
            source: isRemote ? "remote" : "run",
            sessionClass: "background",
            label: jobId,
            role: "job",
            jobState: "pending",
            task,
            headless: opts.headless === true,
            originCwd: process.cwd(),
            ...(!isRemote ? { jobScratchpad: process.env.H2A_SESSION_SCRATCHPAD ?? "" } : {}),
            depthBudget: recordedDepthBudget,
            ...(remoteTarget !== undefined ? { remoteTarget } : {}),
            ...(explicitCwd !== undefined ? { explicitCwd } : {}),
            ...(callbackTo !== undefined ? { callbackTo } : {}),
            ...(parentLink !== undefined ? { parent: parentLink } : {}),
            ...(callbackTo !== undefined && delegatorTmuxSession !== undefined
              ? {
                  delegationOrigin: "cli:h2a-delegate" as const,
                  delegatorInstance: callbackTo,
                  delegatorTmuxSession,
                }
              : {}),
            ...(opts.track !== undefined ? { trackWp: opts.track } : {}),
            ...(opts.model !== undefined ? { model: opts.model } : {}),
            ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
          });
        } catch {
          // registry hiccup must not break the delegation
        }

        // S3 — ATOMICALLY claim a slot: the cap check + the enroll-as-running
        // happen under ONE registry lock, so two concurrent `delegate`s can never
        // both see the same free slot and overshoot the cap. A null claim means
        // the cap is full → the job stays `pending` (queued) for the conductor.
        const claimInput = {
          id: jobId,
          tool: jobType,
          kind: (isRemote ? "remote" : delegateLocalHostKind) as RegistryEntry["kind"],
          cwd: isRemote ? `job-${jobId}` : process.cwd(),
          source: (isRemote ? "remote" : "run") as RegistryEntry["source"],
          sessionClass: "background" as const,
          label: jobId,
          role: "job" as const,
          task,
          headless: opts.headless === true,
          originCwd: process.cwd(),
          ...(!isRemote ? { jobScratchpad: process.env.H2A_SESSION_SCRATCHPAD ?? "" } : {}),
          depthBudget: recordedDepthBudget,
          ...(remoteTarget !== undefined ? { remoteTarget } : {}),
          ...(explicitCwd !== undefined ? { explicitCwd } : {}),
          ...(callbackTo !== undefined ? { callbackTo } : {}),
          ...(parentLink !== undefined ? { parent: parentLink } : {}),
          ...(callbackTo !== undefined && delegatorTmuxSession !== undefined
            ? {
                delegationOrigin: "cli:h2a-delegate" as const,
                delegatorInstance: callbackTo,
                delegatorTmuxSession,
              }
            : {}),
          ...(opts.track !== undefined ? { trackWp: opts.track } : {}),
          ...(opts.model !== undefined ? { model: opts.model } : {}),
          ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
        };
        let claimed: RegistryEntry | undefined;
        try {
          claimed = tryClaimSlot(claimInput, effectiveCap);
        } catch {
          // registry hiccup: fall through to an in-memory launch below
          claimed = undefined;
        }
        if (!claimed && listJobs().some((e) => e.id === jobId)) {
          // The entry exists but the cap is full → stay queued.
          process.stderr.write(
            `[h2a] queued job ${jobId} (${jobType}${opts.headless ? " headless" : ""}${isRemote ? " remote" : ""}) — ` +
              `${effectiveCap} concurrent slot(s) busy. Start it with: h2a jobs conduct\n`,
          );
          process.stdout.write(`${jobId}\n`);
          return;
        }
        if (!claimed) {
          // Registry write failed entirely (no entry at all) — fall back to a
          // throwaway in-memory entry so the launch still happens.
          process.stderr.write(
            `[h2a] job ${jobId} not in registry after enroll — launching from an in-memory spec\n`,
          );
        }
        const launchEntry: RegistryEntry =
          claimed ??
          ({
            id: jobId,
            tool: jobType,
            kind: isRemote ? "remote" : delegateLocalHostKind,
            cwd: process.cwd(),
            enrolledAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString(),
            source: isRemote ? "remote" : "run",
            role: "job",
            jobState: "running",
            task,
            headless: opts.headless === true,
            originCwd: process.cwd(),
            ...(!isRemote ? { jobScratchpad: process.env.H2A_SESSION_SCRATCHPAD ?? "" } : {}),
            depthBudget: recordedDepthBudget,
            ...(remoteTarget !== undefined ? { remoteTarget } : {}),
            ...(explicitCwd !== undefined ? { explicitCwd } : {}),
            ...(callbackTo !== undefined ? { callbackTo } : {}),
            ...(parentLink !== undefined ? { parent: parentLink } : {}),
            ...(callbackTo !== undefined && delegatorTmuxSession !== undefined
              ? {
                  delegationOrigin: "cli:h2a-delegate" as const,
                  delegatorInstance: callbackTo,
                  delegatorTmuxSession,
                }
              : {}),
            ...(opts.track !== undefined ? { trackWp: opts.track } : {}),
            ...(opts.model !== undefined ? { model: opts.model } : {}),
            ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
          } satisfies RegistryEntry);

        const result = await startJob(launchEntry);
        if (!result.started) {
          // The slot was claimed `running` (S3) but the launch failed — release
          // it so it doesn't occupy a slot forever (conductor would otherwise
          // only reclaim it on a later reconcile pass).
          if (claimed) advanceJob(jobId, "failed");
          process.stderr.write(
            `[h2a] failed to start job ${jobId}: ${result.error}\n`,
          );
          process.exitCode = 1;
          return;
        }
        process.stderr.write(
          `[h2a] delegated ${result.target === "remote" ? "REMOTE " : ""}job ${jobId} (${jobType}${opts.headless ? " headless" : ""}) ${result.target === "remote" ? "→ " : "in "}${result.detail}\n` +
            `[h2a] supervise: h2a jobs status ${jobId}` +
            (opts.headless ? "" : `   attach: h2a jobs attach ${jobId}`) +
            "\n",
        );
        process.stdout.write(`${jobId}\n`);
      },
    );

  // ---------------------------------------------------------------------------
  // agents — read-only projection over jobs + local tmux sessions
  // ---------------------------------------------------------------------------

  const agentsCommand = program
    .command("agents")
    .description(
      "Project remote-visible agents (read-only; not objective-state authoritative).",
    );

  const buildAgentsProjection = () =>
    projectRemoteAgents({ jobs: listJobs(), localRows: listLocalForLs() });

  agentsCommand
    .command("ls")
    .option("--json", "emit a JSON envelope", true)
    .description("List projected agents as a stable JSON envelope.")
    .action(() => {
      process.stdout.write(
        `${JSON.stringify(buildAgentsProjection(), null, 2)}\n`,
      );
    });

  agentsCommand
    .command("inspect")
    .argument(
      "<id>",
      "agent id, job id, tmux session, remote session, h2a instance or label",
    )
    .option("--json", "emit a JSON envelope", true)
    .description("Inspect one projected agent as a stable JSON envelope.")
    .action((id: string) => {
      const projection = buildAgentsProjection();
      const agent = findProjectedAgent(projection.agents, id);
      if (!agent) {
        process.stderr.write(
          `[h2a] no projected agent \"${id}\" (see: h2a agents ls --json)\n`,
        );
        process.exitCode = 1;
        return;
      }
      const inspect = projectRemoteAgentInspect(agent);
      // Enrich with the tmux LAUNCH CONTEXT (gateway on/off, model-map, h2a command, resume)
      // recorded on the session — so `h2a agents inspect` shows WHICH options started it.
      const ctx = agent.tmuxSession
        ? readLaunchContext(agent.tmuxSession)
        : undefined;
      const out = ctx ? { ...inspect, launchContext: ctx } : inspect;
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    });

  // ---------------------------------------------------------------------------
  // jobs — supervise delegated jobs (ls / status / attach / logs)
  // ---------------------------------------------------------------------------

  const jobsCommand = program
    .command("jobs")
    .description("Supervise delegated agent jobs (see `h2a delegate`).");

  const jobLive = (e: ReturnType<typeof listJobs>[number]): boolean =>
    isLive(e);

  // S1 — resolve the `actor.instance` a job envelope MUST carry to be trusted,
  // off the registry: `job.done`/`decision.requested` (ABOUT the job) must come
  // FROM the job's own agent (jobInstance); `decision.reply` (FROM the parent)
  // must come from the job's recorded parent (callbackTo). Unknown job → undefined
  // → the envelope is rejected (fail closed). Used to drop forged cross-job
  // envelopes from the shared RWX inbox before they reach the decision logic.
  const expectedInstanceOf: ExpectedInstanceResolver = (jobId, type) => {
    const read = loadRegistry();
    // Unknown registry read → undefined → the envelope is REJECTED (the
    // same fail-closed arm as an unknown job): an unreadable registry never
    // authenticates anything.
    const job =
      read.state === "ok"
        ? read.entries.find((e) => e.id === jobId && e.role === "job")
        : undefined;
    if (!job) return undefined;
    if (type === "decision.reply") return parentInstance(job);
    return jobInstance(job);
  };
  /** Read the local inbox and AUTHENTICATE job envelopes (best-effort: [] on error). */
  const readAuthedInbox = () => {
    try {
      return authenticateJobEnvelopes(readInboxEnvelopes(), expectedInstanceOf);
    } catch {
      return [];
    }
  };

  // Best-effort: realize the track mirror item when a job reaches a terminal
  // state. Skipped silently when the job carries no `trackWp` or track is absent.
  const realizeTrackMirror = (job: RegistryEntry): void => {
    if (!job.trackWp) return;
    runTrackMirror(
      trackItemRealizeArgs({ id: job.id }),
      job.originCwd ?? process.cwd(),
    );
  };

  // Reliability slice 1 — read the LAST ~60 lines of a HEADLESS job's output.log
  // (under its ORIGIN cwd, like every other artifact). Best-effort: a missing /
  // unreadable log returns "" (→ no throttle). Bounded read for the tail only.
  const readJobLogTail = (job: RegistryEntry): string => {
    try {
      const logPath = jobArtifactPath(job.originCwd ?? process.cwd(), job.id, "output.log", job.jobScratchpad);
      const full = readFileSync(logPath, "utf8");
      const lines = full.split(/\r?\n/);
      return lines
        .slice(Math.max(0, lines.length - THROTTLE_TAIL_LINES))
        .join("\n");
    } catch {
      return "";
    }
  };

  /**
   * Reliability slice 1 — classify a finished HEADLESS LOCAL job's tail and, on a
   * transient provider rate-limit, record the throttle (running → `throttled`
   * with attempt++/backoff `nextRetryAt`), OR fail it `rate-limited` once the
   * 6-attempt cap is spent. Returns true when it HANDLED the job (so reconcile
   * skips its normal terminal path), false when it was not a throttle.
   *
   * Mutates the registry under `withRegistryLock` (atomic transition + bookkeeping
   * in one critical section). On the terminal cap-exceeded path it emits the
   * best-effort `job.done` + realizes the track mirror, like the normal path.
   */
  const maybeRecordThrottle = (job: RegistryEntry): boolean => {
    const verdict = detectThrottle(readJobLogTail(job), job.tool);
    if (!verdict.throttled) return false;
    const nowMs = Date.now();
    const prior = job.throttle
      ? { attempts: job.throttle.attempts, firstAt: job.throttle.firstAt }
      : undefined;
    const step = planThrottleStep({
      prior,
      nowMs,
      // attempts is 0-based for the backoff (first throttle → attempt 0).
      delayMs: jitteredBackoffMs(prior?.attempts ?? 0),
      ...(verdict.signature !== undefined
        ? { signature: verdict.signature }
        : {}),
    });
    if (step.action === "fail") {
      const advanced = advanceJob(job.id, "failed");
      if (advanced) {
        process.stderr.write(
          `[h2a] job ${job.id} (${job.tool}) failed: rate-limited ` +
            `(gave up after ${job.throttle?.attempts ?? THROTTLE_MAX_ATTEMPTS} resume attempts)\n`,
        );
        emitJobDone(advanced, { state: "failed" });
        realizeTrackMirror(advanced);
      }
      return true;
    }
    // running → throttled, persisting the backoff bookkeeping atomically.
    const info: ThrottleInfo = {
      attempts: step.attempts,
      firstAt: step.firstAt,
      nextRetryAt: step.nextRetryAt,
      ...(step.signature !== undefined
        ? { lastSignature: step.signature }
        : {}),
    };
    const path = resolveRegistryPath();
    const ok = withRegistryLock(path, (entries) => {
      const e = entries.find((x) => x.id === job.id && x.role === "job");
      if (!e || (e.jobState ?? "pending") !== "running") {
        return { entries, result: false, save: false };
      }
      e.jobState = "throttled";
      e.throttle = info;
      e.lastSeenAt = new Date(nowMs).toISOString();
      return { entries, result: true };
    });
    if (ok) {
      process.stderr.write(
        `[h2a] job ${job.id} (${job.tool}) throttled (${verdict.signature ?? "rate-limited"}) — ` +
          `attempt ${step.attempts}/${THROTTLE_MAX_ATTEMPTS}, resume at ${step.nextRetryAt}\n`,
      );
    }
    return ok;
  };

  // Persist the terminal state of jobs whose runtime has ended:
  //  - LOCAL: a HEADLESS job that wrote a result.json reconciles to its real
  //    done/failed; any other dead-but-still-"running" job (interactive
  //    crashed/finished) reconciles to failed.
  //  - REMOTE (P2): the registry reports `kind:"remote"` as live ALWAYS (it
  //    can't probe the cluster), so we reconcile against `listRemoteSessions` —
  //    a remote job whose Pod is no longer listed has ended (→ result.json's
  //    state if present, else failed). Fetched ONCE, only when there is a
  //    non-terminal remote job; a control-plane hiccup must not break `jobs`.
  // Makes the registry the source of truth; the pure reconcilers are display
  // fallbacks. Returns the freshly-reloaded jobs.
  const reconcileJobs = async (): Promise<ReturnType<typeof listJobs>> => {
    // Local: tmux/pid liveness (no cluster call). On a terminal transition,
    // emit a best-effort `job.done` to the parent (headless/codex/agy + a
    // crashed interactive job). The claude SessionEnd hook covers the normal
    // interactive case; the file name is stable so a double-emit is a no-op.
    for (const job of listJobs()) {
      if (job.kind === "remote") continue;
      const state = job.jobState ?? "pending";
      // A `pending` job is QUEUED, not launched: it has no tmux session yet, so
      // its non-liveness must NOT be read as a crash. A `throttled` job has
      // DELIBERATELY finished its run and is awaiting the conductor's backoff
      // resume — its non-liveness is expected, NOT a crash. Both are owned by the
      // conductor pass; skip them here (reliability slice 1).
      if (
        state === "pending" ||
        state === "throttled" ||
        state === "done" ||
        state === "failed"
      )
        continue;
      if (jobLive(job)) continue;
      // H2 — result.json was written under the job's ORIGIN cwd (HEADLESS_WRAPPER
      // → jobDir(originCwd)); a conductor running from a DIFFERENT cwd must read
      // it there, not at its own process.cwd() (which would always miss → force
      // `failed` on a successful exit). Same fix at every readJobResult site.
      const result = readJobResult(job.originCwd ?? process.cwd(), job.id, undefined, job.jobScratchpad);

      // Reliability slice 1 — RATE-LIMIT detection for HEADLESS LOCAL jobs. A
      // headless job that finished with a NON-success result may have hit a
      // transient provider rate-limit rather than a real failure. Read the tail
      // of its output.log and classify; on a throttle, transition to `throttled`
      // (keeping its slot) with backoff bookkeeping instead of failing it.
      //
      // TODO(phase-2): the same detection applies to INTERACTIVE tmux jobs (read
      // the pane via capturePane, nudge via send-keys behind an attached-pane
      // guard) and to REMOTE jobs (kubectl-exec/logs tail in reconcileRemoteJobs).
      // Both are deliberately OUT of this slice.
      if (
        job.headless === true &&
        job.kind === "local-tmux" &&
        (result === undefined || result.state === "failed")
      ) {
        // handled === true when the job was moved to `throttled` (awaiting the
        // backoff resume) OR failed with the rate-limited reason after the cap —
        // either way reconcile must not re-fail/re-emit it.
        const handled = maybeRecordThrottle(job);
        if (handled) continue;
      }

      const advanced = advanceJob(job.id, result?.state ?? "failed");
      if (advanced) {
        emitJobDone(advanced, {
          state: advanced.jobState ?? "failed",
          ...(result?.exitCode !== undefined
            ? { exitCode: result.exitCode }
            : {}),
        });
        realizeTrackMirror(advanced);
      }
    }
    // Remote: reconcile against the control-plane session list. Skip `pending`
    // (queued, no Pod yet) — only RUNNING remote jobs are checked against live.
    const remoteJobs = listJobs().filter(
      (j) => j.kind === "remote" && (j.jobState ?? "pending") === "running",
    );
    if (remoteJobs.length > 0) {
      try {
        const url = getConfiguredRemote();
        const live = await listRemoteSessions(url);
        const liveIds = new Set(live.map((s) => s.id));
        for (const t of reconcileRemoteJobs(remoteJobs, liveIds, (j) =>
          readJobResult(j.originCwd ?? process.cwd(), j.id, undefined, j.jobScratchpad),
        )) {
          const advanced = advanceJob(t.id, t.to);
          // Drop the callback into the LOCAL inbox; `h2a bridge` carries it to
          // the parent's Pod if the parent is remote (idempotent by file name).
          if (advanced) {
            emitJobDone(advanced, { state: advanced.jobState ?? t.to });
            realizeTrackMirror(advanced);
          }
        }
      } catch {
        // no remote configured / unreachable → leave remote jobs as-is
      }
    }
    // M2 — SWEEP: a backstop for jobs the liveness reconcile above could NOT
    // resolve (e.g. a remote job whose control-plane was unreachable, or a
    // no-pid local entry isLive optimistically trusts). A `running` job that is
    // NOT live, has NO result.json, and is older than the (generous, configurable)
    // max age is failed so it stops occupying a concurrency slot forever.
    const maxAgeMs = getJobMaxAgeHours() * 3600_000;
    for (const id of sweepStaleJobs(listJobs(), {
      isJobLive: jobLive,
      hasResult: (j) =>
        readJobResult(j.originCwd ?? process.cwd(), j.id, undefined, j.jobScratchpad) !== undefined,
      maxAgeMs,
    })) {
      const advanced = advanceJob(id, "failed");
      if (advanced) {
        emitJobDone(advanced, { state: "failed" });
        realizeTrackMirror(advanced);
      }
    }
    return listJobs();
  };

  jobsCommand
    .command("ls")
    .description(
      "List delegated jobs (id/type/state/age/cwd), live state reconciled against tmux (local) and the control-plane session list (remote).",
    )
    .action(async () => {
      const jobs = await reconcileJobs();
      const rows = buildJobRows(jobs, jobLive, Date.now());
      process.stdout.write(`${renderJobsTable(rows)}\n`);
      // M3 — warn (don't self-heal) when queued jobs have no conductor draining.
      const advisory = conductorAdvisory(jobs, conductorRunning());
      if (advisory) process.stderr.write(`${advisory}\n`);
      // Slice 2 — creds reliability advisories (detection only, never act).
      const supWarn = supervisorStalenessAdvisory();
      if (supWarn) process.stderr.write(`${supWarn}\n`);
      const claudeWarn = localClaudeExpiryAdvisory();
      if (claudeWarn) process.stderr.write(`${claudeWarn}\n`);
    });

  jobsCommand
    .command("leases")
    .description(
      "Session slot leases (machine-scoped): who holds a concurrency slot, when it last proved it was working, and which slots are reclaimable. READ-ONLY — it kills nothing and frees nothing.",
    )
    .option(
      "--probe",
      "before reporting, run one supervising pass: beat the leases of sessions whose pane is burning CPU, record the others",
    )
    .option(
      "--audit",
      "run one on-demand fleet-wide read-back audit (one tmux FORMAT call and one /proc scan)",
    )
    .action((opts: { probe?: boolean; audit?: boolean }) => {
      const now = new Date().toISOString();
      if (opts.probe === true) superviseSessionLeases(listJobs(), now);
      const audit = opts.audit === true ? auditLiveSessionLeases(listJobs(), now) : undefined;
      const store = sessionLeaseStore();
      const leases = store.readAll();
      if (leases.length === 0) {
        process.stdout.write("no session leases\n");
        return;
      }
      const nowMs = Date.parse(now);
      const rows = leases
        .slice()
        .sort((a, b) => Date.parse(a.heartbeatAt) - Date.parse(b.heartbeatAt))
        .map((lease) => {
          const idle = nowMs - Date.parse(lease.heartbeatAt);
          const state = audit
            ? isSessionLeaseAlive(lease, audit.procView, now)
              ? "held"
              : "RECLAIMABLE"
            : isSessionLeaseAbandoned(lease, now)
              ? "RECLAIMABLE"
              : "held";
          return (
            `${lease.sessionId.padEnd(24)} ${state.padEnd(12)} ` +
            `idle ${formatIdle(idle).padEnd(7)} ttl ${formatIdle(lease.ttlMs).padEnd(6)} ` +
            `holder ${lease.holder}`
          );
        });
      process.stdout.write(`${rows.join("\n")}\n`);
      const reclaimable = audit
        ? reclaimProposals(leases, now, audit.procView).length
        : reclaimProposals(leases, now).length;
      if (reclaimable > 0) {
        process.stderr.write(
          `[h2a] ${reclaimable} slot(s) reclaimable — free one with: h2a jobs reclaim <id> ` +
            "(the session's tmux window is left running and can still be attached)\n",
        );
      }
      if (audit) {
        if (audit.reaped.length > 0) {
          process.stderr.write(`[h2a] audit reaped prior-boot lease(s): ${audit.reaped.join(", ")}\n`);
        }
        if (audit.missingStatusSurface.length > 0) {
          process.stderr.write(
            `[h2a] audit status-surface drift: ${audit.missingStatusSurface.join(", ")}\n`,
          );
        }
      }
    });

  jobsCommand
    .command("reclaim <id>")
    .description(
      "Free the concurrency SLOT of a session that stopped working (its lease is abandoned): the job is marked terminal and its lease released. It does NOT kill anything — the tmux session keeps running and stays attachable. Refuses while the lease is still being beaten.",
    )
    .action((id: string) => {
      const now = new Date().toISOString();
      const store = sessionLeaseStore();
      let lease = store.forSession(id);
      if (!lease) {
        process.stderr.write(
          `[h2a] no session lease for "${id}" — nothing to reclaim (see: h2a jobs leases)\n`,
        );
        process.exitCode = 1;
        return;
      }
      const procView = readFleetProcView();
      if (isSessionLeaseDeadBoot(lease, procView)) {
        store.reapDeadBootLeases(procView);
        process.stdout.write(`reaped ${id} — lease belonged to a prior boot\n`);
        return;
      }
      // The one guard that matters: a session still proving it works keeps its
      // slot, whatever the operator believes. Reclaiming is not arbitration.
      if (isSessionLeaseAlive(lease, procView, now)) {
        const idle = Date.parse(now) - Date.parse(lease.heartbeatAt);
        process.stderr.write(
          `[h2a] refusing to reclaim ${id}: its lease still beats (last proof of work ` +
            `${formatIdle(idle)} ago, TTL ${formatIdle(lease.ttlMs)}). It is working.\n`,
        );
        process.exitCode = 1;
        return;
      }
      const job = listJobs().find((e) => e.id === id);
      const advanced = job ? advanceJob(id, "failed", undefined, "reclaimed") : undefined;
      if (!advanced || (!job?.tmuxSession && !job?.remoteId)) recordLane({ id, cwd: job?.kind === "remote" ? null : job?.cwd ?? lease.workspace ?? null, close_reason: "reclaimed" });
      try {
        store.release({ sessionId: id, token: lease.token });
      } catch (err) {
        process.stderr.write(`[h2a] lease release failed: ${(err as Error).message}\n`);
      }
      process.stdout.write(
        `reclaimed ${id} — slot freed after ` +
          `${formatIdle(Date.parse(now) - Date.parse(lease.heartbeatAt))} without work\n`,
      );
      process.stderr.write(
        `[h2a] the session was NOT killed: ${job?.tmuxSession ?? "its tmux session"} is still running ` +
          `(h2a jobs attach ${id}). ` +
          (advanced === undefined
            ? "No registry entry to advance — only the lease was released.\n"
            : "The job is recorded terminal so the conductor can admit queued work.\n"),
      );
    });

  jobsCommand.command("lanes").description("Read the workspace lane journal as JSON.")
    .action(() => { process.stdout.write(`${JSON.stringify(queryLanes(), null, 2)}\n`); });
  jobsCommand
    .command("status <id>")
    .description(
      "Show a job's detail (+ output.log / result.json paths for headless jobs).",
    )
    .action(async (id: string) => {
      await reconcileJobs();
      const job = listJobs().find((e) => e.id === id);
      if (!job) {
        process.stderr.write(`[h2a] no job "${id}" (see: h2a jobs ls)\n`);
        process.exitCode = 1;
        return;
      }
      const live = jobLive(job);
      // H2 — the job's artifacts (result.json/output.log) live under its ORIGIN
      // cwd, not the cwd `jobs status` happens to run from.
      const origin = job.originCwd ?? process.cwd();
      // awaiting-decision is a DISPLAY state (an unanswered decision.requested
      // for this job in the local h2a inbox), surfaced over the persisted state
      // for a still-running job. Best-effort: a missing/unreadable inbox is no
      // decision pending. Reads the inbox once.
      let displayState: string = job.jobState ?? "pending";
      if ((displayState === "running" || displayState === "pending") && live) {
        // Authenticate envelopes (S1): a forged decision.requested for this job
        // from a neighbour pod must not flip the display state.
        if (isAwaitingDecision(id, readAuthedInbox())) {
          displayState = "awaiting-decision";
        }
      }
      const lines = [
        `id:      ${job.id}`,
        `type:    ${job.tool}`,
        `target:  ${job.kind === "remote" ? "remote" : "local"}`,
        `state:   ${displayState}${live ? " (live)" : ""}`,
        `cwd:     ${job.cwd}`,
        job.kind === "remote"
          ? `session: ${job.remoteId ?? "-"}`
          : `tmux:    ${job.tmuxSession ?? "-"}`,
        `task:    ${job.task ?? "-"}`,
        `parent:  ${parentInstance(job) ?? "-"}`,
        `started: ${job.enrolledAt}`,
      ];
      const resultPath = jobArtifactPath(origin, id, "result.json", job.jobScratchpad);
      const logPath = jobArtifactPath(origin, id, "output.log", job.jobScratchpad);
      if (existsSync(resultPath)) lines.push(`result:  ${resultPath}`);
      if (existsSync(logPath)) lines.push(`output:  ${logPath}`);
      process.stdout.write(`${lines.join("\n")}\n`);
    });

  jobsCommand
    .command("attach <id>")
    .description(
      "Attach into the job's tmux session (Ctrl-b d to detach). Remote jobs exec into the Pod's tmux, like `h2a attach <id> --exec`.",
    )
    .action(async (id: string) => {
      const job = listJobs().find((e) => e.id === id);
      // REMOTE job (P2): exec into the Pod's tmux over the configured tunnel,
      // reusing the same path as `h2a attach <id> --exec`.
      if (job?.kind === "remote") {
        const remoteId = job.remoteId;
        if (!remoteId) {
          process.stderr.write(
            `[h2a] remote job "${id}" has no session id recorded (see: h2a jobs status ${id})\n`,
          );
          process.exitCode = 1;
          return;
        }
        const tunnel = getTunnel();
        if (!tunnel) {
          process.stderr.write(
            "[h2a] attaching a remote job needs a tunnel configured (h2a config tunnel …)\n",
          );
          process.exitCode = 1;
          return;
        }
        try {
          await ensureConnected(getConfiguredRemote());
        } catch {
          // best-effort: the kubectl exec below works off the tunnel regardless
        }
        process.stderr.write(
          `[h2a] exec-attaching into Pod tmux for job ${id} (${remoteId}) (Ctrl-b d to detach)\n`,
        );
        process.exitCode = attachPodTmux(tunnel, remoteId);
        return;
      }
      // LOCAL job (P1): attach into the detached tmux session.
      const localTarget = resolveLocalSession(job?.tmuxSession ?? id);
      if (localTarget.kind === "ambiguous") {
        reportAmbiguousLocalTarget(
          id,
          "jobs attach",
          localTarget.sessions.map((s) => s.name),
        );
        process.exitCode = 1;
        return;
      }
      if (localTarget.kind !== "found") {
        process.stderr.write(
          `[h2a] no live tmux session for job "${id}" (it may have ended; see: h2a jobs status ${id})\n`,
        );
        process.exitCode = 1;
        return;
      }
      process.exitCode = attachLocalSession(localTarget.session.name);
    });

  jobsCommand
    .command("logs <id>")
    .description(
      "Tail a job's output: output.log (headless) or the tmux pane capture (interactive).",
    )
    .action((id: string) => {
      const job = listJobs().find((e) => e.id === id);
      if (!job) {
        // Match `jobs attach`: an exact local tmux name (or a unique bare slug)
        // is still useful even when it is not a delegated-job registry id.
        const localTarget = resolveLocalSession(id);
        if (localTarget.kind === "ambiguous") {
          reportAmbiguousLocalTarget(
            id,
            "jobs logs",
            localTarget.sessions.map((s) => s.name),
          );
          process.exitCode = 1;
          return;
        }
        if (localTarget.kind === "found") {
          const pane = capturePane(localTarget.session.name);
          if (pane) {
            process.stdout.write(pane);
            return;
          }
          process.stderr.write(
            `[h2a] no logs for local tmux session "${id}" (the tmux pane is gone)\n`,
          );
          process.exitCode = 1;
          return;
        }
        process.stderr.write(`[h2a] no job "${id}" (see: h2a jobs ls)\n`);
        process.exitCode = 1;
        return;
      }
      // H2 — output.log lives under the job's ORIGIN cwd, not this process's cwd.
      const logPath = jobArtifactPath(job.originCwd ?? process.cwd(), id, "output.log", job.jobScratchpad);
      if (existsSync(logPath)) {
        process.stdout.write(readFileSync(logPath, "utf8"));
        return;
      }
      // REMOTE job: the output lives in the Pod's tmux, not a local pane.
      if (job.kind === "remote") {
        process.stderr.write(
          `[h2a] remote job "${id}" runs in a Pod — view it live with: h2a jobs attach ${id}\n`,
        );
        process.exitCode = 1;
        return;
      }
      const localTarget = resolveLocalSession(job.tmuxSession ?? id);
      if (localTarget.kind === "ambiguous") {
        reportAmbiguousLocalTarget(
          id,
          "jobs logs",
          localTarget.sessions.map((s) => s.name),
        );
        process.exitCode = 1;
        return;
      }
      const pane =
        localTarget.kind === "found"
          ? capturePane(localTarget.session.name)
          : "";
      if (pane) {
        process.stdout.write(pane);
        return;
      }
      process.stderr.write(
        `[h2a] no logs for job "${id}" (no output.log and the tmux pane is gone)\n`,
      );
      process.exitCode = 1;
    });

  // P3 — the decision channel (h2a). A delegated INTERACTIVE job can emit a
  // `decision.requested` envelope; the parent lists them here and answers with
  // `decide`. Both ride the local h2a inbox + `h2a relay bridge` to the Pod.
  jobsCommand
    .command("decisions")
    .description(
      "List unanswered `decision.requested` envelopes from delegated jobs (read from the local h2a inbox), with the asking job id and its question.",
    )
    .action(() => {
      // Authenticate first (S1): a forged decision.requested (wrong actor) for a
      // neighbour's job must not show up here, and a forged decision.reply must
      // not silently mark a real request answered.
      let envelopes;
      try {
        envelopes = authenticateJobEnvelopes(
          readInboxEnvelopes(),
          expectedInstanceOf,
        );
      } catch (error) {
        process.stderr.write(
          `[h2a] cannot read the h2a inbox: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}\n`,
        );
        process.exitCode = 1;
        return;
      }
      const replied = repliedDecisionJobIds(envelopes);
      const pending = pendingDecisions(envelopes, replied);
      process.stdout.write(`${renderPendingDecisions(pending)}\n`);
    });

  jobsCommand
    .command("decide <jobId> <answer>")
    .description(
      "Answer a job's `decision.requested`: write a `decision.reply` envelope into the job's h2a inbox (carried to its Pod by `h2a relay bridge`). <answer> is a single argv — never shell-concatenated.",
    )
    .option(
      "--from <h2a-instance>",
      "parent/master h2a instance to attribute the reply to (default: the job's recorded parent, else `remote:cli`)",
    )
    .action((jobId: string, answer: string, opts: { from?: string }) => {
      try {
        assertSafeName(jobId);
      } catch (err) {
        process.stderr.write(`[h2a] ${(err as Error).message}\n`);
        process.exitCode = 1;
        return;
      }
      const job = listJobs().find((e) => e.id === jobId);
      if (!job) {
        process.stderr.write(
          `[h2a] no job "${jobId}" (see: h2a jobs ls)\n`,
        );
        process.exitCode = 1;
        return;
      }
      const from = opts.from ?? parentInstance(job) ?? "remote:cli";
      const envelope = buildDecisionReply({
        job,
        parentInstance: from,
        answer,
      });
      try {
        const { path, written } = dropEnvelope(
          envelope,
          envelopeFileName("decision.reply", jobId, Date.now()),
        );
        process.stderr.write(
          `[h2a] decision.reply for ${jobId} → ${envelope.to}` +
            `${written ? "" : " (already present, not overwritten)"}\n` +
            `[h2a] envelope: ${path}\n` +
            `[h2a] delivered to the job's Pod on the next: h2a relay bridge\n`,
        );
      } catch (error) {
        process.stderr.write(
          `[h2a] failed to write decision.reply: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}\n`,
        );
        process.exitCode = 1;
      }
    });

  // Reliability slice 1 — the AIMD effective cap CARRIES ACROSS passes (the
  // conductor's `--watch` loop calls conductPass repeatedly). `undefined` on the
  // first pass means "start fully open at the configured cap".
  let aimdLastCap: number | undefined;

  // Collect recent throttle-event timestamps from the registry for the AIMD
  // breaker: each job that has a `throttle` record contributes its most recent
  // throttle moment — `lastSeenAt` while it is still `throttled` (the instant it
  // entered), else `throttle.firstAt`. The pure `aimdEffectiveCap` windows them.
  const recentThrottleEvents = (
    jobs: ReadonlyArray<RegistryEntry>,
  ): string[] => {
    const out: string[] = [];
    for (const j of jobs) {
      if (j.role !== "job" || !j.throttle) continue;
      out.push(
        (j.jobState ?? "pending") === "throttled"
          ? j.lastSeenAt
          : j.throttle.firstAt,
      );
    }
    return out;
  };

  // P4 — the CONDUCTOR. A single pass: (a) reconcile job state (consume finished
  // jobs → frees a slot + emits job.done + realizes the track mirror), (a') RESUME
  // throttled jobs whose backoff elapsed (reliability slice 1), (b) start
  // `pending` jobs while `running < effectiveCap`, via the SAME `startJob` path
  // delegate uses. The effectiveCap is the AIMD breaker's output (halve on a
  // throttle burst, restore +1 per clean pass). With `--watch <min>` it loops in
  // the FOREGROUND (dedicated tmux window, like `h2a bridge --watch`), no daemon.
  // SIGINT → clean exit 0.
  const conductPass = async (
    cap: number,
  ): Promise<{ started: number; finished: number }> => {
    const before = listJobs();
    const terminalBefore = before.filter(
      (j) => j.jobState === "done" || j.jobState === "failed",
    ).length;
    // (a) reconcile (also classifies throttles, emits job.done + realizes track
    // mirror on terminal). After this, freshly-throttled jobs are `throttled`.
    const after = await reconcileJobs();
    const terminalAfter = after.filter(
      (j) => j.jobState === "done" || j.jobState === "failed",
    ).length;
    const finished = Math.max(0, terminalAfter - terminalBefore);

    // (a') RESUME throttled jobs whose backoff window has elapsed (HEADLESS LOCAL
    // only). A resumed job goes throttled → running and re-occupies its slot; if
    // it throttles again, reconcile bumps `attempts` (cap enforced there).
    const nowMs = Date.now();
    let resumed = 0;
    for (const job of after) {
      if (job.role !== "job" || (job.jobState ?? "pending") !== "throttled")
        continue;
      if (!isThrottleResumeDue(job.throttle, nowMs)) continue;
      // TODO(phase-2): an interactive throttled job would resume via send-keys
      // (attached-pane guard), and a remote one via the control-plane — both out
      // of this slice; resumeThrottledJob refuses anything but headless-local.
      const r = resumeThrottledJob(job);
      if (r.started) {
        resumed += 1;
        process.stderr.write(
          `[h2a] conduct: resumed throttled ${job.id} (${job.tool}) in ${r.detail}\n`,
        );
      } else {
        process.stderr.write(
          `[h2a] conduct: could not resume throttled ${job.id}: ${r.error}\n`,
        );
      }
    }

    // AIMD effective cap: a provider rate-limit is account-wide, so admit FEWER
    // new pending jobs when throttles are bursting. Throttled/running jobs keep
    // their slots regardless (occupiesSlot); this only governs NEW admissions.
    const refreshed = listJobs();
    const effectiveCap = aimdEffectiveCap(
      cap,
      recentThrottleEvents(refreshed),
      nowMs,
      aimdLastCap,
    );
    aimdLastCap = effectiveCap;
    if (effectiveCap < cap) {
      process.stderr.write(
        `[h2a] conduct: AIMD breaker — admitting up to ${effectiveCap}/${cap} (rate-limit pressure)\n`,
      );
    }

    // (a'') SESSION LEASES — beat what is working, and REPORT what has stopped.
    // A finished-but-alive session is invisible to (a): it is `isJobLive`, so
    // reconcile and the stale sweep both skip it, and it keeps its slot for as
    // long as it stays alive. The lease pass is the only thing here that reads
    // inactivity rather than death. It proposes; it never frees a slot itself.
    try {
      const supervision = superviseSessionLeases(refreshed);
      for (const proposal of supervision.proposals) {
        process.stderr.write(
          `[h2a] conduct: ${proposal.sessionId} has held its slot without working for ` +
            `${formatIdle(proposal.idleMs)} (holder ${proposal.holder}, TTL ${formatIdle(proposal.ttlMs)}). ` +
            `NOT killed — inspect it with: h2a jobs attach ${proposal.sessionId}   ` +
            `free the slot with: h2a jobs reclaim ${proposal.sessionId}\n`,
        );
      }
    } catch {
      // the lease store is advisory: a failure here must not stop the conductor
    }

    // (b) start pending jobs under the EFFECTIVE cap (oldest-first FIFO).
    let started = 0;
    for (const id of planNextStarts(refreshed, effectiveCap)) {
      const job = listJobs().find((e) => e.id === id);
      if (!job) continue;
      const result = await startJob(job);
      if (result.started) {
        started += 1;
        process.stderr.write(
          `[h2a] conduct: started ${id} (${job.tool}) ${result.target === "remote" ? "→ " : "in "}${result.detail}\n`,
        );
      } else {
        // A launch failure fails the job (frees nothing it didn't hold) so the
        // queue keeps moving; the error is recorded on stderr.
        advanceJob(id, "failed");
        process.stderr.write(
          `[h2a] conduct: failed to start ${id}: ${result.error}\n`,
        );
      }
    }
    // Count a resume as "started" work for the pass recap.
    return { started: started + resumed, finished };
  };

  jobsCommand
    .command("conduct")
    .description(
      "Conductor: reconcile job state, consume finished jobs, and START queued (pending) jobs while running < cap — the SAME launch path as `h2a delegate`. One pass by default; `--watch <min>` loops in the FOREGROUND (run in a dedicated tmux window, no daemon; Ctrl-C to stop).",
    )
    .option(
      "--watch <minutes>",
      "loop in the foreground every <minutes> (whole number >= 1); without it, runs a single pass and exits",
    )
    .option(
      "--max-concurrent <n>",
      "concurrency cap (default: config maxConcurrent / REMOTE_MAX_CONCURRENT / 16)",
    )
    .option(
      "--max-depth <d>",
      "spawn-depth budget recorded for jobs this conductor starts (clamp 1–3, default: each job's recorded budget)",
    )
    .action(
      async (opts: {
        watch?: string;
        maxConcurrent?: string;
        maxDepth?: string;
      }) => {
        const capRaw =
          opts.maxConcurrent !== undefined
            ? Number.parseInt(opts.maxConcurrent, 10)
            : (getMaxConcurrent() ?? DEFAULT_MAX_CONCURRENT);
        const cap =
          Number.isFinite(capRaw) && capRaw > 0
            ? capRaw
            : DEFAULT_MAX_CONCURRENT;
        // `--max-depth` here clamps the budget the conductor re-stamps on the
        // jobs it starts (a job enrolled by a parent already carries its budget;
        // this only matters for jobs the conductor may re-stamp). Validate it.
        if (opts.maxDepth !== undefined) {
          clampDepth(Number.parseInt(opts.maxDepth, 10));
        }
        const minutes =
          opts.watch === undefined ? undefined : parseWatchMinutes(opts.watch);
        if (minutes === undefined) {
          const { started, finished } = await conductPass(cap);
          process.stderr.write(
            `[h2a] conduct: cap ${cap} — ${started} started, ${finished} finished\n`,
          );
          return;
        }
        process.stderr.write(
          `[h2a] conducting (cap ${cap}, every ${minutes} min) — Ctrl-C to stop\n`,
        );
        process.exitCode = await conductLoop(minutes, () => conductPass(cap));
      },
    );

  // ---------------------------------------------------------------------------
  // WP10 — conductor-launch: handle h2a `conductor-launch-request` envelopes.
  //
  // h2a (a2a-cli, h2a 0.68.0) EMITS an envelope into remote's h2a inbox when a
  // workspace has stalled work AND no live conductor; h2a NEVER spawns — remote
  // executes. We read the freshest unprocessed envelope, decide (idempotency vs
  // our own job registry + a best-effort `h2a discover`, per-workspace cooldown,
  // host availability on PATH), and LAUNCH a conductor via the SAME delegation
  // path (`startJob`) — gated by `--confirm` (else dry-run). The launched
  // conductor's task tells it to claim the conductor role at boot.
  //
  // Reversible defaults (documented here + in conductor-launch.ts):
  //  - jobId = `conductor-<first 12 hex of the durable workspace hash>` — stable,
  //    so a relaunch attempt for the SAME workspace reuses the slug and the live
  //    job is found (registry-level idempotency on top of the launch gate).
  //  - host detection = login-shell `command -v` for claude/codex/agy (same probe
  //    as the tmux side-window), default order = the envelope's hostPref.
  //  - durable-id input = git remote origin url if present, else the repo
  //    toplevel (canonicalized). MISMATCH with the envelope's workspaceId is
  //    logged and acts as a guard (flagged for a2a-cli alignment).
  //  - cooldown default = 30 min / workspace; processed-marking = sibling
  //    `.processed` stamp (non-destructive, like dropEnvelope).
  // ---------------------------------------------------------------------------

  /** Durable id of the CURRENT repo: git remote origin url, else toplevel path. */
  const localDurableWorkspaceId = (): string | undefined => {
    try {
      const git = (args: string[]) =>
        spawnSync("git", args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
      // rootCommitSHA = ALL root commits, sorted asc, joined "," (a2a-cli/track algo).
      const roots = git(["rev-list", "--max-parents=0", "HEAD"]);
      if (roots.status !== 0) return undefined;
      const rootCommitSHA = normalizeRootCommits(roots.stdout.split("\n"));
      if (!rootCommitSHA) return undefined;
      // worktreeRelPath = "" for the primary worktree, else basename(git-dir)
      // for a linked one (git-dir !== git-common-dir).
      const dir = git(["rev-parse", "--git-dir"]);
      const common = git(["rev-parse", "--git-common-dir"]);
      const dirPath = dir.status === 0 ? dir.stdout.trim() : "";
      const commonPath = common.status === 0 ? common.stdout.trim() : "";
      const worktreeRelPath =
        dirPath && commonPath && dirPath !== commonPath
          ? basename(dirPath)
          : "";
      return computeDurableWorkspaceId(rootCommitSHA, worktreeRelPath);
    } catch {
      return undefined;
    }
  };

  /**
   * Count conductors we already know to be ALIVE for `workspaceId`:
   *  - our own registry: live `role:"job"` jobs in `running` state whose id is
   *    the deterministic conductor slug for this workspace, PLUS
   *  - h2a's own view (`h2a discover`), best-effort: +1 if it reports one, 0 if
   *    it ran and didn't, ignored entirely when h2a is unavailable.
   */
  const countLiveConductors = (workspaceId: string, slug: string): number => {
    let n = 0;
    for (const job of listJobs()) {
      if (job.role !== "job") continue;
      if ((job.jobState ?? "pending") !== "running") continue;
      if (job.id === slug && isLive(job)) n += 1;
    }
    const h2aSays = h2aReportsLiveConductor(workspaceId);
    if (h2aSays === true) n += 1;
    return n;
  };

  /**
   * Process ONE conductor-launch request. Returns a short outcome for the watch
   * loop's recap. `confirm=false` → DRY-RUN (decide + print, launch nothing, do
   * NOT mark processed so a later `--confirm` run can still act). With confirm,
   * a launched/skipped envelope is marked processed (idempotent stamp).
   */
  const processLaunchRequest = async (
    env: { path: string; request: ConductorLaunchRequest },
    confirm: boolean,
    cooldownMs: number,
  ): Promise<{ launched: boolean; detail: string }> => {
    const { request } = env;
    const slug = `conductor-${request.workspaceId.replace(/^ws:/, "").slice(0, 12)}`;

    // Durable-id alignment guard (flagged for a2a-cli): warn on a mismatch but
    // proceed — the envelope's workspaceId is authoritative for the launch.
    const localId = localDurableWorkspaceId();
    if (localId && localId !== request.workspaceId) {
      process.stderr.write(
        `[h2a] conductor-launch: workspace id mismatch — envelope ${request.workspaceId} vs local ${localId} ` +
          `(proceeding with the envelope's id; align canonicalization with a2a-cli)\n`,
      );
    }

    const liveConductors = countLiveConductors(request.workspaceId, slug);
    const lastLaunchAt = readLastLaunchAt(request.workspaceId);
    const gate = shouldLaunch({
      request,
      liveConductors,
      lastLaunchAt,
      now: Date.now(),
      cooldownMs,
    });
    if (!gate.launch) {
      if (confirm)
        markLaunchEnvelopeProcessed(env.path, `skip: ${gate.reason}`);
      process.stderr.write(
        `[h2a] conductor-launch: SKIP — ${gate.reason}\n`,
      );
      return { launched: false, detail: gate.reason };
    }

    const available = detectAvailableHosts();
    const host = selectHost(request.hostPref, available);
    if (!host) {
      const detail = `no preferred host available on PATH (wanted ${request.hostPref.join("/")}, found ${[...available].join("/") || "none"})`;
      if (confirm) markLaunchEnvelopeProcessed(env.path, `skip: ${detail}`);
      process.stderr.write(`[h2a] conductor-launch: SKIP — ${detail}\n`);
      return { launched: false, detail };
    }

    const task = buildConductorTask(request);
    if (!confirm) {
      process.stderr.write(
        `[h2a] conductor-launch DRY-RUN — would launch a ${host} conductor "${slug}" ` +
          `for ${request.workspaceId} (${request.stalled.length} stalled item(s)). ` +
          `Re-run with --confirm to launch.\n`,
      );
      return { launched: false, detail: `dry-run (${host})` };
    }

    // Enroll + launch via the SAME path delegate uses (task rides argv, never a
    // shell string). Mark processed + record the cooldown timestamp regardless of
    // the spawn result (a failed spawn shouldn't tight-loop a watch).
    const conductorHostKind: "local-tmux" | "local-native" =
      resolveSessionHostKind({}) === "native" ? "local-native" : "local-tmux";
    const launchEntry: RegistryEntry = {
      id: slug,
      tool: host,
      kind: conductorHostKind,
      cwd: process.cwd(),
      enrolledAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      source: "run",
      sessionClass: "background",
      label: slug,
      role: "job",
      jobState: "running",
      task,
      headless: false,
      originCwd: process.cwd(),
      depthBudget: clampDepth(undefined),
    };
    enroll({
      id: slug,
      tool: host,
      kind: conductorHostKind,
      cwd: process.cwd(),
      source: "run",
      sessionClass: "background",
      label: slug,
      role: "job",
      jobState: "pending",
      task,
      headless: false,
      originCwd: process.cwd(),
      depthBudget: clampDepth(undefined),
    });
    const result = await startJob(launchEntry);
    recordLaunchAt(request.workspaceId);
    markLaunchEnvelopeProcessed(
      env.path,
      result.started
        ? `launched ${host} ${slug}`
        : `launch-failed: ${result.error}`,
    );
    if (!result.started) {
      advanceJob(slug, "failed");
      process.stderr.write(
        `[h2a] conductor-launch: FAILED to launch ${slug}: ${result.error}\n`,
      );
      return { launched: false, detail: result.error };
    }
    process.stderr.write(
      `[h2a] conductor-launch: launched ${host} conductor ${slug} for ${request.workspaceId} in ${result.detail}\n` +
        `[h2a] supervise: h2a jobs status ${slug}   attach: h2a jobs attach ${slug}\n`,
    );
    return { launched: true, detail: `${host} ${slug}` };
  };

  /** One pass: handle the freshest unprocessed launch envelope (or report none). */
  const launchPass = async (
    confirm: boolean,
    cooldownMs: number,
  ): Promise<{ started: number; finished: number }> => {
    const fresh = freshestLaunchEnvelope(readLaunchEnvelopes());
    if (!fresh) {
      process.stderr.write(
        "[h2a] conductor-launch: no unprocessed conductor-launch-request in the h2a inbox\n",
      );
      return { started: 0, finished: 0 };
    }
    const r = await processLaunchRequest(fresh, confirm, cooldownMs);
    return { started: r.launched ? 1 : 0, finished: 0 };
  };

  program
    .command("conductor-launch")
    .description(
      "Handle an h2a `conductor-launch-request` envelope: when h2a reports stalled work and no live conductor, launch one (claude/codex/agy, first available on PATH) via the same delegation path as `h2a delegate`, instructed to claim the conductor role at boot. DRY-RUN unless --confirm. Idempotent (skips when a conductor is already alive) and rate-limited per workspace (cooldown). One pass by default; --watch loops in the FOREGROUND (no daemon; Ctrl-C to stop).",
    )
    .option(
      "--confirm",
      "actually launch (default: dry-run — decide and print what WOULD launch, launch nothing)",
    )
    .option(
      "--watch <minutes>",
      "loop in the foreground every <minutes> (whole number >= 1); without it, runs a single pass and exits",
    )
    .option(
      "--cooldown <min>",
      "minimum minutes between launches for the SAME workspace (default 30)",
    )
    .option(
      "--tmux",
      "host launched conductors in tmux instead of the native PTY host for this pass",
    )
    .action(
      async (opts: {
        confirm?: boolean;
        watch?: string;
        cooldown?: string;
        tmux?: boolean;
      }) => {
        // Per-pass host opt-out rides the fleet valve: every kind decision in
        // this pass (launch entries, startJob) reads H2A_SESSION_HOST. This
        // is CREATION intent only — it selects the host of conductors this
        // pass LAUNCHES; a job whose registry row already records a local
        // kind keeps that recorded host (startJob honors job.kind first), so
        // the valve can never re-route an existing session.
        if (opts.tmux === true) process.env["H2A_SESSION_HOST"] = "tmux";
        const confirm = opts.confirm === true;
        const cooldownMin =
          opts.cooldown !== undefined ? Number(opts.cooldown) : 30;
        if (!Number.isFinite(cooldownMin) || cooldownMin < 0) {
          throw new Error(
            "--cooldown must be a non-negative number of minutes",
          );
        }
        const cooldownMs = cooldownMin * 60_000;
        const minutes =
          opts.watch === undefined ? undefined : parseWatchMinutes(opts.watch);
        if (!confirm) {
          process.stderr.write(
            "[h2a] conductor-launch: DRY-RUN (no --confirm) — nothing will be launched\n",
          );
        }
        if (minutes === undefined) {
          await launchPass(confirm, cooldownMs);
          return;
        }
        process.stderr.write(
          `[h2a] conductor-launch watching (every ${minutes} min, cooldown ${cooldownMin} min${confirm ? "" : ", DRY-RUN"}) — Ctrl-C to stop\n`,
        );
        process.exitCode = await conductLoop(minutes, () =>
          launchPass(confirm, cooldownMs),
        );
      },
    );

  // ---------------------------------------------------------------------------
  // wake-request — out-of-band Codex pane wake via h2a 0.72.0 wake-request
  // ---------------------------------------------------------------------------

  const WAKE_REQUEST_IDEMPOTENCE_MS = 60_000;

  /**
   * Parse a raw envelope object as a wake-request envelope.
   * Returns { target, reason } when the envelope matches, undefined otherwise.
   */
  function parseWakeRequestEnvelope(
    env: unknown,
  ): { target: string; reason: string } | undefined {
    if (!env || typeof env !== "object") return undefined;
    const root = env as Record<string, unknown>;
    const body = root.body;
    if (!body || typeof body !== "object") return undefined;
    const b = body as Record<string, unknown>;
    if (b.kind !== "message" || b.topic !== "wake-request") return undefined;
    const req = b.request;
    if (!req || typeof req !== "object") return undefined;
    const r = req as Record<string, unknown>;
    const target = r.target;
    if (typeof target !== "string" || target.length === 0) return undefined;
    return {
      target,
      reason: typeof r.reason === "string" ? r.reason : "",
    };
  }

  /**
   * Idempotence: read/write a per-target stamp file under the h2a root.
   * Returns the last wake epoch ms, or undefined when no stamp exists.
   * Best-effort: any fs error → undefined (allows the wake to proceed).
   */
  function readWakeStampMs(
    localRoot: string,
    target: string,
  ): number | undefined {
    try {
      const safeName = target.replace(/[^a-zA-Z0-9_.-]/g, "_");
      const path = join(localRoot, `wake-stamp-${safeName}.json`);
      const raw = readFileSync(path, "utf8");
      const parsed = JSON.parse(raw) as { wokenAt?: unknown };
      const at = parsed.wokenAt;
      return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    } catch {
      return undefined;
    }
  }

  function writeWakeStampMs(
    localRoot: string,
    target: string,
    nowMs: number,
  ): void {
    try {
      const safeName = target.replace(/[^a-zA-Z0-9_.-]/g, "_");
      const path = join(localRoot, `wake-stamp-${safeName}.json`);
      mkdirSync(localRoot, { recursive: true });
      writeFileSync(
        path,
        `${JSON.stringify({ wokenAt: nowMs, target })}\n`,
        "utf8",
      );
    } catch {
      // best-effort
    }
  }

  /**
   * Read every wake-request envelope under `<localRoot>/inbox/**` (one dir level
   * deep, the h2a layout) WITH their file paths, skipping already-processed ones
   * (sibling `.processed` stamp, same contract as readLaunchEnvelopes). Used to
   * support idempotent `.processed` marking after a successful wake.
   */
  const readWakeEnvelopeFiles = (
    localRoot: string,
  ): Array<{ path: string; env: unknown }> => {
    const inbox = join(localRoot, "inbox");
    if (!existsSync(inbox)) return [];
    const out: Array<{ path: string; env: unknown }> = [];
    for (const dir of readdirSync(inbox, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const dirPath = join(inbox, dir.name);
      for (const f of readdirSync(dirPath, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith(".json")) continue;
        const path = join(dirPath, f.name);
        if (existsSync(`${path}.processed`)) continue; // already handled
        let raw: string;
        try {
          raw = readFileSync(path, "utf8");
        } catch {
          continue;
        }
        try {
          out.push({ path, env: JSON.parse(raw) });
        } catch {
          // malformed JSON → skip
        }
      }
    }
    return out;
  };

  /**
   * One pass of the wake-request handler:
   *  1. Read all h2a inbox envelopes (with paths, skipping .processed ones).
   *  2. Filter those with topic === "wake-request".
   *  3. For each: idempotence check → resolve pane → send-keys instruction nudge
   *     → mark envelope .processed.
   * Returns the count of panes woken this pass.
   */
  const draftHolds = new Set<string>();
  const wakeRequestPass = (localRoot: string): number => {
    const envelopeFiles = readWakeEnvelopeFiles(localRoot);
    let woken = 0;
    const now = Date.now();
    for (const { path: envelopePath, env } of envelopeFiles) {
      const parsed = parseWakeRequestEnvelope(env);
      if (!parsed) continue;
      const { target, reason } = parsed;
      // Idempotence: skip if we already woke this target within 60s (belt).
      const lastWake = readWakeStampMs(localRoot, target);
      if (
        lastWake !== undefined &&
        now - lastWake < WAKE_REQUEST_IDEMPOTENCE_MS
      ) {
        process.stderr.write(
          `[h2a] wake-request: skipping ${target} (already woken ${Math.round((now - lastWake) / 1000)}s ago)\n`,
        );
        continue;
      }
      const pane = resolveAgentPaneForInstance(target);
      if (!pane) {
        process.stderr.write(
          `[h2a] wake-request: no agent pane for ${target} — not launched by h2a, skipping (reason: ${reason || "none"})\n`,
        );
        continue;
      }
      // Probe the same socket used for input. A deferral leaves mail pending.
      const envOptions = { encoding: "utf8", env: tmuxSocketEnv() } as const;
      let clients: string | undefined;
      let tmuxSessionName: string | undefined;
      {
        const displayRes = spawnSync(
          "tmux",
          ["display-message", "-p", "-t", pane, "#{session_name}"],
          envOptions,
        );
        if (displayRes.status === 0 && displayRes.stdout?.trim()) {
          const sessionName = displayRes.stdout.trim();
          tmuxSessionName = sessionName;
          const clientsRes = spawnSync(
            "tmux",
            ["list-clients", `-t=${sessionName}`, "-F", "#{client_activity}"],
            envOptions,
          );
          if (clientsRes.status === 0) clients = clientsRes.stdout;
        }
      }
      if (deferTmuxActivity(program, pane, clients)) {
        process.stderr.write(`[h2a] wake-request: deferring ${target} — client activity, retrying next pass\n`);
        continue;
      }
      // F1: send a real instruction line via -l (literal, no shell expansion) then
      // Enter — Codex ignores empty send-keys submits; a real instruction forces a
      // read of the h2a inbox so the agent picks up the wake.
      // h2a 0.73.0 provides body.request.instructionLine — use it verbatim when
      // present. Fallback: compose the full command with --instance and --root so
      // `h2a inbox read` gets the required arguments (rc=1 without them).
      const instructionLine: string =
        (env as { body?: { request?: { instructionLine?: string } } }).body
          ?.request?.instructionLine ??
        `h2a inbox read --instance ${target} --root ${localRoot}`;
      const paneGuard = guardTmuxPaneBeforeInput(pane, "cli-input", undefined, draftHolds);
      if (!paneGuard.ok) {
        process.stderr.write(
          `[h2a] wake-request: blocking ${target} (${paneGuard.reason}; zero keystrokes sent)\n`,
        );
        continue;
      }
      if (tmuxSessionName) {
        recordInjectionBestEffort(`tmux:${tmuxSessionName}`, instructionLine);
      }
      const literal = spawnSync("tmux", ["send-keys", "-t", pane, "-l", instructionLine], {
        env: tmuxSocketEnv(),
        stdio: "ignore",
      });
      if (literal.status !== 0) continue;
      const submit = spawnSync("tmux", ["send-keys", "-t", pane, "Enter"], {
        env: tmuxSocketEnv(),
        stdio: "ignore",
      });
      if (submit.status !== 0) continue;
      // F2: mark envelope processed so it does not re-fire on future passes.
      markLaunchEnvelopeProcessed(envelopePath, `woke ${target}`);
      writeWakeStampMs(localRoot, target, now);
      woken += 1;
      process.stderr.write(
        `[h2a] wake-request: woke ${target} → pane ${pane} (reason: ${reason || "none"})\n`,
      );
    }
    return woken;
  };

  program
    .command("wake-request")
    .description(
      "Handle an h2a `wake-request` envelope: read the local h2a inbox for a wake-request, " +
        "resolve the target agent pane from launch records, and send tmux send-keys to wake it. " +
        "No-op if no pane is known for the target (agent not launched by h2a). " +
        "Idempotent: ignores duplicate wake-requests received within 60s. " +
        "--watch loops in the foreground.",
    )
    .option("--root <path>", "h2a root (default: ~/h2a-workspace/.h2a)")
    .option("--watch", "loop forever, polling every 30s")
    .option(
      "--interval <seconds>",
      "poll interval in seconds (default: 30)",
      "30",
    )
    .action(
      async (opts: { root?: string; watch?: boolean; interval?: string }) => {
        if (!tmuxAvailable()) {
          process.stderr.write("[h2a] tmux is not installed locally\n");
          process.exitCode = 1;
          return;
        }
        const localRoot = opts.root ?? defaultLocalH2aRoot();
        const intervalMs =
          Math.max(1, Number.parseInt(opts.interval ?? "30", 10)) * 1000;
        if (!opts.watch) {
          const woken = wakeRequestPass(localRoot);
          process.stderr.write(
            `[h2a] wake-request: ${woken} pane(s) woken this pass\n`,
          );
          return;
        }
        process.stderr.write(
          `[h2a] wake-request watching (every ${Math.round(intervalMs / 1000)}s) — Ctrl-C to stop\n`,
        );
        let stopped = false;
        const onSigint = () => {
          stopped = true;
        };
        process.on("SIGINT", onSigint);
        try {
          while (!stopped) {
            const woken = wakeRequestPass(localRoot);
            process.stderr.write(
              `[h2a] wake-request: ${woken} pane(s) woken — ${new Date().toISOString()}\n`,
            );
            if (stopped) break;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, intervalMs);
              if (stopped) {
                clearTimeout(timer);
                resolve();
              }
            });
          }
        } finally {
          process.removeListener("SIGINT", onSigint);
        }
        process.stderr.write("[h2a] wake-request watch stopped\n");
      },
    );

  // ---------------------------------------------------------------------------
  // restart — explicit native CLI recreation or guarded live MCP instruction
  // ---------------------------------------------------------------------------

  program
    .command("restart [session]")
    .description(
      "Restart one live managed native-PTY CLI, or every live managed native CLI with --all. --gw requires the explicit value on|off. With --soft, keep the native terminal host and PTY (attached windows and scrollback preserved) and respawn only the CLI child inside it. With --relaunch-mcp alone, keep the CLI alive and submit one guarded MCP relaunch/attach instruction through the native drive backchannel.",
    )
    .option("--all", "target every live managed native CLI session")
    .option("--gw <on|off>", "restart with llm-mesh gateway explicitly on or off")
    .option(
      "--soft",
      "keep the native terminal host and PTY (same socket, attached terminals, scrollback) and respawn only the CLI child inside it",
    )
    .option(
      "--allow-hard",
      "with --soft, fall back to a hard PTY restart when the native host is too old to support in-place child respawn",
    )
    .option(
      "--continue",
      "with --all, continue to remaining sessions after a failure instead of stopping on the first failure",
    )
    .option(
      "--include-self",
      "with --all, include the native session running this command (skipped by default)",
    )
    .option(
      "--dry-run",
      "show the planned restart table without changing any session or registry entry",
    )
    .option(
      "--relaunch-mcp <name>",
      "submit a bounded instruction to relaunch or attach this MCP server; submission does not prove MCP health",
    )
    .option("--json", "emit a versioned, credential-free result")
    .action(async (
      session: string | undefined,
      opts: {
        all?: boolean;
        gw?: string;
        soft?: boolean;
        allowHard?: boolean;
        continue?: boolean;
        includeSelf?: boolean;
        dryRun?: boolean;
        relaunchMcp?: string;
        json?: boolean;
      },
    ) => {
      try {
        const registry = loadRegistry();
        if (registry.state === "unknown") {
          throw new NativeRestartError(
            "registry-unreadable",
            `local registry is unreadable (${registry.reason})`,
          );
        }
        const candidates: NativeRestartCandidate[] = registry.entries.map(
          (entry) => ({
            id: entry.id,
            ...(entry.label !== undefined ? { label: entry.label } : {}),
            name: entry.tmuxSession ?? localSessionName(entry.id),
            kind: entry.kind,
            ...(entry.role !== undefined ? { role: entry.role } : {}),
            ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
            profile: entry.tool,
            cwd: entry.cwd,
            ...(entry.convId !== undefined ? { convId: entry.convId } : {}),
            ...(entry.sessionClass !== undefined
              ? { sessionClass: entry.sessionClass }
              : {}),
            ...(entry.gatewayMode !== undefined
              ? { gatewayMode: entry.gatewayMode }
              : {}),
            ...(entry.gatewayProvenance !== undefined
              ? { gatewayProvenance: entry.gatewayProvenance }
              : {}),
            ...(entry.bare !== undefined ? { bare: entry.bare } : {}),
            // J1 — the captured launch configuration travels as DATA: its
            // stamp decides whether the two fields are a verdict at all.
            ...(entry.remoteControlName !== undefined
              ? { remoteControlName: entry.remoteControlName }
              : {}),
            ...(entry.memoryMaxBytes !== undefined
              ? { memoryMaxBytes: entry.memoryMaxBytes }
              : {}),
            ...(entry.launchConfigCapturedAt !== undefined
              ? { launchConfigCapturedAt: entry.launchConfigCapturedAt }
              : {}),
          }),
        );
        const currentSession =
          process.env["H2A_NATIVE_PTY_SESSION"] ??
          process.env["H2A_NATIVE_TARGET_SESSION"];
        const shouldHealthCheck = opts.all === true || opts.soft === true;
        const result = await executeNativeRestart<PreparedNativeRestart>(
          {
            ...(session !== undefined ? { target: session } : {}),
            ...(opts.all === true ? { all: true } : {}),
            ...(opts.gw !== undefined
              ? { gateway: opts.gw as "on" | "off" }
              : {}),
            ...(opts.soft === true ? { soft: true } : {}),
            ...(opts.allowHard === true ? { allowHard: true } : {}),
            ...(opts.continue === true ? { continueOnError: true } : {}),
            ...(opts.includeSelf === true ? { includeSelf: true } : {}),
            ...(opts.dryRun === true ? { dryRun: true } : {}),
            ...(currentSession !== undefined ? { currentSession } : {}),
            ...(opts.relaunchMcp !== undefined
              ? { relaunchMcp: opts.relaunchMcp }
              : {}),
          },
          {
            listSessions: () => candidates,
            snapshot: (candidate) => {
              const probe = nativeSessionState(candidate.name);
              if (probe.state === "unknown") return { state: "unknown" };
              if (
                probe.state === "absent" ||
                probe.session.status !== "running"
              ) {
                return { state: "dead" };
              }
              return {
                state: "live",
                generation: probe.session.generation,
                incarnation: probe.session.incarnation,
                pid: probe.session.pid,
                ...(probe.session.latestSeq !== undefined
                  ? { latestSeq: probe.session.latestSeq }
                  : {}),
                ...(probe.session.socketPath ? { socketPath: probe.session.socketPath } : {}),
                controlled: probe.session.controlled ?? true,
              };
            },
            checkGatewayModels: async () => {
              const check = await checkLocalGatewayModels();
              if (!check.ok) {
                throw new NativeRestartError(
                  "gateway-models-unavailable",
                  check.reason,
                );
              }
            },
            prepare: (candidate, _snapshot, mode) =>
              prepareNativeRestart(candidate, mode),
            softRestart: (candidate, snapshot, mode, prepared) => {
              const restore = replaceAnthropicGatewayEnvironment(
                process.env,
                prepared.gatewayEnvironment,
              );
              try {
                const respawned = softRespawnNativeSessionIfIncarnation(
                  candidate.profile,
                  prepared.command,
                  candidate.cwd,
                  prepared.args,
                  candidate.id,
                  {
                    name: candidate.name,
                    generation: snapshot.generation,
                    incarnation: snapshot.incarnation,
                    ...(snapshot.socketPath !== undefined
                      ? { socketPath: snapshot.socketPath }
                      : {}),
                  },
                  {
                    ...(candidate.convId !== undefined
                      ? { resumeId: candidate.convId }
                      : {}),
                    sessionClass: candidate.sessionClass ?? "human",
                  },
                );
                enrollFromRun({
                  profile: candidate.profile,
                  slug: candidate.id,
                  tmuxSession: respawned.name,
                  hostKind: "local-native",
                  // The leader is the launch wrapper; only a proven agent pid is
                  // ever recorded (see nativeAgentPid).
                  ...(respawned.agentPid !== undefined ? { pid: respawned.agentPid } : {}),
                  cwd: candidate.cwd,
                  sessionClass: candidate.sessionClass ?? "human",
                  ...(candidate.convId !== undefined
                    ? { convId: candidate.convId }
                    : {}),
                  ...(mode !== "auto"
                    ? { gatewayMode: mode, gatewayProvenance: "explicit" as const }
                    : {}),
                  ...(candidate.bare !== undefined ? { bare: candidate.bare } : {}),
                });
                return respawned;
              } finally {
                restore();
              }
            },
            restart: (candidate, snapshot, mode, prepared) => {
              if (
                !killNativeSessionIfIncarnation(
                  candidate.name,
                  snapshot.generation,
                  snapshot.incarnation,
                  snapshot.socketPath,
                )
              ) {
                throw new Error("fenced native stop failed");
              }
              const restore = replaceAnthropicGatewayEnvironment(
                process.env,
                prepared.gatewayEnvironment,
              );
              try {
                const relaunched = startNativeSession(
                  candidate.profile,
                  prepared.command,
                  candidate.cwd,
                  prepared.args,
                  candidate.id,
                  {
                    ...(candidate.convId !== undefined
                      ? { resumeId: candidate.convId }
                      : {}),
                    sessionClass: candidate.sessionClass ?? "human",
                    refuseExisting: true,
                  },
                );
                enrollFromRun({
                  profile: candidate.profile,
                  slug: candidate.id,
                  tmuxSession: relaunched.name,
                  hostKind: "local-native",
                  ...(relaunched.agentPid !== undefined ? { pid: relaunched.agentPid } : {}),
                  cwd: candidate.cwd,
                  sessionClass: candidate.sessionClass ?? "human",
                  ...(candidate.convId !== undefined
                    ? { convId: candidate.convId }
                    : {}),
                  ...(mode !== "auto"
                    ? { gatewayMode: mode, gatewayProvenance: "explicit" as const }
                    : {}),
                  ...(candidate.bare !== undefined ? { bare: candidate.bare } : {}),
                });
                return relaunched;
              } finally {
                restore();
              }
            },
            ...(shouldHealthCheck
              ? {
                  healthCheck: (candidate, snapshot, context) => {
                    const respawned = context.soft
                      ? (context.restartResult as NativeSoftRespawnResult | undefined)
                      : undefined;
                    return waitForNativeRestartHealth({
                      name: candidate.name,
                      profile: candidate.profile,
                      afterSeq: context.soft
                        ? (respawned?.latestSeq ?? snapshot.latestSeq ?? 0)
                        : 0,
                      ...(context.soft
                        ? {
                            expectedGeneration: snapshot.generation,
                            expectedIncarnation: snapshot.incarnation,
                            ...(respawned?.socketPath !== undefined
                              ? { socketPath: respawned.socketPath }
                              : snapshot.socketPath !== undefined
                                ? { socketPath: snapshot.socketPath }
                                : {}),
                          }
                        : {}),
                      ...(snapshot.pid !== undefined ? { previousPid: snapshot.pid } : {}),
                    });
                  },
                }
              : {}),
            drive: (candidate, instruction) =>
              driveNativeInstruction(candidate.id, instruction),
          },
        );
        renderNativeRestartResult(result, opts.json === true);
        if (!result.ok) process.exitCode = 1;
      } catch (error) {
        const known =
          error instanceof NativeRestartError ||
          error instanceof NativeHostSoftRespawnUnsupportedError;
        const code = known ? error.code : "restart-internal";
        const message = known ? error.message : "restart failed unexpectedly";
        if (opts.json === true) {
          process.stdout.write(
            `${JSON.stringify({
              kind: "h2a.restart.result",
              version: 1,
              ok: false,
              error: { code, message },
            })}\n`,
          );
        } else {
          process.stderr.write(`[h2a] restart: ${message}\n`);
        }
        process.exitCode = 1;
      }
    });

  // ---------------------------------------------------------------------------
  // relaunch — recover idle sessions, or explicitly force-recreate one/all
  // ---------------------------------------------------------------------------

  program
    .command("relaunch [filter]")
    .description(
      "Dry-run local session recovery by default. With an exact [filter], --apply force-recreates that one session from its own registry conversation. --all force-recreates managed sessions only after a warning and typed confirmation (or --yes); interactive agent CLIs stay excluded unless --include-agents is explicit.",
    )
    .option(
      "--apply",
      "actually relaunch (default: dry-run, just print the plan)",
    )
    .option("--all", "force-restart every managed local tmux session")
    .option("--yes", "confirm --all non-interactively (requires --apply)")
    .option("--fork-session", "fork the conversation of one idle native Claude session, using its h2a name for Remote Control")
    .option(
      "--include-agents",
      "with --all, include claude/codex/agy sessions that are excluded by default",
    )
    .action(async (
      filter: string | undefined,
      opts: { all?: boolean; apply?: boolean; includeAgents?: boolean; yes?: boolean; forkSession?: boolean },
    ) => {
      if (opts.forkSession) {
        try {
          if (!filter || opts.all) throw new Error("--fork-session requires one exact native session name");
          const read = loadRegistry();
          if (read.state !== "ok") throw new Error("native session registry is unavailable");
          const matches = read.entries.filter((entry) => entry.kind === "local-native" && !entry.endedAt &&
            [entry.id, entry.label, entry.tmuxSession].includes(filter));
          const [entry] = matches;
          if (matches.length !== 1 || !entry) throw new Error("expected one recorded native session");
          const label = entry.label;
          if (!label) throw new Error("--fork-session requires an h2a session name");
          const target = resolveManagedHost(entry.tmuxSession ?? entry.id, read);
          if (target.state !== "recorded" || target.kind !== "local-native") throw new Error("native session ownership is unproven");
          const mode = resolveResumedGatewayMode(entry.tool, "auto", entry.gatewayMode, entry.gatewayProvenance);
          const args = (oldId: string) => localResumeArgs(entry.tool, oldId, {
            forkSession: true, remoteControlName: label, bare: entry.bare === true, manual: mode === "gateway",
          });
          if (opts.apply) {
            const result = await forkNativeClaude(target.name, label, entry.cwd, args, entry.sessionClass);
            process.stderr.write(`[h2a] ${label} forked: old=${result.oldId} new=${result.newId ?? "unknown"}\n`);
          } else {
            args(entry.convId ?? "current");
            process.stderr.write(`[h2a] would fork native session ${entry.label}. Re-run with --apply.\n`);
          }
        } catch (error) {
          process.stderr.write(`[h2a] fork relaunch: ${(error as Error).message}\n`);
          process.exitCode = 1;
        }
        return;
      }
      if (filter && opts.all) {
        process.stderr.write(
          "[h2a] relaunch accepts either one exact session name or --all, not both.\n",
        );
        process.exitCode = 1;
        return;
      }
      // Native-PTY sessions: an exact filter whose registry record says
      // kind:"local-native" is relaunched through the native host (the tmux
      // inventory below cannot see it). --all sweeps stay tmux-only for now.
      if (filter) {
        const relaunchRead = loadRegistry();
        if (relaunchRead.state === "unknown") {
          // Relaunch KILLS before it recreates: an unreadable registry
          // cannot prove which host (if any) owns this exact filter —
          // refuse instead of falling through to the tmux sweep (F2).
          process.stderr.write(
            `[h2a] cannot relaunch ${filter}: the local registry is unreadable (${relaunchRead.reason}); refusing a destructive act on an unproven host state.\n`,
          );
          process.exitCode = 1;
          return;
        }
        const nativeEntry = relaunchRead.entries.find(
          (e) =>
            e.kind === "local-native" &&
            !e.endedAt &&
            (e.id === filter || e.label === filter || e.tmuxSession === filter),
        );
        const nativeName =
          nativeEntry?.tmuxSession ??
          (nativeEntry ? localSessionName(nativeEntry.id) : undefined);
        const nativeLiveness =
          nativeEntry && nativeName ? nativeSessionLiveness(nativeName) : false;
        if (nativeLiveness === "unknown") {
          // A probe failure is not death: neither the native relaunch (kill)
          // nor the tmux sweep (which would treat this identity as absent)
          // may proceed on an unprovable host state.
          process.stderr.write(
            `[h2a] cannot relaunch ${filter}: native session ${nativeName} has an unknown host state (probe failed); refusing a destructive act on an unproven host.\n`,
          );
          process.exitCode = 1;
          return;
        }
        if (nativeEntry && nativeName && nativeLiveness === true) {
          // F1: the kill target derives from the ONE symmetric resolver over
          // the same read — never directly from the row lookup above. A
          // dual-host identity (ambiguous) or an unprovable one refuses here
          // instead of letting the native leg absorb a contested name. The
          // WHOLE read (not just `.entries`, PART A/A2): an unreadable twin
          // of this identity must poison the resolution here too.
          const hostResolution = resolveManagedHost(
            nativeEntry.tmuxSession ?? nativeEntry.id,
            relaunchRead,
          );
          if (
            (hostResolution.state !== "recorded" &&
              hostResolution.state !== "discovered") ||
            hostResolution.kind !== "local-native"
          ) {
            process.stderr.write(
              `[h2a] cannot relaunch ${filter}: this managed identity does not resolve to a single native host (resolver: ${hostResolution.state}); refusing a destructive act.\n`,
            );
            process.exitCode = 1;
            return;
          }
          const actName = hostResolution.name;
          const slug = nativeEntry.label ?? nativeEntry.id;
          if (!opts.apply) {
            process.stderr.write(
              `[h2a] DRY-RUN — would relaunch NATIVE session ${slug} ` +
                `(${nativeEntry.tool}${nativeEntry.convId ? ` --resume ${nativeEntry.convId}` : ""} in ${nativeEntry.cwd}). ` +
                "Re-run with --apply.\n",
            );
            return;
          }
          // Safety twin of the pane-CPU probe: a session burning CPU is
          // WORKING; refuse to kill it without --yes.
          const cpuBefore = nativeTreeCpuMs(actName);
          sleepSync(1_500);
          const cpuAfter = nativeTreeCpuMs(actName);
          const busy =
            cpuBefore !== undefined &&
            cpuAfter !== undefined &&
            cpuAfter - cpuBefore > 300;
          if (busy && opts.yes !== true) {
            process.stderr.write(
              `[h2a] native session ${slug} is actively working ` +
                `(+${Math.round((cpuAfter ?? 0) - (cpuBefore ?? 0))}ms CPU in 1.5s); ` +
                "pass --yes to relaunch it anyway.\n",
            );
            process.exitCode = 1;
            return;
          }
          const relaunchMode = resolveResumedGatewayMode(
            nativeEntry.tool, "auto", nativeEntry.gatewayMode, nativeEntry.gatewayProvenance,
          );
          await injectLlmMeshGatewayEnv(relaunchMode, relaunchMode !== "gateway", actName, nativeEntry.tool);
          if (!killNativeSessionTree(actName)) {
            process.stderr.write(
              `[h2a] native session ${slug} could not be killed; nothing was relaunched.\n`,
            );
            process.exitCode = 1;
            return;
          }
          const profile = nativeEntry.tool;
          const command = localCliCommand(profile);
          const useBare = resolveClaudeBare(profile, nativeEntry.bare);
          const args = nativeEntry.convId
            ? localResumeArgs(profile, nativeEntry.convId, { bare: useBare, manual: isD2ProxiedClaude(profile, relaunchMode), cwd: nativeEntry.cwd })
            : localStartArgs(profile, { bare: useBare, manual: isD2ProxiedClaude(profile, relaunchMode), cwd: nativeEntry.cwd });
          const relaunched = startNativeSession(
            profile,
            command,
            nativeEntry.cwd,
            args,
            slug,
            {
              ...(nativeEntry.convId ? { resumeId: nativeEntry.convId } : {}),
              ...(nativeEntry.sessionClass !== undefined
                ? { sessionClass: nativeEntry.sessionClass }
                : { refreshDisplayEnv: true }),
            },
          );
          enrollFromRun({
            profile,
            slug,
            tmuxSession: relaunched.name,
            hostKind: "local-native",
            // Only a proven AGENT pid is recorded; the leader is the wrapper.
            ...(relaunched.agentPid !== undefined ? { pid: relaunched.agentPid } : {}),
            cwd: nativeEntry.cwd,
            sessionClass: nativeEntry.sessionClass ?? "human",
            // No new CLI choice here: preserve the recorded pin verbatim so a
            // proven choice survives the relaunch and a legacy row keeps its
            // (unproven) data without gaining authority.
            ...(nativeEntry.gatewayMode !== undefined
              ? { gatewayMode: nativeEntry.gatewayMode }
              : {}),
            ...(nativeEntry.gatewayProvenance !== undefined
              ? { gatewayProvenance: nativeEntry.gatewayProvenance }
              : {}),
            bare: useBare,
            ...(nativeEntry.convId ? { convId: nativeEntry.convId } : {}),
          });
          process.stderr.write(
            `[h2a] native session ${slug} relaunched ` +
              `(${profile}${nativeEntry.convId ? ` --resume ${nativeEntry.convId}` : ""} in ${nativeEntry.cwd})\n`,
          );
          return;
        }
      }
      if (!tmuxAvailable()) {
        process.stderr.write("[h2a] tmux is not installed locally\n");
        process.exitCode = 1;
        return;
      }

      const inventory = listLocalSessionsWithDiagnostics();
      if (!inventory.known) {
        process.stderr.write(
          `[h2a] cannot safely relaunch: managed tmux inventory is unknown (${inventory.reason ?? "no detail"}).\n`,
        );
        process.exitCode = 1;
        return;
      }

      let sessions = inventory.sessions;
      if (filter) {
        const exactName = parseManagedSessionName(filter) ? filter : undefined;
        const matches = exactName
          ? sessions.filter((session) => session.name === exactName)
          : sessions.filter((session) => session.slug === filter);
        if (matches.length !== 1) {
          const detail = matches.length
            ? `ambiguous (${matches.map((session) => session.name).join(", ")})`
            : "not found";
          process.stderr.write(
            `[h2a] cannot force-relaunch ${filter}: exact managed session is ${detail}.\n`,
          );
          process.exitCode = 1;
          return;
        }
        sessions = matches;
      }

      const forced = Boolean(filter || opts.all);
      const registry = loadRegistryWithDiagnostics();
      if (forced && !registry.known) {
        process.stderr.write(
          `[h2a] cannot safely force-relaunch: registry is unknown (${registry.reason ?? "no detail"}).\n`,
        );
        process.exitCode = 1;
        return;
      }
      // Non-forced relaunch is non-destructive by design (it only retypes
      // into idle shells, see below), so an unreadable registry does not
      // exit 1 here — but `registryEntries` below would be `[]`, and every
      // session would then read as "no matching registry conversation",
      // which is a LIE: the truth is the registry couldn't be read at all.
      // Name the real cause once, up front, and skip the misleading
      // per-session reasons for this case.
      if (!forced && !registry.known) {
        process.stderr.write(
          `[h2a] registry is unreadable (${registry.reason ?? "no detail"}); cannot determine resumable conversations — relaunch refused for all ${sessions.length} managed session(s)\n`,
        );
        return;
      }
      const registryEntries = registry.entries;
      const resolution = forced
        ? reconcileRunConvIds(registryEntries, (cwd, convId) =>
            readConversationCustomTitle(homedir(), cwd, convId),
          )
        : undefined;
      const entryByTmuxSession = new Map<string, RegistryEntry>();
      const plan = planRelaunch(
        sessions.map((s) => ({
          ...(() => {
            const matches = registryEntriesForLocalTmuxTarget(
              s.name,
              s,
              registryEntries,
            );
            const ids = new Set(matches.map((entry) => entry.id));
            const entry =
              matches.length === 1 && ids.size === 1
                ? matches
                    .slice()
                    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0]
                : undefined;
            if (entry) entryByTmuxSession.set(s.name, entry);
            const resolvedConvId = entry
              ? resolution?.resolvedSid.get(entry.id) ?? entry.convId
              : undefined;
            const labelOnly =
              entry !== undefined &&
              (!resolvedConvId ||
                resolvedConvId === entry.id ||
                resolvedConvId === entry.label);
            return {
              profile: entry?.tool ?? s.profile,
              ...(matches.length > 1 || ids.size > 1
                ? { unresumableReason: "multiple registry rows match this tmux session — relaunch refused" }
                : !entry
                    ? { unresumableReason: "no matching registry conversation — relaunch refused" }
                    : entry.sessionClass === undefined
                      ? { unresumableReason: "registry session class is missing — relaunch refused" }
                    : labelOnly || resolution?.unresolvedRunIds.has(entry.id)
                      ? { unresumableReason: "no resumable conversation in the registry — relaunch refused" }
                      : resolvedConvId !== undefined
                        ? { convId: resolvedConvId }
                        : { unresumableReason: "no resumable conversation in the registry — relaunch refused" }),
            };
          })(),
          slug: s.slug,
          name: s.name,
          ...(() => {
            const safety = sessionRelaunchSafety(s.name);
            return { ...safety, livenessReason: safety.reason };
          })(),
        })),
        {
          ...(forced ? { force: true } : {}),
          ...(opts.all && !opts.includeAgents
            ? { excludeInteractiveAgents: true }
            : {}),
        },
      );
      if (opts.all) {
        process.stderr.write(
          `[h2a] WARNING: force-restart plan covers ${sessions.length} managed session(s): ${sessions.map((session) => session.name).join(", ") || "none"}\n`,
        );
      }
      if (plan.actions.length === 0) {
        process.stderr.write(
          `[h2a] nothing to relaunch${filter ? ` matching "${filter}"` : ""} (${plan.skipped.length} skipped)\n`,
        );
        for (const s of plan.skipped) {
          process.stderr.write(`  - ${s.slug}: ${s.reason}\n`);
        }
        return;
      }
      if (!opts.apply) {
        process.stderr.write(
          `[h2a] would${forced ? " force-restart" : " relaunch"} ${plan.actions.length} session(s) — dry-run, pass --apply:\n`,
        );
        for (const a of plan.actions) {
          process.stderr.write(`  ${a.slug}: ${a.cmd}\n`);
        }
        for (const s of plan.skipped) {
          process.stderr.write(`  (skip) ${s.slug}: ${s.reason}\n`);
        }
        return;
      }

      // Backward-compatible crash recovery: bare `relaunch --apply` only
      // retypes into idle shells. Forced kill/recreate is available solely for
      // one exact target or explicit `--all`.
      if (!forced) {
        let ok = 0;
        for (const action of plan.actions) {
          // The pane is NOT recreated, so apply the routing policy to the
          // retyped command itself: resolve the session's consent, scrub the
          // routing vars for direct, or pass the freshly acquired gateway
          // route: the idle shell may carry an expired bearer or no route.
          const retypeEntry = entryByTmuxSession.get(action.name);
          const retypeMode = resolveResumedGatewayMode(
            action.profile, "auto", retypeEntry?.gatewayMode, retypeEntry?.gatewayProvenance,
          );
          let retypeCmd = action.cmd;
          let cleanupRetypeEnv = () => {};
          if (retypeMode === "gateway") {
            // Validate the explicit choice before retyping: fail closed when
            // the gateway is unavailable instead of typing a doomed command.
            // Hand off privately before restoring this process's environment.
            const restoreRetypeEnv = replaceAnthropicGatewayEnvironment(
              process.env,
              captureAnthropicGatewayEnvironment(),
            );
            try {
              // B2: build the retyped launch config from the structured
              // command/args, never by parsing the display string.
              const retypeD2 = isD2ProxiedClaude(action.profile, retypeMode);
              const retypeArgv = retypeD2 ? [action.command, ...action.args, ...D2_MANUAL_ARGS] : undefined;
              if (retypeArgv) assertManualLaunch(retypeArgv.slice(1), retypeEntry?.cwd);
              await injectLlmMeshGatewayEnv("gateway", false, localSessionName(action.slug), action.profile);
              const prepared = prepareGatewayRetypeCommand(retypeArgv ? quoteArgvForShell(retypeArgv) : action.cmd, {
                ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL!,
                ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN!,
              }, retypeEntry?.cwd);
              retypeCmd = prepared.command;
              cleanupRetypeEnv = prepared.cleanup;
            } catch (error) {
              process.stderr.write(
                `[h2a] FAILED to relaunch ${action.slug}: ${(error as Error).message}\n`,
              );
              continue;
            } finally {
              restoreRetypeEnv();
            }
          } else {
            retypeCmd = scrubbedRetypeCommand(action.cmd, retypeEntry?.cwd);
          }
          const sessionId = retypeEntry?.id;
          const isAgyRetype =
            retypeEntry?.tool === "agy" || classifyCliCommand(retypeCmd) === "agy";
          const runRetype = () =>
            sessionId !== undefined
              ? relaunchSessionWithLease({
                  sessionId,
                  tmuxSession: action.name,
                  command: retypeCmd,
                })
              : relaunchInSession(action.name, retypeCmd);
          let relaunched = false;
          try {
            if (retypeEntry?.cwd) checkProfileTrustPreflightSync({ profile: retypeEntry.tool ?? classifyCliCommand(retypeCmd), cwd: retypeEntry.cwd });
            if (isAgyRetype) {
              relaunched = withAgyStartQueueSync(() => ({
                result: runRetype(),
                workerPid: localSessionPanePid(resolveAgentPane(action.name) ?? ""),
              }));
            } else {
              relaunched = runRetype();
            }
          } catch (error) {
            if (error instanceof OnboardingLaunchError) {
              process.stderr.write(
                `[h2a] FAILED to relaunch ${action.slug}: ${error.message}\n`,
              );
              relaunched = false;
            } else {
              throw error;
            }
          } finally {
            // A successful retype transfers cleanup to the private reader.
            if (!relaunched) cleanupRetypeEnv();
          }
          if (relaunched) {
            ok += 1;
            process.stderr.write(`[h2a] relaunched ${action.slug}: ${action.cmd}\n`);
          } else {
            process.stderr.write(`[h2a] FAILED to relaunch ${action.slug}\n`);
          }
        }
        process.stderr.write(
          `[h2a] relaunched ${ok}/${plan.actions.length}${plan.skipped.length ? `, ${plan.skipped.length} skipped` : ""}\n`,
        );
        if (ok !== plan.actions.length) process.exitCode = 1;
        return;
      }

      if (opts.all && !opts.yes && !(await confirmRelaunchAll())) {
        process.stderr.write(
          "[h2a] bulk force-restart requires typing RELAUNCH, or pass --yes for non-interactive use. No session was changed.\n",
        );
        process.exitCode = 1;
        return;
      }
      for (const skipped of plan.skipped) {
        process.stderr.write(`[h2a] skipped ${skipped.slug}: ${skipped.reason}\n`);
      }
      if (filter) {
        process.stderr.write(
          `[h2a] confirmed force-restart of ${plan.actions[0]!.slug}; its tmux session will be replaced.\n`,
        );
      }

      const ready: Array<{
        action: (typeof plan.actions)[number];
        entry: RegistryEntry;
        sessionClass: "human" | "background";
      }> = [];
      let preflightFailed = false;
      for (const action of plan.actions) {
        const entry = entryByTmuxSession.get(action.name);
        const sessionClass = entry?.sessionClass;
        if (!entry || sessionClass === undefined) {
          preflightFailed = true;
          process.stderr.write(
            `[h2a] cannot force-restart ${action.slug}: its registry launch context changed; no session was killed.\n`,
          );
          continue;
        }
        const allowed = await guardConvWriters({
          convId: action.convId,
          cwd: entry.cwd,
          excludeId: entry.id,
          fetchRemoteSessions: async () => {
            const url = getConfiguredRemoteOptional();
            return url ? await listRemoteSessions(url) : [];
          },
        });
        if (!allowed) {
          preflightFailed = true;
          continue;
        }
        ready.push({ action, entry, sessionClass });
      }
      const rechecked = listLocalSessionsWithDiagnostics();
      if (!rechecked.known) {
        process.stderr.write(
          `[h2a] cannot safely force-restart: managed tmux inventory changed (${rechecked.reason ?? "no detail"}). No session was killed.\n`,
        );
        process.exitCode = 1;
        return;
      }
      for (const { action } of ready) {
        if (!rechecked.sessions.some((session) => session.name === action.name)) {
          preflightFailed = true;
          process.stderr.write(
            `[h2a] cannot force-restart ${action.slug}: its tmux session changed before replacement. No session was killed.\n`,
          );
        }
      }
      if (preflightFailed) {
        process.stderr.write("[h2a] force-restart aborted before any session was killed.\n");
        process.exitCode = 1;
        return;
      }

      const finalReady: typeof ready = [];
      for (const item of ready) {
        const safety = sessionRelaunchSafety(item.action.name);
        if (!isRelaunchKillable(safety)) {
          process.stderr.write(
            `[h2a] skipped ${item.action.slug}: ${safety.reason}\n`,
          );
          continue;
        }
        finalReady.push(item);
      }

      // Isolate the routing env per session: a gateway relaunch deletes the
      // native ANTHROPIC_API_KEY from the shared process env, so without a
      // per-iteration restore the next (direct) session would lose native
      // auth. Every iteration starts from the loop-entry environment.
      const loopEntryGatewayEnv = captureAnthropicGatewayEnvironment();
      let ok = 0;
      for (const { action, entry, sessionClass } of finalReady) {
        const safety = sessionRelaunchSafety(action.name);
        if (!isRelaunchKillable(safety)) {
          process.stderr.write(
            `[h2a] skipped ${action.slug}: became live before kill: ${safety.reason}\n`,
          );
          continue;
        }
        if (!safety.identity) {
          process.stderr.write(
            `[h2a] skipped ${action.slug}: liveness identity was unreadable immediately before kill.\n`,
          );
          continue;
        }
        // F1: the kill target must derive from the ONE symmetric resolver —
        // a same-name identity recorded on the native host (dual) or an
        // unprovable one must never be absorbed by the tmux sweep.
        const hostResolution = resolveManagedHost(action.name, registryEntries);
        if (
          (hostResolution.state !== "recorded" &&
            hostResolution.state !== "discovered") ||
          hostResolution.kind !== "local-tmux" ||
          hostResolution.name !== action.name
        ) {
          process.stderr.write(
            `[h2a] skipped ${action.slug}: ${action.name} does not resolve to a single tmux host (resolver: ${hostResolution.state}); refusing a destructive act.\n`,
          );
          continue;
        }
        if (!killLocalSession(hostResolution.name, safety.identity)) {
          process.stderr.write(
            `[h2a] skipped ${action.slug}: tmux session ${action.name} changed or was no longer proven dead immediately before kill.\n`,
          );
          continue;
        }
        const restoreLoopEnv = replaceAnthropicGatewayEnvironment(
          process.env,
          loopEntryGatewayEnv,
        );
        try {
          const gatewayMode = resolveResumedGatewayMode(
            action.profile, "auto", entry.gatewayMode, entry.gatewayProvenance,
          );
          await injectLlmMeshGatewayEnv(gatewayMode, true, localSessionName(action.slug), action.profile);
          const { name, agentPane } = startLocalSession(
            action.profile,
            action.command,
            entry.cwd,
            localResumeArgs(action.profile, action.convId, {
              bare: resolveClaudeBare(action.profile, entry.bare),
              manual: isD2ProxiedClaude(action.profile, gatewayMode), cwd: entry.cwd,
            }),
            action.slug,
            undefined,
            {
              sessionClass,
              resumeId: action.convId,
              attachedTerminal: true,
            },
          );
          enrollFromRun({
            profile: action.profile,
            slug: action.slug,
            tmuxSession: name,
            // startLocalSession above launched a tmux terminal: record the
            // ACTUAL host explicitly (the write boundary refuses defaults).
            hostKind: "local-tmux",
            cwd: entry.cwd,
            sessionClass,
            convId: action.convId,
            ...(entry.gatewayMode !== undefined
              ? { gatewayMode: entry.gatewayMode }
              : {}),
            ...(entry.gatewayProvenance !== undefined
              ? { gatewayProvenance: entry.gatewayProvenance }
              : {}),
            ...(entry.bare !== undefined ? { bare: entry.bare } : {}),
          });
          const wake = wakeRelaunchedSession(
            relaunchContinuationPrompt(entry.task),
            {
              deliverContinuation: (prompt) =>
                deliverInitialPrompt(
                  agentPane!,
                  prompt,
                  {
                    capturePane: capturePaneVisible,
                    clearComposer: clearPaneComposer,
                    pasteBlock: pasteLiteralBlock,
                    submit: submitPane,
                    cpuMs: paneTreeCpuMs,
                    sleep: sleepSync,
                    now: () => Date.now(),
                  },
                  { sessionKey: `tmux:${name}` },
                ),
              submitConfirmation: () => submitPane(agentPane!),
              capturePane: () => capturePaneVisible(agentPane!),
              sleep: sleepSync,
              now: () => Date.now(),
            },
            { sessionKey: `tmux:${name}` },
          );
          if (wake.confirmation === "auto-passed") {
            process.stderr.write(
              `[h2a] ${action.slug}: Claude stale-session confirmation auto-passed once\n`,
            );
          }
          if (wake.state !== "working") {
            process.stderr.write(
              `[h2a] FAILED to wake ${action.slug} after resume: ${wake.reason}\n` +
                (wake.capture ? `[h2a] last screen:\n${wake.capture}\n` : ""),
            );
            continue;
          }
          ok += 1;
          process.stderr.write(
            `[h2a] force-restarted ${action.slug}: ${action.cmd}; objective re-injected; agent WORKING ` +
              `(${Math.round(wake.delivery.cpuDeltaMs)}ms CPU, ${wake.delivery.evidence})\n`,
          );
        } catch (error) {
          process.stderr.write(
            `[h2a] FAILED to force-restart ${action.slug} after killing ${action.name}: ${(error as Error).message}\n`,
          );
        } finally {
          restoreLoopEnv();
        }
      }
      process.stderr.write(
        `[h2a] force-restarted ${ok}/${plan.actions.length}${plan.skipped.length ? `, ${plan.skipped.length} skipped` : ""}\n`,
      );
      if (ok !== plan.actions.length) process.exitCode = 1;
    });

  // ---------------------------------------------------------------------------
  // Reliability slice 2 (throttle phase 2) — auto-resume RATE-LIMITED INTERACTIVE
  // local tmux sessions, staggered + hands-off.
  //
  // INTERACTIVE `h2a run` sessions (claude/codex/agy in a live pane) do NOT
  // exit on a transient provider rate-limit — they STALL until a human pokes them.
  // This passes the pure `planInteractiveResume` the per-session pane tail
  // (detectThrottle source), `#{session_attached}` (the HARD detached-only guard),
  // and a stall verdict (idle shell OR an unchanged tail since the previous pass),
  // and nudges ONLY detached + stalled + due + under-cap sessions with a minimal
  // "continue" send-keys — at most the AIMD cap per pass, oldest-throttle first.
  //
  // SAFETY: we NEVER send keys into an attached pane (a human is there). DEFAULT
  // DRY-RUN — it just prints what it WOULD resume; `--apply` (or `--watch`) is the
  // opt-in that actually nudges.
  // ---------------------------------------------------------------------------

  /** Interactive (claude/codex/agy) local-tmux sessions, optional slug filter. */
  const listInteractiveThrottleSessions = (
    filter: string | undefined,
  ): Array<{ session: InteractiveSession; slug: string }> => {
    const enrolledAtBySlug = new Map<string, string>();
    // Unknown registry read → empty map (degrade): enrolledAt only refines
    // the throttle bookkeeping's startedAt; sessions still come from the
    // live tmux inventory, so nothing is asserted absent.
    const throttleRead = loadRegistry();
    for (const e of throttleRead.state === "ok" ? throttleRead.entries : []) {
      if (e.kind === "local-tmux") enrolledAtBySlug.set(e.id, e.enrolledAt);
    }
    const out: Array<{ session: InteractiveSession; slug: string }> = [];
    for (const s of listLocalSessions()) {
      if (filter && !s.slug.includes(filter)) continue;
      const tool = coerceRegistryTool(s.profile);
      if (!tool) continue; // shell/opencode/… aren't agent CLIs with a throttle shape
      out.push({
        slug: s.slug,
        session: {
          name: s.name,
          type: tool,
          startedAt: enrolledAtBySlug.get(s.slug) ?? Date.now(),
        },
      });
    }
    return out;
  };

  /** Re-read `#{session_attached}` and return true ONLY when it is exactly 0. */
  const isDetachedNow = (name: string): boolean =>
    sessionAttachedCount(name) === 0;

  /**
   * One supervision pass over interactive sessions. The `throttleState` and
   * `prevTailHash` maps are owned by the caller so a `--watch` loop carries the
   * backoff bookkeeping + the prior tails (for the unchanged-tail stall signal)
   * across passes. `apply` gates the actual send-keys nudge. Returns the plan
   * (caller prints) plus the count actually nudged.
   */
  const interactiveResumePass = (
    filter: string | undefined,
    cap: number,
    apply: boolean,
    throttleState: Map<string, InteractiveThrottleInfo>,
    prevTailHash: Map<string, string>,
  ): { plan: InteractiveResumePlan; nudged: number } => {
    const found = listInteractiveThrottleSessions(filter);
    const sessions = found.map((f) => f.session);
    const attachedMap: Record<string, number | undefined> = {};
    const paneTails: Record<string, string | undefined> = {};
    const stalledMap: Record<string, boolean | undefined> = {};
    const liveNames = new Set<string>();
    for (const { session } of found) {
      liveNames.add(session.name);
      attachedMap[session.name] = sessionAttachedCount(session.name);
      const tail = capturePane(session.name, THROTTLE_TAIL_LINES);
      paneTails[session.name] = tail;
      // Stall corroboration: an idle shell (CLI dropped to the wrapper's bash) is
      // definitely stalled; otherwise compare the tail to the previous pass — an
      // UNCHANGED tail (and we saw it before) means the agent isn't producing
      // output, i.e. it is stuck on the rate-limit. A first sighting (no prior
      // hash) is NOT corroborated (conservative: wait one pass before nudging).
      const idle = localSessionIdle(session.name);
      const prev = prevTailHash.get(session.name);
      stalledMap[session.name] = idle || (prev !== undefined && prev === tail);
      prevTailHash.set(session.name, tail);
    }
    // Drop bookkeeping for sessions that are gone (don't leak across a fleet's life).
    for (const key of [...throttleState.keys()])
      if (!liveNames.has(key)) throttleState.delete(key);
    for (const key of [...prevTailHash.keys()])
      if (!liveNames.has(key)) prevTailHash.delete(key);

    const throttleStateObj: Record<
      string,
      InteractiveThrottleInfo | undefined
    > = {};
    for (const [k, v] of throttleState) throttleStateObj[k] = v;

    const plan = planInteractiveResume({
      sessions,
      now: Date.now(),
      throttleState: throttleStateObj,
      attachedMap,
      paneTails,
      stalledMap,
      cap,
    });

    let nudged = 0;
    if (apply) {
      // Unknown registry read → empty map (degrade): the nudge then goes
      // through relaunchInSession instead of the lease-scoped variant; no
      // session is asserted absent and nothing is killed either way.
      const leaseRead = loadRegistry();
      const leaseIdByTmuxSession = new Map(
        (leaseRead.state === "ok" ? leaseRead.entries : [])
          .filter((entry) => entry.tmuxSession !== undefined)
          .map((entry) => [entry.tmuxSession!, entry.id]),
      );
      for (const r of plan.toResume) {
        // DOUBLE-CHECK the attached guard at the moment of action (the pure plan
        // already excluded attached panes, but re-read in case a human just
        // attached between capture and nudge — belt and braces on a live pane).
        if (!isDetachedNow(r.name)) {
          process.stderr.write(
            `[h2a] ${r.name} (${r.type}) just got attached — skipping the nudge\n`,
          );
          continue;
        }
        const sessionId = leaseIdByTmuxSession.get(r.name);
        const ok =
          sessionId !== undefined
            ? relaunchSessionWithLease({
                sessionId,
                tmuxSession: r.name,
                command: interactiveResumeNudge(r.type),
                mode: "cli-input",
                profile: r.type,
              })
            : relaunchInSession(r.name, interactiveResumeNudge(r.type), {
                mode: "cli-input",
                profile: r.type,
              });
        if (ok) {
          nudged += 1;
          throttleState.set(r.name, r.next);
          process.stderr.write(
            `[h2a] nudged ${r.name} (${r.type}) — continue (attempt ${r.next.attempts})\n`,
          );
        } else {
          process.stderr.write(`[h2a] FAILED to nudge ${r.name}\n`);
        }
      }
    }
    return { plan, nudged };
  };

  program
    .command("resume-throttled [filter]")
    .description(
      "Auto-resume RATE-LIMITED INTERACTIVE local tmux sessions (claude/codex/agy). Detects the provider's transient rate-limit in each pane, and nudges ONLY a DETACHED, stalled session back to life (a minimal `continue`) — staggered (AIMD cap, oldest-first, backoff). NEVER touches a pane a human is attached to. DRY-RUN by default; --apply to actually nudge, or --watch to loop. [filter] = only sessions whose slug contains it.",
    )
    .option(
      "--apply",
      "actually send the resume nudge (default: dry-run, just print what it WOULD do)",
    )
    .option(
      "--watch <minutes>",
      "loop in the FOREGROUND every <minutes> (implies --apply); Ctrl-C to stop. Run it in a dedicated tmux window",
    )
    .option(
      "--max-concurrent <n>",
      "AIMD cap: max sessions nudged per pass (default: config maxConcurrent / REMOTE_MAX_CONCURRENT / 16)",
    )
    .action(
      async (
        filter: string | undefined,
        opts: { apply?: boolean; watch?: string; maxConcurrent?: string },
      ) => {
        if (!tmuxAvailable()) {
          process.stderr.write("[h2a] tmux is not installed locally\n");
          process.exitCode = 1;
          return;
        }
        const capRaw =
          opts.maxConcurrent !== undefined
            ? Number.parseInt(opts.maxConcurrent, 10)
            : (getMaxConcurrent() ?? DEFAULT_MAX_CONCURRENT);
        const cap =
          Number.isFinite(capRaw) && capRaw > 0
            ? capRaw
            : DEFAULT_MAX_CONCURRENT;
        const minutes =
          opts.watch === undefined ? undefined : parseWatchMinutes(opts.watch);
        // --watch implies --apply (a dry-run loop would be pointless).
        const apply = opts.apply === true || minutes !== undefined;
        const throttleState = new Map<string, InteractiveThrottleInfo>();
        const prevTailHash = new Map<string, string>();

        const runOnce = () => {
          const { plan, nudged } = interactiveResumePass(
            filter,
            cap,
            apply,
            throttleState,
            prevTailHash,
          );
          for (const line of plan.advisories) process.stderr.write(`${line}\n`);
          if (!apply) {
            process.stderr.write(
              `[h2a] DRY-RUN — would resume ${plan.toResume.length} session(s) ` +
                `(${plan.throttled.length} throttled, cap ${cap}). Pass --apply to nudge them.\n`,
            );
          } else {
            process.stderr.write(
              `[h2a] resume-throttled: nudged ${nudged}/${plan.toResume.length} ` +
                `(${plan.throttled.length} throttled, cap ${cap})\n`,
            );
          }
          return { failed: 0 };
        };

        if (minutes === undefined) {
          runOnce();
          return;
        }
        process.stderr.write(
          `[h2a] resume-throttled watching (cap ${cap}, every ${minutes} min) — Ctrl-C to stop\n`,
        );
        process.exitCode = await watchRefreshLoop(minutes, async () =>
          runOnce(),
        );
      },
    );

  // ---------------------------------------------------------------------------
  // relay — bridge the local agent network (~/h2a-workspace/.h2a) with session Pods
  // ---------------------------------------------------------------------------

  const relayCommand = program
    .command("relay")
    .alias("h2a")
    .description(
      "h2a agent-network helpers (local file store: ~/h2a-workspace/.h2a)",
    );
  relayCommand
    .command("ping <instance>")
    .description(
      "Drop an `h2a.ping` envelope into the local h2a inbox for <instance> (e.g. codex:remote:sess-1). Use --bridge to push it to a remote session immediately.",
    )
    .option("--from <instance>", "sender h2a instance", "remote:cli")
    .option("-m, --message <text>", "ping message body", "ping")
    .option("--root <path>", "local h2a root (default: ~/h2a-workspace/.h2a)")
    .option(
      "--bridge [sessionId]",
      "after queuing the ping, run one relay bridge pass for this remote session (defaults from <instance> when it is <tool>:remote:<sessionId>)",
    )
    .action(
      async (
        instance: string,
        opts: {
          from?: string;
          message?: string;
          root?: string;
          bridge?: string | boolean;
        },
      ) => {
        const ping = sendH2aPing({
          to: instance,
          ...(opts.from !== undefined ? { from: opts.from } : {}),
          ...(opts.message !== undefined ? { message: opts.message } : {}),
          cwd: process.cwd(),
          ...(opts.root !== undefined ? { localRoot: opts.root } : {}),
        });
        process.stderr.write(
          `[h2a] relay ping ${ping.written ? "queued" : "already queued"} for ${instance}: ${ping.path}\n`,
        );
        if (opts.bridge === undefined) return;

        const sessionId =
          typeof opts.bridge === "string"
            ? opts.bridge
            : remoteSessionIdFromInstance(instance);
        if (!sessionId) {
          process.stderr.write(
            "[h2a] --bridge needs a session id, or an instance shaped like <tool>:remote:<sessionId>\n",
          );
          process.exitCode = 1;
          return;
        }
        const url = getConfiguredRemote();
        await ensureConnected(url);
        const profile = (await getRemoteSession(url, sessionId)).session
          .profile;
        const { bridgeSession } = await import("./h2a-bridge.js");
        try {
          const r = await bridgeSession(sessionId, { profile });
          process.stderr.write(
            `[h2a] relay bridge ${sessionId} (${profile}) pulled=${r.pulled} pushed=${r.pushed} skipped=${r.skipped}` +
              `${r.failed > 0 ? ` failed=${r.failed}` : ""}\n`,
          );
          if (r.failed > 0) process.exitCode = 1;
        } catch (error) {
          process.stderr.write(
            `[h2a] relay bridge ${sessionId} failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}\n`,
          );
          process.exitCode = 1;
        }
      },
    );

  relayCommand
    .command("bridge [sessionId]")
    .description(
      "Bridge h2a envelopes with session Pod(s) over kubectl exec: PULL envelopes the Pod's agent emitted (Pod inbox/* minus the Pod's own instances) into the local inboxes, PUSH local envelopes addressed to the Pod's instances (<tool>:remote:<sessionId> + the Pod's registry) into the Pod. Idempotent by file name (existing files are skipped, never overwritten), NEVER deletes (acks/cleanup belong to h2a). A Pod without ~/h2a-workspace/.h2a gets the skeleton + README. Without sessionId: every live session.",
    )
    .option(
      "--watch <minutes>",
      "repeat the bridge every N minutes in the FOREGROUND; Ctrl-C to stop",
    )
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  $ h2a relay bridge sess-abc           one pass for one session",
        "  $ h2a relay bridge                    one pass for every live session",
        "  $ h2a relay bridge --watch 5          foreground loop, every 5 min",
        "  Run the watch in a dedicated tmux window, e.g.:",
        "    tmux new-window -n h2a-bridge 'h2a relay bridge --watch 5'",
        "",
      ].join("\n"),
    )
    .action(async (sessionId: string | undefined, opts: { watch?: string }) => {
      const watchMinutes =
        opts.watch === undefined ? undefined : parseWatchMinutes(opts.watch);
      // Dynamic import: keeps the h2a bridge out of every other command's path.
      const { bridgeSession } = await import("./h2a-bridge.js");
      const url = getConfiguredRemote();
      await ensureConnected(url);
      const pass = async (): Promise<{ failed: number }> => {
        // Re-ensure the tunnel each pass (idempotent): a --watch loop must
        // survive a control-plane redeploy that kills the port-forward.
        await ensureConnected(url);
        const sessions = sessionId
          ? [
              {
                id: sessionId,
                profile: (await getRemoteSession(url, sessionId)).session
                  .profile,
              },
            ]
          : (await listRemoteSessions(url)).map((s) => ({
              id: s.id,
              profile: s.profile,
            }));
        if (sessions.length === 0) {
          process.stderr.write("[h2a] no live remote sessions to bridge\n");
          return { failed: 0 };
        }
        let failed = 0;
        const bridgeTunnel = getTunnel();
        for (const s of sessions) {
          // DEAD-POD GUARD: a non-Running (Evicted/OOM/completed) Pod can't be
          // exec'd — skip it with a single advisory instead of a per-pass
          // `cannot exec into a completed pod` error. Running Pods bridge as before.
          if (bridgeTunnel) {
            const liveness = checkPodLiveness(bridgeTunnel, `session-${s.id}`);
            if (!liveness.executable) {
              process.stderr.write(
                `${deadPodAdvisory(s.id, liveness.phase)}\n`,
              );
              continue;
            }
          }
          try {
            const r = await bridgeSession(s.id, { profile: s.profile });
            if (r.failed > 0) failed += 1;
            process.stderr.write(
              `[h2a] relay bridge ${s.id} (${s.profile}) pulled=${r.pulled} pushed=${r.pushed} skipped=${r.skipped}` +
                `${r.failed > 0 ? ` failed=${r.failed}` : ""}` +
                `${r.scaffolded ? " (pod .h2a scaffolded)" : ""}\n`,
            );
          } catch (error) {
            failed += 1;
            process.stderr.write(
              `[h2a] relay bridge ${s.id} failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}\n`,
            );
          }
        }
        return { failed };
      };
      if (watchMinutes !== undefined) {
        process.exitCode = await watchRefreshLoop(watchMinutes, pass);
        return;
      }
      const { failed } = await pass();
      if (failed > 0) process.exitCode = 1;
    });

  program
    .command("restore [group]")
    .description(
      'Ouvre le poste: toutes les sessions dev natives dans CE terminal, mortes relancées (--windows: mode historique, une fenêtre par groupe, onglet par session). Sans argument: tous les groupes. Avec [group]: ce lot seulement (ex: `h2a restore "full remote"`). Groupes LOCAUX = sessions claude/codex sous ~/src/* hébergées par le PTY natif (défaut) ou tmux legacy; une PTY vivante non contrôlée est rattachée et une PTY déjà contrôlée reste protégée contre un second terminal. Groupes REMOTE = sessions SCW (`h2a attach <id> --exec`). Layout: champ `layout` de la config.',
    )
    .option("--dry-run", "affiche le layout calculé sans ouvrir de terminaux")
    .option(
      "--station",
      "accepté sans effet: le poste est le défaut (ouvre les sessions natives vivantes dans CE terminal, une affichée à la fois, avec le panneau latéral; Ctrl-\\ ferme le poste)",
    )
    .option(
      "--windows",
      "mode historique: une fenêtre par groupe, onglet par session, avec ou sans TTY (le poste est le défaut; --lazy y est refusé)",
    )
    .option(
      "--lazy",
      "ne vaut que pour le poste (restore --station --lazy): liste les sessions relançables sans les relancer",
    )
    .option(
      "--reattach",
      "rouvre les sessions tmux déjà visibles; côté PTY natif, rattache une session non contrôlée mais refuse toujours un second contrôleur concurrent",
    )
    .option(
      "--llm-gateway",
      "force la gateway llm-mesh pour les sessions relancées; les sessions vivantes sont seulement rattachées et gardent leur posture",
    )
    .option("--gw", "alias de --llm-gateway")
    .option(
      "--no-llm-gateway",
      "force le mode direct pour les sessions relancées; les sessions vivantes sont seulement rattachées et gardent leur posture",
    )
    .option("--no-gw", "alias de --no-llm-gateway")
    .action(
      async (
        group: string | undefined,
        opts: {
          dryRun?: boolean;
          station?: boolean;
          windows?: boolean;
          lazy?: boolean;
          reattach?: boolean;
          llmGateway?: boolean;
          gw?: boolean;
          noLlmGateway?: boolean;
          noGw?: boolean;
        },
      ) => {
        // S6: --lazy never applies to the historical --windows mode; it
        // refuses with zero effect. --dry-run always wins below with the
        // plan preview, whatever else was passed.
        if (opts.windows && opts.lazy && !opts.dryRun) {
          process.stderr.write(`[h2a] ${humanOutputText("restore.refusal.lazyWindows")}\n`);
          process.exitCode = 1;
          return;
        }
        // Optional restore-launch gateway override. "auto" (no flag) leaves
        // each session on its pinned posture; an existing live session is only
        // attached so restore never replaces it to change gateway posture.
        // Pure read of the flags: no config touch, no process, no network.
        let forceGateway: "gateway" | "direct" | undefined;
        try {
          const mode = gatewayModeFromOptions(opts);
          if (mode !== "auto") forceGateway = mode;
        } catch (error) {
          process.stderr.write(`[h2a] ${(error as Error).message}.\n`);
          process.exitCode = 1;
          return;
        }
        // ARCH.md §1 L3.2 & §3 L5: interactive `h2a restore` (without
        // --windows or --dry-run) MUST reach the station IMMEDIATELY with ZERO
        // startup network, MCP, gateway prewarm, remote probe, or Track calls.
        // L5 delivers pinning & native hosting: the default station queues
        // eligible pins in startup order (swarm -> k8s -> portfolios) AFTER
        // the first paint (zero launches at render, clickable in <= 1 s),
        // while `--lazy` stays in safe consultation mode (all pins displayed,
        // zero automatic launches, `[active ailleurs]` guard on every click).
        if (!opts.windows && !opts.dryRun) {
          process.exitCode = restoreStation({
            ...(group ? { group } : {}),
            ...(opts.lazy === true ? { lazy: true as const } : {}),
            ...(forceGateway ? { forceGateway } : {}),
          });
          return;
        }
        const cfg = getLayoutConfig();
        // ARCH.md §1 L1.2: select requested OPEN remote groups before probing
        // so a closed remote group never triggers a remote connection.
        const candidateGroups = group ? matchLayoutGroupsByQuery(cfg.groups, group) : cfg.groups;
        const needRemote = candidateGroups.some(
          (g) => g.remote && isLayoutGroupOpen(g),
        );

        const restoreOpts: RestoreOptions = {};
        if (group) restoreOpts.group = group;
        if (opts.dryRun) restoreOpts.dryRun = true;

        if (forceGateway) restoreOpts.forceGateway = forceGateway;

        const centralMcp = await prepareCentralMcpForRestore({ root: process.cwd() });
        if (centralMcp?.status === "degraded") {
          process.stderr.write(
            `[h2a] central MCP unavailable, falling back to per-session sidecar: ${centralMcp.reason}\n`,
          );
        }

        // The remote listing stays out of the station path (S2/S6): the
        // station is a native-terminal process and never opens the window
        // layout. The plan preview (--dry-run) keeps the full picture instead.
        if (needRemote && (opts.windows || opts.dryRun)) {
          const url = getConfiguredRemote();
          await ensureConnected(url);
          const sessions = await listRemoteSessions(url);
          restoreOpts.remoteTabs = sessions.map((s) => {
            const wp = s.workspacePath;
            const cwd = wp && existsSync(wp) ? wp : homedir();
            return { id: s.id, label: projectName(s), cwd };
          });
          if (restoreOpts.remoteTabs.length === 0) {
            process.stderr.write(
              "[h2a] aucune session SCW (h2a ls vide) pour le groupe remote\n",
            );
          }
        }

        if (opts.reattach) restoreOpts.reattach = true;
        // Only explicit --gw prewarms globally. In auto mode, any pinned
        // gateway session acquires its gateway through its own launch.
        if (forceGateway === "gateway") {
          try {
            await prepareLlmMeshForRestore({
              dryRun: Boolean(opts.dryRun),
              mode: forceGateway,
            });
          } catch (error) {
            process.stderr.write(`[h2a] ${(error as Error).message}\n`);
            process.exitCode = 1;
            return;
          }
        }
        const restoreResult = restoreLayout(restoreOpts);
        const { total } = restoreResult;
        const ledger = Array.isArray(restoreResult.ledger) ? restoreResult.ledger : undefined;
        const observedTotals =
          restoreResult.observedTotals && typeof restoreResult.observedTotals === "object"
            ? restoreResult.observedTotals
            : undefined;
        if (typeof restoreResult.exitCode === "number" && restoreResult.exitCode !== 0) {
          process.exitCode = restoreResult.exitCode;
        }
        if (ledger !== undefined) {
          if (ledger.length === 0) {
            process.stderr.write(`[h2a] ${humanOutputText("restore.ledger.noCandidates")}\n`);
          } else {
            for (const entry of ledger) {
              const labelKey =
                entry.outcome === "already-active"
                  ? "restore.ledger.alreadyActive"
                  : entry.outcome === "attached"
                    ? "restore.ledger.attached"
                    : entry.outcome === "resumed-in-place"
                      ? "restore.ledger.resumedInPlace"
                      : entry.outcome === "recreated"
                        ? "restore.ledger.recreated"
                        : entry.outcome.startsWith("deferred:")
                          ? "restore.ledger.deferred"
                          : entry.outcome.startsWith("excluded:")
                            ? "restore.ledger.excluded"
                            : "restore.ledger.failed";
              process.stderr.write(
                `  [ledger] ${entry.label}: ${humanOutputText(labelKey)} (${entry.outcome})\n`,
              );
            }
            if (observedTotals !== undefined) {
              let totalsLine = humanOutputText("restore.ledger.totals");
              for (const [k, v] of Object.entries(observedTotals)) {
                totalsLine = totalsLine.split(`{${k}}`).join(String(v));
              }
              process.stderr.write(`[h2a] ${totalsLine}\n`);
            }
          }
        }
        if (total === 0) {
          process.stderr.write(
            `[h2a] rien à relancer${group ? ` pour le groupe "${group}"` : ""}\n`,
          );
        } else if (
          !opts.dryRun &&
          ledger !== undefined &&
          ledger.length > 0 &&
          ledger.every((entry) => entry.outcome.startsWith("deferred:"))
        ) {
          // L5: pin layouts defer to the unique native station (zero OS
          // windows here); say deferred, never "relaunched".
          process.stderr.write(
            `[h2a] ${total} onglet(s) différé(s) vers la station native (lancez \`h2a restore\`)\n`,
          );
        } else {
          process.stderr.write(
            `[h2a] ${total} onglet(s)${opts.dryRun ? " (dry-run, rien ouvert)" : " relancé(s)"}\n`,
          );
        }
      },
    );

  // ---------------------------------------------------------------------------
  // enroll — live-session registry plumbing (called by Claude Code hooks)
  // ---------------------------------------------------------------------------

  program
    .command("enroll")
    .description(
      "Plumbing for the live-session registry (feeds `h2a ls`/`h2a restore`). " +
        "Hook mode (--hook claude-start|claude-end) is wired by --install-hooks into " +
        "~/.claude/settings.json (idempotent; backs up settings.json.bak.<epoch>) and " +
        "always exits 0 so it can never break the host claude session. " +
        "codex, muse, agy and vibe have no reliable session hook: their sessions are enrolled by `h2a run` " +
        "and bound to the pane PID/fd/cwd (refreshed on switch/stop). Manual mode: --tool/--cwd/--conv/--pid/--label.",
    )
    .option(
      "--hook <name>",
      "hook mode: claude-start | claude-end (reads the Claude Code hook JSON on stdin)",
    )
    .option(
      "--install-hooks",
      "merge the SessionStart/SessionEnd enroll hooks into Claude Code's settings.json (idempotent)",
    )
    .option(
      "--settings <path>",
      "settings.json path for --install-hooks (default: ~/.claude/settings.json)",
    )
    .option("--tool <tool>", "manual mode: claude | codex | agy | muse | vibe")
    .option(
      "--cwd <dir>",
      "manual mode: session working directory (default: cwd)",
    )
    .option(
      "--conv <id>",
      "manual mode: conversation id (used by restore --resume)",
    )
    .option("--pid <pid>", "manual mode: process id used for liveness checks")
    .option("--label <label>", "manual mode: display label")
    .action(
      async (opts: {
        hook?: string;
        installHooks?: boolean;
        settings?: string;
        tool?: string;
        cwd?: string;
        conv?: string;
        pid?: string;
        label?: string;
      }) => {
        if (opts.installHooks) {
          // A hook whose entry cannot be resolved is a hook that will not run:
          // the reason must reach the operator, not just a missing hook.
          const result = installClaudeHooks(opts.settings, {
            warn: (line: string) => process.stderr.write(`${line}\n`),
          });
          if (!result.changed) {
            process.stderr.write(
              `[h2a] enroll hooks already installed in ${result.settingsPath}\n`,
            );
            return;
          }
          if (result.backupPath) {
            process.stderr.write(`[h2a] backup: ${result.backupPath}\n`);
          }
          process.stderr.write(
            `[h2a] ${[
              result.installed.length > 0
                ? `installed ${result.installed.join(" + ")}`
                : undefined,
              result.migrated.length > 0
                ? `migrated ${result.migrated.join(" + ")}`
                : undefined,
            ]
              .filter((part): part is string => part !== undefined)
              .join("; ")} enroll hooks in ${result.settingsPath}\n`,
          );
          return;
        }
        if (opts.hook) {
          // MUST always exit 0: errors on stderr only, never break the hook host.
          try {
            const raw = await readStdin();
            const result = handleClaudeHook(opts.hook, raw);
            if (!result.ok) {
              process.stderr.write(
                `[h2a] enroll hook ignored: ${result.error}\n`,
              );
            }
          } catch (error) {
            process.stderr.write(
              `[h2a] enroll hook ignored: ${String(error)}\n`,
            );
          }
          return;
        }
        if (opts.tool) {
          const result = manualEnroll({
            tool: opts.tool,
            ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
            ...(opts.conv !== undefined ? { conv: opts.conv } : {}),
            ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
            ...(opts.label !== undefined ? { label: opts.label } : {}),
          });
          if (!result.ok) throw new Error(result.error ?? "enroll failed");
          process.stderr.write(`[h2a] enrolled (${opts.tool})\n`);
          return;
        }
        process.stderr.write(
          "[h2a] enroll: pass --hook <name>, --install-hooks, or --tool <tool> (see --help)\n",
        );
      },
    );

  const layoutCommand = program
    .command("layout")
    .description(
      "Layout auto-enregistré par `h2a restore` (layout-last.json)",
    );

  layoutCommand
    .command("show")
    .description(
      "Affiche le dernier layout lancé (fenêtres, onglets, commandes)",
    )
    .action(() => {
      const last = readLastLayout();
      if (!last) {
        process.stderr.write(
          "[h2a] aucun layout enregistré (lance `h2a restore` d'abord)\n",
        );
        return;
      }
      process.stdout.write(`at: ${last.at}\n`);
      if (last.group) process.stdout.write(`group: ${last.group}\n`);
      for (const win of last.windows) {
        process.stdout.write(`\n${win.title} (${win.tabs.length} onglet(s))\n`);
        for (const t of win.tabs) {
          process.stdout.write(`  - ${t.label}  ${t.cwd}\n      ${t.cmd}\n`);
        }
      }
    });

  layoutCommand
    .command("ls")
    .alias("portfolios")
    .description("List configured portfolios (`layout.groups`) and their open/closed state")
    .option("--json", "emit structured JSON")
    .action((opts: { json?: boolean }) => {
      const cfg = getLayoutConfig();
      const rows = cfg.groups.map((g, idx) => ({
        key: layoutGroupKey(g, idx),
        ...(g.id !== undefined ? { id: g.id } : {}),
        title: g.title,
        open: isLayoutGroupOpen(g),
        permanent: g.permanent === true,
        remote: g.remote === true,
        projects: g.projects ?? [],
        ...(g.readOnlyReason !== undefined ? { readOnlyReason: g.readOnlyReason } : {}),
      }));
      if (opts.json) {
        process.stdout.write(JSON.stringify({ kind: "h2a.layout.portfolios", groups: rows }, null, 2) + "\n");
        return;
      }
      if (rows.length === 0) {
        process.stdout.write("[h2a] no portfolios configured\n");
        return;
      }
      for (const row of rows) {
        const state = row.open ? "open" : "closed";
        const flags = [
          state,
          ...(row.permanent ? ["permanent"] : []),
          ...(row.remote ? ["remote"] : []),
          ...(row.readOnlyReason ? [`read-only:${row.readOnlyReason}`] : []),
        ].join(" ");
        const idTag = row.id ? ` [${row.id}]` : "";
        process.stdout.write(`${row.open ? "▾" : "▸"} ${row.title}${idTag} [${flags}] (${row.projects.length} project(s))\n`);
      }
    });

  const emitPortfolioMutationResult = (
    portfolio: string,
    open: boolean,
    res: ReturnType<typeof setLayoutGroupOpen>,
  ): void => {
    const status = res.status ?? (res.found ? "saved" : "not-found");
    if (status === "saved") {
      const label = res.group?.title ?? portfolio;
      const actionWord = open ? "opened" : "closed";
      const alreadyWord = open ? "already open" : "already closed";
      process.stdout.write(
        `[h2a] portfolio "${label}" ${actionWord}${res.changed ? " (saved)" : ` (${alreadyWord})`}\n`,
      );
      return;
    }
    process.exitCode = 1;
    if (status === "not-found") {
      process.stderr.write(`[h2a] portfolio not found: "${portfolio}"\n`);
      return;
    }
    if (status === "ambiguous") {
      const detail = res.matches && res.matches.length > 0 ? ` (${res.matches.join(", ")})` : "";
      process.stderr.write(`[h2a] portfolio key ambiguous: "${portfolio}"${detail}\n`);
      return;
    }
    if (status === "permanent") {
      const label = res.group?.title ?? portfolio;
      process.stderr.write(`[h2a] portfolio "${label}" is permanent and cannot be closed\n`);
      return;
    }
    process.stderr.write(
      `[h2a] failed to update portfolio "${portfolio}": ${res.reason ?? "write error"}\n`,
    );
  };

  layoutCommand
    .command("open <portfolio>")
    .description("Open a configured portfolio (`layout.groups[].open = true`) and persist to config")
    .action((portfolio: string) => {
      emitPortfolioMutationResult(portfolio, true, setLayoutGroupOpen(portfolio, true));
    });

  layoutCommand
    .command("close <portfolio>")
    .description("Close a configured portfolio (`layout.groups[].open = false`) so restore skips it and persist to config")
    .action((portfolio: string) => {
      emitPortfolioMutationResult(portfolio, false, setLayoutGroupOpen(portfolio, false));
    });

  const emitPinMutationResult = (
    action: "pin" | "unpin",
    res: ReturnType<typeof writePortfolioPin>,
  ): void => {
    if (res.ok) {
      process.stdout.write(
        `[h2a] ${action === "pin" ? "pinned" : "unpinned"}${res.changed ? " (saved)" : " (no change)"} (op=${res.opId})\n`,
      );
      return;
    }
    process.exitCode = 1;
    process.stderr.write(`[h2a] ${action} failed (${res.status}): ${res.reason}\n`);
  };

  layoutCommand
    .command("pin <portfolio> <convId> [label]")
    .description("Pin a conversation to a portfolio via the atomic L5 writer (same locked writer as the import)")
    .action((portfolio: string, convId: string, label?: string) => {
      emitPinMutationResult(
        "pin",
        writePortfolioPin({
          configPath: resolveConfigPath(),
          target: portfolio,
          action: "pin",
          convId,
          ...(label !== undefined ? { label } : {}),
        }),
      );
    });

  layoutCommand
    .command("unpin <portfolio> <convId>")
    .description("Unpin a conversation (cancels its queued relaunch without killing its live PTY; never lifts an owner stop)")
    .action((portfolio: string, convId: string) => {
      emitPinMutationResult(
        "unpin",
        writePortfolioPin({ configPath: resolveConfigPath(), target: portfolio, action: "unpin", convId }),
      );
    });

  program
    .command("attach <urlOrSessionId> [sessionId]")
    .description(
      "Attach to a session. Resolves a LOCAL tmux session (by slug) first, otherwise a remote session on the control-plane. URL is optional when a default remote is configured.",
    )
    .option(
      "--exec",
      "force exec-into-Pod-tmux attach (this is the DEFAULT when a tunnel is configured: UTF-8, native scrollback + copy)",
    )
    .option(
      "--ws",
      "force the legacy WS/SSE attach (control-plane proxy) instead of exec",
    )
    .option("--local", "force local tmux lookup")
    .option("--takeover", "detach the current native terminal controller and attach here")
    .option(
      "--headless-terminal",
      "attach a persistent 160x48 PTY client without taking over this terminal (local sessions only)",
    )
    .action(
      async (
        first: string,
        second: string | undefined,
        opts: {
          exec?: boolean;
          ws?: boolean;
          local?: boolean;
          headlessTerminal?: boolean;
          takeover?: boolean;
        },
      ) => {
        // Local tmux session? (unless an explicit URL/sessionId pair is given).
        if (second === undefined && !looksLikeUrl(first)) {
          const localTarget = resolveManagedLocalTarget(first);
          if (localTarget.kind === "ambiguous") {
            reportAmbiguousLocalTarget(first, "attach", localTarget.names);
            process.exitCode = 1;
            return;
          }
          if (localTarget.kind === "unknown") {
            // Unknown ≠ missing: falling through to the remote lookup would
            // attach a REMOTE homonym over an unprovable local session (F2).
            process.stderr.write(
              `[h2a] cannot attach ${first}: local session state is unknown (${localTarget.reason}); attach refused (fail closed).\n`,
            );
            process.exitCode = 1;
            return;
          }
          // A session started by `h2a run` is enrolled in the registry as
          // kind:"local-tmux". Trust that durable record even when a transient
          // `tmux list-sessions` miss hides the live session — otherwise a purely
          // LOCAL session is mis-routed to a k8s Pod (kubectl exec session-<name>
          // → NotFound → reconnect loop) as soon as a tunnel is configured.
          // `h2a ls` already merges registry + tmux; attach must not be less
          // reliable. When the registry says local but tmux can't reach it,
          // attachLocalSession fails with a clear LOCAL error (never a Pod).
          const localName =
            localTarget.kind === "found" ? localTarget.name : undefined;
          if (opts.local || localName) {
            if (!localName) {
              process.stderr.write(
                `[h2a] no local session "${first}" (see: h2a ls)\n`,
              );
              process.exitCode = 1;
              return;
            }
            // WHICH host: the symmetric resolver over BOTH persisted kinds —
            // a recorded host wins REGARDLESS of the other host's liveness,
            // probes only DISCOVER a session with no registry row, dual rows
            // and probe failures fail closed. Liveness then gates the ACT
            // below; it never re-routes a recorded session.
            const resolution = resolveManagedHost(localName, loadRegistry());
            if (resolution.state === "ambiguous") {
              process.stderr.write(
                `[h2a] cannot attach ${first}: this managed identity is recorded/live on BOTH local hosts (${resolution.candidates.join(", ")}); refusing to pick one. Clean up the conflicting registry rows first.\n`,
              );
              process.exitCode = 1;
              return;
            }
            if (resolution.state === "unknown") {
              process.stderr.write(
                `[h2a] cannot attach ${first}: local host state is unknown (${resolution.reason}); attach refused (fail closed).\n`,
              );
              process.exitCode = 1;
              return;
            }
            if (resolution.state === "missing") {
              process.stderr.write(
                `[h2a] no local session "${first}" on either local host (see: h2a ls)\n`,
              );
              process.exitCode = 1;
              return;
            }
            // Every act below targets the RESOLVED exact name (F1) — never
            // the pre-resolution lookup's name.
            const nativeTarget = resolution.kind === "local-native";
            if (opts.headlessTerminal) {
              if (nativeTarget) {
                process.stderr.write(
                  `[h2a] ${first} is hosted by the native PTY host, which owns a persistent PTY already; --headless-terminal is tmux-only.\n`,
                );
                process.exitCode = 1;
                return;
              }
              const terminal = ensureHeadlessTerminal(resolution.name);
              if (terminal.state === "unavailable") {
                process.stderr.write(
                  `[h2a] could not attach a persistent terminal to ${first}: ${terminal.reason}\n`,
                );
                process.exitCode = 1;
                return;
              }
              process.stderr.write(
                `[h2a] persistent terminal ${terminal.state} for ${first} (${terminal.attachedClients} attached client(s))\n`,
              );
              return;
            }
            if (nativeTarget) {
              // Liveness gates the ACT, not the host choice: attaching to a
              // session that is not running is refused on its own host — it
              // must never degrade into a tmux attach of the same name. A
              // probe FAILURE is not death: it refuses with its own reason.
              const nativeState = probeNativeSession(resolution.name);
              if (nativeState === "dead") {
                process.stderr.write(
                  `[h2a] native session ${first} is not running; attach refused ` +
                    `(the session stays native — resume it with h2a resume ${first} --attach).\n`,
                );
                process.exitCode = 1;
                return;
              }
              if (nativeState === "unknown") {
                process.stderr.write(
                  `[h2a] native session ${first}: host state is unknown (probe failed); attach refused (fail closed).\n`,
                );
                process.exitCode = 1;
                return;
              }
            }
            process.exitCode = nativeTarget
              ? attachNativeSession(resolution.name, undefined, { takeover: opts.takeover === true })
              : attachLocalSession(resolution.name);
            return;
          }
        }
        const { url, sessionId: rawSessionId } = resolveUrlAndSessionId(
          first,
          second,
        );
        await ensureConnected(url);
        // Resolve displayName → real UUID so attachPodTmux builds the right pod
        // name (session-<uuid>) and the WS path hits the right session.
        let sessionId = rawSessionId;
        try {
          const resolved = await getRemoteSession(url, rawSessionId);
          if (resolved.session.id) sessionId = resolved.session.id;
        } catch {
          // not found or network error — keep rawSessionId, will fail downstream
        }
        const tunnel = getTunnel();
        // Default to exec-into-Pod-tmux (UTF-8, native scrollback + copy, direct,
        // no deaf-zombie) when a tunnel is configured; the WS/SSE proxy is the
        // fallback. Force either path with --exec / --ws.
        if (!opts.ws && (opts.exec || tunnel)) {
          if (!tunnel) {
            process.stderr.write(
              "[h2a] --exec needs a tunnel configured (h2a config tunnel …)\n",
            );
            process.exitCode = 1;
            return;
          }
          process.stderr.write(
            `[h2a] exec-attaching into Pod tmux for ${sessionId} (Ctrl-b d to detach)\n`,
          );
          process.exitCode = attachPodTmux(tunnel, sessionId);
          return;
        }
        process.stderr.write(
          `[h2a] attaching to ${url}/sessions/${sessionId} (WS)\n`,
        );
        const attachCode = await runRemoteAttachInRecoverySubprocess(
          async () => {
            const session = await attach({ baseUrl: url, sessionId });
            await session.finished;
          },
          { baseUrl: url, sessionId },
        );
        if (typeof attachCode === "number" && attachCode !== 0) {
          process.exitCode = attachCode;
        }
      },
    );

  program
    .command("refresh [urlOrSessionId] [sessionId]")
    .description(
      "Re-bundle the local CLI credentials and push them to an existing remote session's Secret. The session's Pod is restarted by the control-plane so the new tokens take effect. Profile is auto-detected from the session.",
    )
    .option(
      "--profile <profile>",
      "override the auto-detected profile (rarely needed)",
    )
    .option(
      "--name <name>",
      "set the session's display name (shown as PROJECT in `h2a ls`); applied on the hard refresh (Pod recreate), ignored with --soft",
    )
    .option("--no-auth", "skip bundling local credentials")
    .option(
      "--no-auth-refresh",
      "skip local auth status preflight before bundling credentials",
    )
    .option(
      "--soft",
      "push fresh creds INTO the running Pod + relaunch the CLI in place (no Pod recreate; keeps HOME + conversation; fixes the ~8h token logout)",
    )
    .option(
      "--all",
      "soft-refresh EVERY live remote session (implies --soft; profile per session); recap at the end, exit 1 if any failed",
    )
    .option(
      "--watch <minutes>",
      "repeat the (soft) refresh every N minutes in the FOREGROUND (implies --soft); Ctrl-C to stop. Respawns the Pod CLI only when creds actually changed",
    )
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  $ h2a refresh sess-abc --soft     refresh one session's creds in place",
        "  $ h2a refresh --soft --all        refresh every live session once",
        "  $ h2a refresh --all --watch 30    foreground loop: every 30 min, all sessions;",
        "                                       unchanged creds = no-op (no CLI respawn)",
        "  Run the watch in a dedicated tmux window, e.g.:",
        "    tmux new-window -n creds 'h2a refresh --all --watch 30'",
        "",
      ].join("\n"),
    )
    .action(
      async (
        first: string | undefined,
        second: string | undefined,
        opts: RefreshOpts & { soft?: boolean; all?: boolean; watch?: string },
      ) => {
        const watchMinutes =
          opts.watch === undefined ? undefined : parseWatchMinutes(opts.watch);

        if (opts.all) {
          // --all implies --soft: it iterates live sessions in place.
          if (
            (first !== undefined && !looksLikeUrl(first)) ||
            second !== undefined
          ) {
            throw new Error(
              "--all refreshes every live session — don't pass a session id (only an optional URL).",
            );
          }
          const url = getConfiguredRemote(first);
          await ensureConnected(url);
          const hashes = new Map<string, string>();
          if (watchMinutes !== undefined) {
            // Slice 2: record the cadence so `ls`/`jobs ls` can judge heartbeat
            // staleness (older than 2× interval ⇒ the watcher likely stopped).
            writeSupervisorIntervalMs(watchMinutes * 60_000);
            // Re-ensure the tunnel EACH pass: after a control-plane redeploy
            // (or laptop sleep) the port-forward dies and every pass would
            // otherwise fail with "fetch failed". ensureConnected is idempotent
            // and rebuilds a stale-but-alive tunnel.
            process.exitCode = await watchRefreshLoop(
              watchMinutes,
              async () => {
                await ensureConnected(url);
                return softRefreshAllSessions(url, opts, hashes);
              },
            );
            return;
          }
          const { failed } = await softRefreshAllSessions(url, opts, hashes);
          if (failed > 0) process.exitCode = 1;
          return;
        }

        if (first === undefined) {
          throw new Error(
            "Missing session id. Usage: h2a refresh [url] <sessionId> [--soft] (or --soft --all).",
          );
        }
        const { url, sessionId } = resolveUrlAndSessionId(first, second);

        if (watchMinutes !== undefined) {
          // --watch implies --soft (gated: unchanged creds never respawn).
          writeSupervisorIntervalMs(watchMinutes * 60_000);
          await ensureConnected(url);
          const hashes = new Map<string, string>();
          process.exitCode = await watchRefreshLoop(watchMinutes, () =>
            softRefreshOneGated(url, sessionId, opts, hashes),
          );
          return;
        }

        if (opts.soft) {
          await ensureConnected(url);
          const profile =
            opts.profile ??
            (await getRemoteSession(url, sessionId)).session.profile;
          const resolved = coerceCliProfileName(profile);
          if (!resolved) throw new Error(`Unknown profile "${profile}"`);
          if (opts.authRefresh !== false) {
            const fresh = await ensureProfileAuthFresh(resolved);
            if (fresh.checked)
              process.stderr.write(
                `[h2a] auth status ok: ${fresh.command}\n`,
              );
          }
          await softRefreshSession(sessionId, resolved);
          return;
        }
        await ensureConnected(url);
        await refreshProfileSession(url, sessionId, opts);
      },
    );

  program
    .command("ls [url]")
    .description(
      "List sessions — LOCAL (tmux) and REMOTE (control-plane) — uniformly",
    )
    .option("--local", "list only local tmux sessions (no control-plane call)")
    .action(async (url: string | undefined, opts: { local?: boolean }) => {
      const w = (s: string, n: number) => s.padEnd(n);
      // Registry + tmux: enrolled sessions show [registry] (reliable cwd/conv),
      // tmux-only ones show [guess]; dead registry entries are pruned.
      const local = listLocalForLs();

      if (local.length > 0) {
        process.stdout.write("LOCAL (tmux + registry)\n");
        process.stdout.write(
          `  ${w("PROJECT", 20)} ${w("PROFILE", 7)} ${w("STATE", 9)} ${w("SOURCE", 10)} PATH\n`,
        );
        for (const s of local) {
          const label = s.displayName ?? s.slug;
          process.stdout.write(
            `  ${w(label, 20)} ${w(s.profile, 7)} ${w(s.state, 9)} ${w(`[${s.badge}]`, 10)} ${s.path}\n`,
          );
        }
      }

      const emitTrustAlertsForLs = (): void => {
        try {
          for (const line of formatTrustOwnerAlertLines(readTrustOwnerAlerts())) {
            process.stderr.write(`[h2a] ${line}\n`);
          }
        } catch {
          /* Best-effort alert emission never breaks h2a ls. */
        }
      };

      if (opts.local) {
        if (local.length === 0)
          process.stderr.write("[h2a] no local sessions\n");
        emitTrustAlertsForLs();
        return;
      }

      const remote = url ?? getConfiguredRemoteOptional();
      if (!remote) {
        if (local.length === 0) {
          process.stderr.write(
            "[h2a] no local sessions and no remote configured\n",
          );
        }
        emitTrustAlertsForLs();
        return;
      }
      await ensureConnected(remote);
      const sessions = await listRemoteSessions(remote);
      if (sessions.length === 0) {
        if (local.length === 0) process.stderr.write("[h2a] no sessions\n");
        emitTrustAlertsForLs();
        return;
      }
      if (local.length > 0) process.stdout.write("\n");
      process.stdout.write("REMOTE (control-plane)\n");
      process.stdout.write(
        `  ${w("PROJECT", 20)} ${w("WORKSPACE", 13)} ${w("PROFILE", 7)} ${w("SESSION", 15)} TARGET\n`,
      );
      for (const s of sessions) {
        process.stdout.write(
          `  ${w(projectName(s), 20)} ${w(s.workspaceId ?? "-", 13)} ${w(s.profile, 7)} ${w(s.id, 15)} ${s.target}\n`,
        );
      }
      // Slice 2 — creds reliability advisories: warn (detection only) when the
      // creds supervisor isn't running / its heartbeat is stale, or the local
      // claude OAuth token is expiring. These Pods are exactly what drifts to 401.
      const supWarn = supervisorStalenessAdvisory();
      if (supWarn) process.stderr.write(`${supWarn}\n`);
      const claudeWarn = localClaudeExpiryAdvisory();
      if (claudeWarn) process.stderr.write(`${claudeWarn}\n`);
      emitTrustAlertsForLs();
    });

  program
    .command("stop <urlOrSessionId> [sessionId]")
    .description(
      "Stop a session. Resolves a LOCAL tmux session (by slug) first (kills it), otherwise stops a remote session on the control-plane.",
    )
    .option("--reason <reason>", "reason recorded with the stop")
    .action(
      async (
        first: string,
        second: string | undefined,
        opts: { reason?: string },
      ) => {
        // Local tmux session? (unless an explicit URL/sessionId pair is given).
        if (second === undefined && !looksLikeUrl(first)) {
          const localTarget = resolveManagedLocalTarget(first);
          if (localTarget.kind === "ambiguous") {
            reportAmbiguousLocalTarget(first, "stop", localTarget.names);
            process.exitCode = 1;
            return;
          }
          if (localTarget.kind === "unknown") {
            // Unknown ≠ missing: stop is DESTRUCTIVE — falling through here
            // would aim the kill at a REMOTE homonym of an unprovable local
            // session (F2, fail closed).
            process.stderr.write(
              `[h2a] cannot stop ${first}: local session state is unknown (${localTarget.reason}); refusing a destructive act on an unproven host state.\n`,
            );
            process.exitCode = 1;
            return;
          }
          // A3 (PART A guard-before-act, sol-2): the per-identity
          // unreadable-row guard is evaluated HERE — before EITHER the
          // found/kill branch below OR the remote-fallthrough — never after
          // an act. It used to sit ~30 lines below, reachable only past the
          // found branch's `return`: for a valid row + an unreadable TWIN of
          // the SAME name, `localTarget.kind` is "found" and the kill ran
          // before this check was ever consulted (dead code in that mixed
          // case). resolveManagedHost's own per-identity check (A2, below)
          // ALSO catches this same identity independently — this is
          // deliberate defense-in-depth at the one place every branch shares,
          // not the only place it is caught.
          // Defense-in-depth ABOVE A2 (the resolver-level per-identity
          // `unreadable` check in resolveManagedHost). A2's position is
          // proven by the RESUME/RESTORE wiring tests; STOP additionally
          // carries THIS guard. Do NOT remove this guard as "redundant"
          // without first adding a stop test that reddens on A2's position —
          // otherwise stop's dependency on A2 would become silent.
          const unreadable = unreadableRegistryRowsForTarget(first);
          // B3 — this is itself a RE-READ (a TOCTOU window against the first
          // read inside resolveManagedLocalTarget above): "unknown" must
          // refuse exactly like the first read did, never re-flatten into
          // "no unreadable row" and fall through past this guard.
          if (unreadable === "unknown") {
            process.stderr.write(
              `[h2a] cannot stop ${first}: local host state became unknown while resolving this stop — the registry could not be re-read for this identity (fail closed); stop refuses to fall through to a remote session of the same name. Retry once the registry is readable.\n`,
            );
            process.exitCode = 1;
            return;
          }
          if (unreadable.length > 0) {
            const unreadableIds = unreadable
              .map((row) => (typeof row.id === "string" ? row.id : "<no id>"))
              .join(", ");
            process.stderr.write(
              `[h2a] cannot stop ${first}: local host state is unknown — an unreadable registry row exists for this identity (row id: ${unreadableIds}) in ${resolveRegistryPath()} (kind absent/unreadable); the row is preserved but cannot be acted on, and stop refuses to fall through to a remote session of the same name (fail closed). Inspect the row before retrying.\n`,
            );
            process.exitCode = 1;
            return;
          }
          if (localTarget.kind === "found") {
            // WHICH host: the symmetric resolver over BOTH persisted kinds —
            // a recorded host wins REGARDLESS of the other host's liveness
            // (a persisted tmux row must never let a homonymous live native
            // process swallow the kill: F2), probes only DISCOVER a session
            // with no registry row, and dual rows / probe failures FAIL
            // CLOSED — stop is destructive, so it never guesses a host.
            const stopRegistryRead = loadRegistry();
            const resolution = resolveManagedHost(
              localTarget.name,
              stopRegistryRead,
            );
            if (resolution.state === "ambiguous") {
              process.stderr.write(
                `[h2a] cannot stop ${first}: this managed identity is recorded/live on BOTH local hosts (${resolution.candidates.join(", ")}); refusing to kill either. Clean up the conflicting registry rows first.\n`,
              );
              process.exitCode = 1;
              return;
            }
            if (resolution.state === "unknown") {
              process.stderr.write(
                `[h2a] cannot stop ${first}: local host state is unknown (${resolution.reason}); refusing a destructive act on an unproven host.\n`,
              );
              process.exitCode = 1;
              return;
            }
            if (resolution.state === "missing") {
              process.stderr.write(
                `[h2a] no local session "${first}" on either local host (see: h2a ls)\n`,
              );
              process.exitCode = 1;
              return;
            }
            // ARCH.md §1 L3.1: durably persist versioned `stopped-by-owner`
            // intent under strict lock BEFORE sending the stop signal (creating
            // the entry if absent). Filter active rows strictly by host kind +
            // `endedAt === undefined`, preserve `localTarget.local?.path`, and
            // resolve active `convId` (`reconcileRunConvIds` / `~/.claude/sessions`
            // / `/proc` / tmux start command) BEFORE recording intent and killing.
            // A write failure MUST fail the stop before signalling.
            const nativeTarget = resolution.kind === "local-native";
            const targetSlug = localTarget.local?.slug ?? first;
            const stopMeta = await resolveStopTargetMetadata({
              resolution,
              first,
              targetSlug,
              ...(localTarget.local?.path !== undefined
                ? { localPath: localTarget.local.path }
                : {}),
              entries: stopRegistryRead.state === "ok" ? stopRegistryRead.entries : [],
            });
            const matchedRow = stopMeta.matchedRow;
            const exactConvId = stopMeta.convId;
            if (matchedRow && exactConvId && exactConvId !== matchedRow.convId) {
              try { persistReconciledConvIds(new Map([[matchedRow.id, exactConvId]])); } catch { /* best-effort */ }
            }
            const resolvedCwd = stopMeta.cwd;
            let stopIntentReceipt: ReturnType<typeof recordOwnerStopIntent>;
            try {
              stopIntentReceipt = recordOwnerStopIntent({
                id: matchedRow?.id ?? targetSlug,
                managedName: resolution.name,
                ...(exactConvId !== undefined ? { convId: exactConvId } : {}),
                ...(matchedRow?.tool !== undefined ? { tool: matchedRow.tool } : {}),
                kind: resolution.kind,
                ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
                label: matchedRow?.label ?? targetSlug,
                ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
              });
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              process.stderr.write(
                `[h2a] cannot stop ${first}: failed to durably record stopped-by-owner intent (${reason}); stop aborted before sending signal.\n`,
              );
              process.exitCode = 1;
              return;
            }

            // The kill derives from the RESOLVED kind + name only (F1) —
            // never the pre-resolution lookup's name.
            let ok = false;
            let unknownError: string | undefined;
            try {
              ok = nativeTarget
                ? killNativeSessionTree(resolution.name)
                : killLocalSession(resolution.name);
            } catch (error) {
              unknownError = error instanceof Error ? error.message : String(error);
            }

            const finalizeTarget = {
              id: matchedRow?.id ?? targetSlug,
              managedName: resolution.name,
              kind: resolution.kind,
              ...(exactConvId !== undefined ? { convId: exactConvId } : {}),
            };
            try {
              if (unknownError !== undefined) {
                finalizeOwnerStopIntent(finalizeTarget, {
                  opId: stopIntentReceipt.opId,
                  state: "effect.unknown",
                  detail: unknownError,
                });
              } else if (ok) {
                finalizeOwnerStopIntent(finalizeTarget, {
                  opId: stopIntentReceipt.opId,
                  state: "effect.succeeded",
                });
              } else {
                finalizeOwnerStopIntent(finalizeTarget, {
                  opId: stopIntentReceipt.opId,
                  state: "effect.failed",
                  detail: "stop signal returned false",
                });
              }
            } catch (error) {
              // Durable `pending` + `manual` intent is already on disk from before the signal.
              process.stderr.write(
                `[h2a] warning: stopped-by-owner intent recorded (op=${stopIntentReceipt.opId}) but outcome finalization failed: ${error instanceof Error ? error.message : String(error)}\n`,
              );
            }

            if (unknownError !== undefined) {
              process.stderr.write(
                `[h2a] ${nativeTarget ? "native" : "local"} session ${targetSlug} stop outcome unknown (${unknownError}); suspension remains active (op=${stopIntentReceipt.opId})\n`,
              );
              process.exitCode = 1;
              return;
            }
            process.stderr.write(
              `[h2a] ${nativeTarget ? "native" : "local"} session ${targetSlug} ${ok ? "killed" : "could not be killed"}\n`,
            );
            if (ok) recordLane({ id: matchedRow?.id ?? targetSlug, cwd: resolvedCwd ?? null,
              created_at: matchedRow?.enrolledAt, close_reason: opts.reason ?? "stopped" });
            if (!ok) process.exitCode = 1;
            return;
          }
          // CONJUNCTION RULE (F2): reaching stopRemoteSession below requires
          // local absence to be POSITIVELY known EVERYWHERE — the tmux
          // inventory read succeeded with no session AND the registry read
          // succeeded with no row AND the native probe answered dead (all
          // enforced by resolveManagedLocalTarget returning "missing", since
          // any unknown there returns "unknown" and refuses above) AND, last,
          // no UNREADABLE row exists for this identity (kind absent/invalid,
          // sol-2, checked above BEFORE this branch is even reached). One
          // unknown anywhere poisons the conjunction; falling through would
          // aim a DESTRUCTIVE stop at a REMOTE homonym of the same id.
        }
        const { url, sessionId } = resolveUrlAndSessionId(first, second);
        const result = await stopRemoteSession(url, sessionId, opts.reason);
        if (result.accepted) recordLane({ id: listJobs().find(job => job.remoteId === sessionId)?.id ?? sessionId, cwd: null, close_reason: opts.reason ?? "stop-accepted" });
        process.stderr.write(
          `[h2a] stop ${result.accepted ? "accepted" : "rejected"} for ${sessionId}\n`,
        );
      },
    );

  program
    .command("rename <slugOrId> <newName>")
    .description(
      "Rename a session's display name without restarting the Pod. Also renames the local tmux window if a matching local session exists.",
    )
    .option("--remote <url>", "override the configured remote URL")
    .action(
      async (slugOrId: string, newName: string, opts: { remote?: string }) => {
        // Store display name on the local tmux session (without rename-window,
        // which would disable allow-rename per-window and break the live
        // activity-status title forwarded via pane_title / OSC sequence).
        const local = findLocalSession(slugOrId);
        if (local) {
          setLocalSessionDisplayName(local.name, newName);
          process.stderr.write(
            `[h2a] local session display name set to "${newName}"\n`,
          );
        }
        // Rename on the control-plane.
        const url = getConfiguredRemote(opts.remote);
        await ensureConnected(url);
        // If we found a local session, try to use its session id from the
        // remote listing; otherwise treat slugOrId as a sessionId directly.
        let sessionId = slugOrId;
        if (local) {
          try {
            const sessions = await listRemoteSessions(url);
            const match = sessions.find(
              (s) =>
                s.id === local.slug ||
                s.displayName === local.slug ||
                s.id === slugOrId,
            );
            if (match) sessionId = match.id;
          } catch {
            // best-effort — fall back to slugOrId as sessionId
          }
        }
        const result = await renameRemoteSession(url, sessionId, newName);
        process.stderr.write(
          `[h2a] session ${result.sessionId} renamed to "${result.displayName}" (accepted: ${String(result.accepted)})\n`,
        );
      },
    );

  // ---------------------------------------------------------------------------
  // llm-mesh — local LLM gateway (solo-dev mode)
  // ---------------------------------------------------------------------------

  const llmMeshCommand = program
    .command("llm-mesh")
    .description(
      "Manage the Sentropic llm-mesh gateway and account lifecycle",
    );

  const llmMeshAccountCommand = llmMeshCommand
    .command("account")
    .description("Manage accounts through the Sentropic llm-mesh facade");
  const defaultAccountHelp = new Help();
  llmMeshAccountCommand.configureHelp({
    subcommandTerm: (command) => command.name() === "remove"
      ? "remove|rm|unenroll <account-id>"
      : defaultAccountHelp.subcommandTerm(command),
  });

  llmMeshAccountCommand
    .command("enroll <provider>")
    .description(
      "Enroll through the sentropic-owned OAuth state machine " +
        "(cloud-code, codex, muse OAuth device flow, mistral-vibe browser sign-in — alias: vibe, or claude-code). " +
        "--from oauth|cli|token selects the source (default oauth): cli reads a private L1 parser profile selected by --seat-profile; " +
        "token reads a consumer SeatBundle via bounded stdin or masked input for all five CLIs. " +
        "--cli / --token are the same modes as booleans. Seat aliases: agy/cloud-code, claude/claude-code, vibe/mistral-vibe",
    )
    .option("--config-ref <ref>", "sentropic configuration reference for OAuth")
    .option(
      "--from <mode>",
      "enrollment source: oauth (default), cli (private L1 seat profile) or token (consumer SeatBundle on stdin)",
    )
    .option(
      "--cli",
      "import a consumer seat from the explicitly selected --seat-profile. Takes no value",
    )
    .option(
      "--token",
      "import a consumer SeatBundle for any of the five CLIs via bounded stdin or masked input; never argv",
    )
    .option("--seat-profile <path>", "private L1 CliSeatProfileInput file for --from cli; no ambient store fallback")
    .allowExcessArguments(true)
    .action(
      async (
        provider: string,
        opts: {
          configRef?: string;
          from?: string;
          seatProfile?: string;
          cli?: boolean;
          token?: boolean;
        },
        command: { args?: unknown },
      ) => {
        // Static excess-argument refusal (m1): commander would otherwise echo
        // every positional value (including a secret) on stderr before the
        // action runs. Excess positionals are refused here without echoing
        // any value. Token material travels on stdin only, never argv.
        const positionalCount = Array.isArray(command?.args) ? command.args.length : 1;
        if (positionalCount > 1) {
          process.stderr.write(
            "[h2a] llm-mesh account: too many arguments (expected provider only; never pass secrets in argv)\n",
          );
          process.exitCode = 1;
          return;
        }
        // Seat names and enrollment providers share the five-CLI codec map.
        const normalized = ["agy", "claude", "vibe"].includes(provider) ? resolveSeatEnrollmentProvider(provider) : provider;
        if (normalized === "muse-code") {
          // Owner decision 2026-10-10: muse-code is no longer a user entry —
          // muse enrolls via the OAuth device flow by default, --cli selects
          // the CLI-store import. Fail loudly instead of silently aliasing.
          process.stderr.write(
            "[h2a] llm-mesh account: muse-code was removed; use " +
              "'h2a llm-mesh account enroll muse' (OAuth) or add --cli (CLI-store import)\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.from !== undefined && opts.from !== "oauth" && opts.from !== "cli" && opts.from !== "token") {
          process.stderr.write(
            "[h2a] llm-mesh account: --from must be one of oauth, cli, token\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.from !== undefined && (opts.cli || opts.token)) {
          process.stderr.write(
            "[h2a] llm-mesh account: --from cannot be combined with --cli or --token\n",
          );
          process.exitCode = 1;
          return;
        }
        if (opts.cli && opts.token) {
          process.stderr.write(
            "[h2a] llm-mesh account: --cli and --token cannot be combined\n",
          );
          process.exitCode = 1;
          return;
        }
        if (
          normalized !== "cloud-code" &&
          normalized !== "codex" &&
          normalized !== "muse" &&
          normalized !== "mistral-vibe" &&
          normalized !== "claude-code"
        ) {
          process.stderr.write(
            "[h2a] llm-mesh account: unsupported provider. " +
              "Supported: cloud-code (agy), codex, muse, mistral-vibe (vibe), claude-code (claude); oauth is the default, cli/token import consumer seats\n",
          );
          process.exitCode = 1;
          return;
        }
        try {
          const source = opts.from ?? (opts.cli ? "cli" : opts.token ? "token" : "oauth");
          const { enrollViaFacade } = await import("./llm-mesh-accounts.js");
          const account = source === "oauth"
            ? await enrollViaFacade(normalized, { ...(opts.configRef ? { configRef: opts.configRef } : {}), from: "oauth" })
            : await enrollSeatConsumerViaFacade(normalized, { from: source as "cli" | "token", ...(opts.seatProfile ? { seatProfile: opts.seatProfile } : {}) });
          process.stdout.write(
            `[h2a] llm-mesh account: enrolled ${account.provider}; ` +
              "account inventory remains in Sentropic\n",
          );
          // The gateway loads the account inventory at boot only: an account
          // enrolled while it runs stays invisible and every route then fails
          // with no eligible candidate. Always say the next step (incident
          // 2026-10-10: post-boot enrollment invisible => 'No route available').
          if (readGatewayPid()) {
            process.stdout.write(
              "[h2a] llm-mesh: the running gateway loads accounts at boot only — restart it to serve the new account (h2a llm-mesh restart)\n",
            );
          }
        } catch (error) {
          process.stderr.write(
            `[h2a] llm-mesh account: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          process.exitCode = 1;
        }
      },
    );

  llmMeshAccountCommand
    .command("list")
    .alias("ls")
    .description("List public accounts owned by this local llm-mesh scope")
    .option("--json", "emit public account metadata as JSON")
    .action(async (opts: { json?: boolean }) => {
      const { listAccountsViaFacade, formatLlmMeshAccountList, formatLlmMeshAccountError } = await import("./llm-mesh-accounts.js");
      try {
        const accounts = await listAccountsViaFacade();
        process.stdout.write(`${formatLlmMeshAccountList(accounts, opts.json === true)}\n`);
      } catch (error) {
        process.stderr.write(
          `[h2a] llm-mesh account: ${formatLlmMeshAccountError(error, "account inventory unavailable")}\n`,
        );
        process.exitCode = 1;
      }
    });

  llmMeshAccountCommand
    .command("remove <account-id>")
    .aliases(["rm", "unenroll"])
    .description("Remove one account owned by this local llm-mesh scope")
    .action(async (accountId: string) => {
      const { removeAccountViaFacade, formatLlmMeshAccountError } = await import("./llm-mesh-accounts.js");
      try {
        const result = await removeAccountViaFacade(accountId);
        process.stdout.write(`[h2a] llm-mesh account: removed ${result.accountId}\n`);
      } catch (error) {
        process.stderr.write(
          `[h2a] llm-mesh account: ${formatLlmMeshAccountError(error, "account removal failed")}\n`,
        );
        process.exitCode = 1;
      }
    });

  const llmMeshRouteCommand = llmMeshCommand
    .command("route")
    .alias("routing")
    .description("Show or change the public llm-mesh routing policy");

  llmMeshRouteCommand
    .command("show")
    .description("Show the effective route order, fallback and policy controls")
    .action(() => {
      const config = readLlmMeshConfig();
      process.stdout.write(
        `${JSON.stringify(describeLlmMeshRoutingConfig(config?.routing), null, 2)}\n`,
      );
    });

  llmMeshRouteCommand
    .command("prefer <transports...>")
    .description("Prefer transports in order (example: codex cloud-code)")
    .action((transports: string[]) => {
      const config = readLlmMeshConfig();
      const routing = preferredRoutingConfig(config?.routing, transports);
      updateLlmMeshRoutingConfig(routing);
      process.stdout.write(
        `[h2a] llm-mesh: preferred route order is ${transports.join(" > ")} ` +
          "for new affinities\n",
      );
    });

  llmMeshRouteCommand
    .command("strategy <name>")
    .description("Use last-enrolled or round-robin for new affinities")
    .action((name: string) => {
      if (name !== "last-enrolled" && name !== "round-robin") {
        throw new Error("strategy must be last-enrolled or round-robin");
      }
      const config = readLlmMeshConfig();
      const routing = strategyRoutingConfig(config?.routing, name);
      updateLlmMeshRoutingConfig(routing);
      process.stdout.write(
        `[h2a] llm-mesh: ${name} routing enabled for new affinities\n`,
      );
    });

  llmMeshRouteCommand
    .command("policy <json>")
    .description("Validate and install a complete serialized mesh policy/profile config")
    .action((json: string) => {
      const routing = parseLlmMeshRoutingConfig(json);
      updateLlmMeshRoutingConfig(routing);
      process.stdout.write("[h2a] llm-mesh: routing policy validated and installed\n");
    });

  llmMeshRouteCommand
    .command("reset")
    .description("Return new affinities to llm-mesh safe defaults")
    .action(() => {
      updateLlmMeshRoutingConfig(undefined);
      process.stdout.write("[h2a] llm-mesh: routing policy reset to mesh defaults\n");
    });

  llmMeshCommand
    .command("start")
    .description("Start the local LLM gateway")
    .option("-v, --verbose", "verbose output")
    .action(async (opts: { verbose?: boolean }) => {
      const config = readLlmMeshConfig() ?? {};
      const existing = readGatewayPid();
      if (existing) {
        // Starting the service is not routing consent: launches stay direct
        // unless --gw is passed, so the durable flag is left untouched.
        process.stdout.write(
          `[h2a] llm-mesh: already running (pid ${existing})\n`,
        );
        return;
      }
      process.stdout.write(`[h2a] llm-mesh: starting gateway…\n`);
      const result = await startGateway(config, { verbose: opts.verbose });
      const port = result.port;
      process.stdout.write(
        `[h2a] llm-mesh: gateway started (pid ${result.pid}, port ${port})\n`,
      );
      process.stdout.write(
        "[h2a] llm-mesh: use `h2a run claude --gw`; the opaque bearer is not printed\n",
      );
    });

  llmMeshCommand
    .command("enable")
    .description(
      "Enable llm-mesh auto-reactivation for local sessions and remote restore",
    )
    .action(() => {
      setLlmMeshRuntimeConfig({ enabled: true });
      process.stdout.write(
        `[h2a] llm-mesh: restore/local auto-reactivation enabled\n`,
      );
    });

  llmMeshCommand
    .command("disable")
    .description(
      "Disable llm-mesh auto-reactivation for local sessions and remote restore",
    )
    .action(() => {
      setLlmMeshRuntimeConfig({ enabled: false });
      process.stdout.write(
        `[h2a] llm-mesh: restore/local auto-reactivation disabled\n`,
      );
    });

  llmMeshCommand
    .command("stop")
    .description("Stop the local LLM gateway")
    .action(async () => {
      const res = await stopGateway();
      if (res.stopped) {
        process.stdout.write(`[h2a] llm-mesh: stopped (pid ${res.pid})\n`);
      } else {
        process.stdout.write(`[h2a] llm-mesh: not running\n`);
      }
      // A previous start must not keep authorizing reactivation: stopping the
      // service clears the durable flag so a later restore stays direct.
      setLlmMeshRuntimeConfig({ enabled: false });
    });

  llmMeshCommand
    .command("restart")
    .description(
      "Restart only the local LLM gateway; never restarts tmux/Claude sessions",
    )
    .option("-v, --verbose", "verbose output")
    .action(async (opts: { verbose?: boolean }) => {
      const config = readLlmMeshConfig() ?? {};
      // Never stop a healthy gateway for a config the new one would refuse.
      validateModelRewrites(config.modelRewrites);
      const stopped = await stopGateway();
      if (stopped.stopped) {
        process.stdout.write(
          `[h2a] llm-mesh: stopped gateway (pid ${stopped.pid})\n`,
        );
      } else {
        process.stdout.write(`[h2a] llm-mesh: gateway was not running\n`);
      }
      process.stdout.write(`[h2a] llm-mesh: starting gateway…\n`);
      const result = await startGateway(config, { verbose: opts.verbose });
      // Restarting the service is not routing consent: the durable flag is
      // left untouched so a later restore stays direct unless --gw is passed.
      process.stdout.write(
        `[h2a] llm-mesh: gateway restarted (pid ${result.pid}, port ${result.port})\n`,
      );
      process.stdout.write(
        `[h2a] llm-mesh: no tmux/Claude session was restarted; active sessions may keep their old gateway token until explicitly relaunched.\n`,
      );
      process.stdout.write(
        "[h2a] llm-mesh: use `h2a run claude --gw`; the opaque bearer is not printed\n",
      );
    });

  llmMeshCommand
    .command("status")
    .description("Show llm-mesh status")
    .action(() => {
      const config = readLlmMeshConfig();
      const runtime = getLlmMeshRuntimeConfig();
      const pid = readGatewayPid();
      const port = config?.port ?? 3002;
      if (pid) {
        process.stdout.write(
          `[h2a] llm-mesh: running (pid ${pid}, port ${port})\n`,
        );
      } else {
        process.stdout.write(`[h2a] llm-mesh: stopped\n`);
      }
      process.stdout.write(
        `  restore/local auto-reactivation: ${runtime.enabled ? "enabled" : "disabled"}\n`,
      );
      process.stdout.write("  account inventory: managed by Sentropic llm-mesh\n");
    });

  llmMeshCommand
    .command("logs")
    .description("Tail the gateway log")
    .option("-n, --lines <n>", "number of lines to show initially", "50")
    .action((opts: { lines: string }) => {
      const logPath = llmMeshLogPath(readLlmMeshConfig() ?? undefined);
      const lines = parseInt(opts.lines, 10) || 50;
      const tail = spawnSync("tail", ["-n", String(lines), "-f", logPath], {
        stdio: "inherit",
      });
      if (tail.error) {
        process.stderr.write(
          `[h2a] llm-mesh: log tail failed: ${String(tail.error)}\n`,
        );
        process.exitCode = 1;
      }
    });

  void llmMeshCommand; // suppress unused-var lint

  // ---------------------------------------------------------------------------
  // lineage — local incarnation lifecycle (Phase A0c)
  // ---------------------------------------------------------------------------

  const lineageCommand = program
    .command("lineage")
    .description("Manage local lineage incarnation lifecycle");

  lineageCommand
    .command("suspend <id>")
    .description(
      "Suspend the local incarnation for a lineage: writes a sentinel file that prevents the agent from starting a new turn. Does NOT kill the process.",
    )
    .action((id: string) => {
      suspendLocalIncarnation(id as LineageId);
      process.stderr.write(`[h2a] lineage ${id} suspended\n`);
    });

  lineageCommand
    .command("resume <id>")
    .description(
      "Resume a previously suspended local incarnation: removes the sentinel file.",
    )
    .action((id: string) => {
      const wasSuspended = isIncarnationSuspended(id as LineageId);
      resumeLocalIncarnation(id as LineageId);
      process.stderr.write(
        wasSuspended
          ? `[h2a] lineage ${id} resumed\n`
          : `[h2a] lineage ${id} was not suspended (no-op)\n`,
      );
    });

  // ---------------------------------------------------------------------------
  // logs — last crash-log incidents (native host journal + per-component logs)
  // ---------------------------------------------------------------------------

  program
    .command("logs")
    .description(
      "Show the last crash-log incidents: native host journal plus cli/attach/mcp-server logs.",
    )
    .option("--component <name>", "only this component (native-host|cli|attach|mcp-server)")
    .option("-n, --lines <n>", "number of rows to show", "50")
    .option("--json", "emit JSON rows instead of human lines")
    .action((opts: { component?: string; lines?: string; json?: boolean }) => {
      const dir = resolveCrashLogDir();
      const lines = Math.max(1, parseInt(opts.lines ?? "50", 10) || 50);
      const only = (opts.component ?? "").trim();
      const wantHost = only === "" || only === "native-host";
      const wanted = CRASH_LOG_COMPONENTS.filter((c) => only === "" || only === c);
      if (!wantHost && wanted.length === 0) {
        process.stderr.write(
          "h2a logs: --component must be native-host|cli|attach|mcp-server\n",
        );
        process.exitCode = 1;
        return;
      }
      const rows = readRecentCrashLogs(wanted, lines).map((row) => ({
        timestamp: row.timestamp,
        component: row.component,
        version: row.version,
        pid: row.pid,
        event: row.event,
        ...(row.sessionId ? { sessionId: row.sessionId } : {}),
        ...(row.instanceId ? { instanceId: row.instanceId } : {}),
        ...(row.reason ? { reason: row.reason } : {}),
        ...(row.exitCode !== undefined ? { exitCode: row.exitCode } : {}),
        ...(row.signal ? { signal: row.signal } : {}),
        ...(row.detail ? { detail: row.detail } : {}),
      }));
      const hostRows = wantHost
        ? readHostJournal(resolveHostJournalPath())
            .slice(-lines)
            .map((entry) => ({
              timestamp: (entry as { timestamp?: string }).timestamp ?? "unknown",
              component: "native-host",
              ...entry,
            }))
        : [];
      const merged = [...hostRows, ...rows]
        .sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0))
        .slice(-lines);
      // The raw server output is verbatim child stderr (unredacted at rest):
      // read it before the empty check so a raw-only crash is shown, and
      // redact it on display like every structured row.
      const rawPath = resolveCentralMcpLogPath();
      const rawTail = (only === "" || only === "mcp-server") ? readFileTailLines(rawPath, 20) : [];
      if (merged.length === 0 && rawTail.length === 0) {
        process.stdout.write(`[h2a] no crash-log incidents in ${dir}\n`);
        return;
      }
      if (opts.json && merged.length > 0) {
        process.stdout.write(`${merged.map((row) => JSON.stringify(row)).join("\n")}\n`);
        return;
      }
      for (const row of merged) {
        process.stdout.write(`${formatCrashLogHumanRow(row as unknown as Record<string, unknown>)}\n`);
      }
      if (rawTail.length > 0) {
        // The server process itself leaves no structured rows (it dies with
        // its witness); its raw stderr tail is the only "why" for its crash.
        process.stdout.write(`[h2a] --- mcp-central.log raw tail (${rawPath}) ---\n`);
        for (const line of rawTail) process.stdout.write(`${redactCrashText(line)}\n`);
      }
    });

  // Help layout only — assign every top-level command an intention group and
  // render the groups in the declared order instead of registration order.
  // Presentational for every PRE-EXISTING RECOGNIZED COMMAND: `helpGroup()` and
  // the `groupItems` override touch nothing but the heading a command is listed
  // under, so dispatch, argv parsing, exit codes and `--json` payloads are
  // unchanged for all 46 of them. The top-level help layout and the root
  // description DO change here — that is the point of the change, not an
  // exception to it. Stating the narrow property rather than "zero behaviour
  // change", which was wider than the evidence.
  //
  // ┌── TWO ORDER-DEPENDENCIES, both recorded because neither is guarded.
  // │   Keep both calls after the last `program.command(...)` registration.
  // │
  // │   A COMMENT IS NOT A SAFETY MECHANISM. Neither (a) nor (b) below is
  // │   enforced by any test. If you move these calls, the suite will not tell
  // │   you — it will stay green, because both dependencies are currently inert
  // │   for the reasons given. They are written down so the next person can see
  // │   the latch, not because the latch is held shut.
  // │
  // │ (a) `configureHelp` writes `program._helpConfiguration`, which Commander
  // │     copies to each subcommand in `copyInheritedSettings` — invoked from
  // │     `.command()` AT REGISTRATION TIME (commander/lib/command.js:104). So
  // │     placing this after all registration means no subcommand inherits
  // │     `groupItems`.
  // │
  // │     MEASURED, not assumed: hoisting this call to before registration was
  // │     tried, and `--help`, `run --help`, `account --help`, `jobs --help` and
  // │     `relay --help` all came back BYTE-IDENTICAL. The inheritance is real
  // │     but INERT, because `groupRuntimeHelpItems` re-emits any heading it does
  // │     not own (`Commands:`, `Options:`) unchanged — and a subcommand's own
  // │     children never carry one of our headings. So placement is currently a
  // │     preference, NOT a correctness requirement, and no test claims
  // │     otherwise. What IS pinned is the pass-through property that makes it
  // │     inert: "the group override passes through headings it does not own"
  // │     in packages/h2a/test/cli-command-map.test.js. It would stop being inert
  // │     if a subcommand's child were ever given one of our group headings.
  // │
  // │ (b) `visibleCommands()` forces Commander to create its implicit `help`
  // │     command NOW (`_addImplicitHelpCommand`), so that it gets a group too —
  // │     otherwise it is the lone survivor of the default `Commands:` heading.
  // │     Side effect: a command registered AFTER this point would inherit the
  // │     parent's already-created help-command instance
  // │     (commander/lib/command.js:103) instead of getting its own. An
  // │     adversarial A/B confirmed that inheritance does happen. It is inert
  // │     today only because nothing is registered after this line, it is
  // │     harmless in the output even then, and NOTHING GUARDS IT — a property
  // │     of statement order, not an invariant. Recorded, not relied upon.
  // └──
  registerArchiveCommand(program);
  registerTrustCommand(program);
  applyRuntimeHelpGroups(program.createHelp().visibleCommands(program));
  program.configureHelp({ groupItems: groupRuntimeHelpItems });
  program.addHelpText(
    "after",
    "\nGrouped map of every h2a command (core + runtime): h2a explain\n",
  );

  try {
    await program.parseAsync([...argv]);
  } catch (err) {
    // Commander errors already wrote their static per-code message in
    // `exitOverride`; only set the exit code here, never `err.message`.
    if (
      err !== null &&
      typeof err === "object" &&
      "code" in err &&
      typeof (err as { code: unknown }).code === "string"
    ) {
      const code = (err as { code: string }).code;
      if (code.startsWith("commander.")) {
        const exitCode = (err as { exitCode?: unknown }).exitCode;
        process.exitCode = typeof exitCode === "number" ? exitCode : 1;
        return process.exitCode;
      }
    }
    throw err;
  }
  const code = process.exitCode;
  return typeof code === "number" ? code : 0;
}

function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Passive witness for fatal paths outside runOp: installed once inside
  // main() so the lazy core-binary dispatch path is covered too.
  installCliWitnessOnce();
  main(process.argv).catch((error: unknown) => {
    if (
      error instanceof AuthRefreshError ||
      error instanceof AuthBundleMissingError
    ) {
      console.error(error.message);
    } else {
      console.error("[h2a] fatal:", error);
    }
    process.exitCode = 1;
  });
}

export { main as dispatchH2a, launchVibeHeadless, queryLanes, OnboardingLaunchError };
export { dedicatedRunWorktree } from "./vibe-headless.js";
export { checkProfileTrustPreflightSync, trustPreflightArgs, type ProfileTrustPreflight } from "./trust-preflight.js";
export { getH2aConfig, resolveConfigPath } from "./config.js";
/** Vibe fleet gate: configurable path, exact-argv wrapping, typed timeout. */
export {
  readyVibeGate, resolveVibeGate, vibeGateCommand,
  VIBE_GATE_ENV, VIBE_GATE_TIMEOUT_CODE, VIBE_GATE_TIMEOUT_EXIT,
} from "./vibe-gate.js";
/** @deprecated Compatibility for older h2a cores; new cores require dispatchH2a. */
export { main as dispatch };
export { ensureCentralMcp } from "./central-mcp.js";

/** Offline five-CLI seat contract and run-scoped materialization. */
export * from "./cli-seat-fixtures.js";
export * from "./cli-seat-codecs.js";
export * from "./cli-seat-materialization.js";
// Keep the public async consumer contract without loading account providers in
// every local crash-recovery launcher before it can elect its native host.
export const enrollSeatConsumerViaFacade: typeof import("./llm-mesh-accounts.js").enrollSeatConsumerViaFacade =
  async (...args) => (await import("./llm-mesh-accounts.js")).enrollSeatConsumerViaFacade(...args);
export type { LlmMeshSeatImporter, SeatConsumerProfileInput, SeatConsumerParsers, SeatConsumerEnrollmentOptions } from "./llm-mesh-accounts.js";

/**
 * h2a-facing surface: the read-only remote-agents projection consumed by the
 * objective-loop tick's *agents adapter* in `@sentropic/h2a` (via lazy
 * `import()`). Returns the same stable `remote-agents-list` v1 envelope as
 * `agents ls --json`. Kept as an explicit minimal export so h2a NEVER parses CLI
 * stdout (double-consensus 2026-07-02: consume the typed projection, not text).
 */
export function projectAgentsForH2a(): ReturnType<typeof projectRemoteAgents> {
  return projectRemoteAgents({ jobs: listJobs(), localRows: listLocalForLs() });
}

export { projectStatusForH2a };
export { isExactConversationId, resolveRegistryPath, writePortfolioPin };
export { loadRegistry as readTempAuditRegistry } from "./registry.js";

export { openConsentedTranscript, type TranscriptRecord } from "./native-terminal/unmanaged-transcript.js";
export { NativeTerminalClient } from "./native-terminal/client.js";
export { boundedTerminalPaint, type ScreenFrame } from "@sentropic/cluster-mesh/workstation/terminal";
export {
  listNativeInventoryForRemote,
  REMOTE_NATIVE_INVENTORY_CONNECT_TIMEOUT_MS,
  REMOTE_NATIVE_INVENTORY_REQUEST_TIMEOUT_MS,
  type RemoteNativeInventoryOptions,
  type RemoteNativeInventoryResult,
  type RemoteNativeInventorySession,
} from "./native-terminal/remote-inventory.js";
export { NativeTerminalHost } from "./native-terminal/host.js";
export { NativeTerminalHostSupervisor } from "./native-terminal/supervisor.js";
export {
  assertOwnedByCurrentUser,
  sameNativeTerminalSocket
} from "./native-terminal/socket-path.js";
export type {
  NativeTerminalControllerLease,
  NativeTerminalCreateOptions,
  NativeTerminalScreenSnapshot,
  NativeTerminalSessionState,
} from "./native-terminal/host.js";

/**
 * Status-bar writer surface, consumed by `@sentropic/h2a`'s
 * `status --write-bars` loop via lazy `import()`: enumerate the sessions whose
 * installed bar expects prepared files, and resolve where those files live.
 */
export { listStatusBarTargets, statusBarFilesForSession, statusBarRoot } from "./tmux.js";
export type { StatusBarTarget } from "./tmux.js";

/** Open the detailed watcher only for an exact, currently managed session. */
export function openStatusWindowForH2a(session: string): boolean {
  const exact = listLocalSessions().find((item) => item.name === session);
  return exact ? openH2aStatusWindow(exact.name, exact.path) : false;
}

/**
 * h2a-facing surface: read-only tmux pane snapshot for the canevas ③ session
 * view, consumed by `@sentropic/h2a`'s canevas adapter via lazy `import()`.
 */
export function capturePaneForH2a(name: string, lines = 200): string {
  return capturePane(name, lines);
}

export {
  publishFocusRelease,
  type FocusPublishRequest,
  type FocusPublishOutcome,
} from "./sentropic/focus-publish.js";
export { pilotLinkStationForH2a } from "./sentropic/pilot-link-station.js";
export { AGY_CAGE_BACKEND, AGY_CAGE_MODELS, evaluateAgyCagePolicy, resolveAgyCageModel, type AgyCageModel, type AgyCagePolicyDecision, type AgyCagePolicyDeps, type AgyCagePolicyRefusalCode, type AgyCagePolicyRequest, type AgyCageWorktreeFacts } from "./agy-cage-policy.js";
export { AGY_CAGE_ADMISSION_EXIT_CODE, AGY_CAGE_ADMISSION_LIMITS, evaluateAgyCageAdmission, type AgyCageAdmissionDecision, type AgyCageAdmissionDeps, type AgyCageAdmissionLimits, type AgyCageAdmissionMeasurement, type AgyCageAdmissionRefusalCode, type AgyCageAdmissionRequest, type AgyCageScopeUnit } from "./agy-cage-admission.js";
export * from "./lane-scope.js";
export * from "./agy-cage-masks.js";
export * from "./agy-cage-mounts.js";
export * from "./lane-scope-adapter.js";
export * from "./agy-cage-gate.js";
export * from "./agy-cage-lifecycle.js";
export * from "./agy-cage-launch.js";
