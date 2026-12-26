// LH-02 verb skeleton and the terminal gate (updated in LH-06 for private
// XDG_CONFIG_HOME confinement and required <session> targets on off/on).
// Every case runs under a temporary store root and config dir derived from
// TMPDIR; no live state and no network.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runCli } from "../dist/index.js";
import {
  runRemoteControlVerb,
  runRemoteControlVerbAsync,
  nativeCatalogueSid,
  setShareOptIn,
  enableRemoteControlServing,
  REMOTE_CONTROL_VERBS
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// `off` and `on` are async-only: the sync entry point answers
// `async-required`, because both verbs must await (a native inventory read for
// `on`, a local cleanup acknowledgement for `off`). Both also address a
// canonical catalogue sid rather than a free-form name.
const SESS = nativeCatalogueSid("lh02-sess-1");

async function runVerb(verb, options) {
  return verb === "off" || verb === "on"
    ? runRemoteControlVerbAsync(verb, options)
    : runRemoteControlVerb(verb, options);
}

function makeRoot() {
  const base = mkdtempSync(join(process.env.TMPDIR, "lh02-"));
  const root = join(base, "store");
  const config = join(base, "config");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const prevXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  const ENABLED = { H2A_REMOTE_CONTROL: "1", XDG_CONFIG_HOME: config };
  const DISABLED = { H2A_REMOTE_CONTROL: "0", XDG_CONFIG_HOME: config };
  return { base, root, config, prevXdgConfigHome, ENABLED, DISABLED };
}

function cleanup(dirs) {
  if (dirs.prevXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = dirs.prevXdgConfigHome;
  rmSync(dirs.base, { recursive: true, force: true });
}

function captureStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: { write: (c) => void (stdout += c) },
      stderr: { write: (c) => void (stderr += c) },
      cwd: () => process.cwd()
    },
    out: () => stdout,
    err: () => stderr
  };
}

test("every new verb parses and reaches its service behind the flag", async () => {
  const dirs = makeRoot();
  try {
    assert.deepEqual([...REMOTE_CONTROL_VERBS], ["up", "down", "status", "off", "on", "kill", "reactivate", "revoke"]);
    // `off` clears an opt-in the store must already hold, so the session is
    // shared first; the verb then reaches its service and reports the removal.
    assert.equal(
      setShareOptIn({ sid: SESS, hostGeneration: "gen-1", incarnation: "inc-1", env: dirs.ENABLED }).ok,
      true
    );
    // `on` verifies the native session before sharing it, and refuses outright
    // when a revocation left the runner latched closed. Both preconditions are
    // supplied here rather than skipped, so the verb really reaches its service.
    enableRemoteControlServing(dirs.root);
    const nativeId = "lh02-sess-1";
    const inventory = {
      complete: true,
      sessions: [
        {
          id: nativeId,
          generation: "gen-1",
          incarnation: "inc-1",
          status: "running",
          socketPath: join(dirs.base, "native.sock")
        }
      ]
    };
    // Share and unshare before stopping the runner. Down latches serving closed
    // even if there was no runner to acknowledge the stop.
    const order = ["up", "status", "on", "off", "down", "kill", "reactivate", "revoke"];
    assert.deepEqual([...order].sort(), [...REMOTE_CONTROL_VERBS].sort(), "every declared verb is exercised");
    for (const verb of order) {
      const result = await runVerb(verb, {
        root: dirs.root,
        env: dirs.ENABLED,
        isInteractive: true,
        confirm: verb,
        ackTimeoutMs: 50,
        readNativeInventory: async () => inventory,
        ...(verb === "off" || verb === "on" ? { session: SESS } : {})
      });
      assert.equal(result.ok, true, `${verb} should succeed behind flag, got ${JSON.stringify(result)}`);
      if (verb === "down") {
        const stopped = await runVerb("on", {
          root: dirs.root, env: dirs.ENABLED, isInteractive: true, confirm: "on", session: SESS,
          readNativeInventory: async () => assert.fail("stopped Remote must refuse before reading inventory")
        });
        assert.equal(stopped.reason, "serving-disabled");
      }
    }
    // Verify private XDG confinement for the share store written by off/on
    const allowPath = join(dirs.config, "sentropic", "h2a", "remote-control", "share-allowlist.json");
    assert.equal(existsSync(allowPath), true, "the share store must live inside private XDG_CONFIG_HOME");
    // Explicit configDir takes priority over XDG_CONFIG_HOME
    const privateConfigDir = join(dirs.base, "explicit-cfg");
    mkdirSync(privateConfigDir, { recursive: true, mode: 0o700 });
    const explicitSid = nativeCatalogueSid("lh02-explicit-sess");
    assert.equal(
      setShareOptIn({
        sid: explicitSid,
        hostGeneration: "gen-1",
        incarnation: "inc-1",
        configDir: privateConfigDir,
        env: dirs.ENABLED
      }).ok,
      true
    );
    const explicitRes = await runRemoteControlVerbAsync("off", {
      root: dirs.root,
      configDir: privateConfigDir,
      env: dirs.ENABLED,
      isInteractive: false,
      session: explicitSid,
      ackTimeoutMs: 50
    });
    assert.equal(explicitRes.ok, true);
    assert.equal(existsSync(join(privateConfigDir, "remote-control", "share-allowlist.json")), true);
  } finally {
    cleanup(dirs);
  }
});

test("flag off means no new verb starts and every verb refuses", async () => {
  const dirs = makeRoot();
  try {
    for (const verb of REMOTE_CONTROL_VERBS) {
      const result = runRemoteControlVerb(verb, {
        root: dirs.root,
        env: dirs.DISABLED,
        isInteractive: true,
        confirm: verb,
        ...(verb === "off" || verb === "on" ? { session: "lh02-sess-1" } : {})
      });
      assert.equal(result.ok, false, `${verb} must refuse while disabled`);
      assert.match(result.message, /site-side (?:passkey )?approval/, `${verb} refusal must name the site approval`);
    }
    // through the CLI too, a new verb never runs with the flag off
    //
    // `down`, `status` and `kill` report through the machine-readable envelope
    // on stdout: they combine the durable store with the live runner, so the
    // merged JSON is the answer and the exit code carries the refusal. Every
    // other verb refuses in prose on stderr.
    const JSON_VERBS = new Set(["down", "status", "kill"]);
    for (const verb of REMOTE_CONTROL_VERBS) {
      const { streams, out, err } = captureStreams();
      // The flag is passed as an explicit `env`, not by mutating `process.env`:
      // the CLI reads `options.env`, and the async verbs write their refusal to
      // the stream after the mutation would already have been rolled back.
      const env = { ...dirs.DISABLED };
      const rc = await runCli(["remote", verb, "--root", dirs.root], streams, { env });
      assert.equal(rc, 1, `${verb} via CLI must refuse while disabled`);
      if (JSON_VERBS.has(verb)) {
        const parsed = JSON.parse(out());
        assert.equal(parsed.ok, false, `${verb} must report ok:false while disabled`);
        assert.equal(parsed.reason, "remote-control-disabled", `${verb} must name the disabled reason`);
        assert.match(parsed.message, /remote control is disabled/);
      } else {
        assert.match(err(), /remote control is disabled/);
      }
    }
  } finally {
    cleanup(dirs);
  }
});

test("up, on and reactivate refuse without an interactive terminal or typed confirmation", async () => {
  const dirs = makeRoot();
  try {
    for (const verb of ["up", "on", "reactivate"]) {
      const sessionOpt = verb === "on" ? { session: "lh02-sess-1" } : {};
      // piped / non-tty caller
      const noTty = runRemoteControlVerb(verb, { root: dirs.root, env: dirs.ENABLED, isInteractive: false, confirm: verb, ...sessionOpt });
      assert.equal(noTty.ok, false, `${verb} must refuse without a terminal`);
      assert.match(noTty.message, /site-side approval/);
      // terminal but no typed confirmation
      const noConfirm = runRemoteControlVerb(verb, { root: dirs.root, env: dirs.ENABLED, isInteractive: true, ...sessionOpt });
      assert.equal(noConfirm.ok, false, `${verb} must refuse without typed confirmation`);
      assert.match(noConfirm.message, /site-side approval/);
      // terminal but wrong confirmation word
      const wrong = runRemoteControlVerb(verb, { root: dirs.root, env: dirs.ENABLED, isInteractive: true, confirm: "yes", ...sessionOpt });
      assert.equal(wrong.ok, false, `${verb} must refuse a wrong confirmation`);
    }
    // CLI in the test process (never interactive) refuses the gated verbs
    for (const verb of ["up", "on", "reactivate"]) {
      const { streams, err } = captureStreams();
      const save = process.env.H2A_REMOTE_CONTROL;
      process.env.H2A_REMOTE_CONTROL = "1";
      try {
        const rc = await runCli(["remote", verb, "--root", dirs.root], streams);
        assert.equal(rc, 1, `${verb} via CLI must refuse without a terminal`);
      } finally {
        if (save !== undefined) process.env.H2A_REMOTE_CONTROL = save;
        else delete process.env.H2A_REMOTE_CONTROL;
      }
      assert.match(err(), /site-side approval/);
    }
  } finally {
    cleanup(dirs);
  }
});

test("down, status and off run without a terminal", async () => {
  const dirs = makeRoot();
  try {
    // `off` revokes an opt-in, so one is recorded first; the point of the case
    // is that none of the three verbs consults a terminal, not that `off` can
    // revoke a share nobody holds.
    assert.equal(
      setShareOptIn({ sid: SESS, hostGeneration: "gen-1", incarnation: "inc-1", env: dirs.ENABLED }).ok,
      true
    );
    for (const verb of ["down", "status", "off"]) {
      const result = await runVerb(verb, {
        root: dirs.root,
        env: dirs.ENABLED,
        isInteractive: false,
        ackTimeoutMs: 50,
        ...(verb === "off" ? { session: SESS } : {})
      });
      assert.equal(result.ok, true, `${verb} must run without a terminal, got ${JSON.stringify(result)}`);
    }
  } finally {
    cleanup(dirs);
  }
});

test("kill runs without a terminal and sets the local flag in the temporary root", () => {
  const dirs = makeRoot();
  try {
    const result = runRemoteControlVerb("kill", { root: dirs.root, env: dirs.ENABLED, isInteractive: false });
    assert.equal(result.ok, true);
    const flagFile = result.killFlagFile;
    assert.equal(typeof flagFile, "string");
    assert.equal(existsSync(flagFile), true, "kill flag file must exist");
    assert.match(flagFile, /^.*remote-control\/kill$/);
    const st = statSync(flagFile);
    assert.equal(st.mode & 0o777, 0o600);
    // status now reports the flag
    const status = runRemoteControlVerb("status", { root: dirs.root, env: dirs.ENABLED, isInteractive: false });
    assert.equal(status.ok, true);
    assert.equal(status.kill, true);
    // the flag content carries no secret material
    const raw = readFileSync(flagFile, "utf8");
    assert.equal(/(token|cookie|bearer|password)/i.test(raw), false);
  } finally {
    cleanup(dirs);
  }
});

test("an unknown sub-verb lists the full group", async () => {
  const dirs = makeRoot();
  try {
    const { streams, err } = captureStreams();
    const rc = await runCli(["remote", "bogus", "--root", dirs.root], streams);
    assert.equal(rc, 1);
    for (const name of ["serve", "send", "mirror-serve", "mirror", ...REMOTE_CONTROL_VERBS]) {
      assert.match(err(), new RegExp(name), `unknown-sub message must list ${name}`);
    }
  } finally {
    cleanup(dirs);
  }
});

test("the four existing remote verbs keep byte-identical behaviour", async () => {
  const dirs = makeRoot();
  try {
    for (const sub of ["serve", "send"]) {
      const { streams, err } = captureStreams();
      const rc = await runCli(["remote", sub, "--root", dirs.root], streams);
      assert.equal(rc, 1);
      assert.equal(err(), `h2a remote ${sub}: async verb — run via the h2a binary, not the synchronous API.\n`);
    }
    for (const sub of ["mirror-serve", "mirror"]) {
      const { streams, err } = captureStreams();
      const rc = await runCli(["remote", sub, "--root", dirs.root], streams);
      assert.equal(rc, 1);
      assert.equal(err(), "h2a remote: subcommand required (serve, send).\n");
    }
    // no sub at all
    const { streams, err } = captureStreams();
    const rc = await runCli(["remote"], streams);
    assert.equal(rc, 1);
    assert.equal(err(), "h2a remote: subcommand required (serve, send).\n");
  } finally {
    cleanup(dirs);
  }
});

test("help omits new verbs with flag off and lists each once with H2A_REMOTE_CONTROL=1", async () => {
  const dirs = makeRoot();
  try {
    const off = captureStreams();
    assert.equal(await runCli(["--help"], off.streams, { env: dirs.DISABLED }), 0);
    const offText = off.out();
    for (const verb of REMOTE_CONTROL_VERBS) {
      assert.equal(
        offText.includes(`h2a remote ${verb}`),
        false,
        `help with flag off must omit h2a remote ${verb}`
      );
    }
    for (const sub of ["serve", "send", "mirror-serve", "mirror"]) {
      const re = new RegExp(`h2a remote ${sub}(?![\\w-])`, "g");
      const count = [...offText.matchAll(re)].length;
      assert.equal(count, 1, `help with flag off must list h2a remote ${sub} exactly once, found ${count}`);
    }

    const on = captureStreams();
    assert.equal(await runCli(["--help"], on.streams, { env: dirs.ENABLED }), 0);
    const text = on.out();
    for (const verb of REMOTE_CONTROL_VERBS) {
      const needle = `h2a remote ${verb}`;
      const count = text.split(needle).length - 1;
      assert.equal(count, 1, `help with flag on must list ${needle} exactly once, found ${count}`);
    }
    assert.equal(text.includes("h2a remote off <session>"), true);
    assert.equal(text.includes("h2a remote on <session> --confirm on"), true);
    for (const sub of ["serve", "send", "mirror-serve", "mirror"]) {
      const re = new RegExp(`h2a remote ${sub}(?![\\w-])`, "g");
      const count = [...text.matchAll(re)].length;
      assert.equal(count, 1, `help with flag on must still list h2a remote ${sub} exactly once, found ${count}`);
    }
  } finally {
    cleanup(dirs);
  }
});
