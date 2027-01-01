#!/usr/bin/env node
/**
 * Claude Code PreToolUse guard for the packaged H2A plugin.
 *
 * As claude.ai artifacts, only Focus builds are published (reports, existing decision dossiers):
 * the page must carry the `data-focus-document` provenance payload that
 * `h2a focus build` (MCP `h2a_focus_build`) writes into the HTML it emits.
 * A hand-written page — own palette, hand-made SVG — is refused before it
 * reaches the artifact host.
 */
import process from "node:process";
import { MAX_STDIN_BYTES, isFocusBuild, otherBuildVersion, readPage } from "./focus-provenance.mjs";

const HTML = /\.html?$/i;
const PAYLOADS = ["mcp__claude-artifacts__publish_files", "mcp__claude-artifacts__publish_version", "mcp__claude-artifacts__edit_version"];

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
      unsheets.push({ label, html: readPage(path) });
    } catch (error) {
      unsheets.push({ label, html: undefined, reason: error?.message ?? "unreadable" });
    }
  }
  // An HTML asset shipped inline is opaque: its bytes never reach the host to be inspected.
  if (unsheets.length === 0) return { unsheets: [{ label: "files", reason: "no inspectable page given" }] };
  return { unsheets };
}

const deny = (reason) => {
  process.stderr.write(`${reason}\n`);
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(2);
};

let input = {};
try {
  const raw = await new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
      // The call must arrive whole: a cut payload would hide the page from the guard.
      if (Buffer.byteLength(data, "utf8") > MAX_STDIN_BYTES) reject(new Error(`hook payload too large (> ${MAX_STDIN_BYTES} bytes)`));
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
  input = raw ? JSON.parse(raw) : {};
} catch (error) {
  // A cut payload is a call the guard cannot inspect: refuse it. Anything else is malformed
  // and must never block unrelated work.
  if (error?.message?.includes("hook payload too large")) {
    deny(`Blocked artifact publish: hook payload too large (> ${MAX_STDIN_BYTES} bytes); publish the page from a file instead.`);
  }
  process.exit(0);
}

if (!PAYLOADS.includes(input?.tool_name)) process.exit(0);

const { unsheets } = pages(input.tool_name, input.tool_input);
const unreadable = unsheets.find((page) => page.html === undefined);
if (unreadable) {
  deny(`Blocked artifact publish: ${unreadable.label} cannot be read (${unreadable.reason}). Only a readable Focus build is published (h2a_focus_build, for reports and existing dossiers).`);
}
const refused = unsheets.find((page) => !isFocusBuild(page.html));
if (refused) {
  const versions = otherBuildVersion(refused.html);
  if (versions) {
    deny(
      `Blocked artifact publish: this page says it was built by h2a ${versions.page}, but the h2a plugin of Claude is ${versions.shipped}. ` +
      "It cannot be checked. Update the h2a plugin to the installed h2a version, relaunch this session, then publish again.",
    );
  }
  deny(
    "Blocked artifact publish: this page is not a Focus build. Only Focus builds are published as artifacts: informational reports " +
    "and existing Focus decision dossiers (build with h2a_focus_build). No new owner dossier with Focus: ask the Design System " +
    "session to build it (see the decision-dossier skill). " +
    "Hand-written HTML is refused.",
  );
}
