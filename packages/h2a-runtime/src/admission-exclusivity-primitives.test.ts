import { describe, expect, it } from "vitest";
import {
  addUnique,
  closedObj,
  isArr,
  isBool,
  isCanonicalAbsolutePath,
  isCgroup,
  isDenseClosedArray,
  isDigest,
  isIn,
  isInt,
  isLit,
  isNonNeg,
  isObj,
  isStr,
  isWin,
  opt,
  parseMap,
  uniqStrs,
} from "./admission-exclusivity-primitives.js";

describe("admission-exclusivity-primitives", () => {
  it("accepts only own enumerable data properties and never invokes accessors or proxies", () => {
    const spec = { id: isStr, flag: isBool, note: opt(isStr) };

    expect(closedObj({ id: "a", flag: true }, spec)).toBe(true);
    expect(closedObj({ id: "a", flag: false, note: "ok" }, spec)).toBe(true);
    expect(closedObj({ id: "a", flag: true, note: undefined }, spec)).toBe(true);
    expect(closedObj(Object.freeze({ id: "a", flag: true }), spec)).toBe(true);

    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto["id"] = "a";
    nullProto["flag"] = true;
    expect(closedObj(nullProto, spec)).toBe(true);

    // Throwing getter on expected required field is refused without being invoked.
    let getterCalls = 0;
    const throwingReq = { flag: true };
    Object.defineProperty(throwingReq, "id", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("getter must not run");
      },
    });
    expect(closedObj(throwingReq, spec)).toBe(false);
    expect(getterCalls).toBe(0);

    // Non-throwing getter returning a valid value is also refused without execution.
    const benignGetter = { flag: true };
    Object.defineProperty(benignGetter, "id", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "a";
      },
    });
    expect(closedObj(benignGetter, spec)).toBe(false);
    expect(getterCalls).toBe(0);

    // Throwing getter on optional field or unexpected field is refused without execution.
    const throwingOpt = { id: "a", flag: true };
    Object.defineProperty(throwingOpt, "note", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("optional getter must not run");
      },
    });
    expect(closedObj(throwingOpt, spec)).toBe(false);
    expect(getterCalls).toBe(0);

    const throwingExtra = { id: "a", flag: true };
    Object.defineProperty(throwingExtra, "extra", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("extra getter must not run");
      },
    });
    expect(closedObj(throwingExtra, spec)).toBe(false);
    expect(getterCalls).toBe(0);

    // Setter-only accessor and non-enumerable own data property are refused.
    const setterOnly = { flag: true };
    Object.defineProperty(setterOnly, "id", { enumerable: true, set() {} });
    expect(closedObj(setterOnly, spec)).toBe(false);

    const nonEnum = { flag: true };
    Object.defineProperty(nonEnum, "id", { enumerable: false, value: "a" });
    expect(closedObj(nonEnum, spec)).toBe(false);

    // Symbol key, custom prototype, nested accessor, and Proxy are refused without trap invocation.
    const withSym: Record<string | symbol, unknown> = { id: "a", flag: true };
    withSym[Symbol("s")] = 1;
    expect(closedObj(withSym, spec)).toBe(false);

    const inherited = Object.create({ id: "a", flag: true });
    expect(closedObj(inherited, spec)).toBe(false);

    let proxyTrapCalls = 0;
    const proxied = new Proxy(
      { id: "a", flag: true },
      {
        get(t, p, r) {
          proxyTrapCalls += 1;
          return Reflect.get(t, p, r);
        },
        ownKeys(t) {
          proxyTrapCalls += 1;
          return Reflect.ownKeys(t);
        },
      },
    );
    expect(closedObj(proxied, spec)).toBe(false);
    expect(proxyTrapCalls).toBe(0);

    const nestedSpec = { inner: isObj(spec) };
    expect(closedObj({ inner: throwingReq }, nestedSpec)).toBe(false);
    expect(getterCalls).toBe(0);
  });

  it("requires dense closed arrays with no holes, no extra own properties, and no accessor elements", () => {
    expect(isDenseClosedArray([], 0, 4)).toBe(true);
    expect(isDenseClosedArray(["a", "b"], 1, 4)).toBe(true);
    expect(isDenseClosedArray(Object.freeze(["a"]), 0, 4)).toBe(true);
    expect(isDenseClosedArray([], 1, 4)).toBe(false);
    expect(isDenseClosedArray(["a", "b"], 0, 1)).toBe(false);

    // Sparse arrays (holes) are rejected by isDenseClosedArray, isArr, uniqStrs, and parseMap.
    const sparseLeading: string[] = [];
    sparseLeading[1] = "stack-1";
    const sparseMiddle = ["a", , "b"];
    const sparseEmpty = new Array(2);
    const sparseWithExtra = [] as unknown as string[] & { extra?: string };
    sparseWithExtra[1] = "a";
    sparseWithExtra.extra = "compensate-ownkeys-count";

    for (const s of [sparseLeading, sparseMiddle, sparseEmpty, sparseWithExtra]) {
      expect(isDenseClosedArray(s, 0, 16)).toBe(false);
      expect(isArr<string>()(s)).toBe(false);
      expect(uniqStrs(16)(s)).toBe(false);
    }

    // Valid dense array carrying unexpected string, non-enumerable, or symbol property is rejected.
    const extraProp = Object.assign(["a", "b"], { unexpected: 1 });
    const hiddenProp = ["a", "b"];
    Object.defineProperty(hiddenProp, "hidden", { enumerable: false, value: 1 });
    const symProp = ["a", "b"] as string[] & Record<symbol, unknown>;
    symProp[Symbol("extra")] = 1;

    for (const bad of [extraProp, hiddenProp, symProp]) {
      expect(isDenseClosedArray(bad, 0, 16)).toBe(false);
      expect(isArr<string>()(bad)).toBe(false);
      expect(uniqStrs(16)(bad)).toBe(false);
    }

    // Array element getter is refused without executing the getter.
    let getterCalls = 0;
    const getterArr: unknown[] = [];
    Object.defineProperty(getterArr, "0", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("array element getter must not run");
      },
    });
    expect(isDenseClosedArray(getterArr, 0, 16)).toBe(false);
    expect(uniqStrs(16)(getterArr)).toBe(false);
    expect(getterCalls).toBe(0);

    // Array subclass and Proxy array are refused.
    class CustomArray extends Array<string> {}
    const sub = new CustomArray();
    sub.push("a");
    expect(isDenseClosedArray(sub, 0, 16)).toBe(false);

    let proxyCalls = 0;
    const proxyArr = new Proxy(["a"], {
      get(t, p, r) {
        proxyCalls += 1;
        return Reflect.get(t, p, r);
      },
    });
    expect(isDenseClosedArray(proxyArr, 0, 16)).toBe(false);
    expect(proxyCalls).toBe(0);

    // uniqStrs enforces uniqueness and string validity.
    expect(uniqStrs(4)(["a", "b"])).toBe(true);
    expect(uniqStrs(4)(["a", "a"])).toBe(false);
    expect(uniqStrs(1)(["a", "b"])).toBe(false);

    // parseMap rejects extra properties on array, sparse arrays, duplicate ids, and throwing getters.
    const rowSpec = { id: isStr };
    expect(parseMap([{ id: "1" }, { id: "2" }], 1, 4, rowSpec)?.size).toBe(2);
    expect(parseMap([{ id: "1" }, { id: "1" }], 1, 4, rowSpec)).toBeUndefined();
    const extraRows = Object.assign([{ id: "1" }], { extra: true });
    expect(parseMap(extraRows, 0, 4, rowSpec)).toBeUndefined();
    const sparseRows: unknown[] = [];
    sparseRows[1] = { id: "1" };
    expect(parseMap(sparseRows, 0, 4, rowSpec)).toBeUndefined();
    expect(parseMap(getterArr, 0, 4, rowSpec)).toBeUndefined();
    expect(getterCalls).toBe(0);
  });

  it("requires canonical absolute cgroup paths rejecting empty, dot, and duplicate-slash segments", () => {
    const valid = [
      "/a.scope",
      "/system.slice/sshd.service",
      "/h2a-agents.slice/h2a-agy-run-1111.scope",
      "/a/.hidden",
      "/a/..hidden",
    ];
    for (const p of valid) {
      expect(isCanonicalAbsolutePath(p)).toBe(true);
      expect(isCgroup(p)).toBe(true);
    }

    const invalid = [
      "",
      "/",
      "//",
      "a.scope",
      "./a.scope",
      "/./a.scope",
      "/../a.scope",
      "/a/./b.scope",
      "/a/../b.scope",
      "/a/.",
      "/a/..",
      "//a.scope",
      "/a//b.scope",
      "/a.scope/",
      "/a.scope\0",
      "/a.scope\n",
      `/${"a".repeat(256)}`,
    ];
    for (const p of invalid) {
      expect(isCanonicalAbsolutePath(p)).toBe(false);
      expect(isCgroup(p)).toBe(false);
    }
  });

  it("validates scalar primitives and atomic set uniqueness", () => {
    const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    expect(isLit("v1")("v1")).toBe(true);
    expect(isLit("v1")("v2")).toBe(false);
    expect(isIn(["a", "b"] as const)("a")).toBe(true);
    expect(isIn(["a", "b"] as const)("c")).toBe(false);
    expect(isDigest(digest)).toBe(true);
    expect(isDigest("sha256:bad")).toBe(false);
    expect(isInt(-1)).toBe(true);
    expect(isInt(1.5)).toBe(false);
    expect(isNonNeg(0)).toBe(true);
    expect(isNonNeg(-1)).toBe(false);
    expect(isWin(1)).toBe(true);
    expect(isWin(60_000)).toBe(true);
    expect(isWin(0)).toBe(false);
    expect(isWin(60_001)).toBe(false);

    const seen = new Set<string>(["k1"]);
    expect(addUnique(seen, ["k2", "k1"])).toBe(false);
    expect(seen.has("k2")).toBe(false);
    expect(addUnique(seen, ["k2", "k3"])).toBe(true);
    expect(seen.has("k2") && seen.has("k3")).toBe(true);
  });
});
