import { type DecisionDossierDocument } from './model.js';
export { FOCUS_COMPOSITION_PIN } from './composition.generated.js';
type Run = {
    kind: 'plain' | 'strong' | 'emphasis';
    text: string;
} | {
    kind: 'link';
    text: string;
    href: string;
};
type Content = {
    kind: 'heading';
    text: string;
} | {
    kind: 'paragraph';
    runs: Run[];
} | {
    kind: 'list';
    items: string[];
} | {
    kind: 'table';
    columns: readonly string[];
    rows: readonly (readonly string[])[];
} | {
    kind: 'diagram';
    frame: string;
} | {
    kind: 'references';
    citationRefs: readonly string[];
};
type Page = {
    id: string;
    role: 'title' | 'stakes' | 'question' | 'diagram' | 'outcome' | 'trace' | 'references';
    blocks: (Content & {
        sectionId: string;
        splitPoints?: number[];
    })[];
};
export type Composition = {
    pages: Page[];
};
export declare const validateComposition: (value: unknown) => value is Composition;
export declare function composeDecisionDossier(doc: DecisionDossierDocument, frame?: string): Composition;
