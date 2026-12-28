#!/usr/bin/env node
/**
 * Claude Code PreToolUse guard for the packaged H2A plugin.
 *
 * The plugin owns its MCP lifecycle. An agent must use the h2a_* / track_*
 * tools and H2A skills, never invoke the `h2a` executable through Bash. The
 * single exception is the audited own-instance fallback of mcp-fallback.mjs.
 */
import process from "node:process";

function manualH2aInvocations(command) {
  if (typeof command !== "string") return 0;
  // Recognize a command word after normal shell separators and optional common
  // launch wrappers. This deliberately does not match prose such as
  // `echo h2a`, paths such as `./h2a`, or an unrelated binary containing h2a.
  return (command.match(/(?:^|[;|&\n]\s*)(?:(?:env\s+(?:\w+=(?:"[^"]*"|'[^']*'|\S+)\s+)*)|command\s+|sudo\s+(?:-\w+\s+)*)*h2a(?:\s|$)/gm) ?? []).length;
}

// A missing or broken fallback module keeps the strict block (fail closed).
let fallback = { isSanctionedFallback: () => false, MCP_FALLBACK_USAGE: "" };
try {
  fallback = await import("./mcp-fallback.mjs");
} catch {
  /* strict block */
}

let input = {};
try {
  const raw = await new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
  });
  input = raw ? JSON.parse(raw) : {};
} catch {
  // A malformed hook payload must never block unrelated work.
  process.exit(0);
}

const command = input?.tool_input?.command;
const detected = manualH2aInvocations(command);
if (detected > 0 && !fallback.isSanctionedFallback(command, detected)) {
  const usage = fallback.MCP_FALLBACK_USAGE ? ` ${fallback.MCP_FALLBACK_USAGE}` : "";
  process.stderr.write(
    `Blocked manual \`h2a\` CLI use. This plugin owns H2A through its single MCP: use h2a_* or track_* tools, or the H2A skill instead.${usage}\n`,
  );
  process.stdout.write(JSON.stringify({ decision: "block", reason: `Use the H2A MCP tools/skill; do not invoke the h2a CLI from Bash.${usage}` }));
  process.exit(2);
}
