import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  readRemoteRunnerRecord,
  remoteRunnerRecordPath,
  remoteRunnerSocketPath
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { resolveNodeKeyDir } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/keyring";

// REVUE DELTA PR #691, tour 3, D1. The control socket is the channel every
// later verb (`down`, `kill`, `off`, `status`) uses to reach a detached worker,
// so ITS ADDRESS must not depend on which process computed it.
//
// The defect this suite pins: `remoteRunnerSocketPath` hashed the config dir
// with a 32-bit FNV-1a digest, while the config dir itself was resolved from
// `options.env ?? process.env`. Two callers that pass the SAME `configDir` but
// arrive with different environments therefore agreed on the record path and
// disagreed on the socket path -- and a caller that passes `{ env }` with no
// `configDir` was answered from the HOST process env, which is the one
// environment the caller explicitly did not hand over.
//
// Everything here is at the path-computation boundary: no worker, no socket
// bound, no file created beyond the fixture.

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4z-"));
  // The socket lives under a runtime ROOT, the way the machine has one, and
  // `sun_path` is 108 bytes: a base inside a worktree spends most of that
  // budget before the product adds anything. `$XDG_RUNTIME_DIR` when it is
  // short enough, `/dev/shm` otherwise -- never `/tmp`.
  const roots = [process.env.XDG_RUNTIME_DIR, "/dev/shm"].filter(
    (candidate) => typeof candidate === "string" && candidate.startsWith("/") && candidate.length <= 30
  );
  let runtimeA;
  let runtimeB;
  for (const root of roots) {
    const a = join(root, `h2a-r4z-a-${process.pid}-${Date.now().toString(36)}`);
    const b = join(root, `h2a-r4z-b-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(a, { recursive: true, mode: 0o700 });
      mkdirSync(b, { recursive: true, mode: 0o700 });
      runtimeA = a;
      runtimeB = b;
      break;
    } catch {
      // not creatable from here; try the next candidate
    }
  }
  assert.ok(runtimeA !== undefined && runtimeB !== undefined, "Supply a writable short runtime root");
  const configHomeA = join(base, "config-a");
  const configHomeB = join(base, "config-b");
  for (const dir of [runtimeA, runtimeB, configHomeA, configHomeB]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const configDir = join(configHomeA, "sentropic", "h2a");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const envA = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home-a"),
    XDG_RUNTIME_DIR: runtimeA,
    XDG_CONFIG_HOME: configHomeA
  };
  const envB = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home-b"),
    XDG_RUNTIME_DIR: runtimeB,
    XDG_CONFIG_HOME: configHomeB
  };
  return {
    base,
    configDir,
    runtimeA,
    runtimeB,
    envA,
    envB,
    dispose: () => {
      rmSync(base, { recursive: true, force: true });
      rmSync(runtimeA, { recursive: true, force: true });
      rmSync(runtimeB, { recursive: true, force: true });
    }
  };
}

test("r4z D1: the socket path depends on the config dir alone, not on the caller's env", () => {
  const fx = fixture();
  try {
    // Same config dir, two environments that disagree on BOTH HOME and
    // XDG_RUNTIME_DIR. The runtime root is the caller's -- that is what lets two
    // lanes share `/run/user/<uid>` -- but the HASHED DIRECTORY inside it must
    // not move: it was the half that read the env, and a `down` in another
    // terminal computed a path the worker had never bound.
    const fromA = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envA });
    const fromB = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envB });
    const leafA = fromA.split("/").slice(-2).join("/");
    const leafB = fromB.split("/").slice(-2).join("/");
    assert.equal(
      leafB,
      leafA,
      `the hashed directory must be env-independent; got ${fromA} and ${fromB}`
    );

    // A path derived from the env is a path that changes when the env does, so
    // the runtime root stays the caller's but nothing else may move.
    assert.ok(fromA.startsWith(`${fx.runtimeA}/`), `got: ${fromA}`);
    assert.ok(fromB.startsWith(`${fx.runtimeB}/`), `got: ${fromB}`);

    // The digest is a full sha256 prefix (16 hex chars), not a hand-collidable
    // 32-bit value: two config dirs one argument apart must differ.
    const other = remoteRunnerSocketPath({
      configDir: join(fx.configDir, "..", "h2a-b"),
      env: fx.envA
    });
    assert.notEqual(other, fromA, "two distinct config dirs must never share a socket");
    assert.match(fromA, /\/[0-9a-f]{16}\/runner\.sock$/, `got: ${fromA}`);
  } finally {
    fx.dispose();
  }
});

test("r4z D1: a caller that hands over an env owns the config dir too", () => {
  const fx = fixture();
  try {
    // `resolveNodeKeyDir` is the ONE resolution the keyring, the record and the
    // socket share, and it answers FROM THE ENV IT IS HANDED. Two envs that
    // disagree about XDG_CONFIG_HOME must therefore yield two config dirs -- the
    // old code answered both from `process.env`, which is how a lane's `up`
    // ended up addressing the host's store.
    assert.equal(
      resolveNodeKeyDir({ env: fx.envA }),
      join(fx.envA.XDG_CONFIG_HOME, "sentropic", "h2a")
    );
    assert.equal(
      resolveNodeKeyDir({ env: fx.envB }),
      join(fx.envB.XDG_CONFIG_HOME, "sentropic", "h2a")
    );
    assert.notEqual(resolveNodeKeyDir({ env: fx.envA }), resolveNodeKeyDir({ env: fx.envB }));

    // And when the caller resolves nothing, the address IS the one its env
    // names: the socket, the record and the keyring land on one directory.
    const fromEnv = remoteRunnerSocketPath({ env: fx.envA });
    const explicit = remoteRunnerSocketPath({
      configDir: resolveNodeKeyDir({ env: fx.envA }),
      env: fx.envA
    });
    assert.equal(fromEnv, explicit, "an env-derived address must be the explicit one");

    // The record must fail the same way as the socket it advertises, and a
    // record an env-only caller cannot address must not crash a verb: the answer
    // is "there is no control channel", which is `null`.
    assert.equal(
      remoteRunnerRecordPath({ env: fx.envA }),
      join(resolveNodeKeyDir({ env: fx.envA }), "remote-runner.json")
    );
    assert.equal(readRemoteRunnerRecord({ env: fx.envA }), null);

    // A partial env is honoured as given -- it is a declaration, not a reason to
    // consult the host -- and a config dir that does not exist yet still maps to
    // a socket, since two lanes must agree before anything is created.
    assert.equal(resolveNodeKeyDir({ env: { HOME: fx.envA.HOME } }), join(fx.envA.HOME, ".config", "sentropic", "h2a"));
    const missing = remoteRunnerSocketPath({
      configDir: join(fx.base, "config-b", "sentropic", "h2a"),
      env: fx.envA
    });
    assert.match(missing, /\/[0-9a-f]{16}\/runner\.sock$/);

    // The socket is what two lanes must agree on, and it is a function of the
    // config dir: whoever resolved it from the env hands it over unchanged, and
    // the answer must be the same as the one the config dir itself produces.
    assert.equal(
      remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envA }),
      remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envB }).replace(fx.runtimeB, fx.runtimeA)
    );
  } finally {
    fx.dispose();
  }
});

test("r4z D1: two lanes under one runtime root never share a socket", () => {
  const fx = fixture();
  try {
    // The lane shape: one XDG_RUNTIME_DIR (the machine's), two worktrees each
    // with its own config dir. Neither may answer for the other.
    const laneA = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envA });
    const laneB = remoteRunnerSocketPath({ configDir: join(fx.base, "config-b", "sentropic", "h2a"), env: fx.envA });
    assert.notEqual(laneA, laneB, "two lanes on one runtime root must not share a socket");
    assert.ok(laneA.startsWith(`${fx.runtimeA}/`) && laneB.startsWith(`${fx.runtimeA}/`));
    // And the leaf, which is the only part the product chooses, differs: a
    // shared leaf is a `down` refusing on somebody else's runner.
    assert.notEqual(laneA.split("/").at(-2), laneB.split("/").at(-2));
  } finally {
    fx.dispose();
  }
});

test("r4z D1: the socket path is a canonical digest of the config dir", () => {
  const fx = fixture();
  try {
    // What makes the digest deterministic ACROSS PROCESSES is that it is taken
    // from the canonical path: the same directory reached through `..` must be
    // the same socket, and a second process without our `env` -- which is what
    // `down` in another terminal is -- still finds it.
    const here = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.envA });
    const aliased = join(fx.base, "config-a", "..", "config-a", "sentropic", "h2a");
    assert.equal(
      remoteRunnerSocketPath({ configDir: aliased, env: fx.envA }),
      here,
      "a canonically equal config dir must map to the same socket"
    );
    // `sha256(canonical).slice(0, 16)` in hex -- nothing else is accepted,
    // because anything else is a digest two callers can disagree on.
    const digest = here.split("/").at(-2);
    assert.match(digest, /^[0-9a-f]{16}$/, `got: ${here}`);
  } finally {
    fx.dispose();
  }
});
