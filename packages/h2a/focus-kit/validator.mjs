/*!
MIT License

Copyright (c) 2025 Fabien Antoine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

@noble/hashes@2.0.1
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
*/
// ../../focus/src/model.ts
var isReportDocument = (doc) => "kind" in doc && doc.kind === "report";
var isEvidenceDossier = (doc) => "schemaVersion" in doc && doc.schemaVersion === 2;

// ../../focus/src/render/markdown-table.ts
function splitMarkdownTableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

// ../../focus/src/render/prose.ts
var heading = /^ {0,3}(#{1,6})\s+(.+)$/;
var bullet = /^(\s*)(?:[-*+•]|(\d{1,9})[.)])\s+(.*)$/;
var tableStart = (lines, index) => lines[index].includes("|") && /^\s*\|?\s*:?-{3,}/.test(lines[index + 1] ?? "") && splitMarkdownTableCells(lines[index + 1]).every((cell) => /^:?-{3,}:?$/.test(cell));
function parseProse(markdown) {
  const lines = markdown.split(/\r\n?|\n/);
  const blocks = [];
  let paragraph = [];
  let list;
  let itemIndent = 0;
  let paragraphBreak = false;
  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) {
      flushParagraph();
      paragraphBreak = true;
      if (list && (lines[index + 1]?.search(/\S/) ?? -1) < itemIndent && !bullet.test(lines[index + 1] ?? "")) list = void 0;
      continue;
    }
    const title = heading.exec(line);
    if (title) {
      flushParagraph();
      list = void 0;
      blocks.push({ kind: "heading", level: title[1].length, text: title[2].replace(/\s+#+\s*$/, "").trim() });
    } else if (tableStart(lines, index)) {
      flushParagraph();
      list = void 0;
      const rows = [];
      index++;
      while (lines[index + 1]?.includes("|")) rows.push(splitMarkdownTableCells(lines[++index]));
      blocks.push({ kind: "table", columns: splitMarkdownTableCells(line), rows });
    } else {
      const item = bullet.exec(line);
      if (item) {
        flushParagraph();
        const ordered = item[2] !== void 0;
        if (!list || list.ordered !== ordered) {
          list = { kind: "list", ordered, start: Number(item[2] ?? 1), items: [] };
          blocks.push(list);
        }
        itemIndent = line.length - item[3].length;
        list.items.push([item[3].trim()]);
      } else if (list) {
        const parts = list.items[list.items.length - 1];
        if (paragraphBreak) parts.push(line.trim());
        else parts[parts.length - 1] += " " + line.trim();
      } else {
        paragraph.push(line.trim());
      }
    }
    paragraphBreak = false;
  }
  flushParagraph();
  return blocks;
}
function inlineParts(text2) {
  const parts = [];
  const marks = /\*\*([^*]+?)\*\*|__([^_]+?)__|`([^`]+)`|\[([^\]\n]+)\]\(([^\s)]+)\)/g;
  let offset = 0;
  for (const match of text2.matchAll(marks)) {
    const start = match.index;
    if (start > offset) parts.push({ kind: "text", text: text2.slice(offset, start) });
    if (match[4] !== void 0) {
      const href = match[5];
      parts.push(/^(?:https?:\/\/|#)/i.test(href) ? { kind: "link", text: match[4], href } : { kind: "text", text: match[4] });
    } else if (match[3] !== void 0) parts.push({ kind: "code", text: match[3] });
    else parts.push({ kind: "strong", text: match[1] ?? match[2] });
    offset = start + match[0].length;
  }
  if (offset < text2.length) parts.push({ kind: "text", text: text2.slice(offset) });
  return parts;
}
var visibleInlineText = (s) => inlineParts(s).map((part) => part.text).join("");

// ../../focus/src/validation/readability.ts
var PROSE_LIMITS = {
  body: { maxSentenceWords: 20, maxBlockWords: 60, maxParagraphSentences: 3 },
  annex: { maxSentenceWords: 25, maxBlockWords: 80, maxParagraphSentences: 3 }
};
function lengthLimits(scope, options) {
  const defaults = PROSE_LIMITS[scope];
  const overrides = options?.[scope];
  if (overrides === void 0) return defaults;
  const limits = { ...defaults, ...overrides };
  for (const key of Object.keys(defaults)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) {
      throw new RangeError(`proseLimits.${scope}.${key} must be a positive integer`);
    }
  }
  return limits;
}
var READABILITY_BUDGETS = { low: 2, medium: 8, high: 30 };
var READABILITY_LIMITS = {
  minOwnerRequestQuoteLength: 8,
  minStakesLength: 20,
  minQuestionContextLength: 20,
  minOptionsPerQuestion: 2,
  maxOptionsPerQuestion: 4,
  maxQuestionReadingMinutes: 2,
  maxDossierBudgetMinutes: 30,
  wordsPerMinute: 180,
  maxHeadingLength: 100,
  maxDecisionLineLength: 300,
  maxOptionLabelLength: 100,
  maxConsequenceLength: 160,
  maxOptionBodyLength: 300,
  maxCellWords: PROSE_LIMITS.body.maxBlockWords,
  maxSentenceWords: PROSE_LIMITS.body.maxSentenceWords,
  maxInputLabelWords: 12,
  maxInputLabelLength: 100,
  maxCompletionCriterionSentences: 1,
  maxCompletionCriterionWords: PROSE_LIMITS.body.maxSentenceWords,
  maxCompletionCriterionLength: 160
};
var CODE_PATTERN = /\b(?:[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z][A-Z0-9]*\d[A-Z0-9]*[a-z]?|[A-Z]{2,})\b/g;
var PLAIN_TOKENS = /* @__PURE__ */ new Set(["GO", "NO-GO", "NO", "PENDING", "DEFERRED", "LR", "RL", "TB", "BT", "TD", "UTF-8"]);
var CHOICE_PATTERN = /\beither\b[\s\S]{0,160}?\bor\b|\bsoit\b[\s\S]{0,160}?\bsoit\b|\b(?:instead of|rather than|plut[oô]t que|versus|vs\.?|choos(?:e|ing) between|choisir entre)\b/i;
var SUBOPTION_PATTERN = /(?:^|[\n\r\u2028\u2029])\s*(?:[-*+•‣>]|\d+[.)]|[a-z][.)])\s+\S|\([a-z]\)[\s\S]*\([a-z]\)|\b(?:sub[- ]?options?|sous[- ]?options?)\b/i;
var LINE_BREAK = /[\n\r\u2028\u2029]/;
var ULID_RE = /\b01[0-9A-HJKMNP-TV-Z]{24}\b/;
var HASH_RE = /\b(?:sha256:[0-9a-f]{7,64}|(?!\d+\b)[0-9a-f]{7,64})\b/i;
var INTERNAL_ID_RE = /\b(?:WP\d+(?:\.\d+)?|D-\d+|O\d{3,4}|A\d{2}|T\d{2}|r\d+-D\d+|J\d+|M\d+|Q\d+|Q-[A-Z]|F\d+|LOT-\d+|AC-\d+|rel-\d+|PR\s*#?\d+|hrpn\/#\d+)\b/;
var blank = (text2) => !text2?.trim();
var asRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
var minutesFor = (texts) => (texts.join(" ").match(/\S+/gu)?.length ?? 0) / READABILITY_LIMITS.wordsPerMinute;
var wordsOf = (text2) => String(text2 ?? "").replace(/(?<=\d)[ \u00a0\u202f](?=\d{3}(?:\D|$))/gu, "").split(/\s+/u).filter((token) => /[\p{L}\p{N}]/u.test(token));
var sentencesOf = (text2) => String(text2 ?? "").trim().split(/(?<!\b(?:M|Mme|Mlle|Dr|Pr|Mr|Mrs|Ms|e\.g|i\.e)\.)(?<=[.!?…][»”"’)\]]{0,2})\s+/u).map((s) => s.trim()).filter(Boolean);
var validateDecisionDossierReadability = (doc, options) => {
  const report = isReportDocument(doc);
  const strict = report || (options?.profile ?? (doc.ref === "decision:s1-hello" && doc.hash.startsWith("draft:s1-hello-") ? "legacy" : "strict")) === "strict";
  const issues = [];
  const bodyLimits = lengthLimits("body", options?.proseLimits);
  const annexLimits = lengthLimits("annex", options?.proseLimits);
  const refuse = (path, code, message) => {
    issues.push({ path, code, message });
  };
  const r = doc.readability;
  const quote = r?.ownerRequestQuote?.trim() ?? "";
  if (r?.noOwnerRequest === true) {
    refuse(
      "$.readability.noOwnerRequest",
      quote ? "conflicting_owner_request" : "presentation_blocked",
      quote ? "A quoted owner request conflicts with noOwnerRequest: keep the literal request and remove the flag." : "No owner request: presentation is blocked until the owner's literal request is quoted."
    );
  } else if (!quote) {
    refuse("$.readability.ownerRequestQuote", "missing_owner_request", "Quote the literal owner request this dossier serves, or set noOwnerRequest to block presentation explicitly.");
  } else if (quote.length < READABILITY_LIMITS.minOwnerRequestQuoteLength) {
    refuse("$.readability.ownerRequestQuote", "owner_request_too_short", "Quote the full literal owner request so the owner recognizes their own intention.");
  }
  if (blank(r?.stakes)) {
    refuse("$.readability.stakes", "missing_stakes", "State why the decision matters to the owner, using plain words about cost, time or consequences.");
  } else if (r.stakes.trim().length < READABILITY_LIMITS.minStakesLength) {
    refuse("$.readability.stakes", "stakes_too_short", "Explain the actual consequence for the owner in at least 20 characters; an internal label is insufficient.");
  }
  const level = r?.stakesLevel;
  if (!level || !Object.hasOwn(READABILITY_BUDGETS, level)) {
    refuse("$.readability.stakesLevel", "missing_stakes_level", "Declare stakesLevel: low for a small reversible inconvenience, medium for cost/disruption, high for lasting or major impact.");
  }
  const budget = r?.readingBudgetMinutes;
  const budgetValid = budget !== void 0 && Number.isFinite(budget) && budget >= 1 && budget <= READABILITY_LIMITS.maxDossierBudgetMinutes;
  if (budget === void 0) {
    refuse("$.readability.readingBudgetMinutes", "missing_reading_budget", "Declare a total reading budget in minutes proportionate to the stakes: low up to 2, medium up to 8, high up to 30.");
  } else if (!budgetValid) {
    refuse("$.readability.readingBudgetMinutes", "reading_budget_out_of_range", "The total reading budget must be a finite number between 1 and 30 minutes.");
  } else if (level && Object.hasOwn(READABILITY_BUDGETS, level) && budget > READABILITY_BUDGETS[level]) {
    refuse("$.readability.readingBudgetMinutes", "reading_budget_disproportionate", `The ${level} stakes budget is at most ${READABILITY_BUDGETS[level]} minutes; shorten this dossier or justify a different stakes level.`);
  }
  const glossary = /* @__PURE__ */ new Map();
  r?.glossary?.forEach((entry, i) => {
    if (blank(entry.term) || blank(entry.definition)) {
      refuse(`$.readability.glossary[${i}]`, "empty_glossary_entry", "Give every glossary term a definition in plain words, present and findable when the glossary is opened.");
    } else {
      const term = entry.term.trim();
      if (glossary.has(term) || entry.definition.trim() === term) {
        refuse(`$.readability.glossary[${i}]`, "invalid_glossary_entry", "Use one definition per term and expand its meaning; repeating the code does not explain it.");
      }
      if ((entry.definition.match(CODE_PATTERN) ?? []).some((code) => !PLAIN_TOKENS.has(code))) {
        refuse(
          `$.readability.glossary[${i}].definition`,
          "invalid_glossary_entry",
          "Explain each term independently in plain words, without itself or another code, even one defined elsewhere."
        );
      }
      glossary.set(term, entry.definition);
    }
  });
  const checkCodes = (text2, path) => {
    for (const code of new Set(text2?.match(CODE_PATTERN) ?? [])) {
      if (!PLAIN_TOKENS.has(code) && !glossary.has(code)) {
        refuse(path, "undefined_code", `Unexpanded code or acronym "${code}": define it in the glossary in plain words (folded but present and findable), or rewrite it.`);
      }
    }
  };
  const shared = [];
  const visible = (text2, path) => {
    checkCodes(text2, path);
    if (text2) shared.push(text2);
  };
  if (isEvidenceDossier(doc)) {
    doc.sources.forEach((s, i) => {
      checkCodes(s.title, `$.sources[${i}].title`);
      checkCodes(s.alt, `$.sources[${i}].alt`);
    });
    doc.citations.forEach((c, i) => {
      checkCodes(c.label, `$.citations[${i}].label`);
      if (c.locator.kind === "image") checkCodes(c.locator.caption, `$.citations[${i}].locator.caption`);
    });
    doc.evidenceGroups.forEach((g, i) => {
      const path = `$.evidenceGroups[${i}].summary`;
      visible(checkMarkdownProse(g.summary, path), path);
    });
    doc.annexes.forEach((a, i) => {
      visible(a.title, `$.annexes[${i}].title`);
      const summary = visibleInlineText(a.summary);
      visible(summary, `$.annexes[${i}].summary`);
      checkProseCell(summary, `$.annexes[${i}].summary`, annexLimits);
      a.blocks.forEach((b, j) => {
        const path = `$.annexes[${i}].blocks[${j}]`;
        if (b.kind === "text") {
          checkCodes(checkMarkdownProse(b.text, `${path}.text`, annexLimits), `${path}.text`);
        }
        if (b.kind === "table") {
          [...b.columns, ...b.rows.flat()].forEach((t) => checkCodes(t, path));
          b.columns.forEach((cell, column) => checkProseCell(cell, `${path}.columns[${column}]`, annexLimits));
          b.rows.forEach(
            (row, rIdx) => row.forEach(
              (cell, cIdx) => checkProseCell(cell, `${path}.rows[${rIdx}][${cIdx}]`, annexLimits)
            )
          );
        }
      });
    });
  }
  for (const field of ["title", "subject"]) {
    visible(doc[field], `$.${field}`);
    if (blank(doc[field])) refuse(
      `$.${field}`,
      "empty_heading",
      "Name the subject and decision in a short, non-empty line the owner understands."
    );
    checkLine(doc[field], `$.${field}`, READABILITY_LIMITS.maxHeadingLength);
  }
  if (quote) shared.push(quote);
  visible(checkMarkdownProse(r?.stakes, "$.readability.stakes"), "$.readability.stakes");
  r?.glossary?.forEach((entry, i) => {
    shared.push(entry.term);
    visible(entry.definition, `$.readability.glossary[${i}].definition`);
  });
  const checkSteps = (steps, path) => {
    steps.forEach((step, i) => {
      visible(step.author, `${path}[${i}].author`);
      visible(step.summary, `${path}[${i}].summary`);
    });
  };
  checkSteps(doc.amendmentTrace, "$.amendmentTrace");
  doc.interactions.forEach((action, i) => visible(action.label, `$.interactions[${i}].label`));
  const questions = doc.sections.filter((s) => s.kind === "question");
  const questionIds = new Set(questions.map((q) => q.id));
  if (!report && !questions.length) refuse("$.sections", "missing_question", "A decision dossier needs an explicit question with context, options and a recommendation.");
  const checkQuestionRef = (questionId, path, required) => {
    if (blank(questionId)) {
      if (required) refuse(path, "hidden_decision", "This content implies a choice without an explicit question: set questionId to the question the owner must answer.");
    } else if (!questionIds.has(questionId)) {
      refuse(path, "unknown_question_ref", `Question "${questionId}" does not exist in this dossier; link to an explicit question.`);
    }
  };
  const optionSets = doc.sections.filter((s) => s.kind === "optionSet");
  let totalQuestionMinutes = 0;
  doc.sections.forEach((section, i) => {
    const path = `$.sections[${i}]`;
    switch (section.kind) {
      case "prose": {
        const text2 = checkMarkdownProse(section.markdown, `${path}.markdown`);
        visible(text2, `${path}.markdown`);
        checkQuestionRef(section.questionId, `${path}.questionId`, CHOICE_PATTERN.test(text2));
        checkInputsAndCriterion(section, path);
        break;
      }
      case "outcome": {
        const text2 = checkMarkdownProse(section.statement, `${path}.statement`);
        visible(text2, `${path}.statement`);
        checkQuestionRef(section.questionId, `${path}.questionId`, section.modality !== "comment" || CHOICE_PATTERN.test(text2));
        break;
      }
      case "diagram":
        visible(section.alt, `${path}.alt`);
        if (section.source !== void 0) {
          if (section.scene === void 0) visible(section.source, `${path}.source`);
          else checkCodes(section.source, `${path}.source`);
        }
        for (const [family, fields] of [
          ["entities", ["name", "subtitle"]],
          ["relations", ["label"]]
        ]) {
          for (const [id, member] of Object.entries(asRecord(section.scene?.[family]))) {
            for (const field of fields) {
              const attribute = asRecord(asRecord(asRecord(member).attributes)[field]);
              if (attribute.kind === "text" && typeof attribute.value === "string") {
                visible(attribute.value, `${path}.scene.${family}.${id}.attributes.${field}.value`);
              }
            }
          }
        }
        break;
      case "amendmentTrace":
        checkSteps(section.steps, `${path}.steps`);
        break;
      case "optionSet":
        checkQuestionRef(section.questionId, `${path}.questionId`, true);
        checkCodes(section.title, `${path}.title`);
        checkLine(section.title, `${path}.title`, READABILITY_LIMITS.maxHeadingLength);
        section.options.forEach((option, j) => checkOption(option, `${path}.options[${j}]`));
        break;
      case "question": {
        if (blank(section.question)) refuse(`${path}.question`, "empty_question", "State the explicit decision the owner needs to make in this question.");
        if (blank(section.context)) {
          refuse(`${path}.context`, "missing_question_context", "Add representative context in plain words so the question can be understood on its own.");
        } else if (section.context.trim().length < READABILITY_LIMITS.minQuestionContextLength) {
          refuse(`${path}.context`, "question_context_too_short", "Give representative context of at least 20 characters, including what changes for the owner.");
        }
        if (blank(section.recommendedAnswer)) refuse(`${path}.recommendedAnswer`, "missing_recommendation", "Recommend an option with a short reason that relates to the owner's request and stakes.");
        checkLine(section.question, `${path}.question`, READABILITY_LIMITS.maxDecisionLineLength);
        checkProseCell(section.question, `${path}.question`);
        checkLine(section.recommendedAnswer, `${path}.recommendedAnswer`, READABILITY_LIMITS.maxDecisionLineLength);
        const linked = optionSets.filter((set) => set.questionId === section.id);
        const options2 = linked.flatMap((set) => set.options);
        if (options2.length < 2 || options2.length > 4) refuse(path, "option_count", `Each question needs 2\u20134 short options; this question has ${options2.length}.`);
        if (!options2.some((option) => option.id === section.recommendedOptionId)) {
          refuse(`${path}.recommendedOptionId`, "unknown_recommended_option", "Identify the recommended option by its id among this question's options, with the reason in recommendedAnswer.");
        }
        const context = checkMarkdownProse(section.context, `${path}.context`);
        const recommendation = visibleInlineText(section.recommendedAnswer ?? "");
        const answer = visibleInlineText(section.answer ?? "");
        const texts = [
          section.question,
          context,
          recommendation,
          answer,
          options2.find((option) => option.id === section.recommendedOptionId)?.label,
          ...linked.map((set) => set.title),
          ...options2.flatMap((o) => [o.label, o.consequence, o.body, o.annotationComment])
        ];
        checkCodes(section.question, `${path}.question`);
        checkCodes(context, `${path}.context`);
        checkCodes(recommendation, `${path}.recommendedAnswer`);
        checkCodes(answer, `${path}.answer`);
        checkProseCell(recommendation, `${path}.recommendedAnswer`);
        checkProseCell(answer, `${path}.answer`);
        checkInputsAndCriterion(section, path, texts);
        const minutes = section.readingTimeMinutes;
        const minimum = minutesFor(texts);
        if (minutes === void 0) {
          refuse(`${path}.readingTimeMinutes`, "missing_reading_time", "Estimate the time to read this question, context and options in readingTimeMinutes (up to 2 minutes).");
        } else if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 2) {
          refuse(`${path}.readingTimeMinutes`, "reading_time_exceeded", "Each question must take a positive finite time of at most 2 minutes; shorten or split it.");
        } else {
          if (minutes < minimum) refuse(`${path}.readingTimeMinutes`, "reading_time_underestimated", `This question needs at least ${minimum.toFixed(2)} minutes at 180 words/minute; shorten it or correct its estimate (maximum 2 minutes).`);
          totalQuestionMinutes += Math.max(minutes, minimum);
        }
        break;
      }
    }
  });
  if (budgetValid && totalQuestionMinutes + minutesFor(shared) > budget) {
    refuse("$.readability.readingBudgetMinutes", "reading_budget_exceeded", "The questions plus shared context and glossary exceed the declared reading budget; shorten the dossier to match its stakes.");
  }
  return issues;
  function checkInputsAndCriterion(section, path, questionTexts) {
    section.inputs?.forEach((inp, j) => {
      if (inp.label === void 0) return;
      const labelPath = `${path}.inputs[${j}].label`;
      visible(inp.label, labelPath);
      if (questionTexts !== void 0) questionTexts.push(inp.label);
      if (strict && (wordsOf(inp.label).length > READABILITY_LIMITS.maxInputLabelWords || inp.label.trim().length > READABILITY_LIMITS.maxInputLabelLength || LINE_BREAK.test(inp.label))) {
        refuse(
          labelPath,
          "input_label_too_long",
          `Keep each input label to one short line of at most ${READABILITY_LIMITS.maxInputLabelWords} words and ${READABILITY_LIMITS.maxInputLabelLength} characters.`
        );
      }
      checkProseCell(inp.label, labelPath);
    });
    if (section.completionCriterion !== void 0) {
      const cc = section.completionCriterion;
      const ccPath = `${path}.completionCriterion`;
      visible(cc, ccPath);
      if (questionTexts !== void 0) questionTexts.push(cc);
      if (strict && (sentencesOf(cc).length > READABILITY_LIMITS.maxCompletionCriterionSentences || wordsOf(cc).length > bodyLimits.maxSentenceWords || cc.trim().length > READABILITY_LIMITS.maxCompletionCriterionLength || LINE_BREAK.test(cc))) {
        refuse(
          ccPath,
          "completion_criterion_too_long",
          `Keep completionCriterion to one sentence of at most ${bodyLimits.maxSentenceWords} words and ${READABILITY_LIMITS.maxCompletionCriterionLength} characters.`
        );
      }
      checkProseCell(cc, ccPath);
    }
  }
  function checkIdentifiers(text2, path) {
    if (ULID_RE.test(text2)) refuse(path, "no_ulid_in_prose", "Keep tracking identifiers in structured references.");
    if (HASH_RE.test(text2)) refuse(path, "no_hash_or_sha_in_prose", "Keep digests in provenance or evidence fields.");
    if (INTERNAL_ID_RE.test(text2)) refuse(path, "no_internal_id_or_lot_code_in_prose", "Describe the subject in plain words and keep internal codes in structured references.");
  }
  function checkProseCell(text2, path, limits = bodyLimits) {
    if (!strict || !text2) return;
    checkBlockWords(text2, path, limits);
    checkSentences(text2, path, limits);
  }
  function checkBlockWords(text2, path, limits) {
    const count = wordsOf(text2).length;
    if (count > limits.maxBlockWords) {
      refuse(path, "block_word_limit", `Keep each paragraph, list item or table cell within ${limits.maxBlockWords} words (found ${count} words).`);
    }
  }
  function checkSentences(text2, path, limits) {
    checkIdentifiers(text2, path);
    const sentences = sentencesOf(text2);
    if (sentences.length > limits.maxParagraphSentences) {
      refuse(path, "paragraph_sentence_limit", `Keep each paragraph within ${limits.maxParagraphSentences} sentences (found ${sentences.length}).`);
    }
    for (const sentence of sentences) {
      const words = wordsOf(sentence).length;
      if (words > limits.maxSentenceWords) {
        refuse(path, "sentence_word_limit", `Keep each sentence within ${limits.maxSentenceWords} words (found ${words} words): ${sentence.slice(0, 65)}`);
      }
    }
  }
  function checkMarkdownProse(markdown, path, limits = bodyLimits) {
    const parts = [];
    const cell = (text2) => {
      checkProseCell(text2, path, limits);
      parts.push(text2);
    };
    for (const block of parseProse(markdown ?? "")) {
      switch (block.kind) {
        case "heading": {
          const title = visibleInlineText(block.text);
          parts.push(title);
          if (strict) {
            checkIdentifiers(title, path);
            if (title.length > READABILITY_LIMITS.maxHeadingLength) {
              refuse(path, "decision_line_too_long", `Keep a section heading within ${READABILITY_LIMITS.maxHeadingLength} characters.`);
            }
          }
          break;
        }
        case "paragraph":
          cell(visibleInlineText(block.text));
          break;
        case "list":
          for (const item of block.items) {
            const paragraphs = item.map(visibleInlineText);
            const text2 = paragraphs.join(" ");
            parts.push(text2);
            if (strict) {
              checkBlockWords(text2, path, limits);
              for (const p of paragraphs) checkSentences(p, path, limits);
            }
          }
          break;
        case "table":
          for (const row of [block.columns, ...block.rows]) row.forEach(cell);
          break;
      }
    }
    return parts.join(" ");
  }
  function checkLine(text2, path, max) {
    if (!text2) return;
    if (text2.trim().length > max || LINE_BREAK.test(text2)) refuse(
      path,
      "decision_line_too_long",
      `Use one short line of at most ${max} characters; put explanation in the question context.`
    );
    if (SUBOPTION_PATTERN.test(text2)) refuse(
      path,
      "nested_suboptions",
      "Expose sub-choices as separate options or questions, without nested lists or inline branches."
    );
  }
  function checkOption(option, path) {
    const fields = [
      { field: "label", text: option.label, max: READABILITY_LIMITS.maxOptionLabelLength, code: "option_too_long" },
      { field: "consequence", text: option.consequence, max: READABILITY_LIMITS.maxConsequenceLength, code: "consequence_too_long" },
      { field: "body", text: option.body, max: READABILITY_LIMITS.maxOptionBodyLength, code: "option_too_long" },
      { field: "annotationComment", text: option.annotationComment, max: READABILITY_LIMITS.maxOptionBodyLength, code: "option_too_long" }
    ];
    if (blank(option.label)) refuse(`${path}.label`, "empty_option_label", "Name this option in a few plain words so the owner can compare it at a glance.");
    if (blank(option.consequence)) refuse(`${path}.consequence`, "missing_consequence", "Add a one-line consequence: what choosing this option changes for the owner.");
    for (const { field, text: text2, max, code } of fields) {
      if (!text2) continue;
      const shown = field === "label" ? text2 : visibleInlineText(text2);
      checkCodes(shown, `${path}.${field}`);
      if (shown.trim().length > max || LINE_BREAK.test(text2)) refuse(`${path}.${field}`, code, `Keep this option ${field} to one short line of at most ${max} characters; move necessary context to the question.`);
      if (SUBOPTION_PATTERN.test(shown) || CHOICE_PATTERN.test(shown)) refuse(`${path}.${field}`, "nested_suboptions", "This option hides sub-options: expose the choices as separate options or as a separate question.");
      if (field !== "label") {
        checkProseCell(shown, `${path}.${field}`);
      }
    }
  }
};

// ../../focus/src/validation/evidence-shape.ts
var EvidenceError = class extends Error {
  constructor(issue2) {
    super(issue2.message);
    this.issue = issue2;
  }
};
var fail = (path, code, message) => {
  throw new EvidenceError({ path, code, message });
};
function record(value, path, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "invalid_evidence", "Expected a closed object");
  const obj = value;
  for (const key of Object.keys(obj)) if (![...required, ...optional].includes(key)) fail(`${path}.${key}`, "invalid_evidence", "Unknown evidence field");
  for (const key of required) if (!Object.hasOwn(obj, key)) fail(`${path}.${key}`, "invalid_evidence", "Missing evidence field");
  return obj;
}
function text(value, path, allowEmpty = false) {
  if (typeof value !== "string" || !allowEmpty && !value.trim()) fail(path, "invalid_evidence", "Expected a non-empty string");
  return value;
}
function array(value, path) {
  if (!Array.isArray(value)) fail(path, "invalid_evidence", "Expected an array");
  return value;
}
var strings = (value, path) => array(value, path).map((v, i) => text(v, `${path}[${i}]`));
var MAX_EMBEDDED_BYTES = 65536;
function imageDimensions(bytes, media) {
  const u32 = (n) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(n);
  const ascii = (o, n) => String.fromCharCode(...bytes.slice(o, o + n));
  if (media === "image/png") {
    if (bytes.length >= 33 && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v) && u32(8) === 13 && u32(12) === 1229472850) return [u32(16), u32(20)];
  } else if (media === "image/gif" && bytes.length >= 10 && ["GIF87a", "GIF89a"].includes(ascii(0, 6))) return [bytes[6] | bytes[7] << 8, bytes[8] | bytes[9] << 8];
  else if (media === "image/webp" && bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const kind = ascii(12, 4), le24 = (o) => bytes[o] | bytes[o + 1] << 8 | bytes[o + 2] << 16;
    return kind === "VP8X" ? [le24(24) + 1, le24(27) + 1] : kind === "VP8L" && bytes[20] === 47 ? [(bytes[21] | (bytes[22] & 63) << 8) + 1, (bytes[22] >> 6 | bytes[23] << 2 | (bytes[24] & 15) << 10) + 1] : kind === "VP8 " && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42 ? [(bytes[26] | bytes[27] << 8) & 16383, (bytes[28] | bytes[29] << 8) & 16383] : void 0;
  } else if (media === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216) {
    let i = 2;
    while (i + 4 < bytes.length && bytes[i] === 255) {
      const marker = bytes[i + 1], size = bytes[i + 2] << 8 | bytes[i + 3];
      if (size < 2 || i + 2 + size > bytes.length) break;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && size >= 8)
        return [bytes[i + 7] << 8 | bytes[i + 8], bytes[i + 5] << 8 | bytes[i + 6]];
      i += size + 2;
    }
  }
  return void 0;
}

// ../../focus/src/validation/evidence-bytes.ts
var K = [
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
];
var rr = (v, n) => v >>> n | v << 32 - n;
function sha256(bytes) {
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 128;
  const view = new DataView(padded.buffer), bits = bytes.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bits / 4294967296));
  view.setUint32(padded.length - 4, bits >>> 0);
  const h = [1779033703, 3144134277, 1013904242, 2773480762, 1359893119, 2600822924, 528734635, 1541459225];
  const w = new Int32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      w[i] = w[i - 16] + (rr(x, 7) ^ rr(x, 18) ^ x >>> 3) + w[i - 7] + (rr(y, 17) ^ rr(y, 19) ^ y >>> 10);
    }
    let [a, b, c, d, e, f, g, j] = h;
    for (let i = 0; i < 64; i++) {
      const t = j + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + (e & f ^ ~e & g) + K[i] + w[i] | 0;
      const u = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + (a & b ^ a & c ^ b & c) | 0;
      j = g;
      g = f;
      f = e;
      e = d + t | 0;
      d = c;
      c = b;
      b = a;
      a = t + u | 0;
    }
    [a, b, c, d, e, f, g, j].forEach((v, i) => {
      h[i] = h[i] + v | 0;
    });
  }
  return h.map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
}
function decodeEvidence(data) {
  if (data.length % 4 || /[^A-Za-z0-9+/]/.test(data.replace(/={1,2}$/, ""))) throw new Error("Invalid base64");
  const binary = atob(data);
  if (btoa(binary) !== data) throw new Error("Non-canonical base64");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
var evidenceText = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
var evidenceLines = (text2) => text2.split(/\r\n|\n|\r/);

// ../../focus/src/validation/evidence-sources.ts
var isTextSource = (media) => /^text\/[a-z0-9.+-]+$/.test(media) || ["application/json", "application/yaml", "application/x-yaml", "application/x-ndjson"].includes(media);
var RASTER_TYPES = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
var rec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var provenance = (o) => {
  const f = rec(o) ? Object.hasOwn(o, "uri") ? ["uri"] : ["repo", "revision", "path"] : void 0;
  return f !== void 0 && rec(o) && Object.keys(o).length === f.length && f.every((k) => typeof o[k] === "string" && o[k].trim() !== "");
};
function imageVerdict(s) {
  const codes = [], media = s.mediaType;
  let bytes;
  if (s.encoding === "base64" && typeof s.data === "string" && s.data !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(s.data)) try {
    bytes = decodeEvidence(s.data);
  } catch {
    bytes = void 0;
  }
  if (!provenance(s.origin)) codes.push("missing_image_provenance");
  if (bytes === void 0) codes.push("missing_or_remote_image_data");
  else if (bytes.length > MAX_EMBEDDED_BYTES) codes.push("embedded_image_too_large");
  const dimensions = bytes !== void 0 && typeof media === "string" && RASTER_TYPES.has(media) ? imageDimensions(bytes, media) : void 0;
  if (typeof media !== "string" || !RASTER_TYPES.has(media) || bytes !== void 0 && bytes.length <= MAX_EMBEDDED_BYTES && dimensions === void 0) codes.push("unsupported_image_media_type");
  const metadata = dimensions !== void 0 && Number.isSafeInteger(s.width) && Number.isSafeInteger(s.height) && dimensions[0] > 0 && dimensions[1] > 0 && dimensions[0] === s.width && dimensions[1] === s.height;
  const digest = bytes !== void 0 && typeof s.sha256 === "string" && /^[a-f0-9]{64}$/.test(s.sha256) && sha256(bytes) === s.sha256;
  const valid = codes.length === 0 && metadata && digest && bytes !== void 0 && s.size === bytes.length && Object.keys(s).every((k) => ["id", "title", "origin", "mediaType", "encoding", "data", "sha256", "size", "width", "height", "alt"].includes(k)) && [s.id, s.title, s.alt].every((v) => typeof v === "string" && v.trim() !== "");
  return { codes, bytes, dimensions, metadata, digest, valid };
}
var MESSAGES = {
  missing_image_provenance: "carries no origin provenance (uri, or repo + revision + path)",
  missing_or_remote_image_data: "carries no embedded base64 bytes; a remote URI is not accepted",
  embedded_image_too_large: "exceeds the 64 KiB embedded image cap",
  unsupported_image_media_type: "is not a supported raster for its declared media type"
};
function checkImageSources(value) {
  const issues = [], valid = /* @__PURE__ */ new Set(), known = /* @__PURE__ */ new Set(), imageIndexes = /* @__PURE__ */ new Set(), byIndex = /* @__PURE__ */ new Map();
  const root = rec(value) ? value : void 0, sources = root && Array.isArray(root.sources) ? root.sources : [];
  const referenced = /* @__PURE__ */ new Set();
  if (root && Array.isArray(root.sections)) {
    for (const s of root.sections) if (rec(s) && s.kind === "image" && typeof s.sourceId === "string") referenced.add(s.sourceId);
  }
  sources.forEach((raw, i) => {
    if (!rec(raw)) return;
    if (typeof raw.id === "string") known.add(raw.id);
    if (!(typeof raw.mediaType === "string" && raw.mediaType.startsWith("image/") || typeof raw.id === "string" && referenced.has(raw.id) || ["width", "height", "alt"].some((k) => Object.hasOwn(raw, k)))) return;
    imageIndexes.add(i);
    const verdict = imageVerdict(raw);
    byIndex.set(i, verdict);
    if (verdict.valid && typeof raw.id === "string") valid.add(raw.id);
    for (const code of verdict.codes) issues.push({ path: `$.sources[${i}]`, code, message: `source "${typeof raw.id === "string" ? raw.id : i}" ${MESSAGES[code]}` });
  });
  return { issues, valid, known, imageIndexes, byIndex };
}
function checkSources(value, register, pre) {
  const lineCounts = /* @__PURE__ */ new Map();
  const sources = array(value, "$.sources").map((raw, i) => {
    const path = `$.sources[${i}]`;
    const s = record(raw, path, ["id", "title", "origin", "mediaType", "encoding", "data", "sha256", "size"], ["width", "height", "alt"]);
    for (const key of ["id", "title", "mediaType", "sha256"]) text(s[key], `${path}.${key}`);
    register(s.id, `${path}.id`);
    const origin = s.origin;
    const fields = origin && Object.hasOwn(origin, "uri") ? ["uri"] : ["repo", "revision", "path"];
    record(origin, `${path}.origin`, fields);
    for (const key of fields) text(origin[key], `${path}.origin.${key}`);
    if (s.encoding !== "base64") fail(`${path}.encoding`, "source_encoding", "Only original base64 bytes are accepted");
    const media = s.mediaType;
    if (!isTextSource(media) && !RASTER_TYPES.has(media)) fail(`${path}.mediaType`, "unsupported_media", `Unsupported media for source ${s.id}`);
    const verdict = pre?.get(i) ?? (isTextSource(media) ? void 0 : imageVerdict(s));
    let bytes;
    try {
      bytes = verdict !== void 0 ? verdict.bytes ?? fail(`${path}.data`, "source_encoding", `Invalid base64 for source ${s.id}`) : decodeEvidence(text(s.data, `${path}.data`, true));
    } catch {
      return fail(`${path}.data`, "source_encoding", `Invalid base64 for source ${s.id}`);
    }
    if (!Number.isSafeInteger(s.size) || s.size !== bytes.length) fail(`${path}.size`, "source_size", `Byte size mismatch for source ${s.id}`);
    if (!(verdict !== void 0 ? verdict.digest : /^[a-f0-9]{64}$/.test(s.sha256) && sha256(bytes) === s.sha256)) fail(`${path}.sha256`, "source_digest", `SHA-256 mismatch for source ${s.id}`);
    if (isTextSource(media)) {
      try {
        lineCounts.set(s.id, evidenceLines(evidenceText(bytes)).length);
      } catch {
        fail(`${path}.data`, "source_encoding", `Invalid UTF-8 for source ${s.id}`);
      }
      for (const key of ["width", "height", "alt"]) if (s[key] !== void 0) fail(`${path}.${key}`, "invalid_evidence", "Image metadata on text");
    } else {
      if (bytes.length > MAX_EMBEDDED_BYTES) fail(`${path}.data`, "embedded_image_too_large", `Embedded image exceeds 64 KiB for source ${s.id}`);
      text(s.alt, `${path}.alt`);
      if (verdict?.dimensions === void 0) fail(`${path}.mediaType`, "unsupported_image_media_type", `Image signature mismatch for source ${s.id}`);
      if (!verdict?.metadata) fail(path, "image_metadata", `Image dimensions mismatch for source ${s.id}`);
    }
    return s;
  });
  return { sources, lineCounts };
}

// ../../focus/src/validation/evidence.ts
function checkEvidence(value, legacy, pre) {
  try {
    const { schemaVersion: _version, sources: rawSources, citations: rawCitations, evidenceGroups: rawGroups, annexes: rawAnnexes, ...base } = value;
    const citationLinks = /* @__PURE__ */ new Map();
    const strip = (raw, path) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
      const { citationRefs, ...node } = raw;
      if (citationRefs !== void 0) citationLinks.set(path, strings(citationRefs, `${path}.citationRefs`));
      return node;
    };
    if (Array.isArray(base.sections)) base.sections = base.sections.map((raw, i) => {
      const section = strip(raw, `$.sections[${i}]`);
      if (section?.kind === "optionSet" && Array.isArray(section.options)) return {
        ...section,
        options: section.options.map((o, j) => strip(o, `$.sections[${i}].options[${j}]`))
      };
      return section;
    });
    const checked = legacy(base);
    if (!checked.ok) return checked;
    const doc = checked.value, seen = /* @__PURE__ */ new Set(), targets = /* @__PURE__ */ new Set([doc.ref]);
    const register = (id, path) => {
      if (seen.has(id)) fail(path, "duplicate_id", `Duplicate id ${id}`);
      seen.add(id);
    };
    doc.sections.forEach((s) => {
      register(s.id, "$.sections");
      targets.add(s.id);
      targets.add(s.targetRef);
      if (s.kind === "optionSet") s.options.forEach((o) => {
        register(o.id, "$.sections.options");
        targets.add(o.id);
        targets.add(o.targetRef);
      });
    });
    const { sources, lineCounts } = checkSources(rawSources, register, pre);
    const sourceMap = new Map(sources.map((s) => [s.id, s]));
    const citations = array(rawCitations, "$.citations").map((raw, i) => {
      const p = `$.citations[${i}]`, c = record(raw, p, ["id", "sourceId", "label", "locator"]);
      for (const key of ["id", "sourceId", "label"]) text(c[key], `${p}.${key}`);
      register(c.id, `${p}.id`);
      const source = sourceMap.get(c.sourceId) ?? fail(`${p}.sourceId`, "unresolved_source", `Unknown source ${c.sourceId}`);
      const loc = c.locator;
      if (loc?.kind === "lines") {
        record(loc, `${p}.locator`, ["kind", "start", "end"]);
        if (!lineCounts.has(source.id)) fail(`${p}.locator`, "citation_media", `Source ${source.id} is not text`);
        if (!Number.isSafeInteger(loc.start) || !Number.isSafeInteger(loc.end) || loc.start < 1 || loc.end < loc.start || loc.end > lineCounts.get(source.id))
          fail(`${p}.locator`, "citation_range", `Invalid inclusive line range for ${source.id}`);
      } else if (loc?.kind === "image") {
        record(loc, `${p}.locator`, ["kind", "caption"]);
        text(loc.caption, `${p}.locator.caption`);
        if (!source.mediaType.startsWith("image/")) fail(`${p}.locator`, "citation_media", `Source ${source.id} is not an image`);
      } else fail(`${p}.locator`, "invalid_evidence", "Unknown citation locator");
      return c;
    });
    const citationIds = new Set(citations.map((c) => c.id));
    const references = (raw, p, ids, code) => {
      const refs = strings(raw, p);
      for (const id of refs) if (!ids.has(id)) fail(p, code, `Unresolved reference ${id}`);
      return refs;
    };
    for (const [path, refs] of citationLinks) references(refs, `${path}.citationRefs`, citationIds, "unresolved_citation");
    const evidenceGroups = array(rawGroups, "$.evidenceGroups").map((raw, i) => {
      const p = `$.evidenceGroups[${i}]`, g = record(raw, p, ["id", "summary", "citationRefs", "sourceRefs"]);
      register(text(g.id, `${p}.id`), `${p}.id`);
      text(g.summary, `${p}.summary`);
      references(g.citationRefs, `${p}.citationRefs`, citationIds, "unresolved_citation");
      references(g.sourceRefs, `${p}.sourceRefs`, new Set(sourceMap.keys()), "unresolved_source");
      return g;
    });
    const annexes = array(rawAnnexes, "$.annexes").map((raw, i) => {
      const p = `$.annexes[${i}]`, a = record(raw, p, ["id", "title", "summary", "blocks", "backRefs"]);
      register(text(a.id, `${p}.id`), `${p}.id`);
      text(a.title, `${p}.title`);
      text(a.summary, `${p}.summary`);
      references(a.backRefs, `${p}.backRefs`, targets, "unresolved_target");
      array(a.blocks, `${p}.blocks`).forEach((rawBlock, j) => {
        const bpath = `${p}.blocks[${j}]`, kind = rawBlock?.kind;
        if (kind === "text" || kind === "code") {
          const b = record(rawBlock, bpath, ["kind", "text"], kind === "code" ? ["language"] : []);
          text(b.text, `${bpath}.text`, true);
          if (b.language !== void 0) text(b.language, `${bpath}.language`);
        } else if (kind === "table") {
          const b = record(rawBlock, bpath, ["kind", "columns", "rows"]);
          const columns = strings(b.columns, `${bpath}.columns`);
          if (!columns.length) fail(bpath, "invalid_evidence", "A table needs columns");
          array(b.rows, `${bpath}.rows`).forEach((row, k) => {
            const cells = array(row, `${bpath}.rows[${k}]`);
            cells.forEach((cell, l) => text(cell, `${bpath}.rows[${k}][${l}]`, true));
            if (cells.length !== columns.length) fail(bpath, "invalid_evidence", "Table row width mismatch");
          });
        } else if (kind === "references") {
          const b = record(rawBlock, bpath, ["kind", "citationRefs"]);
          references(b.citationRefs, `${bpath}.citationRefs`, citationIds, "unresolved_citation");
        } else fail(`${bpath}.kind`, "invalid_evidence", "Unsupported annex block (no decisions or active content)");
      });
      return a;
    });
    const attach = (node, path) => citationLinks.has(path) ? { ...node, citationRefs: citationLinks.get(path) } : node;
    const sections = doc.sections.map((s, i) => attach(s.kind === "optionSet" ? {
      ...s,
      options: s.options.map((o, j) => attach(o, `$.sections[${i}].options[${j}]`))
    } : s, `$.sections[${i}]`));
    return { ok: true, value: { ...doc, schemaVersion: 2, sections, sources, citations, evidenceGroups, annexes } };
  } catch (error) {
    if (error instanceof EvidenceError) return { ok: false, issues: [error.issue] };
    throw error;
  }
}

// node_modules/@noble/hashes/utils.js
function isBytes(a) {
  return a instanceof Uint8Array || ArrayBuffer.isView(a) && a.constructor.name === "Uint8Array";
}
function abytes(value, length, title = "") {
  const bytes = isBytes(value);
  const len = value?.length;
  const needsLen = length !== void 0;
  if (!bytes || needsLen && len !== length) {
    const prefix = title && `"${title}" `;
    const ofLen = needsLen ? ` of length ${length}` : "";
    const got = bytes ? `length=${len}` : `type=${typeof value}`;
    throw new Error(prefix + "expected Uint8Array" + ofLen + ", got " + got);
  }
  return value;
}
function aexists(instance, checkFinished = true) {
  if (instance.destroyed)
    throw new Error("Hash instance has been destroyed");
  if (checkFinished && instance.finished)
    throw new Error("Hash#digest() has already been called");
}
function aoutput(out, instance) {
  abytes(out, void 0, "digestInto() output");
  const min = instance.outputLen;
  if (out.length < min) {
    throw new Error('"digestInto() output" expected to be of length >=' + min);
  }
}
function clean(...arrays) {
  for (let i = 0; i < arrays.length; i++) {
    arrays[i].fill(0);
  }
}
function createView(arr) {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}
function rotr(word, shift) {
  return word << 32 - shift | word >>> shift;
}
var hasHexBuiltin = /* @__PURE__ */ (() => (
  // @ts-ignore
  typeof Uint8Array.from([]).toHex === "function" && typeof Uint8Array.fromHex === "function"
))();
var hexes = /* @__PURE__ */ Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
function bytesToHex(bytes) {
  abytes(bytes);
  if (hasHexBuiltin)
    return bytes.toHex();
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += hexes[bytes[i]];
  }
  return hex;
}
function createHasher(hashCons, info = {}) {
  const hashC = (msg, opts) => hashCons(opts).update(msg).digest();
  const tmp = hashCons(void 0);
  hashC.outputLen = tmp.outputLen;
  hashC.blockLen = tmp.blockLen;
  hashC.create = (opts) => hashCons(opts);
  Object.assign(hashC, info);
  return Object.freeze(hashC);
}
var oidNist = (suffix) => ({
  oid: Uint8Array.from([6, 9, 96, 134, 72, 1, 101, 3, 4, 2, suffix])
});

// node_modules/@noble/hashes/_md.js
function Chi(a, b, c) {
  return a & b ^ ~a & c;
}
function Maj(a, b, c) {
  return a & b ^ a & c ^ b & c;
}
var HashMD = class {
  blockLen;
  outputLen;
  padOffset;
  isLE;
  // For partial updates less than block size
  buffer;
  view;
  finished = false;
  length = 0;
  pos = 0;
  destroyed = false;
  constructor(blockLen, outputLen, padOffset, isLE) {
    this.blockLen = blockLen;
    this.outputLen = outputLen;
    this.padOffset = padOffset;
    this.isLE = isLE;
    this.buffer = new Uint8Array(blockLen);
    this.view = createView(this.buffer);
  }
  update(data) {
    aexists(this);
    abytes(data);
    const { view, buffer, blockLen } = this;
    const len = data.length;
    for (let pos = 0; pos < len; ) {
      const take = Math.min(blockLen - this.pos, len - pos);
      if (take === blockLen) {
        const dataView = createView(data);
        for (; blockLen <= len - pos; pos += blockLen)
          this.process(dataView, pos);
        continue;
      }
      buffer.set(data.subarray(pos, pos + take), this.pos);
      this.pos += take;
      pos += take;
      if (this.pos === blockLen) {
        this.process(view, 0);
        this.pos = 0;
      }
    }
    this.length += data.length;
    this.roundClean();
    return this;
  }
  digestInto(out) {
    aexists(this);
    aoutput(out, this);
    this.finished = true;
    const { buffer, view, blockLen, isLE } = this;
    let { pos } = this;
    buffer[pos++] = 128;
    clean(this.buffer.subarray(pos));
    if (this.padOffset > blockLen - pos) {
      this.process(view, 0);
      pos = 0;
    }
    for (let i = pos; i < blockLen; i++)
      buffer[i] = 0;
    view.setBigUint64(blockLen - 8, BigInt(this.length * 8), isLE);
    this.process(view, 0);
    const oview = createView(out);
    const len = this.outputLen;
    if (len % 4)
      throw new Error("_sha2: outputLen must be aligned to 32bit");
    const outLen = len / 4;
    const state = this.get();
    if (outLen > state.length)
      throw new Error("_sha2: outputLen bigger than state");
    for (let i = 0; i < outLen; i++)
      oview.setUint32(4 * i, state[i], isLE);
  }
  digest() {
    const { buffer, outputLen } = this;
    this.digestInto(buffer);
    const res = buffer.slice(0, outputLen);
    this.destroy();
    return res;
  }
  _cloneInto(to) {
    to ||= new this.constructor();
    to.set(...this.get());
    const { blockLen, buffer, length, finished, destroyed, pos } = this;
    to.destroyed = destroyed;
    to.finished = finished;
    to.length = length;
    to.pos = pos;
    if (length % blockLen)
      to.buffer.set(buffer);
    return to;
  }
  clone() {
    return this._cloneInto();
  }
};
var SHA256_IV = /* @__PURE__ */ Uint32Array.from([
  1779033703,
  3144134277,
  1013904242,
  2773480762,
  1359893119,
  2600822924,
  528734635,
  1541459225
]);

// node_modules/@noble/hashes/sha2.js
var SHA256_K = /* @__PURE__ */ Uint32Array.from([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);
var SHA256_W = /* @__PURE__ */ new Uint32Array(64);
var SHA2_32B = class extends HashMD {
  constructor(outputLen) {
    super(64, outputLen, 8, false);
  }
  get() {
    const { A, B, C, D, E, F, G, H } = this;
    return [A, B, C, D, E, F, G, H];
  }
  // prettier-ignore
  set(A, B, C, D, E, F, G, H) {
    this.A = A | 0;
    this.B = B | 0;
    this.C = C | 0;
    this.D = D | 0;
    this.E = E | 0;
    this.F = F | 0;
    this.G = G | 0;
    this.H = H | 0;
  }
  process(view, offset) {
    for (let i = 0; i < 16; i++, offset += 4)
      SHA256_W[i] = view.getUint32(offset, false);
    for (let i = 16; i < 64; i++) {
      const W15 = SHA256_W[i - 15];
      const W2 = SHA256_W[i - 2];
      const s0 = rotr(W15, 7) ^ rotr(W15, 18) ^ W15 >>> 3;
      const s1 = rotr(W2, 17) ^ rotr(W2, 19) ^ W2 >>> 10;
      SHA256_W[i] = s1 + SHA256_W[i - 7] + s0 + SHA256_W[i - 16] | 0;
    }
    let { A, B, C, D, E, F, G, H } = this;
    for (let i = 0; i < 64; i++) {
      const sigma1 = rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25);
      const T1 = H + sigma1 + Chi(E, F, G) + SHA256_K[i] + SHA256_W[i] | 0;
      const sigma0 = rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22);
      const T2 = sigma0 + Maj(A, B, C) | 0;
      H = G;
      G = F;
      F = E;
      E = D + T1 | 0;
      D = C;
      C = B;
      B = A;
      A = T1 + T2 | 0;
    }
    A = A + this.A | 0;
    B = B + this.B | 0;
    C = C + this.C | 0;
    D = D + this.D | 0;
    E = E + this.E | 0;
    F = F + this.F | 0;
    G = G + this.G | 0;
    H = H + this.H | 0;
    this.set(A, B, C, D, E, F, G, H);
  }
  roundClean() {
    clean(SHA256_W);
  }
  destroy() {
    this.set(0, 0, 0, 0, 0, 0, 0, 0);
    clean(this.buffer);
  }
};
var _SHA256 = class extends SHA2_32B {
  // We cannot use array here since array allows indexing by variable
  // which means optimizer/compiler cannot use registers.
  A = SHA256_IV[0] | 0;
  B = SHA256_IV[1] | 0;
  C = SHA256_IV[2] | 0;
  D = SHA256_IV[3] | 0;
  E = SHA256_IV[4] | 0;
  F = SHA256_IV[5] | 0;
  G = SHA256_IV[6] | 0;
  H = SHA256_IV[7] | 0;
  constructor() {
    super(32);
  }
};
var sha2562 = /* @__PURE__ */ createHasher(
  () => new _SHA256(),
  /* @__PURE__ */ oidNist(1)
);

// ../../focus/src/editing/digest.ts
function canonicalJson(value) {
  const ancestors = /* @__PURE__ */ new Set();
  const string = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 55296 && c <= 56319) {
        const next = s.charCodeAt(++i);
        if (!(next >= 56320 && next <= 57343)) throw new Error("Non-I-JSON surrogate");
      } else if (c >= 56320 && c <= 57343) throw new Error("Non-I-JSON surrogate");
    }
    return JSON.stringify(s);
  };
  const encode = (v) => {
    if (v === null) return "null";
    if (typeof v === "string") return string(v);
    if (typeof v === "boolean") return String(v);
    if (typeof v === "number" && Number.isFinite(v)) return JSON.stringify(v);
    if (typeof v !== "object" || ancestors.has(v)) throw new Error("Expected acyclic JSON value");
    ancestors.add(v);
    let result;
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length) throw new Error("Expected dense JSON array");
      result = `[${v.map(encode).join(",")}]`;
    } else {
      if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) throw new Error("Expected JSON object");
      result = `{${Object.keys(v).sort().map((k) => `${string(k)}:${encode(v[k])}`).join(",")}}`;
    }
    ancestors.delete(v);
    return result;
  };
  return encode(value);
}

// ../../focus/src/validation/diagram-intent.ts
var DIAGRAM_INTENT_NAMESPACE = "sentropic:diagram-intent";
var DIAGRAM_INTENT_CONTRACT = "engram-diagram-intents-1";
var REPO_KEY_RE = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/;
var PAYLOAD_KEYS = /* @__PURE__ */ new Set(["contract", "purpose", "justification", "subjectRepos"]);
var DIAGRAM_INTENTS = {
  "architecture-components": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "generic@2"] },
  "architecture-mixed-erd": { kind: "architecture", viewKind: "component", allowedProfiles: ["archi@2", "erd@1", "archi2-erd-bridge@1", "generic@2"] },
  "architecture-deployment": { kind: "architecture", viewKind: "deployment", allowedProfiles: ["archi@2", "generic@2"] },
  "process-flow": { kind: "non-architecture", viewKind: null, allowedProfiles: ["process@1", "bpmn@2"] },
  "actor-sequence": { kind: "non-architecture", viewKind: null, allowedProfiles: ["sequence@1"] },
  "state-lifecycle": { kind: "non-architecture", viewKind: null, allowedProfiles: ["state@1"] },
  "data-model": { kind: "non-architecture", viewKind: null, allowedProfiles: ["erd@1"] },
  "data-pipeline": { kind: "non-architecture", viewKind: null, allowedProfiles: ["dataflow@1"] }
};
var isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var fail2 = (path, message) => ({ ok: false, issues: [{ path, code: "archi_intent_invalid", message }] });
var passEmpty = { ok: true, intent: null, viewKind: null, isArchitecture: false };
var fnv1a64Hex = (input) => {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(input)) h = (h ^ BigInt(b)) * 0x100000001b3n & 0xffffffffffffffffn;
  return `fnv1a64:${h.toString(16).padStart(16, "0")}`;
};
var recordBags = (scene) => [scene.entities, scene.relations, scene.ports];
var hasDisallowedSceneProfile = (scene, allowed) => {
  const refs = Array.isArray(scene.profileRefs) ? scene.profileRefs : [];
  if (refs.length === 0 || refs.some((p) => typeof p !== "string" || !allowed.includes(p))) return true;
  return recordBags(scene).some((bag) => isObj(bag) && Object.values(bag).some((r) => !isObj(r) || typeof r.profile !== "string" || !allowed.includes(r.profile)));
};
var hasArchi2Records = (section) => isObj(section.scene) && (Array.isArray(section.scene.profileRefs) && section.scene.profileRefs.includes("archi@2") || recordBags(section.scene).some((bag) => isObj(bag) && Object.values(bag).some((r) => isObj(r) && r.profile === "archi@2")));
var FOCUS_STATE1_NAMED_PSEUDO_STATE = "FOCUS_STATE1_NAMED_PSEUDO_STATE";
var PSEUDO_STATE_KINDS = ["initial", "final"];
var attributeText = (attribute) => {
  if (!isObj(attribute)) return void 0;
  const value = attribute.value;
  return typeof value === "string" ? value : void 0;
};
var validateState1NamedPseudoStates = (section, path) => {
  if (!isObj(section.scene) || !isObj(section.scene.entities)) return [];
  const refs = Array.isArray(section.scene.profileRefs) ? section.scene.profileRefs : [];
  const entityProfiles = isObj(section.scene.entities) ? Object.values(section.scene.entities).map((entity) => isObj(entity) ? entity.profile : void 0) : [];
  if (!refs.includes("state@1") && !entityProfiles.includes("state@1")) return [];
  const issues = [];
  for (const [entityId, entity] of Object.entries(section.scene.entities)) {
    if (!isObj(entity) || entity.profile !== "state@1") continue;
    const attributes = isObj(entity.attributes) ? entity.attributes : {};
    const kind = attributeText(attributes.kind);
    if (kind === void 0 || !PSEUDO_STATE_KINDS.includes(kind)) continue;
    const id = typeof entity.id === "string" ? entity.id : entityId;
    for (const field of ["name", "label"]) {
      const authored = attributeText(attributes[field])?.trim();
      if (authored === void 0 || authored.length === 0) continue;
      issues.push({
        path,
        code: FOCUS_STATE1_NAMED_PSEUDO_STATE,
        message: `state@1 entity "${id}" of kind "${kind}" cannot carry name/label "${authored}": initial and final pseudo-states render as unlabeled dots. Model "${authored}" as a regular state connected to an unlabeled "${kind}" pseudo-state.`
      });
    }
  }
  return issues;
};
var validateDiagramIntent = (section, path, options = {}) => {
  const req = options.requireIntent ?? true;
  let raw = null;
  let intentPath = `${path}.scene.extensions`;
  if (section.scene !== void 0) {
    const matches = (Array.isArray(section.scene.extensions) ? section.scene.extensions : []).filter((e) => isObj(e) && e.namespace === DIAGRAM_INTENT_NAMESPACE);
    if (matches.length > 1) return fail2(intentPath, "Duplicate sentropic:diagram-intent extension.");
    if (matches.length === 0) return req ? fail2(intentPath, "Missing sentropic:diagram-intent@1 extension.") : passEmpty;
    const ext = matches[0];
    if (ext.schemaVersion !== "1" || !isObj(ext.scope) || Object.keys(ext.scope).length !== 1 || ext.scope.kind !== "document" || typeof ext.source !== "string" || typeof ext.contentHash !== "string") return fail2(intentPath, "Invalid sentropic:diagram-intent@1 envelope.");
    if (fnv1a64Hex(ext.source) !== ext.contentHash) return fail2(intentPath, "sentropic:diagram-intent@1 contentHash mismatch.");
    raw = ext.source;
  } else if (section.syntax === "mermaid" && typeof section.source === "string") {
    intentPath = `${path}.source`;
    const m = (section.source.split(/\r?\n/, 1)[0] ?? "").match(/^%%\s*sentropic:diagram-intent\s+(.+)$/);
    if (!m) return req ? fail2(intentPath, "Missing sentropic:diagram-intent header comment on line 1.") : passEmpty;
    raw = m[1].trim();
  } else return req ? fail2(path, "Missing sentropic:diagram-intent@1 declaration.") : passEmpty;
  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (canonicalJson(parsed) !== raw) return fail2(intentPath, "sentropic:diagram-intent@1 source is not RFC 8785 JCS canonical.");
  } catch {
    return fail2(intentPath, "sentropic:diagram-intent@1 source is not valid JCS JSON.");
  }
  if (!isObj(parsed) || Object.keys(parsed).some((k) => !PAYLOAD_KEYS.has(k))) return fail2(intentPath, "Invalid sentropic:diagram-intent@1 payload keys.");
  const { contract, purpose, justification, subjectRepos } = parsed;
  if (contract !== DIAGRAM_INTENT_CONTRACT || typeof purpose !== "string" || !Object.hasOwn(DIAGRAM_INTENTS, purpose)) return fail2(intentPath, "Unknown diagram intent contract or purpose.");
  if (typeof justification !== "string" || justification.normalize("NFC") !== justification || justification.trim().length < 10 || justification.trim().length > 200) return fail2(intentPath, "Diagram intent justification must be 10..200 NFC chars.");
  if (subjectRepos !== void 0 && (!Array.isArray(subjectRepos) || subjectRepos.some((r) => typeof r !== "string" || r.normalize("NFC") !== r || r.length > 80 || !REPO_KEY_RE.test(r)))) return fail2(intentPath, "Invalid subjectRepos in diagram intent.");
  const spec = DIAGRAM_INTENTS[purpose];
  if (spec.kind === "architecture") {
    if (!isObj(section.scene)) return fail2(path, `Architecture intent "${purpose}" requires an embedded archi@2 scene.`);
    const refs = Array.isArray(section.scene.profileRefs) ? section.scene.profileRefs : [];
    const hasArchiEntity = isObj(section.scene.entities) && Object.values(section.scene.entities).some((r) => isObj(r) && r.profile === "archi@2");
    if (!refs.includes("archi@2") || !hasArchiEntity || hasDisallowedSceneProfile(section.scene, spec.allowedProfiles)) {
      return fail2(`${path}.scene`, `Architecture intent "${purpose}" requires archi@2 and forbids disallowed profiles.`);
    }
  } else if (isObj(section.scene)) {
    if (hasDisallowedSceneProfile(section.scene, spec.allowedProfiles) || hasArchi2Records(section)) {
      return fail2(`${path}.scene`, `Non-architecture intent "${purpose}" forbids disallowed profiles and archi@2 records.`);
    }
  }
  return { ok: true, intent: parsed, viewKind: spec.viewKind, isArchitecture: spec.kind === "architecture" };
};

// ../../focus/src/validation/index.ts
var DOSSIER_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.0.0";
var DOSSIER_SCHEMA_VERSION = "1.0.0";
var DOSSIER_V2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.0.0";
var DOSSIER_V1_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.1.0";
var DOSSIER_V2_1_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.1.0";
var DOSSIER_V1_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:1.2.0";
var DOSSIER_V2_2_SCHEMA_ID = "urn:sentropic:focus:DecisionDossierDocument:2.2.0";
var REPORT_V1_1_SCHEMA_ID = "urn:sentropic:focus:ReportDocument:1.1.0";
var DecisionDossierValidationError = class extends Error {
  issues;
  constructor(issues) {
    super(
      `invalid DecisionDossierDocument: ${issues.map((issue2) => `${issue2.path} ${issue2.code}: ${issue2.message}`).join("; ")}`
    );
    this.name = "DecisionDossierValidationError";
    this.issues = issues;
  }
};
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var issue = (path, code, message) => ({
  path,
  code,
  message
});
var checkClosedObject = (value, path, allowed, required, stringKeys, issues) => {
  if (!isRecord(value)) {
    issues.push(issue(path, "invalid_type", "expected an object"));
    return void 0;
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      issues.push(issue(`${path}.${key}`, "unknown_field", "field not in the closed schema"));
    }
  }
  for (const key of required) {
    if (value[key] === void 0) {
      issues.push(issue(`${path}.${key}`, "missing_field", "required field is missing"));
    }
  }
  for (const key of stringKeys) {
    if (value[key] !== void 0 && typeof value[key] !== "string") {
      issues.push(issue(`${path}.${key}`, "invalid_type", "expected a string"));
    }
  }
  return value;
};
var checkEnum = (value, path, allowed, issues) => {
  if (typeof value !== "string" || !allowed.includes(value)) {
    issues.push(
      issue(path, "invalid_enum", `expected one of: ${allowed.join(" | ")}`)
    );
  }
};
var TOP_REQUIRED = [
  "ref",
  "subject",
  "title",
  "hash",
  "cursor",
  "sections",
  "interactions",
  "provenance",
  "amendmentTrace"
];
var TOP_STRINGS = ["ref", "subject", "title", "hash", "cursor"];
var TOP_ALLOWED = [...TOP_REQUIRED, "readability"];
var checkOptionNode = (value, path, issues) => {
  const start = issues.length;
  const node = checkClosedObject(
    value,
    path,
    ["kind", "id", "targetRef", "label", "body", "annotation", "annotationComment", "consequence"],
    ["kind", "id", "targetRef", "label", "annotation"],
    ["id", "targetRef", "label", "body", "annotationComment", "consequence"],
    issues
  );
  if (node === void 0) return void 0;
  if (node["kind"] !== "option") {
    issues.push(issue(`${path}.kind`, "invalid_discriminator", 'expected "option"'));
  }
  checkEnum(node["annotation"], `${path}.annotation`, ["none", "accept", "reject", "comment"], issues);
  if (issues.length !== start) return void 0;
  return {
    kind: "option",
    id: node["id"],
    targetRef: node["targetRef"],
    label: node["label"],
    ...typeof node["body"] === "string" ? { body: node["body"] } : {},
    annotation: node["annotation"],
    ...typeof node["annotationComment"] === "string" ? { annotationComment: node["annotationComment"] } : {},
    ...typeof node["consequence"] === "string" ? { consequence: node["consequence"] } : {}
  };
};
var checkAmendmentStep = (value, path, issues) => {
  const start = issues.length;
  const step = checkClosedObject(
    value,
    path,
    ["at", "author", "summary"],
    ["at", "author", "summary"],
    ["at", "author", "summary"],
    issues
  );
  if (step === void 0 || issues.length !== start) return void 0;
  return { at: step["at"], author: step["author"], summary: step["summary"] };
};
var SOURCE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;
var RENDER_COMPONENT_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
var checkNonBlank = (value, path, issues) => {
  if (typeof value === "string" && value.trim().length === 0) {
    issues.push(issue(path, "invalid_type", "expected a non-blank string"));
  }
};
var checkSectionInput = (value, path, issues) => {
  const start = issues.length;
  const input = checkClosedObject(
    value,
    path,
    ["ref", "kind", "label"],
    ["ref", "kind"],
    ["ref", "kind", "label"],
    issues
  );
  if (input === void 0) return void 0;
  checkNonBlank(input["ref"], `${path}.ref`, issues);
  checkNonBlank(input["kind"], `${path}.kind`, issues);
  checkNonBlank(input["label"], `${path}.label`, issues);
  if (issues.length !== start) return void 0;
  return {
    ref: input["ref"],
    kind: input["kind"],
    ...typeof input["label"] === "string" ? { label: input["label"] } : {}
  };
};
var checkSectionInputs = (value, path, issues) => {
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) {
    issues.push(issue(path, "invalid_type", "expected an array"));
    return void 0;
  }
  const inputs = [];
  value.forEach((entry, index) => {
    const checked = checkSectionInput(entry, `${path}[${index}]`, issues);
    if (checked !== void 0) inputs.push(checked);
  });
  return inputs;
};
var checkSectionNode = (value, path, issues, allowImage = true) => {
  if (!isRecord(value)) {
    issues.push(issue(path, "invalid_type", "expected an object"));
    return void 0;
  }
  const kind = value["kind"];
  if (kind !== "prose" && kind !== "question" && kind !== "optionSet" && kind !== "outcome" && kind !== "amendmentTrace" && kind !== "diagram" && kind !== "image" || kind === "image" && !allowImage) {
    const redirect = typeof kind === "string" && kind.trim().toLowerCase() === "table" ? '; a table is an annex block, not a section: use annexes[].blocks[] with kind "table" (schemaVersion: 2)' : "";
    issues.push(
      issue(
        `${path}.kind`,
        typeof kind === "undefined" ? "missing_field" : "unknown_node_kind",
        `unknown section kind ${typeof kind === "string" ? `"${kind}"` : " discriminant"}${redirect}`
      )
    );
    return void 0;
  }
  const start = issues.length;
  switch (kind) {
    case "prose": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "markdown", "questionId", "inputs", "completionCriterion"],
        ["kind", "id", "targetRef", "markdown"],
        ["id", "targetRef", "markdown", "questionId", "completionCriterion"],
        issues
      );
      if (node === void 0) return void 0;
      const inputs = checkSectionInputs(node["inputs"], `${path}.inputs`, issues);
      checkNonBlank(node["completionCriterion"], `${path}.completionCriterion`, issues);
      if (issues.length !== start) return void 0;
      return {
        kind: "prose",
        id: node["id"],
        targetRef: node["targetRef"],
        markdown: node["markdown"],
        ...typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {},
        ...inputs !== void 0 ? { inputs } : {},
        ...typeof node["completionCriterion"] === "string" ? { completionCriterion: node["completionCriterion"] } : {}
      };
    }
    case "question": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "question", "recommendedAnswer", "answer", "state", "context", "readingTimeMinutes", "recommendedOptionId", "inputs", "completionCriterion"],
        ["kind", "id", "targetRef", "question", "state"],
        ["id", "targetRef", "question", "recommendedAnswer", "answer", "context", "recommendedOptionId", "completionCriterion"],
        issues
      );
      if (node === void 0) return void 0;
      checkEnum(node["state"], `${path}.state`, ["open", "answered", "validated"], issues);
      if (node["readingTimeMinutes"] !== void 0 && (typeof node["readingTimeMinutes"] !== "number" || !Number.isFinite(node["readingTimeMinutes"]))) {
        issues.push(issue(`${path}.readingTimeMinutes`, "invalid_type", "expected a finite number"));
      }
      const inputs = checkSectionInputs(node["inputs"], `${path}.inputs`, issues);
      checkNonBlank(node["completionCriterion"], `${path}.completionCriterion`, issues);
      if (issues.length !== start) return void 0;
      return {
        kind: "question",
        id: node["id"],
        targetRef: node["targetRef"],
        question: node["question"],
        ...typeof node["recommendedAnswer"] === "string" ? { recommendedAnswer: node["recommendedAnswer"] } : {},
        ...typeof node["answer"] === "string" ? { answer: node["answer"] } : {},
        state: node["state"],
        ...typeof node["context"] === "string" ? { context: node["context"] } : {},
        ...typeof node["recommendedOptionId"] === "string" ? { recommendedOptionId: node["recommendedOptionId"] } : {},
        ...typeof node["readingTimeMinutes"] === "number" ? { readingTimeMinutes: node["readingTimeMinutes"] } : {},
        ...inputs !== void 0 ? { inputs } : {},
        ...typeof node["completionCriterion"] === "string" ? { completionCriterion: node["completionCriterion"] } : {}
      };
    }
    case "optionSet": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "title", "options", "questionId"],
        ["kind", "id", "targetRef", "options"],
        ["id", "targetRef", "title", "questionId"],
        issues
      );
      if (node === void 0) return void 0;
      const options = [];
      if (!Array.isArray(node["options"])) {
        issues.push(issue(`${path}.options`, "invalid_type", "expected an array"));
      } else {
        node["options"].forEach((option, index) => {
          const checked = checkOptionNode(option, `${path}.options[${index}]`, issues);
          if (checked !== void 0) options.push(checked);
        });
      }
      if (issues.length !== start) return void 0;
      return {
        kind: "optionSet",
        id: node["id"],
        targetRef: node["targetRef"],
        ...typeof node["title"] === "string" ? { title: node["title"] } : {},
        options,
        ...typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {}
      };
    }
    case "outcome": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "modality", "statement", "questionId"],
        ["kind", "id", "targetRef", "modality", "statement"],
        ["id", "targetRef", "statement", "questionId"],
        issues
      );
      if (node === void 0) return void 0;
      checkEnum(node["modality"], `${path}.modality`, ["decision", "orientation", "amendment", "comment"], issues);
      if (issues.length !== start) return void 0;
      return {
        kind: "outcome",
        id: node["id"],
        targetRef: node["targetRef"],
        modality: node["modality"],
        statement: node["statement"],
        ...typeof node["questionId"] === "string" ? { questionId: node["questionId"] } : {}
      };
    }
    case "amendmentTrace": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "steps"],
        ["kind", "id", "targetRef", "steps"],
        ["id", "targetRef"],
        issues
      );
      if (node === void 0) return void 0;
      const steps = [];
      if (!Array.isArray(node["steps"])) {
        issues.push(issue(`${path}.steps`, "invalid_type", "expected an array"));
      } else {
        node["steps"].forEach((step, index) => {
          const checked = checkAmendmentStep(step, `${path}.steps[${index}]`, issues);
          if (checked !== void 0) steps.push(checked);
        });
      }
      if (issues.length !== start) return void 0;
      return {
        kind: "amendmentTrace",
        id: node["id"],
        targetRef: node["targetRef"],
        steps
      };
    }
    case "diagram": {
      if (Object.hasOwn(value, "diagramType")) {
        issues.push(issue(
          `${path}.diagramType`,
          "unknown_field",
          "diagramType was removed; remove the field and declare the diagram-core profile in scene.profileRefs"
        ));
        return void 0;
      }
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "syntax", "source", "sourceRef", "renderComponent", "alt", "scene"],
        ["kind", "id", "targetRef", "alt"],
        ["id", "targetRef", "source", "sourceRef", "renderComponent", "alt"],
        issues
      );
      if (node === void 0) return void 0;
      checkNonBlank(node["alt"], `${path}.alt`, issues);
      const hasSource = node["source"] !== void 0;
      const hasSourceRef = node["sourceRef"] !== void 0;
      const hasSyntax = node["syntax"] !== void 0;
      const hasRenderComponent = node["renderComponent"] !== void 0;
      const hasScene = node["scene"] !== void 0;
      if (hasSource) {
        checkNonBlank(node["source"], `${path}.source`, issues);
      }
      if (hasSyntax) {
        checkEnum(node["syntax"], `${path}.syntax`, ["mermaid", "plantuml"], issues);
      }
      if (hasSourceRef && typeof node["sourceRef"] === "string" && !SOURCE_REF_PATTERN.test(node["sourceRef"])) {
        issues.push(issue(`${path}.sourceRef`, "invalid_type", "expected a URI-like <scheme>:<opaque-id> reference"));
      }
      if (hasRenderComponent && typeof node["renderComponent"] === "string" && !RENDER_COMPONENT_PATTERN.test(node["renderComponent"])) {
        issues.push(issue(`${path}.renderComponent`, "invalid_type", "expected a component identifier matching /^[A-Za-z][A-Za-z0-9-]*$/"));
      }
      if (hasScene && !isRecord(node["scene"])) {
        issues.push(issue(`${path}.scene`, "invalid_type", "expected a diagram-core SemanticDocument object"));
      }
      if (!hasSource && !hasSourceRef) {
        issues.push(issue(path, "diagram_source_missing", "diagram requires either inline (syntax + source) or reference (sourceRef + renderComponent)"));
        if (hasSyntax || hasRenderComponent) {
          issues.push(issue(path, "diagram_source_conflict", "syntax requires source and renderComponent requires sourceRef"));
        }
      } else if (hasSource && hasSourceRef) {
        issues.push(issue(path, "diagram_source_conflict", "diagram cannot mix inline source and reference sourceRef"));
      } else if (hasSource) {
        if (!hasSyntax) {
          issues.push(issue(`${path}.syntax`, "diagram_source_conflict", "inline diagram source requires syntax"));
        }
        if (hasRenderComponent) {
          issues.push(issue(`${path}.renderComponent`, "diagram_source_conflict", "inline diagram cannot declare renderComponent"));
        }
      } else {
        if (!hasRenderComponent) {
          issues.push(issue(`${path}.renderComponent`, "diagram_source_conflict", "reference diagram sourceRef requires renderComponent"));
        }
        if (hasSyntax) {
          issues.push(issue(`${path}.syntax`, "diagram_source_conflict", "reference diagram cannot declare syntax"));
        }
        if (hasScene) {
          issues.push(issue(`${path}.scene`, "diagram_source_conflict", "reference diagram cannot carry an inline scene"));
        }
      }
      if (issues.length !== start) return void 0;
      if (hasSource) {
        return {
          kind: "diagram",
          id: node["id"],
          targetRef: node["targetRef"],
          syntax: node["syntax"],
          source: node["source"],
          alt: node["alt"],
          ...hasScene ? { scene: node["scene"] } : {}
        };
      }
      return {
        kind: "diagram",
        id: node["id"],
        targetRef: node["targetRef"],
        sourceRef: node["sourceRef"],
        renderComponent: node["renderComponent"],
        alt: node["alt"]
      };
    }
    case "image": {
      const node = checkClosedObject(
        value,
        path,
        ["kind", "id", "targetRef", "sourceId", "alt", "caption", "title"],
        ["kind", "id", "sourceId", "alt", "caption"],
        ["id", "targetRef", "sourceId", "alt", "caption", "title"],
        issues
      );
      if (node === void 0) return void 0;
      for (const key of ["id", "targetRef", "sourceId", "alt", "caption"]) checkNonBlank(node[key], `${path}.${key}`, issues);
      if (issues.length !== start) return void 0;
      const anchor = typeof node["targetRef"] === "string" && node["targetRef"].trim() !== "" ? node["targetRef"] : node["id"];
      return { kind: "image", id: node["id"], targetRef: anchor, sourceId: node["sourceId"], alt: node["alt"], caption: node["caption"], ...typeof node["title"] === "string" ? { title: node["title"] } : {} };
    }
  }
};
var checkInteraction = (value, path, issues) => {
  const start = issues.length;
  const affordance = checkClosedObject(
    value,
    path,
    ["name", "targetRef", "label", "enabled"],
    ["name", "targetRef", "label", "enabled"],
    ["name", "targetRef", "label"],
    issues
  );
  if (affordance === void 0) return void 0;
  if (affordance["enabled"] !== false) {
    issues.push(
      issue(`${path}.enabled`, "enabled_action", "snapshot interactions must stay disabled (enabled:false)")
    );
  }
  if (issues.length !== start) return void 0;
  return {
    name: affordance["name"],
    targetRef: affordance["targetRef"],
    label: affordance["label"],
    enabled: false
  };
};
var checkGlossaryEntry = (value, path, issues) => {
  const start = issues.length;
  const entry = checkClosedObject(
    value,
    path,
    ["term", "definition"],
    ["term", "definition"],
    ["term", "definition"],
    issues
  );
  if (entry === void 0 || issues.length !== start) return void 0;
  return { term: entry["term"], definition: entry["definition"] };
};
var checkReadability = (value, path, issues) => {
  const start = issues.length;
  const block = checkClosedObject(
    value,
    path,
    ["ownerRequestQuote", "noOwnerRequest", "stakes", "stakesLevel", "readingBudgetMinutes", "glossary"],
    [],
    ["ownerRequestQuote", "stakes"],
    issues
  );
  if (block === void 0) return void 0;
  if (block["stakesLevel"] !== void 0) {
    checkEnum(block["stakesLevel"], `${path}.stakesLevel`, ["low", "medium", "high"], issues);
  }
  if (block["noOwnerRequest"] !== void 0 && typeof block["noOwnerRequest"] !== "boolean") {
    issues.push(issue(`${path}.noOwnerRequest`, "invalid_type", "expected a boolean"));
  }
  if (block["readingBudgetMinutes"] !== void 0 && (typeof block["readingBudgetMinutes"] !== "number" || !Number.isFinite(block["readingBudgetMinutes"]))) {
    issues.push(issue(`${path}.readingBudgetMinutes`, "invalid_type", "expected a finite number"));
  }
  let glossary;
  if (block["glossary"] !== void 0) {
    glossary = [];
    if (!Array.isArray(block["glossary"])) {
      issues.push(issue(`${path}.glossary`, "invalid_type", "expected an array"));
    } else {
      block["glossary"].forEach((entry, index) => {
        const checked = checkGlossaryEntry(entry, `${path}.glossary[${index}]`, issues);
        if (checked !== void 0) glossary.push(checked);
      });
    }
  }
  if (issues.length !== start) return void 0;
  return {
    ...typeof block["ownerRequestQuote"] === "string" ? { ownerRequestQuote: block["ownerRequestQuote"] } : {},
    ...typeof block["noOwnerRequest"] === "boolean" ? { noOwnerRequest: block["noOwnerRequest"] } : {},
    ...typeof block["stakes"] === "string" ? { stakes: block["stakes"] } : {},
    ...block["stakesLevel"] !== void 0 ? { stakesLevel: block["stakesLevel"] } : {},
    ...typeof block["readingBudgetMinutes"] === "number" ? { readingBudgetMinutes: block["readingBudgetMinutes"] } : {},
    ...glossary !== void 0 ? { glossary } : {}
  };
};
var validateLegacyStructure = (value, allowImage = false) => {
  const issues = [];
  const doc = checkClosedObject(value, "$", [...TOP_ALLOWED], [...TOP_REQUIRED], [...TOP_STRINGS], issues);
  if (doc === void 0) return { ok: false, issues };
  const sections = [];
  if (!Array.isArray(doc["sections"])) {
    issues.push(issue("$.sections", "invalid_type", "expected an array"));
  } else {
    doc["sections"].forEach((section, index) => {
      const checked = checkSectionNode(section, `$.sections[${index}]`, issues, allowImage);
      if (checked !== void 0) sections.push(checked);
    });
  }
  const interactions = [];
  if (!Array.isArray(doc["interactions"])) {
    issues.push(issue("$.interactions", "invalid_type", "expected an array"));
  } else {
    doc["interactions"].forEach((interaction, index) => {
      const checked = checkInteraction(interaction, `$.interactions[${index}]`, issues);
      if (checked !== void 0) interactions.push(checked);
    });
  }
  let provenance2;
  const rawProvenance = checkClosedObject(
    doc["provenance"],
    "$.provenance",
    ["source", "readAt", "comprehensionEvidence"],
    ["source", "readAt"],
    ["source", "readAt"],
    issues
  );
  if (rawProvenance !== void 0) {
    let evidence;
    if (rawProvenance["comprehensionEvidence"] !== void 0) {
      const evidenceStart = issues.length;
      const rawEvidence = checkClosedObject(
        rawProvenance["comprehensionEvidence"],
        "$.provenance.comprehensionEvidence",
        ["subject", "dossierHash", "signature"],
        ["subject", "dossierHash"],
        ["subject", "dossierHash", "signature"],
        issues
      );
      if (rawEvidence !== void 0 && issues.length === evidenceStart) {
        evidence = {
          subject: rawEvidence["subject"],
          dossierHash: rawEvidence["dossierHash"],
          ...typeof rawEvidence["signature"] === "string" ? { signature: rawEvidence["signature"] } : {}
        };
      }
    }
    provenance2 = {
      source: rawProvenance["source"],
      readAt: rawProvenance["readAt"],
      ...evidence !== void 0 ? { comprehensionEvidence: evidence } : {}
    };
  }
  const amendmentTrace = [];
  if (!Array.isArray(doc["amendmentTrace"])) {
    issues.push(issue("$.amendmentTrace", "invalid_type", "expected an array"));
  } else {
    doc["amendmentTrace"].forEach((step, index) => {
      const checked = checkAmendmentStep(step, `$.amendmentTrace[${index}]`, issues);
      if (checked !== void 0) amendmentTrace.push(checked);
    });
  }
  let readability;
  if (doc["readability"] !== void 0) {
    readability = checkReadability(doc["readability"], "$.readability", issues);
  }
  if (issues.length > 0 || provenance2 === void 0 || doc["readability"] !== void 0 && readability === void 0) {
    return { ok: false, issues };
  }
  if (typeof doc["ref"] !== "string" || typeof doc["subject"] !== "string" || typeof doc["title"] !== "string" || typeof doc["hash"] !== "string" || typeof doc["cursor"] !== "string") {
    return { ok: false, issues };
  }
  return {
    ok: true,
    value: {
      ref: doc["ref"],
      subject: doc["subject"],
      title: doc["title"],
      hash: doc["hash"],
      cursor: doc["cursor"],
      sections,
      interactions,
      provenance: provenance2,
      amendmentTrace,
      ...readability !== void 0 ? { readability } : {}
    }
  };
};
var validateDecisionDossierStructure = (value, pre) => {
  if (isRecord(value) && Object.hasOwn(value, "schemaVersion")) {
    if (value.schemaVersion !== 2) return { ok: false, issues: [issue("$.schemaVersion", "unsupported_version", "Supported explicit version: 2; omit schemaVersion for legacy v1")] };
    return checkEvidence(value, (v) => validateLegacyStructure(v, true), pre);
  }
  return validateLegacyStructure(value);
};
var checkDecisionDossierDiagrams = (sections, issues) => {
  const firstDiagram = sections.findIndex((section) => section.kind === "diagram");
  if (firstDiagram === -1) return;
  if (firstDiagram !== 0 && !(firstDiagram === 1 && sections[0]?.kind === "prose")) {
    issues.push(issue(
      `$.sections[${firstDiagram}]`,
      "diagram_placement",
      "Place the first diagram before the first question, either as the first section or immediately after a single opening prose section."
    ));
  }
};
var MISSING_ILLUSTRATION_MESSAGE = "A Focus decision dossier needs at least one illustration; add a 'diagram' section, or in schemaVersion 2 an 'image' section referencing a valid sources[] entry or an annex 'table' block under annexes[].blocks[].";
var isHistoryMode = (options) => options?.mode === "history";
var checkDecisionDossierIllustrations = (doc, issues, options, validIds) => {
  if (hasIllustration(doc, validIds)) return;
  if (isHistoryMode(options)) return;
  issues.push(issue("$.sections", "missing_illustration", MISSING_ILLUSTRATION_MESSAGE));
};
function isValidImageSource(source) {
  return source !== void 0 && imageVerdict(source).valid;
}
var scanIllustration = (value, pass, issues) => {
  let illustrated = false;
  if (!isRecord(value) || !Array.isArray(value.sections)) return false;
  const allowImage = value.schemaVersion === 2;
  value.sections.forEach((raw, index) => {
    if (!isRecord(raw) || raw.kind !== "diagram" && raw.kind !== "image") return;
    const { citationRefs: _refs, ...node } = raw;
    const checked = checkSectionNode(node, `$.sections[${index}]`, [], allowImage);
    if (checked === void 0) return;
    if (checked.kind === "diagram") {
      illustrated = true;
      return;
    }
    if (checked.kind !== "image") return;
    if (!pass.known.has(checked.sourceId)) issues.push(issue(`$.sections[${index}].sourceId`, "unresolved_image_source", `image section sourceId "${checked.sourceId}" resolves to no entry in sources[]`));
    else if (pass.valid.has(checked.sourceId)) illustrated = true;
  });
  return illustrated;
};
var rawTable = (value) => isRecord(value) && Array.isArray(value.annexes) && value.annexes.some((a) => isRecord(a) && Array.isArray(a.blocks) && a.blocks.some((b) => isRecord(b) && b.kind === "table" && Object.keys(b).every((k) => ["kind", "columns", "rows"].includes(k)) && Array.isArray(b.columns) && b.columns.length > 0 && b.columns.every((c) => typeof c === "string" && c.trim() !== "") && Array.isArray(b.rows) && b.rows.length > 0 && b.rows.every((r) => Array.isArray(r) && r.length === b.columns.length && r.every((c) => typeof c === "string"))));
function hasIllustration(doc, validIds) {
  const pass = validIds !== void 0 ? { valid: validIds, known: validIds } : checkImageSources(doc);
  return scanIllustration(doc, pass, []) || isEvidenceDossier(doc) && rawTable(doc);
}
var checkDiagramIntents = (sections, issues) => {
  sections.forEach((section, index) => {
    if (section.kind !== "diagram") return;
    const intent = validateDiagramIntent(section, `$.sections[${index}]`, { requireIntent: hasArchi2Records(section) });
    if (!intent.ok) issues.push(...intent.issues);
  });
};
var checkState1PseudoStates = (sections, issues) => {
  sections.forEach((section, index) => {
    if (section.kind !== "diagram") return;
    issues.push(...validateState1NamedPseudoStates(section, `$.sections[${index}]`));
  });
};
var validateDocumentSemantics = (doc, kind, options, pre) => {
  const issues = [];
  const pass = pre ?? checkImageSources(doc);
  if (pre === void 0) issues.push(...pass.issues);
  if (kind === "decision") checkDecisionDossierDiagrams(doc.sections, issues);
  if (isEvidenceDossier(doc)) scanIllustration(doc, pass, issues);
  checkDiagramIntents(doc.sections, issues);
  checkState1PseudoStates(doc.sections, issues);
  const seen = /* @__PURE__ */ new Map();
  const registerId = (id, path) => {
    const first = seen.get(id);
    if (first !== void 0) {
      issues.push(issue(path, "duplicate_id", `node id "${id}" already used at ${first}`));
    } else {
      seen.set(id, path);
    }
  };
  doc.sections.forEach((section, index) => {
    const path = `$.sections[${index}]`;
    registerId(section.id, `${path}.id`);
    if (section.kind === "optionSet") {
      section.options.forEach((option, optionIndex) => {
        registerId(option.id, `${path}.options[${optionIndex}].id`);
      });
    }
  });
  const questionIds = new Set(
    doc.sections.filter((s) => s.kind === "question").map((q) => q.id)
  );
  const seenInputsByQuestion = /* @__PURE__ */ new Map();
  doc.sections.forEach((section, index) => {
    if (section.kind !== "prose" && section.kind !== "question") return;
    if (!section.inputs?.length) return;
    const path = `$.sections[${index}]`;
    const localSeen = /* @__PURE__ */ new Map();
    const groupKey = section.kind === "question" ? section.id : section.questionId !== void 0 && questionIds.has(section.questionId) ? section.questionId : void 0;
    let groupSeen = groupKey !== void 0 ? seenInputsByQuestion.get(groupKey) : void 0;
    if (groupKey !== void 0 && groupSeen === void 0) {
      groupSeen = /* @__PURE__ */ new Map();
      seenInputsByQuestion.set(groupKey, groupSeen);
    }
    section.inputs.forEach((inp, inputIndex) => {
      const inputPath = `${path}.inputs[${inputIndex}].ref`;
      const prevLocal = localSeen.get(inp.ref);
      if (prevLocal !== void 0) {
        issues.push(
          issue(
            inputPath,
            "duplicate_input_ref",
            `input ref "${inp.ref}" already declared at ${prevLocal}`
          )
        );
        return;
      }
      localSeen.set(inp.ref, inputPath);
      if (groupSeen !== void 0) {
        const prevGroup = groupSeen.get(inp.ref);
        if (prevGroup !== void 0) {
          issues.push(
            issue(
              inputPath,
              "duplicate_input_ref",
              `input ref "${inp.ref}" already declared on linked section at ${prevGroup}`
            )
          );
          return;
        }
        groupSeen.set(inp.ref, inputPath);
      }
    });
  });
  const resolvable = /* @__PURE__ */ new Set([doc.ref]);
  for (const section of doc.sections) {
    resolvable.add(section.id);
    resolvable.add(section.targetRef);
    if (section.kind === "optionSet") {
      for (const option of section.options) {
        resolvable.add(option.id);
        resolvable.add(option.targetRef);
      }
    }
  }
  doc.interactions.forEach((interaction, index) => {
    if (!resolvable.has(interaction.targetRef)) {
      issues.push(
        issue(
          `$.interactions[${index}].targetRef`,
          "unresolved_target",
          `interaction target "${interaction.targetRef}" resolves to no node`
        )
      );
    }
  });
  const evidence = doc.provenance.comprehensionEvidence;
  if (evidence !== void 0 && evidence.dossierHash !== doc.hash) {
    issues.push(
      issue(
        "$.provenance.comprehensionEvidence.dossierHash",
        "evidence_mismatch",
        "comprehension evidence does not match the snapshot hash"
      )
    );
  }
  if (kind === "decision") checkDecisionDossierIllustrations(doc, issues, options, pass.valid);
  return issues;
};
var validateDecisionDossierSemantics = (doc, options) => validateDocumentSemantics(doc, "decision", options);
var validateDocument = (value, kind, options) => {
  const pass = checkImageSources(value);
  const structural = validateDecisionDossierStructure(value, pass.byIndex);
  if (!structural.ok) {
    const v2 = isRecord(value) && value.schemaVersion === 2, sectionIssues = [];
    const illustrated = v2 && (scanIllustration(value, pass, sectionIssues) || rawTable(value));
    const sections = isRecord(value) && Array.isArray(value.sections) ? value.sections : [];
    const targetsIllustration = (path) => {
      const hit = /^\$\.(sources|sections)\[(\d+)\]/.exec(path);
      return hit !== null && (hit[1] === "sources" ? pass.imageIndexes.has(Number(hit[2])) : isRecord(sections[Number(hit[2])]) && ["image", "diagram"].includes(sections[Number(hit[2])].kind));
    };
    const missing = kind === "decision" && v2 && !illustrated && !isHistoryMode(options) && structural.issues.every((entry) => targetsIllustration(entry.path));
    return { ok: false, issues: [...pass.issues, ...structural.issues, ...sectionIssues, ...missing ? [issue("$.sections", "missing_illustration", MISSING_ILLUSTRATION_MESSAGE)] : []] };
  }
  const all = [...pass.issues, ...validateDocumentSemantics(structural.value, kind, options, pass)];
  return all.length > 0 ? { ok: false, issues: all } : structural;
};
var validateDecisionDossierDocument = (value, options) => validateDocument(value, "decision", options);
var assertDecisionDossierDocument = (value) => {
  const result = validateDecisionDossierDocument(value);
  if (!result.ok) throw new DecisionDossierValidationError(result.issues);
  return result.value;
};
var validateDecisionDossierForPresentation = (value, options) => {
  const result = validateDecisionDossierDocument(value, options);
  if (!result.ok) return result;
  const issues = validateDecisionDossierReadability(result.value, options);
  return issues.length > 0 ? { ok: false, issues } : result;
};
var assertDecisionDossierForPresentation = (value, options) => {
  const result = validateDecisionDossierForPresentation(value, options);
  if (!result.ok) throw new DecisionDossierValidationError(result.issues);
  return result.value;
};
var REPORT_SCHEMA_ID = "urn:sentropic:focus:ReportDocument:1.0.0";
var validateFocusDocument = (value, options) => {
  if (!isRecord(value) || value.kind !== "report") return validateDecisionDossierDocument(value, options);
  if (value.schemaVersion !== 2) return { ok: false, issues: [issue("$.schemaVersion", "unsupported_version", "Reports require the evidence envelope schemaVersion: 2.")] };
  const { kind: _kind, ...base } = value;
  const result = validateDocument(base, "report", options);
  if (!result.ok) return result;
  const issues = [];
  result.value.sections.forEach((section, i) => {
    if (!["prose", "diagram", "amendmentTrace"].includes(section.kind) || "questionId" in section) {
      issues.push(issue("$.sections[" + i + "]", "report_decision_content", "Reports cannot contain questions, choices, outcomes or question references."));
    }
  });
  if (result.value.interactions.length) issues.push(issue("$.interactions", "report_interactions", "Reports have no decision interactions."));
  if (issues.length) return { ok: false, issues };
  return { ok: true, value: { ...result.value, kind: "report" } };
};
var assertFocusDocument = (value) => {
  const result = validateFocusDocument(value);
  if (!result.ok) throw new DecisionDossierValidationError(result.issues);
  return result.value;
};
var validateFocusForPresentation = (value, options) => {
  const result = validateFocusDocument(value, options);
  if (!result.ok) return result;
  const issues = validateDecisionDossierReadability(result.value, options);
  return issues.length ? { ok: false, issues } : result;
};
var assertFocusForPresentation = (value, options) => {
  const result = validateFocusForPresentation(value, options);
  if (!result.ok) throw new DecisionDossierValidationError(result.issues);
  return result.value;
};

// ../../focus/src/artifact/manifest.ts
var FOCUS_ARTIFACT_TYPE = "focus-dossier";
var FOCUS_DOSSIER_CONTRACT = "focus-dossier/1";
var FOCUS_TEMPLATE_ID = "focus-dossier";
var FOCUS_DOCUMENT_PATH = "dossier.json";
var FOCUS_BINDING_NAME_PREFIX = "focus:";
var FOCUS_MAX_DOCUMENT_BYTES = 1048576;
var FOCUS_MAX_ANCHOR_LENGTH = 128;
var FOCUS_DEFAULT_MAX_BINDING_NAME_LENGTH = 128;
var SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
var ANCHOR_FAMILIES = [
  "section",
  "option",
  "source",
  "citation",
  "evidenceGroup",
  "annex"
];
var isRecord2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var compareUtf16 = (a, b) => a < b ? -1 : a > b ? 1 : 0;
var uniqueSorted = (values) => [...new Set(values)].sort(compareUtf16);
var canonicalJsonString = (value) => canonicalJson(value);
var digestBytes = (bytes) => `sha256:${bytesToHex(sha2562(bytes))}`;
var bindingNameForDocumentRef = (ref) => `${FOCUS_BINDING_NAME_PREFIX}${ref}`;
var resolveDocumentSchemaId = (doc) => {
  if (isReportDocument(doc)) return REPORT_V1_1_SCHEMA_ID;
  if (isEvidenceDossier(doc)) return DOSSIER_V2_2_SCHEMA_ID;
  return DOSSIER_V1_2_SCHEMA_ID;
};
function isSafeBundleRelativePath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  const segments = path.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}
function extractDocumentAnchorsWithPaths(doc) {
  const entries = [];
  doc.sections.forEach((section, index) => {
    const sectionPath = `$.sections[${index}]`;
    entries.push({
      id: section.id,
      family: "section",
      kind: section.kind,
      path: `${sectionPath}.id`
    });
    if (section.kind === "optionSet") {
      section.options.forEach((option, optionIndex) => {
        entries.push({
          id: option.id,
          family: "option",
          kind: option.kind,
          path: `${sectionPath}.options[${optionIndex}].id`
        });
      });
    }
  });
  if (isEvidenceDossier(doc)) {
    doc.sources.forEach((source, index) => {
      entries.push({
        id: source.id,
        family: "source",
        kind: "source",
        path: `$.sources[${index}].id`
      });
    });
    doc.citations.forEach((citation, index) => {
      entries.push({
        id: citation.id,
        family: "citation",
        kind: "citation",
        path: `$.citations[${index}].id`
      });
    });
    doc.evidenceGroups.forEach((group, index) => {
      entries.push({
        id: group.id,
        family: "evidenceGroup",
        kind: "evidenceGroup",
        path: `$.evidenceGroups[${index}].id`
      });
    });
    doc.annexes.forEach((annex, index) => {
      entries.push({
        id: annex.id,
        family: "annex",
        kind: "annex",
        path: `$.annexes[${index}].id`
      });
    });
  }
  return entries;
}
function extractDocumentAnchors(doc) {
  return extractDocumentAnchorsWithPaths(doc).map(({ id, family, kind }) => ({ id, family, kind })).sort((a, b) => compareUtf16(a.id, b.id));
}
function computeNextRevisionAndRetiredRefs(currentDigest, currentAnchors, previousManifest) {
  if (previousManifest === void 0) {
    return { seq: 1, parentDigest: null, retiredRefs: [] };
  }
  if (previousManifest.document.digest === currentDigest) {
    return {
      seq: previousManifest.revision.seq,
      parentDigest: previousManifest.revision.parentDigest,
      retiredRefs: uniqueSorted(previousManifest.retiredRefs)
    };
  }
  const currentIds = new Set(currentAnchors.map((anchor) => anchor.id));
  const newlyRetired = previousManifest.anchors.filter((anchor) => !currentIds.has(anchor.id)).map((anchor) => anchor.id);
  return {
    seq: previousManifest.revision.seq + 1,
    parentDigest: previousManifest.document.digest,
    retiredRefs: uniqueSorted([...previousManifest.retiredRefs, ...newlyRetired])
  };
}
var pushIssue = (issues, path, code, message) => {
  issues.push({ path, code, message });
};
var checkClosedKeys = (obj, path, allowed, required, issues) => {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      pushIssue(issues, `${path}.${key}`, "unknown_field", "field not in the closed schema");
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key) || obj[key] === void 0) {
      pushIssue(issues, `${path}.${key}`, "missing_field", "required field is missing");
    }
  }
};
var checkNonEmptyString = (value, path, issues) => {
  if (typeof value !== "string" || value.trim().length === 0) {
    pushIssue(issues, path, "invalid_type", "expected a non-empty string");
    return false;
  }
  return true;
};
var checkDigest = (value, path, issues) => {
  if (typeof value !== "string" || !SHA256_DIGEST_RE.test(value)) {
    pushIssue(issues, path, "invalid_digest", "expected sha256:<64-lowercase-hex>");
    return false;
  }
  return true;
};
var checkSafePath = (value, path, issues) => {
  if (typeof value !== "string" || !isSafeBundleRelativePath(value)) {
    pushIssue(issues, path, "invalid_path", "expected a safe relative bundle path without traversal or leading slash");
    return false;
  }
  return true;
};
var checkNonNegInt = (value, path, issues) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    pushIssue(issues, path, "invalid_type", "expected a non-negative integer");
    return false;
  }
  return true;
};
function validateFocusArtifactManifest(value) {
  const issues = [];
  if (!isRecord2(value)) {
    return { ok: false, issues: [{ path: "$", code: "invalid_type", message: "expected a manifest object" }] };
  }
  const topKeys = [
    "artifactType",
    "contract",
    "templateId",
    "document",
    "renderer",
    "validator",
    "revision",
    "anchors",
    "derived",
    "retiredRefs",
    "generator"
  ];
  checkClosedKeys(value, "$", topKeys, topKeys, issues);
  if (value.artifactType !== FOCUS_ARTIFACT_TYPE) {
    pushIssue(issues, "$.artifactType", "invalid_manifest", `expected "${FOCUS_ARTIFACT_TYPE}"`);
  }
  if (value.contract !== FOCUS_DOSSIER_CONTRACT) {
    pushIssue(issues, "$.contract", "invalid_contract", `expected "${FOCUS_DOSSIER_CONTRACT}"`);
  }
  if (value.templateId !== FOCUS_TEMPLATE_ID) {
    pushIssue(issues, "$.templateId", "invalid_manifest", `expected "${FOCUS_TEMPLATE_ID}"`);
  }
  if (!isRecord2(value.document)) {
    pushIssue(issues, "$.document", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.document, "$.document", ["path", "schemaId", "digest", "bytes", "type"], ["path", "schemaId", "digest", "bytes", "type"], issues);
    if (value.document.path !== FOCUS_DOCUMENT_PATH) {
      pushIssue(issues, "$.document.path", "invalid_path", `expected "${FOCUS_DOCUMENT_PATH}"`);
    }
    checkNonEmptyString(value.document.schemaId, "$.document.schemaId", issues);
    checkDigest(value.document.digest, "$.document.digest", issues);
    checkNonNegInt(value.document.bytes, "$.document.bytes", issues);
    if (value.document.type !== "decision" && value.document.type !== "report") {
      pushIssue(issues, "$.document.type", "invalid_enum", 'expected "decision" or "report"');
    }
  }
  if (!isRecord2(value.renderer)) {
    pushIssue(issues, "$.renderer", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.renderer, "$.renderer", ["name", "version", "entry", "digest", "files", "capabilities"], ["name", "version", "entry", "digest", "files", "capabilities"], issues);
    checkNonEmptyString(value.renderer.name, "$.renderer.name", issues);
    checkNonEmptyString(value.renderer.version, "$.renderer.version", issues);
    checkSafePath(value.renderer.entry, "$.renderer.entry", issues);
    checkDigest(value.renderer.digest, "$.renderer.digest", issues);
    if (!Array.isArray(value.renderer.files)) {
      pushIssue(issues, "$.renderer.files", "invalid_type", "expected an array");
    } else {
      value.renderer.files.forEach((file, index) => {
        const fPath = `$.renderer.files[${index}]`;
        if (!isRecord2(file)) {
          pushIssue(issues, fPath, "invalid_type", "expected an object");
          return;
        }
        checkClosedKeys(file, fPath, ["path", "digest", "bytes"], ["path", "digest", "bytes"], issues);
        checkSafePath(file.path, `${fPath}.path`, issues);
        checkDigest(file.digest, `${fPath}.digest`, issues);
        checkNonNegInt(file.bytes, `${fPath}.bytes`, issues);
      });
    }
    if (!Array.isArray(value.renderer.capabilities)) {
      pushIssue(issues, "$.renderer.capabilities", "invalid_type", "expected an array");
    } else {
      value.renderer.capabilities.forEach((cap, index) => {
        checkNonEmptyString(cap, `$.renderer.capabilities[${index}]`, issues);
      });
    }
  }
  if (!isRecord2(value.validator)) {
    pushIssue(issues, "$.validator", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.validator, "$.validator", ["name", "version", "digest"], ["name", "version", "digest"], issues);
    checkNonEmptyString(value.validator.name, "$.validator.name", issues);
    checkNonEmptyString(value.validator.version, "$.validator.version", issues);
    checkDigest(value.validator.digest, "$.validator.digest", issues);
  }
  if (!isRecord2(value.revision)) {
    pushIssue(issues, "$.revision", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.revision, "$.revision", ["seq", "parentDigest", "createdAt"], ["seq", "parentDigest", "createdAt"], issues);
    if (typeof value.revision.seq !== "number" || !Number.isSafeInteger(value.revision.seq) || value.revision.seq < 1) {
      pushIssue(issues, "$.revision.seq", "invalid_type", "expected a positive integer >= 1");
    }
    if (value.revision.parentDigest !== null) {
      checkDigest(value.revision.parentDigest, "$.revision.parentDigest", issues);
    }
    checkNonEmptyString(value.revision.createdAt, "$.revision.createdAt", issues);
  }
  if (!Array.isArray(value.anchors)) {
    pushIssue(issues, "$.anchors", "invalid_type", "expected an array");
  } else {
    const seenAnchors = /* @__PURE__ */ new Set();
    value.anchors.forEach((anchor, index) => {
      const aPath = `$.anchors[${index}]`;
      if (!isRecord2(anchor)) {
        pushIssue(issues, aPath, "invalid_type", "expected an object");
        return;
      }
      checkClosedKeys(anchor, aPath, ["id", "family", "kind"], ["id", "family", "kind"], issues);
      if (checkNonEmptyString(anchor.id, `${aPath}.id`, issues)) {
        if (seenAnchors.has(anchor.id)) {
          pushIssue(issues, `${aPath}.id`, "duplicate_id", `duplicate anchor id "${anchor.id}" in manifest`);
        } else {
          seenAnchors.add(anchor.id);
        }
      }
      if (typeof anchor.family !== "string" || !ANCHOR_FAMILIES.includes(anchor.family)) {
        pushIssue(issues, `${aPath}.family`, "invalid_enum", `expected one of: ${ANCHOR_FAMILIES.join(" | ")}`);
      }
      checkNonEmptyString(anchor.kind, `${aPath}.kind`, issues);
    });
  }
  if (!Array.isArray(value.derived)) {
    pushIssue(issues, "$.derived", "invalid_type", "expected an array");
  } else {
    value.derived.forEach((entry, index) => {
      const dPath = `$.derived[${index}]`;
      if (!isRecord2(entry)) {
        pushIssue(issues, dPath, "invalid_type", "expected an object");
        return;
      }
      checkClosedKeys(entry, dPath, ["path", "digest", "bytes", "mimeType"], ["path", "digest", "bytes", "mimeType"], issues);
      checkSafePath(entry.path, `${dPath}.path`, issues);
      checkDigest(entry.digest, `${dPath}.digest`, issues);
      checkNonNegInt(entry.bytes, `${dPath}.bytes`, issues);
      checkNonEmptyString(entry.mimeType, `${dPath}.mimeType`, issues);
    });
  }
  if (!Array.isArray(value.retiredRefs)) {
    pushIssue(issues, "$.retiredRefs", "invalid_type", "expected an array");
  } else {
    value.retiredRefs.forEach((ref, index) => {
      checkNonEmptyString(ref, `$.retiredRefs[${index}]`, issues);
    });
  }
  if (!isRecord2(value.generator)) {
    pushIssue(issues, "$.generator", "invalid_type", "expected an object");
  } else {
    checkClosedKeys(value.generator, "$.generator", ["name", "version"], ["name", "version"], issues);
    checkNonEmptyString(value.generator.name, "$.generator.name", issues);
    checkNonEmptyString(value.generator.version, "$.generator.version", issues);
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value };
}

// ../../focus/src/artifact/check.ts
var DISALLOWED_ANCHOR_CHARS_RE = /[\s\u0000-\u001f\u007f-\u009f]/;
function isAnchorableId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= FOCUS_MAX_ANCHOR_LENGTH && !DISALLOWED_ANCHOR_CHARS_RE.test(value);
}
function checkFocusArtifact(input, options = {}) {
  const structural = validateFocusDocument(input, { mode: options.mode });
  if (!structural.ok) return { ok: false, issues: structural.issues };
  const doc = structural.value;
  const issues = [];
  if (!options.skipReadability) {
    issues.push(...validateDecisionDossierReadability(doc, options.readabilityOptions));
  }
  if (!isAnchorableId(doc.ref)) {
    issues.push({
      path: "$.ref",
      code: "focus-anchor-not-anchorable",
      message: `document ref ${JSON.stringify(doc.ref)} must be 1\u2013${FOCUS_MAX_ANCHOR_LENGTH} characters with no whitespace or control characters`
    });
  }
  const maxBindingNameLength = options.maxBindingNameLength ?? FOCUS_DEFAULT_MAX_BINDING_NAME_LENGTH;
  const bindingName = bindingNameForDocumentRef(doc.ref);
  if (bindingName.length > maxBindingNameLength) {
    issues.push({
      path: "$.ref",
      code: "focus-binding-name-too-long",
      message: `bindingName "${bindingName}" has length ${bindingName.length}, exceeding profile limit ${maxBindingNameLength}`
    });
  }
  const anchorsWithPaths = extractDocumentAnchorsWithPaths(doc);
  for (const entry of anchorsWithPaths) {
    if (!isAnchorableId(entry.id)) {
      issues.push({
        path: entry.path,
        code: "focus-anchor-not-anchorable",
        message: `anchor id ${JSON.stringify(entry.id)} must be 1\u2013${FOCUS_MAX_ANCHOR_LENGTH} characters with no whitespace or control characters`
      });
    }
    if (entry.id === doc.ref) {
      issues.push({
        path: entry.path,
        code: "focus-anchor-equals-document-ref",
        message: `node id "${entry.id}" collides with document ref "${doc.ref}", which is reserved for the header anchor`
      });
    }
  }
  const canonical = canonicalJsonString(doc);
  const canonicalBytes = new TextEncoder().encode(canonical);
  const digest = digestBytes(canonicalBytes);
  const maxDocumentBytes = options.maxDocumentBytes === void 0 ? FOCUS_MAX_DOCUMENT_BYTES : options.maxDocumentBytes;
  if (maxDocumentBytes !== null && canonicalBytes.byteLength > maxDocumentBytes) {
    issues.push({
      path: "$",
      code: "focus-document-too-large",
      message: `canonical dossier.json is ${canonicalBytes.byteLength} bytes, exceeding the ${maxDocumentBytes}-byte limit`
    });
  }
  let previousManifest;
  if (options.previousManifest !== void 0) {
    const manifestCheck = validateFocusArtifactManifest(options.previousManifest);
    if (!manifestCheck.ok) {
      for (const issue2 of manifestCheck.issues) {
        const suffix = issue2.path === "$" ? "" : issue2.path.slice(1);
        issues.push({
          path: `$.previousManifest${suffix}`,
          code: issue2.code,
          message: issue2.message
        });
      }
    } else {
      previousManifest = manifestCheck.value;
      const previousById = new Map(previousManifest.anchors.map((a) => [a.id, a]));
      const retiredSet = new Set(previousManifest.retiredRefs);
      for (const entry of anchorsWithPaths) {
        if (retiredSet.has(entry.id)) {
          issues.push({
            path: entry.path,
            code: "focus-anchor-reused",
            message: `retired anchor id "${entry.id}" cannot be reused in a later revision`
          });
          continue;
        }
        const prev = previousById.get(entry.id);
        if (prev !== void 0 && (prev.family !== entry.family || prev.kind !== entry.kind)) {
          issues.push({
            path: entry.path,
            code: "focus-anchor-kind-changed",
            message: `anchor id "${entry.id}" changed from ${prev.family}/${prev.kind} to ${entry.family}/${entry.kind}`
          });
        }
      }
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  const anchors = extractDocumentAnchors(doc);
  const { seq, retiredRefs } = computeNextRevisionAndRetiredRefs(digest, anchors, previousManifest);
  return {
    ok: true,
    document: doc,
    documentType: isReportDocument(doc) ? "report" : "decision",
    schemaId: resolveDocumentSchemaId(doc),
    bindingName,
    documentDigest: digest,
    bytes: canonicalBytes.byteLength,
    canonicalJson: canonical,
    anchors,
    retiredRefs,
    revisionSeq: seq
  };
}
function assertFocusArtifact(input, options = {}) {
  const result = checkFocusArtifact(input, options);
  if (!result.ok) {
    throw new DecisionDossierValidationError(result.issues);
  }
  return result;
}
export {
  DIAGRAM_INTENTS,
  DIAGRAM_INTENT_CONTRACT,
  DIAGRAM_INTENT_NAMESPACE,
  DOSSIER_SCHEMA_ID,
  DOSSIER_SCHEMA_VERSION,
  DOSSIER_V1_1_SCHEMA_ID,
  DOSSIER_V1_2_SCHEMA_ID,
  DOSSIER_V2_1_SCHEMA_ID,
  DOSSIER_V2_2_SCHEMA_ID,
  DOSSIER_V2_SCHEMA_ID,
  DecisionDossierValidationError,
  FOCUS_STATE1_NAMED_PSEUDO_STATE,
  MISSING_ILLUSTRATION_MESSAGE,
  PROSE_LIMITS,
  READABILITY_BUDGETS,
  READABILITY_LIMITS,
  REPORT_SCHEMA_ID,
  REPORT_V1_1_SCHEMA_ID,
  assertDecisionDossierDocument,
  assertDecisionDossierForPresentation,
  assertFocusArtifact,
  assertFocusDocument,
  assertFocusForPresentation,
  checkFocusArtifact,
  fnv1a64Hex,
  hasArchi2Records,
  hasIllustration,
  isValidImageSource,
  validateDecisionDossierDocument,
  validateDecisionDossierForPresentation,
  validateDecisionDossierReadability,
  validateDecisionDossierSemantics,
  validateDecisionDossierStructure,
  validateDiagramIntent,
  validateFocusDocument,
  validateFocusForPresentation,
  validateState1NamedPseudoStates
};
/*! Bundled license information:

@noble/hashes/utils.js:
  (*! noble-hashes - MIT License (c) 2022 Paul Miller (paulmillr.com) *)
*/
