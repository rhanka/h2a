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
/** Only the visible label counts. The portable page allows web links and local anchors.
 * Images render only from inline `data:image/...;base64` URIs (built by the host from local
 * files); any other source stays visible alt text and is never fetched. */
export function inlineParts(text) {
    const parts = [];
    const marks = /!\[([^\]\n]*)\]\((data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+)\)|\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|\[([^\]\n]+)\]\(([^\s)]+)\)/g;
    let offset = 0;
    for (const match of text.matchAll(marks)) {
        const start = match.index;
        if (start > offset)
            parts.push({ kind: "text", text: text.slice(offset, start) });
        if (match[2] !== undefined) {
            const alt = match[1];
            parts.push(alt.trim() ? { kind: "image", text: alt, href: match[2] } : { kind: "text", text: alt });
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
