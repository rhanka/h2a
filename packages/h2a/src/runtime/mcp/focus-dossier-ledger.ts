import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { localStorePaths } from "../local-files/paths.js";

/** Requesting session bound to a published dossier (contract C2). Routing data, never authority. */
export interface DossierRequester {
  readonly instance: string;
  readonly h2aSessionId: string;
  readonly repoRoot: string;
  readonly trackWorkspace?: string;
}

export interface DossierReturnSpec {
  readonly requester: DossierRequester;
  /** Question codes the requester accepts as a Pages claim; denylisted classes stay native-required. */
  readonly claimOk?: readonly string[];
}

interface PublishedRelease {
  readonly federation: string;
  readonly workspaceRef: string;
  readonly artifactId: string;
  readonly releaseId?: string;
  readonly digest?: string;
}

type Node = { kind?: string; id?: string; questionId?: string; question?: string; context?: string;
  options?: { id: string; label?: string; body?: string }[] };

const CLOSE_AFTER_MS = 14 * 24 * 3_600_000;
const SAFE_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
// C0.5 proof classes: security, auth, ACL, secrets, keys/signers, trust boundaries, destructive or
// irreversible actions, external publish, billing, cross-repository contract breaks (EN + FR).
const DENYLIST = new RegExp([
  "secur", "sécur", "auth", "\\bacls?\\b", "secret", "credential", "password", "token", "jeton",
  "\\bkeys?\\b", "\\bclés?\\b", "sign(er|ing|ataire)", "trust", "confiance", "permission", "droits?\\b",
  "destruct", "irreversib", "irréversib", "delet", "supprim", "drop\\b", "--force", "publish", "publication",
  "billing", "factur", "paiement", "payment", "contract break", "rupture de contrat"
].join("|"), "i");

/** Same codes as `optionCode()` in focus-interactive/src/response-line.ts (parity-tested). */
function optionCode(index: number): string {
  let code = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) code = String.fromCharCode(65 + (n - 1) % 26) + code;
  return code;
}

/** Same codes as `decisionCodes()` in focus-interactive/src/response-line.ts (parity-tested). */
function decisionCodes(questions: readonly { id: string }[]): string[] {
  const explicit = (id: string) => /^D[1-9]\d*$/i.test(id) ? id.toUpperCase() : null;
  const reserved = new Set(questions.map(q => explicit(q.id)));
  let next = 1;
  return questions.map(q => {
    const code = explicit(q.id);
    if (code) return code;
    while (reserved.has(`D${next}`)) next++;
    return `D${next++}`;
  });
}

export function dossierLedgerPath(root: string, artifactId: string): string {
  return join(localStorePaths(root).root, "dossier-return", "ledger", `${artifactId}.json`);
}

function releaseQuestions(document: { sections?: Node[] }, claimOk: ReadonlySet<string>) {
  const sections = Array.isArray(document.sections) ? document.sections : [];
  const questions = sections.filter(s => s.kind === "question" && typeof s.id === "string") as (Node & { id: string })[];
  const codes = decisionCodes(questions);
  return questions.map((q, i) => {
    const options = sections.filter(s => s.kind === "optionSet" && s.questionId === q.id).flatMap(s => s.options ?? []);
    const text = [q.question, q.context, ...options.flatMap(o => [o.label, o.body])].filter(Boolean).join("\n");
    return {
      code: codes[i]!,
      questionId: q.id,
      trackDecisionId: null,
      proof: claimOk.has(codes[i]!) && !DENYLIST.test(text) ? "claim-ok" : "native-required",
      options: options.map((o, index) => ({ code: optionCode(index), optionId: o.id }))
    };
  });
}

/** Records a successful publish (C2). Callers invoke it only after the publish succeeded. */
export function writeDossierLedger(root: string, input: {
  readonly spec: DossierReturnSpec;
  readonly publish: PublishedRelease;
  readonly document: unknown;
  readonly nowMs: number;
}): string | undefined {
  const { spec, publish, nowMs } = input;
  if (!SAFE_ID.test(publish.artifactId) || typeof publish.releaseId !== "string") return undefined;
  const path = dossierLedgerPath(root, publish.artifactId);
  let previous: { releases?: { releaseId: string }[] } = {};
  try {
    previous = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    previous = {};
  }
  const release = {
    releaseId: publish.releaseId,
    documentDigest: publish.digest ?? null,
    publishedAt: new Date(nowMs).toISOString(),
    questions: releaseQuestions((input.document ?? {}) as { sections?: Node[] }, new Set(spec.claimOk ?? []))
  };
  const ledger = {
    v: 1,
    artifactId: publish.artifactId,
    federation: publish.federation,
    workspaceRef: publish.workspaceRef,
    requester: spec.requester,
    allowedResponders: "owner",
    currentReleaseId: publish.releaseId,
    releases: [...(previous.releases ?? []).filter(r => r.releaseId !== publish.releaseId), release],
    open: true,
    closeAfter: new Date(nowMs + CLOSE_AFTER_MS).toISOString(),
    relay: `focus:dossier-return:${createHash("sha256").update(root).digest("hex").slice(0, 12)}`
  };
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}
