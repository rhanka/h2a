import { schema } from './composition.generated.js';
import { matchesSchema } from './editing/structure.js';
import { isEvidenceDossier } from './model.js';
import { inlineParts, parseProse } from './render/prose.js';
export { FOCUS_COMPOSITION_PIN } from './composition.generated.js';
export const validateComposition = (value) => matchesSchema(schema, value);
function paragraph(text) {
    const runs = [];
    for (const part of inlineParts(text)) {
        if (part.kind === 'link')
            runs.push({ kind: 'link', text: part.text, href: part.href });
        else if (part.kind === 'strong')
            runs.push({ kind: 'strong', text: part.text });
        else if (part.kind === 'text') {
            part.text.split(/(\*[^*]+\*|(?<!\w)_[^_]+_(?!\w))/g).forEach((s, i) => {
                if (s)
                    runs.push(i % 2 ? { kind: 'emphasis', text: s.slice(1, -1) } : { kind: 'plain', text: s });
            });
        }
        else
            runs.push({ kind: 'plain', text: part.text });
    }
    return { kind: 'paragraph', runs };
}
const heading = (text) => ({ kind: 'heading', text });
const trace = (steps) => ({
    kind: 'list', items: steps.map(s => [s.at, s.author, s.summary].join(' — ')),
});
export function composeDecisionDossier(doc, frame = 'column-992') {
    if (!frame.trim())
        throw new Error('A nonempty diagram frame is required');
    const pages = [];
    const first = doc.sections[0]?.id, last = doc.sections.at(-1)?.id;
    if (!first || !last)
        return { pages };
    function add(id, role, sectionId, content) {
        pages.push({ id, role, blocks: content.map(block => ({ sectionId, ...block })) });
    }
    add('title', 'title', first, [heading(doc.title)]);
    if (doc.readability?.stakes)
        add('stakes', 'stakes', first, [paragraph(doc.readability.stakes)]);
    for (const s of doc.sections) {
        const section = (role, blocks) => add('section:' + s.id, role, s.id, blocks);
        switch (s.kind) {
            case 'prose':
                section('stakes', parseProse(s.markdown).map(b => {
                    if (b.kind === 'heading')
                        return heading(b.text);
                    if (b.kind === 'paragraph')
                        return paragraph(b.text);
                    if (b.kind === 'list')
                        return { kind: 'list', items: b.items.map(item => item.join('\n')) };
                    return b;
                }));
                break;
            case 'question':
                section('question', [heading(s.question),
                    ...[s.context, s.recommendedAnswer, s.answer].flatMap(t => t ? [paragraph(t)] : [])]);
                break;
            case 'optionSet':
                section('question', [...(s.title ? [heading(s.title)] : []), {
                        kind: 'list', items: s.options.map(o => [o.label, o.body, o.consequence].filter(Boolean).join(' — ')),
                    }]);
                break;
            case 'component':
                section('stakes', [paragraph(s.caption ?? s.alt ?? s.accessibleName ?? s.component)]);
                break;
            case 'diagram':
                section('diagram', [{ kind: 'diagram', frame }]);
                break;
            case 'outcome':
                section('outcome', [paragraph(s.statement)]);
                break;
            case 'amendmentTrace':
                section('trace', [trace(s.steps)]);
                break;
        }
    }
    if (doc.amendmentTrace.length)
        add('trace', 'trace', last, [trace(doc.amendmentTrace)]);
    if (isEvidenceDossier(doc)) {
        for (const a of doc.annexes) {
            const anchor = doc.sections.find(s => a.backRefs.includes(s.id))?.id ?? last;
            add('annex:' + a.id, 'references', anchor, [heading(a.title), paragraph(a.summary),
                ...a.blocks.map(b => {
                    if (!('text' in b))
                        return b;
                    if (b.kind === 'code')
                        return { kind: 'paragraph', runs: [{ kind: 'plain', text: b.text }] };
                    return paragraph(b.text);
                })]);
        }
        if (doc.citations.length)
            add('references', 'references', last, [{ kind: 'references', citationRefs: doc.citations.map(c => c.id) }]);
    }
    return { pages };
}
