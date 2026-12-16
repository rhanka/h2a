/**
 * Durable association between a memory session and the native session h2a
 * launched for it. It outlives the launch, the central and the session, so a
 * resume of the same conversation speaks under the same pseudonym.
 *
 * Two kinds of file under `<root>/memory/sessions`: the association itself, and
 * a pointer from a verified native conversation to its pseudonym.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { withLockSync } from "../runtime/local-files/locks.js";
import { isRecord, isSessionPseudonym, newSessionPseudonym } from "./binding.js";
import type { MandateEnvelope } from "./mandate.js";

/** Carried to the launched process: `<native session name>:<pseudonym>`. */
export const MEMORY_SESSION_ENV = "H2A_MEMORY_SESSION";

/** A native conversation id is only unique within its host. */
export interface NativeConversation { readonly host: string; readonly id: string }

export interface MemorySession {
  readonly version: 1;
  readonly sessionPseudoId: string;
  readonly derivedWorktreeId: string;
  /** Principal that opened the session; every later call is made under it. */
  readonly principalRef: string;
  readonly host: string;
  readonly conversation?: NativeConversation;
  /** Verified instance of the launched session, set on its first use. */
  readonly claimedBy?: string;
  /** The mandates last used, verified again on each use. */
  readonly mandates?: readonly MandateEnvelope[];
}

const directory = (root: string): string => join(root, "memory", "sessions");
const named = (root: string, kind: "session" | "conversation", ...parts: string[]): string =>
  join(directory(root), `${kind}-${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}.json`);
const locked = <T>(root: string, fn: () => T): T => {
  mkdirSync(directory(root), { recursive: true, mode: 0o700 });
  chmodSync(directory(root), 0o700);
  return withLockSync(join(directory(root), ".lock"), fn, { timeoutMs: 1_000 });
};
const read = (path: string): Record<string, unknown> | undefined => {
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  return isRecord(value) && value.version === 1 && isSessionPseudonym(value.sessionPseudoId) ? value : undefined;
};
function write(path: string, value: object): void {
  const staged = `${path}.${randomUUID()}.tmp`;
  writeFileSync(staged, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(staged, path);
}
const byPseudonym = (root: string, sessionPseudoId: string): MemorySession | undefined =>
  read(named(root, "session", sessionPseudoId)) as MemorySession | undefined;
const pointed = (root: string, { host, id }: NativeConversation): string | undefined =>
  read(named(root, "conversation", host, id))?.sessionPseudoId as string | undefined;
const same = (a: NativeConversation, b: NativeConversation): boolean => a.host === b.host && a.id === b.id;

function save(root: string, session: MemorySession): MemorySession {
  write(named(root, "session", session.sessionPseudoId), session);
  if (session.conversation) {
    write(named(root, "conversation", session.conversation.host, session.conversation.id), { version: 1, sessionPseudoId: session.sessionPseudoId });
  }
  return session;
}

/**
 * The association a launch or a resume will use; nothing is written yet. A
 * resume finds it by its conversation, or by the launch the run registry names
 * when that launch has no conversation yet. Anything else is a new session.
 */
export function planMemorySession(root: string, input: {
  readonly host: string; readonly principalRef: string; readonly derivedWorktreeId: string;
  readonly conversationId?: string; readonly launchedAs?: string;
}): MemorySession {
  const { host, principalRef, derivedWorktreeId, conversationId, launchedAs } = input;
  const conversation = conversationId === undefined ? undefined : { host, id: conversationId };
  let known: MemorySession | undefined;
  if (conversation) {
    const pseudonym = pointed(root, conversation);
    known = pseudonym === undefined ? undefined : byPseudonym(root, pseudonym);
    if (!known && launchedAs !== undefined) {
      const launch = byPseudonym(root, launchedAs);
      if (launch?.host === host && !launch.conversation) known = launch;
    }
  }
  // A new process takes over: it has to claim the association again.
  const { claimedBy: _previous, ...kept } = known ?? { version: 1 as const, sessionPseudoId: newSessionPseudonym(), principalRef, host };
  return Object.freeze({ ...kept, derivedWorktreeId, ...(conversation ? { conversation } : {}) });
}

/** Record a planned association, once the service has accepted it. */
export const openMemorySession = (root: string, session: MemorySession): MemorySession => locked(root, () => save(root, session));

/**
 * The association of the launched session itself. The first verified instance
 * takes it; afterwards only that instance, or the same conversation, keeps it.
 */
export function claimMemorySession(root: string, input: {
  readonly sessionPseudoId: string; readonly host: string; readonly instance: string; readonly derivedWorktreeId: string; readonly conversationId?: string;
}): MemorySession | undefined {
  const held = byPseudonym(root, input.sessionPseudoId);
  if (!held || held.host !== input.host || held.derivedWorktreeId !== input.derivedWorktreeId) return undefined;
  const conversation = input.conversationId === undefined ? undefined : { host: input.host, id: input.conversationId };
  const admits = (session: MemorySession): boolean => {
    if (conversation && session.conversation) return same(conversation, session.conversation);
    return session.claimedBy === undefined || session.claimedBy === input.instance;
  };
  if (!admits(held)) return undefined;
  if (held.claimedBy === input.instance && (held.conversation || !conversation)) return held;
  return locked(root, () => {
    const current = byPseudonym(root, input.sessionPseudoId);
    if (!current || !admits(current)) return undefined;
    // One conversation never carries two pseudonyms.
    if (conversation && (pointed(root, conversation) ?? current.sessionPseudoId) !== current.sessionPseudoId) return undefined;
    return save(root, { ...current, claimedBy: input.instance, ...(conversation ? { conversation } : {}) });
  });
}

/** Capture and removal may each need their own mandate. */
const MAX_RETAINED_MANDATES = 4;

/** Keep a mandate this session relies on after its message has been read. */
export function retainMandate(root: string, sessionPseudoId: string, mandate: MandateEnvelope): void {
  locked(root, () => {
    const current = byPseudonym(root, sessionPseudoId);
    const kept = current?.mandates ?? [];
    if (current && !kept.some(({ id }) => id === mandate.id)) save(root, { ...current, mandates: [mandate, ...kept].slice(0, MAX_RETAINED_MANDATES) });
  });
}
