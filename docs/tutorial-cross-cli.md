# h2a — Tutorial: Claude and Codex Cooperate in 5 Minutes

This walkthrough is the shortest path from "I just installed h2a" to "two CLI agents are actually exchanging messages and discovering each other live." It does not assume any h2a internals; it relies on the CLI verbs introduced by DEC-049 + DEC-054 and the MCP server shipped since 0.1.6.

## What you'll have at the end

```
┌─────────────────────────┐         ┌─────────────────────────┐
│ Claude Code             │         │  Codex CLI              │
│ session A                │         │  session B               │
│  - sees Codex via       │         │  - sees Claude via      │
│    /h2a discover         │         │    /h2a discover         │
│  - can /h2a send         │  ←──→   │  - checks pending mail  │
│    a message            │         │    on active turns       │
└────────┬────────────────┘         └────────┬─────────────────┘
         │                                    │
         └──────── ~/h2a-workspace/.h2a ──────┘
                 (the shared root)
```

Both CLIs run on the **same machine** in this V1 walkthrough. Cross-machine sync is V2 (`@sentropic/remote`).

## 0. Install once

```bash
npm i -g @sentropic/h2a-cli@latest
h2a --help
```

If you only see the help, you're good.

## 1. Bootstrap each agent

Use one local h2a MCP endpoint per host. If both hosts already use the h2a
plugin, check that they share a root and skip the manual setup and skill installation.
For manual setup, run these commands outside the agent sessions.

```bash
h2a init --root ~/h2a-workspace/.h2a
h2a host setup --host claude --root ~/h2a-workspace/.h2a --no-wake --print
h2a host setup --host codex --root ~/h2a-workspace/.h2a --no-wake --print
```

Apply each printed configuration with the respective host's editor. Keep
`--auto-open` so the server binds the session to its own identity.

### Shared central MCP for Claude

On Linux, the existing `mcp-serve --host claude` command selects a machine-local
central by default when Claude supplies its native conversation id. Codex and agy retain
stdio until their conversation signals are qualified. Run and restore never
rewrite a project or host configuration. Each attachment captures its own
workspace while sharing the canonical state root.

Use `H2A_MCP_CENTRAL=0` or `h2a.central.enabled=false` in
`~/.config/sentropic/h2a/config.json` to select stdio for new connections.
See [central operation and live-session rollback](mcp-central.md) for status,
stop, reconnect behavior and the report-only v1 residue inventory.

## 2. Check the signing setup

Let the MCP server resolve its signing identity. A hand-picked demo instance
cannot stand in for that identity. Check `signingAvailable` before sending and
stop if it is false. Never supply a private key or sender override to the tool.

## 3. Install the skills on each host

```bash
h2a install-skills --host claude --scope user
h2a install-skills --host codex  --scope user
h2a install-skills --host gemini --scope user
```

Each host gets the same three skills under its native convention (DEC-055):

| Host | Target | Format |
|---|---|---|
| Claude | `~/.claude/skills/h2a/SKILL.md` | Markdown + YAML frontmatter |
| Codex | `~/.codex/skills/h2a/SKILL.md` | Markdown + YAML frontmatter (same as Claude) |
| Gemini | `~/.gemini/commands/h2a.toml` | TOML `description` + multiline `prompt` |

From now on, all three CLIs respond to a single `/h2a` slash command that routes its arguments to subcommands (DEC-057, modelled on graphify):

- `/h2a connect [root]`                — bootstrap a live session in the current conversation
- `/h2a status`                        — current session + health summary
- `/h2a discover [scope]`              — list the peers currently online
- `/h2a send <peer> "<text>"`          — compose and route an envelope to a named peer
- `/h2a receive`                       — manually inspect unverified mail
- `/h2a negotiate <verb> ...`          — drive a negotiation lifecycle (open/offer/sign/stabilize)
- `/h2a disconnect`                    — cleanly close the current session
- `/h2a help`                          — print this command map

Use `--scope project` instead of `--scope user` to install under `<cwd>/.<host>/` if you want repo-local skills (e.g. for a team workspace versioned in git).

> Upgrading from 0.1.17/0.1.18? The installer prunes the pre-consolidation
> `h2a-connect`, `h2a-discover`, `h2a-send` entries automatically on the next
> `h2a install-skills` run.

## 4. Open the actual conversation

In Claude Code, check the auto-opened session.

```
/h2a status
```

Check `h2a_identity_status` for the intended root, `identity_ready`, your full instance
and current `sessionId`. A lazy connection may show disabled until an operation needs
identity. Check again after activation. Start Codex on the same root and use
`/h2a discover` to find its live full instance.

## 5. Send and check a signed message

Use the exact recipient from discovery in place of this example.

```
/h2a send codex:demo:123456789abc "ping from Claude"
```

The skill calls `h2a_send`. The sender's MCP server signs the message, including
for Claude-to-Claude mail. A successful send cannot prove a wake, read or reply.
On `recipient_not_live`, nothing was deposited. Never substitute a raw write.

On first active h2a use, each active coordination turn, resume and reconnect,
check identity status as above. After a reconnect confirm the original root and
full instance, current session and `signingAvailable`. Stop if identity changed.
Look for top-level `inbox.pending` in status or `h2a_discover_sessions`. Even a
filtered discovery reports the caller's own count. With the default inbox
subscription, the next successful scan includes old and new stored envelopes.

- A positive count means mail is waiting. Surface the count and offer `/h2a receive`.
- Zero means the inbox was empty at `inbox.asOf` (UTC).
- Missing or null means unknown. Check again on the next active call.

An idle Claude session may never check. Explicit `/h2a receive` checks even after a
cached zero. Only explicitly requested manual inspection may read the legacy
inbox. Label its contents **unverified**. Never automatically read, act or pop.

## 6. Clean up

Just exit Claude and Codex. The graceful shutdown hook deletes the presence files. If a session is killed hard (SIGKILL, power loss), its presence file expires after 15 seconds.

## What's V1 vs V2

| Aspect | V1 status (0.1.17) | V2 plan |
|---|---|---|
| Local-files transport | shipped | — |
| MCP stdio per-host adapter | shipped (Codex / Claude / Gemini) | — |
| Session + presence + transport events | shipped (DEC-050..053) | — |
| Skill bundle for Claude | shipped (DEC-054) | — |
| Skill bundle for Codex / Gemini | shipped (DEC-055) | — |
| Cross-machine sync (`@sentropic/remote`) | not started | wave 2 |
| Transport auth (mTLS / bearer) | deferred (DEC-032) | V2 |
| Key management UX (rotation, keyring) | not shipped — manual PEMs | V2 candidate |

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `h2a-cli: command not found` | npm global bin not on PATH | `export PATH="$(npm prefix -g)/bin:$PATH"` |
| `/h2a discover` returns empty | each agent points at a different `--root` | confirm both `/h2a connect` calls used the same path |
| Pending count stays unknown | Missing subscription, stale scan or unbound session | Check identity, root and `inbox.envelope_arrived` subscription on the next active turn |
| `h2a doctor` returns `ok:false` with missing sentinel | `h2a init` was not run | `h2a init --root <shared>` |
| `/h2a` slash command missing in Claude/Codex | skills not installed | `h2a install-skills --host <name> --scope user` |
| Still seeing old `/h2a-connect`, `/h2a-send` commands | pre-DEC-057 skills lingering | run `h2a install-skills` again — it now prunes the legacy entries automatically |
