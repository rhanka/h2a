import { readFileSync } from "node:fs";
import { join } from "node:path";

export const enrollmentPath = (dir: string) => join(dir, "enrollment.json");
export const validReference = (ref: unknown): ref is string =>
  typeof ref === "string" && /^er_[A-Za-z0-9_-]{1,125}$/.test(ref);

export function trunkEndpoint(server: string) {
  const url = new URL(server);
  if (url.protocol !== "https:" || url.origin !== server) throw new Error("invalid site");
  return `wss://${url.host}/trunk/v1`;
}

export function readEnrollment(dir: string) {
  try {
    const record = JSON.parse(readFileSync(enrollmentPath(dir), "utf8"));
    const { meshId, tenantId, server, nodeId, fingerprint, enrollmentRef } = record;
    if (record.version !== 1 || !Array.isArray(record.acceptedServices) || !validReference(enrollmentRef) ||
        typeof meshId !== "string" || typeof tenantId !== "string") return null;
    return { meshId, tenantId, nodeId, fingerprint, enrollmentRef, endpoint: trunkEndpoint(server) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}
