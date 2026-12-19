import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { withWriterMutation } from "../handover/mutation.js";
import type { LocalStore } from "../local-files/store.js";
import { depositRelayEnvelope, type H2ASendSigner } from "../send.js";
import { dossierLedgerPath } from "./focus-dossier-ledger.js";
import { readJson, writeDurable, type PagesComment } from "./focus-dossier-poller.js";

type Question = { code: string; questionId: string; trackDecisionId: string | null; proof: string; options: { code: string; optionId: string }[] };
type Ledger = { federation: string; workspaceRef: string; relay: string; currentReleaseId: string; otherComments?: number;
  requester: { instance: string; h2aSessionId: string }; releases: { releaseId: string; questions: Question[] }[] };
type Entry = { state?: string; dedupeKey: string; comment: PagesComment; supersedes?: unknown; notice?: string; codes?: string[]; otherCommentsAt?: number };
export type RecordRequest = { trackDecisionId: string; optionId: string; outcome: "go"; label: string; envelopeId: string };

const VIA = "pages-browser-session", BODY_CAP = 8 * 1024;
const BINDINGS = ["bound", "stale-release", "unknown-release", "unknown-code", "unanswered", "archived"];
const TOP = "kind v source federation workspaceRef artifactId ledgerReleaseId requester comment decisions supersedes notice otherCommentsSinceLast dedupeKey attestation";
const COMMENT = "commentId threadId anchor threadReleaseId principal isOwner attribution via createdAt editedAt archived body";
const DECISION = "code optionCode questionId optionId trackDecisionId note binding proof";

// Copy of H-1 `parseResponseLine()` (focus-interactive is private, not an h2a dependency); parity-tested against its dist.
const ANSWER = /^(D[1-9]\d*) (?:([A-Z]+)|—)(?: — (.+?))?(?: \(commentaire : ([^()]*)\))?$/i;
const SEPARATOR = / · (?=D[1-9]\d* (?:[A-Z]+|—)(?: |$))/i;
export function parseResponseLine(text: string): { code: string; option: string | null; label: string | null; note: string | null }[] {
  const answers = [];
  for (const segment of text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).flatMap(l => l.split(SEPARATOR))) {
    const m = ANSWER.exec(segment);
    if (!m || (m[2] !== undefined && !/^[A-Z]+$/.test(m[2]))) return [];
    answers.push({ code: m[1]!.toUpperCase(), option: m[2] ?? null, label: m[3] ?? null, note: m[4] ?? null });
  }
  return answers;
}

// C7 deterministic id: one inbox file per (artifactId, commentId, editedAt), so redeliveries collapse.
export const decisionAnswerEnvelopeId = (artifactId: string, commentId: string, editedAt: string | null) =>
  `dra:${createHash("sha256").update(`${artifactId}|${commentId}|${editedAt ?? ""}`).digest("hex").slice(0, 24)}`;

/** C5: an option binds only on the ledger's current release (G1 verified); anything else carries no option. */
export function bindDecisions(ledger: Ledger, c: PagesComment) {
  const release = ledger.releases.find(r => r.releaseId === ledger.currentReleaseId);
  const knownRelease = ledger.releases.some(r => r.releaseId === c.threadReleaseId);
  return parseResponseLine(c.body).map(a => {
    const q = release?.questions.find(x => x.code === a.code);
    const opt = a.option === null ? undefined : q?.options.find(o => o.code === a.option);
    const binding = c.archived === true ? "archived"
      : c.threadReleaseId === null || c.threadReleaseId !== ledger.currentReleaseId ? (knownRelease ? "stale-release" : "unknown-release")
      : !q || (a.option !== null && !opt) ? "unknown-code" : a.option === null ? "unanswered" : "bound";
    const ref = binding === "bound" || binding === "unanswered" ? q! : undefined;
    return { code: a.code, optionCode: a.option, questionId: ref?.questionId ?? null, optionId: binding === "bound" ? opt!.optionId : null,
      trackDecisionId: ref?.trackDecisionId ?? null, note: a.note, binding, proof: ref?.proof === "claim-ok" ? "claim-ok" : "native-required" };
  });
}

function closed(value: unknown, keys: string, at: string, errors: string[], optional = ""): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return void errors.push(`${at}: not an object`);
  for (const k of Object.keys(value)) if (!`${keys} ${optional}`.split(" ").includes(k)) errors.push(`${at}.${k}: unknown field`);
  for (const k of keys.split(" ")) if (!(k in value)) errors.push(`${at}.${k}: missing`);
}

/** C7 closed schema: any unknown field (`ownerProof`, `answeredBy`, ...) or any attestation but "none" is a rejection. */
export function validateDecisionAnswerBody(body: unknown): string[] {
  const errors: string[] = [];
  closed(body, TOP, "body", errors);
  const b = (body ?? {}) as Record<string, any>;
  if (b.kind !== "decision-answer" || b.v !== 1 || b.source !== "pages" || b.attestation !== "none") errors.push("body: not a decision-answer v1 from pages with attestation none");
  if (![null, "edited", "archived", "newer-answer"].includes(b.notice)) errors.push("body.notice: invalid");
  closed(b.requester, "instance h2aSessionId", "body.requester", errors);
  closed(b.comment, COMMENT, "body.comment", errors, "bodyTruncated");
  if (b.comment?.via !== VIA) errors.push("body.comment.via: invalid");
  if (b.supersedes !== null) closed(b.supersedes, "commentId editedAt", "body.supersedes", errors);
  if (!Array.isArray(b.decisions)) errors.push("body.decisions: not an array");
  else b.decisions.forEach((d: any, i: number) => {
    closed(d, DECISION, `body.decisions[${i}]`, errors);
    if (!BINDINGS.includes(d?.binding) || !["claim-ok", "native-required"].includes(d?.proof)) errors.push(`body.decisions[${i}]: binding/proof`);
  });
  return errors;
}

/** C5 + C7: bind each `pulled` entry, sign as the ledger relay, deposit into the requester's durable inbox (dormant
 * included), then mark it `deposited` (a crash in between redelivers under the same id). Never writes Track (C0.4,
 * C9): bound `claim-ok` decisions come back as record requests for the requester's single Track writer. */
export async function deliverDossierAnswers(store: LocalStore, artifactId: string, signer: H2ASendSigner, nowMs: number) {
  const root = store.paths.root;
  const ledger = readJson<Ledger | null>(dossierLedgerPath(root, artifactId), null);
  const result = { deposited: [] as string[], recordRequests: [] as RecordRequest[] };
  if (!ledger) return result;
  if (signer.instance !== ledger.relay) throw new Error(`dossier_return_signer_not_relay: ${signer.instance}`);
  const outbox = join(root, "dossier-return", "outbox", artifactId);
  const at = new Date(nowMs).toISOString();
  const activity = (e: Entry) => e.comment.editedAt ?? e.comment.createdAt;
  const load = () => (existsSync(outbox) ? readdirSync(outbox).filter(f => f.endsWith(".json")) : [])
    .map(f => ({ path: join(outbox, f), e: readJson<Entry>(join(outbox, f), {} as Entry) })).filter(x => x.e.comment)
    .sort((x, y) => activity(x.e).localeCompare(activity(y.e)));
  for (const item of load().filter(x => x.e.state === "pulled")) {
    const { e } = item, c = e.comment, decisions = bindDecisions(ledger, c), entries = load();
    // C6.1: only `bound` codes take part in cross-comment supersede (notice "newer-answer").
    const codes = decisions.filter(d => d.binding === "bound").map(d => d.code);
    const older = e.supersedes ? undefined : entries.filter(x => x.e.state === "deposited" && x.e.comment.commentId !== c.commentId
      && activity(x.e) <= activity(e) && (x.e.codes ?? []).some(k => codes.includes(k))).at(-1);
    let body = Buffer.from(c.body, "utf8").subarray(0, BODY_CAP).toString("utf8");
    while (Buffer.byteLength(body, "utf8") > BODY_CAP) body = body.slice(0, -1);
    const envelopeBody = {
      kind: "decision-answer" as const, v: 1 as const, source: "pages", federation: ledger.federation, workspaceRef: ledger.workspaceRef,
      artifactId, ledgerReleaseId: ledger.currentReleaseId, requester: { instance: ledger.requester.instance, h2aSessionId: ledger.requester.h2aSessionId },
      comment: { commentId: c.commentId, threadId: c.threadId, anchor: c.anchor, threadReleaseId: c.threadReleaseId, principal: c.principal,
        isOwner: c.isOwner, attribution: c.attribution ?? {}, via: VIA, createdAt: c.createdAt, editedAt: c.editedAt,
        archived: c.archived === true, body, ...(body !== c.body ? { bodyTruncated: true } : {}) },
      decisions, supersedes: e.supersedes ?? (older ? { commentId: older.e.comment.commentId, editedAt: older.e.comment.editedAt } : null),
      notice: e.notice ?? (older ? "newer-answer" : null),
      otherCommentsSinceLast: Math.max(0, (ledger.otherComments ?? 0) - Math.max(0, ...entries.map(x => x.e.otherCommentsAt ?? 0))),
      dedupeKey: e.dedupeKey, attestation: "none"
    };
    const errors = validateDecisionAnswerBody(envelopeBody), id = decisionAnswerEnvelopeId(artifactId, c.commentId, c.editedAt);
    if (errors.length) throw new Error(`dossier_return_schema: ${errors.join("; ")}`);
    await depositRelayEnvelope({ store, signer, to: ledger.requester.instance, id, body: envelopeBody, createdAt: at });
    const recordRequests = decisions.filter(d => d.binding === "bound" && d.proof === "claim-ok" && d.trackDecisionId)
      .map(d => ({ trackDecisionId: d.trackDecisionId!, optionId: d.optionId!, outcome: "go" as const, label: `pages-claim ${e.dedupeKey}`, envelopeId: id }));
    withWriterMutation(root, "dossier-return", () => {
      writeDurable(item.path, { ...e, state: "deposited", depositedAt: at, envelopeId: id, codes, otherCommentsAt: ledger.otherComments ?? 0, recordRequests });
      if (older) writeDurable(older.path, { ...older.e, state: "superseded", supersededAt: at });
    });
    result.deposited.push(id); result.recordRequests.push(...recordRequests);
  }
  return result;
}
