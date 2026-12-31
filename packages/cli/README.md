# @sentropic/cli

The public Sentropic umbrella CLI (`stp`, alias `sentropic`), built and owned in `rhanka/h2a`.
`h2a` remains unchanged as the engineering and agent orchestration CLI; `stp` restores the
historical `@sentropic/cli@0.5.0` umbrella contract and provides the entry point for the
CLI1–CLI7 delivery plan.

## Usage

```bash
stp                        # Show help
stp --help | -h            # List registered subcommands
stp --version | -v         # Print CLI version and registered subcommand versions
stp commands [--json]      # Inspect the historical/planned command compatibility inventory
stp <subcommand> [args...] # Dispatch to an installed or federated subcommand
```

Both `stp` and `sentropic` point to `./bin/stp.mjs` and share the exact same dispatcher,
help, version, compatibility inventory, exit codes, and federation behaviour.

The terminal agent is `h2a stp`: this package no longer chats with a gateway itself.

## Historical `stp h2a` delegation

When `@sentropic/h2a` is installed, `stp h2a <argv>` verifies the installed package's name
and pinned version, resolves `bin.h2a` strictly inside the package root (no `PATH` lookup,
no shell), and executes it with the current Node binary (`process.execve` on POSIX TTYs;
detached single-relay `SIGINT`/`SIGTERM` forwarding when non-TTY).

## Federation contract (0.5.0 compatible)

- Runtime / built-in subcommands available on every clean install:
  - `app` (`@sentropic/build-cli`, normal runtime dependency).
  - `surface` (built-in, restored from `0.5.0`; deprecated and replaced by `stp git` in CLI3/CLI4).
  - `commands` (built-in compatibility inventory).
- Cross-repo federation roster (`FEDERATION_MANIFEST`, 6 entries): `agent-stats`, `design`,
  `h2a`, `knowledge`, `remote`, `track`.
- Conditional in-repo/optional wiring: `focus` (`@sentropic/focus/cli`).
- Bare-verb alias: `report` -> `track report` (only when `track` is registered).
- Absent-vs-broken policy: entrypoints are resolved separately from module evaluation. True
  absence during resolution (`ERR_MODULE_NOT_FOUND` / `ERR_PACKAGE_PATH_NOT_EXPORTED`) is
  silently skipped; evaluation errors (including missing transitive dependencies), invalid module
  shapes, and unreadable/malformed installed `@sentropic/h2a` manifests fail loudly with exit
  code `1`.
- Minimum Node.js runtime: `>=22.15.0` (required for POSIX TTY `process.execve` delegation).

## Compatibility inventory

See [docs/cli-compatibility-inventory.md](../../docs/cli-compatibility-inventory.md) or run
`stp commands --json`.

## Release policy (CLI1)

Target version in `package.json` is `0.6.0-pre.1` for local preview dry runs only.
No npm publication happens in CLI1; npm `latest` remains unchanged until qualification.
