/**
 * D3 (REVIEW-rc18port): a bridge lock pinned by a published h2a must
 * auto-upgrade through the installed thin host, whose digest tables are
 * injected into cluster-mesh at startup (registerShippedEntryDigests)
 * instead of compiled into it. Two sequential upgrades are exercised
 * through the real serve path, each on both lock resolutions:
 *
 *   1. a lock provisioned from the published 0.98.13-rc.17 descriptors
 *      (tag v0.98.13-rc.17, digests 49cde7a9… / 39c2cd72…), then
 *   2. a lock provisioned from the 0.98.13-rc.18 descriptors
 *      (digests 5d2a375b… / fca0e452…).
 *
 * The first test serves with an explicit --lock (the
 * PRIOR_SHIPPED_ENTRY_DIGESTS auto-upgrade branch of `cli-registry.ts`).
 * The second (C5) serves exactly as the Claude plugin does — no --lock,
 * so the per-host/profile default plugin lock resolves and
 * `refreshUpgradedPluginLock` heals it — against a plugin cache with no
 * cached registry/entries.v1.json, so only the injected prior table
 * can prove the published digests.
 *
 * The fixture files hold the exact first entries of those releases'
 * registry/entries.v1.json, so provisionBridgeLock pins the exact
 * published digests.
 *
 * E4: this file runs at any installed version and never skips. For each
 * lock, the installed (this package's) version selects the expectation:
 *   - lock older than installed: the upgrade is expected (repin + journal);
 *   - lock equal to installed: no upgrade, lock bytes unchanged;
 *   - lock newer than installed: refusal, lock bytes unchanged.
 * The rc.18 upgrade is therefore proved only once the thin release is
 * newer than rc.18 (the bump also re-adds the rc.18 prior rows from the
 * published tag, C3); each test prints the expectation it applied.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  defaultPluginBridgeLockPath,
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

// E4: the installed version selects the expectation; nothing is skipped.
function expectedOutcome(installed, lockVersion) {
  if (isStrictlyNewerSemver(installed, lockVersion)) return "upgrade";
  if (isStrictlyNewerSemver(lockVersion, installed)) return "refusal";
  assert.equal(installed, lockVersion, `cannot order installed ${installed} against lock ${lockVersion}`);
  return "no-upgrade";
}

/**
 * Serve one provisioned published lock and check the outcome its version
 * calls for. `serveArgs` is the only difference between the two lock
 * resolutions (explicit --lock, Claude plugin default lock).
 */
async function checkPublishedLock(t, { published, installed, lockPath, serveArgs, cwd }) {
  const expected = expectedOutcome(installed, published.version);
  t.diagnostic(`lock ${published.version}, installed ${installed}: expected ${expected}`);

  const bytesBefore = readFileSync(lockPath);
  const before = JSON.parse(bytesBefore.toString("utf8"));
  for (const [id, digest] of Object.entries(published.digests)) {
    assert.equal(before.entries[id].digest, digest, `${id} lock must pin the published ${published.version} digest`);
  }
  // At the same version the digests are normally the published ones. They
  // differ only while this checkout carries unreleased descriptor changes
  // without a version bump: still no upgrade, and serve must refuse.
  const current = Object.entries(published.digests)
    .every(([id, digest]) => CURRENT_SHIPPED_ENTRY_DIGESTS.get(id)?.digest === digest);
  if (expected !== "no-upgrade") assert.equal(current, false, "two versions must not share both descriptor digests");
  if (!current) {
    assert.throws(() => readBridgeLock(lockPath), /integrity_mismatch/, "a lock with other digests must refuse before any heal");
  }

  const io = makeStreams(cwd);
  let delegated = 0;
  const code = await cmdRegistryBridge(serveArgs, io, { delegateServe: async () => { delegated++; return 0; } });
  const { stdout, stderr } = io.text();

  if (expected !== "upgrade") {
    assert.deepEqual(readFileSync(lockPath), bytesBefore, `${published.version} lock must stay intact at installed ${installed}`);
    assert.equal(existsSync(bridgeLockJournalPath(lockPath)), false, "no rotation may be journaled without an upgrade");
    if (current) {
      assert.equal(code, 0, `serve must accept its own ${published.version} lock: ${stderr}\n${stdout}`);
      assert.equal(delegated, 1);
    } else {
      assert.equal(code, 2, `serve must refuse the ${published.version} lock: ${stderr}\n${stdout}`);
      assert.equal(delegated, 0, "a refused lock must never reach the delegated serve");
      assert.match(stderr, /integrity_mismatch/);
      assert.match(JSON.parse(stdout).error.message, /^integrity_mismatch: /);
    }
    return;
  }

  assert.equal(code, 0, `serve --auto-upgrade must repin the ${published.version} lock: ${stderr}\n${stdout}`);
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

const SHIM_SCRIPT = fileURLToPath(new URL("../scripts/h2a-bridge-shim.mjs", import.meta.url));

// Claude plugin cache at `version`, mirroring registry-bridge-upgrade-heal:
// declaration + installed_plugins.json, but deliberately NO
// registry/entries.v1.json anywhere under the plugin dir (C5).
function writeClaudeCache(home, version) {
  const claudeRoot = join(home, ".claude");
  const pluginDir = join(claudeRoot, "plugins", "cache", "sentropic", "h2a", version);
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(pluginDir, "scripts"), { recursive: true });
  writeFileSync(join(pluginDir, "scripts", "h2a-bridge-shim.mjs"), readFileSync(SHIM_SCRIPT, "utf8"), { mode: 0o755 });
  const args = ["${CLAUDE_PLUGIN_ROOT}/scripts/h2a-bridge-shim.mjs", "registry-bridge", "serve", "--host", "claude", "--profile", "default", "--wake", "auto", "--auto-open", "--auto-upgrade"];
  writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "h2a", version, mcpServers: "./.claude-plugin/registry.mcp.json" }, null, 2));
  writeFileSync(join(pluginDir, ".claude-plugin", "registry.mcp.json"), JSON.stringify({ mcpServers: { h2a: { command: "node", args } } }, null, 2));
  const installedPath = join(claudeRoot, "plugins", "installed_plugins.json");
  mkdirSync(dirname(installedPath), { recursive: true });
  writeFileSync(installedPath, JSON.stringify({ version: 2, plugins: { "h2a@sentropic": [{ scope: "user", installPath: pluginDir, version }] } }, null, 2));
  return pluginDir;
}

test("D3/E4: rc.17 lock, then rc.18 lock, upgrade only when older than the installed thin host (explicit --lock)", async (t) => {
  const installed = currentCliVersion();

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

        await checkPublishedLock(t, {
          published, installed, lockPath, cwd: iso.root,
          serveArgs: [
            "serve", "--host", "claude", "--profile", "default",
            "--wake", "auto", "--auto-open",
            "--lock", lockPath, "--auto-upgrade",
            "--instance", `claude:d3-${published.version}`,
            "--root", iso.root, "--runtime-base", iso.xdgRuntime
          ]
        });
      }
    }
  );
});

test("D3/C5/E4: rc.17 lock, then rc.18 lock, upgrade only when older, through the Claude plugin default lock (no --lock)", async (t) => {
  const installed = currentCliVersion();

  const iso = makeIsoLab("h2a-d3-plugin-upgrade-");
  t.after(() => rmSync(iso.dir, { recursive: true, force: true }));

  // Clean Claude host config + plugin cache at the installed version.
  // No cached entries.v1.json: the heal cannot be proved by the plugin
  // cache, only by the injected PRIOR_SHIPPED_ENTRY_DIGESTS (C5).
  writeFileSync(join(iso.home, ".claude.json"), JSON.stringify({ mcpServers: {} }, null, 2));
  const pluginDir = writeClaudeCache(iso.home, installed);
  assert.equal(
    existsSync(join(pluginDir, "registry", "entries.v1.json")),
    false,
    "fixture plugin cache must carry no entries.v1.json (C5)"
  );

  await withEnv(
    {
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime,
      H2A_ROOT: iso.root,
      H2A_MCP_CENTRAL: "0",
      // The default lock runs in shared-central mode: without this, serve
      // refuses with central_unavailable after the lock step. The lock is
      // still read, refused or rotated first.
      H2A_BRIDGE_DIRECT_STDIO: "1",
      CLAUDE_CONFIG_DIR: undefined,
      CLAUDE_PLUGIN_ROOT: undefined,
      CODEX_HOME: undefined
    },
    async () => {
      // The lock the Claude plugin actually uses: resolved by the serve
      // path itself when no --lock is declared (defaulted branch).
      const lockPath = defaultPluginBridgeLockPath("claude", "default");
      for (const published of PUBLISHED) {
        const { h2aEntry, trackEntry } = publishedEntries(published.fixture);
        // provisionBridgeLock never overwrites: start each published
        // case from an absent default lock and an empty journal.
        rmSync(lockPath, { force: true });
        rmSync(bridgeLockJournalPath(lockPath), { force: true });
        provisionBridgeLock({
          lockPath,
          host: "claude",
          profile: "default",
          h2aEntry: structuredClone(h2aEntry),
          trackEntry: structuredClone(trackEntry)
        });

        // Exact plugin serve shape: no --lock, --auto-upgrade set.
        await checkPublishedLock(t, {
          published, installed, lockPath, cwd: iso.root,
          serveArgs: [
            "serve", "--host", "claude", "--profile", "default",
            "--wake", "auto", "--auto-open", "--auto-upgrade",
            "--root", iso.root, "--runtime-base", iso.xdgRuntime
          ]
        });
      }
    }
  );
});
