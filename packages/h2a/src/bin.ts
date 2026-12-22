#!/usr/bin/env node
/** Route MCP shims before importing the CLI, SDK, store or runtime. */
import { readFileSync } from "node:fs";
import { routeSelectedEntrypoint } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/selection";

const argv = process.argv.slice(2);
// Qualified Claude attachments default to central; explicit opt-outs remain authoritative.
const centralByDefault = true;
const flags: Record<string, string> = {};
for (let i = 1; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) continue;
  const key = argv[i].slice(2);
  const value = argv[i + 1];
  flags[key] = value !== undefined && !value.startsWith("--") ? argv[++i] : "true";
}

try {
  if (await routeSelectedEntrypoint(import.meta.url)) { /* same-process selected entry owns execution */ }
  else if (argv[0] === "stp") {
    const { runStp } = await import("@sentropic/h2a-runtime/stp");
    process.exitCode = await runStp(argv.slice(1), {
      version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
      entry: () => import.meta.url, importer: (specifier: string) => import(specifier) });
  }
  else if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    process.stdout.write(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version + "\n");
    process.exitCode = 0;
  } else if (
    argv[0] !== "mcp-central-precheck" &&
    argv[0] !== "mcp-serve" &&
    argv[0] !== "mcp-central-connect" &&
    argv[0] !== "registry-bridge" &&
    !(argv[0] === "central" && ["status", "stop", "residues", "compact"].includes(argv[1]))
  ) {
    // ARCH.md §1 L3.2: non-MCP entrypoints (including bare `h2a` and `h2a restore`)
    // skip loading MCP shim/discovery modules at startup (zero startup MCP overhead).
    await import("./bin-heavy.js");
  } else {
  // MCP/central paths reach the cluster-mesh local runtime directly:
  // register the 17 injected seams (fail-fast) before loading it.
  await import("./cm-injections.js");
  const { canonicalCentralRoot, centralAttachOnly, centralRoutingEnabled, shouldUseCentralMcp } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy");
  const { runCentralShim } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-shim");
  const { readCentralMcpMarker } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery");
  const { inspectFirstInitialize } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-initialize");
  const { isSupportedCentralHost, qualifiedHostInitialize } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-qualification");
  // A central started here activates attachments through runMcpServe, which
  // must be registered synchronously by cli.ts (see cm-injections.ts).
  if (argv[0] === "mcp-central-precheck") await import("./cli.js");
  if (argv[0] === "mcp-central-precheck" && flags.unmanaged === "true") {
    // Isolated trial of an unmanaged (npm -g) payload: disposable root and
    // runtime base, admissions closed, health + catalogue + protocol checked.
    const { runUnmanagedPrecheckTrial } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover");
    const result = await runUnmanagedPrecheckTrial({ root: flags.root, runtimeBase: flags["runtime-base"], prefix: flags.prefix });
    process.stdout.write(JSON.stringify(result) + "\n");
  } else if (argv[0] === "mcp-central-precheck") {
    const { readPrecheckManifest } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/precheck");
    const trial = readPrecheckManifest(flags["image-root"], flags["manifest-digest"]);
    const { startCentralMcpServer } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central");
    const started = await startCentralMcpServer({ root: flags.root, runtimeBase: flags["runtime-base"],
      physicalPrefix: flags["image-root"], precheck: true });
    if (started.kind !== "started") throw new Error("precheck_not_fresh");
    process.stdout.write(JSON.stringify({ precheckReady: true, manifestDigest: flags["manifest-digest"],
      buildId: trial.manifest.buildId, processIdentity: trial.processIdentity }) + "\n");
    await started.stop();
  } else if (argv[0] === "registry-bridge") {
    // M-a3: thin fast path for registry-bridge serve. Loads only
    // cli-registry.js + mcp-central-shim.js, never the 9,354-line cli.ts
    // monolith, focus/serve.js, or phase-trace.js. Under a 16-session
    // relaunch storm every spawn pays this import cost before stdin is
    // read; the fast path keeps time-to-initialize bounded.
    const { cmdRegistryBridge } = await import("@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry");
    const { canonicalCentralRoot } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy");
    const { runCentralShim } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-shim");
    process.exitCode = await cmdRegistryBridge(argv.slice(1), {
      stdout: process.stdout, stderr: process.stderr, cwd: () => process.cwd()
    }, {
      // PR #1217 BLOCKING 1 / #1213: forward registry?.directStdio exactly
      // like cli.ts REGISTRY_BRIDGE_SERVE_DELEGATES — an explicit
      // H2A_BRIDGE_DIRECT_STDIO=1 opt-in must serve stdio in-process via
      // runMcpServe, never be silently routed through the central shim.
      // runMcpServe lives in the cli.ts monolith, so it is imported lazily
      // ONLY on the directStdio branch: the normal fast path stays light.
      delegateServe: async (serveFlags, registry) =>
        registry?.directStdio
          ? (await import("./cli.js")).runMcpServe(serveFlags, {
              stdin: process.stdin,
              stdout: process.stdout,
              stderr: process.stderr,
              cwd: () => process.cwd(),
              env: process.env
            })
          : runCentralShim(serveFlags, canonicalCentralRoot(),
              registry?.lock?.selection.some(selected => selected.id === "sentropic.engram.memory") ? registry : undefined,
              registry?.startup, registry?.attachOnly)
    });
  } else {
  const isMcp = argv[0] === "mcp-serve" || argv[0] === "mcp-central-connect";
  // Structured sidecars must acknowledge their readiness challenge without
  // waiting for a host request. Other structural exclusions need no peeking.
  const hasNativeSession = flags.host === "claude" ? Boolean(process.env.CLAUDE_CODE_SESSION_ID?.trim()) : isSupportedCentralHost(flags.host);
  const inspect = isMcp && hasNativeSession &&
    !flags.instance && flags.backend !== "cluster-mesh" && process.env.H2A_MESSAGE_BACKEND !== "cluster-mesh" &&
    !process.env.H2A_MCP_READY_FILE && !process.env.H2A_MCP_READY_NONCE &&
    process.env.H2A_MCP_CENTRAL !== "0" && process.env.H2A_MCP_CENTRAL !== "false";
  const initialize = inspect ? await inspectFirstInitialize(process.stdin) : undefined;
  if (inspect && !qualifiedHostInitialize(flags.host, initialize)) {
    if (!process.stderr.isTTY) process.stderr.write(`h2a mcp: ${flags.host}_version_unqualified; using stdio\n`);
  }
  if (argv[0] === "mcp-serve" && shouldUseCentralMcp(flags, process.env, centralByDefault, initialize)) {
    process.exitCode = await runCentralShim(flags, canonicalCentralRoot());
  } else if (argv[0] === "mcp-central-connect") {
    // Legacy v1 connectors without explicit host qualification remain in stdio
    // until explicitly repaired. Check session binding and opt-outs before discovery.
    // Claude binds its native conversation id; other supported hosts bind
    // their routed host tag until H6 measures real native session signals.
    const hasHostSession = flags.host === "claude"
      ? Boolean(process.env.CLAUDE_CODE_SESSION_ID?.trim())
      : isSupportedCentralHost(flags.host);
    const isSupportedHost = isSupportedCentralHost(flags.host);

    if (!isSupportedHost || !hasHostSession || !qualifiedHostInitialize(flags.host, initialize) || !centralRoutingEnabled(process.env, centralByDefault)) {
      process.argv[2] = "mcp-serve";
      await import("./bin-heavy.js");
    } else {
      const paths = flags["runtime-base"] ? { runtimeBase: flags["runtime-base"] } : {};
      const attachOnly = centralAttachOnly();
      let marker: ReturnType<typeof readCentralMcpMarker> | undefined;
      // Only the legacy route treats discovery errors as absence. Attach-only
      // clients use the protected read in shouldUseCentralMcp, including ENOENT.
      if (!attachOnly) {
        try { marker = readCentralMcpMarker(paths); }
        catch { marker = undefined; }
      }
      const effectiveFlags = marker ? { ...flags, endpoint: marker.endpoint } : flags;
      if ((attachOnly || marker) && shouldUseCentralMcp(effectiveFlags, process.env, centralByDefault, initialize)) {
        process.exitCode = await runCentralShim(effectiveFlags, canonicalCentralRoot(), undefined, undefined, attachOnly);
      } else {
        process.argv[2] = "mcp-serve";
        await import("./bin-heavy.js");
      }
    }
  } else if (argv[0] === "central" && argv[1] === "handover") {
    // Sanctioned unmanaged handover (owner CLI trigger; the Day-1 trigger).
    const { runCentralHandoverCli } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover");
    process.exitCode = await runCentralHandoverCli(flags, { stdout: process.stdout, stderr: process.stderr });
  } else if (argv[0] === "central" && argv[1] === "status") {
    // Status plus the passive drift view (servedVersion / installedVersion).
    const { centralStatusReport } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover");
    const { centralOperatorExitCode } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator");
    const result = await centralStatusReport(flags["runtime-base"] ? { runtimeBase: flags["runtime-base"] } : {});
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exitCode = centralOperatorExitCode(result);
  } else if (argv[0] === "central" && ["status", "stop", "residues", "compact"].includes(argv[1])) {
    if (argv[1] === "stop" && flags.force !== undefined) throw new Error("central stop has no force mode");
    const { centralCompact, centralOperator, centralOperatorExitCode, centralResidueReport, parseCentralCompactArgs } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator");
    const result = argv[1] === "compact"
      ? centralCompact({ ...parseCentralCompactArgs(argv.slice(2)), env: process.env })
      : argv[1] === "residues"
      ? centralResidueReport(flags.workspace ?? process.cwd(), flags["agy-config"], { repair: flags.repair === "true", allowTracked: flags["allow-tracked"] === "true" })
      : await centralOperator(argv[1] as "status" | "stop", flags["runtime-base"] ? { runtimeBase: flags["runtime-base"] } : {});
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exitCode = centralOperatorExitCode(result);
  } else {
    await import("./bin-heavy.js");
  }
  }
  }
} catch (error) {
  const line = `h2a ${argv[0] ?? ""}: ${(error as Error).message}\n`;
  const isMcpInvocation = argv[0] === "mcp-serve" || argv[0] === "mcp-central-connect" || argv[0] === "registry-bridge";
  if (isMcpInvocation) process.stdin.destroy();
  const isMcpPrecheck = argv[0] === "mcp-central-precheck";
  const discardOnTTY = (isMcpInvocation || isMcpPrecheck) && process.stderr.isTTY === true;
  if (!discardOnTTY) process.stderr.write(line);
  if (argv[0] === "central" && !(error as Error).message.includes("no force mode")) {
    const { centralFailureExitCode } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator");
    process.exitCode = centralFailureExitCode(error);
  } else process.exitCode = 1;
}
