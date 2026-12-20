// Probes and latency summary helpers for mcp-soak (r1 §6.2, r2 §6.1).

export function summarizeLatencies(samples) {
  const valid = samples.filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (valid.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, p99: null, max: null };
  }
  const pick = (p) => valid[Math.min(valid.length - 1, Math.max(0, Math.ceil((p / 100) * valid.length) - 1))];
  return {
    count: valid.length,
    min: valid[0],
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: valid[valid.length - 1]
  };
}

export async function probeCentralStatus(client) {
  try {
    const response = await client.callTool("h2a_central_status", {});
    if (response?.error) {
      return {
        ok: false,
        error: `${response.error.code ?? "error"}: ${response.error.message ?? "unknown"}`,
        raw: response.error
      };
    }
    const text = response?.result?.content?.find((item) => item?.type === "text")?.text;
    const payload = typeof text === "string" ? safeJsonParse(text) : response?.result?.structuredContent ?? response?.result;
    return {
      ok: true,
      lag: payload?.lag ?? null,
      rssBytes: typeof payload?.rssBytes === "number" ? payload.rssBytes : null,
      openFds: typeof payload?.openFds === "number" ? payload.openFds : null,
      presenceCount: typeof payload?.presenceCount === "number" ? payload.presenceCount : null,
      deliveryStates: payload?.deliveryStates ?? null,
      blockerAges: Array.isArray(payload?.blockerAges) ? payload.blockerAges : null,
      raw: payload
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), raw: null };
  }
}

export async function probeToolsCatalog(client) {
  const response = await client.listTools();
  const tools = Array.isArray(response?.result?.tools) ? response.result.tools : [];
  const names = tools.map((t) => String(t?.name ?? "")).filter(Boolean).sort();
  return { count: names.length, names };
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}
