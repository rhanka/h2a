import type { FocusDocument } from "../model.js";
import { type ProseLengthOptions } from "../validation/index.js";
/** Validate before hooks, then keep each question and its choices together. */
export declare const preparePresentation: (value: FocusDocument, proseLimits?: ProseLengthOptions) => FocusDocument;
