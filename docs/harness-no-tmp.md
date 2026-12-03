# Workspace temporary files

H2A uses `<repo>/tmp/.h2a-tmp/<scope>` for temporary files and delegated worktrees.
Set `H2A_SESSION_SCRATCHPAD` to an absolute, private session directory to place those
scopes under `<scratchpad>/.h2a-tmp`. H2A sets `TMPDIR`, `TMP` and `TEMP` on agent
launches. The runtime checks the requested path and resolves existing ancestors
before creating a directory or worktree. Linux tests and Muse outer isolation
cover the system temporary directory with a read-only mount. Muse binds its own
writable scoped directory into the namespace.

System Unix sockets used by launchers and CLIs may stay in the current user's
`/run/user/<uid>` runtime directory, including the D-Bus and desktop session
sockets provided there. A configured private `XDG_RUNTIME_DIR` outside the system
temporary directory is also supported for socket placement. The native terminal
and tmux socket directories fall back to a repo-local path when a system runtime
directory is unavailable. Existing tmux servers whose socket is under `/tmp`
must be addressed from a session that uses a supported socket location.

Run `h2a doctor no-tmp` from the conductor's checkout or call
`h2a_doctor_no_tmp` with an empty argument object on its attached MCP server.
The check reads the local Linux process table for the current user. It uses
working directories, the H2A launch workspace marker and process ancestry to
attribute references. A check from the primary checkout also includes its
registered Git worktrees. The report gives PIDs, process names, temporary
environment variables and paths found in current directories, descriptors or
memory mappings. The CLI exits 0 for `OK`, 1 for `OFFENDERS`, and 2 for
`UNAVAILABLE`. An orphaned file with no current process or registered
worktree cannot be attributed to a conductor by this check.
