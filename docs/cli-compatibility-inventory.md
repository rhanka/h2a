# `@sentropic/cli` Compatibility Inventory (CLI1)

Evidence sources audited before changing any public behaviour:
- Historical git tree: `rhanka/sentropic` commit `3f747e626c^:packages/cli/` (27 files, including unit and characterization tests).
- Published npm tarball: `@sentropic/cli@0.5.0` (`shasum ffec53aaf4ab95288c3aa31f96ca158b1aeeb92c`, 54 files). Diff against `3f747e626c^:packages/cli/` is empty across all source and manifest files.
- Binding architecture plan: `CLI1–CLI7` delivery plan (`stp` + `sentropic` restored in `rhanka/h2a`, `h2a` unchanged, zero duplicated auth code, target version `0.6.0-pre.1` without publication).
- Binding architectural review rulings (PR #1019 review, Round 2).

## Command & Flag Ledger

| Command / Flag | Status | Origin | Target Lot | Summary & Reason |
|---|---|---|---|---|
| `--help`, `-h`, bare invocation | `implemented` | `0.5.0` | `CLI1` | Prints umbrella help and registered subcommands; exit `0`. |
| `--version`, `-v` | `implemented` | `0.5.0` | `CLI1` | Prints `stp <version>` plus each registered subcommand version; exit `0`. |
| `commands [--json]` | `implemented` | `cli1` | `CLI1` | Built-in CLI1 compatibility inventory (human table or machine-readable JSON). |
| `agent-stats` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/agent-stats/cli` when installed. |
| `app` | `implemented` | `0.5.0` | `CLI1` | Provided by normal runtime dependency `@sentropic/build-cli` (`runAppCli`) so every clean install ships `app`; hosted `stp app list` planned in CLI2. |
| `design` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/design-system-skills/cli` when installed. |
| `focus` | `implemented` | `0.5.0` | `CLI1` | Conditionally wired via `@sentropic/focus/cli` when installed (0.5.0 contract). |
| `h2a` | `implemented` | `0.5.0` | `CLI1` | Delegates to the verified, pinned installed `@sentropic/h2a` binary without `PATH` lookup (falls back to `@sentropic/h2a/cli` if provided). |
| `knowledge` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/graphify/cli` when installed; superseded long-term by `stp git` / `stp memory`. |
| `remote` | `implemented` | `0.5.0` | `CLI1` | Federated via `sentropic-remote/cli` when installed; hosted `stp remote status` planned in CLI6. |
| `report` | `implemented` | `0.5.0` | `CLI1` | Bare-verb alias for `stp track report` when `track` is registered; falls through to unknown subcommand when `track` is absent. |
| `surface` | `implemented` (`deprecated`) | `0.5.0` | `CLI1` | **Deprecated, replaced by `stp git` in CLI3/CLI4.** Restored verbatim from `0.5.0` (`runSurfaceCli`: `validate`, `build [--refresh]`, JSON/YAML manifest parsing) so the public 0.5.0 contract is preserved until its replacement ships. |
| `track` | `implemented` | `0.5.0` | `CLI1` | Federated via `@sentropic/track/cli` when installed. |
| `login` | `planned` | `plan` | `CLI2` | Authenticate with Sentropic via the extracted shared auth package (zero duplicated auth code). |
| `logout` | `planned` | `plan` | `CLI2` | Revoke and clear Sentropic session via the extracted shared auth package. |
| `whoami` | `planned` | `plan` | `CLI2` | Show active Sentropic identity and workspace binding via the extracted shared auth package. |
| `profile` | `planned` | `plan` | `CLI2` | Manage isolated Sentropic profiles and federations. |
| `doctor` | `planned` | `plan` | `CLI2` | Run redacted diagnostics across auth, runtime, and federation. |
| `git` | `planned` | `plan` | `CLI3` | Local and durable engram Git Live indexing, status, log, watch, and query (CLI3/CLI4/CLI6). |
| `memory` | `planned` | `plan` | `CLI6` | Search Sentropic memory (requires CLI5 server interfaces). |
| `pages` | `planned` | `plan` | `CLI6` | List and open Sentropic Pages (requires CLI5 server interfaces). |
| `harness` | `removed` | `0.5.0-gated` | — | Never published as a standalone federated CLI (`GATED_D7` placeholder in 0.5.0); remains excluded from `FEDERATION_MANIFEST` (`h2a harness` remains under `h2a`). |

## Exit-Code Contract

- `0`: `--help`, `-h`, bare invocation, `--version`, `-v`, `commands [--json]`, `surface` / `app` help or success, or delegated subcommand exit `0`.
- `1`: Unknown subcommand, planned (not-yet-implemented) subcommand, removed subcommand, or installed-but-broken plugin resolution/evaluation/shape/registration failure (including missing transitive dependencies inside an installed plugin or errors reading/parsing an installed `@sentropic/h2a` package).
- Delegated subcommands (`track`, `agent-stats`, `focus`, `h2a`, etc.) propagate their exact exit code (and signal termination for `h2a`).

## Architectural Rulings for Later Lots (CLI2–CLI7)

Recorded from the binding PR #1019 architectural review:

1. **`h2a stp` deprecation (CLI7, not converged in CLI2)**:
   - The existing `h2a stp` command is a legacy session launcher supporting `-c` and `-r`, not merely an alias to the umbrella CLI.
   - **CLI2**: leave `h2a stp` unchanged.
   - **CLI7**: migrate session continuation/resumption to a distinct `h2a session` interface, then deprecate `h2a stp` with an explicit migration path. `stp` is the canonical ecosystem umbrella.
2. **CLI2 authentication dependency (extracted lightweight shared auth package)**:
   - `@sentropic/cli` must **not** take a permanent direct dependency on the full `@sentropic/h2a-runtime` package (which pulls in AWS SDK, Hono, cluster-mesh, engram, LLM gateway, and `node-pty` and does not export a public `./sentropic/cli` entry).
   - **CLI2**: extract shared auth, configuration, token storage, OAuth/PKCE, and refresh logic into a lightweight shared authentication package with a reusable command/runtime interface.
   - `@sentropic/cli` depends on that shared auth package **directly** (not optionally), and both `h2a cluster login|logout|status` and `stp login`/`logout`/`whoami` consume the same implementation — preserving a single authentication authority while keeping clean installs of `@sentropic/cli` self-contained without requiring `@sentropic/h2a`. The retired `h2a sentropic` spelling has no command left (it exits 2).
3. **CLI lot grouping vs. 150-line production gate**:
   - **Binding plan wins — no artificial micro-PR splitting.** CLI1–CLI7 stay grouped by independently demonstrable capability with no arbitrary line ceiling.
   - Retain the 150-line production gate (`scripts/check-prod-lines.mjs`) for unrelated PRs.
   - Introduce a **narrow, auditable exemption** for approved CLI-lot PRs (governed separately outside the CLI PRs themselves, e.g. via maintainer-controlled PR label or checked-in governance allowlist; if repository governance refuses the exemption, explicitly amend the delivery plan first).
   - Note for CLI1: restoring the full `0.5.0` `surface` implementation pushes CLI1 above 150 added production lines; the gate exemption is intentionally not self-granted inside PR #1019 and is reported for governance handling.
