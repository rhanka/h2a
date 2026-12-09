/**
 * Terminal renderer (Focus-M1 L1).
 *
 * Renders a `FocusDocument` to a plain-text terminal string. Read-only FocusSnapshot:
 * affordances appear as disabled metadata; diagrams fall back to text (no diagram adapter);
 * markdown prose is emitted as-is (terminal has no markdown engine).
 *
 * Align the CLI/terminal render with ARCH-21 resource_terminal / RF11 renderer (no duplication):
 * this stays a pure string builder with no ANSI/color side effects.
 */
import { preparePresentation } from "./presentation.js";
import { evidenceIndex, reportAnnexes } from './evidence.js';
const collapseLines = (value) => value.replace(/[\r\n\u2028\u2029]+/g, " ");
const renderInputsAndCriterion = (inputs, completionCriterion) => {
    const lines = [];
    if (inputs?.length) {
        for (const inp of inputs) {
            lines.push(`  Input: ${inp.label ?? inp.ref} (${inp.ref})`);
        }
    }
    if (completionCriterion !== undefined) {
        lines.push(`  Completion: ${completionCriterion}`);
    }
    return lines;
};
const rule = (width) => "=".repeat(Math.max(8, width));
const renderQuestion = (q) => {
    const lines = [`Q: ${q.question}  [${q.state}]`];
    if (q.context !== undefined)
        lines.push(`   Context: ${q.context}`);
    if (q.readingTimeMinutes !== undefined)
        lines.push(`   Reading time: ${q.readingTimeMinutes} min`);
    if (q.recommendedAnswer !== undefined) {
        lines.push(`   préco: ${q.recommendedAnswer}`);
    }
    if (q.answer !== undefined) {
        lines.push(`   answer: ${q.answer}`);
    }
    lines.push(...renderInputsAndCriterion(q.inputs, q.completionCriterion));
    return lines.join("\n");
};
const renderOptionSet = (s) => {
    const head = s.title !== undefined ? `Options — ${s.title}` : "Options";
    const opts = s.options.map((o) => {
        const mark = o.annotation === "none" ? "( )" : `(${o.annotation})`;
        const comment = o.annotationComment !== undefined ? ` — ${o.annotationComment}` : "";
        const body = o.body !== undefined ? `\n      ${o.body}` : "";
        return `  ${mark} ${o.label} — ${o.consequence ?? ""}${comment}${body}`;
    });
    return [head, ...opts].join("\n");
};
const renderAmendmentTrace = (steps) => {
    if (steps.length === 0)
        return "Amendment trace: (none)";
    const lines = steps.map((st, i) => `  ${i + 1}. [${st.at}] ${st.author}: ${st.summary}`);
    return ["Amendment trace:", ...lines].join("\n");
};
const renderDiagram = (d) => d.source !== undefined
    ? [
        `Diagram (${d.syntax}) — ${collapseLines(d.alt)}`,
        ...d.source.split("\n").map((l) => `  | ${l}`),
    ].join("\n")
    : `Diagram (${collapseLines(d.renderComponent)}) — ${collapseLines(d.alt)} [${collapseLines(d.sourceRef)}]`;
const renderNode = (node) => {
    switch (node.kind) {
        case "prose": {
            const meta = renderInputsAndCriterion(node.inputs, node.completionCriterion);
            return meta.length > 0 ? [node.markdown, ...meta].join("\n") : node.markdown;
        }
        case "question":
            return renderQuestion(node);
        case "optionSet":
            return renderOptionSet(node);
        case "outcome":
            return `Outcome [${node.modality}]: ${node.statement}`;
        case "amendmentTrace":
            return renderAmendmentTrace(node.steps);
        case "diagram":
            return renderDiagram(node);
        case "image":
            // Rendering is a later increment: the reading contract only, never bytes.
            return `Illustration — ${collapseLines(node.caption)} [source ${collapseLines(node.sourceId)}]`;
    }
};
const renderAffordances = (affordances) => {
    if (affordances.length === 0)
        return "";
    const lines = affordances.map((a) => `  [disabled] ${a.label} (${a.name} → ${a.targetRef})`);
    return ["Affordances (read-only snapshot):", ...lines].join("\n");
};
/** Render a decision-dossier document to a terminal string. */
export const renderTerminal = (doc, opts = {}) => {
    doc = preparePresentation(doc, opts.proseLimits, { mode: opts.mode });
    const r = doc.readability;
    const width = opts.width ?? 72;
    const blocks = [
        rule(width),
        `${doc.title}`,
        `subject: ${doc.subject}`,
        `ref: ${doc.ref}  cursor: ${doc.cursor}`,
        rule(width),
    ];
    blocks.push(`${opts.labels?.requestHeading ?? "Owner request"}: “${r.ownerRequestQuote}”`);
    blocks.push(`Stakes: ${r.stakes}\nReading budget: ${r.readingBudgetMinutes} min (${r.stakesLevel} stakes)`);
    if (r.glossary?.length)
        blocks.push("Glossary:\n" + r.glossary.map((entry) => `  ${entry.term}: ${entry.definition}`).join("\n"));
    for (const node of doc.sections) {
        blocks.push(renderNode(node));
    }
    blocks.push(renderAmendmentTrace(doc.amendmentTrace));
    if (evidenceIndex(doc))
        blocks.push(evidenceIndex(doc));
    if (reportAnnexes(doc, 'terminal'))
        blocks.push(reportAnnexes(doc, 'terminal'));
    const affordances = renderAffordances(doc.interactions);
    if (affordances !== "")
        blocks.push(affordances);
    return blocks.join("\n\n") + "\n";
};
