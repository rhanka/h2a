/**
 * Sanctioned no-MCP fallback of the manual-CLI hook: an agent may reach H2A
 * through Bash only as `h2a <verb> --as <own instance>` for the own-scoped verbs
 * below. The hook checks the SHAPE only; the CLI caller guard proves that `--as`
 * is the calling session's own instance and audits the call as `mcp-fallback`.
 * The path is open whether or not the MCP is up: neither this hook nor the CLI
 * can observe the agent's own MCP attachment.
 */

/** Mirror of `H2A_MCP_FALLBACK_VERBS` (agent-policy.ts); a test pins the parity. */
export const MCP_FALLBACK_VERBS = ["send", "inbox read", "inbox pop", "status", "conductor claim", "identity status"];

export const MCP_FALLBACK_USAGE =
  "Sanctioned no-MCP fallback (audited as mcp-fallback): `h2a <" + MCP_FALLBACK_VERBS.join("|") +
  "> --as <your own instance>` with literal arguments only (single-quote free text).";

const LOGIN = /^[a-z0-9-]+:[a-z0-9._-]+:[a-f0-9]{12}$/;
const STORE_FLAGS = ["--root", "--runtime-base", "--private-key"];
const SELF_FLAGS = ["--instance", "--from"];
const SEPARATORS = ";|&\n";
const EXPANSIONS = "`$(){}*?[]<";

/** Quote-aware split into command segments of literal words; null when the shell would expand anything. */
function literalSegments(command) {
  const segments = [[]];
  let word = null;
  let quote = null;
  const end = () => { if (word !== null) segments.at(-1).push(word); word = null; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") { if (c === "'") quote = null; else word += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "$" || c === "`" || c === "\\") return null;
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; word ??= ""; }
    else if (c === " " || c === "\t") end();
    else if (SEPARATORS.includes(c)) { end(); segments.push([]); }
    else if (EXPANSIONS.includes(c) || c === "\\") return null;
    else word = (word ?? "") + c;
  }
  if (quote) return null;
  end();
  return segments.filter((words) => words.length > 0);
}

function isOwnInstanceCall(words) {
  const at = words.indexOf("--as");
  const login = words[at + 1];
  if (at < 1 || !LOGIN.test(login ?? "")) return false;
  const rest = [...words.slice(1, at), ...words.slice(at + 2)];
  if (rest.some((w) => w === "--" || w === "--as" || w.startsWith("--as="))) return false;
  if (rest.some((w) => STORE_FLAGS.some((flag) => w === flag || w.startsWith(flag + "=")))) return false;
  for (const flag of SELF_FLAGS) {
    for (let i = 0; i < rest.length; i++) {
      const value = rest[i] === flag ? rest[i + 1] : rest[i].startsWith(flag + "=") ? rest[i].slice(flag.length + 1) : login;
      if (value !== login) return false;
    }
  }
  return MCP_FALLBACK_VERBS.includes(rest[0]) || MCP_FALLBACK_VERBS.includes(`${rest[0]} ${rest[1]}`);
}

/** True only when EVERY raw-detected `h2a` invocation is a bare, literal, own-instance fallback call. */
export function isSanctionedFallback(command, detected) {
  const segments = typeof command === "string" ? literalSegments(command) : null;
  if (!segments || detected < 1) return false;
  const calls = segments.filter((words) => words[0] === "h2a");
  return calls.length === detected && calls.every(isOwnInstanceCall);
}
