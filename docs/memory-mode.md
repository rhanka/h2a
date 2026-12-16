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
| `memory-service-not-bound` | This central has no usable memory host. `code` says why when one is configured |
| `memory-central-unreachable` | CLI only: no central answered, or it admits no new work |
| `memory-service-unavailable` | The service failed, or refused with a `code` that has no reason of its own |
| `memory-timeout` | A call exceeded its time budget |
| `memory-binding-unavailable` | The host refused the session, the calling identity is not verified, or the worktree could not be resolved |
| `memory-enrollment-absent` | The workspace has not opted in |
| `memory-response-invalid` | The answer does not match the published contract, or the request |
| `memory-session-unverified` | In a session: it is not the one launched with this association |
| `memory-authority-absent` | In a session: no valid signed mandate allows the write |
| `memory-citation-unverified` | In a session: the cited source cannot be read back, or its digest differs |
| `memory-purpose-unapproved` | In a session: the purpose is not the one this host approved |
| `memory-authority-refused` | In a session: the host refused the mandate. A new one is needed |
| `memory-idempotency-key-invalid` | In a session: a tool that writes needs an `idempotency_key` of at least 16 characters |

`code` is the short code of the host, kept as received. Its message is never
reported.

| `code` of the host | `reason` |
| --- | --- |
| `memory_host_unbound` | `memory-service-not-bound` |
| `memory_session_carrier_invalid`, `memory_caller_unverified`, `memory_session_unverified`, `session_caller_mismatch` | `memory-binding-unavailable` |
| `memory_workspace_not_enrolled`, `memory_journal_disabled` | `memory-enrollment-absent` |
| `memory_authority_absent` | `memory-authority-absent` |
| `authority_unverified` | `memory-authority-refused` |
| Any other | `memory-service-unavailable` |

`cluster_mesh_memory_degraded`, when the host marks it retriable, is retried once
with the same body and the same key, inside the time budget of the call. No
other refusal is retried.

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
| `body.rights` | `memory:capture` for work events. A captured decision also needs `memory:context:assemble` in the same mandate. `withdraw` and `forget` prefer a mandate that also grants `memory:lifecycle`, which a deployment may require |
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

A removal is complete only when the answer of `forget` carries
`projection_invalidation: "complete"` and a `coverage_receipt_digest`. With
`pending`, the record is absent from search and direct reads, but the deployment
has not proven its derived surfaces. The tool result then adds
`removal not proven complete` after the unchanged envelope.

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

`hostBindingRef` starts with a lower-case letter or a digit, then also takes `.`,
`_` and `-`, up to 128 characters.

The adapter comes from `createH2AMemoryHostAdapterV1` in the installed
`@sentropic/cluster-mesh`, from version 0.30.25 on. Before the central composes
memory, the deployment must have called `registerH2AMemoryHostBindingV1` for the
same reference, in the process of the central and on the same installed copy of
the package. The central never registers a host itself.

| Configured central | Printed on stderr, and `code` of each launch |
| --- | --- |
| The installed mesh has no adapter | `missing_binding` |
| No host is bound under `hostBindingRef` | `memory_host_unbound` |
| A setting is not valid | `invalid_parameters` |
| The lock pins another mesh release | `integrity_mismatch` |

In each case the central starts without memory, and launches report
`memory-service-not-bound`. No setting is read from tool arguments or from the
workspace.

The `resolveMembership` of the deployment receives the principals of h2a: the
verified instance of a session, and `h2a:control` for a CLI launch. It must know
both.

### Renewing the lock

The mesh publishes the registry entry of memory, and the entry carries its
version. Each mesh release therefore changes the digest that `bridgeLockPath`
pins. The central refuses the old lock and prints the command that renews it:

```
h2a registry bootstrap rotate --host <host> --profile <profile> --lock <path>
```

The command reads the entry from the installed mesh, keeps the configuration and
writes a backup. `--dry-run` shows the change without writing it. Restart the
central afterwards.
