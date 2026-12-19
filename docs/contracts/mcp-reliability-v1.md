# h2a MCP Reliability Contract v1

- Status: **normative**, version 1.1 (increment MR-00, amended by MR-00b on 2026-12-19: owner decisions applied; reason in section 11).
- Base: `origin/main` at `96196935c`. Line references to `packages/h2a/src/registry/cli-registry.ts` are identical at `4f8d211da`, the base of the evidence inventory.
- Evidence: the `mcp-rel` evidence inventory and stabilisation plan (Track item `01MA8145RXCKC8VBMARE0C3707`). Each clause below cites the issue, PR, commit or code reference that motivates it. Labels: **verified (RED)**, **verified (code)**, **reported**, **unverified**, with the meaning defined in that inventory.
- Enforcement in this version: section 6 (error-code registry) is enforced by `packages/h2a/test/mcp-error-registry.test.js`. The other clauses are enforced by the `mcp-soak` harness (MR-01, MR-02) and the field report `h2a mcp health` (MR-03) when those increments land; until then their status is `not covered`.
- Owner decisions are recorded (2026-12-19, Track item `01MA8145RXCKC8VBMARE0C3707`, section 9). Every clause that depended on one states the decided rule and cites "Owner decision Dn". D5 is applied by default (reversible) and recorded as such.

The key words MUST, MUST NOT, SHOULD and MAY are to be read as described in RFC 2119.

## 1. Scope

This contract defines what "the h2a MCP works" means for every host session, in terms that a test or a field counter can check. It covers:

- the **host-facing process**: the stdio MCP server a host launches (`h2a registry-bridge serve`, entry point `cmdRegistryBridge`, `packages/h2a/src/registry/cli-registry.ts:599`, and the central shim it delegates to);
- the **central**: the shared MCP central that host-facing processes attach to (shared by default since `a0de657f9`, 2026-10-04);
- **delivery** of signed envelopes to a live recipient session;
- **upgrades** of the installed CLI and of host plugins while sessions are live.

Out of scope for v1: hosted HTTP transports and the content of individual tool results. The generic job model is in scope: INV-12 states its contract fields; the detailed job contract section lands with MR-28a.

## 2. Terms

| Term | Meaning |
|---|---|
| Host | The agent CLI that launches the host-facing process over stdio. Host matrix: Claude Code, Codex, agy, Muse Code and Vibe on the registry bridge (`packages/h2a/src/registry/host-bootstrap.ts:67`); Gemini, Hermes and OpenCode on the direct `h2a mcp-serve` path. |
| Host-facing process | The process the host talks to over stdio. Its exit is observed by the host as a closed server (`CONNECTION_CLOSED` in Claude Code). |
| Boot | From process spawn to the answer to `initialize`. |
| Host EOF | The host closes stdin of the host-facing process. It is the only normal end of that process. |
| Central generation | One lifetime of the central process, identified by its marker. A crash, kill, OOM, watchdog exit, handover, port change or reboot starts a new generation. |
| Attachment | The binding of one host-facing process to one central generation. |
| Boundary refusal | Any refusal the host-facing process emits before or instead of delegating to the central. Section 6 registers every code. |
| Degraded state | The host-facing process is up, has answered `initialize`, and serves a status explaining a fault, while other tools return a typed error. |
| Soak profile | 35 attachments (25 Claude, 5 Codex, 5 agy fixtures, plus one fixture profile per other host of the matrix, INV-15), a hostile I/O schedule, a 21 GiB sparse workspace fixture and seeded chaos. Fixtures only; never a live root, bus, keyring or workspace. |

## 3. Host model

The contract is written against the observed behaviour of hosts, not against an ideal MCP client. The `mcp-soak` host model (MR-01) MUST encode each row as a profile, and each row MUST be re-measured when the host version changes.

| Behaviour | Claude Code | Codex | agy | Muse Code | Vibe | Status and evidence |
|---|---|---|---|---|---|---|
| Picks up the declared stdio MCP server | yes | unknown | unknown | `unverified` | unknown | Muse stdio pickup: `unverified`, `packages/h2a/src/hosts/muse.ts`; measured by MR-01b |
| Caches a server exit at start and retries later | yes, about 15 min ("Skipping connection (recent failure cached, retries automatically in 15 min)") | unknown | unknown | unknown | unknown | **reported** #1080 (Claude); `unverified` for the others |
| Recovers a closed server without a human | no: a manual `/mcp` is needed | unknown | unknown | unknown | unknown | **reported** #1080, D-040 (`0ZWBMTBX`) |
| Defers tool schemas when the catalogue is large | yes; the agent may conclude h2a is absent | unknown | unknown | unknown | unknown | **reported** #1126 |
| Acts on `notifications/tools/list_changed` | expected per MCP; not measured on this fleet | unknown | unknown | unknown | unknown | `unverified` |
| Shows a custom notification method (`notifications/h2a`, `notifications/h2a/session_state_gap`) to the model | no | unknown | unknown | unknown | unknown | **verified (code and RCA)** PR #1192; `packages/h2a/src/runtime/mcp/notifications.ts:21, 543`; `shim-bridge.js:438, 556` |
| Renders stderr of the server over its terminal UI | yes when stderr is a TTY | unknown | unknown | unknown | unknown | **verified (RED)** #980; #873 |
| Rejects some JSON-schema shapes (`$ref`, recursive cycles) | no | no | yes | unknown | unknown | **verified (RED)** PR #496, #528 |
| Hook events whose output reaches the model | `UserPromptSubmit` (installable, `cli.ts:5853-5930`); `PostToolUse`: to measure | `UserPromptSubmit` | `PreToolUse` scope hook; visibility unknown | `PreToolUse` scope hook; visibility unknown | `post_agent`; unknown | MR-01b |
| Cross-session message path | `SendMessage` tool (agent-side); non-agent interface unknown | unknown | unknown | unknown | unknown | MR-15c |

Consequence (normative): because one exit at boot costs a Claude session about 15 minutes of no h2a, plus a human `/mcp`, an exit of the host-facing process is never an acceptable way to signal a fault (INV-1).

**Host coverage rule (Owner decision D1, owner rule of 2026-12-19).** Every h2a feature targets every host of the matrix. Each change MUST declare its coverage per host (`covered`, `N-A` with reason, or `not covered` with a follow-up increment) and MUST be validated live on at least Claude Code and Muse Code, plus the fixture profile of every covered host (INV-15).

## 4. Invariants

Each invariant is normative. "Status today" is the state at the base of this contract.

| ID | Invariant | Status today | Evidence | Increments |
|---|---|---|---|---|
| INV-1 | The host-facing MCP process MUST NOT exit before host EOF. Every fault MUST be served as a typed degraded state: `initialize` is answered, the full manifest catalogue is listed, `h2a_central_status` explains the cause and the remedy, and every other tool returns `mcp_degraded:<code>`. Healing MUST NOT depend on the host honouring `list_changed`. This holds on every host of the matrix. Fail-closed means "no delegation", never "no process". For integrity faults (`integrity_mismatch`, `missing_lock`, `invalid_entry`) the process MUST serve a degraded state with no delegation: no upstream tool runs (applied by default; section 6.4). Recognition of an authentic predecessor follows Owner decision D3 (section 8). | violated: 23 `return refuse(...)` sites in `cmdRegistryBridge` exit with code 2 before `initialize` | **verified (code)** `cli-registry.ts:623-628`, sites at lines 635 to 1014; #1080, #1073, PR #477, #563, #1081 | MR-04a, MR-04b, MR-05 |
| INV-2 | Any change of central generation (crash, kill, OOM, watchdog, handover, port change, reboot) MUST be followed by every live host-facing process within the A2 or A3 bound, with no human action. | partial: followed since #1083 for restarts; reboot and attach-only paths open | **verified (RED)** PR #597, #677, #929, #1083; **reported** #1074 comment (19 attachments before, 20 after); open #1073, #1107 | MR-02, MR-12 |
| INV-3 | An authentic predecessor install inside the compatibility window (section 8) MUST NOT cause a refusal, whatever the release graph. Authenticity follows Owner decision D3 and the window follows Owner decision D2 (section 8). | violated on non-linear graphs | **verified (code and RCA)** `bridge-lock.ts:229` (`PRIOR_SHIPPED_ENTRY_DIGESTS`), PR #1006, #1020, #1073; Track `01M8E1RC8B3DTBYR7WF39BJFAV` | MR-07, MR-08s, MR-08a, MR-08b, MR-08c, MR-09 |
| INV-4 | The served catalogue MUST equal the manifest for (host, profile, mode). Any transition MUST be declared and MUST emit `notifications/tools/list_changed`. Tests MUST reference the manifest, never a literal tool count. | violated: the same build serves 105 or 98 tools with only a stderr diagnostic; 23 commits edited literal count pins | **verified (code)** `0888ab211`, `95c170e6e`, `6ee7424d7`, `31c149797`; `docs/contracts/golden/mcp-tools.json` | MR-06 |
| INV-5 | No unbounded synchronous work MUST be reachable from a central handler or timer. The event loop has a lag budget (A9). A static guard catches literal synchronous calls on these paths, and runtime attribution names any section over 50 ms. The central MUST shed load before its watchdog fires. | violated for unnamed sites | **verified (RED)** PR #934, #947, #950, #951, #1077; `unverified` for #826, #1074 | MR-10, MR-11 |
| INV-6 | The central's resources (memory, file descriptors, children) MUST be bounded and independent of what it hosts. Nothing it spawns MUST be charged to its cgroup. | partial | **verified (RED)** PR #695, `57da587d9`; **reported** #1011 | MR-02 (S08) |
| INV-7 | Read-only tools MUST NOT take the writer lock. Lock waits MUST be bounded and typed, naming the holder. No lock MUST outlive its operation plus a TTL. | violated | **verified (RED)** PR #729, #856, #950; open #760, #854, #1063, #946 | MR-13, MR-20 |
| INV-8 | After any (re)attach, one idempotent reconciliation MUST yield exactly one live presence, a retryable identity state for transient causes, and the claim the verified lineage entitles. Across resume, the conductor claim MUST be restored automatically when the host lineage is verified (host process frame of the host whose transcript continues the claimed conversation), with an audit record and an owner notification at every restore; without a verified proof the claim MUST wait for one owner approval at that resume (Owner decision D4, `q-reprise` = `p-lignee`, Track `01MA85K4D4XTYNP10YFSPARY6W`). | violated: separate restore paths race | **verified (code)** PR #705, #730, #929, #1176; #1099 | MR-17, MR-18 |
| INV-9 | Zero silent drops. Every send MUST return a delivery state (section 7). Every envelope MUST either reach `surfaced` or appear as unsurfaced with its age, to the sender and to the operator. A delivery path MUST NOT be removed without a replacement or an explicit state in the same change. | partial: `stored_unsurfaced` is returned to the sender; no age, no operator view | **verified (code)** `b354140ec`, PR #1192 (`packages/h2a/src/runtime/send.ts:66-85, 209`); #971 | MR-14, MR-15, MR-16 |
| INV-10 | Host-visible events MUST use host-supported channels only. A custom notification method MUST NOT be the sole carrier of a must-see event. Every host of the matrix MUST have the in-band tool-result notice (section 7.3, L0); hosts whose hooks reach the model add the turn note (L1); a push channel (L2) is used only where the host documents one. | violated | **verified (code)** `notifications.ts:21, 543`; `shim-bridge.js:438, 556`; PR #1192 RCA | MR-15a, MR-15b, MR-15c, MR-15d |
| INV-11 | Every admitted operation MUST end in a reply or a typed terminal outcome within its budget plus grace. Operations of vanished owners MUST be reconciled, never left as permanent blockers. | violated | **verified (RED)** PR #605, #634, #869, #945, #972; open #900, #940 | MR-19a, MR-19b |
| INV-12 | No tool call MUST hold the host longer than 25 s (A13). Longer work MUST be a job under one shared contract: `jobId`, state, deadline, result, 24 h retention, reconnect-safe, typed state across a generation change, off the event loop, one common result tool. | violated for some long tools | **verified (RED)** PR #561, #851; owner rule Track `01M8C3W9Y6HVXBJXABAQ6QDVMZ` | MR-28a, MR-28b, MR-29, MR-30, MR-31 |
| INV-13 | One writer per store. While a central is SERVING and holds the writer lease, it MUST be the only process that takes the store locks; other processes compute and submit. Reads MUST NOT take a writer lock. Heartbeats are kept in memory and persisted at a bounded rate. Without a lease holder, the direct-lock path is the fallback; the kernel lock stays the safety net (Owner decision D8, `q-ecriture` = `e-unique`, Track `01MA85K1R0FEXFME32C3NQMVT0`). | violated: at least 5 writer kinds take the store locks | **reported** stabilisation plan r2 §4.1 | MR-22, MR-23, MR-24, MR-25, MR-26, MR-27a, MR-27b |
| INV-14 | Every acceptance criterion MUST have a field signal readable over MCP, including when the central is down. Every record carries the host id, and host-dependent criteria are reported per host. Telemetry MUST NOT take a store lock, MUST NOT record message bodies or secrets, and is bounded on disk. | violated: no field signal | **verified (code)** no `h2a mcp health` command at the base | MR-03a, MR-03b, MR-03c, MR-03d |
| INV-15 | Every h2a feature targets all CLIs. Each change MUST declare its coverage for every host of the matrix (section 3). GREEN requires the fixture profile of every covered host and a live validation on at least Claude Code and Muse Code. A host-specific mechanism ships only with the equivalent for the other hosts, or with `not covered` rows that each name a follow-up (Owner decision D1, owner rule of 2026-12-19, Track `01MA85K3C2KHH0ACCZASPM4VGB`). | partial: no rule before version 1.1; Muse Code unmeasured | `packages/h2a/src/hosts/muse.ts` (stdio pickup `unverified`) | MR-01, MR-01b |
| INV-16 | At most one release reaches live sessions per calendar day (America/Toronto). Fleet installs follow only the fleet channel. The fleet channel moves only through a promotion that carries a green T3 report for the exact artefact digest, or a signed emergency record. A rollback to the previously promoted version is not a promotion (Owner decision D2, Track `01MA85K29K5H84XMHMTMG48F9D`; section 8). | violated: every publish reaches live sessions; RC `plugin.json` on `main` | **verified (code)** `.github/workflows/release.yml:548-566` | MR-21a, MR-21b, MR-21c, MR-32a, MR-32b |
| INV-17 | No new MCP tool name without an arbitration. A name added to the served catalogue MUST have an admission card with the architect recommendation and the owner verdict (Track decision id). CI enforces it (Owner decision D7, `q-gel` = `f-aucun`, Track `01MA85K4Y1094ZQQJ2H9TK83VD`; section 12). | violated: no gate; 79 to 105 tools in 15 days | **reported** #1126; `docs/contracts/golden/mcp-tools.json` | MR-06b |

## 5. Acceptance criteria

The targets below are **adopted** (Owner decision D6, `q-stable` = `s-14`, Track `01MA85K177VRBFRTA2TJ5D0ARH`: the definition of done of section 10, with a 14-day field window). The harness and the field report MUST evaluate against these values and MUST label results `adopted`. A change of a target is a contract change (section 11).

Every criterion has a soak scenario (MR-02) and a field counter in `h2a mcp health` (MR-03). Host-dependent criteria are reported per host (INV-14, A15).

| ID | Criterion | Target (soak profile) | Field target (`h2a mcp health`) | Invariant |
|---|---|---|---|---|
| A1 | Boot availability: `initialize` answered by the host-facing process, for every central state and every registered refusal cause (section 6) | 100 % of boots; ≤ 2 s p99; 0 exits before host EOF | 0 boot exits per 14 days | INV-1 |
| A2 | Restart follow: a read-only tool call succeeds on the new generation after crash, SIGKILL, watchdog exit, handover or port change | 100 % of bridges ≤ 15 s p99 after the new generation is SERVING; 0 manual `/mcp` | 100 % followed ≤ 15 s; 0 `suspected_manual_reconnect` not explained by a host restart | INV-2 |
| A3 | Reboot: sessions started before the central attach after it is SERVING (start mode: attach-only wherever a supervised user unit is installed, autostart elsewhere; D5 applied by default, reversible, MR-05b) | 25 of 25 ≤ 30 s | same, measured from the boot-id change to attach | INV-2 |
| A4 | Degraded self-heal: a boot fault cleared mid-session (lock rotated, pause lifted, central back) leads to full service with `list_changed` | ≤ 30 s after clearance | same | INV-1, INV-4 |
| A5 | Upgrade: upgrade from any version inside the compatibility window (section 8) to the promoted version (linear or non-linear graph) with 25 live bridges; signature verified once MR-08b lands | 0 exits; 0 refusals of authentic predecessor locks; drift visible ≤ 60 s | 0 `integrity_mismatch` on authentic installs; at least one upgrade sample per promotion | INV-3 |
| A6 | Catalogue: `tools/list` name set and schema digest equal the manifest in every mode, or match a declared delta plus `list_changed` ≤ 2 s; every name added after MR-06b has an admission record (section 12) | 100 % | digest recorded and compared at every boot; 0 served names without an admission record | INV-4, INV-17 |
| A7 | Zero silent drop: every send returns a send state of section 7.1; every envelope is surfaced or visible with its age | 100 %; 0 envelopes unread > 24 h unreported | same | INV-9 |
| A8 | Surfacing latency per layer and host (section 7.3): L0 notice in the recipient's next h2a tool result; L1 note in the next model turn on hosts whose hooks reach the model (Claude Code: `UserPromptSubmit`, `PostToolUse`); L2 push only where adopted | L0 100 %; L1 100 % of next turns; L2 ≤ 60 s p95, active or idle; an idle session with no L2 shows `stored_unsurfaced` with its age (A7) | same, by layer and host | INV-9, INV-10 |
| A9 | Central liveness: event-loop lag | p99 ≤ 200 ms, max ≤ 2 s over 24 h; 0 watchdog exits; every section > 50 ms attributed | ≤ 1 watchdog exit per week | INV-5 |
| A10 | Central resources: RSS slope after warm-up; FD slope; children in the central cgroup | RSS ≤ 1 MB/h over 24 h; FD drift ≤ 10 over 24 h; 0 children in the central cgroup, measured in T2 where a user systemd exists (`N-A` in the T3 pod, Owner decision D9) | 0 oomd kills; FD drift within target; 0 children in the central cgroup on supervised hosts | INV-6 |
| A11 | Locks and writers: read-only tools; mutating tools; name locks; writer lease | 0 `mutation_lock_*` on read-only tools; wait ≤ 10 s, then typed busy with `holder`, `holderAgeMs`, `source`, `waitedMs`, `retryable`; name-lock TTL ≤ 60 s after fence; 0 non-central store-lock acquisitions while a central holds the writer lease; heartbeat persistence ≤ 1 per session per 30 s | 0 permanent name locks; same writer counts | INV-7, INV-13 |
| A12 | Presence and claim after reconnect, resume or reboot | presence live and claim restored ≤ 10 s; exactly 1 live presence per instance at every sample; 0 non-retryable latches for transient causes; every automatic restore has an audit record and an owner notification envelope (Owner decision D4) | same | INV-8 |
| A13 | Operations and long tools | every admitted call ends ≤ budget plus 5 s; orphan operations reconciled ≤ 10 min; 0 tool calls holding the host > 25 s; jobs survive a generation change; a retried `h2a_run` returns the same job | 0 permanent blockers; 0 calls > 25 s | INV-11, INV-12 |
| A14 | Fleet pace (Owner decision D2) | workflow logic in T1 (S21): a second promotion on the same day is refused; a promotion without a T3 report or emergency record is refused; a publish never moves the fleet carriers | ≤ 1 promotion per calendar day; 0 RC versions booted on fleet installs; 100 % of promotions carry a T3 report, or an emergency record replayed ≤ 48 h | INV-16 |
| A15 | Host coverage (Owner decision D1, owner rule) | every host-dependent scenario runs under every host profile of the host model | every per-host criterion has samples from Claude Code and Muse Code and is `ok` on both; the other hosts are reported with their status | INV-14, INV-15 |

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
| Integrity and install | `integrity_mismatch`, `missing_lock`, `invalid_entry` | Served degraded with no delegation (INV-1, MR-04b; applied by default): no upstream tool runs; the local `h2a_central_status` explains cause and remedy; the process heals itself when the lock is rotated or a signed predecessor verifies (A4). Authenticity of a predecessor follows Owner decision D3 (section 8). |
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
    { "code": "integrity_mismatch", "status": "active", "meaning": "bridge lock digest does not match the installed entry descriptor", "today": "exit-2-before-initialize", "target": "served degraded with no delegation (section 6.4); authentic predecessor by release signature (Owner decision D3, section 8)", "invariants": ["INV-1", "INV-3"], "increment": "MR-04b", "evidence": ["cli-registry.ts:815, 823", "bridge-lock.ts:229", "PR #1006", "PR #1020", "#1073"] },
    { "code": "missing_lock", "status": "active", "meaning": "no readable bridge lock at the explicit or plugin-default path", "today": "exit-2-before-initialize", "target": "served degraded with no delegation (section 6.4)", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:647, 797", "bridge-lock.ts:189, 192"] },
    { "code": "invalid_entry", "status": "active", "meaning": "lock binds another host or profile, unknown provider, or packed manifest asset missing or drifted", "today": "exit-2-before-initialize", "target": "served degraded with no delegation (section 6.4)", "invariants": ["INV-1"], "increment": "MR-04b", "evidence": ["cli-registry.ts:829, 919, 924, 958, 975, 986"] },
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

- An envelope in `deposited` beyond the aging bound MUST be reported to the sender and to the operator with its age (MR-16). The bound follows A7 (24 h, adopted, Owner decision D6).
- A state MUST NOT move backwards. `read` implies `surfaced`.
- Removing or disabling a delivery path MUST keep every affected envelope visible as `deposited` with its age (INV-9; the `b354140ec` lesson).

### 7.3 Surfacing channels (all hosts)

Owner decision D1 (`q-avis` = `a-note`, Track `01MA85K3C2KHH0ACCZASPM4VGB`) selects the note added to the agent's next turn; the owner note also names a SendMessage-style cross-session path and states the host coverage rule (section 3).

- (L0) While a session has envelopes in deposited, the h2a tool results it receives MUST carry a text item "N signed messages pending, oldest T", at most once per state change or per 5 minutes (MR-15a).
- (L1) A hook reads a per-session notice file written by the central and adds the same note to the next model turn. Claude Code: UserPromptSubmit and PostToolUse; other hosts: the events measured in section 3 (MR-15b).
- (L2) Only where a host documents a channel that reaches the model, active or idle; candidates: an MCP channel capability and the SendMessage-style path, under probe (MR-15c). An undocumented transport MUST NOT be used. A relay that h2a cannot observe never moves an envelope to surfaced.

Guarded terminal typing is not selected. Passive state alone is the floor for an idle session with no L2 channel, not the target. A custom notification method MUST NOT be the sole carrier (INV-10).

## 8. Compatibility window

- **Window.** For a fleet install, the window is every version promoted on the fleet channel during the last 14 days, plus the immediate predecessor N-1 and the versions on `next` used by canary installs, measured over the **published release graph**, including non-linear graphs (a stable cut from rc.k while `next` carries rc.k+2, as for v0.98.12 against rc.40 and rc.41: PR #1006, #1020, #1073). Reason: with up to one promotion per day (Owner decision D2), a host session that lives several days runs a bridge several promotions behind its central.
- **Authentic predecessor.** A lock or install produced by a version inside the window, whose artefacts verify against that published version.
- **Rule (INV-3).** Inside the window, an authentic predecessor MUST NOT produce `integrity_mismatch`, `missing_lock` or `incompatible_version`. Outside the window, the refusal MUST name the window and the remedy.
- **Digest completeness (MR-07).** Release CI MUST fail if any version published on `latest` or `next` inside the window lacks its predecessor entry digest, computed from verified tarballs in Node.
- **Integrity anchor (Owner decision D3, `q-signature` = `g-cle`, Track `01MA85K3W6YK9P93P0K3BCRQVC`).** An authentic predecessor is one whose entry digest carries a valid Ed25519 signature by a release key (current or next) embedded in the bridge, verified with `node:crypto`. A security review of key custody, rotation and revocation (MR-08s) precedes MR-08a. The private key lives only in a CI secret, with a rotation cycle documented in `.env` by name. Until MR-08b ships, the compiled allow-list `PRIOR_SHIPPED_ENTRY_DIGESTS` (`bridge-lock.ts:229`) guarded by MR-07 stays the anchor; MR-08c retires it once every version in the window is signed.
- **Re-pin rule.** Which descriptor changes require a lock re-pin is `source-gap`: no rule exists today (C5 of the inventory). MR-07 and MR-08a/MR-08b MUST define it before INV-3 can be asserted green.
- **Release pace (INV-16; Owner decision D2, Track `01MA85K29K5H84XMHMTMG48F9D`, owner note « 1 par jour max »).** Fleet installs follow only the fleet channel: npm `latest` and the `fleet` plugin marketplace ref. Every publish goes to `next`; only the promotion workflow moves the fleet carriers, at most once per calendar day (America/Toronto), with a green T3 report for the exact candidate digest or a signed emergency record (T1, 2 h of T2 chaos and owner sign-off; counted in the daily cap; T3 replayed within 48 h). A rollback to the previously promoted version is not a promotion; it is allowed at any time and recorded. Canary installs (separate npm prefix and H2A root) follow `next`. Increments: MR-21a, MR-21b, MR-21c, MR-32a, MR-32b.
- **Running bridges.** A running host-facing process MUST keep serving when its plugin cache directory is removed or its install is replaced in place (S10). The underlying mixed-version hypothesis is `unverified`; MR-09 confirms or refutes it.

## 9. Owner decisions (recorded 2026-12-19)

Recorded by the owner on 2026-12-19 (Track item `01MA8145RXCKC8VBMARE0C3707`). The clauses that depend on them are normative from version 1.1.

| Decision | Dossier question = answer | Track decision | Owner note (verbatim) | Rule |
|---|---|---|---|---|
| Owner decision D1 | `q-avis` = `a-note` | `01MA85K3C2KHH0ACCZASPM4VGB` | « Ou via sensldmessage. Attention toute feature est pour TOUTES les cli au moins 2 cli pur une validarion (muse e claude) » | note on the agent's next turn (section 7.3); host coverage rule (section 3, INV-15) |
| Owner decision D2 | `q-rythme` = none of the options | `01MA85K29K5H84XMHMTMG48F9D` | « 1 par jour max » | at most one release reaches live sessions per calendar day (section 8, INV-16) |
| Owner decision D3 | `q-signature` = `g-cle` | `01MA85K3W6YK9P93P0K3BCRQVC` | — | Ed25519 release signature after a security review (section 8) |
| Owner decision D4 | `q-reprise` = `p-lignee` | `01MA85K4D4XTYNP10YFSPARY6W` | — | automatic restore on a lineage proof, owner notified each time (INV-8) |
| D5 (applied by default) | not asked; applied by default, reversible | — | — | attach-only wherever a supervised user unit is installed (A3) |
| Owner decision D6 | `q-stable` = `s-14` | `01MA85K177VRBFRTA2TJ5D0ARH` | — | targets adopted; 14-day field window (sections 5, 10) |
| Owner decision D7 | `q-gel` = `f-aucun` | `01MA85K4Y1094ZQQJ2H9TK83VD` | « Arbitrage avec preco pour chaque nouvel outil » | no freeze; each new MCP tool name gets an arbitration (INV-17, section 12) |
| Owner decision D8 | `q-ecriture` = `e-unique` | `01MA85K1R0FEXFME32C3NQMVT0` | — | single writer in the central (INV-13) |
| Owner decision D9 | `q-endurance` = `t-cluster` | `01MA85K2V0HW41FNNRSWF3AGB6` | — | 24 h soak (T3) as a job on the existing cluster (section 10) |

Where each decision applies: D1 in sections 3 and 7.3; D2 in section 8 and INV-16; D3 in sections 6.4 and 8; D4 in INV-8; D5 in A3; D6 in sections 5 and 10; D7 in INV-17 and section 12; D8 in INV-13; D9 in section 10.

## 10. Definition of done: "MCP stable"

1. T3 on the cluster (Owner decision D9) is green on **two consecutive promotions** (consecutive `fleet/*` tags), with A1 to A13 at target in soak. The A10 cgroup check is `N-A` in the pod and is measured in T2 or in the field. The A14 workflow tests are green, and A15 covers every host profile.
2. Then **14 consecutive days** (Owner decision D6) of fleet health:
   - A1, A2, A5, A6 and A7 at 100 % on every host with samples, with samples from Claude Code and Muse Code (A15);
   - at most 1 watchdog exit per week; no oomd kill; 0 children in the central cgroup on supervised hosts;
   - `suspected_manual_reconnect` at 0, except those explained by a host restart;
   - 0 non-central writer acquisitions while a central holds the lease;
   - 0 tool calls holding the host more than 25 s;
   - A14: at most one promotion per calendar day; 0 RC versions booted on fleet installs.
3. Over the same window, all **15** criteria are `ok` and none stays `no-data`.
4. **Window rules (Owner decision D2):**
   - promotions inside the window are expected (up to 14) and do not reset it;
   - any criterion breach resets the window to day 0 (stop-the-line);
   - a rollback with no breach does not reset it;
   - an emergency promotion whose T3 replay is not green within 48 h resets it;
   - interim promotions (before MR-21b) do not count toward item 1.
5. Every week, the health report per host and the operator notes go into Track item `01MA8145RXCKC8VBMARE0C3707`, through the single Track writer.

## 11. Change control

- A change to an invariant, a criterion, the registry rules or the delivery-state enum is a contract change: it MUST bump the version of this document and state its reason.
- **Stop-the-line.** A new field MCP incident first gets a replay scenario, RED in the corpus. No fix merges without its scenario.
- A review follow-up that names a reliability risk becomes a blocking Track item with an owner and a date (the dropped follow-ups `01M8E1RC8B3DTBYR7WF39BJFAV` and `01M8C3W9Y6HVXBJXABAQ6QDVMZ` preceded the 12-16 and 12-17 recurrences).
- No delivery or recovery path is removed without its replacement or an explicit visible state in the same change (INV-9).
- No literal tool counts in tests after MR-06 (INV-4).
- No timeout is widened without a measured reason from a soak report.
- Every change declares its host coverage and carries live validation on Claude Code and Muse Code (INV-15).
- No new MCP tool name without an admission card carrying the architect recommendation and the owner verdict (INV-17, section 12).
- Version 1.1 (2026-12-19): owner decisions D1 to D9 applied; INV-13 to INV-17, A14 and A15 added.

## 12. Tool admission

Owner decision D7 (`q-gel` = `f-aucun`, owner note « Arbitrage avec preco pour chaque nouvel outil »): no freeze, and every new MCP tool name goes through a lightweight arbitration that carries a recommendation (INV-17).

- **Scope.** A new name in `docs/contracts/golden/mcp-tools.json`, and after MR-06 in the manifest of any (host, profile, mode). Outside the gate: removals; consolidations that reduce names; aliases with a removal date; fields added to existing tools (covered by the A6 schema digests).
- **Card.** `docs/contracts/tool-admissions/<tool_name>.md`, 40 lines at most, with fixed fields:
  1. need: which caller and which product;
  2. fold check: which existing tool, field or action could carry it, and why it cannot;
  3. host bound: ≤ 25 s, or a job (INV-12);
  4. lock profile: read-only through a snapshot, or mutating through the single writer (INV-7, INV-13);
  5. catalogue cost: tool count per host profile after admission, schema bytes, deferral risk (#1126), and the change of entry digest until MR-08c;
  6. host matrix (INV-15), with live validation on Claude Code and Muse Code;
  7. placement: default catalogue, or an opt-in toolset;
  8. **architect recommendation**: `admit-default`, `admit-opt-in`, `fold-into:<tool>` or `reject`, with a one-sentence reason;
  9. **owner verdict**: one of the same values, plus the Track decision id and the date.
- **Flow.** The author writes the card. The architect lane fills in the recommendation within one working day. The owner gives a verdict through a quick ask: one question with the recommendation pre-selected; several cards MAY be batched in one ask. The single Track writer records the decision, and CI passes.
- **CI enforcement (MR-06b).** A CI test compares the golden list with the merge base. It MUST fail on any added name that has no card, or whose card has an empty verdict, or whose served placement differs from the verdict.
- **No bypass.** A tool needed to remedy an incident also gets a card and a quick ask. Until the owner answers, the change stays blocked. That wait is the arbitration the owner asked for, not a freeze of other work.
