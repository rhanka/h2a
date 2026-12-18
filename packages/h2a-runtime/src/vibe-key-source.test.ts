import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveVibeKey, validateVibeKeySource, VibeKeySourceError, type VibeKeyringFacade } from "../dist/vibe-key-source.js";

// Fictitious credentials only: none of these values is a real key.
const KEYRING_TOKEN = "fixture-keyring-token-0001";
const AMBIENT_KEY = "fixture-ambient-env-key-0002";
const FILE_KEY = "fixture-file-key-0003";
const SECRETS = [KEYRING_TOKEN, AMBIENT_KEY, FILE_KEY];

type Account = { accountId: string; accountLabel?: string; providerId: string; status: string };
const VIBE: Account = { accountId: "acct_vibe_fixture_a", accountLabel: "Mistral Vibe (acct_vibe_fixtu)", providerId: "mistral-vibe", status: "active" };

let root: string;
let envFile: string;
beforeEach(() => {
  const tmp = join(fileURLToPath(new URL("../../..", import.meta.url)), "tmp");
  mkdirSync(tmp, { recursive: true });
  root = mkdtempSync(join(tmp, "vibe-key-source-"));
  envFile = join(root, "ambient.env");
  writeFileSync(envFile, `MISTRAL_API_KEY=${AMBIENT_KEY}-from-file\n`, { mode: 0o600 });
  // The owner scope must come from the effective config env, never process.env.
  vi.stubEnv("H2A_LLM_MESH_OWNER_SCOPE", "cli:process-env-owner");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function fakeFacade(accounts: Account[], options: { listError?: unknown; acquireError?: unknown; token?: string; deliveredId?: string } = {}) {
  const calls = { owners: [] as string[], acquired: [] as Record<string, unknown>[], released: 0, outcomes: 0 };
  const facade: VibeKeyringFacade = {
    async listAccounts(input) {
      calls.owners.push(input.ownerScope);
      if (options.listError) throw options.listError;
      return accounts;
    },
    async acquire(input) {
      calls.acquired.push({ ...input });
      if (options.acquireError) throw options.acquireError;
      return {
        material: { accessToken: options.token ?? KEYRING_TOKEN, accountId: options.deliveredId ?? input.accountId },
        recordOutcome: async () => { calls.outcomes += 1; },
      } as never;
    },
    async release() { calls.released += 1; },
  };
  return { facade, calls };
}

function env(extra: NodeJS.ProcessEnv = {}) {
  return {
    launchEnv: { MISTRAL_API_KEY: AMBIENT_KEY },
    configEnv: { H2A_VIBE_ENV_FILE: envFile, H2A_LLM_MESH_OWNER_SCOPE: "cli:fixture-owner", ...extra },
  };
}

async function refusal(promise: Promise<unknown>): Promise<VibeKeySourceError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VibeKeySourceError);
  const message = (error as Error).message;
  for (const secret of SECRETS) expect(message).not.toContain(secret);
  return error as VibeKeySourceError;
}

function acquireError(code: string, message: string) {
  return Object.assign(new Error(`${message} ${KEYRING_TOKEN}`), { name: "AccountTransportAcquireError", code });
}

describe("vibe key source", () => {
  it("resolves a mistral-vibe account from keyring by id or unique label, ignores ambient env/file, and releases the acquisition without recording an outcome", async () => {
    const other: Account = { accountId: "acct_other", accountLabel: VIBE.accountLabel, providerId: "codex", status: "active" };
    for (const account of [VIBE.accountId, VIBE.accountLabel!]) {
      const { facade, calls } = fakeFacade([other, VIBE]);
      const resolved = await resolveVibeKey({ kind: "keyring", account }, { ...env(), facade, requestId: "vibe-headless:lane-a" });
      expect(resolved.apiKey).toBe(KEYRING_TOKEN);
      expect(resolved.record).toEqual({ kind: "keyring", accountId: VIBE.accountId, accountLabel: VIBE.accountLabel });
      expect(JSON.stringify(resolved.record)).not.toContain(KEYRING_TOKEN);
      expect(calls.owners).toEqual(["cli:fixture-owner"]);
      expect(calls.acquired).toEqual([{ accountId: VIBE.accountId, ownerScopeRef: "cli:fixture-owner",
        targetProviderId: "mistral", transportProviderId: "mistral-vibe", requestId: "vibe-headless:lane-a" }]);
      expect(calls.released).toBe(1);
      expect(calls.outcomes).toBe(0);
    }
  });

  it("fails closed with typed VibeKeySourceError reasons for missing, ambiguous, locked, removed, expired, and scope-mismatch keyring states without echoing secrets", async () => {
    const keyring = (account: string) => ({ kind: "keyring", account }) as const;
    const cases: [Account[], Parameters<typeof fakeFacade>[1], string, string, boolean][] = [
      [[{ ...VIBE, providerId: "codex" }], {}, VIBE.accountId, "key-source-missing", false],
      [[VIBE, { ...VIBE, accountId: "acct_vibe_fixture_b" }], {}, VIBE.accountLabel!, "key-source-ambiguous", false],
      [[VIBE], { listError: Object.assign(new Error(`insecure ${KEYRING_TOKEN}`), { name: "KeyringInsecurePermissionsError" }) }, VIBE.accountId, "key-source-locked", false],
      [[VIBE], { listError: new Error("Encrypted keyring lock acquisition timed out") }, VIBE.accountId, "key-source-unreadable", false],
      [[{ ...VIBE, status: "reauth_required" }], {}, VIBE.accountId, "key-source-expired", false],
      [[VIBE], { acquireError: acquireError("no_account", "none") }, VIBE.accountId, "key-source-missing", false],
      [[VIBE], { acquireError: acquireError("account-removed", "removed") }, VIBE.accountId, "key-source-removed", false],
      [[VIBE], { acquireError: acquireError("scope-mismatch", "scope") }, VIBE.accountId, "key-source-scope-mismatch", false],
      [[VIBE], { acquireError: acquireError("access-unavailable", "refresh") }, VIBE.accountId, "key-source-expired", false],
      // @sentropic/cluster-mesh 0.26.0 collapses removal and scope refusals into no_active_account.
      [[VIBE], { acquireError: acquireError("no_active_account", "removed") }, VIBE.accountId, "key-source-expired", false],
      [[VIBE], { token: `${KEYRING_TOKEN}\n` + "x".repeat(4) + "\0" }, VIBE.accountId, "key-source-malformed", true],
      [[VIBE], { token: "  " }, VIBE.accountId, "key-source-malformed", true],
      [[VIBE], { deliveredId: "acct_vibe_fallback" }, VIBE.accountId, "key-source-missing", true],
    ];
    for (const [accounts, options, account, reason, acquired] of cases) {
      const { facade, calls } = fakeFacade(accounts, options);
      const error = await refusal(resolveVibeKey(keyring(account), { ...env(), facade }));
      expect(error.reason, reason).toBe(reason);
      expect(calls.released, reason).toBe(acquired ? 1 : 0);
      expect(calls.outcomes).toBe(0);
    }
  });

  it("reads the default keyring from the effective config env keyring dir, not process.env", async () => {
    const keyringDir = join(root, "keyring");
    mkdirSync(keyringDir, { recursive: true, mode: 0o700 });
    vi.stubEnv("SENTROPIC_LLM_MESH_KEYRING_DIR", join(root, "process-env-keyring-never-used"));
    const error = await refusal(resolveVibeKey({ kind: "keyring", account: VIBE.accountId },
      env({ SENTROPIC_LLM_MESH_KEYRING_DIR: keyringDir, HOME: root })));
    expect(error.reason).toBe("key-source-missing");
  });

  it("resolves an explicit file key source without falling back to launch env or H2A_VIBE_ENV_FILE when absent or malformed", async () => {
    const keyFile = join(root, "lane.env");
    writeFileSync(keyFile, `# lane key\nMISTRAL_API_KEY="${FILE_KEY}"\n`, { mode: 0o600 });
    expect(await resolveVibeKey({ kind: "file", path: keyFile }, env())).toEqual({ apiKey: FILE_KEY, record: { kind: "file", path: keyFile } });

    expect((await refusal(resolveVibeKey({ kind: "file", path: join(root, "absent.env") }, env()))).reason).toBe("key-source-missing");
    writeFileSync(join(root, "empty.env"), "OTHER=1\n");
    expect((await refusal(resolveVibeKey({ kind: "file", path: join(root, "empty.env") }, env()))).reason).toBe("key-source-missing");
    writeFileSync(join(root, "broken.env"), `MISTRAL_API_KEY="${FILE_KEY}\n`);
    expect((await refusal(resolveVibeKey({ kind: "file", path: join(root, "broken.env") }, env()))).reason).toBe("key-source-malformed");
    expect((await refusal(resolveVibeKey({ kind: "file", path: root }, env()))).reason).toBe("key-source-unreadable");
    expect((await refusal(resolveVibeKey({ kind: "file", path: "relative/lane.env" }, env()))).reason).toBe("key-source-invalid");
  });

  it("keeps the omitted-source default: launch env, then H2A_VIBE_ENV_FILE, else missing", async () => {
    expect(await resolveVibeKey(undefined, env())).toEqual({ apiKey: AMBIENT_KEY, record: { kind: "env" } });
    expect(await resolveVibeKey(undefined, { ...env(), launchEnv: {} }))
      .toEqual({ apiKey: `${AMBIENT_KEY}-from-file`, record: { kind: "env-file", path: envFile } });
    expect((await refusal(resolveVibeKey(undefined, { launchEnv: {}, configEnv: {} }))).reason).toBe("key-source-missing");
  });

  it("validates the strict per-lane key source shape", () => {
    expect(validateVibeKeySource({ kind: "keyring", account: "Mistral Vibe (acct_1)" })).toEqual({ kind: "keyring", account: "Mistral Vibe (acct_1)" });
    expect(validateVibeKeySource({ kind: "file", path: "/fixture/lane.env" })).toEqual({ kind: "file", path: "/fixture/lane.env" });
    const invalid: unknown[] = [null, [], "keyring", { kind: "keyring" }, { kind: "keyring", account: "  " },
      { kind: "keyring", account: "a".repeat(129) }, { kind: "keyring", account: "acct\u0007" },
      { kind: "keyring", account: "acct", extra: 1 }, { kind: "file", path: "" }, { kind: "file", path: "rel.env" },
      { kind: "file", path: "/fixture/a\nb" }, { kind: "file", path: "/fixture/a", account: "x" }, { kind: "env" },
      Object.create({ kind: "file", path: "/fixture/lane.env" })];
    for (const value of invalid) {
      expect(() => validateVibeKeySource(value), JSON.stringify(value)).toThrow(VibeKeySourceError);
    }
  });
});
