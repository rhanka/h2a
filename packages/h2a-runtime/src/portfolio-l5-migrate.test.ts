/**
 * L5 acceptance row 6: idempotent migration, `Inactifs` filter, secondary
 * links (`ARCH.md §2`, four steps). Runs on copies of
 * `portfolios.json` + `pinned.tsv` + `config.json` under isolated scratch.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import type { LayoutGroup } from "./config.js";
import { eligiblePin } from "./portfolio-l5.js";
import { generateUlid, migratePortfolios } from "./portfolio-migrate.js";
import type { RegistryEntry } from "./registry.js";
import {
  FIXED_ULIDS,
  copyOwnerDataset,
  countOwnerWorkspaces,
  removeScratch,
} from "./l5-acceptance-fixtures.js";

const scratchRoots: string[] = [];
afterEach(() => {
  while (scratchRoots.length > 0) removeScratch(scratchRoots.pop()!);
});

function migrateFresh(options: { ulids?: readonly string[]; stationState?: Record<string, unknown> } = {}) {
  const copies = copyOwnerDataset("l5-mig");
  scratchRoots.push(copies.root);
  let at = 0;
  const ulids = options.ulids ?? FIXED_ULIDS;
  const result = migratePortfolios({
    portfoliosJson: readFileSync(copies.portfoliosJson, "utf8"),
    pinnedTsv: readFileSync(copies.pinnedTsv, "utf8"),
    configJson: readFileSync(copies.configJson, "utf8"),
    ...(options.stationState ? { stationState: options.stationState } : {}),
    ulidFactory: () => ulids[at++ % ulids.length] as string,
  });
  return { copies, result };
}

function layoutOf(result: { config: Record<string, unknown> }): {
  groups: LayoutGroup[];
  inactiveProjects: string[];
  panelSide: unknown;
} {
  const layout = result.config.layout as {
    groups: LayoutGroup[];
    inactiveProjects: string[];
    panelSide: unknown;
  };
  return { groups: layout.groups, inactiveProjects: layout.inactiveProjects, panelSide: layout.panelSide };
}

describe("L5 migration: four steps on the owner dataset", () => {
  it("maps 48 workspaces and reconciles 23 pins with 6 stable ULIDs", () => {
    const { copies, result } = migrateFresh();
    expect(countOwnerWorkspaces(readFileSync(copies.portfoliosJson, "utf8"))).toBe(48);
    const { groups, inactiveProjects, panelSide } = layoutOf(result);
    expect(result.stats.ulids).toBe(6);
    expect(result.stats.pins).toBe(23);
    expect(result.stats.warnings).toEqual([]);
    expect(groups).toHaveLength(6);
    const titles = groups.map((g) => g.title);
    expect(titles).toEqual([
      "Transverse",
      "Sentropic",
      "SENT-tech infra",
      "SENT-tech activités",
      "Airbus",
      "Autres",
    ]);
    expect(groups.map((g) => g.order)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const g of groups) {
      expect(g.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    }
    expect(new Set(groups.map((g) => g.id)).size).toBe(6);
    expect(groups.map((g) => (g.pinned ?? []).length)).toEqual([2, 6, 7, 7, 1, 0]);
    expect(panelSide).toBe("left");
    expect(inactiveProjects).toHaveLength(19);
  });

  it("keeps P5 closed and P4 open with the swarm supervisor on P0", () => {
    const { result } = migrateFresh();
    const { groups } = layoutOf(result);
    expect(groups.find((g) => g.title === "Autres")).toMatchObject({ open: false });
    expect(groups.find((g) => g.title === "Airbus")).toMatchObject({ open: true });
    const p0 = groups.find((g) => g.title === "Transverse")!;
    expect(p0).toMatchObject({
      permanent: true,
      open: true,
      managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
    });
    expect((p0.pinned ?? []).map((p) => p.label)).toEqual(["K8s", "swarm"]);
  });

  it("reintegrates the 19 inactive projects into their homes (O1 provisional, nothing frozen)", () => {
    const { result } = migrateFresh();
    const { groups, inactiveProjects } = layoutOf(result);
    const p3 = groups.find((g) => g.title === "SENT-tech activités")!;
    const p4 = groups.find((g) => g.title === "Airbus")!;
    const p5 = groups.find((g) => g.title === "Autres")!;
    // ellio back in P3 (26 legacy paths + ellio = 27 with lanes).
    expect(p3.projects).toContain("ellio");
    expect(p3.projects).toHaveLength(27);
    // 16 Airbus workspaces back in P4 (1 active + 16 inactive = 17).
    expect(p4.projects).toHaveLength(17);
    expect(p4.projects).toContain("airbus-activities");
    expect(p4.projects).toContain("aclp-am");
    expect(p4.projects).toContain("airbus-genair-d2d/scratch/kalisto-20261111");
    // pokemon + previsecours back in P5 (6 active + 2 inactive = 8).
    expect(p5.projects).toHaveLength(8);
    expect(p5.projects).toContain("pokemon-cards");
    expect(p5.projects).toContain("previsecours.fr");
    // All 19 inscribed in the transversal filter; no Inactifs group.
    expect(inactiveProjects).toHaveLength(19);
    expect(inactiveProjects).toContain("ellio");
    expect(inactiveProjects).toContain("pokemon-cards");
    expect(result.stats.inactifsGroupDropped).toBe(true);
    expect(groups.some((g) => g.title === "Inactifs")).toBe(false);
    // O1 provisional: website/mcp-wave/ax keep current homes P2/P2/P3.
    const p2 = groups.find((g) => g.title === "SENT-tech infra")!;
    expect(p2.projects).toContain("sentech-forge");
    expect(p2.projects).toContain("mcp-wave");
    expect(p3.projects).toContain("ax");
    expect((p2.pinned ?? []).map((p) => p.label)).toContain("website");
    expect((p2.pinned ?? []).map((p) => p.label)).toContain("mcp-wave");
    expect((p3.pinned ?? []).map((p) => p.label)).toContain("ax");
  });

  it("preserves nested paths, lanes, and worktrees", () => {
    const { result } = migrateFresh();
    const { groups } = layoutOf(result);
    const p3 = groups.find((g) => g.title === "SENT-tech activités")!;
    expect(p3.projects).toContain("matchID/matchID");
    expect(p3.projects.filter((p) => p.includes("/.lanes/")).length).toBeGreaterThan(0);
    expect(p3.projects).toContain("radar-immobilier/.lanes/architect");
  });

  it("is idempotent: a second run on the migrated output is byte-stable", () => {
    const first = migrateFresh();
    const firstLayout = layoutOf(first.result);
    const second = migratePortfolios({
      portfoliosJson: readFileSync(first.copies.portfoliosJson, "utf8"),
      pinnedTsv: readFileSync(first.copies.pinnedTsv, "utf8"),
      configJson: JSON.stringify(first.result.config),
      prevAlias: first.result.aliasTable,
      ulidFactory: () => {
        throw new Error("idempotent re-run must not mint ULIDs");
      },
    });
    const secondLayout = layoutOf(second);
    expect(secondLayout.groups).toEqual(firstLayout.groups);
    expect(secondLayout.inactiveProjects).toEqual(firstLayout.inactiveProjects);
    expect(second.aliasTable).toEqual(first.result.aliasTable);
    expect(second.stats.warnings).toEqual([]);
  });

  it("keeps a user Inactifs homonym (ULID) and drops only the generated group", () => {
    const copies = copyOwnerDataset("l5-mig-hom");
    scratchRoots.push(copies.root);
    const config = JSON.parse(readFileSync(copies.configJson, "utf8")) as {
      layout: { groups: Array<Record<string, unknown>> };
    };
    config.layout.groups.push({
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA9",
      title: "Inactifs",
      projects: ["my-parked-idea"],
      open: false,
    });
    let at = 0;
    const result = migratePortfolios({
      portfoliosJson: readFileSync(copies.portfoliosJson, "utf8"),
      pinnedTsv: readFileSync(copies.pinnedTsv, "utf8"),
      configJson: JSON.stringify(config),
      ulidFactory: () => FIXED_ULIDS[at++ % FIXED_ULIDS.length] as string,
    });
    const { groups } = layoutOf(result);
    const homonyms = groups.filter((g) => g.title === "Inactifs");
    expect(homonyms).toHaveLength(1);
    expect(homonyms[0]).toMatchObject({ id: "01ARZ3NDEKTSV4RRFFQ69G5FA9" });
    expect(result.stats.userInactifsHomonymKept).toBe(true);
    expect(result.stats.inactifsGroupDropped).toBe(true);
  });

  it("folds a legacy Swarm group into P0 (ULID reuse)", () => {
    const copies = copyOwnerDataset("l5-mig-swarm");
    scratchRoots.push(copies.root);
    const config = JSON.parse(readFileSync(copies.configJson, "utf8")) as {
      layout: { groups: Array<Record<string, unknown>> };
    };
    // Simulate a pre-portfolio config where swarm lived in its own group.
    config.layout.groups = config.layout.groups.filter(
      (g) => g.title !== "P0 · Transverse",
    );
    config.layout.groups.unshift({
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA7",
      title: "Swarm",
      projects: ["ubuntu"],
      open: true,
      pinned: [{ convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" }],
    });
    let at = 0;
    const result = migratePortfolios({
      portfoliosJson: readFileSync(copies.portfoliosJson, "utf8"),
      pinnedTsv: readFileSync(copies.pinnedTsv, "utf8"),
      configJson: JSON.stringify(config),
      ulidFactory: () => FIXED_ULIDS[at++ % FIXED_ULIDS.length] as string,
    });
    const { groups } = layoutOf(result);
    expect(groups.some((g) => g.title === "Swarm")).toBe(false);
    expect(groups.find((g) => g.title === "Transverse")).toMatchObject({
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA7",
    });
  });

  it("re-keys station-state tabs by ULID and preserves other config fields", () => {
    const { result } = migrateFresh({
      stationState: {
        version: 1,
        activeTab: "P0 · Transverse",
        lastSessionByTab: { "P1 · Sentropic": "s1", "view:other": "s2" },
        compatGuards: {},
      },
    });
    const p0 = (result.aliasTable["owner\x00portfolios.json\x00P0"] ?? "") as string;
    const p1 = (result.aliasTable["owner\x00portfolios.json\x00P1"] ?? "") as string;
    expect(p0).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(result.stationState).toMatchObject({
      activeTab: `id:${p0}`,
      lastSessionByTab: { [`id:${p1}`]: "s1", "view:other": "s2" },
    });
    // Unrelated config fields survive byte-identical in value.
    expect(result.config).toMatchObject({ defaultRemote: "http://localhost:8080" });
    const layout = result.config.layout as Record<string, unknown>;
    expect(layout.maxPerWindow).toBe(30);
  });

  it("mints valid ULIDs", () => {
    for (let i = 0; i < 25; i += 1) {
      expect(generateUlid()).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    }
    const set = new Set(Array.from({ length: 50 }, () => generateUlid()));
    expect(set.size).toBe(50);
  });
});

describe("L5 secondary links: home elsewhere launches zero here", () => {
  it("opening B launches zero sessions for W homed in closed A", () => {
    const elig = eligiblePin(
      { convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "w" },
      {
        envelopeOk: true,
        group: { title: "B", projects: ["w"], open: true, pinned: [] },
        groupKind: "unversionedGroup",
        workspace: "w",
        registryEntries: [] as RegistryEntry[],
        verifiedLocalOwner: true,
        homeIndex: new Map([
          ["w", { homePortfolioTitle: "A", status: "active" as const, secondaryTitles: ["B"] }],
        ]),
      },
    );
    expect(elig.eligible).toBe(false);
    expect(elig.reasons).toContain("not-active-home-member");
  });
});
