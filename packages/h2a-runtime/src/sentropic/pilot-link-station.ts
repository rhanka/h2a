/**
 * h2a-facing surface for the remote pilot link (rc2 L3b), consumed by `@sentropic/h2a` through a lazy `import()`: the resource
 * server of the active federation and a reader of the station bearer for it. The reader gives a token fit to send now,
 * refreshed under the refresh lock like any other sentropic call, or `undefined` when there is no usable session.
 */
import { homedir } from "node:os";
import { ensureFreshToken, type PublishRuntime } from "./publish-client.js";
import { resolvePublishConfig } from "./publish-config.js";
import { REFRESH_LOCK_WAIT_MS } from "./refresh-lock.js";

export function pilotLinkStationForH2a(request: { readonly env?: NodeJS.ProcessEnv; readonly homeDir?: string } = {}) {
  const config = resolvePublishConfig(request.env ?? process.env, request.homeDir ?? homedir());
  const rt: PublishRuntime = { config, fetch: globalThis.fetch, now: () => Date.now(), log: () => {}, clientVersion: "pilot-link", refreshLockWaitMs: REFRESH_LOCK_WAIT_MS };
  return { server: config.server, credential: (): Promise<string | undefined> => ensureFreshToken(rt).then((token) => token.accessToken, () => undefined) };
}
