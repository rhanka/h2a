// Remote V6 increment 15 · Run proof (DESIGN §3 Q, local half).
// One live launch, process birth, native sid/generation/incarnation and the
// provider session/thread form one execution tuple. A local secret keys it
// into a stable, opaque runId. Title, path or sid alone never names a run:
// a tuple carrying any other key is refused. Callers recheck after every wait.
// Pure: the trusted local adapter (provider-evidence, native inventory)
// supplies the observations. Site pairing (Q) is a later increment.
import { createHmac, timingSafeEqual } from "node:crypto";

const TEXT = ["launchId", "bootId", "pidNamespace", "sid", "generation", "incarnation", "providerSession", "providerThread"] as const;
const INT = ["pid", "startTime"] as const;
const FIELDS = [...TEXT, ...INT].sort();

export type RunTuple = { readonly [K in typeof TEXT[number]]: string } & { readonly [K in typeof INT[number]]: number };
export type RunRefusal = {
  readonly ok: false;
  readonly reason: "malformed-evidence" | "run-not-live" | "run-changed" | "unknown-run" | "ambiguous-run";
};
export type RunProof = { readonly ok: true; readonly runId: string; readonly tuple: RunTuple };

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

const sameId = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The launch pins and an independent live observation must name one execution. */
export function proveRun(key: Uint8Array, pinned: unknown, observed: unknown): RunProof | RunRefusal {
  const launch = tupleOf(pinned);
  if (!launch) return refuse("malformed-evidence");
  if (observed === undefined) return refuse("run-not-live");
  const live = tupleOf(observed);
  if (!live) return refuse("malformed-evidence");
  if (FIELDS.some((f) => live[f] !== launch[f])) return refuse("run-changed");
  return { ok: true, runId: idOf(key, launch), tuple: launch };
}

/** After a wait: the fresh observation must still be the proven execution. */
export function recheckRun(key: Uint8Array, proof: RunProof, observed: unknown): RunProof | RunRefusal {
  const again = proveRun(key, proof.tuple, observed);
  if (!again.ok) return again;
  return sameId(again.runId, proof.runId) ? again : refuse("run-changed");
}

/** Exactly one current candidate must carry the runId; never by partial match. */
export function resolveRun(key: Uint8Array, runId: string, candidates: readonly unknown[]): RunProof | RunRefusal {
  const tuples = candidates.map(tupleOf);
  if (tuples.some((t) => !t)) return refuse("malformed-evidence");
  const hits = (tuples as RunTuple[]).filter((t) => sameId(idOf(key, t), runId));
  if (hits.length > 1) return refuse("ambiguous-run");
  return hits.length === 1 ? { ok: true, runId, tuple: hits[0]! } : refuse("unknown-run");
}

/** Run one wait, then recheck the execution before the result is used. */
export async function awaitRun<T>(key: Uint8Array, proof: RunProof, wait: () => Promise<T>,
  observe: () => unknown): Promise<{ readonly ok: true; readonly runId: string; readonly value: T } | RunRefusal> {
  const value = await wait();
  const again = recheckRun(key, proof, observe());
  return again.ok ? { ok: true, runId: again.runId, value } : again;
}
