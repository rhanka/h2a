/**
 * L5 atomic pin writer: pin/unpin through the single locked writer with
 * `opId`, revision CAS, recoverable `portfolio.pin.changed` journal, and
 * joint `managers[].pinned` / `pinned[]` updates for `H2aGroup`.
 * Never lifts a manual owner stop. Isolated scratch only.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { writePortfolioPin } from "./portfolio-pin-writer.js";
import { removeScratch, writeScratchFile } from "./l5-acceptance-fixtures.js";

const scratchRoots: string[] = [];
afterEach(() => {
  while (scratchRoots.length > 0) removeScratch(scratchRoots.pop()!);
});

function configWith(groups: unknown[]): { root: string; configPath: string } {
  const root = mkdtempSync(join(tmpdir(), "l5-pin-"));
  scratchRoots.push(root);
  const configPath = writeScratchFile(
    root,
    "cfg/config.json",
    JSON.stringify({ layout: { panelSide: "left", groups } }, null, 2) + "\n",
  );
  return { root, configPath };
}

function readGroups(configPath: string): Array<Record<string, unknown>> {
  const root = JSON.parse(readFileSync(configPath, "utf8")) as {
    layout: { groups: Array<Record<string, unknown>> };
  };
  return root.layout.groups;
}

function readJournal(root: string): Array<Record<string, unknown>> {
  const text = readFileSync(join(root, "cfg", "policy-journal.jsonl"), "utf8");
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("L5 pin writer", () => {
  it("pins and unpins with opId, revision journal, and preserved siblings", () => {
    const { root, configPath } = configWith([
      { title: "Sentropic", projects: ["sentropic"], open: true, pinned: [], extra: 1 },
      { title: "Autres", projects: [], open: false },
    ]);
    const pinned = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "Sentropic",
    });
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) throw new Error("pin failed");
    expect(pinned.changed).toBe(true);
    expect(pinned.opId).toMatch(/^pin-/);
    const groups = readGroups(configPath);
    expect(groups[0]).toMatchObject({
      extra: 1,
      pinned: [{ convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "Sentropic" }],
    });
    expect(groups[1]).toMatchObject({ title: "Autres" });
    const journal = readJournal(root);
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      provenance: "h2a-local",
      type: "policy.changed",
      detail: "portfolio.pin.changed",
      action: "pin",
      group: "Sentropic",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      revision: 1,
    });
    const unpinned = writePortfolioPin({
      configPath,
      target: "title:Sentropic",
      action: "unpin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
    });
    expect(unpinned.ok).toBe(true);
    expect(readGroups(configPath)[0]).toMatchObject({ pinned: [] });
    expect(readJournal(root)).toHaveLength(2);
  });

  it("resolves by ULID before title and rejects ambiguous titles", () => {
    const { configPath } = configWith([
      { id: "01ARZ3NDEKTSV4RRFFQ69G5FA0", title: "Dup", projects: [], pinned: [] },
      { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", title: "Dup", projects: [], pinned: [] },
    ]);
    const byId = writePortfolioPin({
      configPath,
      target: "id:01ARZ3NDEKTSV4RRFFQ69G5FA1",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "x",
    });
    expect(byId.ok).toBe(true);
    const ambiguous = writePortfolioPin({
      configPath,
      target: "Dup",
      action: "pin",
      convId: "bca01214-55f4-4ac1-912c-b5e57e389145",
      label: "y",
    });
    expect(ambiguous.ok).toBe(false);
    if (ambiguous.ok) throw new Error("expected ambiguity");
    expect(ambiguous.status).toBe("ambiguous");
  });

  it("refuses to remove the supervisor pin (managerConvId)", () => {
    const { configPath } = configWith([
      {
        title: "Transverse",
        permanent: true,
        managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
        projects: ["ubuntu"],
        open: true,
        pinned: [
          { convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" },
          { convId: "fc703350-bfba-4a32-97bf-ce7041335aba", label: "K8s" },
        ],
      },
    ]);
    const refused = writePortfolioPin({
      configPath,
      target: "Transverse",
      action: "unpin",
      convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected supervisor refusal");
    expect(refused.status).toBe("permanent");
    expect(refused.reason).toBe("supervisor-pin-cannot-be-removed");
    const allowed = writePortfolioPin({
      configPath,
      target: "Transverse",
      action: "unpin",
      convId: "fc703350-bfba-4a32-97bf-ce7041335aba",
    });
    expect(allowed.ok).toBe(true);
  });

  it("refuses duplicate convIds across groups", () => {
    const { configPath } = configWith([
      { title: "A", projects: ["a"], pinned: [{ convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "a" }] },
      { title: "B", projects: ["b"], pinned: [] },
    ]);
    const dup = writePortfolioPin({
      configPath,
      target: "B",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "b",
    });
    expect(dup.ok).toBe(false);
    if (dup.ok) throw new Error("expected duplicate refusal");
    expect(dup.reason).toContain("duplicate-convId");
  });

  it("enforces the expected-revision CAS", () => {
    const { configPath } = configWith([{ title: "A", projects: ["a"], pinned: [] }]);
    const first = writePortfolioPin({
      configPath,
      target: "A",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "a",
      expectedRevision: 0,
    });
    expect(first.ok).toBe(true);
    const stale = writePortfolioPin({
      configPath,
      target: "A",
      action: "pin",
      convId: "bca01214-55f4-4ac1-912c-b5e57e389145",
      label: "b",
      expectedRevision: 0,
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error("expected CAS refusal");
    expect(stale.reason).toContain("revision-mismatch");
    const fresh = writePortfolioPin({
      configPath,
      target: "A",
      action: "pin",
      convId: "bca01214-55f4-4ac1-912c-b5e57e389145",
      label: "b",
      expectedRevision: 1,
    });
    expect(fresh.ok).toBe(true);
  });

  it("updates managers[].pinned jointly for H2aGroup (restoreTarget required)", () => {
    const { configPath } = configWith([
      {
        schemaVersion: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FA0",
        name: "Sentropic",
        title: "Sentropic",
        owner: { iss: "o", sub: "s" },
        nodeId: "n",
        revision: "r",
        order: 1,
        open: true,
        permanent: false,
        projects: ["sentropic"],
        members: [{ tenantId: "t", workspaceId: "sentropic", home: true, status: "active" }],
        managers: [
          {
            tenantId: "t",
            agentRef: "21fe3355-ad7d-4071-a387-d54f58576693",
            roleRef: "conductor",
            assignmentRef: "asg-1",
            targetWorkspaceId: "sentropic",
            pinned: false,
          },
        ],
        pinned: [],
      },
    ]);
    const missing = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "Sentropic",
    });
    expect(missing.ok).toBe(false);
    const joint = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "pin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
      label: "Sentropic",
      restoreTarget: { workspaceId: "sentropic", scopeRef: "scope-1" },
    });
    expect(joint.ok).toBe(true);
    const groups = readGroups(configPath);
    const managers = groups[0]!["managers"] as Array<Record<string, unknown>>;
    expect(managers[0]).toMatchObject({
      pinned: true,
      restoreTarget: { workspaceId: "sentropic", scopeRef: "scope-1" },
    });
    expect(groups[0]!["pinned"]).toEqual([
      { convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "Sentropic" },
    ]);
    const unjoint = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "unpin",
      convId: "21fe3355-ad7d-4071-a387-d54f58576693",
    });
    expect(unjoint.ok).toBe(true);
    const after = readGroups(configPath);
    const managersAfter = after[0]!["managers"] as Array<Record<string, unknown>>;
    expect(managersAfter[0]).toMatchObject({ pinned: false });
    expect(managersAfter[0]).not.toHaveProperty("restoreTarget");
  });
});
