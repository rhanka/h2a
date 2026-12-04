# Workspace temporary files

```text
No harness work may read or write the host's /tmp (or the host OS temp dir when it resolves to /tmp): lanes, scratch and tests use <repo>/tmp/.h2a-tmp/<scope> or the session scratchpad, and TMPDIR/TMP/TEMP of every spawned CLI point there. A private tmpfs mounted on /tmp inside a sandbox (bwrap namespace or Pod) is allowed, because it is not the host's /tmp and is discarded with the sandbox.
```

H2A uses `<repo>/tmp/.h2a-tmp/<scope>` for temporary files and delegated worktrees.
Set `H2A_SESSION_SCRATCHPAD` to an absolute, private session directory to place those
scopes under `<scratchpad>/.h2a-tmp`. Claude, Codex, Muse, Vibe and AGY receive
the same `TMPDIR`, `TMP` and `TEMP` through MCP `h2a_run`, CLI `run` and
`delegate`. The shell wrappers restore those values after login initialization.
`mktemp` and TSX use the inherited directory. H2A uses a private `home` under
the scope if the supplied `HOME` resolves to host temp or is missing. Terminal
attach receipts live in the `attach` scope and are removed when attach ends.
The runtime resolves existing ancestors before creating a directory or worktree.
Linux tests and Muse outer isolation mask host temp with a private read-only
tmpfs. Muse binds its writable scoped directory into the namespace.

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
`UNAVAILABLE`.

The conductor can run `h2a doctor no-tmp --audit` from a checkout on the Linux
host. This operator diagnostic adds a read-only inventory of current entries
created by the same user in the preceding 24 hours. It matches lane names
first, then workspace paths in links or bounded content samples, then the
working directory of a live process referencing the entry. The JSON report
includes evidence and inbox delivery status. The audit uses recorded delegation
ownership or the elected conductor for that workspace. It leaves ambiguous
entries in the report without sending them. Repeated scans use scoped receipts
to avoid sending the same finding again. Files removed before a scan are
observable only while a live process still references them.

Claude conductors can merge the Bash hook settings from
`packages/h2a/hooks/no-host-temp.opt-in.json` into their Claude settings.
Replace the example path with the installed H2A package path. The hook refuses
explicit host temp paths in Bash commands, including reads. It checks command
text and shell words. Keep it disabled in a lane whose Bash runs in a private
namespace with its own `/tmp`.
