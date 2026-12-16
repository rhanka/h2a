// Fictitious h2a store, issuer and sessions shared by the MEM-C2 tests.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEnvelope, createLocalStore, createMcpServer, signEnvelope } from "../../dist/index.js";
import { startFakeMemoryService } from "./fake-memory-service.mjs";

export const ISSUER = "principal:demo-owner";
export const NEGOTIATION = "negotiation-demo";
export const WORKSPACE = "workspace-demo";
export const CAPTURE_RIGHTS = ["memory:capture", "memory:context:assemble"];

export const keyPair = () => generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

export function register(store, instance, roles, publicKey) {
  store.registerInstance({ id: instance, instance, roles, scopes: [WORKSPACE], capabilities: [], endpoints: [],
    publicKeys: publicKey ? [publicKey] : [], acceptedPolicies: [], createdAt: "2026-12-15T20:00:00.000Z" });
}

/** An attachment whose identity is already proven. */
export const readyIdentity = instance => ({ status: () => ({ state: "identity_ready", attemptId: "a1", instance, sessionId: `sess:${instance}`, signingAvailable: true }),
  start() {}, ensureReady: async () => {}, retry: () => false, cancel() {}, signer: () => undefined });

/** One signed mandate envelope; every field can be overridden to build a refusal. */
export function mandate(keys, instance, { issuer = ISSUER, role = "PRINCIPAL", signer = issuer, createdAt, ...body } = {}) {
  return signEnvelope(createEnvelope({
    id: `mandate-${randomUUID()}`, type: "event", artifactKind: "MANDATE", actor: { instance: issuer, role, scope: WORKSPACE },
    ...(createdAt ? { createdAt } : {}),
    body: { kind: "MANDATE", id: "mandate-demo", instance, role: "AGENTS", scope: WORKSPACE, rights: CAPTURE_RIGHTS, ...body }
  }), { by: signer, privateKeyPem: keys.privateKey });
}

/** Durable state, workspace and fake service of one test; everything is removed afterwards. */
export async function withMemoryFixture(fn) {
  const workspaceRoot = realpathSync(process.cwd());
  mkdirSync(join(workspaceRoot, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-memory-test-"));
  execFileSync("git", ["init", "-q", workspace]);
  const state = mkdtempSync(join(tmpdir(), "h2a-memory-state-"));
  const root = join(state, "h2a");
  const store = createLocalStore({ root });
  const issuer = keyPair();
  register(store, ISSUER, ["PRINCIPAL"], issuer.publicKey);
  store.openNegotiation({ id: NEGOTIATION, scope: WORKSPACE, parties: [ISSUER], subject: "contract", status: "draft", requiredSigners: [] });
  const mesh = startFakeMemoryService(join(state, "memory.json"));
  await mesh.request("trust", { instance: ISSUER, publicKeyPem: issuer.publicKey });
  await mesh.request("enroll", { principal: "owner@demo", workspace: WORKSPACE, enrolled: true });

  /** The server of one verified attachment; \`native\` is what its shim captured. */
  const attachment = ({ instance, native, calls = [], principals = () => "agent@demo", service, launched = [] }) => {
    if (!store.findInstance(instance)) register(store, instance, ["AGENTS"]);
    const server = createMcpServer({
      root, store, workspaceRoot: native ? workspace : workspaceRoot,
      identity: readyIdentity(instance),
      memoryService: service ?? (principalRef => mesh.port(principals(principalRef), calls)),
      ...(native ? { nativeSession: native } : {}),
      runExecutor: request => {
        launched.push(request);
        return { ok: true, state: "started", launchId: request.name, session: { id: request.name, pid: 4242 } };
      }
    });
    return { server, calls, launched };
  };
  /** What the launched process and its shim carry: the marker and its own native names. */
  const nativeOf = (request, extra = {}) => ({ host: request.profile, terminal: `h2a-${request.name}`,
    ...(request.memorySession ? { marker: `h2a-${request.name}:${request.memorySession}` } : {}), ...extra });
  const launch = async (from, name, extra = {}) => {
    const result = await from.server.callTool("h2a_run", { profile: "claude", name, workspace, prompt: "Compare eviction policies for the demo index cache.",
      background: true, gateway: "off", headless: true, h2aSidecar: false, memory: "engram", ...extra });
    if (result.error) throw new Error(result.error);
    return { result, request: from.launched.at(-1) };
  };
  const append = (server, body, id = `event-${randomUUID()}`) => server.callTool("h2a_append_journal", { negotiationId: NEGOTIATION,
    payload: { id, type: "event", actor: { instance: "claude:demo", role: "AGENTS", scope: WORKSPACE }, body, createdAt: "2026-12-15T21:00:00.000Z" } });
  try { return await fn({ root, state, store, workspace, workspaceRoot, issuer, mesh, attachment, nativeOf, launch, append }); }
  finally {
    await mesh.stop();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
}
