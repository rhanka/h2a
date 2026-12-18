# Muse M0 offline qualification kit

This suite exercises the fixtures in the native-channels ruling r3 and
M0 protocol r2. A green run qualifies the **offline kit only**. Live M0
remains UNVERIFIED. Existing wake behavior stays in place.

Run from the repository root on Linux with Node 22.

```sh
nice -n 19 timeout 120 bash packages/h2a/test/muse-m0/lab.bash offline
```

The launcher verifies the fixture checksums, creates private directories
under the checkout's `tmp/`, clears inherited settings and runs Node's
test runner with concurrency 2. The Muse M0 workflow runs this same
launcher inside the repository's filesystem sandbox. Keep the suite out
of Node shard discovery because the shard spawn guard adds a second
preload and environment variables that the guest must reject.

## What the observations mean

* The ESM preload intercepts one import in a synthetic Node executable.
  A real fork, inherited IPC, status RPC, late identity getter, Ed25519
  challenge and successful pipe write exercise the boundary. The public
  row supplies its own pin in this synthetic fork, so the fork proves
  no independent trust. Separate signer tests vary the expected public
  pin and the signing key independently.
* The controller models process births, registry changes, grants, monitor
  loss and revocation in memory. The opaque message is passed directly
  between test objects. Evidence uses run-keyed tags. The private manifest
  selects only the synthetic files eligible for removal.
* Dispatch uses an injected helper with bounded pipes, a fixture-only
  authenticated receipt and a virtual monotonic clock. No provider program
  or network transport is available. A receipt cannot establish a read.
* The oracle checks an actual local file against the send result, read
  result and post-window bytes. The timing tests also use synthetic
  event sequences for the withheld, draft, busy, expiry and veto cases.

## Live boundary

The launcher refuses live verbs. No guest controller socket, provider
adapter, account login, trust or registration command is installed.
The fixture checksums cover the checked-in kit and synthetic graph only.
A separately reviewed guest image and independently pinned Node, provider,
h2a graph and fixture digests are required before live use.

The owner and provider must independently establish isolation, identity,
effective permissions, UUID-only routing, admission and revocation, safe
delivery, composer equality, barrier ordering, receipt authenticity,
autonomous turn attribution, and final cleanup. None can be inferred
from the synthetic inputs. The suite grants no permission to change a
wake path, issue a native message or advance a live gate.
