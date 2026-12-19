// Remote V6 increment 15 · Run proof (DESIGN §3 Q, local half).
// One live launch, process birth, native sid/generation/incarnation and the
// provider session/thread form one execution tuple. A local secret keys it
// into a stable, opaque runId. Title, path or sid alone never names a run.
// Observations are never supplied by the caller: every proof, resolution and
// post-wait recheck re-reads the trusted local sources (complete native
// inventory + provider evidence). Unavailable or incomplete evidence refuses.
// Site pairing (Q) and the key store are later increments.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ProviderEvidence } from "@sentropic/h2a-runtime/provider-evidence";
import type { RemoteNativeInventoryReader } from "./catalogue-watch.js";
import { nativeCatalogueSid } from "./wire-ids.js";

const TEXT = ["launchId", "bootId", "pidNamespace", "sid", "generation", "incarnation", "providerSession", "providerThread"] as const;
const INT = ["pid", "startTime"] as const;
const FIELDS = [...TEXT, ...INT].sort();
const RUN_ID = /^run_[A-Za-z0-9_-]{43}$/;
// Two live claims sharing any of these keys name one execution: a conflict.
const SAME_EXECUTION = [["launchId"], ["bootId", "pidNamespace", "pid"], ["sid"]] as const;

export type RunTuple = { readonly [K in typeof TEXT[number]]: string } & { readonly [K in typeof INT[number]]: number };
export type RunRefusal = {
  readonly ok: false;
  readonly reason: "malformed-evidence" | "run-not-live" | "run-changed" | "unknown-run" | "ambiguous-run";
};
export type RunProof = { readonly ok: true; readonly runId: string; readonly tuple: RunTuple };

/** One live provider, as the trusted local adapter (directProvider) observed it. */
export interface ProviderRunObservation {
  readonly evidence: Pick<ProviderEvidence, "launchId" | "agentProcessIdentity">;
  readonly nativeId: string;
  readonly providerSession: string;
  readonly providerThread: string;
}
export interface RunSources {
  readonly readNativeInventory: RemoteNativeInventoryReader;
  readonly readProviderRuns: () => Promise<{ readonly complete: boolean; readonly runs: readonly ProviderRunObservation[] }>;
}

const refuse = (reason: RunRefusal["reason"]): RunRefusal => ({ ok: false, reason });

function tupleOf(value: unknown): RunTuple | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== FIELDS.join()) return undefined;
  for (const key of TEXT) {
    const v = record[key];
    if (typeof v !== "string" || !v.trim() || v.length > 256 || /[\u0000-\u001f\u007f]/.test(v)) return undefined;
  }
  for (const key of INT) if (!Number.isSafeInteger(record[key]) || (record[key] as number) <= 0) return undefined;
  return Object.fromEntries(FIELDS.map((key) => [key, record[key]])) as RunTuple;
}

function idOf(key: Uint8Array, tuple: RunTuple): string {
  if (key.length < 32) throw new Error("run-proof key must be at least 32 bytes");
  const mac = createHmac("sha256", key).update(JSON.stringify(FIELDS.map((f) => tuple[f]))).digest("base64url");
  return `run_${mac}`;
}

// Both sides are format-checked first, so the buffers always have equal length.
const sameId = (a: string, b: string) => RUN_ID.test(a) && RUN_ID.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Fresh live tuples, or undefined when any source is unavailable or incomplete. */
async function observeRuns(sources: RunSources): Promise<unknown[] | undefined> {
  try {
    const [inventory, providers] = await Promise.all([sources.readNativeInventory({}), sources.readProviderRuns()]);
    if (inventory?.complete !== true || providers?.complete !== true) return undefined;
    const tuples = Array.from(providers.runs, (run) => {
      const owners = inventory.sessions.filter((s) => s.id === run?.nativeId);
      const p = run?.evidence?.agentProcessIdentity;
      if (owners.length !== 1 || owners[0]!.status !== "running" || !p) return undefined;
      return { launchId: run.evidence.launchId, bootId: p.bootId, pidNamespace: p.pidNamespace, pid: p.pid, startTime: p.startTime,
        sid: nativeCatalogueSid(owners[0]!.id), generation: owners[0]!.generation, incarnation: owners[0]!.incarnation,
        providerSession: run.providerSession, providerThread: run.providerThread };
    });
    // A provider without one running native owner makes the inventory incomplete.
    return tuples.some((t) => !t) ? undefined : tuples;
  } catch { return undefined; }
}

const project = (t: RunTuple, keys: readonly string[]) => JSON.stringify(keys.map((k) => t[k as keyof RunTuple]));

/** A complete, well-formed inventory where no two claims name one execution. */
function inventoryOf(candidates: unknown): RunTuple[] | RunRefusal {
  if (!Array.isArray(candidates)) return refuse("malformed-evidence");
  const tuples = Array.from(candidates, tupleOf);
  if (tuples.some((t) => !t)) return refuse("malformed-evidence");
  for (const keys of SAME_EXECUTION) {
    const seen = new Set((tuples as RunTuple[]).map((t) => project(t, keys)));
    if (seen.size !== tuples.length) return refuse("ambiguous-run");
  }
  return tuples as RunTuple[];
}

/** Exactly one current candidate must carry the runId; never by partial match. */
export function resolveRun(key: Uint8Array, runId: unknown, candidates: unknown): RunProof | RunRefusal {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return refuse("malformed-evidence");
  const tuples = inventoryOf(candidates);
  if (!Array.isArray(tuples)) return tuples;
  const hits = tuples.filter((t) => sameId(idOf(key, t), runId));
  return hits.length === 1 ? { ok: true, runId, tuple: hits[0]! } : refuse("unknown-run");
}

/** The launch pins and a fresh live observation of the same process must agree on every member. */
export async function proveLiveRun(key: Uint8Array, pinned: unknown, sources: RunSources): Promise<RunProof | RunRefusal> {
  const launch = tupleOf(pinned);
  if (!launch) return refuse("malformed-evidence");
  idOf(key, launch);
  const observed = await observeRuns(sources);
  if (!observed) return refuse("run-not-live");
  const tuples = inventoryOf(observed);
  if (!Array.isArray(tuples)) return tuples;
  const birth = ["bootId", "pidNamespace", "pid"];
  const live = tuples.find((t) => project(t, birth) === project(launch, birth));
  if (!live) return refuse("run-not-live");
  if (FIELDS.some((f) => live[f] !== launch[f])) return refuse("run-changed");
  return { ok: true, runId: idOf(key, launch), tuple: launch };
}

/** Resolve a runId against a fresh live inventory only. */
export async function resolveLiveRun(key: Uint8Array, runId: unknown, sources: RunSources): Promise<RunProof | RunRefusal> {
  const observed = await observeRuns(sources);
  return observed ? resolveRun(key, runId, observed) : refuse("run-not-live");
}

/** Run one wait, then re-read the sources: the result is used only if the execution is unchanged. */
export async function awaitLiveRun<T>(key: Uint8Array, proof: RunProof, wait: () => Promise<T>,
  sources: RunSources): Promise<{ readonly ok: true; readonly runId: string; readonly value: T } | RunRefusal> {
  const value = await wait();
  const again = await proveLiveRun(key, proof.tuple, sources);
  if (!again.ok) return again;
  return sameId(again.runId, proof.runId) ? { ok: true, runId: again.runId, value } : refuse("run-changed");
}
