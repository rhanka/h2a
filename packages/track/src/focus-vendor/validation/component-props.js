import { canonicalJson } from '../editing/digest.js';
const isRec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v), NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/, ANCHOR_BAD = /[\s\u0000-\u001f\u007f-\u009f]|^\/\/|:\/\//, LONE_SURR = /[\uD800-\uDFFF]/u;
const UNSAFE_STR = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>|\{\{[\s\S]*\}\}|\$\{[\s\S]*\}|\b(?:https?|ftp|wss?):\/\/|^\s*(?:\/\/[a-z0-9.-]+|javascript:|vbscript:|data:text\/html|data:image\/svg\+xml|function\s*\(|\([^)]*\)\s*=>)|@(?:import|media|keyframes)\b|\b(?:url|expression)\s*\(|\{[^{}]*[a-z-]+\s*:\s*[^;{}]+|\b[a-z-]+\s*:\s*[^;\n{}]+;\s*[a-z-]+\s*:|^\s*[a-z][a-z-]*\s*:\s*[^;\n{}]+;\s*$/i;
const exactKeys = (o, ks) => Object.keys(o).length === ks.length && ks.every(k => Object.hasOwn(o, k));
const safeNum = (v, int = false) => typeof v === 'number' && Number.isFinite(v) && (int ? Number.isSafeInteger(v) : !Number.isInteger(v) || Number.isSafeInteger(v));
const isScalar = (v) => v === null || typeof v === 'boolean' || safeNum(v) || (typeof v === 'string' && !LONE_SURR.test(v) && [...v].length <= 16384);
const jType = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
const sTypes = (s) => 'enum' in s ? new Set(s.enum.map(jType)) : 'const' in s ? new Set([jType(s.const)]) : new Set([s.type === 'integer' ? 'number' : String(s.type)]);
const unionDisc = (bs) => !bs.every(b => b.type === 'object') ? undefined : bs[0].required.find(k => { const vals = new Set(); return bs.every(b => b.required.includes(k) && isRec(b.properties[k]) && 'const' in b.properties[k] && !vals.has(canonicalJson(b.properties[k].const)) && !!vals.add(canonicalJson(b.properties[k].const))); });
const admitSchema = (s, depth, budget, allowUnion = true) => {
    if (depth > 24 || !isRec(s))
        return false;
    const ks = Object.keys(s);
    if ('oneOf' in s) {
        if (!allowUnion || ks.length !== 1 || !Array.isArray(s.oneOf) || s.oneOf.length < 2 || s.oneOf.length > 16 || (budget.oneOf += s.oneOf.length) > 16384 || !s.oneOf.every(b => admitSchema(b, depth + 1, budget, false)))
            return false;
        const bs = s.oneOf, ts = bs.map(sTypes);
        return new Set(ts.flatMap(x => [...x])).size === ts.reduce((n, x) => n + x.size, 0) || unionDisc(bs) !== undefined;
    }
    if ('enum' in s)
        return ks.length === 1 && Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every(isScalar) && new Set(s.enum.map(canonicalJson)).size === s.enum.length;
    if ('const' in s)
        return ks.length === 1 && isScalar(s.const);
    if (s.type === 'boolean' || s.type === 'null')
        return ks.length === 1;
    if (s.type === 'number' || s.type === 'integer')
        return exactKeys(s, ['type', 'minimum', 'maximum']) && safeNum(s.minimum, s.type === 'integer') && safeNum(s.maximum, s.type === 'integer') && s.minimum <= s.maximum;
    if (s.type === 'string')
        return ks.every(k => k === 'type' || k === 'minLength' || k === 'maxLength') && safeNum(s.maxLength, true) && s.maxLength >= 0 && s.maxLength <= 16384 && (s.minLength === undefined || (safeNum(s.minLength, true) && s.minLength >= 0 && s.minLength <= s.maxLength));
    if (s.type === 'array')
        return ks.every(k => k === 'type' || k === 'items' || k === 'minItems' || k === 'maxItems') && safeNum(s.maxItems, true) && s.maxItems >= 0 && s.maxItems <= 1000 && (s.minItems === undefined || (safeNum(s.minItems, true) && s.minItems >= 0 && s.minItems <= s.maxItems)) && admitSchema(s.items, depth + 1, budget);
    return s.type === 'object' && exactKeys(s, ['type', 'additionalProperties', 'properties', 'required']) && s.additionalProperties === false && isRec(s.properties) && Object.keys(s.properties).length <= 256 && Array.isArray(s.required) && new Set(s.required).size === s.required.length && s.required.every(r => typeof r === 'string' && Object.hasOwn(s.properties, r)) && Object.values(s.properties).every(p => admitSchema(p, depth + 1, budget));
};
const parsePtr = (ptr) => typeof ptr === 'string' && ptr.startsWith('/') && !/~(?![01])/.test(ptr) ? ptr.slice(1).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~')) : undefined;
const ptrPath = (ptr) => parsePtr(ptr).map(s => `.${s}`).join(''), branches = (s) => Array.isArray(s.oneOf) ? s.oneOf : [s];
const walkSchema = (root, segs) => segs.reduce((cur, seg) => cur && cur.reduce((acc, b) => acc && b.type === 'object' && Object.hasOwn(b.properties, seg) ? [...acc, ...branches(b.properties[seg])] : undefined, []), branches(root));
const resolveSchemaPtr = (c, ptr, kind) => {
    const segs = parsePtr(ptr);
    if (!segs || segs.length < 2)
        return false;
    if (segs[0] === 'slots')
        return segs.length === 2 && (kind === 'array' || kind === 'any') && !!c.slots?.some(s => s.name === segs[1]);
    const root = segs[0] !== 'props' ? undefined : segs[1] === 'values' ? c.propsSchema : segs[1] === 'state' && segs.length >= 3 && kind !== 'asset' ? c.signals?.find(s => s.name === segs[2])?.schema : undefined;
    const leaves = root ? walkSchema(root, segs.slice(segs[1] === 'values' ? 2 : 3)) : undefined;
    return !!leaves?.length && (kind === 'any' || (kind === 'array' ? leaves.every(l => l.type === 'array') : kind === 'rows' ? leaves.every(l => l.type === 'array' && branches(l.items).every(i => i.type === 'array')) : kind === 'int' ? leaves.every(l => l.type === 'integer') : leaves.every(l => l.type === 'object' && isRec(l.properties.assetId) && l.properties.assetId.type === 'string')));
};
export const admitApprovedSnapshot = (contracts, out) => {
    const budget = { oneOf: 0 }, push = (path, code, message) => void out.push({ path, code, message });
    let totalChecks = 0;
    contracts.forEach((c, i) => {
        const cp = `$.contractSnapshot.contracts[${i}]`;
        if (c.status === 'needs-work' && c.propsSchema === undefined)
            return;
        if (!admitSchema(c.propsSchema, 0, budget) || !branches(c.propsSchema).every(b => b.type === 'object'))
            return push(`${cp}.propsSchema`, 'COMPONENT_SCHEMA_INVALID', 'invalid closed propsSchema');
        const sigs = new Map();
        (c.signals ?? []).forEach((s, j) => isRec(s) && typeof s.name === 'string' && typeof s.bind === 'string' && NAME_RE.test(s.name) && NAME_RE.test(s.bind) && admitSchema(s.schema, 0, budget) ? sigs.set(s.name, s.schema) : push(`${cp}.signals[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid signal declaration'));
        (c.events ?? []).forEach((e, j) => {
            const okActs = isRec(e) && Array.isArray(e.actions) && e.actions.every(p => isRec(p) && ((p.action === 'navigateAnchor' && exactKeys(p, ['action'])) || (p.action === 'exportComments' && exactKeys(p, ['action', 'format']) && (p.format === 'json' || p.format === 'yaml')) || ((p.action === 'set' || p.action === 'sort' || p.action === 'filter' || p.action === 'toggle') && exactKeys(p, ['action', 'state']) && typeof p.state === 'string' && sigs.has(p.state) && (p.action !== 'toggle' || admitsBool(sigs.get(p.state))))));
            if (!isRec(e) || typeof e.name !== 'string' || !NAME_RE.test(e.name) || !admitSchema(e.payloadSchema, 0, budget) || !okActs)
                push(`${cp}.events[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid event declaration');
        });
        (c.checks ?? []).forEach((ck, j) => !(++totalChecks <= 8192 && (c.checks?.length ?? 0) <= 64 && isRec(ck) && ((ck.kind === 'unique' && exactKeys(ck, ['kind', 'path']) && resolveSchemaPtr(c, ck.path, 'array')) || (ck.kind === 'rowWidth' && exactKeys(ck, ['kind', 'rows', 'columns']) && resolveSchemaPtr(c, ck.rows, 'rows') && resolveSchemaPtr(c, ck.columns, 'array')) || (ck.kind === 'member' && exactKeys(ck, ['kind', 'value', 'array']) && resolveSchemaPtr(c, ck.value, 'any') && resolveSchemaPtr(c, ck.array, 'array')) || (ck.kind === 'sameLength' && exactKeys(ck, ['kind', 'left', 'right']) && resolveSchemaPtr(c, ck.left, 'array') && resolveSchemaPtr(c, ck.right, 'array')) || (ck.kind === 'index' && exactKeys(ck, ['kind', 'value', 'array']) && resolveSchemaPtr(c, ck.value, 'int') && resolveSchemaPtr(c, ck.array, 'array')))) && push(`${cp}.checks[${j}]`, 'INVALID_CHECK_PATH', 'undeclared or incompatible check pointer'));
        (c.assetProps ?? []).forEach((ap, j) => (!isRec(ap) || !Array.isArray(ap.mediaTypes) || !ap.mediaTypes.length || !ap.mediaTypes.every(m => typeof m === 'string') || !resolveSchemaPtr(c, ap.path, 'asset')) && push(`${cp}.assetProps[${j}]`, 'COMPONENT_SCHEMA_INVALID', 'invalid assetProp declaration'));
    });
};
const validateVal = (v, s, path, out, depth = 0, code = 'COMPONENT_PROP_INVALID') => {
    const fail = (p, m, c = code) => void out.push({ path: p, code: c, message: m });
    if (typeof v === 'function' || (typeof v === 'string' && UNSAFE_STR.test(v)))
        return fail(path, 'unsafe non-declarative prop value', 'COMPONENT_PROP_UNSAFE');
    if (depth > 32)
        return fail(path, 'data nesting depth exceeds 32');
    if ('oneOf' in s) {
        const bs = s.oneOf, disc = unionDisc(bs);
        if (disc !== undefined) {
            if (!isRec(v) || !Object.hasOwn(v, disc) || !isScalar(v[disc]))
                return fail(isRec(v) ? `${path}.${disc}` : path, 'invalid union discriminant');
            const b = bs.find(x => canonicalJson(x.properties[disc].const) === canonicalJson(v[disc]));
            return b ? validateVal(v, b, path, out, depth, code) : fail(`${path}.${disc}`, 'unknown union discriminant');
        }
        const b = bs.find(x => sTypes(x).has(jType(v)));
        return b ? validateVal(v, b, path, out, depth, code) : fail(path, 'value matches no union branch');
    }
    if ('const' in s)
        return void ((!isScalar(v) || canonicalJson(v) !== canonicalJson(s.const)) && fail(path, 'value does not match const'));
    if ('enum' in s)
        return void ((!isScalar(v) || !s.enum.some(e => canonicalJson(e) === canonicalJson(v))) && fail(path, 'value not in enum'));
    if (s.type === 'boolean' || s.type === 'null')
        return void ((s.type === 'null' ? v !== null : typeof v !== 'boolean') && fail(path, `expected ${s.type}`));
    if (s.type === 'number' || s.type === 'integer')
        return void ((!safeNum(v, s.type === 'integer') || v < s.minimum || v > s.maximum) && fail(path, `invalid ${s.type}`));
    if (s.type === 'string')
        return void ((typeof v !== 'string' || LONE_SURR.test(v) || [...v].length < (s.minLength ?? 0) || [...v].length > s.maxLength) && fail(path, 'invalid string'));
    if (s.type === 'array')
        return !Array.isArray(v) || v.length < (s.minItems ?? 0) || v.length > s.maxItems ? fail(path, 'invalid array') : void v.forEach((item, i) => validateVal(item, s.items, `${path}[${i}]`, out, depth + 1, code));
    if (!isRec(v))
        return fail(path, 'expected an object');
    const props = s.properties, keys = Object.keys(v).sort();
    keys.forEach(k => !Object.hasOwn(props, k) && fail(`${path}.${k}`, `undeclared property "${k}"`));
    [...s.required].sort().forEach(r => !Object.hasOwn(v, r) && fail(`${path}.${r}`, `missing required property "${r}"`));
    keys.forEach(k => Object.hasOwn(props, k) && validateVal(v[k], props[k], `${path}.${k}`, out, depth + 1, code));
};
const admitsBool = (s) => { const a = [], b = []; validateVal(true, s, '$', a); validateVal(false, s, '$', b); return !a.length && !b.length; };
const resolveValPtr = (node, ptr) => {
    const segs = parsePtr(ptr);
    if (segs[0] === 'slots') {
        const sl = isRec(node.slots) ? node.slots[segs[1]] : undefined;
        return { ok: true, value: Array.isArray(sl) ? sl : [] };
    }
    let cur = node;
    for (const seg of segs) {
        if (!isRec(cur) || !Object.hasOwn(cur, seg))
            return { ok: false };
        cur = cur[seg];
    }
    return { ok: true, value: cur };
};
export const validateComponentProps = (node, path, contract, assets, out) => {
    const props = node.props, beforeProps = out.length, push = (p, code, message) => void out.push({ path: p, code, message });
    if (isRec(props.values) && isRec(contract.propsSchema))
        validateVal(props.values, contract.propsSchema, `${path}.props.values`, out);
    const sigs = new Map((contract.signals ?? []).map(s => [s.name, s])), st = isRec(props.state) ? props.state : {};
    if (props.state === undefined || isRec(props.state)) {
        Object.keys(st).sort().forEach(k => !sigs.has(k) && push(`${path}.props.state.${k}`, 'COMPONENT_STATE_INVALID', `undeclared signal "${k}"`));
        [...sigs.values()].sort((a, b) => a.name < b.name ? -1 : 1).forEach(s => Object.hasOwn(st, s.name) ? validateVal(st[s.name], s.schema, `${path}.props.state.${s.name}`, out, 0, 'COMPONENT_STATE_INVALID') : push(`${path}.props.state.${s.name}`, 'COMPONENT_STATE_INVALID', `missing initial signal "${s.name}"`));
    }
    const evs = new Map((contract.events ?? []).map(e => [e.name, e]));
    if (isRec(props.on))
        Object.keys(props.on).sort().forEach(name => {
            const ep = `${path}.props.on.${name}`, ev = evs.get(name), act = props.on[name], perm = (fn) => ev.actions.some(p => isRec(p) && fn(p));
            if (!ev)
                return push(ep, 'COMPONENT_EVENT_UNKNOWN', `undeclared event "${name}"`);
            if (typeof act === 'function')
                return push(ep, 'COMPONENT_PROP_UNSAFE', 'event handler cannot be a function');
            if (!isRec(act) || typeof act.action !== 'string')
                return push(ep, 'COMPONENT_ACTION_INVALID', 'expected closed action descriptor');
            if (act.action === 'set' || act.action === 'sort' || act.action === 'filter') {
                const tgt = typeof act.state === 'string' ? sigs.get(act.state) : undefined, vs = act.value;
                if (!exactKeys(act, ['action', 'state', 'value']) || !tgt)
                    return push(ep, 'COMPONENT_ACTION_INVALID', 'invalid state action descriptor');
                if (!perm(p => p.action === act.action && p.state === act.state))
                    return push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'action not permitted by event contract');
                if (!isRec(vs))
                    return push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'invalid value source');
                if (vs.from === 'event' && exactKeys(vs, ['from']))
                    return void (canonicalJson(ev.payloadSchema) !== canonicalJson(tgt.schema) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'event payload schema mismatch'));
                if (vs.from === 'event' && exactKeys(vs, ['from', 'field']) && typeof vs.field === 'string') {
                    const bs = branches(ev.payloadSchema), f = vs.field, ok = bs.every(b => b.type === 'object' && b.required.includes(f) && Object.hasOwn(b.properties, f));
                    return void ((!ok || new Set(bs.map(b => canonicalJson(b.properties[f]))).size !== 1 || canonicalJson(bs[0].properties[f]) !== canonicalJson(tgt.schema)) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'event field schema mismatch'));
                }
                if (vs.from === 'state' && exactKeys(vs, ['from', 'name']) && typeof vs.name === 'string') {
                    const src = sigs.get(vs.name);
                    return void ((!src || canonicalJson(src.schema) !== canonicalJson(tgt.schema)) && push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'state source schema mismatch'));
                }
                return vs.from === 'literal' && exactKeys(vs, ['from', 'value']) ? validateVal(vs.value, tgt.schema, `${ep}.value.value`, out, 0, 'COMPONENT_ACTION_INVALID') : push(`${ep}.value`, 'COMPONENT_ACTION_INVALID', 'unsupported value source');
            }
            if (act.action === 'toggle') {
                const tgt = typeof act.state === 'string' ? sigs.get(act.state) : undefined;
                return !exactKeys(act, ['action', 'state']) || !tgt || !admitsBool(tgt.schema) ? push(ep, 'COMPONENT_ACTION_INVALID', 'invalid toggle action') : !perm(p => p.action === 'toggle' && p.state === act.state) ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'toggle not permitted') : undefined;
            }
            if (act.action === 'navigateAnchor')
                return !exactKeys(act, ['action', 'anchor']) || typeof act.anchor !== 'string' || !act.anchor || act.anchor.length > 128 || ANCHOR_BAD.test(act.anchor) ? push(`${ep}.anchor`, 'COMPONENT_ACTION_INVALID', 'invalid anchor target') : !perm(p => p.action === 'navigateAnchor') ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'navigateAnchor not permitted') : undefined;
            if (act.action === 'exportComments')
                return !exactKeys(act, ['action', 'format']) || (act.format !== 'json' && act.format !== 'yaml') ? push(ep, 'COMPONENT_ACTION_INVALID', 'invalid exportComments action') : !perm(p => p.action === 'exportComments' && p.format === act.format) ? push(ep, 'COMPONENT_ACTION_FORBIDDEN', 'exportComments format not permitted') : undefined;
            push(ep, 'COMPONENT_ACTION_INVALID', `unsupported action "${act.action}"`);
        });
    for (const ck of out.length === beforeProps ? (contract.checks ?? []) : []) {
        const k = ck.kind, primary = (k === 'unique' ? ck.path : k === 'rowWidth' ? ck.rows : k === 'sameLength' ? ck.left : ck.value), cp = `${path}${ptrPath(primary)}`;
        const a = resolveValPtr(node, primary), b = k === 'unique' ? { ok: true, value: undefined } : resolveValPtr(node, (k === 'rowWidth' ? ck.columns : k === 'sameLength' ? ck.right : ck.array));
        if (!a.ok || !b.ok) {
            push(cp, 'CHECK_VALUE_ABSENT', 'relational check target absent');
            continue;
        }
        if (k === 'unique')
            !Array.isArray(a.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected array') : new Set(a.value.map(canonicalJson)).size !== a.value.length && push(cp, 'CHECK_FAILED', 'duplicate elements in unique check');
        else if (k === 'rowWidth')
            !Array.isArray(a.value) || !Array.isArray(b.value) || !a.value.every(Array.isArray) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected rows and columns arrays') : !a.value.every(r => r.length === b.value.length) && push(cp, 'CHECK_FAILED', 'row width mismatch');
        else if (k === 'member')
            !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected array') : !b.value.some(x => canonicalJson(x) === canonicalJson(a.value)) && push(cp, 'CHECK_FAILED', 'value not a member of array');
        else if (k === 'sameLength')
            !Array.isArray(a.value) || !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected arrays') : a.value.length !== b.value.length && push(cp, 'CHECK_FAILED', 'array lengths differ');
        else if (k === 'index')
            !safeNum(a.value, true) || !Array.isArray(b.value) ? push(cp, 'CHECK_TYPE_MISMATCH', 'expected integer and array') : (a.value < 0 || a.value >= b.value.length) && push(cp, 'CHECK_FAILED', 'index out of bounds');
    }
    (contract.assetProps ?? []).forEach(ap => { const r = resolveValPtr(node, ap.path); if (!r.ok || !isRec(r.value) || typeof r.value.assetId !== 'string' || UNSAFE_STR.test(r.value.assetId))
        return; const apPath = `${path}${ptrPath(ap.path)}.assetId`, media = assets.get(r.value.assetId); media === undefined ? push(apPath, 'COMPONENT_ASSET_UNKNOWN', `unknown local asset "${r.value.assetId}"`) : !ap.mediaTypes.includes(media) && push(apPath, 'COMPONENT_ASSET_MEDIA_TYPE', `asset "${r.value.assetId}" mediaType "${media}" not allowed`); });
};
export const buildAssetMap = (inv, sources) => new Map(inv instanceof Map ? [...inv].map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : inv ? Object.entries(inv).map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : Array.isArray(sources) ? sources.filter((s) => isRec(s) && typeof s.id === 'string' && typeof s.mediaType === 'string').map(s => [s.id, s.mediaType]) : []);
