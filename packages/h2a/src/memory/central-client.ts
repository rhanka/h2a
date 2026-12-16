/**
 * Memory of a CLI launch, asked of the running central over its authenticated
 * control connection. The CLI holds no transport and no credential of the
 * memory service, and the native launch itself stays in this process.
 */
import { authenticatedHttpRequest } from "../runtime/handover/authenticated-http.js";
import { centralMcpMarkerPath, readCentralClientMarker, type CentralMcpPathsOptions } from "../runtime/mcp-central-discovery.js";
import type { MemoryHookInput, MemoryHookResult } from "../run/memory-hook.js";
import { isRecord } from "./binding.js";
import type { MemoryReport, MemoryUnavailableReason } from "./mode.js";

export const MEMORY_ROUTE = "/_h2a-central/memory";
/** One resolution, one search and at most four reads, each bounded on its own by the central. */
const TIMEOUT_MS = 30_000;

const unavailable = ({ prompt }: MemoryHookInput, reason: MemoryUnavailableReason, code?: string): MemoryHookResult =>
  ({ ...(prompt !== undefined ? { prompt } : {}), report: { requested: "engram", effective: "unavailable", reason, ...(code ? { code } : {}) } });

/** Never throws and never retries: an unreachable central leaves the brief as it was. */
export async function centralMemoryHook(input: MemoryHookInput, paths: CentralMcpPathsOptions = {}): Promise<MemoryHookResult> {
  let status: number, body: unknown;
  try {
    const markerPath = centralMcpMarkerPath(paths), marker = readCentralClientMarker(markerPath);
    const response = await authenticatedHttpRequest(markerPath, marker, new URL(MEMORY_ROUTE, marker.endpoint), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(TIMEOUT_MS) });
    status = response.status;
    body = await response.json();
  } catch {
    return unavailable(input, "memory-central-unreachable");
  }
  if (status === 400) return unavailable(input, "memory-binding-unavailable", "launch_invalid");
  // An older central has no such route, and a stopping one admits nothing new.
  if (status !== 200 || !isRecord(body) || !isRecord(body.report)) return unavailable(input, "memory-central-unreachable", `status_${status}`);
  return { ...(typeof body.prompt === "string" ? { prompt: body.prompt } : input.prompt !== undefined ? { prompt: input.prompt } : {}), report: body.report as unknown as MemoryReport };
}
