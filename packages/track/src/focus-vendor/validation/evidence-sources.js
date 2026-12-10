import { decodeEvidence, evidenceLines, evidenceText, sha256 } from './evidence-bytes.js';
import { array, fail, imageDimensions, MAX_EMBEDDED_BYTES, record, text } from './evidence-shape.js';
export const isTextSource = (media) => /^text\/[a-z0-9.+-]+$/.test(media)
    || ['application/json', 'application/yaml', 'application/x-yaml', 'application/x-ndjson'].includes(media);
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const rec = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const provenance = (o) => {
    const f = rec(o) ? (Object.hasOwn(o, 'uri') ? ['uri'] : ['repo', 'revision', 'path']) : undefined;
    return f !== undefined && rec(o) && Object.keys(o).length === f.length && f.every((k) => typeof o[k] === 'string' && o[k].trim() !== '');
};
export function imageVerdict(s) {
    const codes = [], media = s.mediaType;
    let bytes;
    if (s.encoding === 'base64' && typeof s.data === 'string' && s.data !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(s.data))
        try {
            bytes = decodeEvidence(s.data);
        }
        catch {
            bytes = undefined;
        }
    if (!provenance(s.origin))
        codes.push('missing_image_provenance');
    if (bytes === undefined)
        codes.push('missing_or_remote_image_data');
    else if (bytes.length > MAX_EMBEDDED_BYTES)
        codes.push('embedded_image_too_large');
    const dimensions = bytes !== undefined && typeof media === 'string' && RASTER_TYPES.has(media) ? imageDimensions(bytes, media) : undefined;
    if (typeof media !== 'string' || !RASTER_TYPES.has(media) || (bytes !== undefined && bytes.length <= MAX_EMBEDDED_BYTES && dimensions === undefined))
        codes.push('unsupported_image_media_type');
    const metadata = dimensions !== undefined && Number.isSafeInteger(s.width) && Number.isSafeInteger(s.height) && dimensions[0] > 0 && dimensions[1] > 0 && dimensions[0] === s.width && dimensions[1] === s.height;
    const digest = bytes !== undefined && typeof s.sha256 === 'string' && /^[a-f0-9]{64}$/.test(s.sha256) && sha256(bytes) === s.sha256;
    const valid = codes.length === 0 && metadata && digest && bytes !== undefined && s.size === bytes.length && Object.keys(s).every((k) => ['id', 'title', 'origin', 'mediaType', 'encoding', 'data', 'sha256', 'size', 'width', 'height', 'alt'].includes(k)) && [s.id, s.title, s.alt].every((v) => typeof v === 'string' && v.trim() !== '');
    return { codes, bytes, dimensions, metadata, digest, valid };
}
const MESSAGES = { missing_image_provenance: 'carries no origin provenance (uri, or repo + revision + path)', missing_or_remote_image_data: 'carries no embedded base64 bytes; a remote URI is not accepted',
    embedded_image_too_large: 'exceeds the 64 KiB embedded image cap', unsupported_image_media_type: 'is not a supported raster for its declared media type' };
/** The single source-validation pass: image sources are identified by media type, by an image-section reference, or by image metadata, decoded once, and judged once. */
export function checkImageSources(value) {
    const issues = [], valid = new Set(), known = new Set(), imageIndexes = new Set(), byIndex = new Map();
    const root = rec(value) ? value : undefined, sources = root && Array.isArray(root.sources) ? root.sources : [];
    const referenced = new Set();
    if (root && Array.isArray(root.sections))
        for (const s of root.sections)
            if (rec(s) && s.kind === 'image' && typeof s.sourceId === 'string')
                referenced.add(s.sourceId);
    sources.forEach((raw, i) => {
        if (!rec(raw))
            return;
        if (typeof raw.id === 'string')
            known.add(raw.id);
        if (!((typeof raw.mediaType === 'string' && raw.mediaType.startsWith('image/')) || (typeof raw.id === 'string' && referenced.has(raw.id)) || ['width', 'height', 'alt'].some((k) => Object.hasOwn(raw, k))))
            return;
        imageIndexes.add(i);
        const verdict = imageVerdict(raw);
        byIndex.set(i, verdict);
        if (verdict.valid && typeof raw.id === 'string')
            valid.add(raw.id);
        for (const code of verdict.codes)
            issues.push({ path: `$.sources[${i}]`, code, message: `source "${typeof raw.id === 'string' ? raw.id : i}" ${MESSAGES[code]}` });
    });
    return { issues, valid, known, imageIndexes, byIndex };
}
export function checkSources(value, register, pre) {
    const lineCounts = new Map();
    const sources = array(value, '$.sources').map((raw, i) => {
        const path = `$.sources[${i}]`;
        const s = record(raw, path, ['id', 'title', 'origin', 'mediaType', 'encoding', 'data', 'sha256', 'size'], ['width', 'height', 'alt']);
        for (const key of ['id', 'title', 'mediaType', 'sha256'])
            text(s[key], `${path}.${key}`);
        register(s.id, `${path}.id`);
        const origin = s.origin;
        const fields = origin && Object.hasOwn(origin, 'uri') ? ['uri'] : ['repo', 'revision', 'path'];
        record(origin, `${path}.origin`, fields);
        for (const key of fields)
            text(origin[key], `${path}.origin.${key}`);
        if (s.encoding !== 'base64')
            fail(`${path}.encoding`, 'source_encoding', 'Only original base64 bytes are accepted');
        const media = s.mediaType;
        if (!isTextSource(media) && !RASTER_TYPES.has(media))
            fail(`${path}.mediaType`, 'unsupported_media', `Unsupported media for source ${s.id}`);
        const verdict = pre?.get(i) ?? (isTextSource(media) ? undefined : imageVerdict(s));
        let bytes;
        try {
            bytes = verdict !== undefined ? verdict.bytes ?? fail(`${path}.data`, 'source_encoding', `Invalid base64 for source ${s.id}`) : decodeEvidence(text(s.data, `${path}.data`, true));
        }
        catch {
            return fail(`${path}.data`, 'source_encoding', `Invalid base64 for source ${s.id}`);
        }
        if (!Number.isSafeInteger(s.size) || s.size !== bytes.length)
            fail(`${path}.size`, 'source_size', `Byte size mismatch for source ${s.id}`);
        if (!(verdict !== undefined ? verdict.digest : /^[a-f0-9]{64}$/.test(s.sha256) && sha256(bytes) === s.sha256))
            fail(`${path}.sha256`, 'source_digest', `SHA-256 mismatch for source ${s.id}`);
        if (isTextSource(media)) {
            try {
                lineCounts.set(s.id, evidenceLines(evidenceText(bytes)).length);
            }
            catch {
                fail(`${path}.data`, 'source_encoding', `Invalid UTF-8 for source ${s.id}`);
            }
            for (const key of ['width', 'height', 'alt'])
                if (s[key] !== undefined)
                    fail(`${path}.${key}`, 'invalid_evidence', 'Image metadata on text');
        }
        else {
            if (bytes.length > MAX_EMBEDDED_BYTES)
                fail(`${path}.data`, 'embedded_image_too_large', `Embedded image exceeds 64 KiB for source ${s.id}`);
            text(s.alt, `${path}.alt`);
            if (verdict?.dimensions === undefined)
                fail(`${path}.mediaType`, 'unsupported_image_media_type', `Image signature mismatch for source ${s.id}`);
            if (!verdict?.metadata)
                fail(path, 'image_metadata', `Image dimensions mismatch for source ${s.id}`);
        }
        return s;
    });
    return { sources, lineCounts };
}
