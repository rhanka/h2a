import { splitMarkdownTableCells } from "./markdown-table.js";
const heading = /^ {0,3}(#{1,6})\s+(.+)$/;
const bullet = /^(\s*)(?:[-*+•]|(\d{1,9})[.)])\s+(.*)$/;
const tableStart = (lines, index) => lines[index].includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1] ?? "") &&
    splitMarkdownTableCells(lines[index + 1]).every(cell => /^:?-{3,}:?$/.test(cell));
/** The portable Markdown subset. The gate and both offline renderers use these same boundaries. */
export function parseProse(markdown) {
    const lines = markdown.split(/\r\n?|\n/);
    const blocks = [];
    let paragraph = [];
    let list;
    let itemIndent = 0;
    let paragraphBreak = false;
    const flushParagraph = () => {
        if (paragraph.length)
            blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
        paragraph = [];
    };
    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (!line.trim()) {
            flushParagraph();
            paragraphBreak = true;
            // An indented continuation still belongs to the current item after a blank line.
            if (list && (lines[index + 1]?.search(/\S/) ?? -1) < itemIndent &&
                !bullet.test(lines[index + 1] ?? ""))
                list = undefined;
            continue;
        }
        const title = heading.exec(line);
        if (title) {
            flushParagraph();
            list = undefined;
            blocks.push({ kind: "heading", level: title[1].length, text: title[2].replace(/\s+#+\s*$/, "").trim() });
        }
        else if (tableStart(lines, index)) {
            flushParagraph();
            list = undefined;
            const rows = [];
            index++;
            while (lines[index + 1]?.includes("|"))
                rows.push(splitMarkdownTableCells(lines[++index]));
            blocks.push({ kind: "table", columns: splitMarkdownTableCells(line), rows });
        }
        else {
            const item = bullet.exec(line);
            if (item) {
                flushParagraph();
                const ordered = item[2] !== undefined;
                if (!list || list.ordered !== ordered) {
                    list = { kind: "list", ordered, start: Number(item[2] ?? 1), items: [] };
                    blocks.push(list);
                }
                itemIndent = line.length - item[3].length;
                list.items.push([item[3].trim()]);
            }
            else if (list) {
                const parts = list.items[list.items.length - 1];
                if (paragraphBreak)
                    parts.push(line.trim());
                else
                    parts[parts.length - 1] += " " + line.trim();
            }
            else {
                paragraph.push(line.trim());
            }
        }
        paragraphBreak = false;
    }
    flushParagraph();
    return blocks;
}
export const escapeProse = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** Raster-only inline image gate shared by every renderer and the build-time host inliner. */
export const INLINE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const INLINE_IMAGE_MAX_BASE64 = 4 * Math.ceil(INLINE_IMAGE_MAX_BYTES / 3);
const INLINE_IMAGE_MAX_DIMENSION = 8192, INLINE_IMAGE_MAX_PIXELS = 25_000_000, INLINE_IMAGE_MAX_ANIMATED_PIXELS = 100_000_000, INLINE_IMAGE_MAX_FRAMES = 200;
const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const be32 = (b, i) => ((be16(b, i) << 16) | be16(b, i + 2)) >>> 0;
const le16 = (b, i) => b[i] | (b[i + 1] << 8);
const le24 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const le32 = (b, i) => (le16(b, i) | (le16(b, i + 2) << 16)) >>> 0;
const asciiAt = (b, text, offset = 0) => b.length >= offset + text.length && [...text].every((c, i) => b[offset + i] === c.charCodeAt(0));
/** Mime from magic bytes, plus header dimensions and frame count; dimensions stay unset when unverifiable. */
function rasterInfo(b) {
    if (b.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v)) {
        const info = { mime: "image/png", frames: 1 };
        if (b.length >= 24 && asciiAt(b, "IHDR", 12)) {
            info.width = be32(b, 16);
            info.height = be32(b, 20);
            for (let p = 8; p + 8 <= b.length && !asciiAt(b, "IEND", p + 4); p += 12 + be32(b, p))
                if (asciiAt(b, "acTL", p + 4) && p + 12 <= b.length)
                    info.frames = be32(b, p + 8);
        }
        return info;
    }
    if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) {
        const info = { mime: "image/jpeg", frames: 1 };
        for (let p = 2; p + 1 < b.length;) {
            if (b[p] !== 255) {
                p++;
                continue;
            }
            const marker = b[p + 1];
            if (marker === 216 || marker === 217 || marker === 1 || (marker >= 208 && marker <= 215)) {
                p += 2;
                continue;
            }
            if (marker === 218 || p + 3 >= b.length)
                break;
            const len = be16(b, p + 2);
            if (len < 2)
                break;
            if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
                if (p + 8 < b.length) {
                    info.height = be16(b, p + 5);
                    info.width = be16(b, p + 7);
                }
                break;
            }
            p += 2 + len;
        }
        return info;
    }
    if (asciiAt(b, "GIF87a") || asciiAt(b, "GIF89a")) {
        const info = { mime: "image/gif", frames: 0 };
        if (b.length >= 10) {
            info.width = le16(b, 6);
            info.height = le16(b, 8);
        }
        if (b.length >= 13) {
            let p = 13;
            if (b[10] & 128)
                p += 3 * 2 ** ((b[10] & 7) + 1);
            const blocks = () => { while (p < b.length && b[p] > 0)
                p += 1 + b[p]; p++; };
            let ok = true;
            while (p < b.length && ok) {
                const tag = b[p];
                if (tag === 59)
                    break;
                if (tag === 33) {
                    p += 2;
                    blocks();
                }
                else if (tag === 44) {
                    info.frames = (info.frames ?? 0) + 1;
                    const packed = b[p + 9] ?? 0;
                    p += 10 + (packed & 128 ? 3 * 2 ** ((packed & 7) + 1) : 0) + 1;
                    blocks();
                }
                else
                    ok = false;
            }
            if (!ok)
                info.frames = INLINE_IMAGE_MAX_FRAMES + 1;
        }
        return info;
    }
    if (asciiAt(b, "RIFF") && asciiAt(b, "WEBP", 8)) {
        const info = { mime: "image/webp", frames: 1 };
        if (asciiAt(b, "VP8X", 12)) {
            if (b.length >= 30) {
                info.width = le24(b, 24) + 1;
                info.height = le24(b, 27) + 1;
                if (b[20] & 2) {
                    info.frames = 0;
                    for (let p = 20 + le32(b, 16); p + 8 <= b.length; p += 8 + le32(b, p + 4) + (le32(b, p + 4) & 1))
                        if (asciiAt(b, "ANMF", p))
                            info.frames++;
                }
            }
        }
        else if (asciiAt(b, "VP8L", 12)) {
            if (b.length >= 25 && b[20] === 47) {
                const v = le32(b, 21);
                info.width = (v & 16383) + 1;
                info.height = ((v >>> 14) & 16383) + 1;
            }
        }
        else if (asciiAt(b, "VP8 ", 12)) {
            if (b.length >= 30 && b[23] === 157 && b[24] === 1 && b[25] === 42) {
                info.width = le16(b, 26) & 16383;
                info.height = le16(b, 28) & 16383;
            }
        }
        return info;
    }
    return undefined;
}
/** Mime sniffed from magic bytes only; the declared type is never trusted. */
export const sniffInlineImageMime = (bytes) => rasterInfo(bytes)?.mime;
/** Refusal reason for bytes that are not a bounded raster image, or undefined when they pass (SVG refused entirely). */
export function inlineRasterImageProblem(bytes, expected, source) {
    if (bytes.length > INLINE_IMAGE_MAX_BYTES)
        return `"${source}" exceeds the ${INLINE_IMAGE_MAX_BYTES}-byte inline image limit`;
    const info = rasterInfo(bytes);
    if (!info)
        return `"${source}" is not a PNG, JPEG, GIF or WebP image by magic bytes (SVG images are refused)`;
    if (expected !== "any" && info.mime !== expected)
        return `"${source}" declares ${expected} but its bytes are ${info.mime}`;
    if (!info.width || !info.height)
        return `"${source}" ${info.mime} dimensions cannot be verified and the image is refused`;
    const pixels = info.width * info.height, frames = info.frames ?? 0;
    if (info.width > INLINE_IMAGE_MAX_DIMENSION || info.height > INLINE_IMAGE_MAX_DIMENSION || pixels > INLINE_IMAGE_MAX_PIXELS
        || frames < 1 || frames > INLINE_IMAGE_MAX_FRAMES || pixels * frames > INLINE_IMAGE_MAX_ANIMATED_PIXELS)
        return `"${source}" ${info.mime} dimensions ${info.width}x${info.height} in ${frames} frame(s) exceed the inline image limits`;
    return undefined;
}
/** Render-entry check: base64 length is bounded before any decode, then bytes pass the raster gate. */
function validInlineImage(href) {
    const b64 = href.slice(href.indexOf(",") + 1);
    if (b64.length > INLINE_IMAGE_MAX_BASE64 || b64.length % 4)
        return false;
    const decode = globalThis.atob;
    if (!decode)
        return false;
    try {
        const bytes = Uint8Array.from(decode(b64), c => c.charCodeAt(0));
        return inlineRasterImageProblem(bytes, href.slice(5, href.indexOf(";")), "inline image") === undefined;
    }
    catch {
        return false;
    }
}
/** Only the visible label counts. The portable page allows web links and local anchors.
 * Images render only from inline raster `data:image/...;base64` URIs whose bytes pass the
 * raster gate above (built by the host from local files); any other source stays visible
 * alt text and is never fetched. */
export function inlineParts(text) {
    const parts = [];
    const marks = /!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+)\)|\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|\[([^\]\n]+)\]\(([^\s)]+)\)/g;
    let offset = 0;
    for (const match of text.matchAll(marks)) {
        const start = match.index;
        if (start > offset)
            parts.push({ kind: "text", text: text.slice(offset, start) });
        if (match[2] !== undefined) {
            const alt = match[1];
            parts.push(alt.trim() && validInlineImage(match[2]) ? { kind: "image", text: alt, href: match[2] } : { kind: "text", text: alt });
        }
        else if (match[6] !== undefined) {
            const href = match[7];
            parts.push(/^(?:https?:\/\/|#)/i.test(href)
                ? { kind: "link", text: match[6], href }
                : { kind: "text", text: match[6] });
        }
        else if (match[5] !== undefined)
            parts.push({ kind: "code", text: match[5] });
        else
            parts.push({ kind: "strong", text: (match[3] ?? match[4]) });
        offset = start + match[0].length;
    }
    if (offset < text.length)
        parts.push({ kind: "text", text: text.slice(offset) });
    return parts;
}
export const visibleInlineText = (s) => inlineParts(s).map(part => part.text).join("");
export function renderInlineProse(text) {
    return inlineParts(text).map(part => {
        const label = escapeProse(part.text);
        switch (part.kind) {
            case "text": return label;
            case "strong": return `<strong>${label}</strong>`;
            case "code": return `<code>${label}</code>`;
            case "link": return `<a href="${escapeProse(part.href)}">${label}</a>`;
            case "image": return `<img src="${escapeProse(part.href)}" alt="${label}">`;
        }
    }).join("");
}
export function renderProse(markdown) {
    return parseProse(markdown).map(block => {
        switch (block.kind) {
            case "heading": return `<h${block.level}>${renderInlineProse(block.text)}</h${block.level}>`;
            case "paragraph": return `<p>${renderInlineProse(block.text)}</p>`;
            case "list": {
                const tag = block.ordered ? "ol" : "ul";
                const start = block.ordered && block.start !== 1 ? ` start="${block.start}"` : "";
                const items = block.items.map(paragraphs => {
                    const content = paragraphs.length === 1 ? renderInlineProse(paragraphs[0])
                        : paragraphs.map(p => `<p>${renderInlineProse(p)}</p>`).join("");
                    return `<li>${content}</li>`;
                });
                return `<${tag}${start}>${items.join("")}</${tag}>`;
            }
            case "table": {
                const columns = block.columns.map(cell => `<th>${escapeProse(cell)}</th>`).join("");
                const rows = block.rows.map(row => `<tr>${row.map(cell => `<td>${escapeProse(cell)}</td>`).join("")}</tr>`);
                return `<div class="evidence-table"><table><thead><tr>${columns}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
            }
        }
    }).join("\n");
}
