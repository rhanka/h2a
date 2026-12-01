/**
 * Idempotent workstation migration for `ARCH.md §2` (rc.2, UnversionedGroups).
 *
 * Four steps: (1) map identities once (`(owner, source, P0…P5) → ULID`,
 * persisted before any resume), (2) read legacy state (preserve P5 closed /
 * P4 open, re-key station-state by ULID, preserve stops/delegator/remote and
 * all other `config.json` fields), (3) reconcile the 23 pins + `managerConvId`
 * from `pinned.tsv`, (4) cut over (reintegrate the 19 inactive projects into
 * their home portfolios, inscribe `layout.inactiveProjects`, drop the
 * generated `Inactifs` group on provenance proof, single atomic writer).
 *
 * O1 (provisional rc.2): `a07-abc` (p10-abcdefghi), `p11-abcd` and `pj` keep
 * their current homes (`P2`, `P2`, `P3`). Nothing definitive is frozen.
 *
 * Pure apart from the alias-table + config atomic writes (`migrateAndWrite`
 * family). Tests call `migratePortfolios` on copies.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isValidUlid } from "./config.js";
import { acquireFileLock, releaseFileLock } from "./file-lock.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Generate a random valid ULID (`^[0-7][0-9A-HJKMNP-TV-Z]{25}$`). */
export function generateUlid(nowMs?: number): string {
  const time = Math.floor((nowMs ?? Date.now()) / 1);
  const rand = randomBytes(10);
  let out = "";
  let t = time;
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    timeChars[i] = CROCKFORD[t % 32]!;
    t = Math.floor(t / 32);
  }
  out += timeChars.join("");
  // Clamp the first char to 0–7 (48-bit time overflow guard).
  const first = CROCKFORD.indexOf(out[0]!);
  if (first > 7) out = CROCKFORD[first & 7]! + out.slice(1);
  let bits = 0;
  let acc = 0;
  for (const byte of rand) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(acc >> bits) & 31]!;
    }
  }
  if (bits > 0) out += CROCKFORD[(acc << (5 - bits)) & 31]!;
  return out.slice(0, 26);
}

export type PortfolioWorkspace = {
  project: string;
  conductor?: string;
  status: "active" | "inactive";
  pinned?: boolean;
  rcName?: string;
  convId?: string;
};

export type PortfolioDef = {
  id: string;
  title: string;
  open?: boolean;
  workspaces: PortfolioWorkspace[];
};

export type PinnedRow = {
  portfolio: string;
  project: string;
  rcName: string;
  convId: string;
};

export type AliasTable = Record<string, string>;

export type MigrateStats = {
  ulids: number;
  pins: number;
  inactivePaths: number;
  inactifsGroupDropped: boolean;
  userInactifsHomonymKept: boolean;
  orphans: string[];
  warnings: string[];
};

export type MigrateResult = {
  config: Record<string, unknown>;
  aliasTable: AliasTable;
  stationState?: Record<string, unknown>;
  stats: MigrateStats;
};

function bareTitle(title: string): string {
  return title.replace(/^P\d+\s*·\s*/u, "").trim() || title.trim();
}

function parsePinnedTsv(text: string): PinnedRow[] {
  const rows: PinnedRow[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const [portfolio, project, rcName, convId] = t.split("\t");
    if (!portfolio || !project || !rcName || !convId) continue;
    rows.push({ portfolio, project, rcName, convId });
  }
  return rows;
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const payload = JSON.stringify(value, null, 2) + "\n";
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeFileSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dfd = openSync(dirname(file), "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Best effort.
  }
}

function aliasKey(owner: string, source: string, portfolioId: string): string {
  return `${owner}\0${source}\0${portfolioId}`;
}

/**
 * Idempotent migration on COPIES. `portfoliosJson` and `pinnedTsv` are the
 * owner sources, `configJson` the legacy `config.json` text, `stationState`
 * the optional legacy `station-state.json` object, `prevAlias` the previously
 * persisted alias table (for stability across runs).
 */
export function migratePortfolios(args: {
  portfoliosJson: string;
  pinnedTsv: string;
  configJson: string;
  stationState?: Record<string, unknown>;
  prevAlias?: AliasTable;
  owner?: string;
  source?: string;
  ulidFactory?: () => string;
}): MigrateResult {
  const warnings: string[] = [];
  const owner = args.owner ?? "owner";
  const source = args.source ?? "portfolios.json";
  const ulidFactory = args.ulidFactory ?? (() => generateUlid());
  const portfoliosRoot = JSON.parse(args.portfoliosJson) as {
    portfolios: PortfolioDef[];
  };
  const portfolios = portfoliosRoot.portfolios ?? [];
  const pinnedRows = parsePinnedTsv(args.pinnedTsv);
  const config = JSON.parse(args.configJson) as Record<string, unknown>;
  const layout = (
    config.layout !== null && typeof config.layout === "object"
      ? (config.layout as Record<string, unknown>)
      : {}
  );
  const oldGroups = (Array.isArray(layout.groups) ? layout.groups : []) as Array<
    Record<string, unknown>
  >;
  const oldProjects: string[] = oldGroups.flatMap((g) =>
    Array.isArray(g.projects)
      ? (g.projects as unknown[]).filter((p): p is string => typeof p === "string")
      : [],
  );
  const kidsOf = (p: string): string[] =>
    oldProjects.filter(
      (x) => x !== p && (x.startsWith(p + "/.lanes/") || x.startsWith(p + "/tmp/")),
    );

  // --- Step 1: map identities once --------------------------------------
  const aliasTable: AliasTable = { ...(args.prevAlias ?? {}) };
  for (const pf of portfolios) {
    const key = aliasKey(owner, source, pf.id);
    const prev = aliasTable[key];
    if (prev && isValidUlid(prev)) continue;
    // Reuse a legacy ULID when the old config already carries one for this
    // portfolio (bare-title match, or old "Swarm" group for P0).
    const legacyMatch = oldGroups.find((g) => {
      if (typeof g.title !== "string") return false;
      const b = bareTitle(g.title);
      if (b === pf.title || g.title === pf.title) return true;
      if (pf.id === "P0" && (g.title === "Swarm" || b === "Swarm")) return true;
      return false;
    });
    const legacyId =
      legacyMatch && typeof legacyMatch.id === "string" && isValidUlid(legacyMatch.id)
        ? (legacyMatch.id as string)
        : undefined;
    // Refuse to reuse a ULID already bound to another portfolio.
    const bound = new Set(Object.values(aliasTable));
    aliasTable[key] =
      legacyId && !bound.has(legacyId) ? legacyId : freshUlid(ulidFactory, bound);
  }

  // --- Step 3 (pins) first for verification, then step 4 (projects) -----
  const pinsByPortfolio = new Map<string, PinnedRow[]>();
  for (const row of pinnedRows) {
    const list = pinsByPortfolio.get(row.portfolio) ?? [];
    list.push(row);
    pinsByPortfolio.set(row.portfolio, list);
  }
  // Verify the 23 quadruplets (2/6/7/7/1/0).
  const expected: Record<string, number> = { P0: 2, P1: 6, P2: 7, P3: 7, P4: 1, P5: 0 };
  let totalPins = 0;
  for (const [pid, n] of Object.entries(expected)) {
    const got = pinsByPortfolio.get(pid)?.length ?? 0;
    totalPins += got;
    if (got !== n) {
      warnings.push(`pin-count-${pid}: expected ${String(n)}, got ${String(got)}`);
    }
  }
  // O1 provisional: keep a07-abc/p11-abcd/pj homes, never freeze.
  // (No catalog write happens here; homes come from portfolios.json as-is.)

  // Inactive set per portfolio + global inactive paths.
  const inactivePaths: string[] = [];
  const seenInactive = new Set<string>();
  const pushInactive = (p: string): void => {
    if (!seenInactive.has(p)) {
      seenInactive.add(p);
      inactivePaths.push(p);
    }
  };

  const prevOpenByBare = new Map<string, boolean>();
  for (const g of oldGroups) {
    if (typeof g.title === "string" && typeof g.open === "boolean") {
      prevOpenByBare.set(bareTitle(g.title), g.open);
      prevOpenByBare.set(g.title, g.open);
    }
  }

  const nextGroups: Array<Record<string, unknown>> = [];
  const covered = new Set<string>();
  portfolios.forEach((pf, pfIndex) => {
    const ulid = aliasTable[aliasKey(owner, source, pf.id)]!;
    const projects: string[] = [];
    const seenProj = new Set<string>();
    const pushProj = (p: string): void => {
      if (!seenProj.has(p)) {
        seenProj.add(p);
        projects.push(p);
        covered.add(p);
      }
    };
    for (const w of pf.workspaces) {
      const all = [w.project, ...kidsOf(w.project)];
      for (const p of all) pushProj(p);
      if (w.status === "inactive") {
        for (const p of all) pushInactive(p);
      } else {
        for (const p of all) covered.add(p);
      }
    }
    const pins = (pinsByPortfolio.get(pf.id) ?? []).map((r) => ({
      convId: r.convId,
      label: r.rcName,
    }));
    // Preserve legacy open (owner choice wins), default from portfolios.json,
    // force P0 open (permanent).
    const legacyOpen =
      prevOpenByBare.get(pf.title) ?? prevOpenByBare.get(`P${pf.id.slice(1)} · ${pf.title}`);
    const open =
      pf.id === "P0" ? true : (legacyOpen ?? (pf.open !== false));
    const group: Record<string, unknown> = {
      id: ulid,
      order: pfIndex,
      title: pf.title,
      projects,
      open,
      pinned: pins,
    };
    if (pf.id === "P0") {
      group.permanent = true;
      const swarm = pf.workspaces.find((w) => w.rcName === "swarm" && w.convId);
      const swarmPin = pins.find((p) => p.label === "swarm");
      const mgr = swarm?.convId ?? swarmPin?.convId;
      if (mgr) group.managerConvId = mgr;
      else warnings.push("P0-managerConvId-missing");
    }
    nextGroups.push(group);
  });

  // Orphans: old projects covered by no portfolio and by no lanes parent.
  const allBase = new Set<string>();
  for (const pf of portfolios) {
    for (const w of pf.workspaces) allBase.add(w.project);
  }
  const orphans: string[] = [];
  for (const p of oldProjects) {
    if (covered.has(p)) continue;
    const parent = [...allBase].find(
      (b) => p !== b && (p.startsWith(b + "/.lanes/") || p.startsWith(b + "/tmp/")),
    );
    if (parent) continue;
    // A lanes/worktree path whose parent left the model still follows no
    // portfolio: park it inactive (never invent a group).
    orphans.push(p);
    pushInactive(p);
  }

  // --- Step 4: drop the generated Inactifs group on provenance proof -----
  // A user homonym (carrying a ULID, or pins, or foreign projects) is kept.
  let inactifsGroupDropped = false;
  let userInactifsHomonymKept = false;
  const legacyInactifs = oldGroups.filter(
    (g) => g.title === "Inactifs" || bareTitle(String(g.title ?? "")) === "Inactifs",
  );
  for (const g of legacyInactifs) {
    const hasUlid = typeof g.id === "string" && isValidUlid(g.id);
    const pins = Array.isArray(g.pinned) ? g.pinned : [];
    const projs = Array.isArray(g.projects)
      ? (g.projects as unknown[]).filter((p): p is string => typeof p === "string")
      : [];
    const foreign = projs.filter((p) => !seenInactive.has(p) && !orphans.includes(p));
    if (hasUlid || pins.length > 0 || foreign.length > 0) {
      userInactifsHomonymKept = true;
      // Keep the user's group verbatim (with its ULID), after the six.
      nextGroups.push({ ...(g as Record<string, unknown>) });
    } else {
      inactifsGroupDropped = true;
    }
  }
  // Preserve any other legacy group not covered by P0..P5 (notably
  // `remote: true` groups and unknown local groups): never drop user data.
  // The old "Swarm" group is folded into P0 (its ULID was reused above when
  // valid); anything else unknown is kept after the six.
  const knownTitles = new Set(portfolios.map((p) => p.title));
  for (const g of oldGroups) {
    const title = typeof g.title === "string" ? g.title : "";
    if (knownTitles.has(title) || knownTitles.has(bareTitle(title))) continue;
    if (title === "Inactifs" || bareTitle(title) === "Inactifs") continue;
    if (title === "Swarm" || bareTitle(title) === "Swarm") continue;
    nextGroups.push({ ...(g as Record<string, unknown>) });
  }

  // --- Step 2: preserve everything else ----------------------------------
  const nextLayout: Record<string, unknown> = {
    ...(layout as Record<string, unknown>),
    groups: nextGroups,
    inactiveProjects: inactivePaths,
  };
  if (nextLayout.panelSide !== "right") nextLayout.panelSide = "left";
  const nextConfig: Record<string, unknown> = {
    ...(config as Record<string, unknown>),
    layout: nextLayout,
  };

  // Re-key station-state by ULID (activeTab, lastSessionByTab).
  let nextStationState: Record<string, unknown> | undefined;
  if (args.stationState) {
    const titleToUlid = new Map<string, string>();
    portfolios.forEach((pf) => {
      const ulid = aliasTable[aliasKey(owner, source, pf.id)]!;
      titleToUlid.set(pf.title, ulid);
      titleToUlid.set(`P${pf.id.slice(1)} · ${pf.title}`, ulid);
      titleToUlid.set(bareTitle(pf.title), ulid);
    });
    titleToUlid.set("Swarm", aliasTable[aliasKey(owner, source, "P0")]!);
    const rekey = (tab: string): string => {
      if (tab.startsWith("id:") || tab.startsWith("title:") || tab.startsWith("view:")) {
        return tab;
      }
      const ulid = titleToUlid.get(tab) ?? titleToUlid.get(bareTitle(tab));
      return ulid ? `id:${ulid}` : tab;
    };
    const st = { ...(args.stationState as Record<string, unknown>) };
    if (typeof st.activeTab === "string") st.activeTab = rekey(st.activeTab as string);
    if (st.lastSessionByTab !== null && typeof st.lastSessionByTab === "object") {
      const rec = st.lastSessionByTab as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) out[rekey(k)] = v;
      st.lastSessionByTab = out;
    }
    nextStationState = st;
  }

  const stats: MigrateStats = {
    ulids: portfolios.length,
    pins: totalPins,
    inactivePaths: inactivePaths.length,
    inactifsGroupDropped,
    userInactifsHomonymKept,
    orphans,
    warnings,
  };
  return nextStationState !== undefined
    ? { config: nextConfig, aliasTable, stationState: nextStationState, stats }
    : { config: nextConfig, aliasTable, stats };
}

function freshUlid(factory: () => string, bound: Set<string>): string {
  for (let i = 0; i < 100; i += 1) {
    const candidate = factory();
    if (isValidUlid(candidate) && !bound.has(candidate)) {
      bound.add(candidate);
      return candidate;
    }
  }
  throw new Error("ulid-factory-exhausted");
}

/**
 * Persist the alias table BEFORE any resume, then the migrated config, both
 * atomically under their common locks (single atomic writer; replaces the
 * blind overwrite of `gen-layout.mjs` and the concurrent
 * `portfolio-restart.sh`). Operates on explicit paths (copies in tests).
 */
export function migrateAndWrite(args: {
  portfoliosJson: string;
  pinnedTsv: string;
  configPath: string;
  aliasPath?: string;
  stationStatePath?: string;
  owner?: string;
  source?: string;
}): MigrateResult & { configPath: string; aliasPath: string } {
  const configPath = args.configPath;
  const aliasPath =
    args.aliasPath ?? join(dirname(dirname(configPath)), "portfolio-identities.json");
  let prevAlias: AliasTable = {};
  if (existsSync(aliasPath)) {
    try {
      prevAlias = JSON.parse(readFileSync(aliasPath, "utf8")) as AliasTable;
    } catch {
      prevAlias = {};
    }
  }
  let stationState: Record<string, unknown> | undefined;
  if (args.stationStatePath && existsSync(args.stationStatePath)) {
    try {
      stationState = JSON.parse(readFileSync(args.stationStatePath, "utf8")) as Record<string, unknown>;
    } catch {
      stationState = undefined;
    }
  }
  const configJson = readFileSync(configPath, "utf8");
  const result = migratePortfolios({
    portfoliosJson: args.portfoliosJson,
    pinnedTsv: args.pinnedTsv,
    configJson,
    prevAlias,
    ...(stationState !== undefined ? { stationState } : {}),
    ...(args.owner !== undefined ? { owner: args.owner } : {}),
    ...(args.source !== undefined ? { source: args.source } : {}),
  });
  // Alias table first (map identities once, before any resume).
  const aliasFd = acquireFileLock(aliasPath);
  if (aliasFd === undefined) throw new Error(`failed to acquire alias lock for ${aliasPath}`);
  try {
    atomicWriteJson(aliasPath, result.aliasTable);
  } finally {
    releaseFileLock(aliasFd, aliasPath);
  }
  const configFd = acquireFileLock(configPath);
  if (configFd === undefined) throw new Error(`failed to acquire config lock for ${configPath}`);
  try {
    atomicWriteJson(configPath, result.config);
    if (args.stationStatePath && result.stationState) {
      atomicWriteJson(args.stationStatePath, result.stationState);
    }
  } finally {
    releaseFileLock(configFd, configPath);
  }
  return { ...result, configPath, aliasPath };
}
