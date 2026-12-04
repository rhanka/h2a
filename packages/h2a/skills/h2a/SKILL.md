---
name: h2a
version: 0.85.6
description: Coordinate with other CLI agents (Claude Code, Codex, Gemini) via the h2a protocol — open a live session, list peers, exchange messages, drive a signed negotiation or objective loop. Use when the user wants the current CLI to interact with another agent through a shared workspace.
---

# /h2a

## Questions for the human

When a useful clarification needs a human answer, use the native structured-question tool exposed in the current mode of the current host:

| Host | Native question tool |
| --- | --- |
| claude | `AskUserQuestion` |
| codex | `request_user_input` |
| muse | `request_user_input` |
| agy | `ask_question` |
| gemini | `ask_user` |
| vibe | `ask_user_question` |

Codex may expose `request_user_input_async` instead; use the variant actually available. Gemini disallows `ask_user` in non-interactive mode; Muse removes `request_user_input` in `--yolo` or when disabled. For other hosts, use their exposed native question tool without guessing its name.

Offer clear choices and preserve native free-text input. Do not change modes or permissions to obtain a tool. A preference is not authorization; existing authorization remains valid. Continue independent work when the mode allows.

For a decision with stakes, present a decision dossier with a diagram before the native question; never a bare text question or an unexplained option menu. If the native tool is unavailable, explain the limitation and leave the decision pending. Plain text is acceptable only for a low-stakes clarification when no native question tool is available.

## Owner gates across sessions

This section is the full owner-gate procedure. Other skills link here.

An **owner gate** is a pending owner GO, signature or decision that blocks this session's work now.
A decision that blocks nothing now is not a gate. Record it for async review, with no native question
and no reminders. Reuse an existing owner authorization when it covers the action.

**Ask now.** In the required session, show a short stakes dossier at once: action, why this session,
options and consequences, recommendation and a small diagram. Then invoke the permitted native
question tool from the table above. A status row or “type this in another session” is not a question.

**One record.** The conductor is the agent that owns the gate record and its follow-up. A session that
finds a gate in its own work is that gate's conductor. Before any blocking question, the conductor
records the gate in the Track of its own repository:
`track decision new --kind commitment --title "OWNER GATE <id> — <action>" --workspace <ws> --targets <blocked-item> --context <record> --options-json <json> --recommendation <optionId> --rationale <r>`.
The context names the revision, human owner, conductor, action boundary, target instance, h2a
`sessionId`, native session id when known, deadline, cadence, next reminder, executor status,
evidence level and close condition. Use agreed timing. Otherwise remind every 15 minutes and set the
deadline 30 minutes after creation. Time never approves or cancels a gate. Only the conductor writes
the record. A receiver never creates a second one. An objective loop may point to the record. It
never replaces it. On restart, run `track decision ls --outcome pending --format json` and resume every
`OWNER GATE` decision. If the record cannot be written, alert the owner at once with
`tracking-unavailable` and keep the action blocked. The question in the required session still goes
ahead.

**Receiver checks.** A session that receives `OWNER GATE <id>` checks the record reference, the named
conductor and that the action belongs to its current task. It compares the record's h2a `sessionId`
with its own `sessionId` from `h2a_identity_status`. Equal: continue. Different: report
`wrong-session`. Identity not ready: report `session-unverified`. Action outside its task: report
`boundary-mismatch`. Record unreadable: report `binding-unverified`. In these four cases it does not
ask, record or pop. A missing native session id does not block the question in this lot.

**No keystroke into a dialog.** Today an h2a message wakes its recipient by typing a line and Enter in
its terminal. Typed input can answer an open question. So the conductor sends nothing to the target
while the gate question is open or its state is unknown. This covers messages, loop wakes, drumbeat
relaunches and drive instructions. It also covers sibling sessions that share the target's inbox.
Never enroll the target in an objective loop that wakes it.

**Cross-session sequence.**

1. The target must be live. On `recipient_not_live`, alert the owner at once. Never leave the request
   for a dormant or replacement session.
2. The conductor sends one initial request (format below). It is the only message to the target
   before the target reports.
3. Before its blocking question, the target reports `question-planned`. After the answer, it reports
   the tool result. Both are signed replies to the conductor.
4. On `question-planned`, the conductor raises one owner alert in its own session.

**If the target never raises the question.** At each due check, the conductor looks for the target's
report. No report means evidence `missing`. The conductor does not message the target again. It raises
`OWNER GATE ALERT <id> — answer in <session> · question missing`. It re-raises at the target only after
the target or the owner reports that the question failed, closed or is not displayed. A re-raise is
one new request for the same gate and revision.

**Owner alerts.** A reminder is an owner alert, never input typed into the target. The conductor raises
it with its own native question tool. Its options only acknowledge, for example `Seen — I answer in
<session>` and `Not shown in <session>`. It names the required session and never offers the GO. Reuse
an alert that is still open. On Claude, `AskUserQuestion` blocks the conductor until the owner answers.
During that time the conductor runs no due check. A reply from the target can still type into the open
alert until the next lot adds the wake guard. Alerts only acknowledge, so typed input never becomes a
GO. Prefer a non-blocking surface when the host has one (Codex `request_user_input_async`).

**Due checks.** A due check needs a timer that wakes the conductor at `nextReminderAt`. The timer must
show that it is alive and have budget for every check until the deadline. An agent name does not
qualify. An objective loop controller does not qualify either: its `maxRelaunches` budget (default 3)
runs out. No timer qualifies in this lot. A host session timer, such as Claude Code `CronCreate`
checked with `CronList`, is an unverified candidate. Without a qualified timer, record
`reminders-unavailable`, alert the owner at once and report the reminder rule unmet for that gate. The
next lot adds the due-check executor `OwnerGateDueCheck`.

**Deadline.** At the deadline, the conductor marks the gate `overdue` in its record. It raises
`OWNER GATE ALERT <id> — overdue` in its own session. It also escalates through h2a with
`h2a_blockage_raise`: reason `OWNER GATE <id> overdue`, needs `owner answer in <session>`. A blockage
notifies peers in scope by push and types nothing. One blockage per conductor lists all its overdue
gates. Resolve it with `h2a_blockage_resolve` when none remains. The deadline never approves, cancels
or closes a gate.

**Evidence.** Evidence levels are `missing`, `unavailable`, `peer-reported` and `trace-verified`.
Record gate, revision, tool, session, time and call or trace reference. Across sessions, evidence stays
`peer-reported` in this lot. A signature proves who reported, not that the host displayed the
question. A plan, a rejected call, a delivery, a wake or `decision-raised:<id>` proves no question. If
no native tool is available, show the dossier and the limitation at once. Record `unavailable`, keep
the gate pending and alert the owner. Never change modes or permissions to get a tool.

**Closure.** Only the required session acts on the owner's attributable answer and any required
signature. The conductor records the outcome from the target's correlated report, at evidence level
`peer-reported`. That record grants no authority anywhere else. Record GO and NO-GO distinctly. A
report reply, an alert acknowledgement or a `D1 A` line in another session never records a GO. A
deferral keeps the gate pending, with the next reminder at the time the owner chose. Cancellation,
supersession or a new target session needs an explicit owner answer. Silence, an inbox pop or a
finished loop is not a GO.

**Transport today.** The signed `owner-gate` envelope field is specified in
`docs/specs/2026-11-07-SPEC_EVOL_owner-gate-native-question.md` for the next lot. Until it ships, use
`h2a_send {to, message}`. Begin the request with `OWNER GATE <id>`. Include the record reference, the
short dossier and the required session. Ask for the native question and its evidence. Alerts begin
with `OWNER GATE ALERT <id>`. These text conventions are not parsed markers or receipts. Do not pass
an `owner-gate` argument. Never fall back to unsigned inbox writes.

When invoked, parse the arguments and dispatch to the matching subcommand below. If no subcommand is given, default to `status`.

```
/h2a                           → status (alias)
/h2a connect [root]            → bootstrap a live session in this conversation
/h2a status                    → show current session state and health summary
/h2a discover [scope]          → list live peer agents
/h2a conductor [workspace]          → who owns/conducts a workspace right now (null = none yet)
/h2a conductor claim                → claim conductor for a workspace (earliest live claimant wins)
/h2a conductor release              → release conductor claim (frees it for the next claimant)
/h2a conductor-launch-check [workspace]  → DRY-RUN: polls track; recommends launching a conductor if stalled + none live
/h2a conductor-launch [workspace]        → EMIT a launch REQUEST to remote when stalled+no conductor; capped 1/30min, requires --confirm; h2a never spawns
/h2a send <peer> "<text>"      → put a message envelope in a peer's inbox
/h2a receive                   → read this agent's inbox and react to new envelopes
/h2a negotiate <verb> ...      → drive a negotiation lifecycle (open|offer|sign|stabilize)
/h2a loop <verb> ...           → create/join/report/done/stop an objective loop (multi-agent relay)
/h2a focus template [kind]     → fetch Focus decision dossier template JSON(s) via MCP (`h2a_focus_template`)
/h2a focus build <in> <out>    → validate and build a portable Focus HTML dossier via MCP (`h2a_focus_build`)
/h2a model "<situation>"       → propose a tailored h2a model for an org/situation
/h2a disconnect                → cleanly close the current session
/h2a help                      → print this command map
```

The user's raw arguments arrive appended below the prompt; treat anything after `/h2a` as the routing token.

---

## Routing

### `/h2a connect [root]`

Bootstrap a live session so this agent can cooperate with other CLI agents.

Steps:

1. Verify the `h2a` binary is on PATH (`h2a --help`). If absent, instruct the user to run `npm i -g @sentropic/h2a-cli@latest` and stop.
2. Decide the shared root. If `[root]` was passed, use it; otherwise prefer `<this-workspace>/.h2a`, else `~/h2a-workspace/.h2a`. Confirm with the user only if ambiguous.
3. Run `h2a init --root <root>` (idempotent).
4. **Resolve YOUR perennial identity — do NOT invent it.** Run `h2a connect --host <h> --root <root>`; it returns the perennial instance id `host:slug(label):uuid12` (DEC-114/116), bound per `(host, workspace)` and reclaimed on reconnect — the same workspace always gets the same id (never mint `host:workspace-leaf` by hand; that bare `host:label` form is the *channel* alias, see "Identity & addressing"). Use the returned `instance`.
5. Call the MCP tool `h2a_session_open` with `{ instance, host, interests: { scopes: ["scope:default"], negotiations: [] } }` (instance = the resolved perennial id from step 4).
6. Print a short summary: instance id, session id, peers currently live, the four notification topics this session is subscribed to.

End with the cue: *"Connected. Try `/h2a discover` to see who else is around, or `/h2a send <peer> \"hi\"` to message someone."*

### `/h2a status`

Show the current connectivity state. Steps:

1. If no session has been opened yet in this conversation, say so and suggest `/h2a connect`.
2. Otherwise call `h2a_discover_sessions` and find the session whose `sessionId` matches the one returned by `h2a_session_open`.
3. Print: instance id, session id, state (`opening|live|draining|closed|expired`), `heartbeatAt`, count of peer sessions, count of unread inbox envelopes (call `h2a_inbox` with `action: "read"` and report length).
4. If anything looks stale (no recent heartbeat, no peers when peers were expected), suggest `/h2a connect` to re-open.

### `/h2a discover [scope]`

List currently-live peer agents.

**Peer resolution rule — always use `h2a_discover_sessions`, never grep the registry:**
To reach a peer by PURPOSE/role, RESOLVE it via `h2a_discover_sessions` filtering on `scope` (the canonical purpose key) or `name` (case-insensitive substring match on the agent's display name) — e.g. `{ scope: "scope:chat" }` or `{ name: "radar" }`. NEVER grep the registry for a free-text name: instance ids are workspace-derived (`host:slug(workspace):uuid`), so a name grep misses. If several sessions match, list them and let the user pick (or pick the single live one); if none match, the agent has not advertised that scope/name yet.

Steps:

1. Call `h2a_discover_sessions` with `{ scope }` (omit if no argument); add `{ name: "<substring>" }` when the user asks to find a peer by friendly name.
2. Filter out the current agent's own session (compare against `h2a_session_open`'s `sessionId` if known).
3. For each remaining session, print: `instance`, `host`, `name` (if set), `interests.scopes` (comma-joined), a relative heartbeat age ("12s ago"), and `sessionId`.
4. Sort by host then instance.
5. If empty: say so and suggest the user check that the other CLIs ran `/h2a connect` against the same root.

End with: *"To message one of these: `/h2a send <instance> \"<text>\"`."*

### `/h2a conductor [workspace]`

Resolve who owns/conducts a workspace right now. Call `h2a_conductor` (MCP) or `h2a conductor --workspace <id|path>` (CLI).

- `conductor` = the earliest live active-claimant (WP-G1b, claim-based election), or a live in-workspace agent registered with role `CONDUCTOR` (back-compat), or `null` if none. **Null is the normal/expected state** today — agents auto-register as `AGENTS`, not `CONDUCTOR`. Do NOT treat `null` as an error; it means "no designated owner yet."
- `claimedBy` = the instance that won via claim-based election, or `null` if resolved by role or absent.
- `candidates` = all in-workspace live agents (anyone who has a fresh presence record for that workspace), regardless of role.
- `live` = `true` if at least one candidate is present.
- `workspace` argument: a `ws:<uuid>` workspace id or a filesystem path (resolved via the same derivation presence uses). Defaults to cwd.

**When to use it:** call `h2a_conductor` before acting in a workspace on behalf of another agent, to check whether a designated conductor is already live. If `conductor` is non-null, coordinate with them first rather than acting unilaterally.

To request an owner gate in another session, apply **Owner gates across sessions** above. You keep
the follow-up until a named successor accepts the handover in the record. A status table is never an
owner alert.

### `/h2a conductor claim [--instance <self>] [workspace]`

Claim the conductor role for a workspace (WP-G1b — additive, reversible). Appends a `claim` event; returns the post-claim `conductorFor` result. The caller should be itself if it won (earliest live claimant wins; a later claimant is listed in candidates but does not displace the earlier one as long as it is still live).

CLI: `h2a conductor claim --instance <self> [--workspace <id|path>] [--root <path>]`
MCP: `h2a_conductor_claim { instance, workspaceId|workspacePath }`

Exit 1 if `--instance` is missing.

### `/h2a conductor release [--instance <self>] [workspace]`

Release the conductor claim for a workspace (WP-G1b — additive, reversible). Appends a `release` event; returns the post-release `conductorFor` result (conductor is the next live claimant, or null if no other claimant is live).

CLI: `h2a conductor release --instance <self> [--workspace <id|path>] [--root <path>]`
MCP: `h2a_conductor_release { instance, workspaceId|workspacePath }`

Exit 1 if `--instance` is missing.

### `/h2a conductor-launch-check [workspace] [--idle-ms <ms>]`

**DRY-RUN (D3).** Polls `track workspace-activity` and returns a recommendation to launch a conductor if work is durably stalled and no conductor is live.

**h2a does NOT spawn anything.** A `recommendation === "launch"` result is purely advisory. The actual launch is **parked** pending a spawn-policy decision and remote-trigger support.

CLI: `h2a conductor-launch-check [--workspace <id|path>] [--root <path>] [--idle-ms <ms>]`
MCP: `h2a_conductor_launch_check { workspaceId|workspacePath, idleMs? }`

Return shape: `{ workspaceId, trackAvailable, conductor, conductorLive, pending, stalled, recommendation, reason, suggestedHosts? }`

- `recommendation` is `"launch"` when: no conductor is live AND track reports at least one stalled item.
- `suggestedHosts` = `["claude", "codex", "agy"]` (user preference order) when `recommendation === "launch"`.
- `trackAvailable: false` when `track` is not installed or errors — graceful, `recommendation` stays `"none"` (no false positives).
- `--idle-ms` is the stall threshold passed to `track workspace-activity` (default 86400000 = 24h).

A one-liner stderr note is emitted when `recommendation === "launch"` reminding callers this is a DRY-RUN.

### `/h2a conductor-launch [workspace] [--idle-ms <ms>] [--confirm] [--remote <instance>] [--instance <self>]`

**D3 EMISSION.** When `conductorLaunchCheck` returns `recommendation="launch"`, emits a `conductor-launch-request` envelope to a live remote agent.

**h2a NEVER spawns a process.** It only puts a request envelope in the remote's inbox; the remote agent executes the actual spawn.

**Gates (both must pass to emit):**
1. **Human confirmation:** without `--confirm`, only preview the request (`action: "would-emit"`). With `--confirm`, emit + record the marker.
2. **Cap/cooldown:** at most 1 emission per 30 minutes per workspace (`action: "cooldown"` if too recent).

`--instance <self>` is required with `--confirm` (identifies the sender/signer).

**Host preference in the request:** `["claude", "codex", "agy"]`.

CLI: `h2a conductor-launch [--workspace <id|path>] [--root <path>] [--idle-ms <ms>] [--confirm] [--remote <instance>] [--instance <self>]`
MCP: `h2a_conductor_launch { workspaceId|workspacePath, idleMs?, confirm?, remote?, instance? }`

Return shape (all cases exit 0 except user errors):
- `{ action: "none", reason, ...check }` — recommendation is not "launch".
- `{ action: "cooldown", reason, lastSpawnAt }` — cooldown not elapsed.
- `{ action: "would-emit", request, note }` — preview (no --confirm).
- `{ action: "no-remote", reason }` — no live remote agent found (--confirm but no remote).
- `{ action: "emitted", to, request }` — emitted + marker recorded.

### `/h2a send <peer> "<text>"`

Send an authenticated message to a named peer through the native core tool.

**Resolve-before-send rule (0.59.0+):** Always resolve the peer to its LIVE full id (`host:label:uuid12`) via `h2a_discover_sessions` BEFORE sending. A bare `host:label` sent to an ambiguous target (>1 live agent sharing that alias) or a phantom target (0 live, 0 registered) is now **REFUSED** by `h2a_inbox put` / `h2a` CLI with exit 1. Never invent a sub-label. The safe pattern is: discover → pick the exact live `host:label:uuid12` → send to that. A bare alias is only acceptable for a dormant/wake-drop or exactly 1 live match (the tool surfaces the live candidate in `liveCandidate`).

Steps:

1. **Resolve the target + check liveness FIRST (`h2a_discover_sessions`).** Pick the addressing form (see "Identity & addressing"):
   - target is a **specific live agent** → use its **full perennial id** `host:slug:uuid12` from discover (NOT the bare `host:label`, which is ambiguous when several agents share a workspace);
   - target is a **role/channel or a known-dormant peer** → use the **channel** form `host:label`.
   - If the user names a peer by PURPOSE/role, call `h2a_discover_sessions` with `{ scope: "<purpose>" }`. If the user names a peer by FRIENDLY NAME, call `h2a_discover_sessions` with `{ name: "<substring>" }`. NEVER grep the registry for a name: instance ids are workspace-derived (`host:slug(workspace):uuid`) so a text search misses. If several match, list and ask; if none, the agent hasn't advertised that scope/name.
   - If `<peer>` is missing, list discover and ask the user to pick.
2. If `"<text>"` is missing, prompt the user for the content.
3. Call `h2a_send` with exactly `{ to: "<peer>", message: "<text>" }`.
   The local MCP sidecar supplies its trusted signing identity; never request,
   construct, or pass a private key or sender field. The tool resolves the peer,
   constructs the canonical envelope, verifies the sender's active key, and only
   then writes the inbox. If the tool is unavailable because the sidecar has no
   auto-open signing identity, report that error; do not fall back to unsigned
   `h2a_inbox put`.
4. **Report from the tool result:**
   - target was **live** in discover → *"Delivered to `<peer>` (live) — push fires if subscribed."*
   - target was **NOT live** → *"`<peer>` is dormant — envelope deposited for its wake (no live session; it will only see this once woken)."* Never claim "Delivered" to a dormant/unknown peer.

For richer payloads, use the formal negotiation/inbox contracts; `h2a_send` is
deliberately the small signed text-message primitive.

### `/h2a receive`

Read this agent's inbox and react to whatever is new.

Steps:

1. Call `h2a_inbox` with `{ action: "read", instance: "<this-agent-instance>" }`.
2. For each envelope, print: sender (`actor.instance`), `body.kind`, a short summary of the content, and the envelope id.
3. For `OWNER GATE <id>`, apply **Owner gates across sessions** at once. Run its receiver checks,
   then ask or report. An `OWNER GATE ALERT` only offers acknowledgement. A request from an agent
   asks for a question. It never grants owner authority.
   For other envelopes, ask the user what to do (reply via `/h2a send`, mark read or ignore).
4. If a `notifications/h2a` message with `topic: inbox.envelope_arrived` was just observed in the JSON-RPC stream, react immediately rather than waiting for the user to type `/h2a receive`.

**Pop after processing (hygiene rule):** Once you have acted on an envelope, call `h2a_inbox` with `{ action: "pop", instance: "<this-agent-instance>", envelopeId: "<id>" }` to remove it from the inbox. `read` is non-destructive — an un-popped envelope resurfaces on every subsequent poll and masks genuinely new arrivals. Pop as soon as the envelope is handled, not just when explicitly instructed.

Only the required session pops an `OWNER GATE` request. It pops after sending `question-planned` or
its failure report. A pop removes mail. It never closes the gate.

### `/h2a negotiate <verb> ...`

Drive a step of the h2a negotiation lifecycle. The subverb is one of:

- `/h2a negotiate open <id> <scope> <parties> "<subject>"` — call `h2a_open_negotiation` with a fresh `H2ANegotiationRecord`.
- `/h2a negotiate offer <id> <artifact-json>` — call `h2a_offer`.
- `/h2a negotiate counter <id> <artifact-json>` — call `h2a_counteroffer`.
- `/h2a negotiate sign <id> <artifact-json> [--key <pem-path>]` — call `h2a_sign` (the private key PEM path defaults to `<root>/keys/<instance>.key.pem` from `h2a keys generate`).
- `/h2a negotiate stabilize <id>` — call `h2a_stabilize` once the quorum is signed.
- `/h2a negotiate journal <id>` — print the journal entries.

For each verb, validate the required arguments, surface any tool error verbatim, and print a one-line confirmation with the latest journal entry id.

### `/h2a loop <verb> ...`

Drive an objective loop: a durable, shared relay state where several CLI agents can join, report progress, mark references done, or stop the loop.

An owner gate lives in its Track record (see **Owner gates across sessions**). A loop may point to
it. A loop with status `done`, `stopped` or `blocked` refuses new reports, so never keep a gate only
in a loop note. Read loop history with `h2a loop logs`, not the status tail. Never enroll a gate's
target in a loop that wakes it. A loop controller is not a reminder timer: its relaunch budget is
`maxRelaunches`.

**Supported verbs:**

- `/h2a loop create --goal "<goal>" [--name <name>] [--id <loop-id>] [--agent <host:role:local>] [--ref <ref>]` — create the loop. MCP create requires an explicit initial `instance`, unless `allowEmpty:true` explicitly requests a staged empty loop. CLI: `h2a loop create`. MCP: `h2a_loop_create`.
- `/h2a loop join <loop-id> --instance <self> [--agent-id <id>] [--role <role>] [--required=false]` — join an existing loop or fill a predeclared agent slot. A strict Claude/Codex relaunch spec may be supplied as the MCP `launch` object, or to the CLI only through `--launch-stdin`; never place its prompt in argv. CLI: `h2a loop join`. MCP: `h2a_loop_join`.
- `/h2a loop report <loop-id> --agent-id <id> [--note "..."]` — append an agent progress report. A legacy/staged empty loop may recover with explicit `autoJoin:true` + `instance`; this shortcut is refused once any participant exists. CLI: `h2a loop report`. MCP: `h2a_loop_report`.
- `/h2a loop done <loop-id> --ref <ref> [--agent-id <id>] [--note "..."]` — mark one loop reference done. CLI: `h2a loop done`. MCP: `h2a_loop_done`.
- `/h2a loop stop <loop-id> [--reason "..."]` — stop the loop; later `tick/run --execute` must not perform close actions. CLI: `h2a loop stop`. MCP: `h2a_loop_stop`.
- `/h2a loop list` / `/h2a loop status <loop-id>` — read-only projections. CLI or MCP: `h2a_loop_list`, `h2a_loop_status`.
- `/h2a loop run <loop-id>` — alias of `h2a loop watch`: continuously emits JSONL tick plans. Use `h2a loop tick <loop-id> --execute` for a single execution tick.

**Routing guidance:**

1. Prefer MCP tools when the host exposes them; otherwise call the CLI with `--root <root>`.
2. Always use the current resolved perennial `instance` from `/h2a connect`; do not invent agent ids except as local slot ids (`agent-1`, `reviewer`, etc.).
3. If the user asks for a Codex/Claude relay, create the loop with predeclared `--agent` slots, ask each live peer to `join`, then use `report`/`done` to converge.
4. Treat an empty-loop `stalled` plan as recoverable: call `h2a_loop_join`, or use explicit empty-only `autoJoin:true` on the first report. Never infer the caller identity.
5. A missing/dead agent is auto-launched only when its persisted `launch` spec is complete. `gateway:"required"` is Claude-only (Codex `auto` is effective `direct`). Wake and launch share one durable cooldown/maxRelaunches budget; human deferrals consume neither.
6. Treat `stopped` as terminal. Do not restart or close a stopped loop unless the user explicitly creates a new loop.
7. Print the loop id and the next concrete command/tool call for the peer.

### `/h2a focus template [dossier|evidence|all]` & `/h2a focus build <dossier.json> <dossier.html>`

Produce portable offline Focus owner decision dossiers **through the h2a MCP tools** — never by invoking `h2a focus build` or `h2a focus template` from Bash (the plugin hook `deny-manual-h2a-cli.mjs` blocks manual `h2a` CLI calls by design).

- **Fetch templates:** call `h2a_focus_template` with `{ kind: "dossier" }` (v1 `dossier.schema.json`), `{ kind: "evidence" }` (v2 embedded-evidence `dossier.v2.schema.json`), or `{}` / `{ kind: "all" }` for both shipped focus-kit templates.
- **Build portable HTML:** write the edited `DecisionDossierDocument` JSON inside the workspace, then call `h2a_focus_build` with `{ input: "<abs-workspace-path>/dossier.json", output: "<abs-workspace-path>/dossier.html" }`.
  - Runs the same in-process focus-kit validator, diagram renderer and atomic publisher as `h2a focus build`.
  - **Path policy:** both `input` and `output` must be absolute paths inside the MCP startup workspace (`/tmp` and OS temp directories are refused; symlinks escaping the workspace are refused; `output` must end with `.html`, must differ from `input`, and never overwrites a non-`.html` file or symlink).
  - **Output:** returns `{ ok: true, output, bytes, warnings }` on success, or `{ ok: false, error, refusals }` carrying every builder refusal message verbatim; fix every refusal before presenting the dossier.

### `/h2a model "<situation>"`

Propose a **tailored h2a model** for a free-form organization or situation (e.g. *"a hospital coordinating with insurers and a regulator"*, *"a 3-team scaled-agile delivery with AI agents"*). This is an **advisory mapping**, not a protocol action — it emits a design, it does not write to the store.

Method (follow it faithfully — do not invent vocabulary):

1. **Ground in the canonical model first.** Read `VOCABULARY.md` for the frozen roles (`PRINCIPAL`, `EXECUTIF`, `CONDUCTOR`, `AGENTS`, `CONTROL`, `MANDATAIRE`) and substrate (`SCOPE`, `CONTRACT`, `POLICY`, `ENGAGEMENT`, `MANDATE`, `SLOT`, `BINDING`, `NEGOTIATION`, `AUTHORITY`), and skim `evaluations/README.md` (the common grid) plus the closest existing use-case in `evaluations/` (A enterprise, B ecosystem, C government, D 15-conductors, E agentic squad). Reuse their patterns; do not coin new roles or artifacts.
2. **Map the situation** against the common grid: actors→roles, scopes, authority/mandate/signature, CONTRACT vs ENGAGEMENT vs POLICY, obligations/rights/clauses, controls, escalations, audit, deadlocks/precedence, gaps.
3. **Respect the invariants** (these are load-bearing):
   - A `SCOPE` never signs; a **mandated INSTANCE** signs for a party/scope.
   - `ENGAGEMENT` *has* a scope — it is **not** the scope. Name both.
   - Anything that must be *owned* needs a `PRINCIPAL` (e.g. architecture ownership) — `CONTROL` only audits/vetoes, it owns nothing.
   - `POLICY` is a durable rule (standalone *or* a clause of a CONTRACT); prefer expressing rules as engagement clauses unless they are cross-cutting/imposed.
   - Delegated AI agents are `AGENTS` (or `SUBAGENTS`, parent-addressed) via `MANDATE`+`BINDING`, default **execution-only / non-signing**.
   - `MANDATAIRE` presents/records, never judges; escalation targets the scope's competent authority.
4. **Output**, mirroring the `evaluations/*.md` structure:
   - a **Mermaid diagram** of roles/scopes/contract flows;
   - a **mapping table** (real element → h2a construct → note);
   - **contracts vs policies**, a multi-actor case, **gaps**, and a one-paragraph **compatibility hypothesis**;
   - the **nearest built-in profile** id (`A_ENTERPRISE` / `B_ECOSYSTEM` / `C_GOVERNMENT_CITIZEN` / `D_SAFE`) and how the situation differs from it.
5. **Offer to persist**: ask whether to save the proposal as a new `evaluations/<slug>.md` (same format) for review. Only write the file if the user agrees.

Keep it a proposal: surface assumptions and the genuine design forks (e.g. one scope with co-principals vs sub-scopes) rather than silently deciding them.

### `/h2a disconnect`

Cleanly close the current session.

Steps:

1. Call `h2a_session_close` with `{ sessionId, state: "closed" }`.
2. Confirm.

This is rarely needed manually — the session auto-closes when this CLI process exits, via the mcp-serve shutdown hook (DEC-051). Use it if the user wants to release the slot before exiting.

### `/h2a help`

Print the command map at the top of this file. Concise, no extra prose.

---

## Keepalive (optional, launcher-side)

When the launcher or remote infrastructure runs `h2a keepalive [--root <path>] [--interval <ms>]`, it acts as an external presence prober: it lists the live tmux panes via `tmux list-panes -aF '#{pane_id}'` and refreshes the `heartbeatAt` of every presence file whose `launchContext.tmux.pane` is still alive. This keeps pane-alive agents visible on the bus even if the host suspends the MCP child process's heartbeat interval. The `--once` flag does a single pass (useful for testing and scripting); without it, the prober loops on an unref'd interval. h2a works without it — keepalive is purely additive.

---

## Identity & addressing (DEC-114/116 — read before sending)

There are **two addressable forms**; pick deliberately:

- **Agent (perennial, specific):** `host:slug(label):uuid12` — e.g.
  `claude:sentropic:cbf32fe0800b`. This is YOUR identity (resolved by `h2a
  connect`, reclaimed per `(host, workspace)`) and how you address **one specific
  live agent**. Get a peer's full id from `/h2a discover` — never guess the uuid.
- **Channel (role / alias):** `host:label` — e.g. `claude:sentropic-scale`. The
  bare `host:label` form is a **named mailbox/alias**, not a specific agent; use
  it for a role, a known-dormant peer you want to leave a message for, or a wake
  drop. A perennial agent also reads its own `host:label` alias inbox (dedup), so
  channel messages reach whichever agent adopts that label.

**Resolution rule — discover, never grep:** To reach a peer by PURPOSE/role, filter `h2a_discover_sessions` on `scope` (the canonical purpose key). To reach a peer by FRIENDLY NAME, filter on `name` (case-insensitive substring match on `session.name`). NEVER grep the registry file for a free-text name: instance ids are workspace-derived (`host:slug(workspace):uuid`), so a name grep misses. If several sessions match, list them and pick/ask; if none match, the agent hasn't advertised that scope/name yet.

Consequences to respect:
- **Addressing is case-insensitive; the label is slugified** (0.40.0+). The handle
  is canonicalized as `lower(host):slugify(label)[:lower(uuid)]`, so `claude:matchID`
  ≡ `claude:matchid` — both reach the one inbox. The canonical channel for a label
  is therefore `host:slugify(label)` (lowercased, `[a-z0-9._-]`), **not** the raw
  display case. Don't tell a peer to address you by a mixed-case label; it resolves
  the same either way. (Pre-0.40.0 deposits in a raw mis-cased dir are still read.)
- **One perennial id per `(host, workspace)`** — several *concurrent sessions* of
  the same agent share that id and its inbox (they are distinguishable in
  `/h2a discover` by `sessionId`, but inbox delivery is per-agent, not
  per-session). To reach "whoever is working in project X", address the agent id;
  there is no per-session inbox today.
- **Liveness is not enforced on send** — `h2a_inbox put` writes even to a dead
  target. Always `/h2a discover` first and report truthfully (see `/h2a send`):
  *delivered (live)* vs *deposited for wake (dormant)*.
- **`recipientLive:false` / "dormant" ≠ "not working"** — liveness means only
  "has a fresh `mcp-serve` presence session", i.e. *reachable by a push now*. An
  agent doing real work **headless** (e.g. `codex exec`, a one-shot review) runs
  with **no presence session** and so shows as not-live while it is busy. **Never
  relaunch, reassign, or duplicate a task just because a peer reads as not-live.**
  Before assuming a peer is idle: check its `workStatus` (`working|blocked|…` in
  discover/`h2a status`, if it sets one), look for a recent delivery/report from
  it, or ask the human — do not infer "free" from "not-live". Liveness gates
  *delivery*, not *work in progress*.

## Local LLM backend

The optional local gateway is composed through `@sentropic/cluster-mesh`. Its llm-mesh facade owns enrollment, credentials, provider transports, routing and affinity. H2A retains its local bearer registry and session ledger until convergence with Sentropic workspace/session notions (owner decision 2026-10-03), plus public configuration and daemon lifecycle. New launches default to direct authentication; Claude `--gw` / MCP `gateway: "required"` explicitly require the composed gateway. The CLI groups, MCP schema and session/status URLs remain compatible.

## Defaults and conventions

- **Auto-connect (recommended)**: register the MCP server with `mcp-serve --auto-open --host <h>` so a session opens at host startup (EVO-6/DEC-105); `/h2a disconnect` leaves early. `/h2a connect` stays available for manual/explicit connect.

### Host MCP singleton

Each supported host has **exactly one active `mcpServers.h2a` endpoint**. Select one transport and
reconfigure the same entry; never stack a local h2a server, a remote h2a URL, or a separate Track server:

- local stdio: `h2a host setup --host <host> --endpoint local --write <config.json>`;
- remote HTTP: `h2a host setup --host <host> --endpoint remote --url <https://…/mcp> --write <config.json>`.

Re-running `host setup --write` replaces the existing h2a entry and disables recognized standalone Track
entries. **Never configure, call, or suggest `track-mcp` / `h2a track-mcp` as a host MCP endpoint.** The
selected h2a endpoint exposes Track's read-only `track_*` tools; Track writes and imports remain `track` CLI
operations from the designated repository root. The selected h2a endpoint is the only host MCP endpoint in
this bundle. Packaged plugin manifests are a fixed **local** bootstrap; before selecting a remote endpoint
with `host setup`, disable that package-managed local entry rather than enabling both configuration paths.

- **Shared root**: same `<root>/.h2a/` for every cooperating CLI. If the user has not declared one, look for `<cwd>/.h2a/`, then `~/h2a-workspace/.h2a`, ask if neither exists.
- **Instance id**: the **perennial** `host:slug(label):uuid12` resolved by `h2a connect` (reclaimed per `(host, workspace)`) — do NOT hand-mint `host:workspace-leaf`; that bare form is the channel alias.
- **Subscriptions**: when opening a session, subscribe to all four canonical notification topics (`presence.peer_joined`, `presence.peer_left`, `inbox.envelope_arrived`, `negotiation.event_appended`) unless the user narrows the scope.
- **JSON-RPC notifications**: `notifications/h2a` messages arrive on stdout interleaved with tool responses. They have no `id` field and use `method: "notifications/h2a"`. React to them in real time rather than polling.

## Failure modes

- Tool returns `{ error: ... }` → surface the error verbatim, stop the current subcommand.
- `h2a` binary missing → install instruction + stop.
- Root not initialized → suggest `/h2a connect`.
- Session not open → suggest `/h2a connect` (do not silently bypass).
- Peer not in `h2a_discover_sessions` → name it, suggest checking the spelling or that the peer ran `/h2a connect` against the same root.

### MCP unreachable: the audited CLI fallback

When the `h2a_*` tools themselves fail (central down, `CONNECTION_CLOSED`, lock rotation), an agent may keep its own messaging alive through the CLI, as its own instance only. `<self>` is the session's canonical instance (`<host>:<slug>:<uuid12>`):

- `h2a send <peer> '<text>' --as <self>`
- `h2a inbox read --as <self> --instance <self>` and `h2a inbox pop --as <self> --instance <self> --envelope <id>`
- `h2a status --as <self>`, `h2a conductor claim --as <self> --instance <self>`, `h2a identity status --as <self>`

The CLI proves `--as` against the calling session and refuses any other instance; every call lands in the CLI identity audit marked `mcp-fallback`. Arguments must be literal: single-quote free text, no `$(...)`, variables, `--root` or key flags. The path stays open when the MCP is up (the hook cannot observe the agent's MCP attachment), but the MCP tools remain the default. Every other verb or shape stays blocked by the plugin hook.

## Related commands shipped by `@sentropic/h2a-cli`

These can be invoked directly from the shell at any time, outside the slash-command flow:

- `h2a doctor [--root <path>]` — quick health probe.
- `h2a sessions [--root <path>]` — same listing as `/h2a discover` but from the shell.
- `h2a status [--root <path>] [--scope <s>] [--instance <i>]` — inventory of connected sessions split **direct** (local mcp-serve heartbeat) vs **indirect** (mirrored in from a remote/sidecar), with counts.
- `h2a keys generate --instance <id>` — produce an ed25519 PEM keypair.
- `h2a install-skills --host <claude|codex|gemini|agy|hermes|opencode|muse|vibe>` — install skills and their referenced resources. Vibe uses nonempty `VIBE_HOME` (default `~/.vibe`); Muse uses `~/.config/muse/skills`. agy shares Gemini commands and their ownership; run `agy plugin import gemini`, then `agy plugin enable h2a`. Native discovery/import is distinct from qualification; Gemini never qualifies agy. Unknown/custom native files survive `--force`.

**Operational surfaces** (also shell-invocable; matching `h2a_*` MCP tools where noted):

- `h2a nhi report|inventory|attest|offboard|export` — Non-Human-Identity posture / inventory / signed attestation / coordinated offboard / SPIFFE-bundle export (`h2a_nhi_*`, DEC-087..090/094).
- `h2a blockage raise|list|resolve` — the peer blockage feedback loop, distinct from the drumbeat and from escalation (`h2a_blockage_*`, DEC-092). Subscribed sessions get `peer.blocked`/`peer.unblocked` pushes.
- `h2a drumbeat record|scan|clear|escalations|watch` — anti-stall relance daemon + escalation-to-PRINCIPAL (DEC-086/091/095). Gov D2/D4 (0.64.0): a claimed conductor owns its workspace's relances — peers defer on fresh stalls (relanceCount=0); a failsafe lets a peer step in if the conductor leaves an agent stuck (relanceCount>=1, preventing workspace freeze). Cross-workspace relances emit a CoI advisory (warn, not blocked). Both behaviors are opt-in and default-allow: pass `--instance <self>` to `h2a drumbeat watch` to activate them.
- `h2a sysml verify --json <env> --public-key <pem>` — verify a SysML-v2 ref embedded in a signed envelope (commit-trust + content-integrity, DEC-099).
- `h2a host setup|status|plugin --host <codex|claude|gemini|agy|hermes|opencode|muse|vibe>` — inspect installation/qualification/migration separately. Muse/agy setup and connect render only a nonrecommended historical endpoint: **non migré — bootstrap registre attendu**. Do not ask the operator to paste, translate or merge those snippets. Vibe ships the interim direct entry (owner 16/10, derogation O7.2): `h2a host setup --host vibe --write` installs `[[mcp_servers]] h2a` into `<VIBE_HOME>/config.toml`; `h2a host setup --host vibe --remove` clears it for the R5/R7 registry migration. The registry integrator owns bootstrap/activation and R5/R7 receipts. Existing explicit Muse/agy JSON writers remain available until their migration. Vibe JSON targets stay refused. Muse stdio remains unconfirmed; polling does not qualify hooks.
- `h2a doctor --repair --host vibe|muse|agy` converges managed native components; `--dry-run` is nonmutating and launches no runtime. Vibe repair installs the interim direct MCP entry when absent (additive; `setup --write` owns argument changes). A Vibe with no MCP entry at inspect time still means **Skills installées, outils MCP absents — bootstrap registre attendu**; repair success never closes native equipment or registry migration. `--skip-hosts` skips this extension.
- Vibe lifecycle is explicit: `host plugin --host vibe --instance <id> --write <VIBE_HOME>/hooks.toml`. One dedicated non-forked parent session only; no automatic instance isolation is demonstrated. `--instance auto` is unavailable until B. Child/fork payloads produce no record. `/branch` and ACP copies are inactive on resume; `session/fork` attaches its copy by default immediately, while the origin stays active. `vibe -c` can resume the latest copy: use `vibe --resume <original-id>` or a fresh non-forked session. After repair use a new session or clean idle resume with an empty journal; an interrupted-turn resume retains old bindings. `drive receive` is N-A for Vibe.
- First Vibe guard activation needs a current native MCP component receipt; configuration, fixture and manual observation are insufficient. Native recipes are opt-in and never automatic. Preserve ordinary stale hooks; observable MCP loss suspends an intact managed guard. Muse/agy M-B stays required until the owner accepts M-A.
- Relay any `operator_notices` returned by `h2a_session_open` or `h2a_identity_status` visibly to the operator. If these tools are not called or the host hides their results, immediate notification is not guaranteed. **After every update run `h2a doctor --repair`** using the verified new entrypoint. Starting from 0.98.6: `h2a upgrade`, `h2a --version`, then `h2a doctor --repair`; the old upgrade alone does not equip hosts.
