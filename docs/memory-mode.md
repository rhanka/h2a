# Optional memory mode

A launch can recall decisions admitted in earlier sessions of the same scope.
The mode is chosen per launch and is off by default.

| Surface | Option |
| --- | --- |
| MCP `h2a_run` | `memory: "off" \| "engram"` |
| CLI `run`, `resume` | `--memory off\|engram` |

`off` makes no memory call and loads no memory code. Any other value than these
two is refused before the launch.

## What `engram` does

1. The launcher names its session with two opaque values: a session pseudonym
   and the canonical worktree id. It sends no tenant, workspace or principal.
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

## Reading the result

The launch result carries a `memory` field, and the CLI prints one line on
stderr. When memory is unavailable the launch continues with the original prompt
and no other provider is tried.

| `reason` | Meaning |
| --- | --- |
| `memory-service-not-bound` | This host has no memory transport registered |
| `memory-service-unavailable` | The service failed or refused; see `code` |
| `memory-timeout` | A call exceeded its time budget |
| `memory-binding-unavailable` | The host refused the session, or the worktree could not be resolved |
| `memory-enrollment-absent` | The workspace has not opted in |
| `memory-response-invalid` | The answer does not match the published contract |

## Native resume

The native resume arguments are never changed. A resume without a prompt binds
the session and reports its status, but recalls nothing: there is no query and
no place to deliver a result.

## Writing to memory

The session client can record a work event, capture a sourced decision and
request its admission. It cannot admit anything: a captured decision stays
pending, and cannot be recalled, until a reviewer admits it. `withdraw` removes
a pending candidate; `forget` removes an admitted record from recall.

## Host registration

The transport is the `service` field of the trusted memory registration given to
the central (`MemoryProviderRegistration`). It is never read from tool arguments
or from the workspace. A CLI launch runs in its own process, which holds no such
registration, so it reports `memory-service-not-bound`.
