# desktop-github launcher — incident lock recovery

The shared fleet incident (`incident.ts`) serializes publication and
conditional removal with one single-winner lock file, `.incident.lock`,
inside the chain-validated incident root. Acquisition is nonblocking:
one exclusive-create attempt, plus one retry after breaking a provably
dead holder's lock (below). A busy lock fails closed at once — callers
map it to the invalid result, exit `78` (`INCIDENT_STATE_INVALID`) —
and the launcher never waits for the lock.

## Holder identity and stale-lock recovery

The lock file holds one identity line, `<pid> <starttime|-> <uuid>\n`:
the holder pid, its process start time (`/proc/<pid>/stat` field 22 on
Linux; `-` when unavailable), and a random token. The line is completed
in a private temp file and published by exclusive hard link, so the lock
name never appears empty or partial. A holder that crashes before the
link leaves only an ignored `.incident.lock.tmp-*` temp file, never a
held lock; such temp leftovers are inert and may be deleted by hand.

No reclaimer steals a lock on a timer. A contender breaks a lock only
when the recorded holder is provably dead:

- the pid no longer exists (`kill(pid, 0)` answers `ESRCH`), or
- the pid exists but its current start time differs from the recorded
  one, proving the pid was recycled by a different process.

The break itself is race-safe and single-winner: under a second,
short-lived exclusive reclaim lock (`.incident.reclaim.lock`, held only
across the re-check and rename), the contender re-reads the lock and
renames it aside only if its identity (pid, start time, token, inode)
still matches the dead holder first observed; it then re-verifies the
moved inode against that identity and only then unlinks the tombstone,
after which the contender re-acquires through the normal exclusive
create. A second reclaimer that observed the same dead holder either
fails to take the reclaim lock or re-reads the first reclaimer's newer
live holder and renames nothing, so a live lock is never renamed away
from under its holder. On any mismatch the moved file is linked back
and the contender stays busy.
A live holder pid with a matching start time, an unreadable current
start time, a recorded `-` start, or our own pid are all treated as
alive — busy, exit `78`, incident untouched.

Start times are comparable only within one boot and pid namespace; the
lock lives in the per-boot runtime directory on the same machine, so
both sides of the comparison are taken in that frame. A lock left by a
holder that crashed is therefore recovered automatically by the next
publish or recovery attempt, with no operator action.

## Manual recovery (unparseable lock only)

A lock whose contents do not parse as a holder identity line (for
example a hand-written or foreign file) is never broken automatically.
To recover by hand: confirm no launcher or recovery is running, remove
only `.incident.lock` (and, if an unparseable `.incident.reclaim.lock`
is also present, that file alone), and retry. The incident file itself
is never touched by lock recovery.
