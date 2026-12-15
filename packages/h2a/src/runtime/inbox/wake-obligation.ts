import { isH2AEnvelope } from "../../envelope.js";
import type { H2AEnvelope } from "../../types.js";

export interface InboxEntry {
  readonly id: string;
  readonly envelope: H2AEnvelope;
  readonly wake?: "pending";
}

export function decodeInboxEntry(value: unknown): InboxEntry | undefined {
  if (isH2AEnvelope(value)) return { id: value.id, envelope: value };
  if (typeof value !== "object" || value === null) return;
  const { envelope, wake } = value as Partial<InboxEntry>;
  if (wake === "pending" && isH2AEnvelope(envelope)) {
    return { id: envelope.id, envelope, wake };
  }
}
