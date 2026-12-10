import type { FocusDocument } from "../model.js";
import { type ProseLengthOptions, type ValidationModeOptions } from "../validation/index.js";
/** Validate before hooks, then keep each question and its choices together. */
export declare const preparePresentation: (value: FocusDocument, proseLimits?: ProseLengthOptions, options?: ValidationModeOptions) => FocusDocument;
