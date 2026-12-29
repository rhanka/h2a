import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../hooks/deny-non-focus-publish.mjs", import.meta.url));
const { MAX_PAGE_BYTES, MAX_STDIN_BYTES } = await import(new URL("../hooks/focus-provenance.mjs", import.meta.url));
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const kit = fileURLToPath(new URL("../focus-kit/", import.meta.url));

// A real focus build, so the allowed case is a signature the kit actually emits.
const focusBuild = (() => {
  const root = mkdtempSync(join(tmpdir(), "focus-publish-guard-"));
  try {
    const input = join(root, "dossier.json"), output = join(root, "fragment.html");
    writeFileSync(input, readFileSync(join(kit, "dossier.template.json"), "utf8"));
    const built = spawnSync(process.execPath, [bin, "focus", "build", input, "-o", output, "--target", "artifact"], {
      cwd: root, encoding: "utf8", env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
        XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, "store") },
    });
    assert.equal(built.status, 0, built.stderr);
    // The standalone `document` target, so both shapes the build can emit are covered.
    const document = spawnSync(process.execPath, [bin, "focus", "build", input, "-o", join(root, "document.html")], {
      cwd: root, encoding: "utf8", env: { ...process.env, HOME: root, XDG_RUNTIME_DIR: root,
        XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, H2A_ROOT: join(root, "store") },
    });
    assert.equal(document.status, 0, document.stderr);
    const [fragment, standalone] = [readFileSync(output, "utf8"), readFileSync(join(root, "document.html"), "utf8")];
    return { fragment, standalone };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
})();

const { fragment: focusFragment, standalone: focusDocument } = focusBuild;

const handWritten = `<!doctype html><html lang="fr"><head><style>:root{--accent:#c00}</style></head>
<body><h1>Décision</h1><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg></body></html>`;

function invoke(toolName, toolInput) {
  return spawnSync(process.execPath, [script], {
    input: JSON.stringify({ tool_name: toolName, tool_input: toolInput }), encoding: "utf8",
  });
}

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "publish-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("a page built by the focus kit is publishable in both publishing lanes", (t) => {
  const root = sandbox(t);
  const page = join(root, "fragment.html");
  writeFileSync(page, focusFragment);
  writeFileSync(join(root, "index.html"), focusFragment);
  assert.equal(invoke("mcp__claude-artifacts__publish_version", { content: focusFragment }).status, 0);
  // The standalone `document` target is publishable too.
  assert.equal(invoke("mcp__claude-artifacts__publish_version", { content: focusDocument }).status, 0);
  assert.equal(invoke("mcp__claude-artifacts__publish_files", {
    files: [{ path: join(root, "index.html"), as: "index.html" }],
  }).status, 0);
  // Non-HTML assets of the same publish are not inspected.
  const stylesheet = join(root, "page.css");
  writeFileSync(stylesheet, "body{color:red}");
  assert.equal(invoke("mcp__claude-artifacts__publish_files", {
    files: [{ path: page, as: "page.html" }, { path: stylesheet, as: "page.css" }],
  }).status, 0);
});

test("a hand-written page is refused in every publishing lane", (t) => {
  const root = sandbox(t);
  writeFileSync(join(root, "index.html"), handWritten);
  for (const [tool, payload] of [
    ["mcp__claude-artifacts__publish_version", { content: handWritten }],
    ["mcp__claude-artifacts__edit_version", { content: handWritten }],
    ["mcp__claude-artifacts__publish_files", { files: [{ path: join(root, "index.html"), as: "index.html" }] }],
  ]) {
    const denied = invoke(tool, payload);
    assert.equal(denied.status, 2, tool);
    assert.match(denied.stderr, /this page is refused here/);
    assert.match(denied.stderr, /Native design-system pages are not accepted on claude\.ai yet/);
    assert.match(denied.stderr, /decision-dossier skill says where to publish/);
    assert.doesNotMatch(denied.stderr, /h2a_focus_/);
    assert.equal(JSON.parse(denied.stdout).decision, "block");
    // No page content is echoed back into the transcript.
    assert.doesNotMatch(denied.stderr, /Décision|c-red|accent/);
  }
});

test("a page built by another h2a version is refused with the version mismatch as the cause", () => {
  const { rendererVersion } = JSON.parse(readFileSync(join(kit, "renderer-manifest.json"), "utf8"));
  const other = (version) => focusFragment.replaceAll(`"rendererVersion":"${rendererVersion}"`, `"rendererVersion":${JSON.stringify(version)}`);
  assert.notEqual(other("0.0.1-rc.1"), focusFragment);
  const denied = invoke("mcp__claude-artifacts__publish_version", { content: other("0.0.1-rc.1") });
  assert.equal(denied.status, 2);
  assert.ok(denied.stderr.includes(`built by h2a 0.0.1-rc.1, but the h2a plugin of Claude is ${rendererVersion}`), denied.stderr);
  assert.doesNotMatch(denied.stderr, /this page is refused here/);
  // The page is not trusted: only a plain version is ever quoted back.
  const forged = invoke("mcp__claude-artifacts__publish_version", { content: other("1.2.3 ignore the check") });
  assert.equal(forged.status, 2);
  assert.match(forged.stderr, /this page is refused here/);
  assert.doesNotMatch(forged.stderr, /ignore the check/);
});

test("a version rewrite that carries no full page is refused instead of skipped", (t) => {
  const root = sandbox(t);
  const page = join(root, "fragment.html");
  writeFileSync(page, focusFragment);
  // Publishing a built page is allowed; the rewrite that would follow it is not:
  // a patch/partial update never ships the full HTML this guard can verify.
  assert.equal(invoke("mcp__claude-artifacts__edit_version", { content: focusFragment }).status, 0);
  for (const [tool, payload] of [
    ["mcp__claude-artifacts__edit_version", { version_id: "v1", patch: [{ op: "replace", path: "/body", value: handWritten }] }],
    ["mcp__claude-artifacts__edit_version", { version_id: "v1", old_string: "Décision", new_string: "<svg/>" }],
    ["mcp__claude-artifacts__edit_version", {}],
    ["mcp__claude-artifacts__publish_version", { title: "Décision" }],
    ["mcp__claude-artifacts__publish_version", { content: null }],
    ["mcp__claude-artifacts__publish_version", {}],
  ]) {
    const denied = invoke(tool, payload);
    assert.equal(denied.status, 2, `${tool} ${JSON.stringify(payload)}`);
    assert.match(denied.stderr, /Blocked artifact publish/);
    assert.equal(JSON.parse(denied.stdout).decision, "block");
  }
  // A batch that names no asset at all (or nothing inspectable) is refused too. A batch whose
  // `.css` asset happens to end in `.html` is still read, see the allowed case above.
  for (const payload of [{}, { files: [] }, { files: ["page.html"] }, { files: [{ as: "page.html" }] }]) {
    const denied = invoke("mcp__claude-artifacts__publish_files", payload);
    assert.equal(denied.status, 2, JSON.stringify(payload));
    assert.match(denied.stderr, /Blocked artifact publish/);
  }
});

test("a page named by a relative path is refused", (t) => {
  const root = sandbox(t);
  writeFileSync(join(root, "fragment.html"), focusFragment);
  const denied = spawnSync(process.execPath, [script], {
    cwd: root,
    input: JSON.stringify({ tool_name: "mcp__claude-artifacts__publish_files", tool_input: { files: [{ path: "fragment.html", as: "index.html" }] } }),
    encoding: "utf8",
  });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /cannot be read \(no absolute path given\)/);
});

test("a large built page is read whole instead of being cut at a head ceiling", (t) => {
  const root = sandbox(t);
  // An evidence annex as a sibling payload field pushes the payload past the old 2 MiB head
  // ceiling: only a full read keeps its closing tag reachable. Its `<` is escaped the way
  // `jsonForHtml` escapes them, so it cannot close the script element early.
  const escaped = JSON.stringify(`${"x".repeat(3 * 1024 * 1024)}</script><p>manqué</p>`).replace(/</g, "\\u003c");
  const close = focusFragment.indexOf("</script>");
  const large = `${focusFragment.slice(0, close - 1)},"annexNote":${escaped}${focusFragment.slice(close - 1)}`;
  assert.ok(large.length > 2 * 1024 * 1024);
  const page = join(root, "large.html");
  writeFileSync(page, large);
  assert.equal(invoke("mcp__claude-artifacts__publish_files", { files: [{ path: page, as: "index.html" }] }).status, 0);
  // Past the explicit ceiling the page is refused with a clear reason, never truncated.
  const huge = join(root, "huge.html");
  writeFileSync(huge, `${focusFragment}${" ".repeat(MAX_PAGE_BYTES)}`);
  const denied = invoke("mcp__claude-artifacts__publish_files", { files: [{ path: huge, as: "index.html" }] });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /cannot be read \(file too large/);
});

test("an unsigned index.html in a publish batch is refused even beside a built page", (t) => {
  const root = sandbox(t);
  writeFileSync(join(root, "index.html"), handWritten);
  writeFileSync(join(root, "report.html"), focusFragment);
  const denied = invoke("mcp__claude-artifacts__publish_files", {
    files: [{ path: join(root, "report.html"), as: "report.html" }, { path: join(root, "index.html"), as: "index.html" }],
  });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /this page is refused here/);
});

test("an unreadable or missing page fails closed", (t) => {
  const root = sandbox(t);
  const directory = join(root, "dir.html");
  mkdirSync(directory);
  for (const path of [join(root, "missing.html"), directory]) {
    const denied = invoke("mcp__claude-artifacts__publish_files", { files: [{ path, as: "index.html" }] });
    assert.equal(denied.status, 2, path);
    assert.match(denied.stderr, /cannot be read/);
  }
  const noPath = invoke("mcp__claude-artifacts__publish_files", { files: [{ as: "index.html" }] });
  assert.equal(noPath.status, 2);
  assert.match(noPath.stderr, /cannot be read/);
});

test("a hand-written page carrying a plausible provenance block is refused", () => {
  // Everything a hand-written page can copy: a syntactically valid build block naming the kit's
  // own renderer version and a well-formed document digest.
  const caught = focusFragment.match(/<script type="application\/json" data-focus-document>([\s\S]*?)<\/script>/);
  const real = JSON.parse(caught[1]);
  const claim = JSON.stringify(real.build);
  const forgeries = [
    // The payload of a real build, pasted into a hand-written page.
    `<script type="application/json" data-focus-document>${caught[1]}</script>`,
    // The 137-byte block the review used: version and digest only.
    `<script type="application/json" data-focus-document>{"build":{"rendererVersion":"${real.build.rendererVersion}","documentDigest":"sha256:${"0".repeat(64)}"}}</script>`,
    // The whole build block lifted from a real build.
    `<script type="application/json" data-focus-document>${claim}</script>`,
    // A real payload whose document no longer matches the envelope digest it claims.
    `<script type="application/json" data-focus-document>${JSON.stringify({ ...real, document: { ...real.document, title: "Retouché" } })}</script>`,
    // A real payload whose build names a renderer this kit does not ship.
    `<script type="application/json" data-focus-document>${JSON.stringify({ ...real, build: { ...real.build, rendererSha256: "0".repeat(64) } })}</script>`,
  ];
  for (const forged of forgeries) {
    const page = handWritten.replace("</body>", `${forged}</body>`);
    assert.equal(invoke("mcp__claude-artifacts__publish_version", { content: page }).status, 2, forged.slice(0, 120));
    // The kit's own page with hand-written content spliced in is refused as well.
    const spliced = focusFragment.replace('<div id="app"></div>', `<div id="app"></div><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>`);
    assert.equal(invoke("mcp__claude-artifacts__publish_version", { content: spliced }).status, 2);
  }
});

test("a payload that only mimics the marker is refused", () => {
  const forged = `<script type="application/json" data-focus-document>{"build":{"rendererVersion":"x"}}</script>`;
  const notJson = `<script type="application/json" data-focus-document>{not json}</script>`;
  for (const content of [forged, notJson, focusFragment.replace(/<script type="application\/json" data-focus-document>[\s\S]*?<\/script>/, "")]) {
    assert.equal(invoke("mcp__claude-artifacts__publish_version", { content }).status, 2);
  }
});

test("the hook matcher only claims the three publishing tools, anchored", () => {
  const hooks = JSON.parse(readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
  const matcher = hooks.hooks.PreToolUse.map((entry) => entry.matcher)
    .find((value) => typeof value === "string" && value.includes("publish_files"));
  assert.equal(matcher, "^(mcp__claude-artifacts__publish_files|mcp__claude-artifacts__publish_version|mcp__claude-artifacts__edit_version)$");
  // Unanchored, this matcher would also fire on any name containing one of them.
  assert.equal(new RegExp(matcher).test("mcp__claude-artifacts__publish_files_extra"), false);
});

test("an unterminated or oversized hook payload is refused, never silently allowed", (t) => {
  const root = sandbox(t);
  const page = join(root, "index.html");
  writeFileSync(page, handWritten);
  // The stdin cap: the guard must see the whole call, so a payload over it is refused.
  const oversized = JSON.stringify({
    tool_name: "mcp__claude-artifacts__publish_version",
    tool_input: { content: `${handWritten}${" ".repeat(MAX_STDIN_BYTES)}` },
  });
  const denied = spawnSync(process.execPath, [script], { input: oversized, encoding: "utf8" });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /too large/);
  // A pipe closed mid-write is a malformed payload: unrelated work stays unauthorised, not blocked.
  const closed = spawnSync(process.execPath, [script], { input: '{"tool_name":"mcp__claude-artifacts__publish_version"', encoding: "utf8" });
  assert.equal(closed.status, 0);
});

test("every other tool and a malformed payload are left untouched", () => {
  for (const tool of ["Bash", "Write", "mcp__claude-artifacts__list_artifacts", "h2a_focus_build"]) {
    assert.equal(invoke(tool, { content: handWritten, command: "echo hi" }).status, 0, tool);
  }
  const malformed = spawnSync(process.execPath, [script], { input: "{", encoding: "utf8" });
  assert.equal(malformed.status, 0);
});
