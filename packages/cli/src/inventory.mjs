const row = (name, status, origin, targetLot, summary, reason, importSpecifier = null, extra = null) =>
  Object.freeze({ name, status, origin, targetLot, summary, reason, ...(importSpecifier ? { importSpecifier } : {}), ...(extra ?? {}) });
export const COMMAND_INVENTORY = Object.freeze([
  row("agent-stats", "implemented", "0.5.0", "CLI1", "Session telemetry, anomaly detection, and CompoundSignal analytics.", "Federated via @sentropic/agent-stats/cli when installed.", "@sentropic/agent-stats/cli"),
  row("app", "implemented", "0.5.0", "CLI1", "Scaffold and operate a runnable @sentropic chat application.", "Provided by runtime dependency @sentropic/build-cli; hosted app list planned in CLI2."),
  row("commands", "implemented", "cli1", "CLI1", "Show the historical and planned command compatibility inventory.", "Built-in CLI1 inventory command (--json supported)."),
  row("design", "implemented", "0.5.0", "CLI1", "Design-system lint, a11y checks, and token validation.", "Federated via @sentropic/design-system-skills/cli when installed.", "@sentropic/design-system-skills/cli"),
  row("doctor", "planned", "plan", "CLI2", "Run redacted diagnostics across auth, runtime, and federation.", "Planned in CLI2; use `h2a doctor` for h2a diagnostics until CLI2 ships."),
  row("focus", "implemented", "0.5.0", "CLI1", "Render a track decision dossier (read-only).", "Conditionally wired via @sentropic/focus/cli when installed (0.5.0 contract)."),
  row("git", "planned", "plan", "CLI3", "Local and durable Git Live indexing, status, log, watch, and query.", "Planned in CLI3 (init/scan/status/log), CLI4 (watch/query), and CLI6 (hosted)."),
  row("h2a", "implemented", "0.5.0", "CLI1", "Agent-to-agent trust coordination and session management.", "Delegates directly to the pinned installed @sentropic/h2a binary without PATH lookup.", "@sentropic/h2a/cli"),
  row("harness", "removed", "0.5.0-gated", null, "Harness engineering CLI (GATED_D7 placeholder in 0.5.0).", "Never published as a standalone federated CLI; excluded from FEDERATION_MANIFEST (use `h2a harness`)."),
  row("knowledge", "implemented", "0.5.0", "CLI1", "Knowledge graph indexing and retrieval (graphify).", "Federated via @sentropic/graphify/cli when installed; superseded long-term by stp git/memory.", "@sentropic/graphify/cli"),
  row("login", "planned", "plan", "CLI2", "Authenticate with Sentropic (reuses shared auth package).", "Planned in CLI2; run `h2a sentropic login` until CLI2 ships."),
  row("logout", "planned", "plan", "CLI2", "Revoke and clear Sentropic session (reuses shared auth package).", "Planned in CLI2; run `h2a sentropic logout` until CLI2 ships."),
  row("memory", "planned", "plan", "CLI6", "Search Sentropic memory.", "Planned in CLI6 (requires CLI5 server interfaces)."),
  row("pages", "planned", "plan", "CLI6", "List and open Sentropic Pages.", "Planned in CLI6 (requires CLI5 server interfaces)."),
  row("profile", "planned", "plan", "CLI2", "Manage isolated Sentropic profiles and federations.", "Planned in CLI2."),
  row("remote", "implemented", "0.5.0", "CLI1", "Session secrets and deploy-target management.", "Federated via sentropic-remote/cli when installed; hosted remote status planned in CLI6.", "sentropic-remote/cli"),
  row("report", "implemented", "0.5.0", "CLI1", "Bare-verb alias for `stp track report`.", "Historical 0.5.0 bare-verb alias delegating to track when installed."),
  row("surface", "implemented", "0.5.0", "CLI1", "Build multi-repo analysis surfaces from graphify graph.json files.", "Deprecated, replaced by stp git in CLI3/CLI4. Preserved as implemented from 0.5.0 until its replacement ships.", null, { deprecated: true }),
  row("track", "implemented", "0.5.0", "CLI1", "Acceptance tracking, realization, decisions, and status reporting.", "Federated via @sentropic/track/cli when installed.", "@sentropic/track/cli"),
  row("whoami", "planned", "plan", "CLI2", "Show active Sentropic identity and workspace binding.", "Planned in CLI2; run `h2a sentropic status` until CLI2 ships."),
]);
export const FEDERATION_MANIFEST = Object.freeze(COMMAND_INVENTORY.filter((e) => e.importSpecifier).map(({ name, summary, importSpecifier }) => Object.freeze({ name, summary, importSpecifier })));
