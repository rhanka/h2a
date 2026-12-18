# Launch environment: caller-session markers

`h2a run` (and the restore, delegate and MCP `h2a_run` launchers) is often
called from inside another agent session: a Claude Code Bash tool, a plugin MCP
server, a Codex shell, an h2a-managed PTY. Those hosts export variables that
describe **their** session. Inherited by a new CLI, they make it act as the
caller's child. Example: Claude Code starts with "Transcript saving is off —
inherited CLAUDE_CODE_CHILD_SESSION marker", writes no `~/.claude/sessions`
entry and never gets a conversation id.

Every launched CLI (claude, codex, agy, muse, gemini, vibe, opencode, and any
other profile) therefore starts without the caller-session markers below.
Source of truth: `packages/h2a-runtime/src/caller-session-env.ts`
(`CALLER_SESSION_MARKER_FAMILIES`, `CALLER_SESSION_SCRUB_BY_CLI`).

| Family | Scrubbed names |
|---|---|
| `claude-code` | `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_CODE_CHILD_NOTES_DIR`, `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_SUPPRESS_SESSION_ATTRIBUTION`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_PID`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, every `CLAUDE_CODE_MESSAGING_*` |
| `codex` | `CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`, `CODEX_COMPANION_SESSION_ID` |
| `gemini` | `GEMINI_CLI` |
| `agent` | `AI_AGENT` |
| `h2a-session` | `H2A_SESSION_CLASS`, `H2A_SESSION_TOKEN`, `H2A_SESSION_REF`, `H2A_SESSION_PROOF_PATH`, `H2A_NATIVE_TERMINAL`, `H2A_NATIVE_PTY_SESSION`, `H2A_NATIVE_TARGET_SESSION`, `H2A_NATIVE_FOREGROUND_ROLE`, `H2A_MCP_READY_FILE`, `H2A_MCP_READY_NONCE` |

The `h2a-session` markers the launcher owns (session class, PTY name, group
token, MCP readiness) are scrubbed from the inherited record and stamped again
for the **new** session only.

## Kept

Configuration is never scrubbed: `PATH`, `HOME`, locale (`LANG`, `LC_*`),
proxies (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), API keys and auth tokens
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, ...),
provider switches and tuning (`CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, ...), `CODEX_HOME`, h2a configuration
(`H2A_SESSION_HOST`, `H2A_SESSION_EXPIRY_MS`, `H2A_ROOT`, `H2A_NATIVE_SOCKET`,
...) and the delegation chain the delegate launcher sets on purpose
(`REMOTE_JOB_ID`, `REMOTE_DELEGATE_DEPTH`). Gateway routing variables keep
their own rule (`H2A_DIRECT_ROUTING_SCRUB`).

## Where the scrub runs

- Native host: the child env file is scrubbed before the launcher stamps
  (`startNativeSession`, `startNativeSessionSingleShot`, soft respawn,
  headless, MCP sidecar).
- tmux host: the pane command starts with `env -u <marker>...` (a tmux server
  started from an agent session keeps that session's markers in its global
  environment).
- Both hosts: the CLI wrappers (`LOCAL_WRAPPER`, `STRUCTURED_LOCAL_WRAPPER`,
  `HEADLESS_WRAPPER`, sidecar window wrappers) unset the markers again right
  before the CLI exec, after any login/init script, prefixes included.
- The local remote-control runner (`run.ts`) scrubs its PTY child env.

## Choosing the native Muse inbox

The optional companion is off by default. With `h2a run muse --h2a`, the stock
companion uses `--host agent` and has its own `agent:…` inbox. A shared terminal
does not join the inboxes. Custom companion commands run unchanged.

Use the terminal name printed at launch, for example
`h2a sessions --muse h2a-saffron`. The result lists full addresses under
`instances` and `companions`. When `status` is `verified`, copy the full
`sendTo` value into `h2a send <sendTo> "message"` or the `to` field of
`h2a_send`. Earlier mail stays at its original address.

A `split/unbound` result omits `sendTo`. Allow time for the provider to start
and check its own MCP configuration for `mcp-serve --host muse --auto-open`.
It must inherit the launch binding from Muse. Do not copy the binding into
a companion. The check requires a live provider that reclaimed the launch
identity, readable Linux process ancestry and an unambiguous presence.
A wrapper alone or a provider whose row was superseded cannot confirm the
address. This check does not install Muse integration or confirm delivery.
