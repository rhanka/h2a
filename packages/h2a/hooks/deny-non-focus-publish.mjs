#!/usr/bin/env node
/**
 * Claude Code PreToolUse guard for the packaged H2A plugin.
 *
 * Owner decision dossiers and reports are published only from a Focus build:
 * the page must carry the `data-focus-document` provenance payload that
 * `h2a focus build` (MCP `h2a_focus_build`) writes into the HTML it emits.
 * A hand-written page — own palette, hand-made SVG — is refused before it
 * reaches the artifact host.
 */
import process from "node:process";
import { openSync, readSync, closeSync, statSync } from "node:fs";

/** Only the head of a page is scanned: the payload sits at the start of the body. */
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const HTML = /\.html?$/i;
const PAYLOADS = ["mcp__claude-artifacts__publish_files", "mcp__claude-artifacts__publish_version", "mcp__claude-artifacts__edit_version"];

/** Read the head of a regular file; throws on anything else so the caller fails closed. */
function readHead(path) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error("not a regular file");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_SCAN_BYTES));
    const read = buffer.length === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether an HTML text carries the Focus build provenance: the build payload
 * script AND the build block naming the renderer that produced it.
 */
function isFocusBuild(html) {
  const start = html.indexOf('<script type="application/json" data-focus-document>');
  if (start < 0) return false;
  const end = html.indexOf("</script>", start);
  if (end < 0) return false;
  let payload;
  try {
    payload = JSON.parse(html.slice(start + '<script type="application/json" data-focus-document>'.length, end));
  } catch {
    return false;
  }
  const build = payload?.build;
  return typeof build?.rendererVersion === "string" && build.rendererVersion.length > 0 &&
    typeof build?.documentDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(build.documentDigest);
}

/** The published pages this call would ship, with their unreadable reason when any. */
function pages(tool, input) {
  // Fail closed on a shape the guard cannot verify: an unchecked call is an open door.
  if (tool === "mcp__claude-artifacts__publish_files") {
    const files = input?.files;
    if (!Array.isArray(files) || files.length === 0) return { unsheets: [{ label: "files", reason: "no files given" }] };
    if (!files.every((file) => file && typeof file === "object")) return { unsheets: [{ label: "files", reason: "malformed files" }] };
  } else if (typeof input?.content !== "string") {
    // `edit_version`/`publish_version` must carry the whole page: a partial rewrite would
    // replace a checked build with HTML this guard never saw.
    return { unsheets: [{ label: "content", reason: "no full page given" }] };
  }
  // Passing the shape check above, only the lane's own page source is read from the call.
  const unsheets = tool === "mcp__claude-artifacts__publish_files" ? [] : [{ label: "content", html: input.content }];
  const files = tool === "mcp__claude-artifacts__publish_files" ? input.files : [];
  for (const file of files) {
    const path = file && typeof file === "object" ? file.path : undefined;
    const as = file && typeof file === "object" ? file.as : undefined;
    const looksHtml = (typeof path === "string" && HTML.test(path)) || (typeof as === "string" && HTML.test(as));
    if (!looksHtml) continue;
    const label = typeof as === "string" ? as : String(path);
    if (typeof path !== "string" || path.length === 0) {
      unsheets.push({ label, html: undefined, reason: "no absolute path given" });
      continue;
    }
    try {
      unsheets.push({ label, html: readHead(path) });
    } catch (error) {
      unsheets.push({ label, html: undefined, reason: error?.code ?? "unreadable" });
    }
  }
  // An HTML asset shipped inline is opaque: its bytes never reach the host to be inspected.
  if (unsheets.length === 0) return { unsheets: [{ label: "files", reason: "no inspectable page given" }] };
  return { unsheets };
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

if (!PAYLOADS.includes(input?.tool_name)) process.exit(0);

const deny = (reason) => {
  process.stderr.write(`${reason}\n`);
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(2);
};

const { unsheets } = pages(input.tool_name, input.tool_input);
const unreadable = unsheets.find((page) => page.html === undefined);
if (unreadable) {
  deny(`Blocked artifact publish: ${unreadable.label} cannot be read (${unreadable.reason}). Build the page with h2a_focus_build first.`);
}
if (!unsheets.every((page) => isFocusBuild(page.html))) {
  deny(
    "Blocked artifact publish: this page is not a Focus build. Decision dossiers and reports are published only from a Focus build " +
    "(build with h2a_focus_build, see the decision-dossier skill); hand-written HTML is refused.",
  );
}
