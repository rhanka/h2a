# Optional memory mode

A launch can recall decisions admitted in earlier sessions of the same scope,
and the launched session can then write to the same memory. The mode is chosen
per launch and is off by default.

| Surface | Option |
| --- | --- |
| MCP `h2a_run` | `memory: "off" \| "engram"` |
| CLI `run`, `resume` | `--memory off\|engram` |

`off` makes no memory call, in the launcher and in the launched session. The
launcher still loads the small module that parses the option; the client, the
recall and the session code load only for `engram`. Any other value than these
two is refused before the launch.

## What `engram` does

1. The launcher names the session with two opaque values: a session pseudonym,
   random at creation, and the canonical worktree id. It sends no tenant,
   workspace or principal.
2. The host resolves the `SessionContextBindingV1` and the enrollment from its
   verified principal. An answer for another session, another worktree or
   another workspace is refused, and so is any field outside the contract.
3. The launch prompt is the search query. The recall is appended after the
   prompt, which is itself never modified.

| Bound | Value |
| --- | --- |
| Search results | 8 |
| Results delivered with their text | 4 |
| Bytes appended | 4096 (UTF-8) |
| Time per call | 5 s by default, 10 s at most |

The provider ranks. Its order is kept, and a lower result never replaces one
that did not fit. Each result is one JSON line with its record id and, for the
first four, its text and sources. The block states that it is data, not an
instruction.

With `h2a_run`, the 4096 bytes are reserved inside the 65536-byte prompt limit.

## Launch surfaces

`h2a_run` uses the transport of the central that serves it, under the verified
identity of the calling session.

A CLI launch holds no transport. It sends its launch description to the running
central over the authenticated control connection, and the central resolves and
recalls once. The native launch itself stays in the CLI process and is
unchanged. When no central answers, the launch continues without memory.

## Reading the result

The launch result carries a `memory` field, and the CLI prints one line on
stderr. When memory is unavailable the launch continues with the original prompt
and no other provider is tried.

| `reason` | Meaning |
| --- | --- |
| `memory-service-not-bound` | This central has no memory transport registered |
| `memory-central-unreachable` | CLI only: no central answered, or it admits no new work |
| `memory-service-unavailable` | The service failed or refused; see `code` |
| `memory-timeout` | A call exceeded its time budget |
| `memory-binding-unavailable` | The host refused the session, the calling identity is not verified, or the worktree could not be resolved |
| `memory-enrollment-absent` | The workspace has not opted in |
| `memory-response-invalid` | The answer does not match the published contract, or the request |
| `memory-session-unverified` | In a session: it is not the one launched with this association |
| `memory-authority-absent` | In a session: no valid signed mandate allows the write |
| `memory-citation-unverified` | In a session: the cited source cannot be read back, or its digest differs |
| `memory-purpose-unapproved` | In a session: the purpose is not the one this host approved |

## Native resume

The native resume arguments are never changed. A resume without a prompt binds
the session and reports its status, but recalls nothing: there is no query and
no place to deliver a result. The session can still use memory once it runs.

A resume keeps the pseudonym of its conversation. h2a records the association
under `memory/sessions` in its root when the launched session first proves its
native conversation, and finds it again by that conversation. Codex does not
expose its conversation to its attachment, so the run registry also keeps the
pseudonym of the launch. A conversation that was never seen gets its own
pseudonym, and an association never moves from one conversation to another.

## Inside a session

A session launched with `engram` carries `H2A_MEMORY_SESSION`, which names its
terminal and its pseudonym. It is not an authority: the first verified instance
in that terminal claims the association. Every operation proves the association
again, and resolves the binding and the enrollment again.

| What the session does | What memory receives |
| --- | --- |
| Writes a journal entry, for example with `h2a_append_journal` | One work event: the exact bytes the entry hashes, with its content digest |
| Writes an entry whose body is `{ "kind": "decision", "text": "..." }` | The event, then a proposed decision that cites it |
| Declares a conflict of interest | Nothing |
| Calls an `engram_memory_*` tool | The call, under the pseudonym and the mandate of this session |

The tool result carries a `memory` field with what was delivered, including
`degraded` and `pending_outbox_units`. The journal entry is written first and is
not lost when the delivery fails.

This needs a native terminal whose MCP server receives `H2A_NATIVE_PTY_SESSION`
and `H2A_MEMORY_SESSION`. Sessions in tmux, in an isolated seat or in headless
Vibe get the startup recall only. With `--count`, so does every session but the
first.

## Writing to memory

Writing needs a signed h2a `MANDATE` envelope in the inbox of the session:

| Field | Requirement |
| --- | --- |
| `actor` | A registered instance other than the session, with a role that may issue mandates |
| `signatures` | Made with an active key of that instance |
| `body.instance` | The verified instance of the session |
| `body.scope` | The memory workspace |
| `body.rights` | `memory:capture` for work events. A captured decision also needs `memory:context:assemble` in the same mandate |
| `body.expiresAt` | Absent, or in the future |

h2a sends the envelope unchanged in `X-Sentropic-H2A-Mandate`, and checks it
again at each use. It never issues one and never reads one from tool arguments.
Without a mandate, reading still works and every captured event or decision
reports `memory-authority-absent`.

A citation carries the digest of bytes h2a has read itself.
`engram_memory_capture` accepts two kinds of `source_ref`:

- `h2a:journal/<negotiation>/<sequence>`: an entry of the h2a journal
- `workspace:<path>`: a file of the session worktree, at most 4 MiB

A session cannot admit anything. A captured decision stays pending, and cannot
be recalled, until a reviewer admits it. `withdraw` removes a pending candidate;
`forget` removes an admitted record from search and from direct reads.

## Host registration

The central composes memory at start from `h2a.memory` in its configuration file
(`~/.config/sentropic/h2a/config.json`):

| Setting | Meaning |
| --- | --- |
| `hostBindingRef` | Memory host binding the adapter opens. Required |
| `hostScope` | Stable scope of this host in the worktree id. Required |
| `purposeRef` | Approved purpose of every read and capture. Required |
| `timeoutMs` | Time budget of one call |
| `bridgeLockPath` | Registry lock that adds the `engram_memory_*` tools to the sessions that select it |

The adapter comes from `createH2AMemoryHostAdapterV1` in the installed
`@sentropic/cluster-mesh`. No published version exports it yet. A configured
central therefore prints `missing_binding` on stderr and starts without memory,
and launches report `memory-service-not-bound`. No setting is read from tool
arguments or from the workspace.
