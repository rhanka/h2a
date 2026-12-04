import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { H2A_MCP_FALLBACK_VERBS } from "../dist/agent-policy.js";
import { MCP_FALLBACK_VERBS } from "../hooks/mcp-fallback.mjs";

const script = fileURLToPath(new URL("../hooks/deny-manual-h2a-cli.mjs", import.meta.url));
const ME = "claude:builder-demo:0123456789ab";
const OTHER = "codex:reviewer-demo:ba9876543210";
function invoke(command, hook = script) {
  return spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_input: { command } }), encoding: "utf8"
  });
}

test("plugin PreToolUse hook blocks direct H2A CLI invocations", () => {
  for (const command of ["h2a connect", "env X=1 h2a install-skills", "sudo h2a mcp-serve", "true; h2a status"]) {
    const r = invoke(command);
    assert.equal(r.status, 2, command);
    assert.match(r.stderr, /Blocked manual `h2a` CLI use/);
  }
});

test("plugin PreToolUse hook permits unrelated Bash work and prose", () => {
  for (const command of ["git status", "echo h2a", "./h2a connect", "company-h2a status"]) {
    assert.equal(invoke(command).status, 0, command);
  }
});

test("no-MCP fallback: the hook lets through only `h2a <fallback verb> --as <instance>`", () => {
  assert.deepEqual(MCP_FALLBACK_VERBS, [...H2A_MCP_FALLBACK_VERBS]);
  const allowed = [
    ...MCP_FALLBACK_VERBS.map((verb) => `h2a ${verb} --as ${ME}`),
    `h2a --as ${ME} send --to ${OTHER} 'lot ready; see the PR'`,
    `h2a inbox read --as ${ME} --instance ${ME} | jq .`,
    `h2a status --as ${ME} && h2a inbox pop --as ${ME} --instance=${ME}`,
  ];
  for (const command of allowed) assert.equal(invoke(command).status, 0, command);
});

test("no-MCP fallback: any other verb, shape or instance flag stays blocked and points to the MCP tools", () => {
  const refused = [
    `h2a connect --as ${ME}`, // verb outside the allowlist
    `h2a inbox put --as ${ME}`,
    `h2a conductor release --as ${ME}`,
    "h2a status", // raw call, no login
    "h2a status --as builder", // not a canonical login
    `h2a status --as=${ME}`,
    `h2a status --as ${ME} --as ${OTHER}`,
    `h2a inbox read --as ${ME} --instance ${OTHER}`, // another instance
    `h2a send --as ${ME} --from=${OTHER} --to ${ME} hi`,
    `h2a status --as ${ME} --root .tmp/elsewhere`,
    `h2a status --as ${ME} --private-key=key.pem`,
    `env H2A_ROOT=.tmp/x h2a status --as ${ME}`, // wrapper
    `h2a status --as ${ME}; h2a connect`, // one raw call spoils the line
    `h2a send --as ${ME} --to ${OTHER} "$(cat notes)"`, // shell expansion
    `h2a status --as ${ME} {--root,.tmp/x}`,
    `h2a send --as ${ME} --to ${OTHER} 'unterminated`,
  ];
  for (const command of refused) {
    const r = invoke(command);
    assert.equal(r.status, 2, command);
    assert.match(r.stderr, /Blocked manual `h2a` CLI use.*h2a_\* or track_\* tools.*Sanctioned no-MCP fallback/);
    assert.match(JSON.parse(r.stdout).reason, /^Use the H2A MCP tools\/skill; do not invoke the h2a CLI from Bash\./);
  }
});

test("no-MCP fallback: a hook shipped without its fallback module keeps the strict block", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-manual-cli-hook-"));
  try {
    const lone = join(dir, "deny-manual-h2a-cli.mjs");
    copyFileSync(script, lone);
    assert.equal(invoke(`h2a status --as ${ME}`, lone).status, 2);
    assert.equal(invoke("git status", lone).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
