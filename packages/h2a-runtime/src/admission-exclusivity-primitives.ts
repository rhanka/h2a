import { isProxy } from "node:util/types";
export type Check<T = unknown> = (v: unknown) => v is T;
export type Spec = Readonly<Record<string, Check>>;
type Guard<F> = F extends (v: unknown) => v is infer T ? T : never;
export type InferSpec<S extends Spec> =
  { readonly [K in keyof S as undefined extends Guard<S[K]> ? never : K]: Guard<S[K]> }
  & { readonly [K in keyof S as undefined extends Guard<S[K]> ? K : never]?: Exclude<Guard<S[K]>, undefined> };
function ownDataDesc(obj: object, key: string): PropertyDescriptor | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (desc === undefined || !Object.hasOwn(desc, "value") || !desc.enumerable) {
    return undefined;
  }
  return desc;
}
export function closedObj<S extends Spec>(v: unknown, spec: S): v is InferSpec<S> {
  if (typeof v !== "object" || v === null || Array.isArray(v) || isProxy(v)) {
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string" || !Object.hasOwn(spec, key) || ownDataDesc(v, key) === undefined) {
      return false;
    }
  }
  for (const [key, fn] of Object.entries(spec)) {
    const desc = Object.getOwnPropertyDescriptor(v, key);
    const val = desc === undefined ? undefined : desc.value;
    if (!fn(val)) {
      return false;
    }
  }
  return true;
}
export function isObj<S extends Spec>(spec: S): Check<InferSpec<S>> {
  return (v): v is InferSpec<S> => closedObj(v, spec);
}
export function isLit<const T extends string>(x: T): Check<T> {
  return (v): v is T => v === x;
}
export const isStr: Check<string> = (v): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v);
export const isBool: Check<boolean> = (v): v is boolean => typeof v === "boolean";
export function isIn<const T extends readonly string[]>(xs: T): Check<T[number]> {
  return (v): v is T[number] => isStr(v) && xs.includes(v);
}
export const isDigest: Check<string> = (v): v is string =>
  typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
export const isCanonicalAbsolutePath: Check<string> = (v): v is string => {
  if (!isStr(v) || !v.startsWith("/")) {
    return false;
  }
  const parts = v.slice(1).split("/");
  for (const seg of parts) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
};
export const isCgroup: Check<string> = isCanonicalAbsolutePath;
export const isInt: Check<number> = (v): v is number => typeof v === "number" && Number.isSafeInteger(v);
export const isNonNeg: Check<number> = (v): v is number => isInt(v) && v >= 0;
export const isWin: Check<number> = (v): v is number => isNonNeg(v) && v >= 1 && v <= 60_000;
export function opt<T>(fn: Check<T>): Check<T | undefined> {
  return (v): v is T | undefined => v === undefined || fn(v);
}
export function isDenseClosedArray(v: unknown, min: number, max: number): v is readonly unknown[] {
  if (!Array.isArray(v) || isProxy(v) || Object.getPrototypeOf(v) !== Array.prototype) {
    return false;
  }
  const len = v.length;
  if (len < min || len > max) {
    return false;
  }
  if (Reflect.ownKeys(v).length !== len + 1) {
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    if (ownDataDesc(v, String(i)) === undefined) {
      return false;
    }
  }
  return true;
}
export function isArr<T>(max = 256): Check<readonly T[]> {
  return (v): v is readonly T[] => isDenseClosedArray(v, 0, max);
}
export function uniqStrs(max: number): Check<readonly string[]> {
  return (v): v is readonly string[] => {
    if (!isDenseClosedArray(v, 0, max)) {
      return false;
    }
    const seen = new Set<string>();
    for (let i = 0; i < v.length; i += 1) {
      const item = ownDataDesc(v, String(i))?.value;
      if (!isStr(item) || seen.has(item)) {
        return false;
      }
      seen.add(item);
    }
    return true;
  };
}
export function addUnique(seen: Set<string>, keys: readonly string[]): boolean {
  if (keys.some((k) => seen.has(k))) {
    return false;
  }
  for (const k of keys) {
    seen.add(k);
  }
  return true;
}
export function parseMap<S extends Spec>(
  raw: unknown,
  min: number,
  max: number,
  spec: S,
  extra?: (o: InferSpec<S>) => boolean,
): Map<string, InferSpec<S>> | undefined {
  if (!isDenseClosedArray(raw, min, max)) {
    return undefined;
  }
  const out = new Map<string, InferSpec<S>>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = ownDataDesc(raw, String(i))?.value;
    if (!closedObj(item, spec) || (extra && !extra(item))) {
      return undefined;
    }
    const id = ownDataDesc(item, "id")?.value;
    if (typeof id !== "string" || out.has(id)) {
      return undefined;
    }
    out.set(id, item);
  }
  return out;
}
