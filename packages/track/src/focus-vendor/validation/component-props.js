import { canonicalJson } from '../editing/digest.js';
const isRec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v), LONE_SURR = /[\uD800-\uDFFF]/u;
const UNSAFE = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>|\{\{[\s\S]*\}\}|\$\{[\s\S]*\}|\b(?:https?|ftp|wss?):\/\/|^\s*(?:\/\/[a-z0-9.-]+|javascript:|vbscript:|data:text\/html|data:image\/svg\+xml|function\s*\(|\([^)]*\)\s*=>)|@(?:import|media|keyframes)\b|\b(?:url|expression)\s*\(|\{[^{}]*[a-z-]+\s*:\s*[^;{}]+|\b[a-z-]+\s*:\s*[^;\n{}]+;\s*[a-z-]+\s*:|^\s*[a-z][a-z-]*\s*:\s*[^;\n{}]+;\s*$/i;
const exactKeys = (o, ks) => Object.keys(o).length === ks.length && ks.every(k => Object.hasOwn(o, k)), safeNum = (v, int = false) => typeof v === 'number' && Number.isFinite(v) && (int ? Number.isSafeInteger(v) : !Number.isInteger(v) || Number.isSafeInteger(v));
const isScalar = (v) => v === null || typeof v === 'boolean' || safeNum(v) || (typeof v === 'string' && !LONE_SURR.test(v) && [...v].length <= 16384), jType = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
const sTypes = (s) => 'enum' in s ? new Set(s.enum.map(jType)) : 'const' in s ? new Set([jType(s.const)]) : new Set([s.type === 'integer' ? 'number' : String(s.type)]), branches = (s) => Array.isArray(s.oneOf) ? s.oneOf : [s];
const unionDisc = (bs) => !bs.every(b => b.type === 'object') ? undefined : bs[0].required.find(k => bs.every(b => b.required.includes(k) && isRec(b.properties[k]) && 'const' in b.properties[k]) && new Set(bs.map(b => canonicalJson(b.properties[k].const))).size === bs.length);
const admitSchema = (s, d, b, u = true) => {
    if (d > 24 || !isRec(s))
        return false;
    const ks = Object.keys(s);
    if ('oneOf' in s) {
        const ok = u && ks.length === 1 && Array.isArray(s.oneOf) && s.oneOf.length >= 2 && s.oneOf.length <= 16 && (b.n += s.oneOf.length) <= 16384 && s.oneOf.every(x => admitSchema(x, d + 1, b, false));
        const bs = ok ? s.oneOf : [], ts = bs.map(sTypes);
        return ok && (new Set(ts.flatMap(x => [...x])).size === ts.reduce((n, x) => n + x.size, 0) || unionDisc(bs) !== undefined);
    }
    return 'enum' in s ? ks.length === 1 && Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every(isScalar) && new Set(s.enum.map(canonicalJson)).size === s.enum.length
        : 'const' in s ? ks.length === 1 && isScalar(s.const)
            : s.type === 'boolean' || s.type === 'null' ? ks.length === 1
                : s.type === 'number' || s.type === 'integer' ? exactKeys(s, ['type', 'minimum', 'maximum']) && safeNum(s.minimum, s.type === 'integer') && safeNum(s.maximum, s.type === 'integer') && s.minimum <= s.maximum
                    : s.type === 'string' ? ks.every(k => k === 'type' || k === 'minLength' || k === 'maxLength') && safeNum(s.maxLength, true) && s.maxLength >= 0 && s.maxLength <= 16384 && (s.minLength === undefined || (safeNum(s.minLength, true) && s.minLength >= 0 && s.minLength <= s.maxLength))
                        : s.type === 'array' ? ks.every(k => k === 'type' || k === 'items' || k === 'minItems' || k === 'maxItems') && safeNum(s.maxItems, true) && s.maxItems >= 0 && s.maxItems <= 1000 && (s.minItems === undefined || (safeNum(s.minItems, true) && s.minItems >= 0 && s.minItems <= s.maxItems)) && admitSchema(s.items, d + 1, b)
                            : s.type === 'object' && exactKeys(s, ['type', 'additionalProperties', 'properties', 'required']) && s.additionalProperties === false && isRec(s.properties) && Object.keys(s.properties).length <= 256 && Array.isArray(s.required) && new Set(s.required).size === s.required.length && s.required.every(r => typeof r === 'string' && Object.hasOwn(s.properties, r)) && Object.values(s.properties).every(p => admitSchema(p, d + 1, b));
};
const parsePtr = (p) => typeof p === 'string' && p.startsWith('/props/values/') && !/~(?![01])/.test(p) ? p.slice(14).split('/').map(s => s.replace(/~1/g, '/').replace(/~0/g, '~')) : undefined;
const walkAsset = (r, segs) => (ls => !!ls?.length && ls.every(l => l.type === 'object' && isRec(l.properties.assetId) && l.properties.assetId.type === 'string'))(segs.reduce((cur, seg) => cur && cur.reduce((acc, b) => acc && b.type === 'object' && Object.hasOwn(b.properties, seg) ? [...acc, ...branches(b.properties[seg])] : undefined, []), branches(r)));
export const admitApprovedSnapshot = (contracts, out, b = { n: 0 }) => contracts.forEach((c, i) => {
    const cp = `$.contractSnapshot.contracts[${i}]`;
    if (c.status === 'needs-work' && c.propsSchema === undefined)
        return;
    if (!admitSchema(c.propsSchema, 0, b) || !branches(c.propsSchema).every(x => x.type === 'object'))
        return void out.push({ path: `${cp}.propsSchema`, code: 'COMPONENT_SCHEMA_INVALID', message: 'invalid closed propsSchema' });
    (c.assetProps ?? []).forEach((ap, j) => { const segs = isRec(ap) ? parsePtr(ap.path) : undefined; (!segs || !Array.isArray(ap.mediaTypes) || !ap.mediaTypes.length || !ap.mediaTypes.every(m => typeof m === 'string') || !walkAsset(c.propsSchema, segs)) && out.push({ path: `${cp}.assetProps[${j}]`, code: 'COMPONENT_SCHEMA_INVALID', message: 'invalid assetProp declaration' }); });
});
const validateVal = (v, s, path, out, d = 0) => {
    const fail = (p, m, code = 'COMPONENT_PROP_INVALID') => void out.push({ path: p, code, message: m });
    if (typeof v === 'function' || (typeof v === 'string' && UNSAFE.test(v)))
        return fail(path, 'unsafe non-declarative prop value', 'COMPONENT_PROP_UNSAFE');
    if (d > 32)
        return fail(path, 'data nesting depth exceeds 32');
    if ('oneOf' in s) {
        const bs = s.oneOf, disc = unionDisc(bs), b = disc !== undefined ? (isRec(v) && Object.hasOwn(v, disc) && isScalar(v[disc]) ? bs.find(x => canonicalJson(x.properties[disc].const) === canonicalJson(v[disc])) : undefined) : bs.find(x => sTypes(x).has(jType(v)));
        return b ? validateVal(v, b, path, out, d) : fail(disc !== undefined && isRec(v) ? `${path}.${disc}` : path, 'value matches no union branch');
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
        return !Array.isArray(v) || v.length < (s.minItems ?? 0) || v.length > s.maxItems ? fail(path, 'invalid array') : void v.forEach((item, i) => validateVal(item, s.items, `${path}[${i}]`, out, d + 1));
    if (!isRec(v))
        return fail(path, 'expected an object');
    const props = s.properties, keys = Object.keys(v).sort();
    keys.forEach(k => !Object.hasOwn(props, k) && fail(`${path}.${k}`, `undeclared property "${k}"`));
    [...s.required].sort().forEach(r => !Object.hasOwn(v, r) && fail(`${path}.${r}`, `missing required property "${r}"`));
    keys.forEach(k => Object.hasOwn(props, k) && validateVal(v[k], props[k], `${path}.${k}`, out, d + 1));
};
export const validateComponentProps = (node, path, contract, assets, out) => {
    const props = node.props;
    if (isRec(props.values) && isRec(contract.propsSchema))
        validateVal(props.values, contract.propsSchema, `${path}.props.values`, out);
    (contract.assetProps ?? []).forEach(ap => { const segs = parsePtr(ap.path), cur = segs.reduce((v, k) => isRec(v) && Object.hasOwn(v, k) ? v[k] : undefined, props.values); if (!isRec(cur) || typeof cur.assetId !== 'string' || UNSAFE.test(cur.assetId))
        return; const apPath = `${path}.props.values.${segs.join('.')}.assetId`, media = assets.get(cur.assetId); media === undefined ? out.push({ path: apPath, code: 'COMPONENT_ASSET_UNKNOWN', message: `unknown local asset "${cur.assetId}"` }) : !ap.mediaTypes.includes(media) && out.push({ path: apPath, code: 'COMPONENT_ASSET_MEDIA_TYPE', message: `asset "${cur.assetId}" mediaType "${media}" not allowed` }); });
};
export const buildAssetMap = (inv, sources) => new Map(inv instanceof Map ? [...inv].map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : inv ? Object.entries(inv).map(([k, v]) => [k, typeof v === 'string' ? v : v.mediaType]) : Array.isArray(sources) ? sources.filter((s) => isRec(s) && typeof s.id === 'string' && typeof s.mediaType === 'string').map(s => [s.id, s.mediaType]) : []);
