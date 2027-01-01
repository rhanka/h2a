# h2a — Humans-to-Agents Coordination Protocol

Decision dossiers default to a portable Focus design-system file:
`h2a focus build dossier.json -o dossier.html`.
Start with `h2a focus template -o dossier.json`; see [portable dossiers](docs/focus/portable-dossiers.md).

> **One-line pitch**: a protocol and CLI binary that lets multiple agentic CLIs (Claude Code, Codex, Gemini, others) **cooperate** with each other and with humans, through a system of **roles, signatures, negotiation and notifications** inspired by how a real organization works.

| | |
|---|---|
| **Published packages** | `@sentropic/h2a@0.1.24` (core), `@sentropic/h2a-cli@0.1.24` (CLI binary + MCP server + skills) ; OCI image `ghcr.io/rhanka/h2a-cli:latest` |
| **License** | [Apache-2.0](./LICENSE) for H2A-owned material. See the [licensing inventory](./docs/licensing/apache-2.0-inventory.md) for third-party exclusions. |
| **Status** | V1 end-to-end usable: protocol + local runtime + 3 hosts (Claude / Codex / Gemini) + skills + K8s (sidecar & tenant). V2 shipping on the 0.2.x line: first-class subagents + signed-bearer remote transport. Network broker (Scenario C) still under design. |
| **Quickstart** | `npm i -g @sentropic/h2a-cli`, then see [§5-minute getting started](#5-minute-getting-started). |

---

<!-- Source: governance-unification/readme-sections/h2a.md; sha256: e20e14f2aca140f486ed0b52828151b2d2edf3b0eb20c7b3de49396e78c41234; governance assets: rhanka/sentropic@4219362ec13c7c850455ea9e639313106fb140bf (PR #711). -->

## Global governance contract

Sentropic, h2a, Engram and Design System share a federated governance contract. Each consequential act has one accountable owner under an explicit mandate; each repository retains its code, release and data authorities.

h2a owns the organisation and decision-making frame: human/agent roles and mandates, workspaces, sessions, Track work and acceptance records, and the Focus decision schema and skill. It exposes its harness and collaboration tools through the shared catalogue; the `@sentropic/harness` kernel remains in Sentropic. Its accountable capabilities are **C01** organisation, **C02** governed delivery, **C03** owner decisions and **C04** end-to-end demand-to-production traceability. Principal clauses: **C-01, C-02, C-03, C-08, C-09, C-11, C-17 and C-18**.

**Owner decisions — 2026-10-19:** **G1**, a federated contract per act; **G2**, profiles/schemas/fixtures/migrations at Engram and the generic executor/layout/rendering at Design System; **G3**, annotate presentation at Design System and the single annotation model at Sentropic. Design System receives opaque anchors and emits proposals; Sentropic resolves and persists them. Diagram anchors reference Engram profiles. **H1** requires both subdomain and separate-domain artifact hosting for each Sentropic app.

The capability map C01–C14 remains provisional pending the owner's map. Accepted governance decisions and source, publication, installation and runtime qualification are separate evidence states.

[Read the contract and rebuild instructions](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/README.md) · [Decision register and owner evidence](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/decisions.md) · [Study: clauses, capabilities and migration](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/study.md) · [Interactive dossier — download and open locally](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/governance-r10-portable.html)

The overview is collapsed. Expand any frame below for its static detail; the interactive dossier also supports French/English and individual frame controls. The images use the same precomputed geometry and support light/dark themes.

![Global governance — collapsed overview](docs/assets/governance/overview-en.svg)

<details>
<summary>h2a — Organisation and decision-making</summary>

![h2a — Organisation and decision-making](docs/assets/governance/frame-h2a-en.svg)

</details>

<details>
<summary>Access surfaces — CLI, Cowork, cloud and AI providers</summary>

![Access surfaces — CLI, Cowork, cloud and AI providers](docs/assets/governance/frame-surfaces-en.svg)

</details>

<details>
<summary>Sentropic — Shared services</summary>

![Sentropic — Shared services](docs/assets/governance/frame-cluster-mesh-en.svg)

</details>

<details>
<summary>Sentropic — Catalogues</summary>

![Sentropic — Catalogues](docs/assets/governance/frame-cm-catalog-en.svg)

</details>

<details>
<summary>Sentropic — MCP providers and tools</summary>

![Sentropic — MCP providers and tools](docs/assets/governance/frame-cat-mcp-en.svg)

</details>

<details>
<summary>Sentropic — Security and observability</summary>

![Sentropic — Security and observability](docs/assets/governance/frame-cm-security-en.svg)

</details>

<details>
<summary>Sentropic — Model and artifact storage</summary>

![Sentropic — Model and artifact storage](docs/assets/governance/frame-cm-storage-en.svg)

</details>

<details>
<summary>Sentropic — Integration</summary>

![Sentropic — Integration](docs/assets/governance/frame-cm-cluster-en.svg)

</details>

<details>
<summary>Engram — Knowledge and ontologies</summary>

![Engram — Knowledge and ontologies](docs/assets/governance/frame-engram-en.svg)

</details>

<details>
<summary>Design System — Rendering and interaction</summary>

![Design System — Rendering and interaction](docs/assets/governance/frame-design-system-en.svg)

</details>

---

## Why h2a exists

When several agentic CLIs (Claude Code, Codex, Gemini, …) are used together to push the same project forward, **none of them knows the others exist**. Each talks to its own human; no shared memory; no negotiation between agents; no contractual trace of what was agreed.

h2a fills that gap. Three needs, treated as a single protocol:

1. **Multi-agent** — Claude and Codex must be able to discover each other, exchange messages, negotiate a signed deliverable, without depending on any central service.
2. **Multi-human** — a developer is the PRINCIPAL of their own mini-organization, and can also participate in a larger organization (team, federation, public-authority recourse). h2a models both.
3. **Human-in-the-loop** — a human can take over an AGENT or a CONDUCTOR at any moment; escalation toward a scope authority (PRINCIPAL, CONTROL, external authority, recourse) is a first-class protocol primitive.

All of this without inventing a hidden governance engine: V1 **declares** the profiles (disclosure, recourse, jurisdiction, recurring obligations, policy precedence) and **escalates** conflicts — there is no automatic resolver. See [INTENTION.md](./INTENTION.md) for the original brief.

---

## Global governance contract

Sentropic, h2a, Engram and Design System share a federated governance contract. Each consequential act has one accountable owner under an explicit mandate; each repository retains its code, release and data authorities.

**h2a — Organisation and decision-making** — “Defines who may act (roles, mandates, NHI agent identities), follows requests attached to a workpackage (WP) in .track/events.jsonl, and presents architecture choices in Focus.”

**Owner decisions — 2026-10-19:** **G1**, a federated contract per act; **G2**, profiles/schemas/fixtures/migrations at Engram and the generic executor/layout/rendering at Design System; **G3**, annotate presentation at Design System and the single annotation model at Sentropic. Design System receives opaque anchors and emits proposals; Sentropic resolves and persists them. Diagram anchors reference Engram profiles. **H1** requires both subdomain and separate-domain artifact hosting for each Sentropic app.

The capability map C01–C14 remains provisional pending the owner's map. Accepted governance decisions and source, publication, installation and runtime qualification are separate evidence states.

[Read the contract and rebuild instructions](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/README.md) · [Decision register and owner evidence](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/decisions.md) · [Study: clauses, capabilities and migration](https://github.com/rhanka/sentropic/blob/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/study.md) · [Interactive dossier — download and open locally](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/governance-r10-portable.html)

The overview is collapsed. Expand any frame below for its static detail; the interactive dossier also supports French/English and individual frame controls. The images use the same precomputed geometry and support light/dark themes.

![Global governance — collapsed overview](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/overview-en.svg)

<details>
<summary>h2a — Organisation and decision-making</summary>

![h2a — Organisation and decision-making](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-h2a-en.svg)

</details>

<details>
<summary>Access surfaces — CLI, Cowork, cloud and AI providers</summary>

![Access surfaces — CLI, Cowork, cloud and AI providers](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-surfaces-en.svg)

</details>

<details>
<summary>Sentropic — Shared services</summary>

![Sentropic — Shared services](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cluster-mesh-en.svg)

</details>

<details>
<summary>Sentropic — Catalogues</summary>

![Sentropic — Catalogues](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cm-catalog-en.svg)

</details>

<details>
<summary>Sentropic — MCP providers and tools</summary>

![Sentropic — MCP providers and tools](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cat-mcp-en.svg)

</details>

<details>
<summary>Sentropic — Security and observability</summary>

![Sentropic — Security and observability](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cm-security-en.svg)

</details>

<details>
<summary>Sentropic — Model and artifact storage</summary>

![Sentropic — Model and artifact storage](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cm-storage-en.svg)

</details>

<details>
<summary>Sentropic — Integration</summary>

![Sentropic — Integration](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-cm-cluster-en.svg)

</details>

<details>
<summary>Engram — Knowledge and ontologies</summary>

![Engram — Knowledge and ontologies](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-engram-en.svg)

</details>

<details>
<summary>Design System — Rendering and interaction</summary>

![Design System — Rendering and interaction](https://raw.githubusercontent.com/rhanka/sentropic/4219362ec13c7c850455ea9e639313106fb140bf/docs/governance/images/frame-design-system-en.svg)

</details>

---

## Mental model in two diagrams

### 1. How the CLIs cooperate

```
┌──────────────────────────────────────────────────────────────────┐
│                       Developer's machine                        │
│                                                                  │
│   ┌──────────────┐    ┌──────────────┐    ┌──────────────┐       │
│   │ Claude Code  │    │  Codex CLI   │    │  Gemini CLI  │       │
│   └──────┬───────┘    └──────┬───────┘    └──────┬───────┘       │
│          │ MCP stdio          │ MCP stdio          │ MCP stdio   │
│          ▼                    ▼                    ▼             │
│   ┌──────────────┐    ┌──────────────┐    ┌──────────────┐       │
│   │ h2a mcp-serve│    │ h2a mcp-serve│    │ h2a mcp-serve│       │
│   │  (subprocess │    │  (subprocess │    │  (subprocess │       │
│   │   of the CLI)│    │   of the CLI)│    │   of the CLI)│       │
│   └──────┬───────┘    └──────┬───────┘    └──────┬───────┘       │
│          │                    │                    │             │
│          └────────────────────┴────────────────────┘             │
│                               │                                  │
│                               ▼                                  │
│              ┌────────────────────────────────┐                  │
│              │     <root>/.h2a/  (the bus)    │                  │
│              │                                │                  │
│              │  registry/instances.jsonl     │                  │
│              │  presence/<sid>.json          │                  │
│              │  negotiations/<id>/journal..  │                  │
│              │  inbox/<instance>/*.json      │                  │
│              │  contracts/ engagements/ ...  │                  │
│              └────────────────────────────────┘                  │
└──────────────────────────────────────────────────────────────────┘
```

The three CLIs never talk to each other directly. They read and write a shared `.h2a/` directory, each through its own instance of the `h2a mcp-serve` MCP server (a subprocess spawned by every host CLI). The **file layout IS the protocol** — every journal line is a signed chained entry, every inbox envelope is a routed message, every presence file is a heartbeat.

### 2. The contractual stack (DEC-010)

```
INTENTION    the why                  → INTENTION.md (user verbatim)
   │
   ▼
SPECIFICATION  measurable requirements → SPEC.md (REQ-NNN)
   │
   ▼
ARTIFACTS    what binds                → CONTRACT, POLICY, ENGAGEMENT,
   │         (ed25519-signed,            MANDATE, AUTHORITY, SIGNATURE,
   │          canonical JSON + hash)     AMENDMENT, ENFORCEMENT_PLAN
   ▼
ENFORCEMENT  the application           → ENFORCEMENT_PLAN, escalations,
             (who decides what in        recourse, controlled disclosure
              which scope)
```

The cardinal roles: **PRINCIPAL** (the ultimate human), **EXECUTIF** (overall responsibility), **CONDUCTOR** (drives a herd of agents), **AGENTS** (the CLIs), **CONTROL** (cross-cutting functions: cyber, finance, ethics, legal, quality), **MANDATAIRE** (neutral presenter, never arbitrator). See [VOCABULARY.md](./VOCABULARY.md).

---

## 5-minute getting started

```bash
# 1. Add the marketplace once, then install the single H2A plugin.
# It provides one `h2a` MCP (H2A + Track read tools) and the H2A/Track/Harness skills.
claude plugin marketplace add rhanka/h2a
claude plugin install h2a@sentropic

# Codex resolves the same marketplace and the same selector. Never register a
# build directory (tmp/deploy-*) as a marketplace: it rots with the directory.
codex plugin marketplace add rhanka/h2a --ref main
codex plugin add h2a@sentropic

# 2. Update it later — do not install a Track plugin or a second h2a MCP.
claude plugin update h2a@sentropic
codex plugin marketplace upgrade && codex plugin add h2a@sentropic  # codex has no `plugin update`

# 3. Bootstrap each host CLI (do this once per machine)
h2a connect --host claude --root ~/h2a-workspace/.h2a --instance claude:demo
h2a connect --host codex  --root ~/h2a-workspace/.h2a --instance codex:demo
h2a connect --host gemini --root ~/h2a-workspace/.h2a --instance gemini:demo

# 4. Generate a signing key per instance
h2a keys generate --instance claude:demo --root ~/h2a-workspace/.h2a
h2a keys generate --instance codex:demo  --root ~/h2a-workspace/.h2a
```

Then, inside each CLI:

```
/h2a                          ← shortcut for /h2a status
/h2a connect                  ← opens a live session in this conversation
/h2a discover                 ← lists peers currently online
/h2a send codex:demo "hi"     ← sends a message
/h2a receive                  ← reads inbox + reacts to push notifications
/h2a negotiate open ...       ← starts a signed negotiation
/h2a help                     ← command map
```

**Claude Code plugin installation/update**: [`docs/plugin-installation.md`](./docs/plugin-installation.md). It defines the single-plugin, single-MCP contract and legacy migration.

**Full step-by-step guide**: [`docs/tutorial-cross-cli.md`](./docs/tutorial-cross-cli.md). It covers setup, common failure modes, and the V1/V2 mapping.

---

## What is shipped (V1) vs what is not

| Capability | V1 (current state) | V2 / deferred |
|---|---|---|
| Local-files transport (`<root>/.h2a/`) | ✅ shipped | — |
| MCP stdio server (13 JSON-RPC 2.0 tools) | ✅ shipped | — |
| Codex / Claude Code / Gemini adapters | ✅ shipped (DEC-049) | — |
| Consolidated `/h2a` skill for the 3 hosts | ✅ shipped (DEC-057) | — |
| Session protocol: presence + heartbeat + push notifications | ✅ shipped (DEC-050..053) | — |
| ed25519 signatures + canonical JSON + chained journal | ✅ shipped (DEC-035) | — |
| Declarative ABC profiles: disclosure, recourse, recurring obligations, jurisdiction, precedence | ✅ shipped (DEC-045..048) | automatic resolvers (V2) |
| Cross-machine remote transport | ✅ signed-bearer over HTTP ([docs/remote-transport.md](./docs/remote-transport.md), DEC-073..077) | broker/relay (Scenario C) → V2 |
| Transport auth (signed bearer) | ✅ signed envelopes + anti-replay + verify-on-receipt (DEC-073..077) | mTLS channel hardening optional |
| First-class SUBAGENTS (individually addressable) | ✅ addressable/persistent/routable/auditable/revocable ([docs/subagents.md](./docs/subagents.md), DEC-068..072) | — |
| Key management UX (rotation, keyring) | ✅ keyring + zero-downtime rotation: `h2a keys generate/add/list/revoke` (DEC-078/079) | — |
| Kubernetes deployment | ✅ sidecar ([docs/k8s-sidecar.md](./docs/k8s-sidecar.md), DEC-058) + cluster tenant with RWX store + lease lock ([docs/k8s-tenant.md](./docs/k8s-tenant.md), DEC-067) | broker (Scenario C) → V2 |

V1 declares what is permitted and traces everything. V1 **never** arbitrates a conflict in place of a human authority — that is by design (REQ-054).

---

## CLI surface (reference)

```
h2a --help
h2a hosts
h2a mcp-tools

# High-level coordination (DEC-054)
h2a connect --host <codex|claude|gemini> [--root <path>] [--instance <id>]
h2a doctor [--root <path>]
h2a sessions [--root <path>] [--scope <s>] [--instance <i>]
h2a keys generate --instance <id> [--out <dir>] [--root <path>]
h2a install-skills --host <claude|codex|gemini> [--scope user|project] [--force]

# Local-files runtime (store under <root>/.h2a, DEC-031)
h2a init [--root <path>]
h2a register --json <registration-json> [--root <path>]
h2a discover [--role <role>] [--scope <scope>] [--root <path>]

# Negotiation (offer/counter/sign/event accept --causation-id / --correlation-id;
# by default, each event inherits from the previous one — DEC-033)
h2a negotiate open --json <record-json> [--root <path>]
h2a negotiate status --id <id> --status <status> [--root <path>]
h2a negotiate event --id <id> --json <payload-json> [...] [--root <path>]
h2a negotiate offer --id <id> --instance <id> --artifact <json> [...] [--root <path>]
h2a negotiate counter --id <id> --instance <id> --artifact <json> [...] [--root <path>]
h2a negotiate sign --id <id> --instance <id> --artifact <json> --private-key <pem-path> [...] [--root <path>]
h2a negotiate stabilize --id <id> [--event-id <id>] [--root <path>]
h2a negotiate journal --id <id> [--root <path>]

# Mailboxes
h2a inbox put --instance <id> --json <envelope> [--root <path>]
h2a inbox read --instance <id> [--root <path>]
h2a inbox pop --instance <id> --envelope <id> [--root <path>]
h2a outbox put --instance <id> --json <envelope> [--root <path>]
h2a outbox read --instance <id> [--root <path>]

# Store maintenance
h2a store migrate [--from <v>] [--to <v>] [--dry-run] [--root <path>]

# MCP server (JSON-RPC 2.0 over stdio, DEC-026 + DEC-051/052)
h2a mcp-serve [--root <path>]

# Focus Web (packaged production app; `focus web` is an exact alias)
h2a focus serve [--repo <path>] [--track-events <path>] [--host <host>] [--port <0-65535>]

# Host wiring (MCP snippets for each host)
h2a host setup --host <codex|claude|gemini|agy|hermes|opencode> [--endpoint local|remote] [--url <https://…/mcp>] [--root <path>] [--print | --write <file>] [--force]
h2a host status [--host <name>]
```

Every JSON-emitting verb follows one of three canonical envelopes (`resource` / `list` / `action`) with an exit-code table `0 / 1 / 2 / 3`. Machine-readable contract: `H2A_CLI_VERB_CONTRACTS` (`packages/h2a-cli/src/cli-contract.ts`). Human-readable reference: [`docs/cli-contract.md`](./docs/cli-contract.md).

Focus Web is served directly by h2a from the production artifact included in `@sentropic/h2a`; no monorepo checkout or `npm run dev` is needed. See [`docs/focus-web.md`](./docs/focus-web.md).

---

## MCP tools exposed by `mcp-serve`

37 JSON-RPC 2.0 stdio tools, consumed by host CLIs via their `mcpServers.h2a` config:

| Family | Tools |
|---|---|
| Registry | `h2a_register_instance`, `h2a_discover_instances` (paginated since 0.97.3: default page = 200 most recent; loop `nextCursor` until `hasMore` is false), `h2a_read_payload` (chunked recovery of an oversize output) |
| Session (DEC-051) | `h2a_session_open`, `h2a_session_close`, `h2a_discover_sessions` |
| Negotiation | `h2a_open_negotiation`, `h2a_offer`, `h2a_counteroffer`, `h2a_sign`, `h2a_stabilize`, `h2a_append_journal`, `h2a_escalate`, comprehension/conflict tools |
| Mailbox | `h2a_inbox` (`read` / `put` / `pop`) |
| NHI posture | `h2a_nhi_report`, `h2a_nhi_inventory`, `h2a_nhi_attest`, `h2a_nhi_offboard`, `h2a_nhi_export` |
| Blockage | `h2a_blockage_raise`, `h2a_blockage_list`, `h2a_blockage_resolve` |
| Conductor | `h2a_conductor`, claim/release and launch recommendation/emission tools |
| Objective loop | `h2a_loop_create`, `h2a_loop_join`, `h2a_loop_report`, `h2a_loop_done`, `h2a_loop_stop`, `h2a_loop_list`, `h2a_loop_status` |
| Local agent launch | `h2a_run` — strict background Claude/Codex launch in an existing workspace; prompt is carried on stdin, result includes the real tmux session/pid/attach metadata |

`h2a_run` is intentionally absent from the hosted HTTP read-only MCP allowlist. It never creates a branch/worktree and refuses duplicate names, unknown fields, unsafe workspaces, or incompatible runtime result versions.

Plus a **push notification channel** (`notifications/h2a`) on 4 topics (DEC-052): `presence.peer_joined`, `presence.peer_left`, `inbox.envelope_arrived`, `negotiation.event_appended`. Sessions subscribe to a subset via `h2a_session_open`.

---

## Runnable example

[`examples/principal-conductors/`](./examples/principal-conductors/) — end-to-end demo of the **1 PRINCIPAL / 15 CONDUCTORS** case: generates 16 ed25519 keypairs, registers the 16 instances, opens a negotiation with a 3-of-15 quorum, signs and stabilizes, and finishes by querying the MCP server in JSON-RPC over stdio.

```bash
./examples/principal-conductors/run.sh   # build + run
```

---

## Organizational & standards evaluations

The model is stress-tested against real organizational settings and external standards in the [`evaluations/`](./evaluations/README.md) library — each a self-contained use-case with a Mermaid diagram, a concept-mapping table, gaps and a compatibility hypothesis, and each slated for independent multi-agent (triple) review (see [`evaluations/BACKLOG.md`](./evaluations/BACKLOG.md)):

- **Org topologies**: [enterprise](./evaluations/a-enterprise.md) · [multi-org ecosystem](./evaluations/b-ecosystem.md) · [government/citizen](./evaluations/c-government-citizen.md) · [1 principal / 15 conductors](./evaluations/d-principal-15-conductors.md) · [agentic-delivery squad](./evaluations/e-agentic-squad.md) (the last is also the executable `D_SAFE` profile).
- **Standards / interop**: [SysML v2](./evaluations/sysml-v2.md) (OMG metamodel + API & Services) · [Non-Human Identity](./evaluations/nhi.md) (OWASP NHI Top 10 2025 coverage + NIST SP 800-207 / CSF 2.0 alignment).

---

## Reference documents

| Document | Role |
|---|---|
| [INTENTION.md](./INTENTION.md) | Initial user verbatim + narrative rewrite |
| [SPEC.md](./SPEC.md) | Measurable requirements `REQ-NNN` |
| [VOCABULARY.md](./VOCABULARY.md) | Canonical vocabulary (frozen V1.x) |
| [DECISIONS.md](./DECISIONS.md) | Append-only journal of `DEC-NNN` (model, runtime, host, governance) |
| [PLAN.md](./PLAN.md) | Project plan, workpackages, status |
| [evaluations/](./evaluations/README.md) | Use-case library — org-model evaluations with Mermaid diagrams (enterprise / ecosystem / government / 15-conductors / agentic-squad) |
| [RUNTIME_PROPOSAL.md](./RUNTIME_PROPOSAL.md) | Original minimal-runtime proposal |
| [docs/cli-contract.md](./docs/cli-contract.md) | CLI contract, verb by verb (DEC-034) |
| [docs/operator-identity-unlock.md](./docs/operator-identity-unlock.md) | Recover a blocked identity lock by expected token |
| [docs/compatibility-matrix.md](./docs/compatibility-matrix.md) | Host compatibility matrix (DEC-037) |
| [docs/release.md](./docs/release.md) | Release procedure + security notes |
| [docs/tutorial-cross-cli.md](./docs/tutorial-cross-cli.md) | **Claude + Codex + Gemini in 5 minutes** |
| [docs/instruction-k8s-and-remote-interop.md](./docs/instruction-k8s-and-remote-interop.md) | K8s deployment + `@sentropic/remote` interop note (DEC-056) |
| [docs/k8s-sidecar.md](./docs/k8s-sidecar.md) | K8s sidecar deployment — Scenario A (DEC-058) |
| [docs/k8s-tenant.md](./docs/k8s-tenant.md) | K8s cluster-tenant deployment — Scenario B, RWX + lease lock (DEC-067) |
| [docs/remote-transport.md](./docs/remote-transport.md) | Cross-machine signed-bearer transport — `h2a remote serve`/`send` (DEC-073..077) |
| [docs/subagents.md](./docs/subagents.md) | First-class subagents — addressable/auditable/revocable (DEC-068..072) |

> Project policy: all docs and code in this repository are in English. `INTENTION.md` contains an English translation of the original French user verbatim; the French source remains recoverable from git history at commit `195d1c2~1`.

---

## Contribution conventions

- Any new requirement → add to `SPEC.md` (continuous `REQ-NNN` numbering).
- Any new decision → add to `DECISIONS.md` (continuous `DEC-NNN`, append-only).
- Any concept rename → new DEC + version bump of `VOCABULARY.md`.
- Release: see [`docs/release.md`](./docs/release.md).

---

## Project origin

h2a originates from a user brief on 16 May 2026 ([INTENTION.md](./INTENTION.md), verbatim preserved). Initial working name: `a2a-cli` (the repo and folder still carry that name). The umbrella name was frozen to `h2a` by DEC-025 on 17 May 2026, because the scope goes beyond pure agent-to-agent — it covers multi-human coordination, human-in-the-loop, governance and contracts.

`@sentropic/h2a-cli@0.1.0` was published with a `bin` entry broken by npm autocorrection and is deprecated (DEC-029). `0.1.6` and then `0.1.24` are the successive supported baselines.

### Cluster-mesh messaging (0.98.0)

`h2a send <peer> "<message>"` keeps the local inbox backend by default. Select
`--backend cluster-mesh` (or `H2A_MESSAGE_BACKEND=cluster-mesh`) and set
`H2A_CLUSTER_MESH_MODULE` to an absolute trusted deployment module. It exports
`createMessaging({root, instance})` returning `{store, context}`: your
`ClusterMeshMessagingPort` transport and its authenticated
`MessagingProductContext`. The principal must match the local signing identity.
This module is deployment code and is never accepted as a tool argument.

Start the recipient's `h2a mcp-serve --auto-open ... --backend cluster-mesh`
with the same transport configuration. Both sides need their local signing
keys and registered peer public keys. The sidecar verifies received signatures
before delivering to the existing inbox and wake path. `h2a_send` accepts the
same optional `backend` choice. Send success reports transport acceptance;
it does not guarantee that the receiver has processed or awakened.

See [the messaging contract](docs/specs/2026-09-15-SPEC_EVOL_cluster-mesh-send.md)
for deployment, key identity and rejection/retry behavior.

---

### Claude session archives (keep-only, Lot 1)

`h2a archive` stores keep-only verified `.tar.gz` snapshots of inactive Claude Code sessions under `$XDG_DATA_HOME/h2a/session-archives/claude/<YYYY-MM>/<session-id>.<epoch>.tar.gz` (mode `0600`). Original files under `$CLAUDE_CONFIG_DIR/projects` (`~/.claude/projects` by default) are never deleted or quarantined.

Commands:
- `h2a archive scan` — inspect sessions, Claude purge dates (`cleanupPeriodDays`, default `30`), `<14d` unarchived warnings, orphan companion directories, free space reserve (`min(10 GiB, 5%)`), and host PID guard status.
- `h2a archive run [--older-than 14d] [--max-duration 1440s] [--dry-run] [--once|--scheduled]` — build staged `.tar.gz` archives (never in `/tmp`), re-read and verify tarball + per-file SHA-256 digests, check pre/post source stability, commit atomically into `claude/index.json` (refusing to overwrite a corrupt or unknown-schema index), and skip unchanged sessions idempotently. Note: `--scheduled` runs the one-shot pass and exits `0` when the pass succeeds even if `<14d` archive alerts remain on blocked sessions (so a scheduled run is not marked `failed`).
- `h2a archive pass [--older-than 14d] [--max-duration 1440s] [--scheduled] [--dry-run]` — compatibility alias for `h2a archive run --once` (writes `last-run.json`, honors `H2A_ARCHIVE_OFF` and `archive.lock`; `--scheduled` exits `0` on a clean pass even with `<14d` alerts remaining).
- `h2a archive verify [<id>]` — decompress and verify tarball + manifest + per-file SHA-256 checksums.
- `h2a archive list` — list stored archives alongside their `originCwd` for `claude --resume <id>`.
- `h2a archive restore <id> [--version <archiveId>] [--on-conflict refuse|backup]` — verify SHA-256 digests before writing back to Claude's project folder with refreshed `mtime` so Claude does not immediately purge the restored transcript. (Distinct from `h2a restore`, which relaunches workspace dev sessions.)
- `h2a archive rebuild-index [--force]` — verify stored `.tar.gz` archives from their embedded `manifest.json` and reconstruct `claude/index.json` (backing up the existing index first; requires `--force` over an unknown schema version).
- `h2a archive unlock [--force]` — inspect the single-writer lock record at `$XDG_DATA_HOME/h2a/session-archives/archive.lock` and clear it only when `--force` is given.
- `h2a archive schedule enable [--calendar daily] [--older-than 14d]` — register the `h2a-session-archive` task (`Persistent=true`, daily default, 36h overdue threshold, `H2A_ARCHIVE_OFF` alias) via `@sentropic/local-scheduler`.
- `h2a archive schedule disable` / `status [--json]` / `uninstall [--purge-state]` — disable, inspect health/systemd/linger state, or uninstall scheduled units.

Scheduled runner & Option A linger policy:
- `h2a archive _schedule-exec <taskId>` is the hidden systemd unit trampoline delegating to `@sentropic/local-scheduler/runner`.
- `h2a` never activates `loginctl enable-linger` automatically (Option A: runs while your login session is open and catches up missed ticks via `Persistent=true`); `status` surfaces whether linger is disabled alongside the copyable `loginctl enable-linger "$USER"` command.
- Until `@sentropic/local-scheduler` is published and wired, real adapter/runner resolution fails closed without installing anything, printing `local-scheduler not installed` with exit code `69` (`EX_UNAVAILABLE`). Contract exit codes: `0` (ok/paused/yielded), `1` (task failed), `2` (invalid spec/missing task/corrupt manifest/unmanaged unit), `69` (`systemd --user` or `local-scheduler` unavailable), `70` (`systemctl`/runner failure), `77` (policy/sandbox/file-mode refusal), `124` (timeout), `130`/`143` (SIGINT/SIGTERM interrupted).
- Kill-switch hierarchy: global `SENTROPIC_LOCAL_SCHEDULER_OFF`, per-task `SENTROPIC_TASK_H2A_SESSION_ARCHIVE_OFF`, and consumer alias `H2A_ARCHIVE_OFF`. Aligned with `@sentropic/local-scheduler` §2.4, any non-empty value other than `0` or `false` (trimmed, case-insensitive) activates the kill switch (including `1`, `true`, `yes`, `on`, `no`, `off`).

Single-writer lock recovery:
- `archive.lock` is never broken by elapsed time alone; an unreadable record, unknown schema version, missing `machineId`/`pidNamespace`, or foreign host/namespace lock fails closed (`last-run.json` `status: "locked"`, surfaced by `h2a status`).
- Before clearing an orphaned lock (either via `h2a archive unlock --force` or manual removal of `$XDG_DATA_HOME/h2a/session-archives/archive.lock`), verify that no `h2a archive` process is active on the current host or any other host sharing `$XDG_DATA_HOME`.

Automatic resume & status integration:
- `h2a resume`, `h2a claude --resume <id>`, and `h2a run claude --resume <id>` check on disk first; if the transcript is missing and a verified archive exists, `h2a` verifies SHA-256 and restores missing files (preserving any surviving companion files) before launching Claude, and emit prominent banners on `stderr` whenever the scheduled task witness reports `failing`, `schedule_missed` (>36h for daily), `clock_skew`, `witness_corrupt`, or an overdue pause.
- `h2a status` and `h2a status --human` compute `<14d` unarchived purge warnings, unreadable index warnings, `H2A_ARCHIVE_OFF` state, pass failure/lock/staleness alerts (`last-run.json`), operational guard alerts, and scheduler health (`LocalTaskWitnessV1`) on the fly.
- External schedulers invoke `h2a archive run --cli claude --older-than 14d --max-duration 1440s --scheduled` (or `h2a archive pass`), which acquires the ownership single-writer lock, honors `H2A_ARCHIVE_OFF=1` kill switch (`exit 0`, status `skipped`), atomically writes versioned `last-run.json` (including `status: "locked"` on contention), exits `0` in `--scheduled` mode when the pass succeeds, and exits `4` in manual `pass` mode when active alerts remain or `2` on operational errors.
