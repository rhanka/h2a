---
name: rc
description: Request remote control of this session from the remote-control site (`/h2a:rc`). Use when the user types `/h2a:rc` or asks to open this session on their phone. The agent only files the request through `h2a_remote_rc`; only the human approves, on a trusted local prompt.
---

# /h2a:rc — request remote control of this session

`/h2a:rc` is the `rc` skill of the `h2a` plugin. Claude Code and Codex load it from the same `skills/` directory, and both reach the same h2a MCP server and the same tool.

## What you do

1. Call `h2a_remote_rc` once, with no argument (no session, flag, TTY or consent value; any argument is refused).
2. Report the answer as it is. Do not retry around a refusal.

| Answer | Meaning |
|---|---|
| `remote-control-disabled` | Remote control is disabled on the workstation (`H2A_REMOTE_CONTROL=0` or unrecognized value). |
| `killed` | The remote kill switch is on. Recovery is a terminal action for the human. |
| `invalid-arguments` | An argument was passed. The request was refused and nothing was filed. |
| `state: "paused"`, `reason: "workspace-not-linked"` | Nothing is shared and nothing is approved. In this increment every accepted request answers this way; linked-workspace resumption and the human consent prompt are later increments. |

## What you never do

- Only the human approves. Never answer, type or simulate the consent prompt, and never claim approval.
- Never pass a session, a flag, a TTY or a consent value, and never run `h2a remote on`, `h2a remote up`, `h2a cluster enroll` or `cluster-mesh cluster enroll` yourself. For enrollment and other terminal-only verbs, follow the `remote` skill: print the command for the human and stop.
- Never show login URLs, codes, tokens or nonces in the chat.

## Open gaps

- **Host source-gap (live only)**: CI checks the on-disk layout both CLIs load (`name: h2a` plugin manifests pointing at `./skills/`, `rc/SKILL.md` named `rc`, the same rule that gives the shipped `/h2a:remote`) and the single `h2a_remote_rc` target. A live run of the literal `/h2a:rc` in an installed Claude Code or Codex is `unverified`: it cannot run in CI. Release stays blocked until redacted traces from both installed hosts show `/h2a:rc` recognized as a command and exactly one argument-free call to `h2a_remote_rc`; if a host does not resolve it, the h2a native host must register the command before model input.
- **Site source-gap W**: the site has no workspace-binding API yet, so every request pauses with `workspace-not-linked`. The trusted local consent prompt is a later increment.
