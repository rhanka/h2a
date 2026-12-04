// Wire declarations and conformance fixture from sentropic 12ccc628d552d25c74b90fe61355f2db2cbeb194.
import { createHash } from "node:crypto";

export const sessionTurnPaths = {
  submit: "/session/turn/v1/submit",
  stream: "/session/turn/v1/stream",
  cancel: "/session/turn/v1/cancel",
} as const;

export interface SessionTurnAddress {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly generationId: string;
  readonly turnId: string;
}

export type SessionTurnSubmit = SessionTurnAddress & { readonly task: string; readonly payloadDigest: string };
export type SessionTurnResume = SessionTurnAddress & { readonly afterSequence: number };
export type SessionTurnReceipt = { readonly turnId: string; readonly streamRef: string };
export type SessionTurnTerminal = "final" | "cancelled" | "exhausted" | "failed";

export interface SessionTurnMeter {
  readonly elapsedMs: number;
  readonly contextTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedSpendMicros: number;
  readonly remainingBudgetMicros: number;
}

export type SessionTurnEvent = {
  readonly turnId: string;
  readonly sequence: number;
  readonly meter: SessionTurnMeter;
} & ({ readonly type: "output"; readonly data: unknown } |
     { readonly type: "terminal"; readonly reason: SessionTurnTerminal });

export const sessionTurnPayloadDigest = (task: string): string =>
  createHash("sha256").update(task, "utf8").digest("hex");
