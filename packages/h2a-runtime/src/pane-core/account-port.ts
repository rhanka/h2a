/**
 * `AccountPort` (`SourcePorts.accounts`): the account probes behind one port, and the account rows the fleet-status contract
 * carries. Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the host collects the evidence.
 */
import { reduceAccount, type AccountObservationV1, type AccountSettings, type AccountStateV1 } from "./account.js";
import { agyAccountObservations } from "./account-agy.js";
import { bindAccountKeys, UNKNOWN_ACCOUNT_KEY, withReserveSeats, type SeatBindingV1, type SeatReserveV1 } from "./account-binding.js";
import { claudeAccountObservations } from "./account-claude.js";
import { codexAccountObservations } from "./account-codex.js";
import { gatewayLedgerObservations, meshAccountObservations, type GatewayLedgerEntryV1, type MeshAccountV1 } from "./account-mesh.js";
import { ptyLimitReading } from "./account-pty.js";

export type AccountPort = Readonly<{ observe: (now: number) => readonly AccountObservationV1[] }>;
/** Evidence a host hands the port. `ref` is the path or endpoint it was read from; `observed` carries observations already made (the station file, agy's quota file). */
export type AccountEvidenceV1 = Readonly<
  | { kind: "codex-rollout"; ref: string; text: string } | { kind: "claude-transcript"; ref: string; text: string }
  | { kind: "agy-output"; ref: string; text: string; producedAt: number }
  | { kind: "pty-screen"; ref: string; text: string; producedAt: number; onLimitTail?: (tail: string) => void }
  | { kind: "llm-mesh"; ref: string; accounts: readonly MeshAccountV1[] }
  | { kind: "gateway-ledger"; ref: string; entries: readonly GatewayLedgerEntryV1[] }
  | { kind: "observed"; observations: readonly AccountObservationV1[] }>;

export function probeAccountEvidence(evidence: AccountEvidenceV1, now: number): readonly AccountObservationV1[] {
  if (evidence.kind === "codex-rollout" || evidence.kind === "claude-transcript") return (evidence.kind === "codex-rollout" ? codexAccountObservations : claudeAccountObservations)(evidence.text, evidence.ref);
  if (evidence.kind === "agy-output") return agyAccountObservations(evidence.text, evidence.producedAt, evidence.ref);
  if (evidence.kind === "llm-mesh") return meshAccountObservations(evidence.accounts, now, evidence.ref);
  if (evidence.kind === "gateway-ledger") return gatewayLedgerObservations(evidence.entries, evidence.ref);
  if (evidence.kind === "observed") return evidence.observations;
  const reading = ptyLimitReading(evidence.text, evidence.producedAt, evidence.ref);
  if (reading) evidence.onLimitTail?.(reading.tail);
  return reading ? [reading.observation] : [];
}

/** Every probe behind one port: the host collects evidence, the port emits observations bound to their account. */
export function accountPortOf(collect: (now: number) => readonly AccountEvidenceV1[], seats: readonly SeatBindingV1[] = []): AccountPort {
  return { observe: (now) => bindAccountKeys(collect(now).flatMap((evidence) => probeAccountEvidence(evidence, now)), seats) };
}

/** One row per account an observation names, sorted by key. An observation on `unknown` names no account and forms no row. */
export type AccountRowOptions = Readonly<{ seats?: readonly SeatBindingV1[]; reserve?: SeatReserveV1; settings?: AccountSettings }>;
export function accountRows(observations: readonly AccountObservationV1[], now: number, options: AccountRowOptions = {}): AccountStateV1[] {
  const keys = [...new Set(observations.map((observed) => observed.key))].filter((key) => key !== UNKNOWN_ACCOUNT_KEY).sort();
  return keys.map((key) => reduceAccount(key, observations, now, options.settings)).map((row) => (options.reserve ? withReserveSeats(row, observations, options.seats ?? [], options.reserve) : row));
}
