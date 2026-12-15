export interface WakeRequest {
  readonly recipient: string;
  readonly envelopeId: string;
}

export interface WakePort {
  /** An attempt supplies no agent-facing receipt. */
  attempt(request: WakeRequest): void;
}
