# h2a MCP Reliability Contract v1

- Status: **normative**, version 1 (increment MR-00 of the "h2a MCP Reliability v1" product).
- Base: `origin/main` at `96196935c`. Line references to `packages/h2a/src/registry/cli-registry.ts` are identical at `4f8d211da`, the base of the evidence inventory.
- Evidence: the `mcp-rel` evidence inventory and stabilisation plan (Track item `01MA8145RXCKC8VBMARE0C3707`). Each clause below cites the issue, PR, commit or code reference that motivates it. Labels: **verified (RED)**, **verified (code)**, **reported**, **unverified**, with the meaning defined in that inventory.
- Enforcement in this version: section 6 (error-code registry) is enforced by `packages/h2a/test/mcp-error-registry.test.js`. The other clauses are enforced by the `mcp-soak` harness (MR-01, MR-02) and the field report `h2a mcp health` (MR-03) when those increments land; until then their status is `not covered`.
- Owner decisions D1 to D7 are open. Every clause that depends on one is written as "pending owner decision Dn" with its options. This contract does not choose among them.

The key words MUST, MUST NOT, SHOULD and MAY are to be read as described in RFC 2119.

## 1. Scope

This contract defines what "the h2a MCP works" means for every host session, in terms that a test or a field counter can check. It covers:

- the **host-facing process**: the stdio MCP server a host launches (`h2a registry-bridge serve`, entry point `cmdRegistryBridge`, `packages/h2a/src/registry/cli-registry.ts:599`, and the central shim it delegates to);
- the **central**: the shared MCP central that host-facing processes attach to (shared by default since `a0de657f9`, 2026-10-04);
- **delivery** of signed envelopes to a live recipient session;
- **upgrades** of the installed CLI and of host plugins while sessions are live.

Out of scope for v1: hosted HTTP transports, the content of individual tool results, and the generic job model (INV-12 states the bound; the job contract is a later increment series).

## 2. Terms

| Term | Meaning |
|---|---|
| Host | The agent CLI that launches the host-facing process over stdio (Claude Code, Codex, agy, Vibe). |
| Host-facing process | The process the host talks to over stdio. Its exit is observed by the host as a closed server (`CONNECTION_CLOSED` in Claude Code). |
| Boot | From process spawn to the answer to `initialize`. |
| Host EOF | The host closes stdin of the host-facing process. It is the only normal end of that process. |
| Central generation | One lifetime of the central process, identified by its marker. A crash, kill, OOM, watchdog exit, handover, port change or reboot starts a new generation. |
| Attachment | The binding of one host-facing process to one central generation. |
| Boundary refusal | Any refusal the host-facing process emits before or instead of delegating to the central. Section 6 registers every code. |
| Degraded state | The host-facing process is up, has answered `initialize`, and serves a status explaining a fault, while other tools return a typed error. |
| Soak profile | 35 attachments (25 Claude, 5 Codex, 5 agy fixtures), a hostile I/O schedule, a 21 GiB sparse workspace fixture and seeded chaos. Fixtures only; never a live root, bus, keyring or workspace. |

## 3. Host model

The contract is written against the observed behaviour of hosts, not against an ideal MCP client. The `mcp-soak` host model (MR-01) MUST encode each row as a profile, and each row MUST be re-measured when the host version changes.

| Behaviour | Claude Code | Codex | agy | Status and evidence |
|---|---|---|---|---|
| Caches a server exit at start and retries later | yes, about 15 min ("Skipping connection (recent failure cached, retries automatically in 15 min)") | unknown | unknown | **reported** #1080 (Claude); `unverified` for the others |
| Recovers a closed server without a human | no: a manual `/mcp` is needed | unknown | unknown | **reported** #1080, D-040 (`0ZWBMTBX`) |
| Defers tool schemas when the catalogue is large | yes; the agent may conclude h2a is absent | unknown | unknown | **reported** #1126 |
| Acts on `notifications/tools/list_changed` | expected per MCP; not measured on this fleet | unknown | unknown | `unverified` |
| Shows a custom notification method (`notifications/h2a`, `notifications/h2a/session_state_gap`) to the model | no | unknown | unknown | **verified (code and RCA)** PR #1192; `packages/h2a/src/runtime/mcp/notifications.ts:21, 543`; `shim-bridge.js:438, 556` |
| Renders stderr of the server over its terminal UI | yes when stderr is a TTY | unknown | unknown | **verified (RED)** #980; #873 |
| Rejects some JSON-schema shapes (`$ref`, recursive cycles) | no | no | yes | **verified (RED)** PR #496, #528 |

Consequence (normative): because one exit at boot costs a Claude session about 15 minutes of no h2a, plus a human `/mcp`, an exit of the host-facing process is never an acceptable way to signal a fault (INV-1).

## 4. Invariants

Each invariant is normative. "Status today" is the state at the base of this contract.

| ID | Invariant | Status today | Evidence | Increments |
|---|---|---|---|---|
| INV-1 | The host-facing MCP process MUST NOT exit before host EOF. Every fault MUST be served as a typed degraded state: `initialize` is answered, a status tool explains the fault, and other tools return typed errors. Fail-closed means "no delegation", never "no process". For integrity faults the serving mode is pending owner decision D3 (section 6.4). | violated: 23 `return refuse(...)` sites in `cmdRegistryBridge` exit with code 2 before `initialize` | **verified (code)** `cli-registry.ts:623-628`, sites at lines 635 to 1014; #1080, #1073, PR #477, #563, #1081 | MR-04a, MR-04b, MR-05 |
| INV-2 | Any change of central generation (crash, kill, OOM, watchdog, handover, port change, reboot) MUST be followed by every live host-facing process within the A2 or A3 bound, with no human action. | partial: followed since #1083 for restarts; reboot and attach-only paths open | **verified (RED)** PR #597, #677, #929, #1083; **reported** #1074 comment (19 attachments before, 20 after); open #1073, #1107 | MR-02, MR-12 |
| INV-3 | An authentic predecessor install inside the compatibility window (section 8) MUST NOT cause a refusal, whatever the release graph. | violated on non-linear graphs | **verified (code and RCA)** `bridge-lock.ts:229` (`PRIOR_SHIPPED_ENTRY_DIGESTS`), PR #1006, #1020, #1073; Track `01M8E1RC8B3DTBYR7WF39BJFAV` | MR-07, MR-08, MR-09 |
| INV-4 | The served catalogue MUST equal the manifest for (host, profile, mode). Any transition MUST be declared and MUST emit `notifications/tools/list_changed`. Tests MUST reference the manifest, never a literal tool count. | violated: the same build serves 105 or 98 tools with only a stderr diagnostic; 23 commits edited literal count pins | **verified (code)** `0888ab211`, `95c170e6e`, `6ee7424d7`, `31c149797`; `docs/contracts/golden/mcp-tools.json` | MR-06 |
| INV-5 | No unbounded synchronous work MUST be reachable from a central handler or timer. The event loop has a lag budget (A9), and the central MUST shed load before its watchdog fires. | violated for unnamed sites | **verified (RED)** PR #934, #947, #950, #951, #1077; `unverified` for #826, #1074 | MR-10, MR-11 |
| INV-6 | The central's resources MUST be bounded and independent of what it hosts. Nothing it spawns MUST be charged to its cgroup. | partial | **verified (RED)** PR #695, `57da587d9`; **reported** #1011 | MR-02 (S08) |
| INV-7 | Read-only tools MUST NOT take the writer lock. Lock waits MUST be bounded and typed, naming the holder. No lock MUST outlive its operation plus a TTL. | violated | **verified (RED)** PR #729, #856, #950; open #760, #854, #1063, #946 | MR-13, MR-20 |
| INV-8 | After any (re)attach, one idempotent reconciliation MUST yield exactly one live presence, a retryable identity state for transient causes, and the claim the verified lineage entitles. The lineage rule across resume is pending owner decision D4. | violated: separate restore paths race | **verified (code)** PR #705, #730, #929, #1176; #1099 | MR-17, MR-18 |
| INV-9 | Zero silent drops. Every send MUST return a delivery state (section 7). Every envelope MUST either reach `surfaced` or appear as unsurfaced with its age, to the sender and to the operator. A delivery path MUST NOT be removed without a replacement or an explicit state in the same change. | partial: `stored_unsurfaced` is returned to the sender; no age, no operator view | **verified (code)** `b354140ec`, PR #1192 (`packages/h2a/src/runtime/send.ts:66-85, 209`); #971 | MR-14, MR-15, MR-16 |
| INV-10 | Host-visible events MUST use host-supported channels only. A custom notification method MUST NOT be the sole carrier of a must-see event. | violated | **verified (code)** `notifications.ts:21, 543`; `shim-bridge.js:438, 556`; PR #1192 RCA | MR-15 |
| INV-11 | Every admitted operation MUST end in a reply or a typed terminal outcome within its budget plus grace. Operations of vanished owners MUST be reconciled, never left as permanent blockers. | violated | **verified (RED)** PR #605, #634, #869, #945, #972; open #900, #940 | MR-19a, MR-19b |
| INV-12 | No tool call MUST hold the host longer than a fixed bound (A13). Longer work MUST be a job: submit, then fetch. | violated for some long tools | **verified (RED)** PR #561, #851; owner rule Track `01M8C3W9Y6HVXBJXABAQ6QDVMZ` | later job-model series |

## 5. Acceptance criteria

The targets below are the **proposed** values. Their adoption is pending owner decision D6, with the options: (a) accept the table as written; (b) tighten it; (c) relax it. Until D6 is recorded, the harness and the field report MUST evaluate against these values and MUST label the result `proposed`.

Every criterion has a soak scenario (MR-02) and a field counter in `h2a mcp health` (MR-03).

| ID | Criterion | Target (soak profile) | Field target (`h2a mcp health`) | Invariant |
|---|---|---|---|---|
| A1 | Boot availability: `initialize` answered by the host-facing process, for every central state and every registered refusal cause (section 6) | 100 % of boots; ≤ 2 s p99; 0 exits before host EOF | 0 boot exits per 14 days | INV-1 |
| A2 | Restart follow: a read-only tool call succeeds on the new generation after crash, SIGKILL, watchdog exit, handover or port change | 100 % of bridges ≤ 15 s p99 after the new generation is SERVING; 0 manual `/mcp` | 0 manual `/mcp` reported | INV-2 |
| A3 | Reboot: sessions started before the central attach after it is SERVING (the start mode is pending owner decision D5) | 25 of 25 ≤ 30 s | same | INV-2 |
| A4 | Degraded self-heal: a boot fault cleared mid-session (lock rotated, pause lifted, central back) leads to full service with `list_changed` | ≤ 30 s after clearance | same | INV-1, INV-4 |
| A5 | Upgrade: N to N+1 install (linear or non-linear graph, RC or stable) with 25 live bridges | 0 exits; 0 refusals of authentic predecessor locks; drift visible ≤ 60 s | 0 `integrity_mismatch` on authentic installs | INV-3 |
| A6 | Catalogue: `tools/list` name set and schema digest equal the manifest in every mode, or match a declared delta plus `list_changed` ≤ 2 s | 100 % | N-A | INV-4 |
| A7 | Zero silent drop: every send returns a send state of section 7.1; every envelope is surfaced or visible with its age | 100 %; 0 envelopes unread > 24 h unreported | same | INV-9 |
| A8 | Surfacing latency: envelope shown to an active recipient, on hosts with a channel (for Claude Code, the channel is pending owner decision D1) | ≤ 60 s p95 | same | INV-9, INV-10 |
| A9 | Central liveness: event-loop lag | p99 ≤ 200 ms, max ≤ 2 s over 24 h; 0 watchdog exits | ≤ 1 watchdog exit per week | INV-5 |
| A10 | Central resources: RSS slope after warm-up; children in the central cgroup | ≤ 1 MB/h over 24 h; 0 | no oomd kill | INV-6 |
| A11 | Locks: read-only tools; mutating tools; name locks | 0 `mutation_lock_*` on read-only tools; wait ≤ 10 s, then typed busy with `holder`, `holderAgeMs`, `source`, `waitedMs`, `retryable`; name-lock TTL ≤ 60 s after fence | 0 permanent name locks | INV-7 |
| A12 | Presence and claim after reconnect, resume or reboot | presence live and claim restored ≤ 10 s; exactly 1 live presence per instance at every sample; 0 non-retryable latches for transient causes | same | INV-8 |
| A13 | Operations and long tools | every admitted call ends ≤ budget plus 5 s; orphan operations reconciled ≤ 10 min; 0 tool calls holding the host > 25 s | 0 permanent blockers | INV-11, INV-12 |

Rules for assertions (normative, from C13 of the inventory): reliability assertions MUST be counts, ratios or percentiles over seeded, controlled runs. A raw wall-clock ceiling inside a unit test MUST NOT be used to assert an acceptance criterion. A failing run MUST keep its artefacts: report JSON, central log, freeze reports and seed.

## 6. MCP-boundary error-code registry

### 6.1 Wire shape today

At the base of this contract, every boundary refusal goes through the local `refuse` function of `cmdRegistryBridge` (`cli-registry.ts:623-628`). It:

1. writes one JSON-RPC message on stdout: `{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"<code>: <text>"}}`;
2. writes `h2a registry-bridge serve: <code>: <text>` on stderr;
3. returns exit code 2, before `initialize` is answered.

This is the behaviour INV-1 forbids. The registry records it per code in the `today` field so that MR-04a and MR-04b can change each code with a visible diff.

### 6.2 Rules

- **R1.** Every code that a boundary site can emit MUST be registered with `status: "active"`. A boundary site is a call to the declared refusal function inside a declared host-facing entry point (`boundarySites`).
- **R2.** A site whose code argument is not a string literal MUST be resolved through a `dynamicSources` entry that names the producers feeding it: a type union of codes, or the `code` literals and throw-helper literals of a declared file or function. An expression with no declared producer is a test failure: the scan fails closed.
- **R3.** Every `active` code MUST be reachable from at least one site. A code that no site can emit is either removed or marked `planned` with the increment that introduces it.
- **R4.** Each entry MUST state its meaning, its behaviour `today`, its `target` behaviour, and the invariants it serves.
- **R5.** A change that adds, removes or re-routes a boundary site MUST update this registry in the same change. `packages/h2a/test/mcp-error-registry.test.js` enforces R1 to R4 statically.
- **R6.** Codes are `snake_case`. The degraded-state prefix `mcp_degraded:<code>` reuses a registered code as its suffix; it never introduces a new cause.

### 6.3 Known gaps (status `source-gap`)

- **Open-set catches.** Four sites pass `(error as { code?: string }).code ?? <literal>` from a `catch` (lines 928, 958, 975, 986). Such a catch can also receive an error from a module that is not a declared producer (for example a Node `fs` error carrying `ENOENT`), and the site would forward that foreign code to the host. The static scan cannot enumerate those codes. The registry marks the source `openSet: true`. MR-04a SHOULD normalise any unregistered code to a registered one at the boundary.
- **Scope of v1.** The v1 registry covers the boot boundary of the host-facing process only. Tool-call error codes inside a served session (`mutation_lock_*`, `tool_unavailable_on_generation`, `identity_*`, `central_unavailable` returned by the shim) are `not covered` by this scan. Later increments widen `boundarySites`; R1 then applies to them.
- **Dispatch-time codes.** `unknown_tool` is reachable statically through the open-set catch around the daemon composition (line 975), because `composeDaemonRegistryForServer` throws it. Whether the boot preflight can emit it is `unverified`; the preflight dispatcher throws a code-less error that falls back to `invalid_entry`. The adapter codes `handler_error` and `handler_failed` (`sentropic-daemon.ts:253, 266, 292`) are returned inside tool results, not thrown at boot, and are outside the v1 scan.

### 6.4 Target behaviour per code class

| Class | Codes | Target |
|---|---|---|
| Central route and configuration | `central_unavailable` | Served degraded (INV-1, MR-04a): `initialize` answered; the existing `h2a_central_status` is served locally with cause and remedy; other tools return `mcp_degraded:central_unavailable`; self-heal per A4 (MR-05). |
| Integrity and install | `integrity_mismatch`, `missing_lock`, `invalid_entry` | Pending owner decision D3. Options: (a) exit, as today (the host caches the failure for about 15 min); (b) serve a degraded state with no delegation: no upstream tool runs, a status tool explains cause and remedy, and the process heals itself when the lock is rotated; (c) option (b), plus trust of an authentic predecessor by package provenance in addition to the compiled allow-list. If D3 selects (a), INV-1 carries an explicit exception for these three codes. |
| Version and protocol | `incompatible_version` | Served degraded with no delegation (INV-1). An authentic predecessor inside the window MUST NOT produce it (INV-3). |
| Lock, schema and binding admission | all other active codes | Served degraded with no delegation (INV-1): the code is the cause shown by the status tool and the suffix of `mcp_degraded:<code>`. |

### 6.5 Registry

The block between the markers is the machine-readable registry. Field meanings: `today` and `target` as in section 6.4; `invariants` lists INV ids; `increment` names the increment that changes or introduces the code.

<!-- mcp-boundary-error-registry:begin -->
```json
{
  "schemaVersion": 1,
  "contract": "mcp-reliability-v1",
  "boundarySites": [
    {
      "file": "packages/h2a/src/registry/cli-registry.ts",
      "function": "cmdRegistryBridge",
      "call": "refuse",
      "wire": "stdout JSON-RPC error {id:null, code:-32000, message:'<code>: <text>'}; stderr diagnostic; exit 2 before initialize",
      "evidence": "verified (code) cli-registry.ts:599, :623-628; 23 sites at lines 635-1014"
    }
  ],
  "dynamicSources": [
    {
      "expression": "errorCode",
      "openSet": false,
      "producers": [
        { "kind": "type-union", "file": "packages/h2a/src/registry/descriptors.ts", "name": "RegistryDiagnosticCode" },
        { "kind": "code-literals", "file": "packages/h2a/src/registry/bridge-lock.ts", "throwers": ["RegistryError"] }
      ],
      "evidence": "cli-registry.ts:687, :724 read (activeError).code from readBridgeLock (bridge-lock.ts:184-199), fallback missing_lock"
    },
    {
      "expression": "bounds.code",
      "openSet": false,
      "producers": [
        { "kind": "code-literals", "file": "packages/h2a/src/registry/cli-registry.ts", "function": "admitBridgeLockBounds" }
      ],
      "evidence": "cli-registry.ts:195 admitBridgeLockBounds returns {code, message} | null"
    },
    {
      "expression": "alignment.code",
      "openSet": false,
      "producers": [
        {
          "kind": "code-literals",
          "file": "packages/h2a/src/runtime/mcp-version-alignment.js",
          "function": "comparePluginAndCentralVersions",
          "whereProperty": { "name": "status", "value": "refuse" }
        }
      ],
      "evidence": "cli-registry.ts:1013-1014 refuses only when alignment.status === 'refuse'"
    },
    {
      "expression": "error.code",
      "openSet": true,
      "gap": "catch blocks forward any thrown .code; codes from undeclared modules (for example Node fs errors) are not enumerable statically (section 6.3)",
      "producers": [
        { "kind": "type-union", "file": "packages/h2a/src/registry/descriptors.ts", "name": "RegistryDiagnosticCode" },
        { "kind": "code-literals", "file": "packages/h2a/src/registry/bridge-lock.ts", "throwers": ["RegistryError"] },
        { "kind": "code-literals", "file": "packages/h2a/src/registry/sentropic-daemon.ts", "function": "composeDaemonRegistryForServer", "throwers": ["fail"] }
      ],
      "evidence": "cli-registry.ts:928 (normalizeConfiguration), :958 (verifyPackedManifestSurface), :975 (composeDaemonRegistryForServer), :986 (outer catch)"
    }
  ],
  "codes": [
    { "code": "central_unavailable", "status": "active", "meaning": "no qualified central route: unreadable central config, non-admitted route (for example foreign_installation_authority), failed ping, or operator pause", "today": "exit-2-before-initialize", "target": "served degraded; local h2a_central_status; self-heal (section 6.4)", "invariants": ["INV-1", "INV-2"], "increment": "MR-04a", "evidence": ["cli-registry.ts:846, 851, 869, 882, 883", "#1080", "#1081"] },
    { "code": "integrity_mismatch", "status": "active", "meaning": "bridge lock digest does not match the installed entry descriptor", "today": "exit-2-before-initialize", "target": "pending owner decision D3 (section 6.4)", "invariants": ["INV-1", "INV-3"], "increment": "MR-04b", "evidence": ["cli-registry.ts:815, 823", "bridge-lock.ts:229", "PR #1006", "PR #1020", "#1073"] },
    { "code": "missing_lock", "status": "active", "meaning": "no readable bridge lock at the explicit or plugin-default path", "today": "exit-2-before-initialize", "target": "pending owner decision D3 (section 6.4)", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:647, 797", "bridge-lock.ts:189, 192"] },
    { "code": "invalid_entry", "status": "active", "meaning": "lock binds another host or profile, unknown provider, or packed manifest asset missing or drifted", "today": "exit-2-before-initialize", "target": "pending owner decision D3 (section 6.4)", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:829, 919, 924, 958, 975, 986"] },
    { "code": "invalid_parameters", "status": "active", "meaning": "invalid serve parameters, hosted-read-only mode requested on a CLI bridge, or lock selection not equal to the served surface", "today": "exit-2-before-initialize", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-4"], "increment": "MR-04b", "evidence": ["cli-registry.ts:833, 940, 983"] },
    { "code": "unsupported_host", "status": "active", "meaning": "unknown --host value, or a provider requires a host feature the lock does not grant", "today": "exit-2-before-initialize", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:635", "admitBridgeLockBounds"] },
    { "code": "incompatible_version", "status": "active", "meaning": "explicit protocol markers of plugin and central disagree, or a provider has no compatible protocol version", "today": "exit-2-before-initialize", "target": "served degraded with no delegation; never for an authentic predecessor inside the window", "invariants": ["INV-1", "INV-3"], "increment": "MR-04b", "evidence": ["cli-registry.ts:1014", "mcp-version-alignment.js:86-98"] },
    { "code": "missing_binding", "status": "active", "meaning": "a selected provider references a binding the bridge does not supply, or a binding contract mismatches", "today": "exit-2-before-initialize", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:195-262 admitBridgeLockBounds"] },
    { "code": "duplicate_entry", "status": "active", "meaning": "registry diagnostic: duplicate provider entry", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "name_collision", "status": "active", "meaning": "registry diagnostic: two providers declare the same tool name", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-4"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "unsupported_schema_profile", "status": "active", "meaning": "registry diagnostic: a tool schema uses a profile the host cannot accept", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-4"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode", "PR #496", "PR #528"] },
    { "code": "unsupported_definition_kind", "status": "active", "meaning": "registry diagnostic: unknown definition kind in an entry", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "policy_weakened", "status": "active", "meaning": "registry diagnostic: a configuration weakens a declared policy", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "unsupported_presentation", "status": "active", "meaning": "registry diagnostic: presentation not supported by the host", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "restore_failed", "status": "active", "meaning": "registry diagnostic: a lock or receipt restore failed", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "published_then_edited", "status": "active", "meaning": "registry diagnostic: a published entry was edited after publication", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-3"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "stale_generation", "status": "active", "meaning": "registry diagnostic: the artefact belongs to a superseded generation", "today": "exit-2-before-initialize (via error.code)", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-2"], "increment": "MR-04b", "evidence": ["descriptors.ts RegistryDiagnosticCode"] },
    { "code": "unknown_tool", "status": "active", "meaning": "daemon composition: tool or adapter not in the active selection", "today": "exit-2-before-initialize when raised during preflight (via error.code; reachability unverified, section 6.3)", "target": "served degraded with no delegation", "invariants": ["INV-1", "INV-4"], "increment": "MR-04b", "evidence": ["sentropic-daemon.ts:459, 466, 484"] },
    { "code": "mcp_degraded:<code>", "status": "planned", "meaning": "typed error returned by every non-status tool while the host-facing process serves a degraded state; the suffix is a registered code", "today": "not emitted", "target": "returned by tools in degraded mode", "invariants": ["INV-1"], "increment": "MR-04a" },
    { "code": "central_busy", "status": "planned", "meaning": "load shedding: heavy call deferred while lag or lock queue exceeds the threshold, with retryAfterMs", "today": "not emitted", "target": "typed busy instead of a watchdog exit", "invariants": ["INV-5"], "increment": "MR-11" },
    { "code": "central_hung", "status": "planned", "meaning": "the central is alive but unresponsive since a time derived from probe failures, with the last freeze report", "today": "not emitted (clients see a bare central_unavailable, #826)", "target": "typed central_hung{since}", "invariants": ["INV-2", "INV-5"], "increment": "MR-12" }
  ]
}
```
<!-- mcp-boundary-error-registry:end -->

## 7. Delivery-state enum

### 7.1 Send result

Every send MUST return exactly one of these states (A7):

| State | Meaning | Shipped today |
|---|---|---|
| `surfaced` | The envelope was shown to the recipient agent through a host-supported channel (INV-10). | as `surfaced: true` on hosts with a wake path; not reachable for Claude Code (b354140ec) |
| `stored_unsurfaced` | The envelope is stored in the recipient inbox; no channel showed it. The sender receives a notice. | yes: `delivery: "stored_unsurfaced"`, `surfaced: false` (`send.ts:66-85, 209`, PR #1192) |
| `queued` | Accepted for delivery; the recipient is not live yet. | `not covered` |
| `refused` | Not accepted (for example signature, routing or policy); carries a typed code. | partial: refusals exist as errors, not as a delivery state |

### 7.2 Envelope lifecycle

Each envelope MUST persist one lifecycle state, queryable by the sender after the send and visible to the operator (MR-14):

`deposited` → `surfaced` → `read`

- An envelope in `deposited` beyond the aging bound MUST be reported to the sender and to the operator with its age (MR-16). The bound follows A7 (24 h, proposed, pending owner decision D6).
- A state MUST NOT move backwards. `read` implies `surfaced`.
- Removing or disabling a delivery path MUST keep every affected envelope visible as `deposited` with its age (INV-9; the `b354140ec` lesson).

### 7.3 Claude Code surfacing channel

The channel that moves a Claude Code envelope from `deposited` to `surfaced` is **pending owner decision D1**. Options:

- (a) host channel push, where the installed Claude Code supports an MCP channel capability; reaches an idle session; depends on host version, launch flags and allow-listing (`unverified` for this fleet);
- (b) plugin hook notice: the h2a plugin hook adds "N signed messages pending, oldest T" to the next turn; never touches the terminal; cannot wake an idle session;
- (c) guarded terminal wake, only for sessions h2a hosts in its own PTY, behind the G3 guards (activity floor, draft detection);
- (d) passive only: `stored_unsurfaced` plus aging alarms.

Whatever D1 selects, a custom notification method MUST NOT be the sole carrier (INV-10), and option (d) alone leaves A8 unmet for Claude Code.

## 8. Compatibility window

- **Window.** For an installed version N, the window is the set of versions published on the `latest` or `next` channel from N-1 to N+1, measured over the **published release graph**, including non-linear graphs (a stable cut from rc.k while `next` carries rc.k+2, as for v0.98.12 against rc.40 and rc.41: PR #1006, #1020, #1073).
- **Authentic predecessor.** A lock or install produced by a version inside the window, whose artefacts verify against that published version.
- **Rule (INV-3).** Inside the window, an authentic predecessor MUST NOT produce `integrity_mismatch`, `missing_lock` or `incompatible_version`. Outside the window, the refusal MUST name the window and the remedy.
- **Digest completeness (MR-07).** Release CI MUST fail if any version published on `latest` or `next` inside the window lacks its predecessor entry digest, computed from verified tarballs in Node.
- **Integrity anchor.** How an authentic predecessor is recognised is pending owner decision D3: today only the compiled allow-list `PRIOR_SHIPPED_ENTRY_DIGESTS` (`bridge-lock.ts:229`); option (c) of D3 adds package provenance.
- **Re-pin rule.** Which descriptor changes require a lock re-pin is `source-gap`: no rule exists today (C5 of the inventory). MR-07 and MR-08 MUST define it before INV-3 can be asserted green.
- **Release velocity.** How fast versions reach live sessions is pending owner decision D2. Options: (a) status quo, every RC reaches live sessions; (b) a fleet channel promoted at most weekly and only with a green 24 h soak report, RCs going only to opted-in canary sessions; (c) freeze all releases until the definition of done (section 10). D2 gates MR-21.
- **Running bridges.** A running host-facing process MUST keep serving when its plugin cache directory is removed or its install is replaced in place (S10). The underlying mixed-version hypothesis is `unverified`; MR-09 confirms or refutes it.

## 9. Other pending owner decisions

These decisions are open. The clauses that depend on them are not normative until the decision is recorded.

- **Pending owner decision D4: conductor role and session class across resume** (INV-8, MR-18; #936, #1032, #1084, #1135). Options: (a) always re-granted by the owner; (b) follow the verified conversation lineage (same conversation, same workspace, prior class human), with the owner notified; (c) an attested re-claim the owner approves each time.
- **Pending owner decision D5: central start mode on a supervised host** (A3, S06; #1107, #1073, #1116). Options: (a) status quo, bridges may start an autonomous central; (b) attach-only by default wherever a supervised user unit is installed, autostart elsewhere; (c) supervised-only everywhere.
- **Pending owner decision D7: new MCP surface while the contract does not hold** (INV-4; #1126; 79 to 105 tools in 15 days). Options: (a) no freeze; (b) freeze additions of tools and central-hosted features until the Phase 1 to 3 increments are green, then a profile-based catalogue; (c) full feature freeze.

D1 is in section 7.3, D2 and D3 in sections 6.4 and 8, D6 in section 5.

## 10. Definition of done: "MCP stable"

1. The 24 h soak (tier T3) is green on two consecutive promoted releases, with every criterion A1 to A13 at target.
2. Then 14 consecutive days of field `h2a mcp health` across the fleet: A1, A2, A5 and A7 at 100 %; at most 1 watchdog exit per week; no oomd kill; zero manual `/mcp`.
3. The health report and operator notes are recorded weekly in Track item `01MA8145RXCKC8VBMARE0C3707`.

## 11. Change control

- A change to an invariant, a criterion, the registry rules or the delivery-state enum is a contract change: it MUST bump the version of this document and state its reason.
- **Stop-the-line.** A new field MCP incident first gets a replay scenario, RED in the corpus. No fix merges without its scenario.
- A review follow-up that names a reliability risk becomes a blocking Track item with an owner and a date (the dropped follow-ups `01M8E1RC8B3DTBYR7WF39BJFAV` and `01M8C3W9Y6HVXBJXABAQ6QDVMZ` preceded the 12-16 and 12-17 recurrences).
- No delivery or recovery path is removed without its replacement or an explicit visible state in the same change (INV-9).
- No literal tool counts in tests after MR-06 (INV-4).
- No timeout is widened without a measured reason from a soak report.
