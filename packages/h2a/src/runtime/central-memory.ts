import { getHeapStatistics } from "node:v8";

const MB = 1024 * 1024;

export interface CentralMemoryReporterOptions {
  readonly write: (line: string) => void;
  /** Counters that explain the heap (attachments, ledger indexes). */
  readonly context?: () => Record<string, number>;
  readonly now?: () => number;
  readonly sample?: () => { heapUsed: number; rss: number; external: number };
  readonly intervalMs?: number;
  readonly unchangedIntervalMs?: number;
  readonly deltaBytes?: number;
}

/**
 * Heap telemetry of the central: one JSON line when the heap moved by
 * `deltaBytes` since the last line, otherwise one per `unchangedIntervalMs`.
 * Sampled at most once per `intervalMs`, so it is safe to call from a hot timer.
 */
export function createCentralMemoryReporter(options: CentralMemoryReporterOptions): () => void {
  const now = options.now ?? Date.now;
  const sample = options.sample ?? (() => process.memoryUsage());
  const intervalMs = options.intervalMs ?? 60_000, unchangedIntervalMs = options.unchangedIntervalMs ?? 600_000;
  const deltaBytes = options.deltaBytes ?? 32 * MB;
  const heapLimitMb = Math.round(getHeapStatistics().heap_size_limit / MB);
  let sampledAt = now(), writtenAt = sampledAt, writtenHeapUsed: number | undefined;
  return () => {
    const at = now();
    if (at - sampledAt < intervalMs) return;
    sampledAt = at;
    const { heapUsed, rss, external } = sample();
    if (writtenHeapUsed !== undefined && Math.abs(heapUsed - writtenHeapUsed) < deltaBytes &&
        at - writtenAt < unchangedIntervalMs) return;
    writtenHeapUsed = heapUsed; writtenAt = at;
    let context: Record<string, number> = {};
    try { context = options.context?.() ?? {}; } catch { /* telemetry never fails its caller */ }
    options.write(`${JSON.stringify({ event: "central.memory", heapUsedMb: Math.round(heapUsed / MB), heapLimitMb,
      rssMb: Math.round(rss / MB), externalMb: Math.round(external / MB), ...context })}\n`);
  };
}
