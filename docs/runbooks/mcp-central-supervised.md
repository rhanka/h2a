# Give a supervised MCP central the first launch

Use this procedure when session restore can race the user service. The policy
removes launch permission from clients. A compatible autonomous owner can
still authenticate, and a supervisor that finds one enters STANDBY. A unit
name, endpoint or successful public ping cannot prove who owns the service.

## Prepare every client before drain

1. Hold automatic client relaunch, `h2a run` and restore. Upgrade core and
   runtime everywhere. Keep the hold until ownership is verified.
2. Compare the resolved installation prefix, UID, absolute `H2A_ROOT`,
   config home, runtime namespace and endpoint settings across the unit,
   shells and restored sessions. Check saved tmux environments too. Core
   can use a private `XDG_RUNTIME_DIR` or an explicit `--runtime-base`.
   Runtime preparation normally checks `/run/user/<uid>` and can miss a
   custom namespace. A discovered listener can move. Fixed addresses must agree.
3. **Write and verify the JSON boolean `false` in every effective client
   config before drain and before reopening clients.** Merge this field into
   the existing object, preserving other settings.

   ```json
   { "h2a": { "central": { "autoStart": false } } }
   ```

   The config home is `REMOTE_CLI_CONFIG_HOME` when set, otherwise the user's
   home. Look under `.config/sentropic/h2a/config.json`. If the `h2a` directory
   is absent, the reader uses `.config/sentropic/remote-cli/config.json`.
   Creating the canonical directory for `central.env` can change this choice.
   Recheck the effective file after preparing unit settings. The service
   environment alone cannot configure bridges. Old binaries, running launchers
   or clients using a different file can still win the election.

## Drain and verify ownership

1. Retire conflicting launch jobs through their manager. Disconnect hosts
   normally. Check `h2a central status --json` in the matching namespace.
   Wait for zero attachments, `ledgerMigrationComplete: true`, drain and
   idle retirement. Require an error-free status with `running: false`
   and `paused: false` before starting the service.
2. Respect any operator pause, including `pause_active_stop_deferred`.
   Only if the operator intends to resume, after confirmed closure, run
   `h2a mcp-central-serve` in the foreground with the same root and namespace.
   Let it retire while idle, then recheck status. Never reset authority,
   edit markers or signal PIDs.
3. Install [one matching user unit](../../contrib/systemd/README.md#install-and-operate)
   running `h2a mcp-central-serve --supervised`. Check the journal for the
   listening generation. Compare the nonzero PID from
   `systemctl --user show h2a-mcp-central.service -p MainPID --value`
   with the PID in authenticated `h2a central status --json`. Verify SERVING
   on the expected root. An active unit alone is insufficient.
4. Reopen one qualified client. Confirm that attachments rise on that same
   generation, then release the fleet. On later boots the clients may arrive first.

## Outages and upgrades

An active bridge initializes locally once and keeps stdio open. It retries
without host traffic. After losing a ready owner it waits 0.5–1 second.
Subsequent delays use 50–100% of 1, 2, 4, 8 and then 15 seconds. After a
minute they range from 24 to 36 seconds. A new ready generation may wake
an attached bridge sooner. Lazy clients defer activation until needed.
Calls that never left the bridge are retry-safe. Investigate an
`outcome_unknown` before repeating work that may have run.

If no owner appears, check status for pause and inspect the unit journal
and restart limits. Exit 1 retries within the unit's rate limit. Correct
configuration or qualification errors (exit 2) and disk or permission
errors (exit 3) before restarting. On `foreign_installation_authority`,
halt rollout and reconcile prefix, UID, root and namespace.

Explicit serve, drift settings and [authorized handover](../mcp-central.md#authorization-and-settings-h2acentral-in-the-central-config)
remain independent. Handover can return the supervisor to STANDBY. Recheck
the active generation after upgrades.

## Rollback

Remove `autoStart` from each effective client config and reopen clients to
restore normal launch eligibility. Existing attach-only sessions keep their
veto until disconnected.
