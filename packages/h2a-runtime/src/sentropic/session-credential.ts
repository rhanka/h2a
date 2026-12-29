import { assertSafeEndpoint } from "@sentropic/cluster-mesh/workstation/enrolment-client";

export type SessionTurnCaller = { readonly tenantId: string; readonly principalId: string };

export interface SessionCredentialConfig {
  readonly destination: string;
  readonly issuer: string;
  readonly resource: string;
  readonly caller: SessionTurnCaller;
  readonly workspaceId: string;
  readonly tokenEnv: string;
}

export function resolveSessionCredential(
  config: SessionCredentialConfig | undefined,
  caller: SessionTurnCaller | undefined,
  destination: string,
  workspaceId: string,
  env: NodeJS.ProcessEnv,
) {
  if (!config) throw new Error("Session turn credential configuration is required");
  if (!caller?.tenantId?.trim() || !caller.principalId?.trim() || !workspaceId?.trim() ||
      caller.tenantId !== config.caller?.tenantId || caller.principalId !== config.caller?.principalId ||
      workspaceId !== config.workspaceId) {
    throw new Error("Session turn caller or workspace does not match the credential binding");
  }

  const pinned = assertSafeEndpoint(config.destination, "Session turn destination");
  const requested = assertSafeEndpoint(destination, "Requested session turn destination");
  const issuer = assertSafeEndpoint(config.issuer, "Session turn issuer");
  const resource = assertSafeEndpoint(config.resource, "Session turn resource");
  if (pinned.protocol !== "https:" || requested.origin !== pinned.origin ||
      pinned.pathname !== "/" || requested.pathname !== "/" ||
      issuer.protocol !== "https:" || resource.protocol !== "https:") {
    throw new Error("Session turn credential endpoint binding is invalid");
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(config.tokenEnv ?? "")) {
    throw new Error("Session turn credential environment variable name is required");
  }
  const token = Object.hasOwn(env, config.tokenEnv) ? env[config.tokenEnv] : undefined;
  if (!token || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("Session turn Bearer is missing or invalid");
  }
  return { destination: pinned.origin, token };
}
