import type { TranscriptTurnV1 } from "./turns.js";

/**
 * `TranscriptPort`, member `SourcePorts.transcripts` of the pane library.
 * `locate` tells whether a conversation can be read and why not; `read`
 * returns its neutral turns. Types only: a node locator implements them.
 */
export type TranscriptHandleV1 = Readonly<{ id: string; provider: string }>;
export type TranscriptUnavailable = Readonly<{ unavailable: string }>;
export type TranscriptPageV1 = Readonly<{
  /** The retained turns, oldest first; empty when `cursor` did not move. */
  turns: readonly TranscriptTurnV1[];
  /** Activity evidence read from the same tail; none is emitted yet. */
  evidence: readonly [];
  cursor: number;
}>;
export type TranscriptPort<Ref> = Readonly<{
  locate(ref: Ref): TranscriptHandleV1 | TranscriptUnavailable;
  read(handle: TranscriptHandleV1, cursor?: number): TranscriptPageV1 | TranscriptUnavailable;
  close(handle: TranscriptHandleV1): void;
}>;
