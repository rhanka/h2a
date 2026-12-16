/**
 * Session identity for memory calls.
 *
 * The caller only names its session and its worktree. The host resolves the
 * scope and the enrollment from its verified principal; the answer is checked
 * here and never built, widened or repaired.
 */
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";

import { canonicalIdKey, ID_PREFIXES } from "../vendor/engram-live/contracts.js";
import { runScrubbedGitSync } from "../runtime/onboarding-core.js";
import { MemoryUnavailableError } from "./mode.js";

/** MCP `_meta` key of the closed caller record. */
export const H2A_SESSION_META_KEY = "sentropic.h2a.session";

export interface SessionCallerRefV1 {
  readonly sessionPseudoId: string;
  readonly derivedWorktreeId: string;
}

/** Mirror of the published engram-memory contract; built by the host only. */
export interface SessionContextBindingV1 {
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly derived_worktree_id: string;
  readonly session_pseudo_id: string;
  readonly role_ref?: string;
  readonly mandate_digest?: string;
  readonly reader_model_ref?: string;
  readonly reader_is_local: boolean;
  readonly reader_content_authorized: boolean;
  readonly content_policy_digest?: string;
}

type Check = (value: unknown) => boolean;
type Shape = Readonly<Record<string, Check>>;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text: Check = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0");
const flag: Check = value => typeof value === "boolean";
const digest: Check = value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);

const BINDING: Shape = {
  tenant_id: text, workspace_id: text, derived_worktree_id: text, session_pseudo_id: text, reader_is_local: flag, reader_content_authorized: flag
};
const BINDING_OPTIONAL: Shape = { role_ref: text, mandate_digest: digest, reader_model_ref: text, content_policy_digest: digest };
const ENROLLMENT: Shape = { enrolled: flag, workspace_id: text };

/** Every required field is valid and no field outside the contract is present. */
function closed(value: unknown, required: Shape, optional: Shape = {}): value is Record<string, unknown> {
  return isRecord(value) && Object.entries(required).every(([key, check]) => check(value[key])) &&
    Object.keys(value).every(key => Object.hasOwn(required, key) || optional[key]?.(value[key]) === true);
}

/** Accept a host answer only for exactly this caller, with a positive enrollment. */
export function acceptSessionBinding(answer: unknown, caller: SessionCallerRefV1): SessionContextBindingV1 {
  if (answer === null || answer === undefined) throw new MemoryUnavailableError("memory-binding-unavailable");
  if (!closed(answer, { binding: isRecord, enrollment: isRecord })) throw new MemoryUnavailableError("memory-response-invalid");
  const { binding, enrollment } = answer;
  if (!closed(binding, BINDING, BINDING_OPTIONAL) || !closed(enrollment, ENROLLMENT) ||
      binding.session_pseudo_id !== caller.sessionPseudoId || binding.derived_worktree_id !== caller.derivedWorktreeId ||
      enrollment.workspace_id !== binding.workspace_id) {
    throw new MemoryUnavailableError("memory-response-invalid");
  }
  if (enrollment.enrolled !== true) throw new MemoryUnavailableError("memory-enrollment-absent");
  return Object.freeze({ ...binding }) as unknown as SessionContextBindingV1;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/**
 * The canonical worktree id comes from the git directory, not from a path the
 * caller asserts. A resumed conversation keeps one pseudonym; a new launch,
 * whose native conversation does not exist yet, gets a random one.
 */
export function deriveSessionCaller(input: { hostScope: string; workspace: string; conversationId?: string }): SessionCallerRefV1 {
  const git = runScrubbedGitSync(input.workspace, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"]);
  if (git.error || git.signal || git.status !== 0) throw new MemoryUnavailableError("memory-binding-unavailable", "worktree_unresolved");
  const gitDir = realpathSync(String(git.stdout).replace(/\r?\n$/, ""));
  const session = input.conversationId === undefined ? randomUUID() : JSON.stringify(["session", input.hostScope, input.conversationId]);
  return Object.freeze({
    sessionPseudoId: `session:${sha256Hex(session)}`,
    derivedWorktreeId: ID_PREFIXES.worktree + sha256Hex(canonicalIdKey("worktree", [input.hostScope, gitDir]))
  });
}
