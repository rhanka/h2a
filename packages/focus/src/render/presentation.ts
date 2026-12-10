import type { FocusDocument, FocusNode } from "../model.js";
import { assertFocusForPresentation, type ProseLengthOptions, type ValidationModeOptions } from "../validation/index.js";

/** Host-owned dossier labels, replacing each renderer's owner-request heading default. */
export interface FocusDossierLabels {
  /**
   * Heading of the owner-request block. The same text is the visible heading and what
   * assistive technology reads, so no CSS override is needed to rename it. The portable
   * dossier defaults to « Ta demande »; the static renderers keep their own default.
   */
  readonly requestHeading?: string;
}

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
