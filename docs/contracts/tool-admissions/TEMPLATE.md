# Admission card: <tool_name>

Copy this file to `docs/contracts/tool-admissions/<tool_name>.md` (one card per
new MCP tool name, 40 lines at most) and fill every field. Contract:
`docs/contracts/mcp-reliability-v1.md` section 12 (Owner decision D7, INV-17).
The CI gate (`packages/h2a/test/mcp-tool-admission.test.js`) fails any name
added to `docs/contracts/golden/mcp-tools.json` whose card is missing, malformed,
or whose placement differs from the owner verdict.

1. need: which caller and which product require this tool.
2. fold check: which existing tool, field or action could carry it, and why it cannot.
3. host bound: under 25 s, or a job (INV-12).
4. lock profile: read-only through a snapshot, or mutating through the single writer (INV-7, INV-13).
5. catalogue cost: tool count per host profile after admission, schema bytes, deferral risk (#1126), entry-digest change until MR-08c.
6. host matrix (INV-15): coverage per host, with live validation on Claude Code and Muse Code.
7. placement: default catalogue, or opt-in toolset.
8. architect recommendation: admit-default | admit-opt-in | fold-into:<tool> | reject, with a one-sentence reason.
9. owner verdict: admit-default | admit-opt-in | fold-into:<tool> | reject, plus the Track decision id (01...) and the date (YYYY-MM-DD).
