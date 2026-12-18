import { homedir } from "node:os";
import { resolve } from "node:path";
import { loadAccountInventory } from "@sentropic/cluster-mesh/loaders/account-inventory";
import { formatLlmMeshAccountList, llmMeshOwnerScopeRef } from "./llm-mesh-accounts.js";

// The registry barrel loads node:sqlite on Node 22. Keep its one-time warning out of machine stderr.
const emit = process.emitWarning;
process.emitWarning = new Proxy(emit, { apply(target, receiver, args) {
  if (args[1] !== "ExperimentalWarning" || !String(args[0]).startsWith("SQLite is an experimental feature"))
    return Reflect.apply(target, receiver, args);
} });
const { createClusterMeshModules } = await import("@sentropic/cluster-mesh").finally(() => { process.emitWarning = emit; });

type Binding = { keyringDir: string; ownerScopes: string[]; keyringKeyEnv?: string; legacyCloudCodeOwner?: string };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: unknown): v is string => typeof v === "string" && !!v && v.trim() === v && !/[\0*?]/.test(v);
function valid(v: unknown): v is Binding {
  if (!record(v) || !Object.keys(v).every(k => ["keyringDir", "ownerScopes", "keyringKeyEnv", "legacyCloudCodeOwner"].includes(k))) return false;
  const { keyringDir, ownerScopes, keyringKeyEnv, legacyCloudCodeOwner } = v;
  return exact(keyringDir) && keyringDir !== "/" && resolve(keyringDir) === keyringDir
    && Array.isArray(ownerScopes) && ownerScopes.length > 0 && ownerScopes.every(exact)
    && new Set(ownerScopes).size === ownerScopes.length
    && (!("keyringKeyEnv" in v) || (exact(keyringKeyEnv) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyringKeyEnv)))
    && (!("legacyCloudCodeOwner" in v) || (exact(legacyCloudCodeOwner) && ownerScopes.includes(legacyCloudCodeOwner)));
}

function authorizeLocal() {
  const blocked = ["H2A_SESSION_CLASS", "H2A_NATIVE_TERMINAL", "H2A_NATIVE_PTY_SESSION", "H2A_JOB_ID", "H2A_SESSION_TOKEN",
    "H2A_LANE_WORKTREE", "H2A_LANE_CWD", "H2A_LANE_PR", "H2A_LANE_CONDUCTOR", "H2A_CAGE_DIR", "REMOTE_DELEGATE_DEPTH", "REMOTE_JOB_ID"];
  if (process.platform !== "linux") return true; // L3 reports unsupported_platform before binding.
  const uid = process.getuid?.();
  return !!uid && uid === process.geteuid?.() && blocked.every(k => !(k in process.env));
}

const iso = (time: number | null) => time === null ? null : new Date(time).toISOString();
export async function listInventory(opts: { json?: boolean; snapshot?: boolean }, declaration?: unknown) {
  const modules = createClusterMeshModules();
  const { createAccountInventoryV1 } = await loadAccountInventory(modules);
  const native = new Map<string, string>();
  const service = createAccountInventoryV1({ modules, clock: Date.now, authorizeLocal,
    bindLocal(_, node) {
      const owner = llmMeshOwnerScopeRef(), override = process.env.SENTROPIC_LLM_MESH_KEYRING_DIR;
      const context = override === undefined ? "implicit" : "isolated";
      const keyringDir = override ?? homedir() + "/.sentropic/llm-mesh-keyring";
      const hints = declaration === undefined ? node.readLocalSourceHintsV1("local") : { document: declaration };
      const doc = typeof hints === "object" ? hints?.document : null;
      const declared: unknown[] = record(doc) && Array.isArray(doc.bindings) ? doc.bindings : [];
      const first = declared[0];
      const matched = record(doc) && doc.version === 1 && doc.contextRef === context && typeof doc.reconciled === "boolean"
        && Object.keys(doc).length === 4 && record(first) && first.keyringDir === keyringDir;
      const configured = matched && Array.isArray(first.ownerScopes) && first.ownerScopes.includes(owner);
      const bindings = configured ? declared : [
        matched && "keyringKeyEnv" in first ? null : { keyringDir, ownerScopes: [owner] },
      ];
      const paths = bindings.map(b => record(b) ? b.keyringDir : null);
      const conflict = paths.map(p => typeof p === "string" && paths.indexOf(p) !== paths.lastIndexOf(p));
      const ids = new WeakMap<object, string>();
      const read = node.readEnrollmentMetadataV1("local", { owner, ids });
      const problem = hints === "manifest_untrusted" ? hints : "manifest_invalid";
      return {
        basis: context === "isolated" ? context : configured ? "configured" : "implicit",
        reconciled: configured && doc.reconciled === true && bindings.every(valid) && !conflict.includes(true),
        discoveryCodes: hints && !configured ? [problem] : [],
        sources: bindings.map((b, i) => ({ read(source, observedAt) {
          if (conflict[i])
            return { disposition: "failed", codes: ["binding_conflict"], rows: [] };
          if (!valid(b)) return { disposition: "failed", codes: ["source_unbound"], rows: [] };
          const result = read({ ...(!i ? { legacyCloudCodeOwner: owner } : {}), ...b,
            required: !!i || context === "isolated", source, observedAt });
          for (const row of result.rows) {
            const id = ids.get(row);
            if (id) native.set(row.accountRef, id);
          }
          return result;
        } })),
      };
    },
  });
  const snapshot = await service.list(undefined);
  const { coverage, completeness, rows, issues } = snapshot;
  const codes = [...new Set(issues.map(i => i.code))];
  const unavailable = completeness === "unavailable";
  const message = unavailable ? "account inventory unavailable" + (codes.includes("unsupported_platform") ? " (unsupported platform)" : "")
    : rows.length + " confirmed" + (coverage.reconciled ? "" : " · configured sources only · other stores or owner scopes may be missing");
  if (opts.snapshot && !codes.includes("denied")) console.log(JSON.stringify(snapshot));
  else if (!unavailable && (rows.length || opts.json || completeness === "complete")) {
    console.log(formatLlmMeshAccountList(rows.map(row => ({
      accountId: native.get(row.accountRef) ?? row.accountRef.replace("local:", "view:"),
      accountLabel: row.label, providerId: row.providerId, status: row.state,
      createdAt: iso(row.enrolledAt), updatedAt: iso(row.updatedAt),
    })), !!opts.json));
  }
  console.error(opts.json || opts.snapshot ? JSON.stringify({ message, completeness, coverage, codes })
    : [message, coverage.answered + "/" + coverage.expected + " sources answered", ...codes].join(" · "));
  return unavailable ? 1 : completeness === "partial" ? 2 : 0;
}
