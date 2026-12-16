# @sentropic/cli

The public Sentropic umbrella CLI (`stp`, alias `sentropic`), built and owned in `rhanka/h2a`.
`h2a` remains unchanged as the engineering and agent orchestration CLI; `stp` restores the
historical `@sentropic/cli@0.5.0` umbrella contract and provides the entry point for the
CLI1–CLI7 delivery plan.

## Usage

```bash
stp --help | -h            # List registered subcommands
stp --version | -v         # Print CLI version and registered subcommand versions
stp commands [--json]      # Inspect the historical/planned command compatibility inventory
stp <subcommand> [args...] # Dispatch to an installed or federated subcommand
```

Both `stp` and `sentropic` point to `./bin/stp.mjs` and share the exact same dispatcher,
help, version, compatibility inventory, exit codes, and federation behaviour.

## Historical `stp h2a` delegation

When `@sentropic/h2a` is installed, `stp h2a <argv>` verifies the installed package's name
and pinned version, resolves `bin.h2a` strictly inside the package root (no `PATH` lookup,
no shell), and executes it with the current Node binary (`process.execve` on POSIX TTYs;
detached single-relay `SIGINT`/`SIGTERM` forwarding when non-TTY).

## Federation contract (0.5.0 compatible)

- Cross-repo federation roster (`FEDERATION_MANIFEST`, 6 entries): `agent-stats`, `design`,
  `h2a`, `knowledge`, `remote`, `track`.
- Conditional in-repo/optional wiring: `app` (`@sentropic/build-cli`), `focus` (`@sentropic/focus/cli`).
- Bare-verb alias: `report` -> `track report` (only when `track` is registered).
- Absent-vs-broken policy: true absence (`ERR_MODULE_NOT_FOUND` / `ERR_PACKAGE_PATH_NOT_EXPORTED`)
  is silently skipped; installed-but-broken modules fail loudly with exit code `1`.

## Compatibility inventory

See [docs/cli-compatibility-inventory.md](../../docs/cli-compatibility-inventory.md) or run
`stp commands --json`.

## Release policy (CLI1)

Target version in `package.json` is `0.6.0-pre.1` for local preview dry runs only.
No npm publication happens in CLI1; npm `latest` remains unchanged until qualification.
