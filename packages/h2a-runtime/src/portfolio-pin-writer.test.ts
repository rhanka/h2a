/**
 * L5 atomic pin writer: pin/unpin through the single locked writer with
 * `opId`, revision CAS, recoverable `portfolio.pin.changed` journal, and
 * joint `managers[].pinned` / `pinned[]` updates for `H2aGroup`.
 * Never lifts a manual owner stop. Isolated scratch only.
 */
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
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

describe("confirmed conductor replacement", () => {
  const lead = { convId: "former", label: "Lead", role: "conductor", profile: "orchard" };
  const receiver = { convId: "next", label: "Incoming", profile: "seed" };
  const other = { convId: "other", label: "Other" };
  const restoreTarget = { workspaceId: "orchard", scopeRef: "branch" };
  const source = {
    tenantId: "example", agentRef: lead.convId, assignmentRef: "assignment-former", roleRef: "conductor",
    profileRef: "fruit", targetWorkspaceId: "orchard", pinned: true, restoreTarget,
  };
  const target = { ...source, agentRef: receiver.convId, assignmentRef: "assignment-next" };
  const group = {
    schemaVersion: 1, id: "01ARZ3NDEKTSV4RRFFQ69G5FA0", name: "Orchard", title: "Orchard",
    owner: { iss: "example", sub: "gardener" }, nodeId: "node", revision: "r1", order: 1,
    open: true, permanent: false, projects: ["orchard"],
    members: [{ tenantId: "example", workspaceId: "orchard", home: true, status: "active" }],
    pinned: [lead], managers: [source],
  };
  function replace(configPath: string) {
    return writePortfolioPin({ configPath, action: "replace", convId: lead.convId, replacement: receiver.convId });
  }
  function refuses(groups: unknown[], reason?: string) {
    const { root, configPath } = configWith(groups);
    const original = readFileSync(configPath, "utf8");
    expect(replace(configPath)).toMatchObject({ ok: false, ...(reason ? { reason } : {}) });
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(existsSync(join(root, "cfg", "policy-journal.jsonl"))).toBe(false);
  }

  const proof = {
    id: "forward", scope: "ws:example", localCloneKey: "clone:one", cwd: "/example/orchard",
    sourceRun: "first", receiverRun: "second", claim: "a", claimedAt: "b",
  };
  const back = {
    ...proof, id: "return", reverseOf: proof.id, sourceRun: "second", receiverRun: "first", claim: "b", claimedAt: "c",
  };
  const forward = (configPath: string) => writePortfolioPin({
    configPath, action: "replace", convId: lead.convId, replacement: receiver.convId, switchProof: proof,
  });
  const undo = (configPath: string, switchProof = back) => writePortfolioPin({
    configPath, action: "replace", convId: receiver.convId, replacement: lead.convId, switchProof,
  });

  it("restores exact v1 manager images only for the same lineage and direction", () => {
    const original = { ...group, pinned: [receiver, other, lead], managers: [target, source] };
    const { root, configPath } = configWith([original]);
    expect(forward(configPath)).toMatchObject({ changed: true });
    const after = readGroups(configPath);
    for (const change of [{ reverseOf: "unknown" }, { scope: "elsewhere" }, { sourceRun: "different" },
      { receiverRun: "different" }, { claim: "new" }, { localCloneKey: "other" }, { id: proof.id }]) {
      expect(undo(configPath, { ...back, ...change })).toMatchObject({ ok: false });
      expect(readGroups(configPath)).toEqual(after);
    }
    const entries = readJournal(root);
    expect(entries[0]!.pane).toMatchObject({
      ...proof, convId: "former", replacement: "next", before: original, after: after[0],
      layoutRevision: expect.any(String), postRevision: expect.any(String),
    });
    expect(undo(configPath)).toMatchObject({ changed: true });
    expect(readGroups(configPath)).toEqual([original]);
    expect(undo(configPath)).toMatchObject({ changed: false });
    expect(undo(configPath, { ...back, id: "another" })).toMatchObject({ ok: false });
    expect(forward(configPath)).toMatchObject({ changed: false });
    expect(readGroups(configPath)).toEqual([original]);
  });

  it.each(["before", "after", "drift"])("reconciles a staged receipt at the %s image", image => {
    const { root, configPath } = configWith([group]);
    const before = readFileSync(configPath, "utf8");
    forward(configPath);
    const after = readFileSync(configPath, "utf8");
    const journal = join(root, "cfg", "policy-journal.jsonl");
    const [stage] = readJournal(root);
    writeFileSync(journal, JSON.stringify(stage) + "\n");
    if (image === "before") writeFileSync(configPath, before);
    if (image === "drift") writeFileSync(configPath, before.replace("Lead", "Edited"));
    const retry = forward(configPath);
    if (image === "drift") {
      expect(retry.ok).toBe(false);
      expect(readFileSync(configPath, "utf8")).toContain("Edited");
      expect(readJournal(root)).toHaveLength(1);
    } else {
      expect(retry.ok).toBe(true);
      expect(readFileSync(configPath, "utf8")).toBe(after);
      expect(readJournal(root)).toHaveLength(2);
      expect(undo(configPath)).toMatchObject({ changed: true });
      expect(readGroups(configPath)).toEqual([group]);
    }
  });

  it.each(["before", "after"])("retries the same handback at its %s image", image => {
    const original = { ...group, pinned: [receiver, other, lead], managers: [target, source] };
    const { root, configPath } = configWith([original]);
    forward(configPath);
    const switched = readFileSync(configPath, "utf8");
    expect(undo(configPath)).toMatchObject({ changed: true });
    const path = join(root, "cfg", "policy-journal.jsonl");
    const staged = readFileSync(path, "utf8").trim().split("\n").slice(0, -1);
    writeFileSync(path, staged.join("\n") + "\n");
    if (image === "before") writeFileSync(configPath, switched);
    expect(undo(configPath)).toMatchObject({ ok: true, changed: image === "before" });
    expect(undo(configPath)).toMatchObject({ ok: true, changed: false });
    expect(readJournal(root)).toHaveLength(4);
    expect(readGroups(configPath)).toEqual([original]);
  });

  it("does not classify missing manager references as supervisor protection", () => {
    refuses([group, { title: "Other", managers: [{ agentRef: receiver.convId }] }], "cross-group-manager");
  });

  it("newReceiverRetargetsV1Manager", () => {
    const { root, configPath } = configWith([group]);
    expect(replace(configPath)).toMatchObject({ ok: true, changed: true });
    expect(readGroups(configPath)).toEqual([{
      ...group, pinned: [{ ...lead, convId: "next" }], managers: [{ ...source, agentRef: "next" }],
    }]);
    expect(readJournal(root)).toMatchObject([{
      action: "replace", groupKey: "id:" + group.id, convId: "former", replacement: "next",
      before: { pins: [{ index: 0, pin: lead }], managers: [{ index: 0, manager: source }] },
    }]);
    expect(replace(configPath)).toMatchObject({ status: "not-found" });
    expect(readJournal(root)).toHaveLength(1);
  });

  it("protectedReplacementNeverCoalesces", () => {
    for (const pin of [receiver, lead]) {
      const pinned = [receiver, lead, other];
      const reason = "supervisor-pin-cannot-be-removed";
      refuses([{ title: "Garden", pinned, managerConvId: pin.convId }], reason);
      const supervisor = pin === receiver ? target : source;
      refuses([{
        ...group, permanent: true, managerConvId: other.convId, pinned,
        supervisorAssignmentRef: supervisor.assignmentRef,
        managers: [source, target].map(m => m === supervisor ? { ...m, targetWorkspaceId: null } : m),
      }], reason);
      refuses([group, { title: "Garden", pinned: [pin] }], "duplicate-convId:" + pin.convId);
      refuses([{ ...group, pinned: [...pinned, pin] }], "duplicate-convId:" + pin.convId);
    }
  });

  it("preserves both original slots and manager records when coalescing", () => {
    const tail = { convId: "tail", label: "Last" };
    const original = { ...group, pinned: [receiver, other, lead, tail], managers: [target, source] };
    const { root, configPath } = configWith([original]);
    expect(replace(configPath)).toMatchObject({ ok: true, changed: true });
    const { restoreTarget: _, ...prior } = source;
    expect(readGroups(configPath)).toEqual([{
      ...original, pinned: [other, { ...lead, convId: "next" }, tail],
      managers: [target, { ...prior, pinned: false }],
    }]);
    expect(readJournal(root)[0]!.before).toEqual({
      pins: [{ index: 0, pin: receiver }, { index: 2, pin: lead }],
      managers: [{ index: 0, manager: target }, { index: 1, manager: source }],
    });
  });

  it("sets both receiver fields together for an unpinned compatible manager", () => {
    const { restoreTarget: _, ...prior } = source;
    const { restoreTarget: __, ...next } = target;
    const { configPath } = configWith([{ ...group, managers: [source, { ...next, pinned: false }] }]);
    expect(replace(configPath)).toMatchObject({ ok: true });
    expect(readGroups(configPath)[0]!.managers).toEqual([{ ...prior, pinned: false }, target]);
  });

  it("coalesces a later legacy pin without losing custom metadata or sibling order", () => {
    const incoming = { ...receiver, color: "blue" };
    const original = { title: "Garden", pinned: [lead, other, incoming] };
    const { root, configPath } = configWith([original]);
    expect(replace(configPath)).toMatchObject({ ok: true, groupKey: "title:Garden" });
    expect(readGroups(configPath)).toEqual([{ ...original, pinned: [{ ...lead, convId: "next" }, other] }]);
    expect(readJournal(root)[0]!.before).toEqual({
      pins: [{ index: 0, pin: lead }, { index: 2, pin: incoming }], managers: [],
    });
  });

  it("rejects ambiguous joins, invalid schemas and changes of mandate", () => {
    for (const managers of [
      [], [source, { ...source, assignmentRef: "another" }],
      [{ ...source, roleRef: "worker" }], [{ ...source, restoreTarget: { ...restoreTarget, workspaceId: "other" } }],
      [{ ...source, assignmentRef: "next" }], [{ ...source, agentRef: "unknown", assignmentRef: "former" }],
      [source, { ...target, assignmentRef: "former" }], [source, { ...target, assignmentRef: source.assignmentRef }],
      [source, { ...target, tenantId: "different" }], [source, { ...target, targetWorkspaceId: "other" }],
      [source, { ...target, roleRef: "worker" }], [source, { ...target, pinned: false }],
      [source, { ...target, restoreTarget: { ...restoreTarget, scopeRef: "other" } }],
    ]) refuses([{ ...group, pinned: managers.length > 1 ? [lead, receiver] : [lead], managers }]);
    refuses([{ ...group, managers: [source, target] }]);
    refuses([{ ...group, managers: [source, { ...source, assignmentRef: "another" }] }]);
    refuses([{ ...group, managers: [source, { ...target, agentRef: "other", assignmentRef: "next" }] }]);
    refuses([{ ...group, members: [] }]);
    refuses([{ ...group, members: [{ ...group.members[0], status: "inactive" }] }]);
    refuses([{ ...group, order: -1 }]);
  });
});

describe("L5 pin writer", () => {
  it("should change only the pin label when renaming an unversioned pin", () => {
    const pin = {
      convId: "f0000000-0000-4000-8000-000000000150", label: "Orchard lead",
      role: "CONTROL", profile: "controle-poste",
    };
    const group = { title: "Example project", projects: ["orchard"], pinned: [pin] };
    const { configPath } = configWith([group]);
    const label = "Orchard supervisor";
    expect(writePortfolioPin({
      configPath, target: group.title, action: "pin", convId: pin.convId, label,
    })).toMatchObject({ ok: true, changed: true });
    expect(readGroups(configPath)).toEqual([{ ...group, pinned: [{ ...pin, label }] }]);
  });

  it("pins and unpins with opId, revision journal, and preserved siblings", () => {
    const { root, configPath } = configWith([
      { title: "Sentropic", projects: ["sentropic"], open: true, pinned: [], extra: 1 },
      { title: "Autres", projects: [], open: false },
    ]);
    const pinned = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "pin",
      convId: "f0000000-0000-4000-8000-000000000149",
      label: "Sentropic",
    });
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) throw new Error("pin failed");
    expect(pinned.changed).toBe(true);
    expect(pinned.opId).toMatch(/^pin-/);
    const groups = readGroups(configPath);
    expect(groups[0]).toMatchObject({
      extra: 1,
      pinned: [{ convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" }],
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
      convId: "f0000000-0000-4000-8000-000000000149",
      revision: 1,
    });
    const unpinned = writePortfolioPin({
      configPath,
      target: "title:Sentropic",
      action: "unpin",
      convId: "f0000000-0000-4000-8000-000000000149",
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
      convId: "f0000000-0000-4000-8000-000000000149",
      label: "x",
    });
    expect(byId.ok).toBe(true);
    const ambiguous = writePortfolioPin({
      configPath,
      target: "Dup",
      action: "pin",
      convId: "f0000000-0000-4000-8000-000000000821",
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
        managerConvId: "f0000000-0000-4000-8000-000000000931",
        projects: ["ubuntu"],
        open: true,
        pinned: [
          { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
          { convId: "f0000000-0000-4000-8000-000000001074", label: "K8s" },
        ],
      },
    ]);
    const refused = writePortfolioPin({
      configPath,
      target: "Transverse",
      action: "unpin",
      convId: "f0000000-0000-4000-8000-000000000931",
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected supervisor refusal");
    expect(refused.status).toBe("permanent");
    expect(refused.reason).toBe("supervisor-pin-cannot-be-removed");
    const allowed = writePortfolioPin({
      configPath,
      target: "Transverse",
      action: "unpin",
      convId: "f0000000-0000-4000-8000-000000001074",
    });
    expect(allowed.ok).toBe(true);
  });

  it("refuses duplicate convIds across groups", () => {
    const { configPath } = configWith([
      { title: "A", projects: ["a"], pinned: [{ convId: "f0000000-0000-4000-8000-000000000149", label: "a" }] },
      { title: "B", projects: ["b"], pinned: [] },
    ]);
    const dup = writePortfolioPin({
      configPath,
      target: "B",
      action: "pin",
      convId: "f0000000-0000-4000-8000-000000000149",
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
      convId: "f0000000-0000-4000-8000-000000000149",
      label: "a",
      expectedRevision: 0,
    });
    expect(first.ok).toBe(true);
    const stale = writePortfolioPin({
      configPath,
      target: "A",
      action: "pin",
      convId: "f0000000-0000-4000-8000-000000000821",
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
      convId: "f0000000-0000-4000-8000-000000000821",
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
            agentRef: "f0000000-0000-4000-8000-000000000149",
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
      convId: "f0000000-0000-4000-8000-000000000149",
      label: "Sentropic",
    });
    expect(missing.ok).toBe(false);
    const joint = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "pin",
      convId: "f0000000-0000-4000-8000-000000000149",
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
      { convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" },
    ]);
    const unjoint = writePortfolioPin({
      configPath,
      target: "Sentropic",
      action: "unpin",
      convId: "f0000000-0000-4000-8000-000000000149",
    });
    expect(unjoint.ok).toBe(true);
    const after = readGroups(configPath);
    const managersAfter = after[0]!["managers"] as Array<Record<string, unknown>>;
    expect(managersAfter[0]).toMatchObject({ pinned: false });
    expect(managersAfter[0]).not.toHaveProperty("restoreTarget");
  });

  it("retools a permanent v1 supervisor pin in place (convId, profile, managerConvId, managers[])", () => {
    const oldId = "c0000000-0000-4000-8000-000000000001";
    const newId = "c0000000-0000-4000-8000-000000000002";
    const { root, configPath } = configWith([
      {
        schemaVersion: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
        name: "Demo",
        title: "Demo",
        owner: { iss: "example", sub: "owner" },
        nodeId: "node-1",
        revision: "r1",
        order: 1,
        open: true,
        permanent: true,
        supervisorAssignmentRef: "asg-sup",
        managerConvId: oldId,
        projects: ["demo"],
        members: [{ tenantId: "t", workspaceId: "demo", home: true, status: "active" }],
        managers: [
          {
            tenantId: "t",
            agentRef: oldId,
            roleRef: "conductor",
            profileRef: "claude",
            assignmentRef: "asg-sup",
            targetWorkspaceId: null,
            pinned: true,
            restoreTarget: { workspaceId: "demo", scopeRef: "scope-1" },
          },
        ],
        pinned: [{ convId: oldId, label: "demo", role: "conductor", profile: "claude" }],
      },
    ]);
    const res = writePortfolioPin({
      configPath,
      action: "retool",
      convId: oldId,
      newConvId: newId,
      profile: "muse",
    });
    expect(res).toMatchObject({ ok: true, status: "saved", changed: true });
    const g = readGroups(configPath)[0]!;
    expect(g["managerConvId"]).toBe(newId);
    expect(g["pinned"]).toEqual([{ convId: newId, label: "demo", role: "conductor", profile: "muse" }]);
    expect((g["managers"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      agentRef: newId,
      profileRef: "muse",
      assignmentRef: "asg-sup",
      pinned: true,
      restoreTarget: { workspaceId: "demo", scopeRef: "scope-1" },
    });
    expect(readJournal(root).at(-1)).toMatchObject({
      detail: "portfolio.pin.changed",
      action: "retool",
      convId: oldId,
      newConvId: newId,
      profile: "muse",
    });
    const idem = writePortfolioPin({
      configPath,
      action: "retool",
      convId: newId,
      newConvId: newId,
      profile: "muse",
    });
    expect(idem).toMatchObject({ ok: true, status: "saved", changed: false });
  });

  it("retools profile/profileRef without changing convId and refuses duplicate newConvId", () => {
    const oldId = "c0000000-0000-4000-8000-000000000010";
    const takenId = "c0000000-0000-4000-8000-000000000011";
    const { configPath } = configWith([
      {
        title: "Ops",
        managerConvId: oldId,
        pinned: [
          { convId: oldId, label: "ops", role: "conductor", profile: "claude" },
          { convId: takenId, label: "other", profile: "codex" },
        ],
        managers: [{ agentRef: oldId, profileRef: "claude", roleRef: "conductor" }],
      },
    ]);
    const dup = writePortfolioPin({
      configPath,
      action: "retool",
      convId: oldId,
      newConvId: takenId,
      profile: "vibe",
    });
    expect(dup).toMatchObject({ ok: false, status: "ambiguous" });
    const profileOnly = writePortfolioPin({
      configPath,
      action: "retool",
      convId: oldId,
      profile: "agy",
    });
    expect(profileOnly).toMatchObject({ ok: true, status: "saved", changed: true });
    const g = readGroups(configPath)[0]!;
    expect(g["managerConvId"]).toBe(oldId);
    expect((g["pinned"] as Array<Record<string, unknown>>)[0]).toEqual({
      convId: oldId, label: "ops", role: "conductor", profile: "agy",
    });
    expect((g["managers"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      agentRef: oldId, profileRef: "agy",
    });
  });

  it("dryRun retool validates feasibility (including duplicate newConvId) without writing config or journal", () => {
    const oldId = "c0000000-0000-4000-8000-000000000020";
    const newId = "c0000000-0000-4000-8000-000000000021";
    const takenId = "c0000000-0000-4000-8000-000000000022";
    const { root, configPath } = configWith([
      {
        title: "Ops",
        managerConvId: oldId,
        pinned: [
          { convId: oldId, label: "ops", role: "conductor", profile: "claude" },
          { convId: takenId, label: "other", profile: "codex" },
        ],
        managers: [{ agentRef: oldId, profileRef: "claude", roleRef: "conductor" }],
      },
    ]);
    const before = readFileSync(configPath, "utf8");
    const feasible = writePortfolioPin({
      configPath, action: "retool", convId: oldId, newConvId: newId, profile: "muse", dryRun: true,
    });
    expect(feasible).toMatchObject({ ok: true, status: "saved", changed: true });
    const duplicate = writePortfolioPin({
      configPath, action: "retool", convId: oldId, newConvId: takenId, profile: "muse", dryRun: true,
    });
    expect(duplicate).toMatchObject({ ok: false, status: "ambiguous" });
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(existsSync(join(root, "cfg", "policy-journal.jsonl"))).toBe(false);
  });
});
