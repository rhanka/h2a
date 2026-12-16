# `@sentropic/cli` Compatibility Inventory (CLI1)

Evidence sources audited before changing any public behaviour:
- Historical git tree: `rhanka/sentropic` commit `3f747e626c^:packages/cli/` (27 files, including unit and characterization tests).
- Published npm tarball: `@sentropic/cli@0.5.0` (`shasum ffec53aaf4ab95288c3aa31f96ca158b1aeeb92c`, 54 files). Diff against `3f747e626c^:packages/cli/` is empty across all source and manifest files.
- Binding architecture plan: `CLI1–CLI7` delivery plan (`stp` + `sentropic` restored in `rhanka/h2a`, `h2a` unchanged, zero duplicated auth code, target version `0.6.0-pre.1` without publication).

## Command & Flag Ledger

| Command / Flag | Status | Origin | Target Lot | Summary & Reason |
|---|---|---|---|---|
| `--help`, `-h`, bare invocation | `implemented` | `0.5.0` | `CLI1` | Prints umbrella help and registered subcommands; exit `0`. |
| `--version`, `-v` | `implemented` | `0.5.0` | `CLI1` | Prints `stp <version>` plus each registered subcommand version; exit `0`. |
| `commands [--json]` | `implemented` | `cli1` | `CLI1` | Built-in CLI1 compatibility inventory (human table or machine-readable JSON). |
| `agent-stats` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/agent-stats/cli` when installed. |
| `app` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/build-cli` (`runAppCli`) when installed; hosted `stp app list` planned in CLI2. |
| `design` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/design-system-skills/cli` when installed. |
| `focus` | `implemented` | `0.5.0` | `CLI1` | Conditionally wired via `@sentropic/focus/cli` when installed (0.5.0 contract). |
| `h2a` | `implemented` | `0.5.0` | `CLI1` | Delegates to the verified, pinned installed `@sentropic/h2a` binary without `PATH` lookup (falls back to `@sentropic/h2a/cli` if provided). |
| `knowledge` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/graphify/cli` when installed; superseded long-term by `stp git` / `stp memory`. |
| `remote` | `implemented` | `0.5.0` | `CLI1` | Federated via `sentropic-remote/cli` when installed; hosted `stp remote status` planned in CLI6. |
| `report` | `implemented` | `0.5.0` | `CLI1` | Bare-verb alias for `stp track report` when `track` is registered; falls through to unknown subcommand when `track` is absent. |
| `track` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/track/cli` when installed. |
| `login` | `planned` | `plan` | `CLI2` | Authenticate with Sentropic by reusing `h2a sentropic login` (zero duplicated auth code). |
| `logout` | `planned` | `plan` | `CLI2` | Revoke and clear Sentropic session by reusing `h2a sentropic logout`. |
| `whoami` | `planned` | `plan` | `CLI2` | Show active Sentropic identity and workspace binding (reuses `h2a sentropic status`). |
| `profile` | `planned` | `plan` | `CLI2` | Manage isolated Sentropic profiles and federations. |
| `doctor` | `planned` | `plan` | `CLI2` | Run redacted diagnostics across auth, runtime, and federation. |
| `git` | `planned` | `plan` | `CLI3` | Local and durable engram Git Live indexing, status, log, watch, and query (CLI3/CLI4/CLI6). |
| `memory` | `planned` | `plan` | `CLI6` | Search Sentropic memory (requires CLI5 server interfaces). |
| `pages` | `planned` | `plan` | `CLI6` | List and open Sentropic Pages (requires CLI5 server interfaces). |
| `surface` | `removed` | `0.5.0` | — | Removed when `@sentropic/cli` moved to `rhanka/h2a`; graphify `graph.json` surface building is replaced by engram Git Live (`stp git`, CLI3–CLI4). |
| `harness` | `removed` | `0.5.0-gated` | — | Never published as a standalone federated CLI (`GATED_D7` placeholder in 0.5.0); remains excluded from `FEDERATION_MANIFEST` (`h2a harness` remains under `h2a`). |

## Exit-Code Contract

- `0`: `--help`, `-h`, bare invocation, `--version`, `-v`, `commands [--json]`, or delegated subcommand exit `0`.
- `1`: Unknown subcommand, planned (not-yet-implemented) subcommand, removed subcommand, or installed-but-broken federated plugin load/shape/registration failure.
- Delegated subcommands (`track`, `agent-stats`, `focus`, `h2a`, etc.) propagate their exact exit code (and signal termination for `h2a`).
