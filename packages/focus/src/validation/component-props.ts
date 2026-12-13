import { canonicalJson } from '../editing/digest.js';
import type { ApprovedContract, AssetInventory, ValidationIssue } from './index.js';
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v), NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/, ANCHOR_BAD = /[\s\u0000-\u001f\u007f-\u009f]|^\/\/|:\/\//, LONE_SURR = /[\uD800-\uDFFF]/u;
const UNSAFE_STR = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>|\{\{[\s\S]*\}\}|\$\{[\s\S]*\}|\b(?:https?|ftp|wss?):\/\/|^\s*(?:\/\/[a-z0-9.-]+|javascript:|vbscript:|data:text\/html|data:image\/svg\+xml|function\s*\(|\([^)]*\)\s*=>)|@(?:import|media|keyframes)\b|\b(?:url|expression)\s*\(|\{[^{}]*[a-z-]+\s*:\s*[^;{}]+|\b[a-z-]+\s*:\s*[^;\n{}]+;\s*[a-z-]+\s*:|^\s*[a-z][a-z-]*\s*:\s*[^;\n{}]+;\s*$/i;
const exactKeys = (o: Rec, ks: readonly string[]) => Object.keys(o).length === ks.length && ks.every(k => Object.hasOwn(o, k));
const safeNum = (v: unknown, int = false): v is number => typeof v === 'number' && Number.isFinite(v) && (int ? Number.isSafeInteger(v) : !Number.isInteger(v) || Number.isSafeInteger(v));
const isScalar = (v: unknown): boolean => v === null || typeof v === 'boolean' || safeNum(v) || (typeof v === 'string' && !LONE_SURR.test(v) && [...v].length <= 16384);
const jType = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
const sTypes = (s: Rec): Set<string> => 'enum' in s ? new Set((s.enum as unknown[]).map(jType)) : 'const' in s ? new Set([jType(s.const)]) : new Set([s.type === 'integer' ? 'number' : String(s.type)]);
const unionDisc = (bs: Rec[]): string | undefined => !bs.every(b => b.type === 'object') ? undefined : (bs[0]!.required as string[]).find(k => { const vals = new Set<string>(); return bs.every(b => (b.required as string[]).includes(k) && isRec((b.properties as Rec)[k]) && 'const' in ((b.properties as Rec)[k] as Rec) && !vals.has(canonicalJson(((b.properties as Rec)[k] as Rec).const)) && !!vals.add(canonicalJson(((b.properties as Rec)[k] as Rec).const))); });
const admitSchema = (s: unknown, depth: number, budget: { oneOf: number }, allowUnion = true): boolean => {
  if (depth > 24 || !isRec(s)) return false;
  const ks = Object.keys(s);
  if ('oneOf' in s) {
    if (!allowUnion || ks.length !== 1 || !Array.isArray(s.oneOf) || s.oneOf.length < 2 || s.oneOf.length > 16 || (budget.oneOf += s.oneOf.length) > 16384 || !s.oneOf.every(b => admitSchema(b, depth + 1, budget, false))) return false;
    const bs = s.oneOf as Rec[], ts = bs.map(sTypes);
    return new Set(ts.flatMap(x => [...x])).size === ts.reduce((n, x) => n + x.size, 0) || unionDisc(bs) !== undefined;
  }
  if ('enum' in s) return ks.length === 1 && Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every(isScalar) && new Set(s.enum.map(canonicalJson)).size === s.enum.length;
  if ('const' in s) return ks.length === 1 && isScalar(s.const);
  if (s.type === 'boolean' || s.type === 'null') return ks.length === 1;
  if (s.type === 'number' || s.type === 'integer') return exactKeys(s, ['type', 'minimum', 'maximum']) && safeNum(s.minimum, s.type === 'integer') && safeNum(s.maximum, s.type === 'integer') && (s.minimum as number) <= (s.maximum as number);
  if (s.type === 'string') return ks.every(k => k === 'type' || k === 'minLength' || k === 'maxLength') && safeNum(s.maxLength, true) && s.maxLength >= 0 && s.maxLength <= 16384 && (s.minLength === undefined || (safeNum(s.minLength, true) && s.minLength >= 0 && s.minLength <= s.maxLength));
  if (s.type === 'array') return ks.every(k => k === 'type' || k === 'items' || k === 'minItems' || k === 'maxItems') && safeNum(s.maxItems, true) && s.maxItems >= 0 && s.maxItems <= 1000 && (s.minItems === undefined || (safeNum(s.minItems, true) && s.minItems >= 0 && s.minItems <= s.maxItems)) && admitSchema(s.items, depth + 1, budget);
  return s.type === 'object' && exactKeys(s, ['type', 'additionalProperties', 'properties', 'required']) && s.additionalProperties === false && isRec(s.properties) && Object.keys(s.properties).length <= 256 && Array.isArray(s.required) && new Set(s.required).size === s.required.length && s.required.every(r => typeof r === 'string' && Object.hasOwn(s.properties as Rec, r)) && Object.values(s.properties).every(p => admitSchema(p, depth + 1, budget));
};
const parsePtr = (ptr: unknown): string[] | undefined => typeof ptr === 'string' && ptr.startsWith('/') && !/~(?![01])/.test(ptr) ? ptr.slice(1).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~')) : undefined;
const ptrPath = (ptr: string): string => parsePtr(ptr)!.map(s => `.${s}`).join(''), branches = (s: Rec): Rec[] => Array.isArray(s.oneOf) ? s.oneOf as Rec[] : [s];
const walkSchema = (root: Rec, segs: string[]): Rec[] | undefined => segs.reduce<Rec[] | undefined>((cur, seg) => cur && cur.reduce<Rec[] | undefined>((acc, b) => acc && b.type === 'object' && Object.hasOwn(b.properties as Rec, seg) ? [...acc, ...branches((b.properties as Rec)[seg] as Rec)] : undefined, []), branches(root));
const resolveSchemaPtr = (c: ApprovedContract, ptr: unknown, kind: 'any' | 'array' | 'rows' | 'int' | 'asset'): boolean => {
  const segs = parsePtr(ptr);
  if (!segs || segs.length < 2) return false;
  if (segs[0] === 'slots') return segs.length === 2 && (kind === 'array' || kind === 'any') && !!c.slots?.some(s => s.name === segs[1]);
  const root = segs[0] !== 'props' ? undefined : segs[1] === 'values' ? c.propsSchema as Rec : segs[1] === 'state' && segs.length >= 3 && kind !== 'asset' ? c.signals?.find(s => s.name === segs[2])?.schema as Rec | undefined : undefined;
  const leaves = root ? walkSchema(root, segs.slice(segs[1] === 'values' ? 2 : 3)) : undefined;
  return !!leaves?.length && (kind === 'any' || (kind === 'array' ? leaves.every(l => l.type === 'array') : kind === 'rows' ? leaves.every(l => l.type === 'array' && branches(l.items as Rec).every(i => i.type === 'array')) : kind === 'int' ? leaves.every(l => l.type === 'integer') : leaves.every(l => l.type === 'object' && isRec((l.properties as Rec).assetId) && ((l.properties as Rec).assetId as Rec).type === 'string')));
};
export const admitApprovedSnapshot = (contracts: readonly ApprovedContract[], out: ValidationIssue[]): void => {
  const budget = { oneOf: 0 }, push = (path: string, code: string, message: string) => void out.push({ path, code, message });
  let totalChecks = 0;
  contracts.forEach((c, i) => {
    const cp = `$.contractSnapshot.contracts[${i}]`;
    if (c.status === 'needs-work' && c.propsSchema === undefined) return;
    if (!admitSchema(c.propsSchema, 0, budget) || !branches(c.propsSchema as Rec).every(b => b.type === 'object')) return push(`${cp}.propsSchema`, 'COMPONENT_SCHEMA_INVALID', 'invalid closed propsSchema');
    const sigs = new Map<string, Rec>();
    (c.signals ?? []).forEach((s, j) => isRec(s) && typeof s.name === 'string' && typeof s.bind === 'string' && NAME_RE.test(s.name) && NAME_RE.test(s.bind) && admitSchema(s.schema, 0, budget) ? sigs.set(s.name, s.schema as Rec) : push(`${cp}.signals[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid signal declaration'));
    (c.events ?? []).forEach((e, j) => {
      const okActs = isRec(e) && Array.isArray(e.actions) && e.actions.every(p => isRec(p) && ((p.action === 'navigateAnchor' && exactKeys(p, ['action'])) || (p.action === 'exportComments' && exactKeys(p, ['action', 'format']) && (p.format === 'json' || p.format === 'yaml')) || ((p.action === 'set' || p.action === 'sort' || p.action === 'filter' || p.action === 'toggle') && exactKeys(p, ['action', 'state']) && typeof p.state === 'string' && sigs.has(p.state) && (p.action !== 'toggle' || admitsBool(sigs.get(p.state)!)))));
      if (!isRec(e) || typeof e.name !== 'string' || !NAME_RE.test(e.name) || !admitSchema(e.payloadSchema, 0, budget) || !okActs) push(`${cp}.events[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid event declaration');
    });
    (c.checks ?? []).forEach((ck, j) => !(++totalChecks <= 8192 && (c.checks?.length ?? 0) <= 64 && isRec(ck) && ((ck.kind === 'unique' && exactKeys(ck, ['kind', 'path']) && resolveSchemaPtr(c, ck.path, 'array')) || (ck.kind === 'rowWidth' && exactKeys(ck, ['kind', 'rows', 'columns']) && resolveSchemaPtr(c, ck.rows, 'rows') && resolveSchemaPtr(c, ck.columns, 'array')) || (ck.kind === 'member' && exactKeys(ck, ['kind', 'value', 'array']) && resolveSchemaPtr(c, ck.value, 'any') && resolveSchemaPtr(c, ck.array, 'array')) || (ck.kind === 'sameLength' && exactKeys(ck, ['kind', 'left', 'right']) && resolveSchemaPtr(c, ck.left, 'array') && resolveSchemaPtr(c, ck.right, 'array')) || (ck.kind === 'index' && exactKeys(ck, ['kind', 'value', 'array']) && resolveSchemaPtr(c, ck.value, 'int') && resolveSchemaPtr(c, ck.array, 'array')))) && push(`${cp}.checks[${j}]`, 'INVALID_CHECK_PATH', 'undeclared or incompatible check pointer'));
    (c.assetProps ?? []).forEach((ap, j) => (!isRec(ap) || !Array.isArray(ap.mediaTypes) || !ap.mediaTypes.length || !ap.mediaTypes.every(m => typeof m === 'string') || !resolveSchemaPtr(c, ap.path, 'asset')) && push(`${cp}.assetProps[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid assetProp declaration'));
  });
};
const validateVal = (v: unknown, s: Rec, path: string, out: ValidationIssue[], depth = 0, code = 'COMPONENT_PROP_INVALID'): void => {
  const fail = (p: string, m: string, c = code) => void out.push({ path: p, code: c, message: m });
  if (typeof v === 'function' || (typeof v === 'string' && UNSAFE_STR.test(v))) return fail(path, 'unsafe non-declarative prop value', 'COMPONENT_PROP_UNSAFE');
  if (depth > 32) return fail(path, 'data nesting depth exceeds 32');
  if ('oneOf' in s) {
    const bs = s.oneOf as Rec[], disc = unionDisc(bs);
    if (disc !== undefined) {
      if (!isRec(v) || !Object.hasOwn(v, disc) || !isScalar(v[disc])) return fail(isRec(v) ? `${path}.${disc}` : path, 'invalid union discriminant');
      const b = bs.find(x => canonicalJson(((x.properties as Rec)[disc] as Rec).const) === canonicalJson(v[disc]));
      return b ? validateVal(v, b, path, out, depth, code) : fail(`${path}.${disc}`, 'unknown union discriminant');
    }
    const b = bs.find(x => sTypes(x).has(jType(v)));
    return b ? validateVal(v, b, path, out, depth, code) : fail(path, 'value matches no union branch');
  }
  if ('const' in s) return void ((!isScalar(v) || canonicalJson(v) !== canonicalJson(s.const)) && fail(path, 'value does not match const'));
  if ('enum' in s) return void ((!isScalar(v) || !(s.enum as unknown[]).some(e => canonicalJson(e) === canonicalJson(v))) && fail(path, 'value not in enum'));
  if (s.type === 'boolean' || s.type === 'null') return void ((s.type === 'null' ? v !== null : typeof v !== 'boolean') && fail(path, `expected ${s.type}`));
  if (s.type === 'number' || s.type === 'integer') return void ((!safeNum(v, s.type === 'integer') || v < (s.minimum as number) || v > (s.maximum as number)) && fail(path, `invalid ${s.type}`));
  if (s.type === 'string') return void ((typeof v !== 'string' || LONE_SURR.test(v) || [...v].length < ((s.minLength as number | undefined) ?? 0) || [...v].length > (s.maxLength as number)) && fail(path, 'invalid string'));
  if (s.type === 'array') return !Array.isArray(v) || v.length < ((s.minItems as number | undefined) ?? 0) || v.length > (s.maxItems as number) ? fail(path, 'invalid array') : void v.forEach((item, i) => validateVal(item, s.items as Rec, `${path}[${i}]`, out, depth + 1, code));
  if (!isRec(v)) return fail(path, 'expected an object');
  const props = s.properties as Rec, keys = Object.keys(v).sort();
  keys.forEach(k => !Object.hasOwn(props, k) && fail(`${path}.${k}`, `undeclared property "${k}"`));
  [...(s.required as string[])].sort().forEach(r => !Object.hasOwn(v, r) && fail(`${path}.${r}`, `missing required property "${r}"`));
  keys.forEach(k => Object.hasOwn(props, k) && validateVal(v[k], props[k] as Rec, `${path}.${k}`, out, depth + 1, code));
};
const admitsBool = (s: Rec): boolean => { const a: ValidationIssue[] = [], b: ValidationIssue[] = []; validateVal(true, s, '$', a); validateVal(false, s, '$', b); return !a.length && !b.length; };
const resolveValPtr = (node: Rec, ptr: string): { ok: true; value: unknown } | { ok: false } => {
  const segs = parsePtr(ptr)!;
  if (segs[0] === 'slots') { const sl = isRec(node.slots) ? node.slots[segs[1]!] : undefined; return { ok: true, value: Array.isArray(sl) ? sl : [] }; }
  let cur: unknown = node; for (const seg of segs) { if (!isRec(cur) || !Object.hasOwn(cur, seg)) return { ok: false }; cur = cur[seg]; } return { ok: true, value: cur };
};
export const validateComponentProps = (node: Rec, path: string, contract: ApprovedContract, assets: ReadonlyMap<string, string>, out: ValidationIssue[]): void => {
  const props = node.props as Rec, beforeProps = out.length, push = (p: string, code: string, message: string) => void out.push({ path: p, code, message });
  if (isRec(props.values) && isRec(contract.propsSchema)) validateVal(props.values, contract.propsSchema, `${path}.props.values`, out);
  const sigs = new Map((contract.signals ?? []).map(s => [s.name, s])), st = isRec(props.state) ? props.state : {};
  if (props.state === undefined || isRec(props.state)) {
    Object.keys(st).sort().forEach(k => !sigs.has(k) && push(`${path}.props.state.${k}`, 'COMPONENT_STATE_INVALID', `undeclared signal "${k}"`));
    [...sigs.values()].sort((a, b) => a.name < b.name ? -1 : 1).forEach(s => Object.hasOwn(st, s.name) ? validateVal(st[s.name], s.schema as Rec, `${path}.props.state.${s.name}`, out, 0, 'COMPONENT_STATE_INVALID') : push(`${path}.props.state.${s.name}`, 'COMPONENT_STATE_INVALID', `missing initial signal "${s.name}"`));
  }
  const evs = new Map((contract.events ?? []).map(e => [e.name, e]));
  if (isRec(props.on)) Object.keys(props.on).sort().forEach(name => {
    const ep = `${path}.props.on.${name}`, ev = evs.get(name), act = (props.on as Rec)[name], perm = (fn: (p: Rec) => boolean) => ev!.actions.some(p => isRec(p) && fn(p));
    if (!ev) return push(ep, 'COMPONENT_EVENT_UNKNOWN', `undeclared event "${name}"`);
    if (typeof act === 'function') return push(ep, 'COMPONENT_PROP_UNSAFE', 'event handler cannot be a function');
    if (!isRec(act) || typeof act.action !== 'string') return push(ep, 'COMPONENT_ACTION_INVALID', 'expected closed action descriptor');
    if (act.action === 'set' || act.action === 'sort' || act.action === 'filter') {
      const tgt = typeof act.state === 'string' ? sigs.get(act.state) : undefined, vs = act.value;
      if (!exactKeys(act, ['action', 'state', 'value']) || !tgt) return push(ep, 'COMPONENT_ACTION_INVALID', 'invalid state action descriptor');
      if (!perm(p => p.action === act.action && p.state === act.state)) return push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'action not permitted by event contract');
      if (!isRec(vs)) return push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'invalid value source');
      if (vs.from === 'event' && exactKeys(vs, ['from'])) return void (canonicalJson(ev.payloadSchema) !== canonicalJson(tgt.schema) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'event payload schema mismatch'));
      if (vs.from === 'event' && exactKeys(vs, ['from', 'field']) && typeof vs.field === 'string') { const bs = branches(ev.payloadSchema as Rec), f = vs.field, ok = bs.every(b => b.type === 'object' && (b.required as string[]).includes(f) && Object.hasOwn(b.properties as Rec, f)); return void ((!ok || new Set(bs.map(b => canonicalJson((b.properties as Rec)[f]))).size !== 1 || canonicalJson((bs[0]!.properties as Rec)[f]) !== canonicalJson(tgt.schema)) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'event field schema mismatch')); }
      if (vs.from === 'state' && exactKeys(vs, ['from', 'name']) && typeof vs.name === 'string') { const src = sigs.get(vs.name); return void ((!src || canonicalJson(src.schema) !== canonicalJson(tgt.schema)) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'state source schema mismatch')); }
      return vs.from === 'literal' && exactKeys(vs, ['from', 'value']) ? validateVal(vs.value, tgt.schema as Rec, `${ep}.value.value`, out, 0, 'COMPONENT_ACTION_INVALID') : push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'unsupported value source');
    }
    if (act.action === 'toggle') { const tgt = typeof act.state === 'string' ? sigs.get(act.state) : undefined; return !exactKeys(act, ['action', 'state']) || !tgt || !admitsBool(tgt.schema as Rec) ? push(ep, 'COMPONENT_ACTION_INVALID', 'invalid toggle action') : !perm(p => p.action === 'toggle' && p.state === act.state) ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'toggle not permitted') : undefined; }
    if (act.action === 'navigateAnchor') return !exactKeys(act, ['action', 'anchor']) || typeof act.anchor !== 'string' || !act.anchor || act.anchor.length > 128 || ANCHOR_BAD.test(act.anchor) ? push(`${ep}.anchor`, 'COMPONENT_ACTION_INVALID', 'invalid anchor target') : !perm(p => p.action === 'navigateAnchor') ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'navigateAnchor not permitted') : undefined;
    if (act.action === 'exportComments') return !exactKeys(act, ['action', 'format']) || (act.format !== 'json' && act.format !== 'yaml') ? push(ep, 'COMPONENT_ACTION_INVALID', 'invalid exportComments action') : !perm(p => p.action === 'exportComments' && p.format === act.format) ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'exportComments format not permitted') : undefined;
    push(ep, 'COMPONENT_ACTION_INVALID', `unsupported action "${act.action}"`);
  });
  for (const ck of out.length === beforeProps ? (contract.checks ?? []) : []) {
    const k = ck.kind as string, primary = (k === 'unique' ? ck.path : k === 'rowWidth' ? ck.rows : k === 'sameLength' ? ck.left : ck.value) as string, cp = `${path}${ptrPath(primary)}`;
    const a = resolveValPtr(node, primary), b = k === 'unique' ? { ok: true as const, value: undefined } : resolveValPtr(node, (k === 'rowWidth' ? ck.columns : k === 'sameLength' ? ck.right : ck.array) as string);
    if (!a.ok || !b.ok) { push(cp, 'CHECK_VALUE_ABSENT', 'relational check target absent'); continue; }
    if (k === 'unique') !Array.isArray(a.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected array') : new Set(a.value.map(canonicalJson)).size !== a.value.length && push(cp, 'CHECK_FAILED', 'duplicate elements in unique check');
    else if (k === 'rowWidth') !Array.isArray(a.value) || !Array.isArray(b.value) || !a.value.every(Array.isArray) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected rows and columns arrays') : !a.value.every(r => r.length === (b.value as unknown[]).length) && push(cp, 'CHECK_FAILED', 'row width mismatch');
    else if (k === 'member') !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected array') : !b.value.some(x => canonicalJson(x) === canonicalJson(a.value)) && push(cp, 'CHECK_FAILED', 'value not a member of array');
    else if (k === 'sameLength') !Array.isArray(a.value) || !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected arrays') : a.value.length !== b.value.length && push(cp, 'CHECK_FAILED', 'array lengths differ');
    else if (k === 'index') !safeNum(a.value, true) || !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected integer and array') : (a.value < 0 || a.value >= b.value.length) && push(cp, 'CHECK_FAILED', 'index out of bounds');
  }
  (contract.assetProps ?? []).forEach(ap => { const r = resolveValPtr(node, ap.path); if (!r.ok || !isRec(r.value) || typeof r.value.assetId !== 'string' || UNSAFE_STR.test(r.value.assetId)) return; const apPath = `${path}${ptrPath(ap.path)}.assetId`, media = assets.get(r.value.assetId); media === undefined ? push(apPath, 'COMPONENT_ASSET_UNKNOWN', `unknown local asset "${r.value.assetId}"`) : !ap.mediaTypes.includes(media) && push(apPath, 'COMPONENT_ASSET_MEDIA_TYPE', `asset "${r.value.assetId}" mediaType "${media}" not allowed`); });
};
export const buildAssetMap = (inv: AssetInventory | undefined, sources: unknown): ReadonlyMap<string, string> => new Map(inv instanceof Map ? [...inv].map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : inv ? Object.entries(inv).map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : Array.isArray(sources) ? sources.filter((s): s is Rec => isRec(s) && typeof s.id === 'string' && typeof s.mediaType === 'string').map(s => [s.id as string, s.mediaType as string]) : []);
