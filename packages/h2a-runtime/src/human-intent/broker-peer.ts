import type {
  HumanIntentBrokerRefusalReason,
  HumanIntentBrokerRequest,
  HumanIntentBrokerResponse,
} from "./broker-protocol.js";

export const HUMAN_INTENT_SUPPORTED_PLATFORM = "linux" as const;
export const HUMAN_INTENT_DEFAULT_MAX_ANCESTRY_DEPTH = 64 as const;
export const HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES = 65_536 as const;
export const HUMAN_INTENT_MANAGED_ROLES = ["none", "child", "background"] as const;

export type HumanIntentManagedRole = (typeof HUMAN_INTENT_MANAGED_ROLES)[number];
export type HumanIntentPeerCredentials = { readonly pid: number; readonly uid: number; readonly gid: number };
export type HumanIntentProcessInfo = {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly gid: number;
  readonly startTimeTicks: number;
  readonly executablePath: string;
  readonly cgroupPath: string;
  readonly hasControllingTty: boolean;
  readonly managedRole: HumanIntentManagedRole;
};
export type HumanIntentProcessReader = (pid: number) => HumanIntentProcessInfo | null | undefined;
export type HumanIntentPeerPolicy = {
  readonly platform: string;
  readonly brokerIsolated: boolean;
  readonly brokerUid: number;
  readonly allowedOwnerUid: number;
  readonly allowedOwnerGid: number | null;
  readonly allowedExecutables: readonly string[];
  readonly childCgroupPrefixes: readonly string[];
  readonly backgroundCgroupPrefixes: readonly string[];
  readonly maxAncestryDepth: number;
  readonly maxFrameBytes: number;
};
export type HumanIntentServerPeerPolicy = {
  readonly platform: string;
  readonly brokerIsolated: boolean;
  readonly clientUid: number;
  readonly expectedBrokerUid: number;
  readonly expectedBrokerGid: number | null;
  readonly allowedBrokerExecutables: readonly string[];
  readonly maxFrameBytes: number;
};
export type HumanIntentVerifiedPeer = {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
  readonly startTimeTicks: number;
  readonly executablePath: string;
  readonly cgroupPath: string;
  readonly ancestryPids: readonly number[];
};
export type HumanIntentPeerVerificationResult =
  | {
    readonly ok: true;
    readonly peer: HumanIntentVerifiedPeer;
    readonly provenanceChild: false;
    readonly provenanceBackground: false;
  }
  | {
    readonly ok: false;
    readonly reason: HumanIntentBrokerRefusalReason;
    readonly provenanceChild: boolean;
    readonly provenanceBackground: boolean;
  };
export type HumanIntentServerPeerVerificationResult =
  | {
    readonly ok: true;
    readonly peer: {
      readonly pid: number;
      readonly uid: number;
      readonly gid: number;
      readonly startTimeTicks: number;
      readonly executablePath: string;
    };
  }
  | { readonly ok: false; readonly reason: HumanIntentBrokerRefusalReason };
export type HumanIntentBrokerPeerChannel = {
  readonly peerCredentials: unknown;
  readonly readProcess: HumanIntentProcessReader;
};
export type HumanIntentClientPeerChannel = {
  readonly peerCredentials: unknown;
  readonly readProcess: HumanIntentProcessReader;
  readonly exchange: (requestFrame: string) => Promise<string> | string;
};
export type HumanIntentVerifiedRequestHandler = (
  request: HumanIntentBrokerRequest,
  peer: HumanIntentVerifiedPeer,
) => Promise<HumanIntentBrokerResponse> | HumanIntentBrokerResponse;
export type HumanIntentHandledPeerResult = {
  readonly response: HumanIntentBrokerResponse;
  readonly frame: string;
  readonly peer: HumanIntentVerifiedPeer | null;
};
export type HumanIntentFrameDecodeResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "malformed_message" };

const notImplemented = (name: string): never => {
  throw new Error(`${name}: not implemented`);
};
export function encodeBrokerFrame(_json: string, _maxBytes?: number): string {
  return notImplemented("encodeBrokerFrame");
}
export function decodeBrokerFrame(_frame: unknown, _maxBytes?: number): HumanIntentFrameDecodeResult {
  return notImplemented("decodeBrokerFrame");
}
export function verifyBrokerPeer(
  _credentials: unknown,
  _readProcess: unknown,
  _policy: unknown,
): HumanIntentPeerVerificationResult {
  return notImplemented("verifyBrokerPeer");
}
export function verifyBrokerServerPeer(
  _credentials: unknown,
  _readProcess: unknown,
  _policy: unknown,
): HumanIntentServerPeerVerificationResult {
  return notImplemented("verifyBrokerServerPeer");
}
export async function handleBrokerPeerRequest(
  _rawFrame: unknown,
  _channel: unknown,
  _policy: unknown,
  _onVerifiedRequest: unknown,
): Promise<HumanIntentHandledPeerResult> {
  return notImplemented("handleBrokerPeerRequest");
}
export async function sendBrokerPeerRequest(
  _requestInput: unknown,
  _channel: unknown,
  _policy: unknown,
): Promise<HumanIntentBrokerResponse> {
  return notImplemented("sendBrokerPeerRequest");
}
