import type { FocusDocument, FocusNode } from "../model.js";
import { assertFocusForPresentation, type ProseLengthOptions, type ValidationModeOptions } from "../validation/index.js";

/** Validate before hooks, then keep each question and its choices together. */
export const preparePresentation = (
  value: FocusDocument,
  proseLimits?: ProseLengthOptions,
  options?: ValidationModeOptions,
): FocusDocument => {
  const doc = assertFocusForPresentation(value, { proseLimits, mode: options?.mode });
  const optionSets = doc.sections.filter((section) => section.kind === "optionSet");
  const sections = doc.sections.flatMap<FocusNode>((section) => {
    if (section.kind === "optionSet") return [];
    if (section.kind !== "question") return [section];
    const linked = optionSets.filter((set) => set.questionId === section.id);
    const recommended = linked.flatMap((set) => set.options)
      .find((option) => option.id === section.recommendedOptionId)!;
    const answer = section.recommendedAnswer!.trim();
    const label = recommended.label.trim();
    const alreadyNamed = answer.toLowerCase().startsWith(label.toLowerCase())
      && /^(?:$|[\s,:;.!?—–-])/.test(answer.slice(label.length));
    return [
      { ...section, recommendedAnswer: alreadyNamed ? answer : `${label} — ${answer}` },
      ...linked,
    ];
  });
  return { ...doc, sections };
};
