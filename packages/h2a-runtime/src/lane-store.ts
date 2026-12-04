import { queryLanes, recordLane } from "./lane-journal.js";
// The V1 contract types are vendored from sentropic PR #1127 (packages/cluster-mesh/src/workspace-store/{identity,ports}.ts
// at 0f3e7586ad): no released @sentropic/cluster-mesh carries them yet. Replace them with the package types once it ships.
type Scope = Readonly<{ tenant: string; repo: string }>;
export type WorkspaceStoreRecipeV1 = Readonly<Record<"manifestLayoutHash" | "localInputsHash" | "patchesHash" | "nodeVersion" | "nodeModuleAbi" | "npmVersion"
  | "os" | "cpu" | "libc" | "builderImageDigest" | "rebuildPolicyHash" | "resolverSettingsHash", string> & { workspaces: "all" | readonly string[]; includeWorkspaceRoot: boolean }>;
export type WorkspaceStoreHandleV1 = Readonly<{ version: 1; scope: Scope; storeKey: string; treeGeneration: string; reservationId: string; expiresAtMs: number }>;
export type WorkspaceStoreMountV1 = { readonly readOnly: true } & Readonly<{ kind: "local"; path: string } | { kind: "volume"; volume: string; subpath: string }
  | { kind: "oci"; manifestDigest: string; path: string }>;
export type WorkspaceStoreOutcomeV1<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Readonly<{ message: string;
  code: "capacity" | "integrity" | "incompatible" | "unavailable" | "reservation_expired" | "stale_generation" | "detach_required" }> };
export interface WorkspaceStorePortsV1 {
  ensure(lockHash: string, recipe: WorkspaceStoreRecipeV1, scope: Scope, requestId: string): Promise<WorkspaceStoreOutcomeV1<WorkspaceStoreHandleV1>>;
  lease(handle: WorkspaceStoreHandleV1, owner: Readonly<{ sessionId: string; laneId: string }>, generation: number): Promise<WorkspaceStoreOutcomeV1<{ readonly leaseId: string; readonly mount: WorkspaceStoreMountV1 }>>;
  transfer(leaseId: string, expectedGeneration: number, nextGeneration: number): Promise<WorkspaceStoreOutcomeV1<void>>;
  renew(leaseId: string, generation: number): Promise<WorkspaceStoreOutcomeV1<{ readonly expiresAtMs: number }>>;
  release(leaseId: string, generation: number): Promise<WorkspaceStoreOutcomeV1<void>>;
  gc(scope: Scope, budgetBytes: number, dryRun: boolean): Promise<WorkspaceStoreOutcomeV1<Readonly<Record<"reclaimed" | "pending" | "protected" | "blocked" | "bytes", number>>>>;
}
/** The store ports plus the trusted host's identity for a checkout. No identity selects a private install. */
export type LaneStoreBinding = { ports: WorkspaceStorePortsV1; identify(worktree: string): { lockHash: string; recipe: WorkspaceStoreRecipeV1; scope: Scope } | undefined };
export type LaneStoreUnavailable = { unavailable: string };
const LOADER: string = "@sentropic/cluster-mesh/loaders/workspace-store";
let bindLeaf: ((leaf: unknown, authority: ReturnType<typeof laneAuthority>) => LaneStoreBinding | undefined) | undefined;
/** Integration seam for the trusted host (plan steps S3 and S4), which owns the builder and the recipe. */
export const bindLaneStore = (bind: typeof bindLeaf): void => { bindLeaf = bind; };
/** Probe before loading. An absent, gated or unbound leaf is a typed refusal that keeps today's private installs. */
export async function probeLaneStore(): Promise<LaneStoreBinding | LaneStoreUnavailable> {
  const { createClusterMeshModules, isClusterMeshModuleUnavailableError } = await import("@sentropic/cluster-mesh");
  try {
    const modules = createClusterMeshModules();
    const record = (await modules.probe() as Record<string, { availability: string; reason?: string } | undefined>)["workspace-store"];
    if (record?.availability !== "available") return { unavailable: record?.reason ?? "not_catalogued" };
    const loader: { loadWorkspaceStore(modules: unknown): Promise<unknown> } = await import(LOADER);
    return bindLeaf?.(await loader.loadWorkspaceStore(modules), laneAuthority()) ?? { unavailable: "host_binding_missing" };
  } catch (error) { return { unavailable: isClusterMeshModuleUnavailableError(error) ? error.reason : "load_failed" }; }
}
/** Lifecycle authority the store host asks h2a for, read from the lane journal. Unknown lanes stay protected. */
export function laneAuthority(root?: string) {
  const lanes = () => queryLanes(undefined, root).lanes;
  return {
    generation: (laneId: string) => lanes().find(lane => lane.id === laneId && lane.generation !== undefined)?.generation ?? 1,
    /** True only when every reader generation of the lease, predecessors included, journaled its detach. */
    detached: (lease: { id: string; generations: readonly number[] }) => lease.generations.every(generation => lanes().some(lane => lane.detached?.includes(`${lease.id}:${generation}`))),
    /** True only when every lane that leased the tree is closed for good and its PR merge is confirmed. */
    collectable: (tree: { treeGeneration: string }) => {
      const pins = lanes().filter(lane => lane.lease?.tree === tree.treeGeneration);
      return pins.length > 0 && pins.every(lane => lane.pr_merged === true && lane.closed_at !== null && !lane.resume_possible);
    },
  };
}
/** Attach right after the checkout: ensure, then lease under the journaled lane generation. A caller-owned cwd is never attached. */
export async function attachLaneStore(lane: { id: string; cwd: string | null; ownership?: "managed" | "caller"; sessionId?: string },
  acquire: () => Promise<LaneStoreBinding | LaneStoreUnavailable>, root?: string): Promise<{ leaseId: string; mount: WorkspaceStoreMountV1 } | LaneStoreUnavailable> {
  if (lane.ownership !== "managed" || !lane.cwd) return { unavailable: "caller_owned" };
  try {
    const store = await acquire();
    if ("unavailable" in store) return store;
    const identity = store.identify(lane.cwd), generation = laneAuthority(root).generation(lane.id);
    if (!identity) return { unavailable: "private_install" };
    for (let retried = false; ; retried = true) {
      const handle = await store.ports.ensure(identity.lockHash, identity.recipe, identity.scope, `${lane.id}:${generation}`);
      if (!handle.ok) return { unavailable: handle.error.code };
      const leased = await store.ports.lease(handle.value, { sessionId: lane.sessionId ?? lane.id, laneId: lane.id }, generation);
      if (!leased.ok && leased.error.code === "reservation_expired" && !retried) continue;
      if (!leased.ok) return { unavailable: leased.error.code };
      recordLane({ id: lane.id, cwd: lane.cwd, lease: { id: leased.value.leaseId, generation, tree: handle.value.treeGeneration, mount: leased.value.mount } }, root);
      return leased.value;
    }
  } catch (error) { return { unavailable: `store_error: ${(error as Error).message}` }; }
}
