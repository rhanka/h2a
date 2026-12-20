# Tool admissions (MR-06b, INV-17, Owner decision D7)

No freeze: every **new MCP tool name** added to `docs/contracts/golden/mcp-tools.json`
(and, after MR-06, to the manifest of any host/profile/mode) goes through a
lightweight arbitration that carries a recommendation. Contract:
`docs/contracts/mcp-reliability-v1.md` section 12.

- One card per name: `<tool_name>.md` in this directory, copied from
  `TEMPLATE.md`, 40 lines at most, with the nine fixed fields (need, fold check,
  host bound, lock profile, catalogue cost, host matrix, placement, architect
  recommendation, owner verdict).
- Flow: the author writes the card; the architect lane fills the recommendation
  within one working day; the owner gives the verdict through a quick ask (one
  question, recommendation pre-selected; several cards may be batched); the
  single Track writer records the decision.
- CI enforcement: `packages/h2a/test/mcp-tool-admission.test.js` compares the
  golden list with the merge base (`origin/main`, overridable through
  `H2A_ADMISSION_BASE`) and fails on any added name with no card, an empty
  verdict, or a served placement that differs from the verdict. Removals,
  consolidations that reduce names, aliases with a removal date and fields added
  to existing tools are outside the gate.
- No bypass: a tool needed to remedy an incident also gets a card and a quick
  ask; until the owner answers, the change stays blocked.
