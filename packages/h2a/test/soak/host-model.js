// Host matrix model for mcp-soak (contract v1.1 / r3 §3.1 and §8).
// Unmeasured capabilities stay "unknown" until MR-01b measures them live.

const UNMEASURED_CAPABILITIES = Object.freeze({
  bootExitCache: "unknown",
  mcpRecovery: "unknown",
  listChanged: "unknown",
  customNotifications: "unknown",
  stderrOverTty: "unknown",
  schemaShapes: "unknown",
  hookEventsVisibleToModel: "unknown",
  stdioPickup: "unknown"
});

const MATRIX_DEFINITIONS = Object.freeze([
  { id: "claude", displayName: "Claude Code", transport: "registry-bridge" },
  { id: "codex", displayName: "Codex", transport: "registry-bridge" },
  { id: "agy", displayName: "agy", transport: "registry-bridge" },
  { id: "muse", displayName: "Muse Code", transport: "registry-bridge" },
  { id: "vibe", displayName: "Vibe", transport: "registry-bridge" },
  { id: "gemini", displayName: "Gemini", transport: "direct-mcp-serve" },
  { id: "hermes", displayName: "Hermes", transport: "direct-mcp-serve" },
  { id: "opencode", displayName: "OpenCode", transport: "direct-mcp-serve" }
]);

export const HOST_MATRIX = Object.freeze(
  Object.fromEntries(
    MATRIX_DEFINITIONS.map((def) => [
      def.id,
      Object.freeze({
        ...def,
        measured: false,
        hostVersion: null,
        measuredDate: null,
        capabilities: Object.freeze({ ...UNMEASURED_CAPABILITIES })
      })
    ])
  )
);

export const MATRIX_HOST_IDS = Object.freeze(MATRIX_DEFINITIONS.map((d) => d.id));

export function listHostProfiles() {
  return MATRIX_HOST_IDS.map((id) => HOST_MATRIX[id]);
}

export function getHostProfile(hostId) {
  const profile = HOST_MATRIX[hostId];
  if (!profile) {
    throw new Error(`Unknown host profile: ${String(hostId)} (expected one of ${MATRIX_HOST_IDS.join(", ")})`);
  }
  return profile;
}
