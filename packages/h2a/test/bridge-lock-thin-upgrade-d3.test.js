/**
 * D3 (REVIEW-rc18port): a bridge lock pinned by a published h2a must
 * auto-upgrade through the installed thin host, whose digest tables are
 * injected into cluster-mesh at startup (registerShippedEntryDigests)
 * instead of compiled into it. Two sequential upgrades are exercised
 * through the real serve path with an explicit --lock (the
 * PRIOR_SHIPPED_ENTRY_DIGESTS auto-upgrade branch):
 *
 *   1. a lock provisioned from the published 0.98.13-rc.17 descriptors
 *      (tag v0.98.13-rc.17, digests 49cde7a9… / 39c2cd72…), then
 *   2. a lock provisioned from the 0.98.13-rc.18 descriptors
 *      (origin/fix/session-open-pid — the rc.18 tag is not cut yet;
 *      digests 5d2a375b… / fca0e452…).
 *
 * The fixture files hold the exact first entries of those releases'
 * registry/entries.v1.json, so provisionBridgeLock pins the exact
 * published digests. Both cases require the installed (this package's)
 * version to be strictly newer than 0.98.13-rc.18: run after the thin
 * release bump, against a cluster-mesh build that carries the D3 seam.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Startup registration of every seam, including D3 (same composition
// root the real entrypoints import first).
import "../dist/cm-injections.js";
import {
  CURRENT_SHIPPED_ENTRY_DIGESTS,
  bridgeLockJournalPath,
  isStrictlyNewerSemver,
  provisionBridgeLock,
  readBridgeLock
} from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { cmdRegistryBridge } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry";
import { currentCliVersion } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/upgrade/index";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

const PUBLISHED = [
  {
    version: "0.98.13-rc.17",
    fixture: "registry-entries-0.98.13-rc.17.json",
    digests: {
      "sentropic.h2a": "49cde7a98f9ea9bfc58cc1c9cbd8629428f69887672d02ddf559b75763445ef1",
      "sentropic.track": "39c2cd72f2021b0e3fb01e54d1b617f80fb7c2410c297a5acc4d948c9840621b"
    }
  },
  {
    version: "0.98.13-rc.18",
    fixture: "registry-entries-0.98.13-rc.18.json",
    digests: {
      "sentropic.h2a": "5d2a375bb6b57d21d9eda3fb3320f24821c69b7dc53a920e217b9a52171efa2b",
      "sentropic.track": "fca0e452732085a2e5c1aab331c86f14811138a599eec7ad3b945d7d226113be"
    }
  }
];

function tempBase() {
  const localTmp = join(REPO_ROOT, ".tmp");
  return existsSync(localTmp) ? localTmp : tmpdir();
}

function makeIsoLab(prefix = "h2a-d3-upgrade-") {
  const dir = mkdtempSync(join(tempBase(), prefix));
  const home = join(dir, "home");
  const xdgConfig = join(dir, "config");
  const xdgRuntime = join(dir, "run");
  const root = join(dir, "store");
  for (const p of [home, xdgConfig, xdgRuntime, root]) mkdirSync(p, { recursive: true, mode: 0o700 });
  return { dir, home, xdgConfig, xdgRuntime, root };
}

function makeStreams(cwd = REPO_ROOT) {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write: (s) => { stdout += s; return true; } },
    stderr: { write: (s) => { stderr += s; return true; } },
    cwd: () => cwd,
    text: () => ({ stdout, stderr })
  };
}

async function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function publishedEntries(fixture) {
  const parsed = JSON.parse(readFileSync(join(HERE, "fixtures", fixture), "utf8"));
  const byId = new Map(parsed.entries.map((entry) => [entry.id, entry]));
  return { h2aEntry: byId.get("sentropic.h2a"), trackEntry: byId.get("sentropic.track") };
}

test("D3: rc.17 lock, then rc.18 lock, auto-upgrade through the installed thin host", async (t) => {
  const installed = currentCliVersion();
  if (!isStrictlyNewerSemver(installed, "0.98.13-rc.18")) {
    t.skip(`installed version ${installed} is not newer than 0.98.13-rc.18; run after the thin release bump`);
    return;
  }

  const iso = makeIsoLab();
  t.after(() => rmSync(iso.dir, { recursive: true, force: true }));

  await withEnv(
    {
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime,
      H2A_ROOT: iso.root,
      H2A_MCP_CENTRAL: "0"
    },
    async () => {
      for (const published of PUBLISHED) {
        const { h2aEntry, trackEntry } = publishedEntries(published.fixture);
        const lockPath = join(iso.dir, `bridge-${published.version}.lock.json`);
        provisionBridgeLock({
          lockPath,
          host: "claude",
          profile: "default",
          h2aEntry: structuredClone(h2aEntry),
          trackEntry: structuredClone(trackEntry)
        });

        const before = JSON.parse(readFileSync(lockPath, "utf8"));
        for (const [id, digest] of Object.entries(published.digests)) {
          assert.equal(before.entries[id].digest, digest, `${id} lock must pin the published ${published.version} digest`);
        }
        assert.throws(
          () => readBridgeLock(lockPath),
          /integrity_mismatch/,
          "stale lock must refuse before the upgrade heal"
        );

        const io = makeStreams(iso.root);
        let delegated = 0;
        const code = await cmdRegistryBridge(
          [
            "serve", "--host", "claude", "--profile", "default",
            "--wake", "auto", "--auto-open",
            "--lock", lockPath, "--auto-upgrade",
            "--instance", `claude:d3-${published.version}`,
            "--root", iso.root, "--runtime-base", iso.xdgRuntime
          ],
          io,
          { delegateServe: async () => { delegated++; return 0; } }
        );
        assert.equal(code, 0, `serve --auto-upgrade must repin the ${published.version} lock: ${io.text().stderr}\n${io.text().stdout}`);
        assert.equal(delegated, 1, "healed lock must reach the delegated serve exactly once");

        const after = readBridgeLock(lockPath);
        for (const id of Object.keys(published.digests)) {
          assert.equal(
            after.entries[id].digest,
            CURRENT_SHIPPED_ENTRY_DIGESTS.get(id)?.digest,
            `${id} must repin to the injected current digest`
          );
        }

        const journal = readFileSync(bridgeLockJournalPath(lockPath), "utf8").trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(journal.length, 1);
        assert.equal(journal[0].entries.length, 2);
        assert.ok(journal[0].entries.every((e) => e.priorVersion === published.version && e.newVersion === installed));
        assert.ok(journal[0].entries.every((e) => e.priorDigest === published.digests[e.id]));
      }
    }
  );
});
