import { scopedMkdtemp } from "./scoped-temp.mjs";
/**
 * Shared fixtures for the L5 acceptance suites (`ARCH.md §2` + `§3 L5`).
 *
 * Everything runs on COPIES of the owner dataset (48 workspaces, 23 pins)
 * under an isolated scratch root — never on the live poste. No network, no
 * MCP, no Track, no real PTY.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { migratePortfolios } from "./portfolio-migrate.js";
import type { LayoutGroup } from "./config.js";
import type { L5DecodedGroup } from "./portfolio-l5.js";

const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * Owner sources (read-only originals; tests copy them before use). They are a
 * frozen in-repo snapshot of the owner dataset the L5 contract was accepted on
 * (48 workspaces, 23 pins, 6 portfolios), so the suites never depend on the
 * live workstation files, which keep evolving, nor on a path that exists only
 * on one machine (CI has neither).
 */
const OWNER_FIXTURES = join(HERE, "fixtures", "l5-owner");
export const OWNER_PORTFOLIOS_JSON = join(OWNER_FIXTURES, "portfolios.json");
export const OWNER_PINNED_TSV = join(OWNER_FIXTURES, "pinned.tsv");
export const OWNER_CONFIG_SNAPSHOT = join(OWNER_FIXTURES, "config-snapshot.json");

/** Fixed valid ULIDs (deterministic layouts in planner tests). */
export const FIXED_ULIDS = [
  "01ARZ3NDEKTSV4RRFFQ69G5FA0",
  "01ARZ3NDEKTSV4RRFFQ69G5FA1",
  "01ARZ3NDEKTSV4RRFFQ69G5FA2",
  "01ARZ3NDEKTSV4RRFFQ69G5FA3",
  "01ARZ3NDEKTSV4RRFFQ69G5FA4",
  "01ARZ3NDEKTSV4RRFFQ69G5FA5",
] as const;

export type PinnedRow = {
  portfolio: string;
  project: string;
  rcName: string;
  convId: string;
};

export function parsePinnedTsv(text: string): PinnedRow[] {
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

export type OwnerCopies = {
  root: string;
  portfoliosJson: string;
  pinnedTsv: string;
  configJson: string;
  rows: PinnedRow[];
  byConvId: Map<string, PinnedRow>;
  byPortfolio: Map<string, PinnedRow[]>;
};

/**
 * Copy the owner dataset under an isolated scratch root. The scratch root
 * defaults under the OS temp dir (honors the runner's isolated TMPDIR).
 */
export function copyOwnerDataset(prefix = "l5-owner"): OwnerCopies {
  const root = scopedMkdtemp(`${prefix}-`, process.cwd(), "tests");
  const portfoliosJson = join(root, "portfolios.json");
  const pinnedTsv = join(root, "pinned.tsv");
  const configJson = join(root, "config.json");
  cpSync(OWNER_PORTFOLIOS_JSON, portfoliosJson);
  cpSync(OWNER_PINNED_TSV, pinnedTsv);
  cpSync(OWNER_CONFIG_SNAPSHOT, configJson);
  const rows = parsePinnedTsv(readFileSync(pinnedTsv, "utf8"));
  const byConvId = new Map(rows.map((r) => [r.convId, r]));
  const byPortfolio = new Map<string, PinnedRow[]>();
  for (const r of rows) {
    const list = byPortfolio.get(r.portfolio) ?? [];
    list.push(r);
    byPortfolio.set(r.portfolio, list);
  }
  return { root, portfoliosJson, pinnedTsv, configJson, rows, byConvId, byPortfolio };
}

/** Remove a scratch root (best effort). */
export function removeScratch(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

export type MigratedOwner = {
  copies: OwnerCopies;
  groups: LayoutGroup[];
  decoded: L5DecodedGroup[];
  aliasTable: Record<string, string>;
  inactiveProjects: string[];
  stats: {
    ulids: number;
    pins: number;
    inactivePaths: number;
    inactifsGroupDropped: boolean;
    warnings: string[];
  };
};

/**
 * Run the idempotent migration on fresh owner copies with deterministic
 * ULIDs. Returns decoded unversioned groups (P0..P5) ready for the planner.
 */
export function migratedOwnerLayout(): MigratedOwner {
  const copies = copyOwnerDataset();
  try {
    let ulidAt = 0;
    const result = migratePortfolios({
      portfoliosJson: readFileSync(copies.portfoliosJson, "utf8"),
      pinnedTsv: readFileSync(copies.pinnedTsv, "utf8"),
      configJson: readFileSync(copies.configJson, "utf8"),
      ulidFactory: () => FIXED_ULIDS[ulidAt++ % FIXED_ULIDS.length] as string,
    });
    const layout = result.config.layout as {
      groups: LayoutGroup[];
      inactiveProjects: string[];
    };
    const decoded: L5DecodedGroup[] = layout.groups.map((group, index) => ({
      index,
      group,
      kind: "unversionedGroup" as const,
    }));
    return {
      copies,
      groups: layout.groups,
      decoded,
      aliasTable: result.aliasTable,
      inactiveProjects: layout.inactiveProjects,
      stats: {
        ulids: result.stats.ulids,
        pins: result.stats.pins,
        inactivePaths: result.stats.inactivePaths,
        inactifsGroupDropped: result.stats.inactifsGroupDropped,
        warnings: result.stats.warnings,
      },
    };
  } catch (error) {
    removeScratch(copies.root);
    throw error;
  }
}

/** Count active+inactive workspaces in a portfolios.json text. */
export function countOwnerWorkspaces(portfoliosJsonText: string): number {
  const root = JSON.parse(portfoliosJsonText) as {
    portfolios: Array<{ workspaces: unknown[] }>;
  };
  return root.portfolios.reduce((n, p) => n + p.workspaces.length, 0);
}

/** Write a file under a scratch root (mkdir -p). */
export function writeScratchFile(root: string, rel: string, content: string): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** True when a path exists. */
export function scratchExists(path: string): boolean {
  return existsSync(path);
}

export const FIXTURES_HERE = HERE;
