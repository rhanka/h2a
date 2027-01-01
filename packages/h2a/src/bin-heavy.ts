#!/usr/bin/env node

import "./cm-injections.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  BARE_INTERACTIVE_RESTORE_ARGS,
  dispatchRuntime,
  shouldDispatchBareInteractiveRestore,
  shouldDispatchRuntime
} from "./bin-routing.js";
import { createDiagnosticWriter, wrapDiagnosticStream } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/diagnostic-log";
// R3 P1: the heavy CLI monolith (`./cli.js`, 7884 lines) plus focus serve
// and phase-trace are loaded LAZILY per verb. `run`/`restore` (runtime
// verbs) pay only light routing + the runtime import; they never load the
// native-verb handlers. Behavior is unchanged: same modules, deferred.
type CliModule = typeof import("./cli.js");
let cachedCli: Promise<CliModule> | undefined;
function cli(): Promise<CliModule> {
  cachedCli ??= import("./cli.js");
  return cachedCli;
}
type FocusServeModule = typeof import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/focus/serve");
let cachedFocusServe: Promise<FocusServeModule> | undefined;
function focusServe(): Promise<FocusServeModule> {
  cachedFocusServe ??= import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/focus/serve");
  return cachedFocusServe;
}
type PhaseTraceModule = typeof import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/phase-trace");
let cachedPhaseTrace: Promise<PhaseTraceModule> | undefined;
function phaseTrace(): Promise<PhaseTraceModule> {
  cachedPhaseTrace ??= import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/phase-trace");
  return cachedPhaseTrace;
}

const argv = process.argv.slice(2);

function readOwnVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parseFlagsFrom(start: number): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = start; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    }
  }
  return flags;
}

const MCP_FATAL_LABELS = new Set(["mcp-serve", "mcp-central-serve", "mcp-central-connect", "track-mcp"]);

function runAsync(label: string, promise: Promise<number>): void {
  promise.then(
    (rc) => {
      process.exitCode = rc;
    },
    (err) => {
      const line = `h2a ${label}: fatal: ${(err as Error).message}\n`;
      if (MCP_FATAL_LABELS.has(label)) createDiagnosticWriter(process.stderr)(line);
      else process.stderr.write(line);
      process.exitCode = 1;
    }
  );
}

// Parité ② (double-consensus 2026-07-03) : `h2a` = LE driver global. Tout
// premier-mot NON h2a-natif (cf. bin-routing.ts) est un verbe du runtime lourd
// et part en LAZY vers @sentropic/h2a-runtime (dispatchRuntime, dans
// bin-routing.ts : pré-vol de version CLI↔runtime + import dynamique).

// `mcp-serve` and `h2a remote serve/send` are async (long-running loop or network);
// the synchronous `runCli` cannot represent them, so we dispatch directly here.
// R3 P1 fast path: runtime verbs (run/restore/ls/...) leave through light
// routing + the runtime dynamic import WITHOUT loading the heavy native CLI
// monolith below. Native verbs fall through and pay it as before.
//
// Heavy native handlers load ONLY for native verbs (top-level await on a
// conditional: runtime verbs and --version never start these imports).
const __bareInteractiveRestore = shouldDispatchBareInteractiveRestore(argv);
const __needsNativeHandlers =
  !__bareInteractiveRestore &&
  !shouldDispatchRuntime(argv) && argv[0] !== "--version" && argv[0] !== "-v" && argv[0] !== "version" &&
  argv[0] !== "__operator-break";
const [__cliMod, __focusMod, __ptMod] = __needsNativeHandlers
  ? await Promise.all([cli(), focusServe(), phaseTrace()])
  : [undefined, undefined, undefined] as const;
const {
  cmdKeepalive, runCli, runCentralMcpConnect, runCentralMcpServe, runDriveServe,
  runMcpServe, runRemoteAutoStart, runRemoteSend, runRemoteServe, runRemoteSessionVerb, runMirrorServe, runMirrorPush,
  runCanevasServeCli, runTrackMcpServe, runDrumbeatRelanceInbox, runDrumbeatWatch,
  runLoopEngineCli, runSysmlVerify,
} = (__cliMod ?? {}) as unknown as CliModule;
const { runFocusServeCli } = (__focusMod ?? {}) as unknown as FocusServeModule;
const { createMcpTrace, setActiveMcpTrace } = (__ptMod ?? {}) as unknown as PhaseTraceModule;
// Hidden operator-break plumbing for the runtime CLI (`identity unlock` /
// `lock break`). The runtime package must not import core, so it spawns this
// verb and relays stdio/exit byte-for-byte. First-word native (never
// dispatched), hidden from the contract and `--help`. Light dynamic import:
// never the heavy CLI monolith (__needsNativeHandlers stays false for this
// argv because it is a native first word). Runtime verbs leave through the
// single fallback dispatch at the end of this chain — no early dispatch here,
// so no native or version branch can ever be shadowed (0.98.7-rc.7).
if (argv[0] === "__operator-break") {
  const { runIdentityOperatorBreak } = await import("./identity-operator-break.js");
  process.exitCode = runIdentityOperatorBreak(argv.slice(1), {
    stdout: process.stdout,
    stderr: process.stderr,
  });
} else if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
  process.stdout.write(`${readOwnVersion()}\n`);
  process.exitCode = 0;
} else if (argv[0] === "mcp-serve") {
  // L0 tracing: mint the per-attempt trace at the earliest point of the
  // process body and install it as the ambient trace so the deep boot path
  // (cli → identity → store/locks → stdio) can emit correlated spans without
  // threading a trace object through every signature. This records the process
  // START only — the static imports above already ran, so bin.ts does NOT
  // claim to measure them; the external `mcp-phase-probe.mjs` preload supplies
  // that import envelope.
  const mcpTrace = createMcpTrace({ role: "server" });
  setActiveMcpTrace(mcpTrace);
  // `code` carries the running build version on this milestone (the closed
  // event shape keeps no dedicated `version` field); it is non-secret.
  mcpTrace.phase("process_start", { code: readOwnVersion() });
  // Graceful shutdown: a host kill (or orderly stop) cleans presence
  // immediately (sessions → `closed`) rather than leaving it to expire as
  // false-live. We override the default signal terminate, so we MUST guarantee
  // the process still exits — hence the unref'd fallback timer.
  const diagStderr = wrapDiagnosticStream(process.stderr);
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    diagStderr.write(`h2a mcp-serve: received ${sig}, shutting down gracefully\n`);
    ac.abort();
    setTimeout(() => process.exit(process.exitCode ?? 0), 750).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    "mcp-serve",
    runMcpServe(parseFlagsFrom(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: diagStderr as typeof process.stderr,
      signal: ac.signal
    })
  );
} else if (argv[0] === "mcp-central-serve") {
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    createDiagnosticWriter(process.stderr)(`h2a mcp-central-serve: received ${sig}, shutting down gracefully\n`);
    ac.abort();
    setTimeout(() => process.exit(process.exitCode ?? 0), 12_000).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    "mcp-central-serve",
    runCentralMcpServe(parseFlagsFrom(1), {
      stderr: process.stderr,
      signal: ac.signal
    })
  );
} else if (argv[0] === "mcp-central-connect") {
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    createDiagnosticWriter(process.stderr)(`h2a mcp-central-connect: received ${sig}, shutting down gracefully\n`);
    ac.abort();
    setTimeout(() => process.exit(process.exitCode ?? 0), 750).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    "mcp-central-connect",
    runCentralMcpConnect(parseFlagsFrom(1), {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      signal: ac.signal
    })
  );
} else if (argv[0] === "track-mcp") {
  // Consolidation ④-S2 — native track MCP server (long-running stdio) served
  // IN-PROCESS via @sentropic/track. Graceful shutdown like mcp-serve so a host
  // kill stops it cleanly; the unref'd fallback timer guarantees the exit.
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    createDiagnosticWriter(process.stderr)(`h2a track-mcp: received ${sig}, shutting down gracefully\n`);
    ac.abort();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    "track-mcp",
    runTrackMcpServe(parseFlagsFrom(1), { stderr: process.stderr, signal: ac.signal })
  );
} else if (argv.length === 2 && argv[0] === "remote" && argv[1] === "__auto-start") {
  // The mesh service starts this process with IPC. Keep that channel intact.
  runAsync(
    "remote __auto-start",
    import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-worker")
      .then(({ runRemoteAutoStartWorker }) => runRemoteAutoStartWorker(process.env, readOwnVersion()))
  );
} else if (argv[0] === "remote" && argv[1] === "service" && !(argv.length === 3 && ["run", "stop", "uninstall"].includes(argv[2] as string))) {
  // Anything else would reach the general help of cluster-mesh: refuse it here.
  process.stderr.write("usage: h2a remote service run|stop|uninstall\n");
  process.exitCode = 2;
} else if (argv[0] === "remote" && argv[1] === "service") {
  // cluster-mesh owns the exit codes: 2 and 3 stop the systemd restarts.
  runAsync(
    "remote service",
    import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-worker").then((worker) =>
      // Typed here until the pinned cluster-mesh exports it (0.60.0).
      (worker as unknown as { runRemoteServiceCli(args: readonly string[]): Promise<number> })
        .runRemoteServiceCli(argv.slice(2))
    )
  );
} else if (argv[0] === "remote" && argv[1] === "autostart") {
  runAsync("remote autostart", runRemoteAutoStart(argv.slice(2)));
} else if (argv[0] === "remote" && argv[1] === "__runner-worker") {
  // RULING H2A-RA §2.2: the detached half of `remote up`. Not a public verb --
  // `spawnRemoteRunnerWorker` starts it and the other verbs reach it through
  // the control socket. Routed BEFORE the generic `remote` dispatch so the
  // `__`-prefixed name never falls through to the unknown-subcommand text.
  //
  // It has no `runCli` path on purpose: dispatching it to `cli.ts` is how a
  // worker would re-enter the CLI that spawned it.
  runAsync(
    "remote __runner-worker",
    (async () => {
      const { runRemoteRunnerWorkerCli } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-worker");
      const flags = parseFlagsFrom(2);
      return runRemoteRunnerWorkerCli({
        root: flags["root"]!,
        configDir: flags["config-dir"]!,
        env: process.env
      });
    })()
  );
} else if (argv[0] === "remote" && (argv[1] === "off" || argv[1] === "on")) {
  // `off`/`on` read the native inventory and wait for the local cleanup
  // acknowledgement, so they run on this async branch instead of the
  // synchronous `runCli` dispatcher.
  runAsync(
    `remote ${argv[1]}`,
    runRemoteSessionVerb(argv[1] as "off" | "on", argv, parseFlagsFrom(2), {
      stdout: process.stdout,
      stderr: process.stderr
    }, { env: process.env })
  );
} else if (argv[0] === "remote" && argv[1] === "serve") {
  runAsync("remote serve", runRemoteServe(parseFlagsFrom(2)));
} else if (argv[0] === "remote" && argv[1] === "send") {
  runAsync("remote send", runRemoteSend(parseFlagsFrom(2)));
} else if (argv[0] === "remote" && argv[1] === "mirror-serve") {
  runAsync("remote mirror-serve", runMirrorServe(parseFlagsFrom(2)));
} else if (argv[0] === "remote" && argv[1] === "mirror") {
  // ONE-SHOT unless `--interval-ms` was passed. The daemon form is long-running,
  // so it gets the same graceful-shutdown wiring as mcp-serve / loop supervise:
  // SIGTERM stops it between cycles instead of killing a push mid-flight.
  const ac = new AbortController();
  if (argv.includes("--interval-ms")) {
    const onSignal = (sig: NodeJS.Signals): void => {
      process.stderr.write(`h2a remote mirror: received ${sig}, stopping\n`);
      ac.abort();
      setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
    };
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
      process.once(sig, () => onSignal(sig));
    }
  }
  runAsync(
    "remote mirror",
    runMirrorPush(parseFlagsFrom(2), { stdout: process.stdout, stderr: process.stderr }, ac.signal)
  );
} else if (argv[0] === "drive" && argv[1] === "serve") {
  runAsync("drive serve", runDriveServe(parseFlagsFrom(2)));
} else if (argv[0] === "drumbeat" && argv[1] === "relance-inbox") {
  runAsync("drumbeat relance-inbox", runDrumbeatRelanceInbox(parseFlagsFrom(2)));
} else if (argv[0] === "drumbeat" && argv[1] === "watch") {
  runAsync("drumbeat watch", runDrumbeatWatch(parseFlagsFrom(2)));
} else if (argv[0] === "sysml" && argv[1] === "verify") {
  runAsync("sysml verify", runSysmlVerify(parseFlagsFrom(2)));
} else if (argv[0] === "keepalive") {
  runAsync("keepalive", cmdKeepalive(parseFlagsFrom(1), { stdout: process.stdout, stderr: process.stderr }));
} else if (argv[0] === "focus" && argv[1] === "feedback") {
  runAsync('focus feedback', import('./focus-feedback.js').then(({ runFocusFeedbackCli }) => runFocusFeedbackCli(argv.slice(2))));
} else if (argv[0] === "focus" && (argv[1] === "build" || argv[1] === "template" || argv[1] === "check")) {
  runAsync(`focus ${argv[1]}`, import("./focus-build.js").then(({ runFocusBuildCli }) => runFocusBuildCli(argv.slice(1))));
} else if (argv[0] === "focus" && (argv[1] === "serve" || argv[1] === "web")) {
  // Intercept the production web server before the bare `focus` facade can delegate to `track focus`.
  // Every other `h2a focus ...` invocation keeps the existing Track behavior unchanged.
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    process.stderr.write(`h2a focus ${argv[1]}: received ${sig}, stopping\n`);
    ac.abort(sig);
    const exitCode = sig === "SIGINT" ? 130 : sig === "SIGHUP" ? 129 : 143;
    setTimeout(() => process.exit(process.exitCode ?? exitCode), 2500).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    `focus ${argv[1]}`,
    runFocusServeCli(argv, { stdout: process.stdout, stderr: process.stderr }, ac.signal)
  );
} else if (argv[0] === "canevas" && argv[1] === "serve") {
  // Canevas ③ read-only server (long-running) → graceful shutdown like mcp-serve.
  const ac = new AbortController();
  const onSignal = (sig: NodeJS.Signals): void => {
    process.stderr.write(`h2a canevas serve: received ${sig}, stopping\n`);
    ac.abort();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => onSignal(sig));
  }
  runAsync(
    "canevas serve",
    runCanevasServeCli(argv, { stdout: process.stdout, stderr: process.stderr }, ac.signal)
  );
} else if (argv[0] === "loop" && (argv[1] === "tick" || argv[1] === "watch" || argv[1] === "run" || argv[1] === "supervise")) {
  // Objective-loop tick/watch/supervise are async (lazy runtime import + periodic
  // loop). `watch`/`supervise` are long-running → wire graceful shutdown like
  // mcp-serve so an abort stops the loop cleanly (no orphaned timer).
  const ac = new AbortController();
  if ((argv[1] === "watch" || argv[1] === "run" || argv[1] === "supervise")) {
    const onSignal = (sig: NodeJS.Signals): void => {
      process.stderr.write(`h2a loop ${argv[1]}: received ${sig}, stopping\n`);
      ac.abort();
      setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
    };
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
      process.once(sig, () => onSignal(sig));
    }
  }
  runAsync(
    `loop ${argv[1]}`,
    runLoopEngineCli(argv, { stdout: process.stdout, stderr: process.stderr }, ac.signal)
  );
} else if (argv[0] === "status" && argv.includes("--write-bars")) {
  // The single background producer of every tmux status-bar file. The
  // installed surface only ever reads those files, so this loop is the one
  // place bar content is computed (see status-bar-writer.ts).
  const flags = parseFlagsFrom(1);
  const ac = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
    process.once(sig, () => ac.abort());
  }
  const root =
    flags.root ??
    process.env.H2A_ROOT ??
    join(homedir(), "h2a-workspace", ".h2a");
  runAsync("status --write-bars", (async () => {
    const { runStatusBarWriter } = await import("./status-bar-writer.js");
    return runStatusBarWriter(
      { root, signal: ac.signal },
      { stdout: process.stdout, stderr: process.stderr }
    );
  })());
} else if (
  argv[0] === "status" &&
  argv.some((token) =>
    token === "--bar" ||
    token === "--human" ||
    token === "--watch" ||
    token === "--tmux-window"
  )
) {
  const flags = parseFlagsFrom(1);
  const ac = new AbortController();
  if (flags.watch === "true") {
    const onSignal = (sig: NodeJS.Signals): void => {
      process.stderr.write(`h2a status: received ${sig}, stopping\n`);
      ac.abort();
    };
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as NodeJS.Signals[]) {
      process.once(sig, () => onSignal(sig));
    }
  }
  const root =
    flags.root ??
    process.env.H2A_ROOT ??
    join(homedir(), "h2a-workspace", ".h2a");
  runAsync("status", (async () => {
    const { runStatusSurfaceCli } = await import("./status-surface.js");
    const rc = await runStatusSurfaceCli(
      flags,
      { stdout: process.stdout, stderr: process.stderr },
      {
        root,
        signal: ac.signal,
        openTmuxWindow: async (tmuxSession: string) => {
          const packageName: string = "@sentropic/h2a-runtime";
          const runtime = (await import(packageName)) as {
            openStatusWindowForH2a?: (session: string) => boolean;
          };
          return runtime.openStatusWindowForH2a?.(tmuxSession) ?? false;
        }
      }
    );
    if (!argv.includes("--bar") && !argv.includes("--watch")) {
      try {
        const alertsPkg: string = "@sentropic/h2a-runtime/session-archive-alerts";
        const mod = (await import(alertsPkg)) as {
          readArchiveScheduleHealth?: () => unknown;
          formatArchiveScheduleResumeBannerLines?: (snapshot: unknown) => readonly string[];
        };
        if (mod.readArchiveScheduleHealth && mod.formatArchiveScheduleResumeBannerLines) {
          const snapshot = mod.readArchiveScheduleHealth();
          for (const line of mod.formatArchiveScheduleResumeBannerLines(snapshot)) {
            process.stderr.write(`h2a status: ${line}\n`);
          }
        }
      } catch {
        // Best-effort schedule banner emission never breaks human status exit code.
      }
      try {
        const trustPkg: string = "@sentropic/h2a-runtime/trust-alerts";
        const trustMod = (await import(trustPkg)) as {
          readTrustOwnerAlerts?: () => readonly unknown[];
          formatTrustOwnerAlertLines?: (alerts: readonly unknown[]) => readonly string[];
        };
        if (trustMod.readTrustOwnerAlerts && trustMod.formatTrustOwnerAlertLines) {
          for (const line of trustMod.formatTrustOwnerAlertLines(trustMod.readTrustOwnerAlerts())) {
            process.stderr.write(`h2a status: ${line}\n`);
          }
        }
      } catch {
        // Best-effort trust alert emission never breaks human status exit code.
      }
    }
    return rc;
  })());
} else if (__bareInteractiveRestore) {
  // ARCH.md §1 L3.2 (DEC-034 evolution) & ARCH.md:5: bare `h2a` in an
  // interactive owner TTY routes straight to the pane launcher in safe
  // consultation mode (`restore --lazy`) until L5 is delivered, without
  // loading the native CLI monolith or making any network/MCP calls.
  runAsync(
    "runtime:restore",
    dispatchRuntime({
      verb: "restore",
      argv: [
        process.argv[0] ?? "node",
        process.argv[1] ?? "h2a",
        ...BARE_INTERACTIVE_RESTORE_ARGS,
      ],
    }),
  );
} else if (shouldDispatchRuntime(argv)) {
  runAsync(`runtime:${argv[0]}`, dispatchRuntime());
} else if (argv[0] === "doctor" && argv[1] !== "no-tmp" && !argv.includes("--help") && !argv.includes("-h") && !argv.includes("--identity-quarantine") && !argv.includes("--skip-central")) {
  runAsync("doctor", (async () => {
    const flagVal = (name: string): string | undefined => {
      const eq = argv.find(a => a.startsWith(`--${name}=`));
      if (eq) return eq.slice(name.length + 3) || undefined;
      const idx = argv.indexOf(`--${name}`);
      const next = idx >= 0 ? argv[idx + 1] : undefined;
      return next && !next.startsWith("--") ? next : undefined;
    };
    const runtimeBase = flagVal("runtime-base");
    const paths = runtimeBase ? { runtimeBase } : {};
    let centralStatus: Record<string, unknown> | undefined;
    try {
      const { centralMcpMarkerPath, readCentralClientMarker } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery");
      const markerPath = centralMcpMarkerPath(paths);
      if (existsSync(markerPath)) {
        const marker = readCentralClientMarker(markerPath);
        const canonical = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
        const doctorRoot = flagVal("root") ?? process.env.H2A_ROOT ?? join(homedir(), ".h2a");
        if (typeof marker.root === "string" && canonical(marker.root) === canonical(doctorRoot)) {
          const { centralStatusReport } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/unmanaged-handover");
          centralStatus = await centralStatusReport(paths);
        }
      }
    } catch { centralStatus = undefined; }
    return runCli(argv, undefined, centralStatus ? { centralStatus: () => centralStatus } : {});
  })());
} else {
  const result = runCli(argv);
  if (result instanceof Promise) runAsync(argv[0] ?? "", result);
  else {
    process.exitCode = result;
    if (
      result === 0 &&
      argv[0] === "status" &&
      !argv.includes("--help") &&
      !argv.includes("-h")
    ) {
      runAsync(
        "status:archive-alerts",
        (async () => {
          try {
            const alertsPkg: string = "@sentropic/h2a-runtime/session-archive-alerts";
            const mod = (await import(alertsPkg)) as {
              readClaudeArchiveAlerts?: () => Array<{
                readonly severity: "warning" | "error";
                readonly message: string;
              }>;
              formatArchiveAlertLine?: (alert: {
                readonly severity: "warning" | "error";
                readonly message: string;
              }) => string;
              readArchiveScheduleHealth?: () => unknown;
              formatArchiveScheduleStatusLines?: (snapshot: unknown) => readonly string[];
            };
            const alerts = mod.readClaudeArchiveAlerts?.() ?? [];
            for (const alert of alerts) {
              const formatted = mod.formatArchiveAlertLine
                ? mod.formatArchiveAlertLine(alert)
                : alert.message;
              process.stderr.write(`h2a status: ${formatted}\n`);
            }
            if (mod.readArchiveScheduleHealth && mod.formatArchiveScheduleStatusLines) {
              const schedSnapshot = mod.readArchiveScheduleHealth();
              for (const line of mod.formatArchiveScheduleStatusLines(schedSnapshot)) {
                process.stderr.write(`h2a status: ${line}\n`);
              }
            }
            const trustPkg: string = "@sentropic/h2a-runtime/trust-alerts";
            const trustMod = (await import(trustPkg)) as {
              readTrustOwnerAlerts?: () => readonly unknown[];
              formatTrustOwnerAlertLines?: (alerts: readonly unknown[]) => readonly string[];
            };
            if (trustMod.readTrustOwnerAlerts && trustMod.formatTrustOwnerAlertLines) {
              for (const line of trustMod.formatTrustOwnerAlertLines(trustMod.readTrustOwnerAlerts())) {
                process.stderr.write(`h2a status: ${line}\n`);
              }
            }
          } catch {
            // Optional peer runtime or read error never breaks core status exit 0.
          }
          return result;
        })(),
      );
    }
  }
}
