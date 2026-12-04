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
export type SessionTurnReceipt = { readonly turnId: string; readonly streamRef: string };
export const sessionTurnPayloadDigest = (task: string): string =>
  createHash("sha256").update(task, "utf8").digest("hex");
