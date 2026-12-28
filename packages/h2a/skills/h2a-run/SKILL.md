---
name: h2a-run
description: Translate a friendly launch intent ("terra 5.6 xhigh", "codex sol high effort", "relance en max") into the exact `h2a run` CLI invocation or `h2a_run` MCP call — model, effort, gateway on/off, naming, resume. Use whenever the user wants to launch or relaunch an h2a session and only knows a nickname/effort word, not the exact --model id or MCP parameter shape. Does not decide model routing (see the SoT note below) — launch ergonomics only.
---

# h2a-run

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

## When to use this

- The user names a launch by nickname + effort ("terra 5.6 xhigh", "sol en max", "relance codex en xhigh") instead of a provider model id.
- The user wants a background or interactive Claude/Codex/AGY session with a specific reasoning effort, with or without the llm-mesh gateway, and needs the exact CLI flags or MCP parameters.
- **Not** for deciding *which* flavor is best for a task (that is a human/model-delegation call, not this skill's job), and **not** for resolving alias→upstream-provider routing — that table is owned by the llm-mesh gateway, not this skill (see Step 2).

## Prefer the `h2a_run` MCP tool over the raw `h2a` binary

As a Claude agent, prefer launching through the **`h2a_run` MCP tool** rather than `h2a run` in Bash. The `h2a run` CLI form below exists for reference (a human at a real terminal, or when using the CLI directly) and to explain what the MCP tool does under the hood.

## Step 1 — decode the intent into three independent axes

None of these require knowing a provider model id up front:

1. **Profile** — `claude`, `codex`, `agy`, `muse`, or `vibe` (which CLI to launch). Default to whichever CLI the user is already in if unstated; ask if genuinely ambiguous.
2. **Model flavor** — a nickname like *terra*, *astra*, *sol*, *fable*, *luna*, *carbon* (`gemini-4-carbon`), *argon* (`gemini-4-argon-low` / `gemini-4-argon-medium` / `gemini-4-argon-high`), or unstated (→ the CLI's own default model). Resolves to a `--model` / `model` value (Step 2). Preserve an explicit model or version pin verbatim; never silently substitute another version or seat.
3. **Effort** — `low | medium | high | xhigh`, plus `max` for Claude, Codex and Muse. Claude forwards `max` as `--effort max`; Claude Code itself falls back to the highest level the model supports. Codex forwards `max` as `model_reasoning_effort="max"` for models that support it. Muse forwards it as `--reasoning-effort max`. Pass an explicit `max` verbatim; never translate it to `xhigh`. AGY accepts only `low | medium | high` and rejects `xhigh` (`gemini-4-carbon` refuses `max`; `claude-opus-5-5` and `claude-sonnet-5-5` map `max` to `high`). Vibe resolves thinking level from its own config (`/thinking`), so effort is not a launch argument for it.

For owner-request analysis, apply **Owner-request role boundary** in the h2a skill and preserve any explicit model or version pin verbatim:

**When conducting an owner request, collect and trace it.** Relay the authorized words verbatim, with their source. Never interpret, summarize, translate, select an extract, classify, propose a solution or draft a question. Send qualification, analysis, proposals and disambiguation to a separate max-effort analyst. Relay that analyst's questions and decision dossiers unchanged. Track the owner's exact reply. If a source or route is missing, report the pending reference and reason. Continue authorized operational coordination.

**Owner decisions (DEC-120):** Q1 (« A : max littéral ») — require literal `max` on a permitted model; if none is available, work waits even when an `xhigh` seat is free (never silently substitute `xhigh`). Q2 (« A : toi seul ») — only the owner selects an extract when boundaries are unclear; an instruction to send an extract never expands permission to the surrounding turn.

## Step 2 — resolve the model flavor (source-of-truth caveat)

For direct Codex launches, use the OpenAI model ids in the table for Astra 6.2 and Sol 6.2. [Astra 6.2](https://developers.openai.com/api/docs/models/gpt-6.2-astra) · [Sol 6.2](https://developers.openai.com/api/docs/models/gpt-6.2-sol)

The llm-mesh API exposed through `@sentropic/cluster-mesh` owns the gateway catalog and equivalence council. For gateway routing:

- if a gateway is already running for this session, query `GET <ANTHROPIC_BASE_URL>/v1/models` (the mesh's own live catalog) and match the flavor there;
- otherwise, ask the caller for an exact model id; never start the gateway for a mere model lookup and never inspect or recreate a h2a-local table.

The owner-ratified xhigh aliases are intentionally narrow: Opus 5 and Opus 4.8 resolve to Terra xhigh, Fable 5 to Sol xhigh, Fable 5.1 (`claude-fable-5-1`) to Wonder / Argon, Fable 5.2 (`claude-fable-5-2`, `-high`, `-xhigh`) to Gemini 4 Carbon (`gemini-4-carbon`), and Sonnet 5 to Luna xhigh. Any additional effort variant must come from the live Sentropic council. Bare vendor ids remain provider-faithful. Always prefer the exact live catalog id returned by the gateway; if the requested nickname is absent, do not invent one.

| Nickname / alias | Canonical `--model` / `model` id | Profile | Effort notes |
| --- | --- | --- | --- |
| `astra`, `astra 6.2` | `gpt-6.2-astra` | `codex` | `low \| medium \| high \| xhigh \| max` |
| `sol`, `sol 6.2` | `gpt-6.2-sol` | `codex` | `low \| medium \| high \| xhigh \| max` |
| `carbon`, `gemini-carbon`, `gemini-4-carbon`, `carbon-high` | `gemini-4-carbon` | `agy` | `low \| medium \| high` only (`max` is refused) |
| `argon`, `gemini-argon`, `gemini-4-argon`, `argon-high`, `gemini-4-argon-high` | `gemini-4-argon-high` (`-low` / `-medium` / `-high`) | `agy` | `low \| medium \| high` (bare `gemini-4-argon` maps to `gemini-4-argon-high` or `gemini-4-argon-<effort>`) |
| `flash`, `gemini-3.8-flash`, `flash-high` | `gemini-3.8-flash` | `agy` | `low \| medium \| high` |
| `fable`, `fable-5.2`, `fable-5-2`, `claude-fable-5-2` | `claude-fable-5-2` | `claude` | `low \| medium \| high \| xhigh` (gateway routes base/`-high`/`-xhigh` → `gemini-4-carbon`) |
| `fable-5.1`, `fable-5-1`, `claude-fable-5-1` | `claude-fable-5-1` | `claude` | `low \| medium \| high \| xhigh` (gateway routes to `muse-wonder-1.0` / `gemini-4-argon-high`) |
| `wonder`, `muse-wonder`, `muse-wonder-1.0` | `muse-wonder-1.0` | `muse` / `claude --gw` | `low \| medium \| high \| xhigh` |
| `wonder-full`, `muse-wonder-full`, `muse-wonder-full-1.0` | `muse-wonder-full-1.0` | `muse` / `claude --gw` | `low \| medium \| high \| xhigh` |
| `spark`, `muse-spark`, `muse-spark-1.3` | `muse-spark-1.3` | `muse` / `claude --gw` | `low \| medium \| high \| xhigh` |
| `muse-ember`, `muse-ember-1.0` | `muse-ember-1.0` | `muse` / `claude --gw` | `low \| medium \| high \| xhigh \| max` (carried in llm-mesh 0.38+) |

## Step 3 — gateway on/off

New launches are **direct by default**, including named native model ids. H2A obtains its optional local gateway engine through cluster-mesh; the host retains only local bearers, the session ledger, public preferences and daemon management.

- CLI: Claude `--gw` (alias `--llm-gateway`) requires the gateway; `--no-gw` (alias `--no-llm-gateway`) and omission use direct authentication. Use Claude with an explicit gateway requirement when translating an Anthropic-shaped request to another provider through the live mesh council.
- MCP `h2a_run`: `gateway: "auto"` is still the schema default and resolves **direct**; `"off"` is direct too. `"required"` is Claude-only and fails before launching an agent if the composed gateway is unavailable. Codex, AGY and Muse reject `"required"`.

AGY talks to its provider directly. Use `gateway: "off"` for `profile: "agy"`; `"required"` is rejected. AGY accepts effort `low|medium|high`, not `xhigh`, and supports run-once mode through its verified `--print` stdin contract. Resolve the exact AGY model with `agy models`; for example, the displayed "Gemini 3.7 Flash (High)" id is `gemini-3.7-flash-high`.

Muse talks to the Meta provider directly: always `gateway: "off"` (or `"auto"`, which resolves direct); `"required"` is rejected. Muse maps `effort` to its native `--reasoning-effort` (`low|medium|high|xhigh|max`, unchanged) and `model` to `--model`. Ember is direct-launch only on profile `muse`; on `claude --gw` it routes through the gateway mesh via the `muse-ember-1.0` catalog profile when a `muse` account is enrolled — llm-mesh 0.38.1 carries the profile but has no `DEFAULT_TARGET_MAPPINGS` entry for it, so it resolves by profile fallback. Muse supports `headless: true` via the sanctioned `muse exec --prompt-file <0600 run-state file> --json --approval-mode never` contract (verified: piped stdin reports "missing prompt", so the prompt rides a 0600 file in `.h2a/runs/<name>/`, never argv, deleted at the end). The supervisor uses the Muse sandbox when its host probe passes. On Linux it otherwise verifies its own bwrap jail before starting Muse. The outer jail shares the host network and limits persistent writes to the worktree and private run state..

Vibe (Mistral Vibe CLI) talks to the Mistral provider directly with its own plan-billed credential. Use `gateway: "off"` or `"auto"`. A detached build defaults to headless, and headless Vibe also accepts `role: "review"` with `headless: true` on the same delegated-build launch path. It requires a dedicated linked Git worktree, an authorized conductor or swarm in that workspace, and `h2aSidecar: false` (no extra sidecar pane). Headless Vibe keeps the user's configured h2a MCP (memory, skills, etc.) just like interactive Vibe — run `h2a host setup --host vibe --write` to enable it. Headless Vibe passes the exact configured model alias via `--model`, optional effort via `--thinking`, and reads the brief from a private prompt file. Output and completion are under `.h2a/runs/<name>/`. Two independent limits bound the run: optional `idleTimeoutMs` (stall watchdog, defaults to `120000`) and optional `maxDurationMs` (total budget, defaults to `3600000` = 60 minutes for headless Vibe builds and reviews, hard ceiling `10800000` = 180 minutes; longer or non-positive values are refused). The stall watchdog never fires while the process makes CPU or output progress, so a long but live build is bounded by `maxDurationMs` alone. The effective limit is reported in `result.json` (`maxDurationMs`) and in the `limits` block of every `h2a_run` status. To keep an interactive session, use `headless: false`. Interactive Vibe selects models and thinking through its own configuration. Resume uses `--resume <id>`.

When the workstation has `vibe-keyring.json`, use the supervised headless path for Vibe. The last sign-in made in Vibe is used by all Vibe folders because the keyring holds one login per type. If a lane reports `vibe-quota-exhausted`, it has stopped. Wait for the quota reset before launching new work.

## Step 4 — compose the call

### `h2a_run` MCP tool (what this agent must use)

Required: `profile` (`"claude"|"codex"|"agy"|"muse"|"vibe"`), `name` (`^[A-Za-z0-9_-]{1,64}$`), `workspace` (absolute path, must exist, must stay inside the MCP server's startup workspace root), `prompt` (1–65536 UTF-8 bytes — never put it in argv: stdin for Claude/Codex/AGY, 0600 run-state prompt file for Muse or Vibe headless), and optionally `background` (literal `true` when sent; `false` is refused). To read a launch's status, send only its `name`. Optional: `agent` (AGY only; for example `"stp"`), `model` (free-text, format-checked only — see Step 2 for the value), `effort` (see Step 1), `gateway` (`"auto"|"required"|"off"`, default `"auto"` resolves direct; AGY, Muse and Vibe use `"off"`, `"required"` is rejected for them), `headless` (defaults to `true` for Vibe builds and `false` otherwise; AGY maps `true` to stream-json stdin/output; Muse maps `true` to `exec --prompt-file <0600 file> --json --approval-mode never` with supervisor-owned isolation; Vibe maps `true` to `--prompt-file` with automatic approval restricted to the guarded delegated build/review path), `h2aSidecar` (default `!headless`; cannot be `true` together with `headless: true`), `idleTimeoutMs` (headless Vibe stall watchdog, 1000–899999 ms, default `120000`), `maxDurationMs` (headless Vibe total budget, 1–`10800000` ms, default `3600000` for headless Vibe builds and reviews, refused above the ceiling; independent of `idleTimeoutMs`).

Example — "terra, xhigh, headless, on this repo":

```json
{
  "profile": "codex",
  "name": "terra-review",
  "workspace": "/abs/path/to/repo",
  "prompt": "<initial instructions>",
  "background": true,
  "model": "gpt-5.6-terra",
  "effort": "xhigh",
  "gateway": "auto",
  "headless": true
}
```

The tool returns an `h2a.run.result` contract with `session.tmuxSession`, `session.pane`, `session.gateway` (`"gateway"|"direct"`). Read those fields back to confirm what actually launched — do not assume the request was honored silently.

Example — direct AGY run-once:

```json
{
  "profile": "agy",
  "name": "gemini-review",
  "workspace": "/abs/path/to/repo",
  "prompt": "<initial instructions>",
  "background": true,
  "agent": "stp",
  "model": "gemini-3.7-flash-high",
  "effort": "high",
  "gateway": "off",
  "headless": true,
  "h2aSidecar": false
}
```

Example — "muse 1.3 xhigh headless" (sanctioned Muse run-once):

```json
{
  "profile": "muse",
  "name": "muse-build",
  "workspace": "/abs/path/to/repo",
  "prompt": "<initial instructions>",
  "background": true,
  "model": "muse-spark-1.3",
  "effort": "xhigh",
  "gateway": "off",
  "headless": true,
  "h2aSidecar": false
}
```

It runs `muse exec --prompt-file <runDir>/result.json.prompt --json --approval-mode never` (prompt file 0600 in `.h2a/runs/muse-build/`, never argv, deleted at the end). Read the durable completion by repeating `h2a_run` with the same `name`: `result.json` (`state`, `exitCode`, `durationMs`, `lastMessage`, `modifiedFiles`, `isolation`, and the outer jail trace when selected), `output.log` (JSONL journal), exit code.

### `h2a run` CLI (reference only — non-Claude-Code hosts / humans at a terminal)

```
h2a run codex /abs/path/to/repo --model gpt-5.6-terra --effort xhigh --name terra-review --no-attach --background --json --prompt-stdin
```

Interactive/attached form (drop the background-launch flags, add nothing else):

```
h2a run claude . --model gpt-5.6-terra --effort xhigh --gw --name terra-review
```

Direct AGY run-once form (prompt delivered on stdin):

```
h2a run agy . --agent stp --model gemini-3.7-flash-high --effort high --no-gw --name gemini-review --no-attach --background --json --headless --no-h2a --prompt-stdin
```

Direct Muse run-once form ("muse 1.3 xhigh headless" with a 0600 prompt file):

```
h2a run muse . --model muse-spark-1.3 --effort xhigh --no-gw --name muse-build --no-attach --background --json --headless --no-h2a --prompt-stdin
```

It runs `muse exec --model muse-spark-1.3 --reasoning-effort xhigh exec --json --approval-mode never --prompt-file .h2a/runs/muse-build/result.json.prompt`. The prompt file lives in the run state dir (never `/tmp`, never argv) and is deleted at the end. The supervisor adds `--disable-sandbox` only from inside the verified outer jail. Caller-supplied isolation controls are refused.

Interactive AGY keeps the TUI and accepts the same prompt-over-stdin contract; resume uses AGY's native `--conversation` argv through h2a's `-r/--resume` option:

```
h2a run agy . --agent stp --model gemini-3.7-flash-high --effort high --no-gw --name gemini-review --prompt-stdin
h2a run agy . -r <conversation-id> --agent stp --model gemini-3.7-flash-high --effort high --no-gw --name gemini-review
```

Other `h2a run` flags worth knowing:

- `-r, --resume <convId>` — continue a conversation; combine with `--model`/`--effort` to relaunch the same conversation at a different flavor/effort (AGY maps this to `--conversation <convId>`).
- `--headless` — run once, record output under `.h2a/runs/<name>`, then exit (cannot combine with `--h2a`; AGY uses `--input-format stream-json --output-format stream-json`, with one escaped `user` event on stdin).
- `--count <n>` — fan out N fresh sessions; incompatible with `--model`/`--effort`/`--resume`/any structured launch (each fanned session is a fresh conversation).
- `--h2a` / `--no-h2a` — start (or skip) the side-window h2a MCP server; defaults on unless `--headless`.
- `--name <label>` — tmux slug + tab label; defaults to the workspace dirname. Pick one deliberately when launching more than one session against the same repo.

## Related

- `h2a delegate <type> <task>` accepts the same `--model`/`--effort` flags for a queued/background job — Step 2's resolution rule applies there too.
- For the actual routing/alias table, defer to the live llm-mesh/gateway catalog; this skill never freezes a copy.
