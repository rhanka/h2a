# Machine-local MCP central

On Linux, qualified Claude connections with `CLAUDE_CODE_SESSION_ID` default
to central routing. The shipped native initialize qualification list is empty.
Registry bridges apply their own shared-central admission checks.
`H2A_MCP_CENTRAL=0`, `H2A_MCP_CENTRAL=false` or `h2a.central.enabled=false`
selects stdio for ordinary connections. A required shared-central route refuses.

To let a supervisor start the central after reboot, set **`h2a.central.autoStart`
to the JSON boolean `false`** in each client's effective user configuration
before restoring sessions. Follow the [supervised cutover runbook](runbooks/mcp-central-supervised.md).
Qualified bridges then wait through startup and owner loss, even with
`H2A_MCP_CENTRAL=1`, `--auto-open` or `--auto-upgrade`. They can attach to any
compatible authenticated owner. This setting gives no guarantee of supervision.
Reopen clients after changes. Omitting the key or setting it to `true` preserves
normal launch eligibility. Invalid values such as `"false"` or `null` prevent
admission even if a central is already healthy.

When auto-started via `launchCentral`, the detached central process is attached
via `busctl --user StartTransientUnit` into a generation-unique
`systemd --user` transient scope (`h2a-mcp-central-<generation>.scope`, with
`UnitExists` / `was already loaded or has a fragment file` fallback retry if an
explicit `H2A_MCP_CENTRAL_SYSTEMD_UNIT` collides) under `app.slice` with
`MemoryHigh=3G` and `MemoryMax=4G`, keeping central memory isolated from the
launching host session's cgroup scope. After `StartTransientUnit`, central scope
isolation polls `/proc/<pid>/cgroup` and sets `isolated: true` only when the
target unit appears in the process cgroup. When `systemd --user`, D-Bus user
transport, or scope verification is unavailable, central cleanly falls back with
`isolated: false` (`detached spawn in caller scope`) and logs the fallback
reason to `mcp-central.log` and stderr.
Routing happens before heavy imports. Codex,
agy, ambiguous Claude identities, explicit instance overrides, cluster-mesh,
and unsupported state roots retain full stdio. The shipped manifests are unchanged.

State root and workspace are different: the state root is `H2A_ROOT` or
`~/h2a-workspace/.h2a`; the workspace is captured from each shim's cwd. An
automatic daemon uses a neutral environment and cwd. Attachments also strip
launcher conversation, terminal and readiness fields after a manual daemon
start, before applying each client's captured environment.
Each attachment owns its MCP server, identity, presence, signer and wake target;
the file store is shared. The urgent implementation supports one state root.

Runtime preparation requires `h2a.central.enabled=true`. After successful
preparation, run can invoke `host setup --write` for the host. Restore sets
the environment and a re-entered run can write the host configuration.
Interactive restore starts without a central probe. If an attach-only client
finds no live owner, preparation degrades immediately and retains the session's
sidecar policy. Only bridges retry. The command `host setup --write <file>` edits
only `mcpServers.h2a`, preserves all surrounding bytes and entries, and backs up
an existing file. Tracked files require `--allow-tracked`. Invalid/ambiguous JSON
is refused, including with `--force`; use the host's editor to repair it.

Ordinary bridge attachment leaves project files alone. Writer tests verify
byte preservation on the exact pre-incident third-party server file (SHA-256
`51ee038c1d07c8354c3de1992e7b698d363388de32fe136cc7640d11ad19a303`).
The historical cause remains unknown: the published 0.98.0 writer retained
the third-party server in reproduction. See the [qualification report](reviews/mcp-central-default-claude.md).

The protected rendezvous is `h2a-mcp-central/marker.json` beneath the current
private `XDG_RUNTIME_DIR`, otherwise `/run/user/<uid>`. Without a systemd runtime,
choose an explicit private `--runtime-base` consistently. Ownership, file type
and permissions are checked; an insecure existing path is refused. The daemon
binds an ephemeral numeric loopback port and publishes it with its credential
and generation in a `0600` marker. No credential appears in a host config.

`h2a central status` reports the authenticated generation, root, attachment
count, and `ledgerMigrationComplete`. Unauthenticated loopback
`GET /_h2a-central/health` exposes `{ ok, generation, state, pid, ledgerMigrationComplete }`
immediately on listen (no secrets), and `initialize` is admitted before
background migration completes. `h2a central stop` writes an operator inhibition
and asks that generation to stop over its authenticated endpoint; it never
signals an unverified PID. Automatic launchers honor the inhibition. Resume
explicitly with `h2a mcp-central-serve` (foreground). An idle daemon exits after
60 seconds (once `ledgerMigrationComplete` is `true` and drain is complete);
orphaned HTTP sessions expire after 90 seconds without a shim lease.

Election combines `/proc/<pid>/stat` identity (`ownerLiveness`) with bounded
loopback `centralMcpPing` probes (`3 × 800 ms`, `150 ms` backoff, `5 s` startup
grace). Eviction of an unresponsive owner runs exclusively under
`acquirePreclaim` (`evictUnresponsiveOwnerLocked`), enforces O(1) active
transaction and writer-gate guards without reading `operation-*.json`, verifies
`processIdentity.pid` and `startTime`, escalates `SIGTERM` (`1 s`) → `SIGKILL`
(`500 ms`), and lets the successor settle orphaned prior-generation `pending`
operations to `unknown` (`execution_owner_dead`) on `drain()` once
`ledgerMigrationComplete` is `true`. On a stalled initial handshake (`1.5 s`),
a launch-capable shim checks `/_h2a-central/ping` (`500 ms`) and can trigger `ensure()`
outside active `live-transfer` `PUBLISHED`/`RETIRED` states.

A launch-capable shim also relaunches a crashed owner. When its marker still names
its own generation, the recorded process is dead (`ownerLiveness`) and the
ping fails, the shim calls `ensure()`. The preclaim and the startup reservation
admit a single launcher: the other shims are refused and attach to the
published successor. An operator pause refuses the relaunch (`deferred_paused`).

For always-on local operation, use `h2a mcp-central-serve --supervised` with the
official user unit `contrib/systemd/h2a-mcp-central.service` (`Restart=on-failure`,
`RestartPreventExitStatus=2 3`, `TimeoutStopSec=15`, `MemoryMax=1536M`,
`EnvironmentFile=-%h/.config/sentropic/h2a/central.env`). Supervised mode disables
idle auto-exit (`idleTimeoutMs = 0`), resolves the default root via
`canonicalCentralRoot(env)`, passively monitors an existing healthy daemon in
`STANDBY` (0 restart loops), runs an independent `node:worker_threads` watchdog
probing `/_h2a-central/ping` in `SERVING`, and maps exits to `0` (normal/paused),
`1` (transient/watchdog), `2` (config/qualification), and `3` (disk/permissions).

The supervised watchdog probes every 2 seconds when healthy. Each failed
probe schedules a retry after 500 ms. A successful probe resets the failure
count. To tolerate short disk stalls, set either or both of these decimal
integers in `central.env` and restart the unit.

| Setting | Default | Inclusive range |
| --- | ---: | ---: |
| `H2A_CENTRAL_WATCHDOG_TIMEOUT_MS` (per probe) | 1000 | 1000–30000 |
| `H2A_CENTRAL_WATCHDOG_MAX_FAILURES` (consecutive failures) | 3 | 3–20 |

For example, a timeout of `3000` and a failure limit of `5` allow about
17 seconds from the first probe until restart is triggered if every probe
times out. Higher settings delay recovery from a genuine freeze. Each time
the supervised server enters `SERVING`, it writes one line to
`mcp-central.log` with the effective settings and the names of any invalid
overrides. Invalid or empty settings fall back independently to their defaults.

The auto-started central runs with a V8 old-space cap of 1024 MB
(`--max-old-space-size`). Set `H2A_CENTRAL_MAX_OLD_SPACE_MB` (integer within
`256..4096`) in the environment of the process that starts it to override the
cap; any other value is ignored and the default applies. Each start writes the
effective cap, and an ignored override, as a line of `mcp-central.log`. The
supervised unit sets the same default through `NODE_OPTIONS`; override it in
`central.env` together with `MemoryMax`.

### Identity workers

Each attachment asks the central for a resolved identity, and the central forks
one worker (`runtime/identity/worker.js`) per request. Three settings bound that
fan-out; all are read from the environment of the central.

- `H2A_IDENTITY_WORKER=off` (also `0`, `false`, `no`) is the kill switch: the
  central forks no worker at all and reports the typed `identity_disabled` state
  with reason `identity_worker_off`, instead of retrying a fork that cannot
  succeed. Add it to `central.env` for the supervised unit, or export it in the
  environment that auto-starts the central.
- `H2A_IDENTITY_WORKER_CONCURRENCY` (default `2`) caps how many workers run at
  once for one central. Further requests queue FIFO inside their existing budget,
  and a queued request whose attachment is already gone is dropped, not run.
- A worker never outlives its central: IPC `disconnect` and a periodic parent-pid
  check make it exit and release its lock as soon as the forking central
  disappears.

A central killed with `SIGKILL` cannot run that exit path, so it can leave workers
behind, each holding a V8 heap in the dead central's scope. On startup, a central
reaps those orphans and only those: it reads the process table, keeps the entries
whose argv is the h2a `runtime/identity/worker.js` entrypoint under a `dist`
directory *and* whose cgroup names a central scope carrying a GENUINE pid that is
not alive, then sends `SIGKILL` to each kept pid individually. It never runs
`systemctl stop`, never stops or signals a scope or a process group, and never
touches another process in that scope: agent lanes (claude, codex, agy, muse,
vibe) launched from inside a central scope live in that same scope, and stopping
the scope killed four live lanes on 2025-06-12. A reap failure is logged to
`mcp-central.log` and stderr and is never fatal.

Prefix trust (`handover/upg-trust.js`) accepts `0775` owned by an exclusive User
Private Group (UPG) while rejecting shared groups and world-writable modes (`0777`).

Handover state in `<stateDirectory>` is indexed in memory and synchronized in
O(1) via `participant-revision.json` and per-file stamps (`dev:ino:size:mtimeNs:ctimeNs`),
with bounded root retention per family:
- `operation-*.json`: `pending` and `unknown` are never archived; completed
  operations from previous generations (outside an active transaction) are
  archived; current-generation completed operations are FIFO-bounded to `64`
  (excluding `FROZEN`/`TRANSFERRING` attachments).
- `effect-*.json`: archived once their operation is terminal and their
  attachment is absent, `CLOSED`, or owned by a dead generation; active
  attachments keep 100% of `launch-delegation` effects and up to `256` recent
  `call`/`callback` effects.
- `generation-end-*.json`: retains the `64` most recent plus all generations
  referenced by non-`CLOSED` ownerships; archived proofs resolve in O(1) via
  `archivedGenerationEnds`.
- `ownership-*.json` (`CLOSED` without active operations), `launch-*.json` +
  `launch-location-*.json` (`completed`), `wake-*.json` (`delivered`/`deferred`),
  and unreferenced `checkpoint-*.json`: bounded to `64` terminal entries at root.

Archival moves files reversibly (never deleting) into
`<stateDirectory>/archive/batch-<YYYYMMDD>/` with an append-only
`archive/manifest.jsonl`, scanning candidates outside the lock and committing
under `<canonicalRoot>/.h2a-writer-control/.mutation.lock`
with `(dev, ino)` revalidation, directory + manifest `fsync`, and a
`participant-revision.json` bump. When root contains more than `128` JSON files
at startup, historical migration runs asynchronously. It yields between scan
slices with an `8 ms` budget and archive commits of at most `128` files, then
sets `ledgerMigrationComplete` to `true`.

`h2a central compact [--root <path>] [--runtime-base <dir>] [--dry-run] [--restore] [--json]`
invokes the same locked compaction/restoration protocol locally without HTTP,
in sub-lots of at most `32` files.
`--dry-run` reports eligible counts without modifying disk. `--restore` refuses
with exit code `2` (`central_running_or_liveness_unknown`) unless central owner
liveness is proven `dead`, restores files in sub-lots of at most `32`, skips
identical root files, and never overwrites divergent root files (exiting `2`
with `conflictCount > 0` and `conflicts`).

A restarted daemon does not close a live shim's host stdio. The shim rereads the
private marker and reinitializes its transport with the captured conversation
and workspace. Resume must prove the existing binding; it cannot mint a new
identity. Failed/indeterminate mutations return `outcome_unknown` and are never
replayed. Readiness/status calls can be retried. Notifications use the HTTP SSE
channel; leases do not count as host MCP activity.

Set `h2a.central.enabled=false` in `~/.config/sentropic/h2a/config.json` (or the
legacy `remote-cli/config.json` until migration), or launch with
`H2A_MCP_CENTRAL=0`. New connections then use full stdio. A healthy live shim
keeps its existing attachment; it never changes transport or identity in place.
After a failure/explicit stop with central disabled, it keeps host stdio open
and returns `central_unavailable`; it does not restart a daemon or spawn a full
stdio server. Reconnect the host to apply the stdio choice.

`h2a central residues --workspace <repo> [--agy-config <file>]` inventories v1
`.mcp.json`/Gemini configurations containing `mcp-central-connect`, the agy user
config, and repo store sentinels. It reports tracked status and never writes,
reformats or deletes anything. Review backups before any manual cleanup.

L-B remains the qualification of causal Codex/agy conversation signals. L-C
remains large-volume qualification of the existing launch-index, multiple state roots, coordinated
upgrade/succession, full notification qualification and cluster-mesh per
principal. The central reuses stdio activation and its existing identity worker;
it skips per-attachment auto-upgrade. Use an explicit upgrade and allow old
daemons to exit idle. Claude `/clear`/resume must reopen the MCP attachment when
the native conversation changes: a live attachment's context is immutable.

## Sanctioned handover for unmanaged (`npm i -g`) installations

`npm i -g @sentropic/h2a@<new>` replaces the files on disk, but a running
central keeps serving the code it loaded at start, and its idle retirement
never fires while conductors stay attached. The sanctioned way to move a live
central onto the installed version, without closing any host stdio session, is
the quiesce-and-swap handover:

```
h2a central handover [--runtime-base <dir>] [--drain-timeout-ms <n>] [--check] [--json]
```

or, from an attached MCP session,
`h2a_central_handover({ mode: "check" | "execute" | "status", handoverId?, drainTimeoutMs? })`.
`h2a central status` and `h2a_central_status` report the passive drift sensor:
`servedVersion` (the version the central process runs), `installedVersion`
(the version on disk, re-read only when `package.json` changes; one `lstat`
every 30 s), `entryDigest`/`installedEntryDigest` and `driftDetected`.

### Protocol

1. **Precheck, source untouched.** The installed payload passes two identical
   stat + SHA-256 passes (`nlink === 1`, SemVer, command link; group write is
   accepted only for a proven exclusive User Private Group, the npm default
   under `umask 0002`). A payload being rewritten is refused as
   `legacy_installation_changed`. The installed entry then boots in a
   disposable root (`mcp-central-precheck --unmanaged`): health, authenticated
   catalogue and protocol 2. Any failure is `ABORTED_PRECHECK` with zero impact.
2. **Quiesce without pause.** `POST /_h2a-central/handover {op:"begin"}`
   (signed control request, same regime as `/_h2a-central/admin/:operation`)
   closes an in-memory admission gate. New JSON-RPC work is *held* (not
   admitted, not counted) while admitted calls, callbacks, `h2a_run` launch
   memos still booting, effects, deferred finishes and in-memory Focus jobs
   drain within `drainTimeoutMs` (default 10 s). Past it, the gate reopens and
   the outcome is `DEFERRED_BUSY`. `operator-stop.json` is never written; an
   active operator pause refuses with `DEFERRED_PAUSED`.
   Work whose executor is provably dead never blocks this drain, whatever its
   generation: an operation whose execution owner is proven dead
   (`ownerLiveness` `dead`, never `unknown`) is settled to `unknown`
   (`execution_owner_dead`) and no longer counted, and a failed `h2a_run`
   launch (prompt undelivered, capture failure, refused start) has its `child`
   and `brief` admissions closed with the same reason once its launcher
   process is proven dead. The operation files, their owner effects and the
   launch memo stay in the ledger as the durable trace. An alive or unknown
   executor keeps blocking. An operation already settled terminally `unknown`
   for a recognised reason (`execution_owner_dead`,
   `inject_deadline_exceeded`, a recorded call exception) is durable residue:
   it never blocks a later drain or lists as a live blocker, on the settling
   ledger or a reopened one after a restart, whatever liveness can be decided
   later (#941). Central status lists only live waits, each with its
   `settlementReason` and its execution owner's `ownerLiveness`;
   `ownerDead`/`settlesAtNextDrain` mark a still-pending dead owner's work
   that the next drain settles as `unknown`.
   Every wake `inject` is bounded by a deadline
   (`WAKE_INJECT_DEADLINE_MS`, 30 s). At expiry the ledger operation settles to
   `unknown` (`inject_deadline_exceeded`) and leaves the active set: the wake
   intent stays `unknown`, so it is never reported delivered and never replayed
   on that attachment, and a driver that answers after the deadline is dropped.
   That is what keeps an inject promise which never settles from pinning every
   later drain (`DEFERRED_BUSY`).
3. **Standby.** The source writes `unmanaged-handover-standby.json` and closes
   its own component control (`ownerState: CLOSED`, same generation), then
   waits (default 5 s; it resolves itself if the coordinator vanishes: forward
   when a healthy successor already published, rollback otherwise).
4. **Swap.** The successor boots from the installed entry with
   `--handover-from <generation>` and, under the preclaim lock, verifies the
   standby proof and atomically *replaces* the live source's marker
   (compare-and-rename). A marker is visible at every instant, so no shim sees
   an absent marker and races `ensure()`.
5. **Commit (point of no return).** After the successor's ping and
   authenticated status (protocol 2, installed version) are verified, the
   source writes its signed `generation-end-<G0>.json` and exits. Shims then
   rebaseline their pinned `attachmentId` and `expectedInstance` onto the
   successor (`generationEnded` path).
6. **Rollback.** Any failure before commit kills an unhealthy successor
   (verified process identity only), restores the source's marker and control
   under preclaim and reopens the gate; held calls are then admitted on the
   source. No generation end is written before commit.

Every handover writes a trace `handover-<digest>.json` (state, drain, swap
window, reattached count, outcome) next to the generation ends, and appends a
terminal summary to `<root>/central-handover/history.jsonl` (survives reboot).
Concurrent triggers converge on one `handoverId` (`handover-active.json`).

### What a session observes

"0 cut" means the host stdio stays open; the logical MCP session is
re-initialized on the successor (`notifications/h2a/session_state_gap` with
`reason: generation_replaced`). A call issued during the barrier is held; on
commit the source refuses it with an authenticated `not_started` proof carrying
a `handover` hint. Shims from this version re-dispatch it on the successor
within the request deadline; older shims surface it as a retry-safe
`admission_closed` error. Shims from this version also adopt the successor's
catalogue (same unmanaged prefix, protocol 2, non-registry bridge) and emit
`tools/list_changed`; older shims keep their catalogue and keep calling every
tool whose contract is unchanged.

### Day-1 bootstrap (source without the handover route)

A central started before this protocol has no `/handover` route and no
admission barrier. The coordinator then requires a quiet window (two complete
`drain-status` samples with the same drain revision 200 ms apart), verifies the
owner's process identity, sends `SIGTERM`, waits for its exit (the source writes
its generation end when its final drain is empty), and starts the installed
central (or adopts one a shim's `ensure()` already started). Residual, recorded
as `quietToSignalMs` in the trace: a call admitted between the last quiet sample
and the signal can end as `outcome_unknown`; once signalled, that source cannot
be restored (precheck is its only rollback gate). The MCP tool is absent from a
legacy central, so the Day-1 trigger is the owner CLI of the newly installed
binary, run outside a plugin session.

### Authorization and settings (`h2a.central` in the central config)

- `handoverExecute` (default `"control"`): MCP `execute` is allowed only when
  the attachment's resolved identity has, in the effective registry view
  (registration roles plus provisioned org-membership grants), the role
  `CONTROL`; `"conductor"` also admits `CONDUCTOR`. `check` and `status` are
  open. `identity_pending`, `identity_failed` and `identity_disabled` callers
  are refused. The owner CLI is always allowed.
- `autoHandover` (default `false`) and `autoHandoverStableMs` (default 60000):
  when enabled, a central whose drift has been stable for that long and whose
  drain is complete spawns one detached coordinator per installed digest.
- Under `mcp-central-serve --supervised`, a source that committed a handover
  re-executes the installed image in place and parks in `STANDBY` behind the
  successor (exit 1 for the supervisor to restart it when `execve` is
  unavailable).

## Browser driver

The local central can serve the existing `browser_*` tool names through the
h2a plugin. It opens one browser-level CDP connection per configured endpoint.
Each authenticated h2a attachment uses disposable browser contexts. Its selected
tab, cookies, snapshot references and artifacts belong to its live session and
scope. Closing the browser tool closes the calling attachment's contexts. The
central also disposes them when the attachment ends or loses its lease. If
Chromium refuses both disposal attempts, the central discards that lease's
handles. Chromium reaps the context when the connection detaches.

The driver is disabled by default. Keep `h2a.browser.enabled` set to `false`
on workstations until the lot 2 activation gate passes. Disposable tests opt in
explicitly. `browser_navigate` and `browser_tabs` with action `new` accept an
`endpoint` alias. The first endpoint allowed for the attachment's scope is the
default.

```json
{
  "h2a": {
    "browser": {
      "enabled": false,
      "endpoints": {
        "pilot": { "url": "http://127.0.0.1:9222", "scopes": ["scope:default"] },
        "headless": { "url": "http://127.0.0.1:9333", "scopes": ["scope:browser-lab"] }
      }
    }
  }
}
```

Set `enabled` to `false` and restart the central to drain browser leases and
disable the driver. Tool calls report `browser_disabled` when the driver is off.
The central writes
`browser-audit.jsonl` under its private state root, with time, agent, scope,
action and origin, and rotates the file at five MiB. Tab selection and closure
record `browser_tabs_select` and `browser_tabs_close` and the targeted tab's
origin. URLs in the audit omit paths, query strings and fragments.

### Lot 2 workstation activation gate

1. Issue a separate credential to each shim, bound to its live attachment and
   transport epoch. Verify that another shim cannot use it and that closing or
   replacing the attachment revokes it. Keep the central's authority key
   outside agent shells and shims.
2. Keep raw CDP reachable only by the central. Verify on disposable profiles
   that agent shells, pages and workers cannot reach debugger or central
   infrastructure endpoints, including discovery requests, redirects and
   WebSockets. Enforce shell isolation and network egress at their boundaries.
3. Repeat the eight-agent benchmark. Lot 1 measured 2.02 s p95 per browser
   sequence and 325 ms p95 for `h2a_identity_status`, above the respective
   limits of 1.84 s and 62 ms. Meet the limits or obtain an explicit waiver
   before enabling on a workstation.

### Switch a Claude or Codex agent

After the activation gate passes, enable the driver for the approved endpoints.

1. Deploy the matching h2a central and plugin packages and refresh the host's
   registry bridge lock through the existing h2a plugin repair or rotation
   workflow. Claude uses its native conversation binding. Launch Codex through
   h2a with its native session binding so its plugin can attach to central.
2. Update the agent's instructions and tool allowlist to the names reported by
   the h2a plugin. The usual Claude prefix is `mcp__plugin_h2a_h2a__`. Hosts
   with a plain MCP server named `h2a` use `mcp__h2a__`. Append these exact
   suffixes as needed:

   ```text
   browser_navigate
   browser_navigate_back
   browser_snapshot
   browser_click
   browser_type
   browser_press_key
   browser_fill_form
   browser_select_option
   browser_hover
   browser_wait_for
   browser_take_screenshot
   browser_evaluate
   browser_tabs
   browser_resize
   browser_close
   browser_console_messages
   browser_network_requests
   browser_read_artifact
   ```

3. Reconnect the host and use the h2a tools on a test page. Confirm that
   `browser_tabs` shows the agent's tabs. Once verified, the workstation operator
   can disable the separate Playwright MCP entry and remove its names from that
   agent's allowlist.

Snapshot references can be passed as either `target` or `ref`. Take a new
snapshot after navigation. CSS selectors and accessibility references target
the selected page's main document. Screenshots default to CSS pixels and accept
`scale: "device"` for device pixels. A tool
`filename` labels a lease-scoped artifact. Read its base64 chunks using
`browser_read_artifact` with the returned handle and each `nextOffset`.

## Diagnosing a missing inbox wake

A writable native attachment pauses automatic inbox wakes even while idle.
Mail can still arrive. Use `/h2a receive` to check it while attached.
**Save and clear your draft before detaching or releasing control.** A wake
can resume after release and press Enter on text left in the composer.
The activity delay and visible draft checks can miss hidden or changed text.
The attach warning goes to the operator's stderr and stays out of session input.

An eligible terminal wake sends a signed line followed by Enter. After the
receiver's self-addressed signature header the entire instruction is
`h2a inbox has pending mail.` The same hint covers one or many messages.
The signature authenticates the reminder. Check the inbox separately for
the sender, content and message signature.

For one native launch, set `H2A_WAKE_TRACE_DIR` to a dedicated absolute
directory in the environment of the process running the inbox reader.
For example, with an existing private state parent you can use
`H2A_WAKE_TRACE_DIR="$HOME/.local/state/h2a-wake" h2a run muse`.
The standalone wrapper inherits this setting. For a central attachment the
central process itself must have the setting. An attachment cannot select a
destination for the daemon. Leave it unset to disable tracing on new launches.
Inherited terminal diagnostics stay silent.

Use a normalized path outside temporary directories and Git checkouts.
The reader can create the final directory with mode `0700`. Ancestors must
belong to the user or root and deny group and other writes. Links and
non-private files are rejected. The reader appends JSON lines to
`wake.jsonl`, rotating to `wake.jsonl.1` before the next line would exceed
64 KiB. Both files use mode `0600`. A busy writer, unsafe destination or
I/O error can drop records. A crash during a write can leave the
`wake.jsonl.lock` directory behind. Use a fresh trace directory in that case.

After auto-open, follow the launch, instance, workspace and presence row
digests across events. Time is Unix milliseconds. Role and native target
presence describe launch metadata and confer no authority. An empty poll
has no `ids` digest. A read failure gets a separate event. The `ids` digest
covers the ordered ID batch, which can shrink between polling and the
wake decision. A refused decision skips the drive. A receipt reports the
existing boolean drive result. Even `ok` leaves TUI submission and inbox
consumption unconfirmed. The trace omits message contents, commands,
credentials and raw errors. Treat the digests as linkable metadata.
