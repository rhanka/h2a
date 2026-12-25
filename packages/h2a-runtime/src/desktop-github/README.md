# desktop-github launcher — incident lock

The shared fleet incident (`incident.ts`) serializes publication and
conditional removal with one single-winner lock file, `.incident.lock`,
inside the chain-validated incident root. The lock is a kernel
`flock(2)` held on an open fd of that file, taken nonblocking through
the util-linux `flock(1)` tool inheriting the fd as `3` (the pattern
used by the webjobs journal in this package; Node has no flock
binding). The tool is resolved from the fixed absolute paths
`/usr/bin/flock` and `/bin/flock`, never from `PATH`, and only when
this UID cannot replace it through its file or directory; without a
qualified tool the lock fails closed.

Acquisition is nonblocking: one flock attempt, and a busy lock fails
closed at once — callers map it to the invalid result, exit `78`
(`INCIDENT_STATE_INVALID`) — and the launcher never waits for the
lock.

## Crash behaviour: no stale takeover

There is no holder-identity line, no stale-lock breaking and no
second reclaim lock. The kernel releases the flock when the holding
process dies (its fd is closed by the kernel), so a crashed holder —
or a contender killed at any point — never blocks the next publish
or recovery attempt, and no contender can ever displace a live
holder: exclusion is decided by the kernel on the open file, not by
renaming pathnames. A lock file left behind by a dead holder is
simply flocked again by the next contender; its contents (normally
empty) are never read.

The lock file is never unlinked. Unlinking it on release would let a
contender flock a recreated inode while a holder still believes it
holds the original lock. An unlocked `.incident.lock` therefore
remains in the incident root permanently; it is inert when unlocked.

A pre-existing lock file is validated before flocking: it must be a
regular file (no symlink), owned by our uid, mode exactly `0600`.
Anything else fails closed with exit `78`, incident untouched.

## Manual recovery (invalid lock file only)

If `.incident.lock` is not a regular file, is owned by another uid,
or has loose permissions, the launcher refuses with `78` and never
automates removal. To recover by hand: confirm no launcher or
recovery is running, remove only `.incident.lock`, and retry. The
incident file itself is never touched by lock recovery, and a
correctly-formed lock file never needs manual removal.
