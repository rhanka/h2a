import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { SentropicPublishError } from "@sentropic/cluster-mesh/workstation/enrolment-client";

const MAX_BYTES = 64 * 1024;
function refuse(message: string): never { throw new SentropicPublishError("discovery", message); }
function parseJson(bytes: Uint8Array): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    const stack: (Set<string> | undefined)[] = [];
    // JSON.parse checks syntax. Scan decoded keys and scalar tokens before using the result.
    for (const [token, literal, colon] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")([ \r\t\n]*:)?|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu)) {
      if (token === "{" || token === "[") stack.push(token === "{" ? new Set() : undefined);
      else if (token === "}" || token === "]") stack.pop();
      else if (literal) {
        const decoded: string = JSON.parse(literal);
        const keys = colon ? stack.at(-1) : undefined;
        if (/[\uD800-\uDFFF]/u.test(decoded) || keys?.has(decoded)) throw new Error();
        keys?.add(decoded);
      } else if (!Number.isFinite(Number(token)) || Math.abs(Number(token)) > Number.MAX_SAFE_INTEGER) throw new Error();
    }
    return value;
  } catch { return refuse("Invalid cluster metadata JSON."); }
}
async function fetchJson(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const deadline = performance.now() + timeoutMs;
  const checkDeadline = () => { if (performance.now() >= deadline) refuse("Cluster metadata request timed out."); };
  const timeout = delay(timeoutMs, undefined, { signal: controller.signal }).then(() => refuse("Cluster metadata request timed out."));
  const download = async () => {
    checkDeadline();
    const response = await fetchImpl(url, { redirect: "manual", credentials: "omit", signal: controller.signal });
    if (response.redirected || (response.status >= 300 && response.status < 400) ||
        (response.url && response.url !== url)) refuse("Cluster metadata redirect refused.");
    if (response.status !== 200 || !response.body) refuse("Cluster metadata request failed.");
    controller.signal.throwIfAborted();
    checkDeadline();
    reader = response.body.getReader();
    const bytes = new Uint8Array(MAX_BYTES);
    let offset = 0;
    for (let chunk = await reader.read(); ; chunk = await reader.read()) {
      checkDeadline();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > MAX_BYTES) refuse("Cluster metadata size limit exceeded.");
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    const parsed = parseJson(bytes.subarray(0, offset));
    checkDeadline();
    return parsed;
  };
  try { return await Promise.race([timeout, download()]); }
  catch (error) { throw error instanceof SentropicPublishError ? error : new SentropicPublishError("discovery", "Cluster metadata request failed."); }
  finally { controller.abort(); void reader?.cancel().catch(() => {}); }
}
function object(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (fields && (Object.keys(value).length !== fields.length || !fields.every((key) => Object.hasOwn(value, key))))) refuse("Invalid cluster metadata fields.");
  return value as Record<string, unknown>;
}
function httpsUrl(value: unknown, kind?: "origin" | "base"): string {
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[^/@%]+(?:\/|$)/u.test(value) ||
      /[%?#\\\s\p{Cc}]|\/\.{1,2}(?:\/|$)/u.test(value) || (kind === "base" && value.endsWith("/"))) refuse("Invalid cluster metadata HTTPS URL.");
  const parsed = URL.parse(value);
  if (!parsed || (kind === "origin" && value !== parsed.origin)) refuse("Invalid cluster metadata HTTPS origin.");
  return value;
}
function list<T>(value: unknown, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) refuse("Invalid cluster metadata list.");
  const items = value.map(parse);
  if (new Set(items).size !== items.length) refuse("Duplicate cluster metadata list entries.");
  return items;
}
function integer(value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) refuse("Invalid cluster metadata integer.");
  return value;
}
function parseDiscovery(value: unknown) {
  if (Object.hasOwn(object(value), "signature")) refuse("Signed discovery requires strict verification.");
  const raw = object(value, ["version", "clusterId", "clusterOrigin", "issuer", "apiBase", "services", "authorizedOrigins", "revision", "issuedAt", "expiresAt"]);
  const { clusterId } = raw;
  if (raw.version !== "0.4" || typeof clusterId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(clusterId)) refuse("Invalid cluster discovery identity or version.");
  const issuedAt = integer(raw.issuedAt, 0), expiresAt = integer(raw.expiresAt, 0), now = Date.now() / 1000;
  if (issuedAt > now + 60 || expiresAt <= Math.max(now, issuedAt) || expiresAt - issuedAt > 86_400) refuse("Cluster discovery validity window refused.");
  const services = Object.entries(object(raw.services));
  if (services.length < 2 || services.length > 64) refuse("Invalid cluster service count.");
  const parsed = Object.fromEntries(services.map(([id, entry]) => {
    const { transport, endpoint, resource, scopes } = object(entry, ["transport", "endpoint", "resource", "scopes"]);
    if (!/^[a-z][a-z0-9-]{0,63}$/u.test(id) || (transport !== "mcp" && transport !== "session-turn" && transport !== "http")) refuse("Invalid cluster service.");
    return [id, { transport, endpoint: httpsUrl(endpoint, "base"), resource: httpsUrl(resource), scopes: list(scopes, (scope) => {
      if (typeof scope !== "string" || !/^[!#-\[\]-~]+$/u.test(scope)) refuse("Invalid cluster service scope.");
      return scope;
    }) }];
  }));
  if (parsed.pages?.transport !== "mcp" || parsed["session-turn"]?.transport !== "session-turn") refuse("Missing required cluster services.");
  return { version: "0.4", clusterId, clusterOrigin: httpsUrl(raw.clusterOrigin, "origin"), issuer: httpsUrl(raw.issuer, "origin"),
    apiBase: httpsUrl(raw.apiBase, "base"), authorizedOrigins: list(raw.authorizedOrigins, (entry) => httpsUrl(entry, "origin")),
    services: parsed, revision: integer(raw.revision, 1), issuedAt, expiresAt };
}
export async function discoverCluster(url: string, { fetch: fetchImpl, allowUnsigned = false, timeoutMs = 5_000 }:
  { fetch: typeof fetch; allowUnsigned?: boolean; timeoutMs?: number }) {
  if (!allowUnsigned) refuse("Strict discovery verification is unavailable.");
  const origin = new URL(httpsUrl(url)).origin, discoveryUrl = `${origin}/.well-known/sentropic-cluster`;
  const discovery = parseDiscovery(await fetchJson(discoveryUrl, fetchImpl, timeoutMs));
  const { clusterOrigin, issuer, apiBase, services, authorizedOrigins } = discovery;
  const sameOrigin = (destination: string) => new URL(destination).origin === origin;
  if (authorizedOrigins.length !== 1 || authorizedOrigins[0] !== origin ||
      ![clusterOrigin, issuer, apiBase, ...Object.values(services).flatMap(({ endpoint, resource }) => [endpoint, resource])].every(sameOrigin)) refuse("Cluster discovery origin mismatch.");
  const metadata = object(await fetchJson(`${issuer}/.well-known/openid-configuration`, fetchImpl, timeoutMs));
  if (metadata.issuer !== issuer) refuse("OIDC issuer mismatch.");
  const oidc = { issuer, authorization_endpoint: httpsUrl(metadata.authorization_endpoint),
    token_endpoint: httpsUrl(metadata.token_endpoint), jwks_uri: httpsUrl(metadata.jwks_uri),
    revocation_endpoint: Object.hasOwn(metadata, "revocation_endpoint") ? httpsUrl(metadata.revocation_endpoint) : null };
  if (!Object.values(oidc).every((value) => value === null || sameOrigin(value))) refuse("OIDC endpoint origin mismatch.");
  if (discovery.expiresAt <= Date.now() / 1000) refuse("Cluster discovery expired during verification.");
  return { discoveryUrl, discovery, oidc };
}
function freeze<T>(value: T): T {
  return !value || typeof value !== "object" ? value : Object.freeze(Array.isArray(value)
    ? value.map(freeze) : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, freeze(entry)]))) as T;
}
function readTrustFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) refuse("Cluster trust file must be a regular file.");
    if (stat.size > MAX_BYTES) refuse("Cluster trust file size limit exceeded.");
    const buf = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    for (let n = 1; n > 0 && offset <= MAX_BYTES; offset += n) n = readSync(fd, buf, offset, MAX_BYTES + 1 - offset, null);
    if (offset > MAX_BYTES) refuse("Cluster trust file size limit exceeded.");
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset)).trim();
  } finally { closeSync(fd); }
}
export async function approveClusterPairing(candidate: Awaited<ReturnType<typeof discoverCluster>>,
  { ask, trustFile }: { ask?: (facts: string, prompt: string) => Promise<string>; trustFile?: string }) {
  const snapshot = freeze(candidate);
  const facts = JSON.stringify({ mode: "lax", ...snapshot }, null, 2);
  const answer = `pair ${snapshot.discovery.clusterId}`;
  const confirmed = trustFile === undefined
    ? await ask?.(facts, `Type '${answer}' to confirm pairing.`) === answer
    : readTrustFile(trustFile) === facts;
  if (!confirmed) refuse("Cluster pairing requires explicit confirmation.");
  if (snapshot.discovery.expiresAt <= Date.now() / 1000) refuse("Cluster discovery expired during approval.");
  return snapshot;
}
