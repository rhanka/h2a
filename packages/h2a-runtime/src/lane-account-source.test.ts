import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LaneAccountSourceError,
  PROVIDER_ACCOUNT_SPECS,
  laneKeyringConfig,
  resolveLaneAccountFromKeyring,
  validateLaneAccountSource,
  type LaneKeyringFacade,
} from "../dist/lane-account-source.js";

// Fictitious credentials only: none of these values is a real token.
const ACCESS_TOKEN = "fixture-lane-access-token-0001";
const REFRESH_TOKEN = "fixture-lane-refresh-token-0002";
const SECRETS = [ACCESS_TOKEN, REFRESH_TOKEN];

const PAIRS = {
  vibe: ["mistral-vibe", "mistral"],
  claude: ["claude-code", "anthropic"],
  codex: ["codex", "openai"],
  muse: ["muse", "muse"],
  agy: ["cloud-code", "gemini"],
} as const;

type Account = { accountId: string; accountLabel?: string; providerId: string; status: string };

beforeEach(() => {
  // Owner scope and keyring dir must come from the effective config env, never process.env.
  vi.stubEnv("H2A_LLM_MESH_OWNER_SCOPE", "cli:process-env-owner");
  vi.stubEnv("SENTROPIC_LLM_MESH_KEYRING_DIR", "/fixture/process-env-keyring");
});
afterEach(() => { vi.unstubAllEnvs(); });

const CONFIG_ENV = { H2A_LLM_MESH_OWNER_SCOPE: "cli:fixture-owner", HOME: "/fixture/home" };

function fakeFacade(accounts: Account[], options: {
  listError?: unknown; acquireError?: unknown; token?: string; deliveredId?: string;
} = {}) {
  const calls = { owners: [] as string[], acquired: [] as Record<string, unknown>[], released: 0, outcomes: 0 };
  const facade: LaneKeyringFacade = {
    async listAccounts(input) {
      calls.owners.push(input.ownerScope);
      if (options.listError) throw options.listError;
      return accounts;
    },
    async acquire(input) {
      calls.acquired.push({ ...input });
      if (options.acquireError) throw options.acquireError;
      return {
        material: {
          accessToken: options.token ?? ACCESS_TOKEN, refreshToken: REFRESH_TOKEN,
          accountId: options.deliveredId ?? input.accountId, accountLabel: "Fixture label",
          expiresAt: "2099-01-01T00:00:00.000Z", metadata: { plan: "fixture" },
        },
        recordOutcome: async () => { calls.outcomes += 1; },
      } as never;
    },
    async release() { calls.released += 1; },
  };
  return { facade, calls };
}

async function refusal(promise: Promise<unknown>): Promise<LaneAccountSourceError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(LaneAccountSourceError);
  for (const secret of SECRETS) expect((error as Error).message).not.toContain(secret);
  return error as LaneAccountSourceError;
}

function acquireError(code: string) {
  return Object.assign(new Error(`acquire refused ${ACCESS_TOKEN}`), { name: "AccountTransportAcquireError", code });
}

describe("lane account source", () => {
  it("resolves enrolled accounts across vibe, claude, codex, muse, and agy by id or unique label, strips refreshToken, and releases without recording an outcome", async () => {
    expect(Object.keys(PROVIDER_ACCOUNT_SPECS).sort()).toEqual(["agy", "claude", "codex", "muse", "vibe"]);
    for (const [profile, [transport, target]] of Object.entries(PAIRS)) {
      const spec = PROVIDER_ACCOUNT_SPECS[profile as keyof typeof PAIRS];
      expect(spec).toMatchObject({ transportProviderId: transport, targetProviderId: target, liveVerified: false });
      expect(spec.probeGate).toMatch(/^P-/);
      const enrolled: Account = { accountId: `acct_${profile}_a`, accountLabel: `${profile} (fixture)`, providerId: transport, status: "active" };
      const decoy: Account = { accountId: "acct_decoy", accountLabel: enrolled.accountLabel, providerId: "other-provider", status: "active" };
      for (const selector of [enrolled.accountId, enrolled.accountLabel!]) {
        const { facade, calls } = fakeFacade([decoy, enrolled]);
        const resolved = await resolveLaneAccountFromKeyring(profile, { kind: "keyring", account: selector },
          { configEnv: CONFIG_ENV, laneId: "lane-a", facade });
        expect(resolved.material).toEqual({ accessToken: ACCESS_TOKEN, accountId: enrolled.accountId,
          accountLabel: "Fixture label", expiresAt: "2099-01-01T00:00:00.000Z", metadata: { plan: "fixture" } });
        expect(resolved.material).not.toHaveProperty("refreshToken");
        expect(resolved.record).toEqual({ kind: "keyring", providerId: transport, accountId: enrolled.accountId, accountLabel: enrolled.accountLabel });
        expect(JSON.stringify(resolved.record)).not.toContain(ACCESS_TOKEN);
        expect(calls.owners).toEqual(["cli:fixture-owner"]);
        expect(calls.acquired).toEqual([{ accountId: enrolled.accountId, ownerScopeRef: "cli:fixture-owner",
          targetProviderId: target, transportProviderId: transport, requestId: `lane:${profile}:lane-a` }]);
        expect(calls.released).toBe(1);
        expect(calls.outcomes).toBe(0);
      }
    }
    expect(laneKeyringConfig(CONFIG_ENV)).toEqual({ ownerScope: "cli:fixture-owner", keyringDir: join("/fixture/home", ".sentropic", "llm-mesh-keyring") });
    expect(laneKeyringConfig({ SENTROPIC_LLM_MESH_KEYRING_DIR: "/fixture/config-keyring", H2A_LLM_MESH_OWNER_SCOPE: "cli:x" }))
      .toEqual({ ownerScope: "cli:x", keyringDir: "/fixture/config-keyring" });
    expect(laneKeyringConfig({}).ownerScope).not.toBe("cli:process-env-owner");
    expect(laneKeyringConfig({}).keyringDir).not.toBe("/fixture/process-env-keyring");
  });

  it("fails closed with typed LaneAccountSourceError reasons for invalid, missing, ambiguous, locked, unreadable, expired (no_active_account / access-unavailable), account-removed, and scope-mismatch on llm-mesh@0.38.18 without leaking fictitious tokens", async () => {
    const vibe: Account = { accountId: "acct_vibe_a", accountLabel: "Mistral Vibe (fixture)", providerId: "mistral-vibe", status: "active" };
    const run = (facade: LaneKeyringFacade, account = vibe.accountId, profile = "vibe") =>
      resolveLaneAccountFromKeyring(profile, { kind: "keyring", account }, { configEnv: CONFIG_ENV, laneId: "lane-b", facade });

    const invalid: unknown[] = [undefined, null, "acct", [], { kind: "keyring" }, { kind: "keyring", account: "  " },
      { kind: "keyring", account: "a\nb" }, { kind: "keyring", account: "x".repeat(129) },
      { kind: "keyring", account: "a", extra: 1 }, { kind: "file", path: "/fixture/key.env" }, Object.create({ kind: "keyring", account: "a" })];
    for (const value of invalid) {
      expect(() => validateLaneAccountSource(value)).toThrow(LaneAccountSourceError);
      try { validateLaneAccountSource(value); } catch (error) { expect((error as LaneAccountSourceError).reason).toBe("account-source-invalid"); }
    }
    expect(validateLaneAccountSource({ kind: "keyring", account: "Mistral Vibe (abc)" })).toEqual({ kind: "keyring", account: "Mistral Vibe (abc)" });
    expect((await refusal(resolveLaneAccountFromKeyring("vibe", { kind: "file" } as never, { configEnv: CONFIG_ENV, laneId: "l", facade: fakeFacade([vibe]).facade }))).reason).toBe("account-source-invalid");
    expect((await refusal(run(fakeFacade([vibe]).facade, vibe.accountId, "unknown-profile"))).reason).toBe("account-source-invalid");

    expect((await refusal(run(fakeFacade([]).facade))).reason).toBe("account-source-missing");
    expect((await refusal(run(fakeFacade([{ ...vibe, providerId: "codex" }]).facade))).reason).toBe("account-source-missing");
    expect((await refusal(run(fakeFacade([vibe, { ...vibe, accountId: "acct_vibe_b" }]).facade, vibe.accountLabel))).reason).toBe("account-source-ambiguous");
    for (const status of ["reauth_required", "expired", "revoked", "disabled"]) {
      const { facade, calls } = fakeFacade([{ ...vibe, status }]);
      expect((await refusal(run(facade))).reason).toBe("account-source-expired");
      expect(calls.acquired).toHaveLength(0);
    }

    const locked = Object.assign(new Error(`GCM auth failure ${ACCESS_TOKEN}`), { code: "EACCES" });
    expect((await refusal(run(fakeFacade([], { listError: locked }).facade))).reason).toBe("account-source-locked");
    const timeout = new Error(`keyring lock acquisition timed out ${ACCESS_TOKEN}`);
    expect((await refusal(run(fakeFacade([], { listError: timeout }).facade))).reason).toBe("account-source-unreadable");

    const acquireCases: [string, string][] = [["no_account", "account-source-missing"], ["account-removed", "account-source-removed"],
      ["scope-mismatch", "account-source-scope-mismatch"], ["access-unavailable", "account-source-expired"], ["no_active_account", "account-source-expired"]];
    for (const [code, reason] of acquireCases) {
      const { facade, calls } = fakeFacade([vibe], { acquireError: acquireError(code) });
      expect((await refusal(run(facade))).reason).toBe(reason);
      expect(calls.outcomes).toBe(0);
    }

    for (const token of ["", "   ", `${ACCESS_TOKEN}\n`, `${ACCESS_TOKEN}\0x`, `${ACCESS_TOKEN}\rx`]) {
      const { facade, calls } = fakeFacade([vibe], { token });
      expect((await refusal(run(facade))).reason).toBe("account-source-malformed");
      expect(calls.released).toBe(1);
    }
    const swapped = fakeFacade([vibe], { deliveredId: "acct_other" });
    expect((await refusal(run(swapped.facade))).reason).toBe("account-source-missing");
    expect(swapped.calls.released).toBe(1);
    expect(swapped.calls.outcomes).toBe(0);
  });
});
