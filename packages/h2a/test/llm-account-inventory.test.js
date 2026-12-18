import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const runtime = join(repo, "packages/h2a-runtime/dist/index.js");
const preload = new URL("./fixtures/inventory-operator.mjs", import.meta.url).href;
const owner = "cli:CANARY", former = "cli:former-CANARY";
const providers = ["mistral-vibe", "mistral-vibe", "claude-code", "claude-code", "codex",
  "mistral-vibe", "claude-code", "claude-code", "muse", "cloud-code"];
const dates = { createdAt: "2026-11-01T00:00:00.123Z", updatedAt: "2026-11-02T00:00:00.456Z" };
const native = "acct_codex_abcdefgh_123abc";
const linux = { skip: process.platform !== "linux" };

function fixture(t) {
  mkdirSync(join(repo, "tmp"), { recursive: true });
  const home = mkdtempSync(join(repo, "tmp/inventory-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const base = join(home, ".sentropic"), primary = join(base, "llm-mesh-keyring");
  const secondary = join(home, "CANARY"), hints = join(base, "llm-mesh-sources.v1.json");
  const allowed = new Set();
  const env = { HOME: home, TMPDIR: home, H2A_LLM_MESH_OWNER_SCOPE: owner };
  const bindings = [{ keyringDir: primary, ownerScopes: [owner] },
    { keyringDir: secondary, ownerScopes: [former, "custom"], keyringKeyEnv: "CANARY_KEY" }];
  const document = { version: 1, contextRef: "implicit", reconciled: true, bindings };
  mkdirSync(base, { mode: 0o700 });
  const declare = (doc = document) => writeFileSync(hints, JSON.stringify(doc), { mode: 0o600 });

  function seed(list = providers, binding = bindings[0]) {
    const { keyringDir, keyringKeyEnv, ownerScopes } = binding;
    mkdirSync(keyringDir, { mode: 0o700, recursive: true });
    const key = randomBytes(32);
    if (keyringKeyEnv) env[keyringKeyEnv] = key.toString("hex");
    else writeFileSync(join(keyringDir, ".key"), key, { mode: 0o600 });
    function put(suffix, record) {
      const name = "sentropic-llm-mesh:" + suffix;
      const file = createHash("sha256").update(name).digest("hex") + ".json";
      allowed.add(file);
      if (!record) return;
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(name));
      const data = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]).toString("base64");
      writeFileSync(join(keyringDir, file), JSON.stringify({
        v: 1, data, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
      }), { mode: 0o600 });
    }
    put("accounts:index", list.map((providerId, i) => {
      const accountId = providerId === "codex" ? native : "CANARY-" + i;
      const status = ["disabled", "cooldown", "reauth_required", "idle", "exhausted"][i] ?? "active";
      put(accountId + ":owner", { v: 1, accountId, ownerScopeRef: ownerScopes[i % ownerScopes.length] });
      put(accountId + ":removed");
      put(accountId + ":public", { accountId, providerId, status, ...dates, account: {
        transportProviderId: providerId, accountLabel: "CANARY", headers: { private: "CANARY" },
        project: "CANARY", ...(i === 1 ? { seatId: "CANARY" } : {}),
      } });
      return accountId;
    }));
  }

  function run(args, code, extra = {}, bin = runtime) {
    const result = spawnSync(process.execPath, ["--import", preload, bin, ...args], {
      env: { ...env, ALLOWED: [...allowed].join(","), ...extra }, cwd: home, encoding: "utf8", timeout: 20000,
    });
    assert.ifError(result.error);
    const { stdout, stderr, status } = result;
    assert.doesNotMatch(stdout + stderr, /CANARY|FORBIDDEN_IO|\/proc\/|\.sentropic|no such file/i);
    assert.ok(!env.CANARY_KEY || !(stdout + stderr).includes(env.CANARY_KEY));
    assert.equal(status, code, stderr);
    return { stdout, stderr };
  }
  return { home, env, primary, secondary, hints, bindings, document, declare, seed, run };
}
const command = (...args) => ["llm-mesh", "account", ...args];
const checkTen = rows => assert.deepEqual(rows.map(r => r.providerId), [...providers].sort());

test("list_and_ls_show_3_vibe_4_claude_codex_muse_agy", linux, t => {
  const f = fixture(t);
  f.seed();
  const table = f.run(command("list"), 2);
  assert.match(table.stdout, /^ID +PROVIDER +LABEL +STATUS +ENROLLED/);
  assert.equal(table.stdout.trim().split("\n").length, 11);
  assert.match(table.stderr, /10 confirmed.*manifest_incomplete/);
  assert.match(table.stderr, /configured sources only · other stores or owner scopes may be missing/);
  const json = f.run(command("ls", "--local", "--json"), 2);
  assert.equal(JSON.parse(json.stderr).coverage.current, 10);
  const rows = JSON.parse(json.stdout);
  checkTen(rows);
  assert.equal(new Set(rows.map(r => r.accountId)).size, 10);
  assert.deepEqual(rows.find(r => r.providerId === "codex"), {
    accountId: native, accountLabel: "S1/5", providerId: "codex", status: "exhausted", ...dates,
  });
  assert.equal(rows.find(r => r.providerId === "muse").accountId, "view:S1:9");
  const snapshot = JSON.parse(f.run(command("list", "--snapshot"), 2).stdout);
  assert.equal(snapshot.completeness, "partial");
  assert.deepEqual(snapshot.rows.map(r => r.label), rows.map(r => r.accountLabel));
  assert.equal(snapshot.rows[0].enrolledAt, Date.parse(dates.createdAt));
  assert.ok(!JSON.stringify(snapshot).includes(native));
  f.seed([...providers, "unrecognized-CANARY"]);
  assert.equal(JSON.parse(f.run(command("ls", "--json"), 2).stdout).at(-1).providerId, "other");
});

test("plain_list_reads_declared_second_store", linux, t => {
  const f = fixture(t);
  f.seed(providers.slice(0, 5));
  f.seed(providers.slice(5), f.bindings[1]);
  assert.match(f.run(command("ls"), 2).stderr, /5 confirmed/);
  const launcher = join(f.home, "launcher.mjs");
  writeFileSync(launcher, `import { listInventory } from "${new URL("../../h2a-runtime/dist/llm-account-inventory.js", import.meta.url)}";
    process.exitCode = await listInventory({ json: true }, ${JSON.stringify(f.document)});`);
  checkTen(JSON.parse(f.run([], 0, {}, launcher).stdout));
  f.declare();
  const table = f.run(command("list"), 0);
  assert.match(table.stdout, /view:S2:5 +cloud-code +S2\/5/);
  assert.equal(table.stdout.trim().split("\n").length, 11);
  checkTen(JSON.parse(f.run(command("ls", "--json"), 0).stdout));
  const partial = f.run(command("ls", "--snapshot"), 2, { CANARY_KEY: "" });
  assert.equal(JSON.parse(partial.stdout).rows.length, 5);
  assert.match(partial.stderr, /key_unavailable/);
  f.bindings[1].keyringKeyEnv = "invalid-name";
  f.declare();
  assert.match(f.run(command("list"), 2).stderr, /source_unbound/);
  f.bindings[1] = f.bindings[0];
  f.declare();
  assert.match(f.run(command("list"), 1).stderr, /binding_conflict/);
});

test("only a reconciled empty source can report no accounts", linux, t => {
  const f = fixture(t);
  const empty = f.run(command("list", "--json"), 2);
  assert.deepEqual(JSON.parse(empty.stdout), []);
  assert.deepEqual(JSON.parse(empty.stderr).codes, ["manifest_incomplete"]);
  assert.equal(f.run(command("ls"), 2).stdout, "");
  f.declare({ ...f.document, bindings: [f.bindings[0]] });
  assert.match(f.run(command("list"), 0).stdout, /no accounts enrolled/);
  f.declare();
  const missing = f.run(command("ls", "--snapshot"), 1);
  assert.equal(JSON.parse(missing.stdout).coverage.expected, 2);
  assert.match(missing.stderr, /store_missing/);
});

test("isolated override requires its own declaration and never falls back", linux, t => {
  const f = fixture(t);
  f.seed();
  f.declare();
  const binding = { keyringDir: f.secondary, ownerScopes: [owner, former], keyringKeyEnv: "CANARY_KEY" };
  f.seed(["codex", "muse"], binding);
  const env = { SENTROPIC_LLM_MESH_KEYRING_DIR: f.secondary, NO_FILE_KEY: "1" };
  assert.match(f.run(command("ls"), 1, { SENTROPIC_LLM_MESH_KEYRING_DIR: "" }).stderr, /source_unbound/);
  assert.match(f.run(command("ls"), 1, { SENTROPIC_LLM_MESH_KEYRING_DIR: f.secondary }).stderr, /key_reference_missing/);
  f.declare({ ...f.document, contextRef: "isolated", bindings: [binding] });
  assert.equal(JSON.parse(f.run(command("ls", "--json"), 0, env).stdout).length, 2);
  assert.match(f.run(command("ls"), 1, { ...env, CANARY_KEY: "" }).stderr, /key_unavailable/);
  binding.ownerScopes = [owner];
  f.declare({ ...f.document, contextRef: "isolated", bindings: [binding] });
  const partial = f.run(command("list", "--json"), 2, env);
  assert.equal(JSON.parse(partial.stdout).length, 1);
  assert.deepEqual(JSON.parse(partial.stderr).codes, ["unbound_scope_present"]);
});

test("no_migration_or_secret_even_on_error", linux, t => {
  const f = fixture(t);
  const config = join(f.home, ".config/sentropic");
  mkdirSync(join(config, "remote-cli"), { recursive: true });
  f.seed();
  for (const args of [["--json", ...command("ls")], command("--local", "list"), command("list", "--json")]) {
    f.run(args, 2);
  }
  assert.ok(!existsSync(join(config, "h2a")));
  for (const FAIL_IMPORT of ["llm-account-inventory.js", "loaders/account-inventory"]) {
    const failure = f.run(command("list", "--json"), 1, { FAIL_IMPORT });
    assert.equal(failure.stdout, "");
    assert.match(JSON.parse(failure.stderr).message, /account inventory unavailable/);
  }
  for (const extra of [{ H2A_LANE_WORKTREE: f.home }, { REMOTE_DELEGATE_DEPTH: "0" }, { H2A_SESSION_CLASS: "background" }]) {
    const denied = f.run(command("ls", "--snapshot"), 1, { ...extra, NO_INVENTORY_IO: "1" });
    assert.equal(denied.stdout, "");
    assert.match(denied.stderr, /denied/);
  }
  assert.equal(f.run(command("list", "--json", "--snapshot"), 1, { NO_INVENTORY_IO: "1" }).stdout, "");
  f.declare({ ...f.document, bindings: [{ ...f.bindings[0], keyringKeyEnv: "bad-ref" }] });
  assert.match(f.run(command("list"), 1, { NO_FILE_KEY: "1" }).stderr, /source_unbound/);
  chmodSync(f.hints, 0o644);
  assert.match(f.run(command("list"), 2).stderr, /manifest_untrusted/);
});

test("unsupported_platform_before_linux_io", t => {
  const f = fixture(t);
  for (const PLATFORM of ["darwin", "win32"]) {
    for (const args of [["list"], ["ls", "--json"], ["list", "--snapshot"]]) {
      const result = f.run(command(...args), 1, { PLATFORM, NO_INVENTORY_IO: "1" });
      assert.match(result.stderr, /unsupported platform/);
      assert.match(result.stderr, /unsupported_platform/);
      if (args.includes("--snapshot")) assert.equal(JSON.parse(result.stdout).completeness, "unavailable");
      else assert.equal(result.stdout, "");
    }
  }
});

test("packed_pair_shares_gateway_mesh", linux, t => {
  const f = fixture(t);
  f.seed();
  const scope = join(f.home, "node_modules/@sentropic");
  const env = { ...f.env, PATH: process.env.PATH, npm_config_offline: "true" };
  for (const pkg of ["h2a-runtime", "h2a"]) {
    const target = join(scope, pkg);
    mkdirSync(target, { recursive: true });
    const file = execFileSync("npm", ["pack", "--ignore-scripts", "--silent", join(repo, "packages", pkg)],
      { cwd: f.home, env, encoding: "utf8" }).trim();
    execFileSync("tar", ["-xzf", join(f.home, file), "--strip-components=1", "-C", target], { env });
    const nested = join(repo, "packages", pkg, "node_modules");
    if (existsSync(nested)) symlinkSync(nested, join(target, "node_modules"), "dir");
    const deps = JSON.parse(readFileSync(join(target, "package.json"))).dependencies;
    assert.equal(deps["@sentropic/cluster-mesh"], "0.31.4");
  }
  const bin = join(scope, "h2a/dist/bin.js");
  checkTen(JSON.parse(f.run(command("ls", "--json"), 2, {}, bin).stdout));
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { createClusterMeshModules, verifyClusterMeshTopology } from "@sentropic/cluster-mesh";
    import { loadAccountInventory } from "@sentropic/cluster-mesh/loaders/account-inventory";
    import * as leaf from "@sentropic/cluster-mesh/account-inventory";
    import "@sentropic/cluster-mesh/gateway";
    assert.equal(await loadAccountInventory(createClusterMeshModules()), leaf);
    const t = verifyClusterMeshTopology({ require: ["gateway", "llm-mesh"] });
    assert.equal(t.instances.length, 1);
    assert.equal(t.gateway.version, "0.23.2");
    assert.equal(t.llmMesh.version, "0.38.20");
    assert.equal(t.gateway.llmMesh.path, t.llmMesh.path);
  `], { cwd: resolve(scope, "h2a-runtime"), env });
});
