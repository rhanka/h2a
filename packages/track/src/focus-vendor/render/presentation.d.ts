import type { FocusDocument } from "../model.js";
import { type ProseLengthOptions, type ValidationModeOptions } from "../validation/index.js";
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
export declare const preparePresentation: (value: FocusDocument, proseLimits?: ProseLengthOptions, options?: ValidationModeOptions) => FocusDocument;
