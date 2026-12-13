import { readProtectedOperatorFile } from "../cli-upgrade-policy-file.js";
import { validateClaudeAccountOwnerPolicy, type ClaudeAccountOwnerPolicy } from "./claude-account-rc-observe.js";

const MAX_POLICY_BYTES = 64 * 1024;

interface OwnerPolicyDiagnostic {
  readonly code: "missing-path" | "untrusted-file" | "invalid-json" | "invalid-policy";
  readonly detail: string;
}

export type ClaudeAccountOwnerPolicyRead =
  | { readonly policy: ClaudeAccountOwnerPolicy; readonly diagnostics: readonly [] }
  | { readonly policy: null; readonly diagnostics: readonly [OwnerPolicyDiagnostic] };

function noPolicy(code: OwnerPolicyDiagnostic["code"], detail: string): ClaudeAccountOwnerPolicyRead {
  return { policy: null, diagnostics: [{ code, detail }] };
}

/** The operator must supply the configuration and the complete set of writable
 * roots from the lane isolation boundary, including roots shared under its UID. */
export function loadClaudeAccountOwnerPolicy(
  operatorConfig: { readonly claudeAccountOwnerPolicy?: { readonly path?: string } } | null | undefined,
  options: { readonly laneWritableRoots: readonly string[] },
): ClaudeAccountOwnerPolicyRead {
  const path = operatorConfig?.claudeAccountOwnerPolicy?.path;
  if (typeof path !== "string" || !path) {
    return noPolicy("missing-path", "set claudeAccountOwnerPolicy.path in operator configuration");
  }
  const read = readProtectedOperatorFile(path, { laneWritableRoots: options.laneWritableRoots }, MAX_POLICY_BYTES);
  if (read.kind !== "file") return noPolicy("untrusted-file", read.detail);
  let input: unknown;
  try {
    input = JSON.parse(read.text);
  } catch {
    return noPolicy("invalid-json", "owner account policy must contain valid JSON");
  }
  const result = validateClaudeAccountOwnerPolicy(input);
  if (!result.ok) return noPolicy("invalid-policy", result.reason);
  return { policy: result.policy, diagnostics: [] };
}
