# Identity binding slots: canonical form, crash orphans, and operator quarantine

## Commit protocol (recap)

`commitBinding` (`packages/h2a/src/runtime/identity/binding-commit.ts`) commits one
identity binding for the key `(host, providerSessionId)` under the identity fence:

1. writes `identity/commits/<kh>.<pred>.json.tmp.<fenceEpoch>` and fsyncs it;
2. hard-links it to the slot `identity/commits/<kh>.<pred>.json` (exclusive);
3. unlinks the tmp name;
4. appends the slot's `line` to `identity/bindings.jsonl` (O_APPEND + fsync + dir fsync);
5. unlinks the slot.

`kh = sha256(host + "\0" + providerSessionId)[:32]` (hex). `pred` is the `lineId`
of this key's latest journal record, or `genesis` when the key has none.

A crash between steps leaves debris:

| Crash point | Debris |
|---|---|
| after 1, before 2 | `*.json.tmp.*` alone (link count 1): the slot was never published |
| after 2, before 3 | slot + tmp name sharing one inode (link count 2 on both) |
| after 2/3, before 4 | slot whose line is not in the journal (pending) |
| after 4, before 5 | slot whose line is already in the journal (redundant) |

`repairIdentityJournal` rolls a pending slot forward when its conversation binding
and possession proof are valid. A direct host without a conversation id gets a
fresh signing identity without a binding or a legacy inbox claim on each connection.
Existing `fallback:` journal records remain available for diagnosis.

## Canonical form of `line` and `lineId`

- `line` is the exact journal record: `JSON.stringify(row) + "\n"`, where `row` is built
  by `transact` (`bindings.ts`) as `{...key, instance, agentUuid, at}`. The production key
  order is therefore `host, providerSessionId, workspaceId, instance, agentUuid, at`, with
  no whitespace and non-ASCII characters left unescaped.
- `lineId` is the lowercase hex SHA-256 of the UTF-8 bytes of `line`, **including its
  single trailing line feed**.
- A slot is durably committed if and only if some LF-terminated record of
  `identity/bindings.jsonl`, read as raw bytes with its LF, has SHA-256 equal to the
  slot's `lineId`. The check is byte equality. No JSON re-serialisation is involved.

The JSON field of the slot file holding the record is `line`; the field holding its hash
is `lineId`; the journal is `identity/bindings.jsonl`, one record per LF.

### Shell checks that look like mismatches

- `jq -r .line slot.json | sha256sum` hashes `line` **plus one more LF** (jq adds its
  own newline after a string that already ends with `\n`). Use
  `jq -j .line slot.json | sha256sum`, which must print the slot's `lineId`.
- `grep -F` of the first 80 characters of `line` only covers
  `{"host":"…","providerSessionId":"<uuid>","workspaceId":"…`: it proves that the
  journal holds *some* binding of the same key, not this slot's record. The record of the
  slot is present only if the whole `line` matches (equivalently, if its `lineId` is the
  SHA-256 of a journal record).

## Diagnosis and quarantine (operator)

Read-only diagnosis (takes no lock, writes nothing, allowed anywhere):

```sh
h2a doctor --identity-quarantine --root <store-root>
```

Each entry of `identity/commits/` receives one verdict:

| Verdict | Meaning | `--apply` |
|---|---|---|
| `REDUNDANT` | the slot `line` is byte-identical to journal record N (line number, byte offset and `lineId` shown). A stale proof does not affect the move | moved |
| `ORPHAN-TMP` | a `*.json.tmp.*` name; `linkedSlot` names the slot sharing its inode, if any. Repair ignores tmp names | moved |
| `UNBOUND-FALLBACK` | uncommitted slot with a historical `fallback:` id. Repair skips it because the id cannot identify a conversation | only with `--include-slot` |
| `PENDING` | not committed, receipt valid: the next fence acquisition rolls it forward. Moving it loses the binding of the named instance/session | only with `--include-slot` |
| `INVALID-RECEIPT` | not committed and its possession receipt no longer revalidates (reason shown: inode/device change after a reboot, removed key, unregistered instance, rewritten registry). Moving it loses the binding of the named instance/session | only with `--include-slot` |
| `SUPERSEDED` | not committed, and the key already has a later confirmed binding; rolling it forward would re-append an older binding | only with `--include-slot` |
| `INVALID-SLOT` | incomplete or incoherent slot content (partial write, name/kh/pred/lineId mismatch) | only with `--include-slot` |
| `UNKNOWN-ENTRY` | unexpected name in `identity/commits/` | only with `--include-slot` |

Apply, from the owner's own interactive terminal only:

```sh
h2a doctor --identity-quarantine --apply --root <store-root>
h2a doctor --identity-quarantine --apply --include-slot <name>[,<name>] --root <store-root>
```

`--apply` is refused inside any agent or h2a session (environment markers such as
`H2A_SESSION_CLASS`, `H2A_NATIVE_TERMINAL`, `H2A_SESSION_TOKEN`, `H2A_JOB_ID`, `CLAUDECODE`,
`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`) and when stdin or stdout is not a terminal.
It acquires the identity fence (which runs the ordinary journal repair first), inspects
again under the fence, writes `manifest.json`, then **renames** the selected entries into
`identity/commits.quarantine/<stamp>/` and appends one durable line to
`identity/commits.quarantine/audit.jsonl`. Nothing is deleted; restoring is a rename back.
It never touches `bindings.jsonl`, `aliases.jsonl`, `keys/`, the registry or any `.stale-*`.

If a rename fails, quarantine verifies both directories against the manifest, records
the moves that took effect, and releases the fence once the audit is durable. Repeat
the same selection to finish moving the remaining entries into that quarantine directory.
An MCP retry still requires a current grant for the original signer.

### Open MCP connections: re-evaluation, otherwise reconnect

An MCP connection memoizes its identity failure: `identity_storage_failed` is a permanent
cause, so before this change a connection opened before the repair kept answering
`identity_failed` until it was reconnected, even with a clean `identity/commits/`.

A connection whose identity failed with `identity_storage_failed` now records a fingerprint
of `identity/commits/` (sorted entry names, sizes, mtimes). Its next tool call after that
fingerprint changes (for example after `--apply`) starts exactly one fresh identity attempt;
a new failure re-arms the fingerprint, so an unchanged store never loops.

**If a session still reports `identity_failed` after the quarantine, reconnect its h2a MCP
server** (`/mcp` → reconnect, or restart the session). The doctor output (`reconnect`) and
the `identity_failed` error message both carry this instruction.

Entries named with `--include-slot` are left out of the journal repair of the `--apply`
fence acquisition itself, so an `INVALID-SLOT` or `UNKNOWN-ENTRY` that makes the repair refuse
the fence can still be moved aside under that fence.

## Per-key isolation in the fence repair

Repair skips proof preparation for exact journal matches. It leaves an unproved
pending slot in place and skips replay of all pending slots for that key. This
applies to proof source read failures and to a receipt that changes between
preparation and repair. A request for the affected key receives an error pointing
to quarantine after repair has finished. Other bindings can proceed.

Structural integrity failures (`INVALID-SLOT`, unsupported names) keep the global
barrier. Contention on the shared registry lock remains a retryable `LockTimeoutError`
(`identity_timeout`).
