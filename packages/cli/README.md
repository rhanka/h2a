# Sentropic CLI

`stp` and `sentropic` are the entry points for the private `@sentropic/cli`
workspace package. `h2a stp` uses the same dispatcher. Command handlers run in
the launcher process via their packages' public CLI entry points.

The historical `stp h2a <argv>` route is the sole exception. The launcher pins
`@sentropic/h2a` and checks the installed package's name and exact version. It
runs the declared `h2a` bin at its absolute, canonical path inside that
installation, using the current Node executable. Resolution failures,
incompatible versions and invalid bin paths produce an explicit error. There
is no shell or lookup on `PATH`.

Arguments and all three standard streams pass through directly. With a POSIX
terminal, the launcher replaces its process image using Node's `process.execve`
(available on supported systems from Node 22.15). This preserves the
foreground process group, so terminal signals reach H2A directly. Without a
terminal, the launcher starts a second Node process. On POSIX it uses a separate
process group and relays each of SIGINT and SIGTERM once, even when the launcher
receives a group signal. The launcher returns the exact exit code or mirrors
signal termination where the OS supports it. Windows uses the conventional
128-plus-signal status when Node reports a terminating signal.
