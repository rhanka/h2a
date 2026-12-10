import { decodeEvidence, evidenceLines, evidenceText, sha256 } from './evidence-bytes.js';
import { array, fail, imageDimensions, record, svgText, text } from './evidence-shape.js';
export const isTextSource = (media) => /^text\/[a-z0-9.+-]+$/.test(media)
    || ['application/json', 'application/yaml', 'application/x-yaml', 'application/x-ndjson'].includes(media);
export function checkSources(value, register) {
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
        if (!isTextSource(media) && !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'].includes(media))
            fail(`${path}.mediaType`, 'unsupported_media', `Unsupported media for source ${s.id}`);
        let bytes;
        try {
            bytes = decodeEvidence(text(s.data, `${path}.data`, true));
        }
        catch {
            return fail(`${path}.data`, 'source_encoding', `Invalid base64 for source ${s.id}`);
        }
        if (!Number.isSafeInteger(s.size) || s.size !== bytes.length)
            fail(`${path}.size`, 'source_size', `Byte size mismatch for source ${s.id}`);
        if (!/^[a-f0-9]{64}$/.test(s.sha256) || sha256(bytes) !== s.sha256)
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
            // Declared SVG whose bytes are no `<svg` root keeps the structural media refusal, before any metadata check.
            const markup = media === 'image/svg+xml' ? svgText(bytes) : undefined;
            if (media === 'image/svg+xml' && markup === undefined)
                fail(`${path}.mediaType`, 'unsupported_media', `Unsupported media for source ${s.id}`);
            text(s.alt, `${path}.alt`);
            // An SVG with no intrinsic size uses its declared width/height as its viewport.
            const declared = Number.isSafeInteger(s.width) && Number.isSafeInteger(s.height)
                ? [s.width, s.height] : undefined;
            const dimensions = imageDimensions(bytes, media) ?? (markup !== undefined ? declared : undefined);
            if (!dimensions || !Number.isSafeInteger(s.width) || !Number.isSafeInteger(s.height)
                || dimensions[0] <= 0 || dimensions[1] <= 0 || dimensions[0] !== s.width || dimensions[1] !== s.height)
                fail(path, 'image_metadata', `Image dimensions/signature mismatch for source ${s.id}`);
        }
        return s;
    });
    return { sources, lineCounts };
}
