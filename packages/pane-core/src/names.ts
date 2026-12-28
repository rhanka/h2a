/**
 * Session names: the launch grammar `<ws>-<role>[-<topic>][-<n>]`, and the display names derived for rows
 * that have no conforming name. A derived name is drawn, never written back.
 *
 * Pure and browser-safe. Tool and model are not part of a name: they stay in their own fields.
 */
import type { PaneName } from "./schema.js";

export const PANE_ROLES = ["cond", "build", "review", "archi", "ops", "assist"] as const;
export type PaneRole = (typeof PANE_ROLES)[number];
export type ParsedPaneName = Readonly<{ ws: string; role: PaneRole; topic?: string | undefined; n?: number | undefined }>;
/** Drawn before a legacy name: the row predates the grammar. */
export const LEGACY_NAME_MARKER = "≠";

const ROLE_WORDS: Readonly<Record<string, PaneRole>> = { ...Object.fromEntries(PANE_ROLES.map((role) => [role, role])), conductor: "cond", builder: "build", reviewer: "review", architect: "archi" };
const roleOf = (word: string): PaneRole | undefined => (Object.hasOwn(ROLE_WORDS, word) ? ROLE_WORDS[word] : undefined);

/** Reads a conforming name: lower case, 64 characters at most, a trailing number is `n`, what stands between is the topic. */
export function parsePaneName(name: string): ParsedPaneName | undefined {
  const match = name.length <= 64 ? /^([a-z][a-z0-9]*)-(cond|build|review|archi|ops|assist)((?:-[a-z0-9]+)*)$/.exec(name) : null;
  if (!match) return undefined;
  const rest = match[3]!.split("-").slice(1);
  const n = /^\d+$/.test(rest.at(-1) ?? "") ? Number(rest.pop()) : undefined;
  return { ws: match[1]!, role: match[2] as PaneRole, ...(rest.length > 0 ? { topic: rest.join("-") } : {}), ...(n !== undefined ? { n } : {}) };
}

/** `ws`: workspace code of the launching binding. `role`: the launch's role, when it states one. `tools`: tool and model words to leave out of a name. */
export type LaunchNameContext = Readonly<{ ws: string; role?: PaneRole | undefined; tools?: readonly string[] | undefined; resumed?: boolean | undefined }>;

/** A conforming name for a launch: `muse-cp1a`, a build under `stp`, becomes `stp-build-cp1a`. The role is the launch's, else the name's, else `assist`. */
export function suggestPaneName(name: string, context: LaunchNameContext): string {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const role = context.role ?? words.map(roleOf).find((found) => found !== undefined) ?? "assist";
  const left = [context.ws, parsePaneName(name)?.ws, ...(context.tools ?? [])];
  const topic = words.filter((word) => roleOf(word) === undefined && !left.includes(word));
  return [context.ws, role, ...topic].join("-").slice(0, 64).replace(/-+$/, "");
}

export type LaunchNameCheck = Readonly<{ ok: true } | { ok: false; reason: "nonconforming-name" | "foreign-workspace"; suggestion: string }>;

/** The launch refuses a name outside the grammar or under another workspace code, and suggests one. A resumed session keeps its name. */
export function checkLaunchName(name: string, context: LaunchNameContext): LaunchNameCheck {
  const parsed = parsePaneName(name);
  if (context.resumed || parsed?.ws === context.ws) return { ok: true };
  return { ok: false, reason: parsed ? "foreign-workspace" : "nonconforming-name", suggestion: suggestPaneName(name, context) };
}

/**
 * What a host knows of a row's name. `name`: its launch or registry name. `subagent`: its meta file.
 * `laneName`: the name its lane was registered under. `external`: mission or worktree, and the CLI's own record name with its source.
 */
export type NameEvidenceV1 = Readonly<{
  name?: string | undefined; ws?: string | undefined; role?: PaneRole | undefined; laneName?: string | undefined;
  subagent?: Readonly<{ id: string; description?: string | undefined; agentType?: string | undefined }> | undefined;
  external?: Readonly<{ mission?: string | undefined; worktree?: string | undefined; recordName?: string | undefined; nameSource?: string | undefined }> | undefined;
}>;

/** First match wins: subagent, registered lane, conforming name, legacy name with its marker, external, unknown. */
export function displayNameOf(evidence: NameEvidenceV1): PaneName {
  const derived = (...parts: (string | undefined)[]): PaneName => ({ text: parts.filter(Boolean).join(" · "), source: "derived" });
  const { name, subagent, external } = evidence;
  if (subagent) return derived("sub", subagent.description || subagent.id.slice(0, 10), subagent.agentType);
  if (evidence.laneName) return derived(evidence.laneName);
  if (name && parsePaneName(name)) return { text: name, source: "conforming" };
  const prefix = [evidence.ws, evidence.role].filter(Boolean).join("-");
  if (name) return derived(...(prefix ? [`${LEGACY_NAME_MARKER} ${prefix}`, name] : [`${LEGACY_NAME_MARKER} ${name}`]));
  if (external?.recordName && external.nameSource === "user") return derived(external.recordName);
  if (external?.mission || external?.worktree) return derived("ext", external.mission || external.worktree);
  return { text: "", source: "unknown" };
}
