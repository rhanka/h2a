import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BIN = join(REPO_ROOT, "packages", "h2a", "dist", "bin.js");
// Updated for L1: the new `h2a_read_payload` tool appears in the help's
// "MCP tools:" line (+18 bytes → 13,202), a legitimate public-surface change.
// Updated for L2: the new `h2a_identity_status` tool joins the same line
// (+21 bytes → 13,223), a legitimate public-surface change.
// Updated for muse-host (4232fc52): the core (runtime-absent) help gains the `muse`
// host. The +36 bytes are entirely in cli.ts `renderCliHelp`: the `|muse` alternative
// on the host setup / host plugin / connect / install-skills usage lines, the "agy and
// muse are poll-only" note, and the `Hosts:` line from CLI_HOSTS. It is NOT the
// cli-help-groups spelling (that lives in h2a-runtime and never reaches the core help),
// and the RUNTIME_VERBS `muse` entry does not affect this stream either.
// Drive consent adds exactly five MCP names (+132 bytes). Removing those names
// recovers the previous 13,259-byte stream and its SHA-256 byte-for-byte.
// Updated for the auto-upgrade redesign (DEC-107, 0.97.8): the `mcp-serve` usage
// line replaces the stale "self-updates + restarts in place" wording (which the
// stdio boot path never did) with the accurate staged-swap / applies-next-launch
// description (+102 bytes), and the `h2a upgrade` line's stale "bare: npm i -g …"
// becomes "bare: non-destructive staged self-update" (+4 bytes). Both are entirely
// in cli.ts `renderCliHelp`; no MCP tool names change.
// cluster-mesh 0.98 adds ` [--backend local|cluster-mesh]` to the `send` and `mcp-serve` usage lines
// (+62 bytes). Removing both occurrences recovers main's 13,497-byte stream and its SHA-256.
// Explicit launch-index maintenance adds 90 bytes to core help.
// Updated for the vibe host (feat/0.98.x-vibe-mesh-train): the core (runtime-absent) help gains
// the `vibe` host. The +32 bytes are entirely in cli.ts: four `|vibe` alternatives on the host
// setup / host plugin / connect / install-skills usage lines (+20), the poll-only note
// "agy, muse and vibe are poll-only" (+6), and the `Hosts:` line from CLI_HOSTS (+6).
// Updated for the vibe plugin surface (same train): the host plugin note is reworded — vibe
// records via a post_agent hook in ~/.vibe/hooks.toml and only agy and muse stay poll-only
// (+52 bytes, cli.ts renderCliHelp only). Removing the vibe insertions recovers the
// launch-index-era 13,649-byte stream and its SHA-256.
// Native equipment adds the registry transition, strict Vibe write policy and
// doctor host/skip/guard/lifecycle flags (+134 bytes); all routing checks stay exact.
// Updated for the interim direct Vibe MCP entry (owner 16/10, derogation spec-astra-v9 O7.2):
// host setup usage line documents Vibe --write (interim direct) / --remove (migration)
// instead of refusing every --write (+77 bytes, cli.ts renderCliHelp only).
// Portable Focus adds exactly two usage lines (+183 bytes). Removing just those
// lines restores the previous 13,944-byte stream and SHA-256 byte-for-byte.
// Manual edit returns add one usage line (+102 bytes): `h2a focus feedback
// retain|apply` with its retained-baseline note. Removing it recovers the
// previous 14,127-byte stream and SHA-256 byte-for-byte.
// Workspace scope opt-in adds three selection flags and default/qualification
// wording (+182 bytes). Removing those changes restores the 14,229-byte stream.
// Integrated head (LOT-3/LOT-5 registry verbs): the core help gains the
// `registry catalog`, `registry bootstrap` and `hosted-lock` usage lines
// (+501 bytes).
// Focus MCP tools (Lot L1): `MCP tools:` line gains `, h2a_focus_build, h2a_focus_template` (+37 bytes).
// Focus artifact gate (Lot FA-H1): adds `h2a focus check` usage line (+110 bytes) and `, h2a_focus_check` in `MCP tools:` (+17 bytes) = +127 bytes.
// Track owner table (Lot 2): Track facade line gains ` · h2a demand` (+14 bytes).
// MCP refactor L1: adds `h2a central compact` usage line (+165 bytes).
// Focus async build (track 01M8C3NBFTSVD1W2P3Q9F5X2HA): `MCP tools:` line gains
// `, h2a_focus_submit_build, h2a_focus_build_result` (+47 bytes).
// MCP robustness (01M89T9VJ6SWG9B8DSD6RKQJJ0): `h2a registry bootstrap` usage line
// adds `|rotate`, `[--mechanism file|plugin]`, optional `--config`, and lock rotation (+53 bytes).
// Doctor targeted repair (lot B, #976): the single `h2a doctor` usage line is
// rewrapped and gains the `h2a doctor --repair --host <claude|codex> [--dry-run]
// (--backup-and-replace <path> | --preserve <path>)` line (+168 bytes, cli.ts
// renderCliHelp only). Restoring the previous single doctor line recovers the
// previous 17,256-byte stream and its SHA-256 byte-for-byte.
// Remote identity (increment 1): adds `h2a remote identity [--config-dir <path>] [--json]`
// (+53 bytes, cli.ts renderCliHelp only).
// Remote identity --create (increment 2): adds `[--create]` (+11 bytes, cli.ts renderCliHelp only).
// Conductor operator grant (#1230, 2f5ba28c0): adds `h2a conductor grant` (+302 bytes) and
// `h2a conductor revoke` (+189 bytes) usage lines (+491 bytes, cli.ts renderCliHelp) plus
// `, h2a_conductor_grant, h2a_conductor_revoke` in `MCP tools:` (+43 bytes, mcp.ts) = +534 bytes.
// PR-H1 / A2 (B4): remote control enabled by default (+1541 bytes: 8 remote verbs shown,
// `enrol` line and `needs H2A_REMOTE_CONTROL=1` removed).
// Combined delta over 17,719-byte merge-base stream: +2075 bytes (= 19,794 bytes).
// cluster-mesh 0.58.0: adds `, cluster_mesh_accounts` in `MCP tools:` (+23 bytes, mcp.ts).
const CORE_HELP_SHA256 = "7b090a3c268d1cebd27a36865297fc915dd073488213c047cae994a10433e442";

const RUNTIME_MISSING =
  "ce verbe requiert le runtime h2a (sessions / k8s / tunnel).\n" +
  "  Répare l'installation lockstep : npm i -g @sentropic/h2a@latest\n";

function writeRuntimeLoader(dir) {
  const loader = join(dir, "runtime-loader.mjs");
  writeFileSync(
    loader,
    `import { appendFileSync } from "node:fs";

const mode = process.env.H2A_GOLDEN_RUNTIME_MODE;
const marker = process.env.H2A_GOLDEN_RUNTIME_MARKER;

function missing(message) {
  const error = new Error(message);
  error.code = "ERR_MODULE_NOT_FOUND";
  return error;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@sentropic/h2a-runtime" || specifier.startsWith("@sentropic/h2a-runtime/")) {
    if (marker) appendFileSync(marker, "runtime\\n");
    if (mode === "missing") throw missing("Cannot find package " + specifier);
    if (mode === "incompatible") {
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent(
          "export const H2A_RUNTIME_CLI_API_VERSION = 2; export async function dispatchH2a() { return 99; }"
        )
      };
    }
    if (mode === "transitive-missing") {
      return {
        shortCircuit: true,
        url: "data:text/javascript," + encodeURIComponent("import 'h2a-golden-transitive-missing';")
      };
    }
  }
  if (specifier === "h2a-golden-transitive-missing") {
    throw missing("Cannot find package h2a-golden-transitive-missing");
  }
  return nextResolve(specifier, context);
}
`,
    "utf8"
  );
  return loader;
}

function runBinary(args, mode, entry = BIN) {
  const sandbox = mkdtempSync(join(tmpdir(), "h2a-dispatch-golden-"));
  try {
    const marker = join(sandbox, "runtime-imports.log");
    const loader = writeRuntimeLoader(sandbox);
    const result = spawnSync(
      process.execPath,
      ["--no-warnings", "--experimental-loader", loader, entry, ...args],
      {
        cwd: sandbox,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: sandbox,
          H2A_ROOT: join(sandbox, "bus"),
          REMOTE_CLI_CONFIG_HOME: sandbox,
          H2A_GOLDEN_RUNTIME_MODE: mode,
          H2A_GOLDEN_RUNTIME_MARKER: marker
        }
      }
    );
    assert.equal(result.error, undefined, result.error?.message);
    return {
      exit: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      runtimeImported: existsSync(marker),
      configHomeCreated: existsSync(join(sandbox, ".config", "sentropic"))
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function assertCoreHelp(result) {
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.runtimeImported, false);
  assert.equal(result.configHomeCreated, false);
  // A SHA-256 commitment is an exact, compact golden for the help stream; the
  // durable report records this value and its byte length.
  assert.equal(createHash("sha256").update(result.stdout).digest("hex"), CORE_HELP_SHA256);
  // 13,391 + 102 (mcp-serve wording) + 4 (h2a upgrade wording) for DEC-107 (0.97.8),
  // + 62 for the two 0.98 ` [--backend local|cluster-mesh]` usage flags,
  // + 90 for the explicit launch-index maintenance wording,
  // + 32 for the vibe host (four `|vibe` usage alternatives, poll-only note, Hosts line),
  // + 52 for the vibe plugin surface (post_agent hook note replacing the poll-only listing),
  // + 77 for the interim direct Vibe MCP entry (owner 16/10, derogation O7.2):
  // the host setup usage line now documents Vibe --write/--remove instead of refusing every --write.
  // + 183 for h2a focus build/template; existing help and dispatch stay identical.
  // + 102 for the h2a focus feedback retain|apply usage line.
  // + 182 for workspace scope opt-in flags and default/qualification wording.
  // + 28 for the LOT-1 H4 upgrade surface (0.98.8): the `h2a upgrade` usage
  // line now documents the single H4 command instead of the legacy staged path.
  // + 501 for the LOT-3/LOT-5 registry verbs.
  // + 37 for `, h2a_focus_build, h2a_focus_template` in the MCP tools line (Lot L1).
  // + 127 for `h2a focus check` usage line (+110) and `, h2a_focus_check` in MCP tools (+17) (Lot FA-H1).
  // + 14 for ` · h2a demand` in the Track facade line (Track owner table Lot 2).
  // + 165 for `h2a central compact` usage line (MCP refactor L1).
  // + 48 for `, h2a_focus_submit_build, h2a_focus_build_result` in the wrapped MCP tools line.
  // + 53 for `h2a registry bootstrap ... rotate` + `[--mechanism file|plugin]`.
  // + 233 for the `h2a central handover` usage line and
  // `, h2a_central_status, h2a_central_handover` in the wrapped MCP tools line.
  // + 262 for the doctor `--identity-quarantine [--apply] [--include-slot]` usage wording.
  // + 345 for the browser tool names in the MCP tools line.
  // + 128 for `h2a doctor no-tmp [--audit]`.
  // + 190 for the subcontractor harness (B1c): the `h2a subcontractor --help` usage
  // line (+78) plus `, h2a_trust, h2a_subcontractor_hooks, h2a_subcontractor_seats,
  // h2a_subcontractor_launch, h2a_subcontractor_audit` in the wrapped MCP tools line (+112).
  // + 243 for the owner grant usage line and h2a_identity_quarantine tool name.
  // + 168 for the rewrapped `h2a doctor` line plus the targeted
  // `--repair --host [--dry-run] (--backup-and-replace | --preserve)` line (lot B, #976).
  // + 53 for `h2a remote identity [--config-dir <path>] [--json]` (increment 1).
  // + 11 for `[--create]` on `h2a remote identity` (increment 2).
  // + 116 for the `h2a sessions --muse` usage line.
  // - 94 for the claim-based conductor help line (#1098).
  // + 534 for conductor operator grant/revoke (#1230, 2f5ba28c0): +302 grant line,
  // +189 revoke line, +43 `, h2a_conductor_grant, h2a_conductor_revoke` in MCP tools.
  // + 1541 for PR-H1 / A2 (B4): remote control verbs shown by default (no `enrol`, no `needs H2A_REMOTE_CONTROL=1`).
  // + 70 for `h2a remote off`: an older agent stops every shared session.
  // + 130 for `--all` on `h2a remote off` (+56) and `h2a remote on` (+74).
  assert.equal(Buffer.byteLength(result.stdout), 20206);
}

function assertMissingRuntime(result, firstToken) {
  assert.deepEqual(result, {
    exit: 127,
    stdout: "",
    stderr: `h2a ${firstToken}: ${RUNTIME_MISSING}`,
    runtimeImported: true,
    configHomeCreated: false
  });
}

test("core package loads with the runtime and all its subpaths absent", () => {
  const entry = fileURLToPath(import.meta.resolve("@sentropic/h2a"));
  const result = runBinary([], "missing", entry);
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.runtimeImported, false);
});

test("native init and focus serve help start without the runtime peer", () => {
  for (const args of [["init"], ["focus", "serve", "--help"]]) {
    const result = runBinary(args, "missing");
    assert.equal(result.exit, 0, result.stderr);
    assert.equal(result.runtimeImported, false);
  }
});

test("binary golden: core help spellings stay local with the runtime absent", () => {
  for (const args of [["help"], ["--help"], ["-h"]]) {
    assertCoreHelp(runBinary(args, "missing"));
  }
});

test("binary golden: bare h2a remains core help with the runtime absent", () => {
  assertCoreHelp(runBinary([], "missing"));
});

test("binary golden: run help spellings attempt the lazy runtime before help", () => {
  assertMissingRuntime(runBinary(["run", "--help"], "missing"), "run");
  assertMissingRuntime(runBinary(["run", "-h"], "missing"), "run");
});

test("binary golden: selector-less run and frozen --resume take the broad loader bucket", () => {
  assertMissingRuntime(runBinary(["run"], "missing"), "run");
  assertMissingRuntime(runBinary(["--resume"], "missing"), "--resume");
});

test("binary golden: leading options and terminators are runtime-routed", () => {
  assertMissingRuntime(runBinary(["--root", "/isolated", "status"], "missing"), "--root");
  assertMissingRuntime(runBinary(["--"], "missing"), "--");
  assertMissingRuntime(runBinary(["-hv"], "missing"), "-hv");
});

test("binary golden: loader ambiguity is pinned separately from API incompatibility", () => {
  assert.deepEqual(runBinary(["run"], "incompatible"), {
    exit: 64,
    stdout: "",
    stderr:
      "h2a run: runtime incompatible — runtime CLI API 2 is incompatible; expected 1.\n" +
      "  Mets à jour l'installation lockstep : h2a upgrade\n",
    runtimeImported: true,
    configHomeCreated: false
  });
  assertMissingRuntime(runBinary(["run"], "transitive-missing"), "run");
});

test("parser golden: runtime routing keeps run, leading options, and terminators out of core", async () => {
  const { shouldDispatchRuntime } = await import("../dist/bin-routing.js");
  for (const argv of [
    ["run"],
    ["run", "notacli"],
    ["--resume"],
    ["--root", "/isolated", "status"],
    ["--"],
    ["-hv"]
  ]) {
    assert.equal(shouldDispatchRuntime(argv), true, argv.join(" "));
  }
});

test("parser golden: every Track facade verb remains core-routed", async () => {
  const { shouldDispatchRuntime } = await import("../dist/bin-routing.js");
  const { TRACK_FACADE_VERBS } = await import("../dist/cli.js");
  assert.ok(TRACK_FACADE_VERBS.has("demand"), "demand must remain in TRACK_FACADE_VERBS");
  for (const verb of TRACK_FACADE_VERBS) {
    assert.equal(shouldDispatchRuntime([verb]), false, verb);
  }
});

test("source-trace golden: unknown run selector remains an unvalidated executable fallback", () => {
  const runtime = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "index.ts"), "utf8");
  const tmux = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "tmux.ts"), "utf8");
  const nativeHost = readFileSync(join(REPO_ROOT, "packages", "h2a-runtime", "src", "native-host.ts"), "utf8");

  assert.match(runtime, /function localCliCommand\(profile: string\): string \{\s*return LOCAL_CLI\[profile\] \?\? profile;/);
  assert.match(runtime, /\.command\("run <profile> \[path\]"\)/);
  assert.match(runtime, /\.command\("run <profile> \[path\]"\)(?:(?!\.command\()[\s\S])*?const command = localCliCommand\(profile\);/);
  assert.match(runtime, /\.command\("run <profile> \[path\]"\)(?:(?!\.command\()[\s\S])*?enrollFromRun\(\{\s*profile,/);
  assert.match(tmux, /if \[ -t 0 \]; then exec \/bin\/bash -l; else exit "\$code"; fi/);
  assert.match(nativeHost, /if \(opts\.tmux === true\) return "local-tmux";/);
  assert.match(nativeHost, /return "native";/);
});
