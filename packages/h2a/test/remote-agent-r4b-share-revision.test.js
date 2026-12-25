import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createCatalogueProjector,
  clearShareOptIn,
  nativeCatalogueSid,
  readShareAllowlist,
  readShareOptIn,
  resolveShareAllowlistFilePath,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// R4-b (BRIEF r4 §5.3, §5.6, §10): every successful opt-in mints a fresh
// 128-bit base64url `shareRevision`. The catalogue row carries it, the gate
// requires it, and a new revision invalidates the channels, leases and frames
// that were bound to the previous one. Nothing here reaches a real broker or a
// real workstation agent.

const GENERATION = "gen-r4b-1";
const INCARNATION = "inc-r4b-1";
const BASE64URL_128 = /^[A-Za-z0-9_-]{22}$/;

function makeFixture() {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4b-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  return { base, root, configHome, configDir, env, options: { root, configDir, env } };
}

function inventoryOf() {
  return {
    complete: true,
    sessions: [
      {
        id: "h2a-r4b-session",
        generation: GENERATION,
        incarnation: INCARNATION,
        status: "running",
        socketPath: "/nonexistent/r4b.sock"
      }
    ]
  };
}

function projectorFor(fx) {
  return createCatalogueProjector({
    ...fx.options,
    readNativeInventory: async () => inventoryOf(),
    readPresences: () => []
  });
}

// The busy-wait avoids a 2 s poll interval in the suite; the projection is
// built by the first poll cycle, which resolves on its own microtask.
async function settleProjection(projector) {
  projector.startWatch(() => {});
  for (let i = 0; i < 100; i += 1) {
    if (projector.getProjection() !== null) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the catalogue projection never settled");
}

test("R4-b store: every opt-in mints a fresh 128-bit base64url shareRevision", () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4b-session");
    const first = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.match(first.entry.shareRevision, BASE64URL_128);

    // Re-opting the SAME triple is still a new share: off/on cannot reuse one.
    const second = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.match(second.entry.shareRevision, BASE64URL_128);
    assert.notEqual(
      second.entry.shareRevision,
      first.entry.shareRevision,
      "off/on of an unchanged incarnation must mint a fresh revision"
    );

    // The revision is durable, not recomputed on read.
    const persisted = readShareAllowlist(fx.options);
    assert.equal(persisted.ok, true);
    assert.equal(persisted.file.entries[0].shareRevision, second.entry.shareRevision);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-b store: an entry without a well-formed shareRevision fails closed", () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4b-session");
    assert.equal(
      setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options }).ok,
      true
    );
    const file = resolveShareAllowlistFilePath(fx.options);
    const parsed = JSON.parse(readFileSync(file, "utf8"));

    // A truncated revision is not a revision: the whole store refuses, and no
    // effect is authorized on the strength of a half-written entry.
    parsed.entries[0].shareRevision = "short";
    writeFileSync(file, `${JSON.stringify(parsed)}\n`, "utf8");
    assert.equal(readShareOptIn({ ...fx.options, sid }), undefined);
    assert.equal(projectorFor(fx).withShareAllowed(sid, () => {
      throw new Error("a corrupt store must never reach the native effect");
    }).allowed, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-b gate: the catalogue row publishes the exact current shareRevision", async () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4b-session");
    writeCatalogueIdsIndex([sid], fx.options);
    const projector = projectorFor(fx);
    const opted = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(opted.ok, true, JSON.stringify(opted));
    await settleProjection(projector);

    const projection = projector.getProjection();
    const row = (projection?.rows ?? []).find((r) => r.sessionId === sid);
    assert.ok(row, "the opted-in session appears in the projection");
    assert.equal(row.generation, GENERATION);
    assert.equal(row.incarnation, INCARNATION);
    assert.equal(row.shareRevision, opted.entry.shareRevision);
    projector.stopWatch();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-b gate: a new shareRevision invalidates frames bound to the old one", async () => {
  const fx = makeFixture();
  let projector;
  try {
    const sid = nativeCatalogueSid("h2a-r4b-session");
    writeCatalogueIdsIndex([sid], fx.options);
    projector = projectorFor(fx);
    // The gate only knows sessions the inventory has named.
    await settleProjection(projector);
    const first = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(first.ok, true);
    assert.deepEqual(projector.withShareAllowed(sid, () => {}), { allowed: true });

    // Same sid, same generation, same incarnation -- only the revision moved.
    const second = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(second.ok, true);
    assert.notEqual(second.entry.shareRevision, first.entry.shareRevision);

    let effect = 0;
    const stale = projector.withShareAllowed(sid, () => {
      effect += 1;
    });
    assert.deepEqual(stale, { allowed: true });
    assert.equal(effect, 1, "the current revision still opens the gate");

    // A frame that names the superseded revision is refused and never runs.
    const oldFrame = projector.withShareAllowed(sid, () => {
      effect += 1;
    }, { shareRevision: first.entry.shareRevision });
    assert.equal(oldFrame.allowed, false);
    assert.equal(oldFrame.reason, "stale-share-revision");
    assert.equal(effect, 1, "a frame bound to an old revision never reaches the PTY");

    // The current revision, named explicitly, is accepted.
    assert.deepEqual(
      projector.withShareAllowed(sid, () => {}, { shareRevision: second.entry.shareRevision }),
      { allowed: true }
    );
  } finally {
    projector?.stopWatch();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-b gate: revoking the entry retires the revision it published", async () => {
  const fx = makeFixture();
  try {
    const sid = nativeCatalogueSid("h2a-r4b-session");
    writeCatalogueIdsIndex([sid], fx.options);
    const projector = projectorFor(fx);
    const opted = setShareOptIn({ sid, hostGeneration: GENERATION, incarnation: INCARNATION, ...fx.options });
    assert.equal(opted.ok, true);
    await settleProjection(projector);
    assert.equal(projector.getProjection()?.rows.some((r) => r.sessionId === sid), true);

    const cleared = clearShareOptIn(sid, fx.options);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, true, "the removed entry names the revision it retires");

    let effect = 0;
    const afterOff = projector.withShareAllowed(sid, () => {
      effect += 1;
    }, { shareRevision: opted.entry.shareRevision });
    assert.equal(afterOff.allowed, false);
    assert.equal(effect, 0, "no native effect survives the deny transition");
    projector.stopWatch();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});
