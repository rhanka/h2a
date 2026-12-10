import { baseModelId, requestedEffortOf } from "./config-file.js";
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
const isClaude = (m: string) => /^(anthropic\/)?(claude-|opus-|sonnet-|haiku-|fable-)/i.test(baseModelId(m.trim()).toLowerCase());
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
/** Classify the original request before any rewrite, normalization or routing (R1). */
export function classifyGatewayRequest(headers: Headers, text: string, opts: { readonly d2: boolean; readonly classifierModelIds?: readonly string[] }): GuardVerdict {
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
  if (!opts.d2) return { refuse: false };
  if (parseFailed || !body || !model || mark === "malformed") return { refuse: true, status: 400, body: errBody("invalid_request_error", "Malformed gateway request refused by gateway policy"), reason: "malformed", ...mf };
  if (isClaude(model) && requestedEffortOf(body) === undefined) return { refuse: true, status: 403, body: errBody("permission_error", "Ambiguous Claude request without explicit effort refused by gateway policy"), reason: "ambiguous-no-effort", ...mf };
  return { refuse: false };
}
