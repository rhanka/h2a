export type Check<T = unknown> = (v: unknown) => v is T;
export type Spec = Readonly<Record<string, Check>>;
type Guard<F> = F extends (v: unknown) => v is infer T ? T : never;
export type InferSpec<S extends Spec> =
  { readonly [K in keyof S as undefined extends Guard<S[K]> ? never : K]: Guard<S[K]> }
  & { readonly [K in keyof S as undefined extends Guard<S[K]> ? K : never]?: Exclude<Guard<S[K]>, undefined> };

/** RED scaffold: closed-record primitives not yet implemented. */
export function closedObj<S extends Spec>(_v: unknown, _spec: S): _v is InferSpec<S> {
  return false;
}
export function isObj<S extends Spec>(spec: S): Check<InferSpec<S>> {
  return (v): v is InferSpec<S> => closedObj(v, spec);
}
export function isLit<const T extends string>(_x: T): Check<T> {
  return (_v): _v is T => false;
}
export const isStr: Check<string> = (_v): _v is string => false;
export const isBool: Check<boolean> = (_v): _v is boolean => false;
export function isIn<const T extends readonly string[]>(_xs: T): Check<T[number]> {
  return (_v): _v is T[number] => false;
}
export const isDigest: Check<string> = (_v): _v is string => false;
export const isCanonicalAbsolutePath: Check<string> = (_v): _v is string => false;
export const isCgroup: Check<string> = isCanonicalAbsolutePath;
export const isInt: Check<number> = (_v): _v is number => false;
export const isNonNeg: Check<number> = (_v): _v is number => false;
export const isWin: Check<number> = (_v): _v is number => false;
export function opt<T>(_fn: Check<T>): Check<T | undefined> {
  return (_v): _v is T | undefined => false;
}
export function isDenseClosedArray(_v: unknown, _min: number, _max: number): _v is readonly unknown[] {
  return false;
}
export function isArr<T>(_max = 256): Check<readonly T[]> {
  return (_v): _v is readonly T[] => false;
}
export function uniqStrs(_max: number): Check<readonly string[]> {
  return (_v): _v is readonly string[] => false;
}
export function addUnique(_seen: Set<string>, _keys: readonly string[]): boolean {
  return false;
}
export function parseMap<S extends Spec>(
  _raw: unknown,
  _min: number,
  _max: number,
  _spec: S,
  _extra?: (o: InferSpec<S>) => boolean,
): Map<string, InferSpec<S>> | undefined {
  return undefined;
}
