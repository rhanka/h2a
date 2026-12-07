import { randomBytes } from "node:crypto";

import {
  H2A_SESSION_DEFAULT_EXPIRY_MS,
  H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS,
  H2A_SESSION_NOTIFICATION_TOPICS,
  isSessionExpired,
  type H2AAgentVersion,
  type H2ALaunchContext,
  type H2ASession,
  type H2ASessionInterests,
  type H2ASessionNotificationTopic,
  type H2ASessionState,
  type H2AWorkspaceRef
} from "@sentropic/h2a";

import {
  deletePresence,
  deletePresenceAsync,
  listPresence,
  readPresence,
  updatePresence,
  updatePresenceAsync,
  writePresence,
  writePresenceAsync
} from "../local-files/presence.js";
import { withoutLockOwnership } from "../handover/mutation.js";
import { appendConductorClaim, listConductorClaims } from "../governance/claims.js";
import {
  liveWorkspaceInstances,
  reassertAttachment,
  type ReassertResult
} from "../governance/reassert.js";

export interface OpenSessionRequest {
  /** Identity of the live attachment. Required. */
  readonly instance: string;
  /** Host CLI hint (claude / codex / gemini / ...). Optional. */
  readonly host?: string;
  /** First-class workspace trace for the perennial identity. */
  readonly workspace?: H2AWorkspaceRef;
  /** Mutable display name for the perennial agent. */
  readonly name?: string;
  /** PID of the holding process. Defaults to process.pid. */
  readonly pid?: number;
  /** Scopes / negotiations the session wants to follow. Defaults to empty arrays. */
  readonly interests?: Partial<H2ASessionInterests>;
  /** Topics the session subscribes to. Defaults to all four canonical topics. */
  readonly subscribedTopics?: readonly H2ASessionNotificationTopic[];
  /** Deployed-version stamp ({cli, skill}) for drift visibility. */
  readonly version?: H2AAgentVersion;
  /** Launch context (e.g. the tmux pane) so wake/relance drivers can target this agent. */
  readonly launchContext?: H2ALaunchContext;
  /** Optional explicit session id (UUID-ish). Generated if omitted. */
  readonly sessionId?: string;
  /**
   * Workspace bound to the caller's IDENTITY (`identity_status.workspaceRoot`
   * resolved through `resolveLocalWorkspace`, plus the identity's host/label).
   * When present, `open` refuses a `workspace` on another path, and a request
   * without one still binds presence to this ref: a session opened over MCP
   * must never publish a presence the conductor election cannot attribute.
   */
  readonly workspaceBinding?: H2AWorkspaceRef;
}

export interface SessionRegistryOptions {
  /** Heartbeat interval (ms). Defaults to H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS. */
  readonly heartbeatIntervalMs?: number;
  /** Expiry window (ms). Defaults to H2A_SESSION_DEFAULT_EXPIRY_MS. */
  readonly expiryMs?: number;
  /**
   * When true, schedule a setInterval that touches each session's heartbeat
   * on disk. Tests can disable it to drive the clock manually.
   */
  readonly autoHeartbeat?: boolean;
  readonly onHeartbeatError?: (error: unknown) => void;
}

interface SessionEntry {
  session: H2ASession;
  heartbeatHandle?: ReturnType<typeof setInterval>;
  touchInFlight?: boolean;
  /**
   * Spec 2026-07-25-h2a-lane-addressing §D1b: re-reads the host-native display
   * title (Claude `customTitle` / Codex `thread_name`) so a mid-session rename
   * converges into presence within one heartbeat. Installed only when the
   * operator did NOT pass an explicit `--name`. Absent = the name is frozen.
   */
  resolveDisplayName?: () => string | undefined;
  /**
   * WP-F: in-memory ISO timestamp of the last inbound MCP line for this session.
   * `markActivity()` updates it cheaply on every line; the next heartbeat
   * `touch()` flushes it to the presence file, so a burst never thrashes disk.
   * Seeded at `open()` (the boot handshake counts as activity).
   */
  lastActivityAt?: string;
  /**
   * Identity-derived workspace ref this session's presence is bound to. Absent
   * when the caller supplied neither a binding nor a workspace (tool-only use).
   */
  workspaceBinding?: H2AWorkspaceRef;
  /**
   * Set by `close`: an explicitly closed session is never re-registered by a
   * later `open` of the same id, even though its presence file was deleted.
   */
  closed?: true;
}

const SESSION_WORKSPACE_CONFLICT = "session_workspace_conflict";

/**
 * The binding is authoritative: a request that carries another workspace id is
 * a typed conflict, never a silently rewritten presence.
 */
function assertWorkspaceBinding(
  binding: H2AWorkspaceRef | undefined,
  requested: H2AWorkspaceRef | undefined,
  label: string
): H2AWorkspaceRef | undefined {
  if (!binding || !requested || requested.id === binding.id) return requested;
  throw Object.assign(
    new Error(
      `${label}: workspace ${requested.path ?? requested.id} is not this identity's workspace ${binding.path ?? binding.id}`
    ),
    { code: SESSION_WORKSPACE_CONFLICT }
  );
}

export { SESSION_WORKSPACE_CONFLICT };

function nowIso(): string {
  return new Date().toISOString();
}

function generateSessionId(): string {
  return `sess:${randomBytes(8).toString("hex")}`;
}

function normalizeTopics(
  raw: readonly string[] | undefined
): readonly H2ASessionNotificationTopic[] {
  if (!raw) return H2A_SESSION_NOTIFICATION_TOPICS;
  const seen = new Set<H2ASessionNotificationTopic>();
  for (const topic of raw) {
    if (
      typeof topic === "string" &&
      (H2A_SESSION_NOTIFICATION_TOPICS as readonly string[]).includes(topic)
    ) {
      seen.add(topic as H2ASessionNotificationTopic);
    }
  }
  return Array.from(seen);
}

/**
 * Per-process registry of MCP sessions. Owns the in-memory map and the
 * heartbeat timers. Each session corresponds to one client connection
 * (one mcp-serve subprocess attachment). The registry writes a presence
 * file under `<root>/.h2a/presence/<sessionId>.json` and keeps it fresh.
 */
export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly openingSessionIds = new Set<string>();
  private readonly heartbeatIntervalMs: number;
  private readonly expiryMs: number;
  private readonly autoHeartbeat: boolean;
  private readonly onHeartbeatError?: (error: unknown) => void;

  constructor(
    private readonly root: string,
    options: SessionRegistryOptions = {}
  ) {
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.expiryMs = options.expiryMs ?? H2A_SESSION_DEFAULT_EXPIRY_MS;
    this.autoHeartbeat = options.autoHeartbeat ?? true;
    this.onHeartbeatError = options.onHeartbeatError;
  }

  private armHeartbeat(sessionId: string, entry: SessionEntry): void {
    // R2-04: never arm long-lived timers while lockOwnership ALS is bound.
    withoutLockOwnership(() => {
      entry.heartbeatHandle = setInterval(() => {
        if (entry.touchInFlight) return;
        void this.touchAsync(sessionId, { nonBlocking: true }).catch((error) => {
          try { this.onHeartbeatError?.(error); } catch { /* diagnostic only */ }
        });
      }, this.heartbeatIntervalMs);
      entry.heartbeatHandle.unref?.();
    });
  }

  private buildSession(request: OpenSessionRequest, sessionId: string, now: string): H2ASession {
    return {
      sessionId,
      instance: request.instance,
      ...(request.host !== undefined ? { host: request.host } : {}),
      ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.version !== undefined ? { version: request.version } : {}),
      ...(request.launchContext !== undefined ? { launchContext: request.launchContext } : {}),
      pid: request.pid ?? process.pid,
      startedAt: now,
      heartbeatAt: now,
      // WP-F: boot = a live MCP channel (the initialize handshake just landed).
      lastMcpActivityAt: now,
      state: "live",
      interests: {
        scopes: request.interests?.scopes ?? [],
        negotiations: request.interests?.negotiations ?? []
      },
      subscribedTopics: normalizeTopics(request.subscribedTopics)
    };
  }

  /**
   * Resolve the workspace ref an open must publish. The identity binding wins:
   * a caller may not publish a presence on another path, and a request that
   * omits `workspace` inherits the binding instead of publishing a path-free
   * row the conductor election can never attribute.
   */
  private boundWorkspace(
    request: OpenSessionRequest,
    label: string
  ): H2AWorkspaceRef | undefined {
    const binding = request.workspaceBinding;
    if (!binding) return request.workspace;
    const requested = assertWorkspaceBinding(binding, request.workspace, label);
    return requested ?? binding;
  }

  open(request: OpenSessionRequest): H2ASession {
    if (typeof request.instance !== "string" || request.instance.length === 0) {
      throw new TypeError("SessionRegistry.open: 'instance' is required");
    }
    const sessionId = request.sessionId ?? generateSessionId();
    if (this.entries.has(sessionId) || this.openingSessionIds.has(sessionId)) {
      const held = this.entries.get(sessionId)!;
      // A retry from the same attachment (same instance) rewrites its own row
      // instead of failing: `already open` stranded a live attachment whose
      // presence had been swept, with no way to repair it over MCP.
      if (held.closed || held.session.instance !== request.instance) {
        throw new Error(`SessionRegistry.open: session ${sessionId} already open`);
      }
      return this.refresh(sessionId, held, request);
    }
    const workspace = this.boundWorkspace(request, "SessionRegistry.open");
    const now = nowIso();
    const session = this.buildSession({ ...request, workspace }, sessionId, now);
    writePresence(this.root, session);
    const entry: SessionEntry = { session, lastActivityAt: now };
    if (workspace !== undefined) entry.workspaceBinding = workspace;
    if (this.autoHeartbeat) {
      this.armHeartbeat(sessionId, entry);
    }
    this.entries.set(sessionId, entry);
    return session;
  }

  async openAsync(request: OpenSessionRequest): Promise<H2ASession> {
    if (typeof request.instance !== "string" || request.instance.length === 0) {
      throw new TypeError("SessionRegistry.openAsync: 'instance' is required");
    }
    const sessionId = request.sessionId ?? generateSessionId();
    // PR-05: reserve sessionId synchronously before the first await to reject concurrent duplicates.
    if (this.entries.has(sessionId) || this.openingSessionIds.has(sessionId)) {
      const held = this.entries.get(sessionId);
      if (!held || held.closed || held.session.instance !== request.instance) {
        throw new Error(`SessionRegistry.openAsync: session ${sessionId} already open`);
      }
      return this.refreshAsync(sessionId, held, request);
    }
    this.openingSessionIds.add(sessionId);
    try {
      const workspace = this.boundWorkspace(request, "SessionRegistry.openAsync");
      const now = nowIso();
      const session = this.buildSession({ ...request, workspace }, sessionId, now);
      await writePresenceAsync(this.root, session);
      const entry: SessionEntry = { session, lastActivityAt: now };
      if (workspace !== undefined) entry.workspaceBinding = workspace;
      if (this.autoHeartbeat) {
        this.armHeartbeat(sessionId, entry);
      }
      this.entries.set(sessionId, entry);
      return session;
    } finally {
      this.openingSessionIds.delete(sessionId);
    }
  }

  /**
   * Re-open a session this process already holds (same id, same instance): the
   * heartbeat is the only writer allowed to resurrect a row, so this rewrites
   * the presence in place — a live binding, the full identity workspace, a
   * fresh heartbeat — and is idempotent. It never allocates a second id.
   */
  private refresh(
    sessionId: string,
    entry: SessionEntry,
    request: OpenSessionRequest
  ): H2ASession {
    const workspace = this.boundWorkspace(request, "SessionRegistry.open");
    const now = nowIso();
    this.applyRequest(entry, request, workspace, now);
    const next: H2ASession = {
      ...entry.session,
      ...(workspace !== undefined ? { workspace } : {}),
      state: "live",
      heartbeatAt: now,
      lastMcpActivityAt: entry.lastActivityAt
    };
    writePresence(this.root, next);
    entry.session = next;
    return next;
  }

  private async refreshAsync(
    sessionId: string,
    entry: SessionEntry,
    request: OpenSessionRequest
  ): Promise<H2ASession> {
    const workspace = this.boundWorkspace(request, "SessionRegistry.openAsync");
    const now = nowIso();
    this.applyRequest(entry, request, workspace, now);
    const next: H2ASession = {
      ...entry.session,
      ...(workspace !== undefined ? { workspace } : {}),
      state: "live",
      heartbeatAt: now,
      lastMcpActivityAt: entry.lastActivityAt
    };
    await writePresenceAsync(this.root, next);
    entry.session = next;
    return next;
  }

  /**
   * Drop an entry after an explicit close, remembering that this id was closed
   * so a later `open` of the same id cannot re-register a presence the operator
   * ended on purpose (close is a decision, a sweep is not).
   */
  private retire(sessionId: string, entry: SessionEntry | undefined): void {
    if (!entry) {
      this.entries.delete(sessionId);
      return;
    }
    entry.closed = true;
    entry.heartbeatHandle = undefined;
    this.entries.set(sessionId, entry);
  }

  /** Fold the mutable request fields into a held entry without dropping a name. */
  private applyRequest(
    entry: SessionEntry,
    request: OpenSessionRequest,
    workspace: H2AWorkspaceRef | undefined,
    now: string
  ): void {
    const patch: Record<string, unknown> = {};
    if (request.host !== undefined) patch.host = request.host;
    if (request.name !== undefined) patch.name = request.name;
    if (request.version !== undefined) patch.version = request.version;
    if (request.pid !== undefined) patch.pid = request.pid;
    if (request.launchContext !== undefined) patch.launchContext = request.launchContext;
    if (request.interests !== undefined) {
      patch.interests = {
        scopes: request.interests.scopes ?? entry.session.interests.scopes,
        negotiations: request.interests.negotiations ?? entry.session.interests.negotiations
      };
    }
    if (request.subscribedTopics !== undefined) {
      patch.subscribedTopics = normalizeTopics(request.subscribedTopics);
    }
    if (workspace !== undefined) entry.workspaceBinding = workspace;
    entry.session = { ...entry.session, ...patch } as H2ASession;
    entry.lastActivityAt = now;
  }

  close(sessionId: string, finalState: H2ASessionState = "closed"): H2ASession | undefined {
    const entry = this.entries.get(sessionId);
    if (entry?.heartbeatHandle) {
      clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
    try {
      const updated = updatePresence(this.root, sessionId, {
        state: finalState,
        heartbeatAt: nowIso()
      });
      if (finalState === "closed" || finalState === "expired") {
        deletePresence(this.root, sessionId);
      }
      return updated;
    } finally {
      this.retire(sessionId, entry);
    }
  }

  async closeAsync(
    sessionId: string,
    finalState: H2ASessionState = "closed",
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<H2ASession | undefined> {
    const entry = this.entries.get(sessionId);
    if (entry?.heartbeatHandle) {
      clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
    try {
      const updated = await updatePresenceAsync(this.root, sessionId, {
        state: finalState,
        heartbeatAt: nowIso()
      }, options);
      if (finalState === "closed" || finalState === "expired") {
        await deletePresenceAsync(this.root, sessionId, options);
      }
      return updated;
    } finally {
      this.retire(sessionId, entry);
    }
  }

  /**
   * Install (or replace) the host-native display-name resolver for a session.
   * Spec 2026-07-25-h2a-lane-addressing §D1b. Idempotent on unknown ids.
   */
  setDisplayNameResolver(
    sessionId: string,
    resolve: () => string | undefined
  ): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.resolveDisplayName = resolve;
  }

  /**
   * Re-derive the host-native display name for a session, returning it only
   * when it is a real CHANGE worth writing.
   *
   * Deliberately conservative in three ways (spec §D1b):
   * - a resolver that throws is swallowed — a naming bug must never break the
   *   heartbeat, which is what liveness is computed from;
   * - `undefined` (transcript rotated, deleted, or not yet findable) keeps the
   *   name we already have. It must NEVER downgrade a real host-native name back
   *   to the cwd basename — refresh is monotonic in confidence;
   * - an unchanged value returns undefined so the patch key is omitted entirely
   *   rather than re-writing the same string.
   */
  private nextDisplayName(entry: SessionEntry): string | undefined {
    if (!entry.resolveDisplayName) return undefined;
    let resolved: string | undefined;
    try {
      resolved = entry.resolveDisplayName();
    } catch {
      return undefined;
    }
    if (!resolved) return undefined;
    if (resolved === entry.session.name) return undefined;
    return resolved;
  }

  /** Mark heartbeat on disk for a known session. Idempotent on unknown ids. */
  touch(sessionId: string): H2ASession | undefined {
    const entry = this.entries.get(sessionId);
    // A closed session keeps no presence: its heartbeat must never resurrect it.
    if (!entry || entry.closed) return undefined;
    const nextName = this.nextDisplayName(entry);
    let updated = updatePresence(this.root, sessionId, {
      heartbeatAt: nowIso(),
      // WP-F: flush the latest in-memory MCP-activity timestamp alongside the
      // blind heartbeat. Unlike heartbeatAt (which the external keepalive prober
      // can also refresh), this only advances on real inbound MCP traffic.
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      ...(nextName ? { name: nextName } : {})
    });
    if (!updated) {
      updated = {
        ...entry.session,
        heartbeatAt: nowIso(),
        ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
        ...(nextName ? { name: nextName } : {})
      };
      writePresence(this.root, updated);
    }
    if (updated) entry.session = updated;
    return updated;
  }

  async touchAsync(
    sessionId: string,
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<H2ASession | undefined> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed || entry.touchInFlight) return undefined;
    entry.touchInFlight = true;
    try {
      const nextName = this.nextDisplayName(entry);
      let updated = await updatePresenceAsync(this.root, sessionId, {
        heartbeatAt: nowIso(),
        ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
        ...(nextName ? { name: nextName } : {})
      }, options);
      if (!updated) {
        updated = {
          ...entry.session,
          heartbeatAt: nowIso(),
          ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
          ...(nextName ? { name: nextName } : {})
        };
        await writePresenceAsync(this.root, updated, options);
      }
      if (updated) entry.session = updated;
      return updated;
    } finally {
      entry.touchInFlight = false;
    }
  }

  /**
   * Re-publish this session's presence when it is no longer a LIVE row while the
   * session lives on — the sweep case: a janitor pass (or an external reaper)
   * removes a live row during an event-loop stall, nothing used to put it back,
   * and the claim folds to its holder only through that row.
   *
   * Liveness is the ROW's, not this process's belief: a row that is gone, stale
   * (a heartbeat the stall outran) or parked (`opening`, the state a session is
   * left in when it never reached its handshake) is invisible to the election.
   * Repairing the row means writing it live again.
   *
   * Idempotent by construction: a fresh, visible row is left untouched, and an
   * unknown or explicitly closed id is never resurrected — close is a decision,
   * a gap is not.
   *
   * @returns `{ repaired }` — true only when the row was written back.
   */
  reassertPresence(sessionId: string): { repaired: boolean; session?: H2ASession } {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false };
    const now = nowIso();
    const next: H2ASession = {
      ...entry.session,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      heartbeatAt: now
    };
    const patch = {
      heartbeatAt: now,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {})
    };
    let repaired = false;
    const current = readPresence(this.root, sessionId);
    // An update only reaches a row the store still reads back. A swept row, and
    // a stale one the janitor would ignore, are both written whole instead.
    const visible = current !== undefined &&
      !isSessionExpired(current, { expiryMs: this.expiryMs });
    let updated: H2ASession | undefined;
    if (visible) {
      updated = updatePresence(this.root, sessionId, patch);
    } else if (current?.state === "opening") {
      updated = updatePresence(this.root, sessionId, { ...patch, state: entry.session.state });
    }
    if (!updated) {
      writePresence(this.root, next);
      updated = next;
      repaired = true;
    } else if (current?.state === "opening") {
      repaired = true;
    }
    entry.session = updated;
    return { repaired, session: updated };
  }

  async reassertPresenceAsync(
    sessionId: string,
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<{ repaired: boolean; session?: H2ASession }> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false };
    const now = nowIso();
    const next: H2ASession = {
      ...entry.session,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      heartbeatAt: now
    };
    const patch = {
      heartbeatAt: now,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {})
    };
    let repaired = false;
    const current = readPresence(this.root, sessionId);
    const visible = current !== undefined &&
      !isSessionExpired(current, { expiryMs: this.expiryMs });
    let updated: H2ASession | undefined;
    if (visible) {
      updated = await updatePresenceAsync(this.root, sessionId, patch, options);
    } else if (current?.state === "opening") {
      updated = await updatePresenceAsync(this.root, sessionId, { ...patch, state: entry.session.state }, options);
    }
    if (!updated) {
      await writePresenceAsync(this.root, next, options);
      updated = next;
      repaired = true;
    } else if (current?.state === "opening") {
      repaired = true;
    }
    entry.session = updated;
    return { repaired, session: updated };
  }

  /**
   * The bridge-side repair, on the heartbeat that already runs: re-publish a
   * row that is no longer live while this session lives, then re-assert a claim
   * this instance still holds. Never after a close, never over another LIVE
   * claim, never for a claim a release took away.
   */
  async reassertAsync(sessionId: string): Promise<ReassertResult> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false, reasserted: false, attempts: 0 };
    return reassertAttachment(
      {
        sessionId,
        instance: entry.session.instance,
        ...(entry.session.workspace !== undefined ? { workspace: entry.session.workspace } : {})
      },
      {
        holds: (id) => this.holds(id),
        publish: () => this.reassertPresenceAsync(sessionId),
        readClaims: () => listConductorClaims(this.root),
        claimsRoot: this.root,
        // Ourselves included: the re-assertion reads this view AFTER the publish
        // and excludes its own row, so it must see every LIVE row to tell a
        // repaired holder from a rival holding the workspace.
        liveInWorkspace: (workspaceId) =>
          liveWorkspaceInstances(this.root, workspaceId),
        appendClaim: (event) => appendConductorClaim(this.root, event)
      }
    );
  }

  /** True while this id is held by a live (not explicitly closed) session. */
  holds(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return entry !== undefined && !entry.closed;
  }

  /**
   * WP-F: record that the MCP channel carried an inbound line right now. Cheap
   * (in-memory only); flushed to the presence file by the next heartbeat
   * `touch()`. No-op on an unknown session id.
   */
  markActivity(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) entry.lastActivityAt = nowIso();
  }

  /** Snapshot of the live in-memory sessions held by this process. */
  list(): H2ASession[] {
    return Array.from(this.entries.values())
      .filter((entry) => !entry.closed)
      .map((entry) => entry.session);
  }

  /** Suspend owner heartbeats without deleting the checkpointed presence. */
  suspend(): void {
    for (const entry of this.entries.values()) {
      if (entry.heartbeatHandle) clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
  }

  resume(): void {
    if (!this.autoHeartbeat) return;
    for (const [id, entry] of this.entries) {
      if (!entry.heartbeatHandle && !entry.closed) {
        this.armHeartbeat(id, entry);
      }
    }
  }

  /**
   * Scan all presence files under root (own + peers), filtered by freshness.
   *
   * L2: `sweep:false` also disables orphan temporary-file collection so
   * discovery / inbox reads on pending identity or a read-only store never
   * attempt a write. Published presence files are never deleted by a scan.
   */
  scanFresh(now: number = Date.now(), options?: { sweep?: boolean }): H2ASession[] {
    return listPresence(this.root, {
      now,
      expiryMs: this.expiryMs,
      ...(options?.sweep !== undefined ? { sweep: options.sweep } : {})
    });
  }

  /**
   * Close every live session held by this process. Idempotent. Used by
   * mcp-serve's shutdown hook when stdin reaches EOF or a signal lands.
   */
  closeAll(finalState: H2ASessionState = "closed"): void {
    for (const sessionId of Array.from(this.entries.keys())) {
      if (this.entries.get(sessionId)?.closed) continue;
      try {
        this.close(sessionId, finalState);
      } catch {
        // best-effort cleanup
      }
    }
  }

  async closeAllAsync(
    finalState: H2ASessionState = "closed",
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<void> {
    for (const sessionId of Array.from(this.entries.keys())) {
      if (this.entries.get(sessionId)?.closed) continue;
      try {
        await this.closeAsync(sessionId, finalState, options);
      } catch {
        // best-effort cleanup
      }
    }
  }
}
