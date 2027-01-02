---
name: remote
description: Steer a workstation's sessions from the remote-control site — report state, stop sharing a session, or cut remote control entirely. Use when the user asks what is shared, wants a session hidden from the site, or wants remote control stopped. Enrolling, starting or switching the agent on is never an agent action: print the terminal command for the human instead.
---

# h2a remote

## What you may do as an agent

You have exactly three remote-control MCP tools, the safe directions only:

- `h2a_remote_status` — report link, agent and kill-flag state (same service as the `h2a remote status` CLI verb).
- `h2a_remote_off` — stop sharing one session from the site (same service as the `h2a remote off` CLI verb). While an older agent runs, it stops every shared session.
- `h2a_remote_kill` — release remote leases, close the link, stop the agent and set the local kill flag (same service as the `h2a remote kill` CLI verb).

Remote control is enabled by default (`H2A_REMOTE_CONTROL=0` disables it). When it is off, report the refusal as-is; do not retry around it.

## What is terminal-only, never an agent action

Enrolling, starting or switching the agent on, and revoking the node key, are terminal-only verbs for the human at an interactive terminal. There is no MCP tool for them by construction. Never run them yourself from Bash and never ask the user to type them into this chat. Print the command and stop:

- `cluster-mesh cluster enroll` — enroll this workstation node on the remote-control site; add `--site <https-origin>` for a site other than production. The command comes from `@sentropic/cluster-mesh`; `h2a cluster enroll` does not run the enrollment. If `cluster-mesh` is not found, the human installs it globally, at the version h2a depends on: `npm i -g @sentropic/cluster-mesh@0.62.0`.
- `h2a remote up --confirm up` — start the per-account agent.
- `h2a remote on <session> --confirm on` — share a session with the site.
- `h2a remote on --all --confirm on --live-chat` — share every running session after one prompt; without `--live-chat`, terminals only. You may print this line for the owner; never answer the prompt.
- `h2a remote revoke --confirm revoke` — revoke the node key on the site, then delete it locally.

Each of those needs an interactive terminal, and each `h2a remote` one the typed `--confirm <verb>` word. Site-side approval is the human boundary.

## When to use this

- The user asks what is currently shared with the site: call `h2a_remote_status`.
- The user asks to stop sharing one session: call `h2a_remote_off` with that session. When the result has `stoppedAll: true`, every shared session was stopped because the running agent is older: relay `message` and `stoppedCount`, including when the agent has not confirmed the stop, and never report that only one session was stopped.
- The user asks to stop sharing every session: run `h2a remote off --all` from Bash, only when the owner asks for it. It asks nothing and has no MCP tool. Relay its message, and report exit code 1 as a stop that was refused or not confirmed.
- The user asks to cut remote control: call `h2a_remote_kill`. After a kill, a non-terminal `up` cannot clear the flag; the documented recovery is the terminal command above.
- The user asks to enroll, start or share: print the terminal command above, do not run it.
