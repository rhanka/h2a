import { claudeReader } from "./claude.js";
import { codexReader } from "./codex.js";
import { museReader } from "./muse.js";
import type { TranscriptReader } from "./turns.js";

export * from "./port.js";
export * from "./turns.js";

/** One reader per provider. A provider without a reader keeps its legacy text lines. */
export const TRANSCRIPT_READERS: Readonly<Record<string, TranscriptReader>> = {
  claude: claudeReader,
  codex: codexReader,
  muse: museReader,
};
