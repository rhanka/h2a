// Test-only cluster-mesh McpRegistryBuiltin, following mcp/artifacts.
// No Engram factory, host bindings, database or memory engine lives in h2a.
// The entry, manifest and tools are derived from the real MEMORY_TOOLS contract
// so the offline static verifier and the central reach one contractDigest.
import { MEMORY_TOOLS } from "@sentropic/mcp-platform/memory";
import { canonicalize } from "../../dist/canonical.js";
import { sha256Hex } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/descriptors";
export const MEMORY_ID = "sentropic.engram.memory";
export const MEMORY_NAMES = ["search", "get", "capture", "request_admission", "withdraw", "forget"].map(x => "engram_memory_" + x);
const MANIFEST_PATH = "contracts/memory-mcp.manifest.json";
export const manifestJson = JSON.stringify({ providerId: MEMORY_ID, version: "1.0.0",
  tools: MEMORY_TOOLS.map(t => ({ name: t.name, inputSchemaSha256: sha256Hex(canonicalize(t.inputSchema)), outputSchemaSha256: sha256Hex(canonicalize(t.outputSchema)) })) });
export const configuration = { mode: "embedded-local", hostBindingRef: "memory-pilot" };
export const entry = {
  format: "sentropic.registry-entry/v1", contractVersion: "1.1.4", kind: "mcp",
  id: MEMORY_ID, name: "Engram Memory", description: "Test-only memory descriptor.",
  entryVersion: "1.0.0", publisher: { packageName: "@sentropic/engram", packageVersion: "0.31.4" },
  compatibility: { entryContract: "1.1.4", packages: [], schemaProfiles: ["sentropic.engram.memory-wire/v1"], requiredHostFeatures: [], optionalHostFeatures: [] },
  parameters: { schemaVersion: "1.0.0", defaults: { mode: "embedded-local" }, schema: {
    type: "object", additionalProperties: false, required: ["mode", "hostBindingRef"],
    properties: { mode: { const: "embedded-local" }, hostBindingRef: { type: "string", minLength: 1, maxLength: 128, pattern: "^[a-z0-9][a-z0-9._-]*$" } }
  } },
  bindings: [],
  assets: [{ role: "manifest", path: MANIFEST_PATH, mediaType: "application/json", sha256: sha256Hex(manifestJson) }],
  mcp: { manifestAsset: MANIFEST_PATH, connectorIds: ["engram-memory"],
    transportProfiles: [{ id: "sentropic.engram.memory-wire/v1", mode: "in-process", protocolVersions: ["2025-06-18"], requiredHostFeatures: [] }],
    protocolVersions: ["2025-06-18"] }
};
export function fixture() {
  const calls = [];
  let loads = 0, refused = false;
  // Wire-normalized exactly like cluster-mesh createEngramMemoryWireManifest.
  const tools = MEMORY_TOOLS.map(t => ({ ...structuredClone(t),
    inputSchema: { type: "object", ...structuredClone(t.inputSchema) },
    outputSchema: { type: "object", ...structuredClone(t.outputSchema) } }));
  const manifest = { providerId: MEMORY_ID, appId: "engram", version: entry.entryVersion,
    displayName: "Engram Memory", tools, resources: [], prompts: [],
    authz: { requiredClaims: [], scopes: ["memory:invoke"], tenantResolution: "custom-resolver" }, audit: { eventKinds: [] }, durability: {} };
  const parameterSchema = { properties: { mode: { type: "string", enum: ["embedded-local"] }, hostBindingRef: { type: "string", minLength: 1, maxLength: 128 } }, required: ["mode", "hostBindingRef"] };
  const definition = {
    manifest, parameterSchema, requiredPorts: [],
    provenance: { approvalRef: "test-only", revision: "1", manifestDigest: "", reviewedBy: ["test"] },
    handlers: Object.fromEntries(tools.map(t => [t.name, { handlerId: t.name, capabilityRef: t.name, configSchema: { type: "object" } }])),
    toolValues: Object.fromEntries(tools.map(t => [t.name, { handlerId: t.name, values: {} }])),
    adapter: { providerId: MEMORY_ID, manifest, listCapabilities: async () => tools,
      invokeTool: async request => {
        if (refused) throw new Error("builtin authorization refused");
        if (!MEMORY_NAMES.includes(request.capabilityRef)) throw new Error("unknown tool");
        calls.push(request);
        // A schema-valid MEMORY_TOOLS envelope (failure branch: no record fabricated).
        const transport = { isError: false, structuredContent: { ok: false, auditId: "mesh-issued-audit", redactionClass: "high",
          error: { code: "NOT_FOUND", message: "test-only fixture", retriable: false } }, content: [{ type: "text", text: request.capabilityRef }] };
        return { ok: true, output: transport, auditId: "mesh-issued-audit", redactionClass: "high" };
      }
    }
  };
  const builtin = { providerId: MEMORY_ID, version: entry.entryVersion, capabilities: [...MEMORY_NAMES], parameterSchema,
    load: async () => { loads++; return definition; } };
  return { memory: { entry, builtin }, definition, calls, loads: () => loads, refuse: () => { refused = true; } };
}
