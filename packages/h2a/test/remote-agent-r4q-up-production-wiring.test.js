import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { runCli } from "../dist/cli.js";

// REVUE DELTA PR #691, B.1: `cli.ts` passed no connector, no contract and no
// catalogue to the runner, so `h2a remote up` on the production path could only
// ever answer `up-wiring-incomplete` -- one refusal naming nothing.
//
// The trunk client and the catalogue projector the brief says to reuse both
// exist in this repository (`createWebSocketTrunkConnector`,
// trunk-websocket.ts:60; `createCatalogueProjector`, catalogue-watch.ts:220), so
// the production path now reaches for them. What still has no producer is the
// static contract provider, and the refusal must name that one part instead of
// the wiring as a whole.
//
// The gate is satisfied the way this repository already satisfies it in a test
// process: `defaultIsInteractive()` (service.ts:85) reads `process.stdin.isTTY`
// and `process.stdout.isTTY` LAZILY, at call time, so faking both for the
// duration of the call lets the CLI reach the runner. `options.ttys` is NOT a
// seam for this branch -- the CLI never forwards it to `runRemoteControlVerb`.
// This is the same thing `remote-agent-lh02.test.js:133` documents from the
// refusing side (a non-interactive CLI is refused, by design).


/** Run `fn` while this process looks like a terminal. */
function asTerminal(fn) {
  const inDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const outDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    return fn();
  } finally {
    if (inDesc !== undefined) Object.defineProperty(process.stdin, "isTTY", inDesc);
    else delete process.stdin.isTTY;
    if (outDesc !== undefined) Object.defineProperty(process.stdout, "isTTY", outDesc);
    else delete process.stdout.isTTY;
  }
}

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4q-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const out = [];
  const err = [];
  return {
    base,
    root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_REMOTE_SHARE_MODE: "opt-in",
      H2A_REMOTE_MESH_ID: "r4q-mesh",
      H2A_REMOTE_TENANT_ID: "r4q-tenant",
      H2A_REMOTE_ENDPOINT: "wss://r4q.example/trunk/v1",
      H2A_REMOTE_ENROLMENT_REF: "r4q-enrolment"
    },
    streams: {
      stdout: { write: (chunk) => void out.push(String(chunk)) },
      stderr: { write: (chunk) => void err.push(String(chunk)) },
      cwd: () => base
    },
    read: () => `${out.join("")}${err.join("")}`,
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

test("B.1 the production `h2a remote up` supplies the trunk client and the catalogue, and names only the contract as missing", async () => {
  const fx = fixture();
  try {
    const code = await asTerminal(() =>
      runCli(["remote", "up", "--root", fx.root, "--confirm", "up"], fx.streams, {
        env: fx.env
      })
    );
    const message = fx.read();
    // The terminal gate is behind us: what answers now is the runner.
    assert.ok(
      !message.includes("typed confirmation"),
      `the CLI must reach the runner, not the gate; got: ${message}`
    );
    // The wiring as a whole is no longer what is missing: the transport and the
    // catalogue come from the modules that already produce them, so the refusal
    // names the static contract provider alone.
    assert.ok(
      !message.includes("trunk transport"),
      `the production path must supply the transport; got: ${message}`
    );
    assert.ok(
      !message.includes("catalogue source") && !message.includes("catalogue projector"),
      `the production path must supply the catalogue; got: ${message}`
    );
    assert.match(message, /static contract provider/, `got: ${message}`);
    assert.equal(code, 1, `a refusal exits 1; got ${code} for: ${message}`);
  } finally {
    fx.dispose();
  }
});
