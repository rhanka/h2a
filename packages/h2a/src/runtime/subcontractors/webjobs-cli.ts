/**
 * The `h2a subcontractor webjob` seam: five verbs behind one enrolled signature
 * (QA-4 inc 6, r3 §1.2, r4 §2.2/§3.2, CLI contract).
 *
 * Every call arrives as a `WebjobSignedRequestV1` and is verified against a
 * `publicKeyPem` the instance has ENROLLED before any verb runs. The single
 * review found a forgery P0 here, so the door is one function, `authorize`, and
 * no verb reaches the writer without it. Diagnostics are static codes and never
 * echo a rejected value (r2 §2.3 zero-echo rule). The flag surface lives in
 * `webjobs-cli-verbs.ts` so the door stays readable on its own.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Stats } from "node:fs";

import { deriveWebjobSigner, enrolledKeyIds, signWebjobRequest, verifyWebjobRequest } from
  "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
import type { WebjobSignedRequestV1 } from "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
import { readProcessIdentity, sweepExpiredWebjobs } from "@sentropic/h2a-runtime/subcontractors/webjobs-proc";
import { commitWebjob, foldWebjobs } from "@sentropic/h2a-runtime/subcontractors/webjobs";
import type { ExternalJobRecord, ProcessIdentity } from "@sentropic/h2a-runtime/subcontractors/webjobs";

import { createLocalStore } from "../local-files/store.js";
import { localStorePaths } from "../local-files/paths.js";
import { readGrants, subcontractorPaths } from "./grants.js";
import { Refusal, mutationFor, parseVerb, primitiveArgs } from "./webjobs-cli-verbs.js";

export interface WebjobCliDeps {
  env: NodeJS.ProcessEnv; nowMs: number;
  /** The kernel boot id, or `undefined` on a host without procfs (r2 §5.1.3). */
  bootId: string | undefined;
  /** The live session key pair, or `undefined` when no session signs this call (`77`). */
  resolveSigner: () => { instance: string; privateKeyPem: string } | undefined;
  /** Test seam: inject the envelope a caller would have produced. */
  resolveSigned?: () => WebjobSignedRequestV1;
  /** Test seam: the stdin a guarded call must find at EOF. Absent means "not a pipe". */
  stdin?: { read: () => Buffer | null } | undefined;
  /** The liveness probe the fold and the writer share (increment 7). */
  isAlive?: (proc: ProcessIdentity) => boolean;
  /** Resolve the top-level pid to its immutable identity (increment 7 supersedes the default). */
  procIdentity?: (pid: number) => ProcessIdentity | undefined;
  /** The UID the enrollment files must belong to; the process's own unless a test says otherwise. */
  ownerUid?: () => number;
}

interface Streams {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

/**
 * The immutable 3-tuple `(bootId, pid, pidStartTime)` a registration captures
 * (r2 §0.3), read through the increment 7 `/proc` reader. An unreadable pid, a
 * host that cannot name its boot, or one running under a different boot than the
 * caller's has no identity here.
 */
export function procIdentityOf(bootId: string | undefined, pid: number): ProcessIdentity | undefined {
  if (bootId === undefined) return undefined;
  const live = readProcessIdentity(pid);
  return live === undefined || live.bootId !== bootId ? undefined : { bootId, pid, pidStartTime: live.pidStartTime };
}

/**
 * The stdin EOF guard (r2 §2.3): a call that inherits a pipe is refused before
 * any verb runs, so a caller's prompt text can never ride into a web-job
 * argument. An absent stdin (an embedded call) is not a pipe and passes.
 */
function requireEofStdin(stdin: WebjobCliDeps["stdin"]): void {
  if (stdin !== undefined && stdin.read() !== null) throw new Refusal(64, "stdin is not at EOF");
}

/**
 * QA-3 §3 same-UID gate: enrolment is only proof of ownership if nobody else
 * could have written it. The registry the door reads must belong to this uid and
 * be closed to group and world, because the store creates it `0775`/`0664` and
 * any other account could then append a key that reads as "enrolled" for an
 * instance that is not the caller's.
 */
function requireOwnedRegistry(root: string, ownerUid: () => number): void {
  const uid = ownerUid();
  const registry = localStorePaths(root).registry;
  for (const path of [registry, join(registry, "instances.jsonl"), join(registry, "keys.jsonl")]) {
    let info: Stats | undefined;
    try { info = lstatSync(path, { throwIfNoEntry: false }); } catch { throw new Refusal(65, "the enrollment registry is unreadable"); }
    /* An absent file carries no enrollment, so it can smuggle none. */
    if (info === undefined) continue;
    if (info.uid !== uid || (info.mode & 0o077) !== 0) throw new Refusal(77, "the enrollment registry is not this uid's own");
  }
}

/**
 * The one door. `payload.root` must be this root, `(agentUuid, keyId)` must name
 * a key ENROLLED for `payload.instance`, and the signature must verify against
 * that enrolled key. A missing session, a mismatched root, an unenrolled pair, a
 * rewritten payload and a forged signature all answer `77`: they are one
 * refusal by construction, not four paths to keep in sync.
 */
function authorize(root: string, request: WebjobSignedRequestV1, enrolled: readonly string[]) {
  const { payload } = request;
  if (payload.root !== root) throw new Refusal(77, "the signature does not bind this root");
  const match = enrolled.map(pem => ({ pem, signer: deriveWebjobSigner(pem) }))
    .find(entry => entry.signer.agentUuid === payload.agentUuid && entry.signer.keyId === payload.keyId);
  if (match === undefined) throw new Refusal(77, "no enrolled key matches this identity");
  if (!verifyWebjobRequest(request, match.pem)) throw new Refusal(77, "the signature does not verify");
  return { agentUuid: payload.agentUuid, keyId: payload.keyId, instance: payload.instance };
}

/** `ExternalJobListResponseV1`: `conductorName` is resolved at read time from enrolment. */
function listBody(root: string, deps: WebjobCliDeps, values: Record<string, unknown>) {
  const folded = foldWebjobs(root, { nowMs: deps.nowMs, bootId: deps.bootId,
    ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }) });
  const store = createLocalStore({ root, initialize: false });
  const names = new Map<string, string>();
  for (const registered of store.listInstances()) {
    for (const pem of store.listInstanceKeys(registered.instance)) {
      names.set(deriveWebjobSigner(pem).agentUuid, registered.instance);
    }
  }
  const row = (record: ExternalJobRecord) => ({ jobId: record.jobId, source: record.source,
    conductorUuid: record.conductorUuid, conductorName: names.get(record.conductorUuid) ?? null,
    reporterUuid: record.reporterUuid, queue: record.queue ?? null, model: record.model, label: record.label,
    order: record.order ?? null, state: record.state, staleReason: record.staleReason ?? null,
    exitCode: record.exitCode ?? null, enqueuedAt: record.enqueuedAt, startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null, effectiveEndAt: record.effectiveEndAt ?? null, durationMs: record.durationMs });
  /* `--conductor-uuid` and `--active` are query filters, never an isolation boundary (r2 §0). */
  const conductorUuid = values["conductor-uuid"];
  const jobs = [...folded.records.values()]
    .filter(record => (values.active !== true || record.state === "queued" || record.state === "running") &&
      (conductorUuid === undefined || record.conductorUuid === conductorUuid)).map(row);
  return { ok: true, v: 1, generatedAt: new Date(deps.nowMs).toISOString(), jobs };
}

/** One verb, under the enrolled door. Returns the exit code and writes one JSON line. */
function dispatch(root: string, argv: readonly string[], streams: Streams, deps: WebjobCliDeps): number {
  requireEofStdin(deps.stdin);
  const { verb, values } = parseVerb(argv);
  const session = deps.resolveSigner();
  if (session === undefined) throw new Refusal(77, "no live session signs this call");
  /* The enrollment is only evidence if this uid owns it (QA-3 §3). */
  requireOwnedRegistry(root, deps.ownerUid ?? (() => process.getuid?.() ?? -1));
  const store = createLocalStore({ root, initialize: false });
  const enrolled = store.listInstanceKeys(session.instance);
  if (enrolled.length === 0) throw new Refusal(77, "this instance has no enrolled key");
  const request = deps.resolveSigned?.() ?? signWebjobRequest({ root, subverb: verb, instance: session.instance,
    signer: deriveWebjobSigner(session.privateKeyPem), args: primitiveArgs(values) });
  const identity = authorize(root, request, enrolled);
  if (verb === "list") { streams.stdout.write(`${JSON.stringify(listBody(root, deps, values))}\n`); return 0; }
  /* r3 §3.3 sweep, only behind the door and only for a mutation: an unauthenticated
     caller must never be able to grave another instance's jobs stale, and a pure
     read must never write (r2 §5.1.3). */
  sweepExpiredWebjobs(root, { nowMs: deps.nowMs, bootId: deps.bootId,
    ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }) });
  /* A registration must name the boot it lives in; a host that cannot say is `65`. */
  if (deps.bootId === undefined) throw new Refusal(65, "no readable boot id");
  const bootId = deps.bootId;
  const pid = values.pid === undefined ? undefined : Number(values.pid);
  /* r3 §1.1 / r4: a pid is 1..4194304, so an out-of-range one is a `64`, not a `65`. */
  if (pid === undefined || !Number.isSafeInteger(pid) || pid < 1 || pid > 4_194_304) {
    throw new Refusal(64, "--pid is out of range");
  }
  const proc = deps.procIdentity?.(pid) ?? procIdentityOf(bootId, pid);
  if (proc === undefined) throw new Refusal(65, "the pid has no readable process identity");
  /* r3 §1.2 lock order: the grants lock is the outer one, so read it before the journal lock. */
  readGrants(subcontractorPaths(store));
  const result = commitWebjob(root, mutationFor(verb, values, identity, proc), { nowMs: deps.nowMs,
    bootId, ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }),
    keyOwner: agentUuid => enrolledKeyIds([{ instance: session.instance, publicKeys: enrolled }]).get(agentUuid) });
  if (result.code !== 0) throw new Refusal(result.code, "the writer refused the mutation");
  streams.stdout.write(`${JSON.stringify({ ok: true, v: 1, jobId: result.jobId, state: result.state,
    deduped: result.deduped ?? false })}\n`);
  return 0;
}

/** The verbs' entry point. Never throws: every refusal is an exit code. */
export async function runWebjobCli(input: { argv: readonly string[]; root: string; streams: Streams;
  deps: WebjobCliDeps }): Promise<number> {
  try {
    return dispatch(input.root, input.argv, input.streams, input.deps);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : 1;
    input.streams.stderr.write(`h2a subcontractor webjob: ${code}\n`);
    return code;
  }
}
