/** CLI upgrade policy schema `h2a.cli-upgrade-policy.v1` (#838 W10, design 3.1). Pure: no file,
 * no process, no network, no session. The operator document is untrusted; an unusable document
 * falls back to the answer-free base, an invalid entry is ignored alone and reported (the 3.2
 * trust check is W11's business). */
export const CLI_UPGRADE_POLICY_SCHEMA = "h2a.cli-upgrade-policy.v1" as const;
export const CLI_UPGRADE_POLICY_EVENT_TYPES = Object.freeze([
  "install.available", "install.version-age", "restart.single", "restart.fleet",
  "restart.loops-undeclared", "restart.after-auto-install", "release.cli-undemonstrable",
] as const);
export type CliUpgradeEventType = (typeof CLI_UPGRADE_POLICY_EVENT_TYPES)[number];
export const CLI_UPGRADE_DECISIONS = Object.freeze(["auto", "ask", "never"] as const);
export type CliUpgradeDecision = (typeof CLI_UPGRADE_DECISIONS)[number];
export interface CliUpgradeAnswer {
  decision: CliUpgradeDecision; by: "owner"; at: string;
  questionId?: string; params?: { minAgeHours: number }; note?: string;
}
export interface CliUpgradeGrant {
  id: string; eventType: CliUpgradeEventType; scope: string; subject: string; questionId: string;
  by: "owner"; at: string; expiresAt: string;
}
export interface CliUpgradePolicyDocument {
  schema: typeof CLI_UPGRADE_POLICY_SCHEMA; recipient: string;
  default: { channel: string }; cli: Record<string, { channel: string }>;
  restart: { cooldownHours: number }; answers: Record<string, Record<string, CliUpgradeAnswer>>;
  grants: CliUpgradeGrant[];
}
/** One entry the reader had to ignore, named by its path in the operator document. */
export interface CliUpgradePolicyIssue { path: string; reason: string }
export interface CliUpgradePolicyRead {
  policy: CliUpgradePolicyDocument; source: "file" | "base"; ignored: readonly CliUpgradePolicyIssue[];
}
export const CLI_UPGRADE_POLICY_COOLDOWN_HOURS = 6;
const MAX_NOTE_LENGTH = 200;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KNOWN_TYPES: ReadonlySet<string> = new Set(CLI_UPGRADE_POLICY_EVENT_TYPES);
/** The base h2a ships: no answer, so with no operator file every type is asked first. */
const baseDocument = (): CliUpgradePolicyDocument => ({
  schema: CLI_UPGRADE_POLICY_SCHEMA, recipient: "swarm", default: { channel: "installed" }, cli: Object.create(null),
  restart: { cooldownHours: CLI_UPGRADE_POLICY_COOLDOWN_HOURS }, answers: Object.create(null), grants: [],
});
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}
export const CLI_UPGRADE_POLICY_BASE: Readonly<CliUpgradePolicyDocument> = deepFreeze(baseDocument());
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isName = (v: unknown): v is string => typeof v === "string" && NAME_RE.test(v);
const isIso = (v: unknown): v is string => typeof v === "string" && ISO_RE.test(v) && Number.isFinite(Date.parse(v));
const isHours = (v: unknown, min: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min;
const isCooldown = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
/** Scope of a rule or a grant: a CLI name, or `*`; `restart.fleet` is `*` only (1.2). */
const scopeAccepts = (type: CliUpgradeEventType, scope: string): boolean => type === "restart.fleet" ? scope === "*" : isName(scope) || scope === "*";
/** One answer, or the reason it is ignored. `never` is refused on install.version-age (3.1). */
function answerOrReason(value: unknown, type: CliUpgradeEventType): CliUpgradeAnswer | string {
  if (!isRecord(value)) return "answer must be an object";
  const { decision, by, at, questionId, params, note } = value;
  if (typeof decision !== "string" || !(CLI_UPGRADE_DECISIONS as readonly string[]).includes(decision)) return `decision must be one of ${CLI_UPGRADE_DECISIONS.join(", ")}`;
  if (decision === "never" && type === "install.version-age") return `never is refused on ${type}`;
  if (by !== "owner") return 'by must be "owner": swarm transcribes, it never answers';
  if (!isIso(at)) return "at must be an ISO 8601 date-time";
  if (questionId !== undefined && !isName(questionId)) return "questionId must be a non-empty string";
  if (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE_LENGTH)) return `note must be a string of at most ${MAX_NOTE_LENGTH} characters`;
  if (params !== undefined && !isRecord(params)) return "params must be an object";
  const minAgeHours = isRecord(params) ? params.minAgeHours : undefined;
  if (minAgeHours !== undefined && !isHours(minAgeHours, 0)) return "params.minAgeHours must be a finite number >= 0";
  if (type === "install.version-age" && decision === "auto" && minAgeHours === undefined) return `${type} with auto requires params.minAgeHours`;
  const answer: CliUpgradeAnswer = { decision: decision as CliUpgradeDecision, by: "owner", at };
  if (questionId !== undefined) answer.questionId = questionId as string;
  if (minAgeHours !== undefined) answer.params = { minAgeHours: minAgeHours as number };
  if (note !== undefined) answer.note = note as string;
  return answer;
}
/** One grant, or the reason it is ignored. Ids are unique in the document; expiry is later than `at`. */
function grantOrReason(value: unknown, seen: Set<string>): CliUpgradeGrant | string {
  if (!isRecord(value)) return "grant must be an object";
  const { id, eventType, scope, subject, questionId, by, at, expiresAt } = value;
  if (!isName(id)) return "grant id must be a non-empty string";
  if (seen.has(id)) return `duplicate grant id: ${id}`;
  if (typeof eventType !== "string" || !KNOWN_TYPES.has(eventType)) return "unknown event type";
  if (typeof scope !== "string" || !scopeAccepts(eventType as CliUpgradeEventType, scope)) return "scope must be a CLI name, or * for restart.fleet";
  if (!isName(subject)) return "subject must be an exact session name or version";
  if (!isName(questionId)) return "questionId must be a non-empty string";
  if (by !== "owner") return 'by must be "owner"';
  if (!isIso(at)) return "at must be an ISO 8601 date-time";
  if (!isIso(expiresAt)) return "expiresAt must be an ISO 8601 date-time";
  if (Date.parse(expiresAt) <= Date.parse(at)) return "expiresAt must be later than at";
  seen.add(id);
  return { id, eventType: eventType as CliUpgradeEventType, scope, subject, questionId, by: "owner", at, expiresAt };
}
const baseRead = (ignored: readonly CliUpgradePolicyIssue[]): CliUpgradePolicyRead => ({ policy: baseDocument(), source: "base", ignored });
/** Merge a parsed document over the base. Unknown top-level fields are ignored, for forward
 * compatibility; every other unusable part is dropped alone and listed by its path. */
export function mergeCliUpgradePolicyDocument(input: unknown): CliUpgradePolicyRead {
  if (!isRecord(input)) return baseRead([{ path: "document", reason: "policy must be a plain object" }]);
  if (input.schema !== CLI_UPGRADE_POLICY_SCHEMA) return baseRead([{ path: "schema", reason: `unsupported schema (expected ${CLI_UPGRADE_POLICY_SCHEMA})` }]);
  const policy = baseDocument();
  const ignored: CliUpgradePolicyIssue[] = [];
  const drop = (path: string, reason: string): void => { ignored.push({ path, reason }); };
  if (isName(input.recipient)) policy.recipient = input.recipient;
  else drop("recipient", "recipient must be a session name");
  if (isRecord(input.default) && isName(input.default.channel)) policy.default.channel = input.default.channel;
  else drop("default.channel", "channel must be \"installed\" or a channel name");
  if (!isRecord(input.cli)) drop("cli", "cli must be an object of per-CLI channels");
  else for (const [cli, entry] of Object.entries(input.cli)) {
    if (isName(cli) && isRecord(entry) && isName(entry.channel)) policy.cli[cli] = { channel: entry.channel };
    else drop(`cli.${cli}`, "each CLI entry must be an object with a channel name");
  }
  const cooldown = isRecord(input.restart) ? input.restart.cooldownHours : undefined;
  if (isCooldown(cooldown)) policy.restart.cooldownHours = cooldown;
  else drop("restart.cooldownHours", `cooldownHours must be a finite number > 0; ${CLI_UPGRADE_POLICY_COOLDOWN_HOURS} applies`);
  const answers = isRecord(input.answers) ? input.answers : undefined;
  if (input.answers !== undefined && answers === undefined) drop("answers", "answers must be an object of event types");
  for (const [type, scopes] of Object.entries(answers ?? {})) {
    if (!KNOWN_TYPES.has(type) || !isRecord(scopes)) { drop(`answers.${type}`, `unknown event type: ${type}`); continue; }
    for (const [scope, value] of Object.entries(scopes)) {
      const answer = scopeAccepts(type as CliUpgradeEventType, scope) ? answerOrReason(value, type as CliUpgradeEventType) : "scope must be a CLI name, or * for restart.fleet";
      if (typeof answer === "string") drop(`answers.${type}.${scope}`, answer);
      else (policy.answers[type] ??= Object.create(null))[scope] = answer;
    }
  }
  const grants = Array.isArray(input.grants) ? input.grants : [];
  if (input.grants !== undefined && !Array.isArray(input.grants)) drop("grants", "grants must be an array");
  const seen = new Set<string>();
  grants.forEach((value, index) => {
    const grant = grantOrReason(value, seen);
    if (typeof grant === "string") drop(`grants[${index}]`, grant);
    else policy.grants.push(grant);
  });
  return { policy, source: "file", ignored };
}
/** Read the operator file's text: absent gives the base, a file that is not JSON gives the base too. */
export function parseCliUpgradePolicy(text: unknown): CliUpgradePolicyRead {
  if (text === undefined || text === null) return baseRead([]);
  if (typeof text !== "string") return mergeCliUpgradePolicyDocument(text);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return baseRead([{ path: "file", reason: "policy file is not valid JSON" }]); }
  return mergeCliUpgradePolicyDocument(parsed);
}
