import { LAUNCH_ALIAS_ROUTE_MAPPINGS } from "@sentropic/cluster-mesh/llm-mesh";
import { baseModelId, matchModelRewrite, requestedEffortOf, type GatewayModelRewrite } from "./config-file.js";
import { claudeGatewaySlotFor } from "../gateway-model-catalog/model-catalog.js";
export const CLASSIFIER_RETIRED_BODY = {
  type: "error",
  error: { type: "invalid_request_error", message: "Classifier requests disabled by gateway policy", details: { error_code: "auto_mode_gateway_check_retired" } },
} as const;
export type GuardVerdict =
  | { readonly refuse: false }
  | { readonly refuse: true; readonly status: 400 | 403; readonly body: unknown; readonly reason: string; readonly model?: string };
const BETA = "dangerous-tool-use-2026-09-03";
const rec = (v: unknown): Record<string, unknown> | undefined => v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const errBody = (type: string, message: string) => ({ type: "error", error: { type, message } });
const isMark = (v: unknown) => v === 1 || v === true || v === "1";
function hasBeta(v: unknown): boolean {
  return typeof v === "string" ? v.split(",").some((t) => t.trim() === BETA) : Array.isArray(v) && v.some((t) => t === BETA);
}
function fallbackMark(body: Record<string, unknown>): "marked" | "clear" | "malformed" {
  if (body.metadata === undefined) return "clear";
  const meta = rec(body.metadata);
  if (!meta || (meta.user_id !== undefined && typeof meta.user_id !== "string" && !rec(meta.user_id))) return "malformed";
  const user = meta.user_id;
  if (user === undefined) return "clear";
  const obj = rec(user);
  if (obj) return isMark(obj.fallback_check) ? "marked" : "clear";
  const s = (user as string).trim();
  if (!s.startsWith("{")) return "clear";
  try {
    const p = rec(JSON.parse(s) as unknown);
    return !p ? "malformed" : isMark(p.fallback_check) ? "marked" : "clear";
  } catch { return "malformed"; }
}
/** Classify the original request before any rewrite, normalization or routing (R1). D2 sessions only (M1). */
export function classifyGatewayRequest(headers: Headers, text: string, opts: { readonly d2: boolean; readonly classifierModelIds?: readonly string[]; readonly modelRewrites?: readonly GatewayModelRewrite[] }): GuardVerdict {
  if (!opts.d2) return { refuse: false };
  let body: Record<string, unknown> | undefined;
  let parseFailed = !text.trim();
  if (!parseFailed) {
    try { body = rec(JSON.parse(text) as unknown); if (!body) parseFailed = true; } catch { parseFailed = true; }
  }
  const model = body && typeof body.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const mf = model ? { model } : {};
  const mark = body ? fallbackMark(body) : "clear";
  if (mark === "marked") return { refuse: true, status: 400, body: CLASSIFIER_RETIRED_BODY, reason: "classifier-fallback", ...mf };
  if (model) {
    const lower = model.toLowerCase();
    const ids = new Set((opts.classifierModelIds ?? []).filter((v) => typeof v === "string").map((v) => v.toLowerCase()));
    if (lower.includes("classifier") || ids.has(lower) || ids.has(baseModelId(lower))) return { refuse: true, status: 400, body: CLASSIFIER_RETIRED_BODY, reason: "classifier-model", ...mf };
  }
  if (hasBeta(headers.get("anthropic-beta")) || (body && (body.safeguards !== undefined || hasBeta(body.anthropic_beta) || hasBeta(body.betas)))) {
    return { refuse: true, status: 403, body: errBody("permission_error", "Server-side safeguards review disabled by gateway policy"), reason: "server-side-review", ...mf };
  }
  if (parseFailed || !body || !model || mark === "malformed") return { refuse: true, status: 400, body: errBody("invalid_request_error", "Malformed gateway request refused by gateway policy"), reason: "malformed", ...mf };
  const effort = requestedEffortOf(body);
  if (!effort || effort === "none") return { refuse: true, status: 403, body: errBody("permission_error", "Ambiguous request without explicit effort refused by gateway policy"), reason: "ambiguous-no-effort", ...mf };
  const effortFields = [rec(body.output_config)?.effort, rec(body.reasoning)?.effort, body.reasoning_effort];
  if (effortFields.some((value) => value !== undefined && value !== effort)) {
    return { refuse: true, status: 403, body: errBody("permission_error", "Conflicting or unsupported effort refused by gateway policy"), reason: "ambiguous-effort", ...mf };
  }
  // B3: positive admission only - the model/effort pair must be in the
  // authorized D2 mapping (Claude slot map or the llm-mesh launch-alias
  // route mapping), and a configured rewrite may only select an effective
  // target that is one of that pair's canonical legs. Anything else is
  // refused here, never passed through to a generic route.
  const pair = `${baseModelId(model.toLowerCase().replace(/^anthropic\//, ""))}-${effort}`;
  const rewrite = matchModelRewrite(opts.modelRewrites ?? [], body);
  const legs = (Object.hasOwn(LAUNCH_ALIAS_ROUTE_MAPPINGS, pair) ? LAUNCH_ALIAS_ROUTE_MAPPINGS[pair] : undefined) ?? [];
  const slot = claudeGatewaySlotFor(model, effort);
  const canonicalTarget = (targetModel: string, targetEffort: string): boolean => {
    const wanted = baseModelId(targetModel.toLowerCase());
    return legs.some((leg) => leg.model === wanted && leg.effort === targetEffort)
      || (slot !== undefined && ((baseModelId(slot.muse) === wanted && slot.museEffort === targetEffort)
        || (baseModelId(slot.cloud) === wanted && slot.cloudEffort === targetEffort)));
  };
  const authorized = rewrite
    ? rewrite.entry.match.effort === effort && canonicalTarget(rewrite.entry.target.model, rewrite.entry.target.effort)
    : slot !== undefined || legs.length > 0;
  if (!authorized) return { refuse: true, status: 403, body: errBody("permission_error", "Model/effort pair outside the authorized D2 mapping refused by gateway policy"), reason: "unrecognized-mapping", ...mf };
  return { refuse: false };
}
