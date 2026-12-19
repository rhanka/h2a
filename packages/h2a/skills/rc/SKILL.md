---
name: rc
description: Request remote control of this session from the remote-control site (`/h2a:rc`). Use when the user types `/h2a:rc` or asks to open this session on their phone. The agent only files the request through `h2a_remote_rc`; only the human approves, on a trusted local prompt.
---

# /h2a:rc — request remote control of this session

`/h2a:rc` is the `rc` skill of the `h2a` plugin. Claude Code and Codex load it from the same `skills/` directory, and both reach the same h2a MCP server and the same tool.

## What you do

1. Call `h2a_remote_rc` once, with no argument. It always targets the session you are attached to; you cannot name another session.
2. Report the answer as it is. Do not retry around a refusal.

| Answer | Meaning |
|---|---|
| `remote-control-disabled` | `H2A_REMOTE_CONTROL=1` is not set on the workstation. |
| `killed` | The remote kill switch is on. Recovery is a terminal action for the human. |
| `state: "paused"`, `reason: "workspace-not-linked"` | The request is recorded locally and nothing is shared. It resumes only after this workspace is linked and the human approves. |

## What you never do

- Only the human approves. Never answer, type or simulate the consent prompt, and never claim approval.
- Never pass a session, a flag, a TTY or a consent value, and never run `h2a remote on`, `h2a remote up` or `h2a remote enrol` yourself. For enrollment and other terminal-only verbs, follow the `remote` skill: print the command for the human and stop.
- Never show login URLs, codes, tokens or nonces in the chat.

## Open gaps

- **Host source-gap**: the literal `/h2a:rc` slash command is not yet proven in each installed CLI. Claude Code namespaces plugin skills as `/<plugin>:<skill>`. Codex loads the same skill, but its slash surface for plugin skills is `unverified`. If a host does not resolve it, the h2a native host must register the command before model input.
- **Site source-gap W**: the site has no workspace-binding API yet, so every request pauses with `workspace-not-linked`. The trusted local consent prompt is a later increment.
