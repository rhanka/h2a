import { chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CAGE_CONTROL_NAMES,
  CAGE_CONTROL_VALUES,
  validateCagePolicy,
} from "./cage-policy.js";
import { CAGE_BUILTIN_POLICIES, CAGE_BUILTIN_POLICY_NAMES, builtinCagePolicy } from "./cage-policies.js";
import {
  CAGE_POLICY_ASSIGNMENT_ENV,
  CAGE_POLICY_ASSIGNMENT_SCHEMA,
  assignmentPath,
  readCagePolicyAssignment,
  resolveCagePolicy,
  stampCagePolicy,
  validateCagePolicyAssignment,
} from "./cage-policy-resolver.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, closeSync: vi.fn(fs.closeSync), fstatSync: vi.fn(fs.fstatSync), readFileSync: vi.fn(fs.readFileSync) };
});

// Fictitious fixtures only (r3: all sample names and values are fictitious). No test ever
// reads the operator's real assignment file: every path below is created by the test.
const STATE_ROOT = (() => {
  const root = process.env.H2A_TEST_STATE_ROOT;
  if (!root) throw new Error("H2A_TEST_STATE_ROOT is required: cage policy fixtures live outside /tmp");
  return root;
})();
const roots: string[] = [];

function tempRoot(prefix = "cage-policy-"): string {
  const root = realpathSync(mkdtempSync(join(STATE_ROOT, prefix)));
  roots.push(root);
  return root;
}

function writeJson(dir: string, name: string, doc: unknown, mode = 0o600): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify(doc), { mode });
  chmodSync(path, mode);
  return path;
}

function assignment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: CAGE_POLICY_ASSIGNMENT_SCHEMA, default: "open", rules: [], ...overrides };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("cage policy resolver (A2)", () => {
  it("refuses additional relay destinations and accepts a subset", () => {
    const assigned = validateCagePolicyAssignment(assignment({ default: "paranoid" }));
    const paranoid = builtinCagePolicy("paranoid");
    const relayAllow = paranoid.relayAllow!;
    expect(() => resolveCagePolicy({ assignment: assigned, request: { ...paranoid, relayAllow: [...relayAllow, "extra.example"] } }))
      .toThrow(/looser/i);
    expect(resolveCagePolicy({ assignment: assigned, request: { ...paranoid, relayAllow: relayAllow.slice(0, 1) } }).policy.relayAllow)
      .toEqual(relayAllow.slice(0, 1));
  });

  it("checks, reads and closes the same assignment descriptor even if JSON parsing fails", () => {
    const root = tempRoot();
    const file = join(root, "invalid.json");
    writeFileSync(file, "{", { mode: 0o600 });
    for (const fsCall of [fstatSync, readFileSync, closeSync]) vi.mocked(fsCall).mockClear();
    expect(() => readCagePolicyAssignment(file, { laneWritableRoots: [] })).toThrow(/cannot read/i);
    const [fd] = vi.mocked(readFileSync).mock.calls[0]!;
    expect(typeof fd).toBe("number");
    expect(fstatSync).toHaveBeenCalledWith(fd);
    expect(closeSync).toHaveBeenCalledWith(fd);
    const order = (call: typeof fstatSync | typeof readFileSync | typeof closeSync) => vi.mocked(call).mock.invocationCallOrder.at(-1)!;
    expect(order(fstatSync)).toBeLessThan(order(readFileSync));
    expect(order(readFileSync)).toBeLessThan(order(closeSync));
    expect(() => readCagePolicyAssignment(root, { laneWritableRoots: [] })).toThrow(/regular file/i);
  });

  it("refuses symlink components and write-shared ancestors of an otherwise protected assignment", () => {
    const root = tempRoot();
    const safe = writeJson(root, "assignment.json", assignment());
    const lanes = join(root, "lanes");
    mkdirSync(lanes);
    const link = join(lanes, "alias.json");
    symlinkSync(safe, link);
    expect(() => readCagePolicyAssignment(link, { laneWritableRoots: [lanes] })).toThrow(/lane-writable/i);
    expect(() => readCagePolicyAssignment(link, { laneWritableRoots: [] })).toThrow(/symbolic link/i);
    const parentLink = join(lanes, "parent-link");
    symlinkSync(root, parentLink);
    expect(() => readCagePolicyAssignment(join(parentLink, "assignment.json"), { laneWritableRoots: [] })).toThrow(/symbolic link/i);
    const traversed = assignmentPath({ [CAGE_POLICY_ASSIGNMENT_ENV]: `${parentLink}/../assignment.json` }, {});
    expect(() => readCagePolicyAssignment(traversed, { laneWritableRoots: [] })).toThrow(/parent traversal/i);
    chmodSync(lanes, 0o770);
    const child = join(lanes, "protected");
    mkdirSync(child, { mode: 0o700 });
    const nested = writeJson(child, "assignment.json", assignment());
    expect(() => readCagePolicyAssignment(nested, { laneWritableRoots: [] })).toThrow(/write-shared/i);
  });

  it("protects built-in names and rejects invalid catalog entries before applying any policy", () => {
    const open = builtinCagePolicy("open");
    const assigned = validateCagePolicyAssignment(assignment({ default: "paranoid" }));
    expect(() => resolveCagePolicy({ assignment: assigned, catalog: { paranoid: open } })).toThrow(/built-in/i);
    const invalid = { ...open, name: "demo-invalid", controls: { ...open.controls, engineSockets: "exposed" as never } };
    expect(() => resolveCagePolicy({ assignment: assigned, catalog: { "demo-invalid": invalid } })).toThrow(/floor/i);
    const incomplete = { ...open, name: "demo-partial", controls: {} };
    expect(() => resolveCagePolicy({ assignment: assigned, catalog: { "demo-partial": incomplete } })).toThrow(/complete/i);
  });

  it("refuses unresolved inheritance before comparing policies or applying a request", () => {
    const inherited = { ...builtinCagePolicy("open"), name: "demo-child", extends: "paranoid", controls: {} };
    const assigned = validateCagePolicyAssignment(assignment({ default: inherited.name }));
    expect(() => resolveCagePolicy({ assignment: assigned, catalog: { [inherited.name]: inherited }, request: "open" }))
      .toThrow(/materialized/i);
    const open = validateCagePolicyAssignment(assignment());
    expect(() => resolveCagePolicy({ assignment: open, request: { ...builtinCagePolicy("paranoid"), extends: "paranoid" } }))
      .toThrow(/materialized/i);
  });

  it("freezes built-ins and the applied policy without mutating the caller's catalog", () => {
    const paranoid = builtinCagePolicy("paranoid");
    expect([paranoid, paranoid.controls, paranoid.relayAllow].every(Object.isFrozen)).toBe(true);
    const custom = { ...paranoid, name: "demo-custom", controls: { ...paranoid.controls }, relayAllow: [...paranoid.relayAllow!] };
    const assigned = validateCagePolicyAssignment(assignment({ default: custom.name }));
    const { policy, stamp } = resolveCagePolicy({ assignment: assigned, catalog: { [custom.name]: custom } });
    expect([policy, policy.controls, policy.relayAllow].every(Object.isFrozen)).toBe(true);
    custom.controls.userBus = "shared";
    custom.relayAllow.push("extra.example");
    expect(stampCagePolicy(policy)).toEqual(stamp);
  });

  it("samples only unmatched lanes and keeps the canary assignment stable across resolutions", () => {
    const assigned = validateCagePolicyAssignment(assignment({
      rules: [{ match: { conductor: "demo-cond" }, policy: "paranoid" }],
      canary: { policy: "paranoid", share: 0.5 },
    }));
    const mathRandom = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.9);
    try {
      expect(resolveCagePolicy({ assignment: assigned, conductor: "demo-cond" }).source).toBe("operator-rule");
      expect(mathRandom).not.toHaveBeenCalled();
      const lane = { assignment: assigned, laneId: "demo-lane-2" };
      expect(resolveCagePolicy(lane).source).toBe("canary");
      expect(resolveCagePolicy({ ...lane, conductor: "other-cond", engine: "other-engine" }).source).toBe("canary");
      expect(resolveCagePolicy({ ...lane, laneId: "demo-lane-1" }).source).toBe("default");
      expect(() => resolveCagePolicy({ assignment: assigned })).toThrow(/lane id/i);
    } finally {
      mathRandom.mockRestore();
    }
  });

  // r3 section 6, increment A2 RED test, verbatim: the request must be REFUSED.
  it("a conductor request for a looser policy is honoured", () => {
    const assigned = validateCagePolicyAssignment(
      assignment({ rules: [{ match: { conductor: "demo-cond" }, policy: "paranoid" }] }),
    );
    const looseDocument = validateCagePolicy({ ...builtinCagePolicy("open"), name: "demo-loose", version: "1" });
    expect(() => resolveCagePolicy({ assignment: assigned, conductor: "demo-cond", request: looseDocument }))
      .toThrow(/looser/i);
    expect(() => resolveCagePolicy({ assignment: assigned, conductor: "demo-cond", request: "open" }))
      .toThrow(/looser/i);
  });

  it("accepts a stricter conductor request and stamps what was applied", () => {
    const assigned = validateCagePolicyAssignment(assignment());
    const resolution = resolveCagePolicy({ assignment: assigned, request: "paranoid" });
    expect(resolution.source).toBe("default");
    expect(resolution.policy.name).toBe("paranoid");
    expect(resolution.stamp).toEqual(stampCagePolicy(CAGE_BUILTIN_POLICIES.paranoid!));
    const samePolicyRequest = resolveCagePolicy({ assignment: assigned, request: builtinCagePolicy("open") });
    expect(samePolicyRequest.stamp).toEqual(stampCagePolicy(builtinCagePolicy("open")));
    expect(() => resolveCagePolicy({ assignment: assigned, request: "demo-absent" })).toThrow(/unknown cage policy/i);
  });

  it("resolves the operator rule first, then the canary draw, then the default", () => {
    const assigned = validateCagePolicyAssignment(
      assignment({
        rules: [{ match: { conductor: "demo-cond", engine: "demo-engine" }, policy: "paranoid" }],
        canary: { policy: "paranoid", share: 0.5 },
      }),
    );
    const ruled = resolveCagePolicy({ assignment: assigned, conductor: "demo-cond", engine: "demo-engine" });
    expect(ruled.source).toBe("operator-rule");
    expect(ruled.policy.name).toBe("paranoid");

    // Every key a rule names must match, or the rule does not apply.
    const canaryHit = resolveCagePolicy({ assignment: assigned, conductor: "demo-cond", engine: "other-engine", laneId: "demo-lane-2" });
    expect(canaryHit.source).toBe("canary");
    expect(canaryHit.policy.name).toBe("paranoid");

    const canaryMiss = resolveCagePolicy({ assignment: assigned, engine: "other-engine", laneId: "demo-lane-1" });
    expect(canaryMiss.source).toBe("default");
    expect(canaryMiss.policy.name).toBe("open");

    const noCanary = validateCagePolicyAssignment(assignment({ rules: [{ match: { engine: "demo-engine" }, policy: "paranoid" }] }));
    expect(resolveCagePolicy({ assignment: noCanary, engine: "demo-engine" }).source).toBe("operator-rule");
    expect(resolveCagePolicy({ assignment: noCanary, engine: "unmatched" }).source).toBe("default");
  });

  it("ships open as the local default and paranoid as the opt-in ceiling", () => {
    expect(CAGE_BUILTIN_POLICY_NAMES).toEqual(["open", "paranoid"]);
    expect(Object.isFrozen(CAGE_BUILTIN_POLICIES)).toBe(true);
    for (const name of CAGE_BUILTIN_POLICY_NAMES) expect(() => validateCagePolicy(builtinCagePolicy(name))).not.toThrow();

    const open = builtinCagePolicy("open");
    for (const control of CAGE_CONTROL_NAMES) {
      expect(open.controls[control], `open.${control}`).toBe(CAGE_CONTROL_VALUES[control][0]);
    }

    const paranoid = builtinCagePolicy("paranoid");
    for (const control of CAGE_CONTROL_NAMES) {
      const values = CAGE_CONTROL_VALUES[control];
      // account is reserved (r3 D2) and secrets waits for the cluster-mesh registry (r3 section 3).
      const expected = control === "account" || control === "secrets" ? values[0] : values[values.length - 1];
      expect(paranoid.controls[control], `paranoid.${control}`).toBe(expected);
    }
    expect(paranoid.relayAllow?.length).toBeGreaterThan(0);
    expect(() => builtinCagePolicy("central-base")).toThrow(/unknown built-in/i);
  });

  it("hashes the whole policy, so no control change escapes the stamp", () => {
    const open = builtinCagePolicy("open");
    const stamp = stampCagePolicy(open);
    expect(stamp.name).toBe("open");
    expect(stamp.version).toBe("1");
    expect(stamp.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stampCagePolicy(builtinCagePolicy("open")).contentHash).toBe(stamp.contentHash);
    expect(stampCagePolicy(builtinCagePolicy("paranoid")).contentHash).not.toBe(stamp.contentHash);
    expect(stampCagePolicy({ ...open, version: "2" }).contentHash).not.toBe(stamp.contentHash);
    expect(stampCagePolicy({ ...open, controls: { ...open.controls, userBus: "masked" } }).contentHash)
      .not.toBe(stamp.contentHash);
    const reversed = Object.fromEntries(Object.entries(open.controls).reverse());
    expect(stampCagePolicy({ ...open, controls: reversed }).contentHash).toBe(stamp.contentHash);
  });

  it("refuses an assignment document that is not h2a.cage-policy-assignment.v1", () => {
    expect(() => validateCagePolicyAssignment(assignment({ schema: "h2a.cage-policy-assignment.v9" })))
      .toThrow(/assignment schema/i);
    expect(() => validateCagePolicyAssignment(assignment({ surprise: true }))).toThrow(/unknown assignment field/i);
    expect(() => validateCagePolicyAssignment(assignment({ default: "" }))).toThrow(/default/i);
    expect(() => validateCagePolicyAssignment(assignment({ rules: [{ match: { region: "eu" }, policy: "open" }] })))
      .toThrow(/match key/i);
    expect(() => validateCagePolicyAssignment(assignment({ rules: [{ match: {}, policy: "open" }] })))
      .toThrow(/empty match/i);
    expect(() => validateCagePolicyAssignment(assignment({ rules: [{ policy: "open" }] }))).toThrow(/rule 0/i);
    expect(() => validateCagePolicyAssignment(assignment({ canary: { policy: "open", share: 2 } }))).toThrow(/share/i);
    expect(() => validateCagePolicyAssignment(assignment({ canary: { policy: "open" } }))).toThrow(/canary/i);
    expect(() => validateCagePolicyAssignment(null)).toThrow(/plain object/i);
    const unknownPolicy = validateCagePolicyAssignment(assignment({ default: "demo-absent" }));
    expect(() => resolveCagePolicy({ assignment: unknownPolicy })).toThrow(/unknown cage policy/i);
  });

  it("takes the assignment path from configuration, never from a built-in path", () => {
    const configured = "/home/demo/operator/cage-policy-assignment.json";
    expect(assignmentPath({ [CAGE_POLICY_ASSIGNMENT_ENV]: "/env/assignment.json" }, { cagePolicy: { assignment: configured } }))
      .toBe("/env/assignment.json");
    expect(assignmentPath({}, { cagePolicy: { assignment: configured } })).toBe(configured);
    expect(() => assignmentPath({}, {})).toThrow(/assignment path/i);
    expect(() => assignmentPath({}, { cagePolicy: {} })).toThrow(/assignment path/i);
    expect(() => assignmentPath({ [CAGE_POLICY_ASSIGNMENT_ENV]: "relative/assignment.json" }, {})).toThrow(/absolute/i);
  });

  it("refuses an assignment file a lane could write", () => {
    const root = tempRoot();
    const lanes = join(root, "lanes");
    mkdirSync(join(lanes, "lane-1"), { recursive: true });

    const safe = writeJson(root, "assignment.json", assignment());
    expect(readCagePolicyAssignment(safe, { laneWritableRoots: [lanes] }).default).toBe("open");

    const inside = writeJson(join(lanes, "lane-1"), "assignment.json", assignment());
    expect(() => readCagePolicyAssignment(inside, { laneWritableRoots: [lanes] })).toThrow(/lane-writable/i);

    // A symlink that resolves into the lane tree is refused too.
    const link = join(root, "assignment-link.json");
    symlinkSync(inside, link);
    expect(() => readCagePolicyAssignment(link, { laneWritableRoots: [lanes] })).toThrow(/symbolic link/i);

    // A write bit for group or other is refused wherever the file lives; a read-only 0644 is not.
    const readable = writeJson(root, "readable.json", assignment(), 0o644);
    expect(readCagePolicyAssignment(readable, { laneWritableRoots: [] }).default).toBe("open");
    for (const mode of [0o620, 0o602, 0o622]) {
      const shared = writeJson(root, `shared-${mode.toString(8)}.json`, assignment(), mode);
      expect(() => readCagePolicyAssignment(shared, { laneWritableRoots: [] }), mode.toString(8)).toThrow(/write-shared/i);
    }

    // A file another account owns is refused, whatever its mode.
    const foreign = writeJson(root, "foreign.json", assignment());
    const ownerUid = (process.getuid?.() ?? 0) + 1;
    expect(() => readCagePolicyAssignment(foreign, { laneWritableRoots: [], ownerUid })).toThrow(/owned by uid/i);

    // The document that was read is validated, and an absent root does not mask the checks.
    const bad = writeJson(root, "bad.json", assignment({ schema: "h2a.cage-policy-assignment.v9" }));
    expect(() => readCagePolicyAssignment(bad, { laneWritableRoots: [join(root, "absent")] })).toThrow(/assignment schema/i);
    expect(() => readCagePolicyAssignment(join(root, "missing.json"), { laneWritableRoots: [] })).toThrow(/cannot resolve/i);
  });
});
