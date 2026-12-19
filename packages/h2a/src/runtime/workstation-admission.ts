import { setTimeout as delay } from "node:timers/promises";
import { readResponse } from "./remote-agent/pilot-https.js";
import { validateRemoteUpEndpoints } from "./remote-agent/up-runner.js";
import type { Admission } from "./workstation.js";
import { trunkEndpoint, validReference } from "./workstation-record.js";

const nonce = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const only = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every(field => allowed.includes(field));
const instant = (at: unknown): at is string => typeof at === "string" && Number.isFinite(Date.parse(at)) &&
  new Date(at).toISOString() === at;

// WET-2.2 requires a nonempty usage. Only request observation on this adapter.
// The site owns approval. The CLI never sends browser credentials or invokes approval routes.
export const requestAdmission: Admission = async (site, key) => {
  const { server, meshId, tenantId, userId, clientVersion } = site;
  const { nodeId, publicKey, fingerprint } = key;
  const endpoint = trunkEndpoint(server);
  if (!validateRemoteUpEndpoints({ meshId, tenantId, endpoint }).ok) return "invalid site binding";
  const deadline = AbortSignal.timeout(600_000);
  async function post(step: "open" | "poll", fields: Record<string, unknown>, expiry = deadline) {
    const sig = key.sign({ action: `enrol.ceremony-${step}`, ...fields });
    const response = await fetch(`${server}/enrolment/v1/ceremony/${step}`, {
      method: "POST", redirect: "error", credentials: "omit",
      signal: AbortSignal.any([deadline, expiry, AbortSignal.timeout(10_000)]),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...fields, sig })
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return `${step} refused (HTTP ${response.status})` as const;
    }
    const data: unknown = JSON.parse(await readResponse(response.body, 8192) ?? "");
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("invalid reply");
    return data as Record<string, unknown>;
  }
  const opened = await post("open", {
    meshId, tenantId, userId, nodeId, publicKey, endpoint,
    deviceName: `h2a-${fingerprint}`, clientMeta: { clientVersion, platform: process.platform, arch: process.arch },
    workspaceScope: "personal", usages: ["sessions.observe"], instances: []
  });
  if (typeof opened === "string") return opened;
  if (!only(opened, ["ceremonyRef", "pollNonce", "fingerprint", "code", "expiresAt", "approvalUrl"])) return "invalid challenge";
  const { ceremonyRef, code, expiresAt } = opened;
  if (!nonce(ceremonyRef) || !nonce(opened.pollNonce) || opened.fingerprint !== fingerprint ||
      typeof code !== "string" || !/^[A-Z2-7]{10}$/.test(code) || !instant(expiresAt)) return "invalid challenge";
  const approval = `${server}/enrolment/approve?ceremonyRef=${ceremonyRef}`;
  if (opened.approvalUrl !== undefined && opened.approvalUrl !== approval) return "invalid approval URL";
  const remaining = Math.min(600_000, Date.parse(expiresAt) - Date.now());
  if (!(remaining > 0)) return "expired";
  const expiry = AbortSignal.any([deadline, AbortSignal.timeout(remaining)]);
  site.out(`Review sessions.observe for key ${fingerprint} at ${approval}\nEnter code ${code} on the site. Waiting for human approval…\n`);
  let pollNonce = opened.pollNonce;
  try {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 10_000)) {
      await delay(wait, undefined, { signal: expiry });
      const reply = await post("poll", { ceremonyRef, pollNonce }, expiry);
      expiry.throwIfAborted();
      if (typeof reply === "string") return reply;
      if (reply.status === "unknown" && only(reply, ["status"])) return "unknown";
      const extra = reply.status === "enrolled" ? ["enrolmentRef", "hardExpiresAt", "refreshExpiresAt"] : [];
      if (!only(reply, ["status", "pollNonce", ...extra])) return "invalid poll";
      if (!nonce(reply.pollNonce) || reply.pollNonce === pollNonce) return "invalid poll";
      pollNonce = reply.pollNonce;
      if (reply.status === "denied" || reply.status === "expired") return reply.status;
      if (reply.status === "pending") continue;
      if (reply.status !== "enrolled" || !validReference(reply.enrolmentRef)) return "invalid poll";
      for (const at of [reply.hardExpiresAt, reply.refreshExpiresAt]) {
        if (at !== undefined && !(instant(at) && Date.parse(at) > Date.now())) return "expired";
      }
      return { enrollmentRef: reply.enrolmentRef };
    }
  } catch {
    return expiry.aborted ? "expired" : "poll failed";
  }
};
