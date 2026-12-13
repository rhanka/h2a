import { canonicalJson } from '../editing/digest.js';
export const SNAPSHOT_BYTES = 16_777_216;
export function refuse(code) {
    throw new Error(code);
}
function parse(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        return refuse('INVALID_JSON');
    }
}
/** Scan tokens and decoded keys iteratively before materialising the JSON tree. */
export function strictJson(bytes, limit, budget) {
    if (bytes.byteLength > limit)
        refuse('JSON_BYTE_LIMIT');
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    }
    catch {
        return refuse('INVALID_UTF8');
    }
    const token = /[ \t\r\n]*(["{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|$)/y;
    const stringEnd = /["\\]/g;
    const keySeparator = /[ \t\r\n]*:/y;
    const stack = [];
    while (token.lastIndex < text.length) {
        const match = token.exec(text);
        if (!match)
            return refuse('INVALID_JSON');
        const [, value] = match;
        if (!value)
            break;
        if (value === '{' || value === '[') {
            stack.push(value === '{' ? new Set() : null);
            if (stack.length > 128)
                refuse('JSON_DEPTH_LIMIT');
        }
        else if (value === '}' || value === ']') {
            stack.pop();
            continue;
        }
        else if (value === ':' || value === ',') {
            continue;
        }
        else if (value === '"') {
            const start = token.lastIndex;
            stringEnd.lastIndex = start;
            let boundary;
            while ((boundary = stringEnd.exec(text)) && boundary[0] === '\\')
                stringEnd.lastIndex++;
            if (!boundary)
                refuse('INVALID_JSON');
            token.lastIndex = stringEnd.lastIndex;
            if (token.lastIndex - start > 16_384 * 12 + 1)
                refuse('JSON_STRING_LIMIT');
            const decoded = parse(text.slice(start - 1, token.lastIndex));
            if (/[\uD800-\uDFFF]/u.test(decoded))
                refuse('LONE_SURROGATE');
            if (decoded.length > 16_384 && [...decoded].length > 16_384)
                refuse('JSON_STRING_LIMIT');
            const keys = stack.at(-1);
            keySeparator.lastIndex = token.lastIndex;
            if (keys && keySeparator.test(text)) {
                if (keys.has(decoded))
                    refuse('DUPLICATE_KEY');
                keys.add(decoded);
                if (keys.size > 256)
                    refuse('JSON_PROPERTY_LIMIT');
            }
        }
        else if (/^[-0-9]/.test(value)) {
            if (value.length > 256)
                refuse('JSON_NUMBER_LIMIT');
            const number = Number(value);
            if (!Number.isFinite(number))
                refuse('NON_FINITE_NUMBER');
            // Any exact integer outside the safe range rounds to an unsafe integer or infinity.
            if (Number.isInteger(number) && !Number.isSafeInteger(number))
                refuse('UNSAFE_INTEGER');
        }
        if (++budget.nodes > 1_000_000)
            refuse('JSON_NODE_LIMIT');
    }
    return parse(text);
}
export function canonicalizeSnapshotJson(bytes) {
    return canonicalJson(strictJson(bytes, SNAPSHOT_BYTES, { nodes: 0 }));
}
