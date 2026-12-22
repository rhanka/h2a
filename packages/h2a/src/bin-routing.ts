// Parité ② : `h2a` = LE driver global. Tout premier-mot qui n'est PAS un verbe
// h2a-NATIF est un verbe du runtime lourd et part en LAZY vers
// `@sentropic/h2a-runtime` (dispatchRuntime). Double-consensus unanime (opus-4-8 +
// codex xhigh, 2026-07-03) : FALLBACK, pas allowlist (l'allowlist plafonne + dérive).
//
// La RÈGLE D'OR est préservée : le fallback route toujours vers `dispatchRuntime()`,
// dont l'import dynamique à spécifieur-string reste la seule frontière runtime.

import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { H2A_CLI_VERB_CONTRACTS } from "./cli-contract.js";
// R3 P1: light routing — bin.ts statically imports this module before
// deciding whether the heavy `./cli.js` monolith is needed at all, so this
// module must NOT import `./cli.js` (7884 lines). The facade list below
// duplicates the canonical `TRACK_FACADE_VERBS` in `cli.js`; the
// `anti-drift: façade track ⊆ verbes natifs` test pins them in sync.
const TRACK_FACADE_VERBS: ReadonlySet<string> = new Set<string>([
  "decision", "demand", "report", "accept", "blocker", "item", "query",
  "consolidate", "priority", "branch", "focus", "ingest", "restructure", "snapshot",
]);

// Verbes gérés DIRECTEMENT dans bin.ts (branches async). Ils sont tous déjà des
// premiers-mots du contrat, mais on les liste pour que le routage ne dépende
// jamais de cette coïncidence. Exception documentée : `__operator-break` est
// le plumbing caché des verbes operator du runtime (`identity unlock` /
// `lock break`) — natif mais volontairement hors contrat et hors aide, pour
// que le runtime ne nomme jamais ce package.
const BIN_HARD_NATIVE_FIRST_WORDS: readonly string[] = [
  "mcp-serve",
  "mcp-central-serve",
  "mcp-central-connect",
  "central",
  "track-mcp",
  "remote",
  "drive",
  "drumbeat",
  "sysml",
  "keepalive",
  "loop",
  "__operator-break"
];

/**
 * Premiers-mots de tous les verbes h2a-NATIFS : le contrat CLI gelé (DEC-034,
 * source unique) + les routes bin.ts + les alias d'aide. Tout ce qui n'est PAS
 * ici est un verbe runtime lourd → fallback `dispatchRuntime()`.
 */
export const H2A_NATIVE_VERBS: ReadonlySet<string> = new Set<string>([
  ...H2A_CLI_VERB_CONTRACTS.map((c) => c.verb.split(" ")[0]),
  ...BIN_HARD_NATIVE_FIRST_WORDS,
  // Façade track : verbes délégués à la CLI `track` par runCli (hors contrat
  // figé, mais bien h2a-natifs — ne PAS router vers le runtime).
  ...TRACK_FACADE_VERBS,
  "--help",
  "-h",
  "help"
]);

/**
 * `true` si `argv[0]` doit être délégué au runtime lourd. Les
 * verbes h2a-natifs (dont les collisions status/connect/conductor-launch) sont
 * exclus PAR CONSTRUCTION — le contrat gelé reste intact.
 */
export function shouldDispatchRuntime(argv: readonly string[]): boolean {
  const first = argv[0];
  return first !== undefined && !H2A_NATIVE_VERBS.has(first);
}

// ---------------------------------------------------------------------------
// ARCH.md §1 L3.2 / STUDY.md:598 (amendement DEC-034 pour `h2a` nu interactif) :
//
// `h2a` sans argument ouvre le panneau du poste (`restore`) UNIQUEMENT dans un
// terminal TTY interactif appartenant à l'owner (`stdin.isTTY && stdout.isTTY`,
// preuves agent P1..P4 toutes à 0, hors `h2a-shell`, hors mode démon/interne).
// Les appels agent, `h2a-shell`, pipes/scripts non-TTY et l'API bibliothèque
// `runCli([])` conservent l'aide DEC-034 inchangée.
// ---------------------------------------------------------------------------

const P2_CLOSED_HOST_CLIS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "codex-linux-sandbox",
  "gemini",
  "agy",
  "antigravity",
  "vibe",
  "mistral-vibe",
  "opencode",
  "hermes",
  "muse",
  "muse-code",
]);

const P2_INTERPRETER_RE = /^(?:node|bun|deno|python\d*(?:\.\d+)*)$/i;

/** P4 agent env markers (`DESIGN-r18.md:254`; `H2A_SESSION_TOKEN` intentionally excluded). */
const P4_AGENT_ENV_KEYS: readonly string[] = [
  "H2A_SESSION_CLASS",
  "H2A_SESSION_REF",
  "H2A_SESSION_PROOF_PATH",
  "H2A_NATIVE_PTY_SESSION",
  "REMOTE_JOB_ID",
  "H2A_JOB_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
];

/** Non-owner shell / daemon / internal mode env markers. */
const NON_OWNER_MODE_ENV_KEYS: readonly string[] = [
  "H2A_SHELL",
  "H2A_DAEMON",
  "H2A_DAEMON_MODE",
  "H2A_INTERNAL",
  "H2A_STATION_WINDOW",
  "H2A_MCP_READY_FILE",
  "H2A_MCP_READY_NONCE",
  "H2A_HEADLESS_TARGET",
  "H2A_AGENT_SESSION_ID",
];

const P3_AGENT_CGROUP_RE = /(?:^|\/)(?:h2a-session-[^/\n]+\.scope|h2a-lane-[^/\n]+\.scope|h2a-agents\.slice)(?:$|\/|\s)/;

export interface ProcLineageFrame {
  readonly pid: number;
  readonly ppid: number;
  readonly startTime?: number;
  readonly exe?: string;
  readonly argv?: readonly string[];
}

export interface InteractiveOwnerContext {
  readonly stdinIsTTY?: boolean;
  readonly stdoutIsTTY?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cgroupText?: string;
  readonly procChain?: readonly ProcLineageFrame[];
  readonly bootId?: string;
  readonly sessionFiches?: readonly {
    readonly leaderPid?: number;
    readonly leaderStartTime?: number;
    readonly cliPid?: number;
    readonly bootId?: string;
  }[];
}

export type InteractiveOwnerVerdict =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

function readProcStatFrame(pid: number): { ppid: number; startTime: number } | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
    // After `comm)`: [0]=state, [1]=ppid, ..., [19]=starttime
    const ppid = Number(fields[1]);
    const startTime = Number(fields[19]);
    if (!Number.isInteger(ppid) || ppid < 0 || !Number.isFinite(startTime)) return undefined;
    return { ppid, startTime };
  } catch {
    return undefined;
  }
}

function readLocalProcChain(startPid = process.pid, maxHops = 64): ProcLineageFrame[] {
  const chain: ProcLineageFrame[] = [];
  const seen = new Set<number>();
  let pid = startPid;
  for (let hop = 0; hop < maxHops && pid > 0 && !seen.has(pid); hop += 1) {
    seen.add(pid);
    const stat = readProcStatFrame(pid);
    if (!stat) break;
    let exe: string | undefined;
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      exe = undefined;
    }
    let argv: readonly string[] | undefined;
    try {
      const cmdRaw = readFileSync(`/proc/${pid}/cmdline`);
      if (cmdRaw.length > 0) {
        const parts = cmdRaw.toString("utf8").split("\0");
        if (parts[parts.length - 1] === "") parts.pop();
        argv = parts;
      }
    } catch {
      argv = undefined;
    }
    chain.push({
      pid,
      ppid: stat.ppid,
      startTime: stat.startTime,
      ...(exe !== undefined ? { exe } : {}),
      ...(argv !== undefined ? { argv } : {}),
    });
    if (stat.ppid <= 0 || stat.ppid === pid) break;
    pid = stat.ppid;
  }
  return chain;
}

function matchesP2HostCli(frame: ProcLineageFrame): string | undefined {
  const exeBase = frame.exe ? basename(frame.exe).toLowerCase() : "";
  if (exeBase && P2_CLOSED_HOST_CLIS.has(exeBase)) return exeBase;
  const argv0 = frame.argv?.[0];
  const argv0Base = argv0 ? basename(argv0).toLowerCase() : "";
  if (argv0Base && P2_CLOSED_HOST_CLIS.has(argv0Base)) return argv0Base;
  if (P2_INTERPRETER_RE.test(exeBase) || P2_INTERPRETER_RE.test(argv0Base)) {
    const argv1 = frame.argv?.[1];
    if (argv1) {
      const stripped = basename(argv1).replace(/\.(?:js|mjs|cjs|ts)$/i, "").toLowerCase();
      if (P2_CLOSED_HOST_CLIS.has(stripped)) return stripped;
    }
  }
  return undefined;
}

function readLocalSessionFiches(env: Readonly<Record<string, string | undefined>>): readonly {
  readonly leaderPid?: number;
  readonly leaderStartTime?: number;
  readonly cliPid?: number;
  readonly bootId?: string;
}[] {
  const runtimeBase = env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeBase) return [];
  const sessionsDir = join(runtimeBase, "h2a", "sessions");
  if (!existsSync(sessionsDir)) return [];
  const out: Array<{
    leaderPid?: number;
    leaderStartTime?: number;
    cliPid?: number;
    bootId?: string;
  }> = [];
  try {
    for (const file of readdirSync(sessionsDir)) {
      if (!file.endsWith(".json") || file.endsWith(".sidecar.json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as Record<string, unknown>;
        out.push({
          ...(typeof parsed.leaderPid === "number" ? { leaderPid: parsed.leaderPid } : {}),
          ...(typeof parsed.leaderStartTime === "number" ? { leaderStartTime: parsed.leaderStartTime } : {}),
          ...(typeof parsed.cliPid === "number" ? { cliPid: parsed.cliPid } : {}),
          ...(typeof parsed.bootId === "string" ? { bootId: parsed.bootId } : {}),
        });
      } catch {
        // Unreadable fiche ignored here (only P1 match check).
      }
    }
  } catch {
    return [];
  }
  return out;
}

/**
 * Local owner-context guard for bare `h2a` (`ARCH.md §1 L3.2`, `STUDY.md:598`).
 * Pure local reads (< 2 ms, zero network, zero subprocess spawns).
 * Requires TTY stdin+stdout, zero P1..P4 agent proofs, and outside `h2a-shell` /
 * daemon / internal modes.
 */
export function evaluateInteractiveOwnerBareContext(
  ctx: InteractiveOwnerContext = {},
): InteractiveOwnerVerdict {
  const stdinIsTTY = ctx.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = ctx.stdoutIsTTY ?? process.stdout.isTTY === true;
  if (!stdinIsTTY || !stdoutIsTTY) {
    return { allowed: false, reason: "non-tty" };
  }

  const env = ctx.env ?? process.env;
  if (env.H2A_NATIVE_TERMINAL === "1") {
    return { allowed: false, reason: "h2a-shell" };
  }
  for (const key of NON_OWNER_MODE_ENV_KEYS) {
    if (env[key]?.trim()) {
      return { allowed: false, reason: `mode-env:${key}` };
    }
  }
  // P4: agent environment markers (`H2A_SESSION_TOKEN` excluded per DESIGN-r18.md:254).
  for (const key of P4_AGENT_ENV_KEYS) {
    if (env[key]?.trim()) {
      return { allowed: false, reason: `p4:${key}` };
    }
  }

  // P3: cgroup containment inside `h2a-session-*.scope`, `h2a-lane-*.scope`, or `h2a-agents.slice`.
  let cgroupText = ctx.cgroupText;
  if (cgroupText === undefined && process.platform === "linux") {
    try {
      cgroupText = readFileSync("/proc/self/cgroup", "utf8");
    } catch {
      cgroupText = "";
    }
  }
  if (cgroupText && P3_AGENT_CGROUP_RE.test(cgroupText)) {
    return { allowed: false, reason: "p3:cgroup" };
  }

  // P2 + P1: `/proc` ancestor chain (<= 64 hops, zero subprocess spawns).
  const chain = ctx.procChain ?? (process.platform === "linux" ? readLocalProcChain() : []);
  // Skip self (index 0) when checking P2 ancestor CLIs, check ancestors [1..].
  for (let i = 1; i < chain.length; i += 1) {
    const hostCli = matchesP2HostCli(chain[i]!);
    if (hostCli !== undefined) {
      return { allowed: false, reason: `p2:${hostCli}` };
    }
  }

  // P1: active session fiche matching an ancestor in `/proc` lineage.
  const fiches = ctx.sessionFiches ?? (process.platform === "linux" ? readLocalSessionFiches(env) : []);
  if (fiches.length > 0 && chain.length > 0) {
    let bootId = ctx.bootId;
    if (bootId === undefined && process.platform === "linux") {
      try {
        bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      } catch {
        bootId = undefined;
      }
    }
    for (const fiche of fiches) {
      if (fiche.bootId && bootId && fiche.bootId !== bootId) continue;
      for (const frame of chain) {
        if (
          fiche.leaderPid !== undefined &&
          frame.pid === fiche.leaderPid &&
          (fiche.leaderStartTime === undefined ||
            frame.startTime === undefined ||
            fiche.leaderStartTime === frame.startTime)
        ) {
          return { allowed: false, reason: "p1:fiche-leader" };
        }
        if (fiche.cliPid !== undefined && frame.pid === fiche.cliPid) {
          return { allowed: false, reason: "p1:fiche-cli" };
        }
      }
    }
  }

  return { allowed: true };
}

/**
 * Arguments forwarded when bare `h2a` opens the interactive owner pane.
 *
 * L5 prudent reading: bare `h2a` stays in safe consultation mode
 * (`restore --lazy`): zero automatic launches at startup, pinned rows +
 * `[active ailleurs]` guard active, and click-time active-writer probe before
 * any launch. Explicit `h2a restore` (without `--lazy`) queues eligible pins
 * in L5 startup order after the first paint.
 */
export const BARE_INTERACTIVE_RESTORE_ARGS = ["restore", "--lazy"] as const;

/**
 * True when bare `h2a` (`argv.length === 0`) should route directly to the
 * interactive owner pane launcher (`restore --lazy`) per `ARCH.md §1 L3.2` & `ARCH.md:5`.
 */
export function shouldDispatchBareInteractiveRestore(
  argv: readonly string[],
  ctx?: InteractiveOwnerContext,
): boolean {
  if (argv.length !== 0) return false;
  return evaluateInteractiveOwnerBareContext(ctx).allowed;
}

/** @deprecated Internal compatibility alias; use shouldDispatchRuntime. */
export const shouldDispatchRemote = shouldDispatchRuntime;

/** Capability contract between the leaf core and the optional heavy runtime. */
export const H2A_RUNTIME_CLI_API_VERSION = 1;

export type H2aRuntimeDispatch = (
  argv: readonly string[],
  authorizeVibe?: (lane: string, main: string) => void,
  seatConductor?: (input: {
    readonly phase: "preflight" | "seat";
    readonly root: string;
    readonly profile: string;
    readonly cwd: string;
    readonly workspace?: string;
    readonly launched?: { readonly slug?: string; readonly pid?: number; readonly workerPid?: number };
    readonly launchStartedAtMs?: number;
  }) => Promise<unknown>
) => Promise<number>;

/**
 * Resolve the canonical runtime dispatcher without executing it. Missing,
 * legacy-only, or incompatible modules are rejected before they can touch
 * config, tmux, or remote transports.
 */
export function resolveH2aRuntimeDispatch(runtime: unknown): H2aRuntimeDispatch {
  if (!runtime || typeof runtime !== "object") {
    throw new Error("invalid h2a runtime module");
  }
  const candidate = runtime as {
    H2A_RUNTIME_CLI_API_VERSION?: unknown;
    dispatchH2a?: unknown;
    dispatch?: unknown;
  };
  if (typeof candidate.dispatchH2a !== "function") {
    if (typeof candidate.dispatch === "function") {
      throw new Error("legacy runtime exposes dispatch() but not canonical dispatchH2a()");
    }
    throw new Error("h2a runtime does not expose dispatchH2a()");
  }
  if (candidate.H2A_RUNTIME_CLI_API_VERSION !== H2A_RUNTIME_CLI_API_VERSION) {
    throw new Error(
      `runtime CLI API ${String(candidate.H2A_RUNTIME_CLI_API_VERSION ?? "missing")} is incompatible; expected ${H2A_RUNTIME_CLI_API_VERSION}`
    );
  }
  return candidate.dispatchH2a as H2aRuntimeDispatch;
}

// ---------------------------------------------------------------------------
// Garde d'écart CLI↔runtime (incident 2026-10 : runtime 0.98.2 déployé sous
// CLI 0.98.0 — toutes les CLIs mortes de crashs obscurs). PRÉ-VOL de
// déployabilité : avant de charger le module runtime, la CLI compare la
// version du runtime INSTALLÉ à la plage qu'elle déclare elle-même dans son
// package.json (dependencies, sinon peerDependencies). Hors plage → refus
// PROPRE avec les deux versions + la réparation, jamais un crash en aval.
// Échec de lecture des métadonnées → fail-open : l'import dynamique et le
// contrôle de forme ci-dessus restent le filet (une install cohérente ne doit
// jamais être bloquée par une métadonnée illisible).
// ---------------------------------------------------------------------------

export const H2A_RUNTIME_PACKAGE = "@sentropic/h2a-runtime";
/** Exit code d'un refus pré-vol : runtime installé hors de la plage de la CLI. */
export const H2A_RUNTIME_VERSION_EXIT = 64;

const LOOSE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/;
const RANGE_RE = /^(\^|~)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/;

/** Parse a version triple leniently (a dev/prerelease suffix is tolerated). */
export function parseRuntimeVersion(
  version: string,
): { major: number; minor: number; patch: number } | undefined {
  const m = LOOSE_SEMVER_RE.exec(version.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function compareTriples(
  a: { major: number; minor: number; patch: number },
  b: { major: number; minor: number; patch: number },
): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * Minimal semver-range evaluator for the forms this monorepo declares
 * (`^X.Y.Z`, `~X.Y.Z`, `X.Y.Z` exact, `*`), with npm's caret semantics on 0.x
 * (`^0.Y.Z` (Y>0) borne supérieure `<0.(Y+1).0`, `^0.0.Z` → `<0.0.(Z+1)`).
 * A version or range that cannot be parsed satisfies (fail-open) — this guard
 * refuses provable skew, it must never brick an install it cannot read.
 */
export function runtimeVersionSatisfiesRange(
  version: string,
  range: string,
): boolean {
  const v = parseRuntimeVersion(version);
  if (v === undefined) return true;
  const spec = range.trim();
  if (spec === "" || spec === "*" || spec === "latest" || spec.startsWith("workspace")) {
    return true;
  }
  const m = RANGE_RE.exec(spec);
  if (!m) return true;
  const base = {
    major: Number(m[2]),
    minor: m[3] !== undefined ? Number(m[3]) : 0,
    patch: m[4] !== undefined ? Number(m[4]) : 0,
  };
  if (compareTriples(v, base) < 0) return false;
  if (m[1] === "^") {
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }
  if (m[1] === "~") {
    return v.major === base.major && v.minor === base.minor;
  }
  return compareTriples(v, base) === 0;
}

/** Range this CLI expects, read from a parsed package.json (dep, else peer). */
export function expectedRuntimeRangeFromPackage(pkg: {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}): string | undefined {
  return pkg.dependencies?.[H2A_RUNTIME_PACKAGE] ?? pkg.peerDependencies?.[H2A_RUNTIME_PACKAGE];
}

/** The runtime version range declared by THIS CLI's own package.json. */
export function readExpectedRuntimeRange(): string | undefined {
  try {
    // dist/bin-routing.js → ../package.json (robuste aux dossiers renommés).
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
    return expectedRuntimeRangeFromPackage(pkg);
  } catch {
    return undefined;
  }
}

/**
 * Version of the INSTALLED runtime package (its own package.json), or
 * undefined when it cannot be resolved/read. Resolution honours the runtime's
 * (possibly `import`-only) `exports` via `import.meta.resolve`, with a
 * `createRequire` fallback, then walks up to the package root whose `name`
 * matches — same pattern as cli.ts's `resolvePackageSkillsDir`.
 */
export function resolveInstalledRuntimeVersion(
  resolveEntry: (pkg: string) => string = defaultResolveRuntimeEntry,
): string | undefined {
  try {
    const pkgPath = runtimePackageJsonPath(resolveEntry(H2A_RUNTIME_PACKAGE));
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      name?: string;
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function defaultResolveRuntimeEntry(pkg: string): string {
  const resolver = (import.meta as unknown as {
    resolve?: (specifier: string) => string;
  }).resolve;
  let mainFile: string | undefined;
  if (typeof resolver === "function") {
    try {
      mainFile = resolver(pkg);
    } catch {
      mainFile = undefined;
    }
  }
  if (!mainFile) {
    mainFile = createRequire(import.meta.url).resolve(pkg);
  }
  return mainFile;
}

function runtimePackageJsonPath(mainFile: string): string {
  // `import.meta.resolve` yields a file:// URL while `require.resolve` yields a
  // path — normalize once here so both resolvers feed the same walk-up.
  let dir = dirname(mainFile.startsWith("file://") ? fileURLToPath(mainFile) : mainFile);
  for (let depth = 0; depth < 8; depth++) {
    const pkgJsonPath = join(dir, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { name?: string };
        if (parsed.name === H2A_RUNTIME_PACKAGE) return pkgJsonPath;
      } catch {
        // malformed package.json — keep walking up
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`cannot locate ${H2A_RUNTIME_PACKAGE} package root`);
}

/** Refusal message: installed version, expected range, repair command. */
export function runtimeVersionMismatchMessage(
  verb: string,
  installed: string,
  expected: string,
): string {
  return (
    `h2a ${verb}: le runtime ${H2A_RUNTIME_PACKAGE} installé (${installed}) est hors de la plage attendue par cette CLI (${expected}).\n` +
    "  Run h2a upgrade (ou npm i -g @sentropic/h2a@latest) pour réaligner l'installation lockstep.\n"
  );
}

/** Seams injectables du pré-vol + du dispatch (tests sans npm/réseau/lancement). */
export interface RuntimeDispatchDeps {
  readonly verb?: string;
  readonly argv?: readonly string[];
  readonly importRuntime?: () => Promise<unknown>;
  readonly expectedRange?: string;
  readonly runtimeVersion?: string;
  readonly stderr?: { write(chunk: string): boolean };
}

async function defaultImportRuntime(): Promise<unknown> {
  // Spécifieur via variable typée `string` : tsc ne résout PAS statiquement ce
  // peer requis (l'import dynamique évite son chargement pour les verbes purs).
  const H2A_RUNTIME_PKG: string = H2A_RUNTIME_PACKAGE;
  return import(H2A_RUNTIME_PKG);
}

/**
 * Pré-vol de version puis dispatch lazy vers le runtime lourd (déplacé de
 * bin.ts pour rester testable : bin.ts est un entry à effets de bord).
 * Refus propre (exit H2A_RUNTIME_VERSION_EXIT) AVANT de charger un module
 * runtime dont la version est hors plage — un crash obscur au chargement ne
 * doit jamais être le premier symptôme d'un écart de version.
 */
export async function dispatchRuntime(
  deps: RuntimeDispatchDeps = {},
): Promise<number> {
  const verb = deps.verb ?? process.argv[2] ?? "";
  const stderr = deps.stderr ?? process.stderr;
  const expectedRange = deps.expectedRange ?? readExpectedRuntimeRange();
  const runtimeVersion = deps.runtimeVersion ?? resolveInstalledRuntimeVersion();
  if (
    expectedRange !== undefined && runtimeVersion !== undefined &&
    !runtimeVersionSatisfiesRange(runtimeVersion, expectedRange)
  ) {
    stderr.write(runtimeVersionMismatchMessage(verb, runtimeVersion, expectedRange));
    return H2A_RUNTIME_VERSION_EXIT;
  }
  let rt: unknown;
  try {
    rt = await (deps.importRuntime ?? defaultImportRuntime)();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
      stderr.write(
        `h2a ${verb}: ce verbe requiert le runtime h2a (sessions / k8s / tunnel).\n` +
          "  Répare l'installation lockstep : npm i -g @sentropic/h2a@latest\n"
      );
      return 127;
    }
    throw err;
  }
  let dispatch;
  try {
    dispatch = resolveH2aRuntimeDispatch(rt);
  } catch (err) {
    stderr.write(
      `h2a ${verb}: runtime incompatible — ${(err as Error).message}.\n` +
        "  Mets à jour l'installation lockstep : h2a upgrade\n"
    );
    return 64;
  }
  // dispatchH2a = main(argv) : commander attend process.argv ([node, script, …]).
  // The runtime's operator delegation (`identity unlock` / `lock break`)
  // spawns back into this entry (hidden `__operator-break` plumbing) instead
  // of importing this package: hand it the exact entry path so the spawn
  // never depends on PATH and always hits the lockstep core. Same-process
  // dispatch, so exporting it on process.env is the channel (the runtime
  // falls back to `h2a` on PATH when unset: standalone runtime + separately
  // installed core, or a clean refusal without core).
  process.env.H2A_CORE_ENTRY = fileURLToPath(new URL("./bin.js", import.meta.url));
  const argv = deps.argv ?? process.argv;
  if (verb === "run") {
    const [{ authorizeCliVibeDelegation }, { seatConductorForRun }] = await Promise.all([
      import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/vibe-delegation"),
      import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/seat-conductor-run")
    ]);
    return dispatch(argv, authorizeCliVibeDelegation, seatConductorForRun);
  }
  return dispatch(argv);
}
