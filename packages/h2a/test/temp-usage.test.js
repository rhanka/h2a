import assert from "node:assert/strict";
import fs from "node:fs";
import { access, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertWorkPath, NO_HOST_TEMP_POLICY, scopedLaunchEnv, scopedMkdtemp, scopedTempEnv, scopedTempPath } from "../dist/runtime/scoped-temp.mjs";
import { createMcpServer } from "../dist/index.js";
import { createLocalStore } from "../dist/runtime/local-files/store.js";
import { auditTempUsage } from "../dist/runtime/temp-audit.js";
import { inspectTempUsage } from "../dist/runtime/temp-usage.js";
import {
  H2A_CUSTODY_WITNESS_ENV,
  SANDBOX_MOUNT_ROOT,
  TEST_SANDBOX_NONCE_ENV,
  TEST_STATE_BARRIER_ENV,
  TEST_STATE_ROOT_ENV,
  assertPrivateSystemTempMount,
  assertWritableWitnessAgreesWithEnv,
  assertWritableWitnessMount,
  parseMountInfo,
  readAndValidateSandboxReceipt,
  runWritableWitnessProbe,
} from "../../../scripts/test-sandbox-contract.mjs";

const fixtureWorkspace = fileURLToPath(new URL("..", import.meta.url));

async function fixture(t) {
  const base = scopedMkdtemp("h2a-temp-fixture-", fixtureWorkspace, "temp-usage-tests", "");
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "repo");
  const proc = join(base, "proc-fixture");
  await Promise.all([mkdir(join(workspace, ".git"), { recursive: true }), mkdir(proc)]);
  return { workspace, proc, base };
}

test("anchors fixtures in the worktree without ambient temp settings or with a CI stage", async t => {
  const keys = ["TMPDIR", "TMP", "TEMP", "H2A_SESSION_SCRATCHPAD", "H2A_TEST_STAGE_ROOT"];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const direct = await fixture(t);
    for (const key of keys) process.env[key] = direct.base;
    const staged = await fixture(t);
    const expected = scopedTempPath(fixtureWorkspace, "temp-usage-tests", "");
    assert.equal(dirname(direct.base), expected);
    assert.equal(dirname(staged.base), expected);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("resolves a path removed during canonicalization and refuses dangling symlinks", async t => {
  const { base, workspace } = await fixture(t);
  const alias = join(base, "alias");
  await symlink(workspace, alias);
  const removed = join(alias, "removed");
  const republished = join(alias, "republished");
  await Promise.all([writeFile(removed, ""), writeFile(republished, "")]);
  const dangling = join(workspace, "dangling");
  await symlink("missing", dangling);
  const realpath = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (path, options) => {
    if (path !== removed && path !== republished) return realpath(path, options);
    fs.unlinkSync(path);
    try {
      return realpath(path, options);
    } finally {
      if (path === republished) fs.writeFileSync(path, "");
    }
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.equal(assertWorkPath(removed), join(realpath(workspace), "removed"));
  assert.equal(assertWorkPath(republished), join(realpath(workspace), "republished"));
  assert.throws(() => assertWorkPath(dangling), { code: "ENOENT" });
});

test("refuses direct and resolved paths into /var/tmp", { skip: process.platform !== "linux" }, async t => {
  const { base, workspace } = await fixture(t);
  const alias = join(base, "system-var");
  await symlink("/var", alias);
  for (const scratchpad of ["/var/tmp", join(alias, "tmp")]) {
    assert.throws(() => scopedTempPath(workspace, "fictional", scratchpad), /refusing work under \/var\/tmp/);
  }
});

test("the bubblewrap temp mask requires a different, read-only tmpfs device", () => {
  const hostDevice = "0:20";
  const tmpfs = "20 1 0:21 / /tmp ro - tmpfs tmpfs rw";
  assert.doesNotThrow(() => assertPrivateSystemTempMount(parseMountInfo(tmpfs), hostDevice));
  for (const mount of [
    tmpfs.replace("0:21", hostDevice),
    tmpfs.replace("tmpfs tmpfs", "ext4 /dev/sda"),
    tmpfs.replace(" / /tmp", " /host-temp /tmp"),
    tmpfs.replace("/tmp ro", "/tmp rw"),
  ]) {
    assert.throws(() => assertPrivateSystemTempMount(parseMountInfo(mount), hostDevice), /private read-only tmpfs/);
  }
});

test("refuses a system temp workspace and routes all three variables to a supplied session scratchpad", async t => {
  const { base, workspace } = await fixture(t);
  assert.throws(() => assertWorkPath("/tmp/fictional-lane"), error => error.message.includes(NO_HOST_TEMP_POLICY));
  const alias = join(base, "alias");
  await symlink("/tmp", alias);
  assert.throws(() => assertWorkPath(join(alias, "missing")), /refusing work under \/tmp/);
  const scratchpad = join(base, "scratchpad");
  const { TMPDIR, TMP, TEMP } = scopedTempEnv(workspace, "lane-a", scratchpad);
  assert.equal(TMPDIR, join(scratchpad, ".h2a-tmp", "lane-a"));
  assert.equal(TMP, TMPDIR);
  assert.equal(TEMP, TMPDIR);
});

async function makeProcess(proc, pid, parent, cwd, env) {
  const dir = join(proc, String(pid));
  await mkdir(join(dir, "fd"), { recursive: true });
  await Promise.all([
    symlink(cwd, join(dir, "cwd")), writeFile(join(dir, "comm"), "fictional-agent\n"),
    writeFile(join(dir, "stat"), `${pid} (fictional-agent) S ${parent}\n`),
    writeFile(join(dir, "environ"), env),
  ]);
  return dir;
}

test("reports a host HOME separately from filesystem evidence", { skip: process.platform !== "linux" }, async t => {
  const { workspace, proc } = await fixture(t);
  await makeProcess(proc, 130, 1, workspace, "HOME=/tmp\0");
  const report = await inspectTempUsage(workspace, proc);
  assert.equal(report.status, "OFFENDERS");
  assert.deepEqual(report.processes[0].references, [{ source: "HOME", path: "/tmp" }]);
  assert.deepEqual(report.files, []);
});
test("reports an attributed descendant and its open temp file, then OK when it exits", { skip: process.platform !== "linux" }, async t => {
  const { base, workspace, proc } = await fixture(t);
  await makeProcess(proc, 100, 1, workspace, "");
  const offender = await makeProcess(proc, 101, 100, base, "TMPDIR=/tmp/fictional-lane\0");
  await symlink("/tmp/fictional-lane/output.txt (deleted)", join(offender, "fd", "3"));
  await makeProcess(proc, 102, 1, base, "TEMP=/tmp/unrelated\0");
  const report = await inspectTempUsage(workspace, proc);
  assert.equal(report.status, "OFFENDERS");
  assert.deepEqual(report.processes, [{
    pid: 101, command: "fictional-agent", references: [
      { source: "TMPDIR", path: "/tmp/fictional-lane" },
      { source: "fd", path: "/tmp/fictional-lane/output.txt" },
    ],
  }]);
  assert.deepEqual(report.files, ["/tmp/fictional-lane/output.txt"]);
  await rm(offender, { recursive: true });
  assert.deepEqual(await inspectTempUsage(workspace, proc), {
    ok: true, status: "OK", workspace, processes: [], files: [],
  });
  const server = createMcpServer({ root: join(base, "bus"), workspaceRoot: workspace });
  assert.ok(server.listTools().some(tool => tool.name === "h2a_doctor_no_tmp"));
  const mcpReport = await server.callTool("h2a_doctor_no_tmp", {});
  assert.equal(mcpReport.workspace, workspace);
  assert.equal(mcpReport.status, "OK");
});

test("uses a fake home and keeps mktemp and the TSX cache in the selected lane", { skip: process.platform !== "linux" }, async t => {
  const { base, workspace } = await fixture(t);
  const alias = join(base, "home-alias");
  await symlink("/tmp", alias);
  for (const HOME of ["/tmp", alias]) {
    const launch = scopedLaunchEnv({ HOME }, workspace, "fictional");
    assert.equal(launch.TMPDIR, join(workspace, "tmp", ".h2a-tmp", "fictional"));
    assert.equal(launch.HOME, join(launch.TMPDIR, "home"));
    assert.equal(launch.TMP, launch.TMPDIR);
    assert.equal(launch.TEMP, launch.TMPDIR);
  }
  const env = { PATH: process.env.PATH, ...scopedLaunchEnv({ HOME: workspace }, workspace, "fictional") };
  assert.equal(env.HOME, workspace);
  const scratch = spawnSync("mktemp", ["-d"], { encoding: "utf8", env });
  assert.equal(scratch.status, 0, scratch.stderr);
  assert.equal(scratch.stdout.trim().slice(0, env.TMPDIR.length + 1), env.TMPDIR + "/");

  const sample = join(workspace, "fictional.ts");
  await writeFile(sample, 'const value: string = "fixture"; console.log(value);\n');
  // The loader still creates the TSX cache and works from deep worktrees,
  // where the CLI's Unix socket may exceed the kernel path length limit.
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), sample], {
    env, cwd: workspace, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "fixture");
  assert.ok((await readdir(env.TMPDIR)).includes(`tsx-${process.geteuid()}`));
});

test("terminal attach uses the scoped root for its reset receipt and removes it on exit", async t => {
  const { base, workspace } = await fixture(t);
  const scratchpad = join(base, "session");
  const entry = new URL("../../h2a-runtime/dist/native-terminal/attach-recovery.js", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { publishAttachReset, withAttachTerminalRecovery } from ${JSON.stringify(entry.href)};
    publishAttachReset("fictional recovery bytes");
    withAttachTerminalRecovery(env => console.log(JSON.stringify({
      receipt: env.H2A_ATTACH_RESET_RECEIPT,
      temp: [env.TMPDIR, env.TMP, env.TEMP],
    })));
  `], {
    cwd: workspace, encoding: "utf8",
    env: {
      ...process.env, HOME: base, H2A_SESSION_SCRATCHPAD: scratchpad,
      H2A_ATTACH_RESET_RECEIPT: "/tmp/h2a-attach-fictional/reset", H2A_CLIENT_RECOVERY_GUARD_ACTIVE: "1",
    },
  });
  assert.equal(child.status, 0, child.stderr);
  const { receipt, temp } = JSON.parse(child.stdout);
  const root = join(scratchpad, ".h2a-tmp", "attach");
  assert.equal(dirname(dirname(receipt)), root);
  assert.match(basename(dirname(receipt)), /^h2a-attach-/);
  assert.deepEqual(temp, [root, root, root]);
  await assert.rejects(access(receipt), { code: "ENOENT" });
});

test("audits new files by lane name, content, link path, and live process cwd, then delivers once", { skip: process.platform !== "linux" }, async t => {
  const { base, workspace, proc } = await fixture(t);
  const tempRoot = join(base, "system-temp-fixture");
  const root = join(base, "bus");
  const lanes = [
    ["violet", "muse"], ["silver", "vibe"], ["cobalt", "agy"], ["amber", "codex"], ["orange", "claude"],
  ].map(([name, tool]) => ({ id: `h2a-${name}`, cwd: join(workspace, name), tool, conductor: `fixture:${name}` }));
  await Promise.all([mkdir(tempRoot), ...lanes.map(lane => mkdir(lane.cwd))]);
  await Promise.all([
    mkdir(join(tempRoot, "muse-shell-sandbox-violet-ex1")),
    mkdir(join(tempRoot, "muse-workspace-probe-violet-ex2")),
    mkdir(join(tempRoot, "mistralai-vibe-login-shell-silver-ex3")),
    writeFile(join(tempRoot, "h2a-attach-violet-ex4"), JSON.stringify({ cwd: lanes[2].cwd })),
    writeFile(join(tempRoot, "opaque-ex5"), JSON.stringify({ cwd: lanes[2].cwd })),
    symlink(join(lanes[3].cwd, "fictional.txt"), join(tempRoot, "link-ex6")),
    mkdir(join(tempRoot, "tsx-1000")),
    writeFile(join(tempRoot, "unattributed-ex7"), "fictional"),
  ]);
  const witness = await makeProcess(proc, 141, 1, lanes[4].cwd, "");
  await symlink("/tmp/tsx-1000/socket", join(witness, "fd", "3"));
  const report = await auditTempUsage(workspace, root, { tempRoot, proc, lanes });
  assert.equal(report.status, "OFFENDERS");
  assert.deepEqual(report.audit.entries.map(entry => [entry.tool, entry.lane, entry.evidence]), [
    ["h2a", "h2a-violet", "name"],
    ["codex", "h2a-amber", "path"],
    ["vibe", "h2a-silver", "name"],
    ["muse", "h2a-violet", "name"],
    ["muse", "h2a-violet", "name"],
    ["agy", "h2a-cobalt", "content"],
    ["tsx", "h2a-orange", "process-cwd"],
    [undefined, undefined, undefined],
  ]);
  const store = createLocalStore({ root });
  for (const lane of lanes) {
    const inbox = store.readInbox(lane.conductor);
    assert.equal(inbox.length, lane.tool === "muse" ? 3 : 1);
    for (const envelope of inbox) {
      assert.equal(envelope.target.instance, lane.conductor);
      assert.equal(envelope.body.topic, "no-tmp-audit");
      assert.ok(envelope.body.text.includes(lane.id));
      assert.ok(envelope.body.text.includes(NO_HOST_TEMP_POLICY));
      store.popInboxMessage(lane.conductor, envelope.id);
    }
  }
  const again = await auditTempUsage(workspace, root, { tempRoot, proc, lanes });
  assert.ok(again.audit.entries.filter(entry => entry.lane).every(entry => entry.notification === "already-sent"));
  assert.equal(store.readInbox(lanes[0].conductor).length, 0);
  const future = await auditTempUsage(workspace, root, { tempRoot, proc, lanes, now: Date.now() + 25 * 3600_000 });
  assert.deepEqual(future.audit.entries, []);
});

test("Claude's opt-in Bash hook blocks literal host paths and accepts the scoped root", async t => {
  const { workspace } = await fixture(t);
  const hook = new URL("../hooks/no-host-temp.mjs", import.meta.url);
  const run = command => spawnSync(process.execPath, [hook.pathname], {
    input: JSON.stringify({ tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, ...scopedLaunchEnv(process.env, workspace, "fictional") },
  });
  for (const command of ["echo fiction > /tmp/file", "touch '/tmp/fictional file'", "HOME=/tmp mktemp", "touch /t'mp'/file"]) {
    const result = run(command);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stderr.trim(), NO_HOST_TEMP_POLICY);
  }
  assert.equal(run('mktemp -p "$TMPDIR"').status, 0);
  assert.equal(run(`touch '${workspace}/tmp/.h2a-tmp/fictional/file'`).status, 0);
});

/** Synthetic receipt for the writable-witness contract. No sandbox runs: these cases
 * pin the trust-root claim the launcher publishes, so a regression that drops the
 * witness, or ships it malformed, turns red here instead of silently weakening the
 * confinement check that reads it. */
const RECEIPT_NONCE = "c".repeat(32);
const RECEIPT_ENV = {
  [TEST_STATE_ROOT_ENV]: SANDBOX_MOUNT_ROOT,
  [TEST_STATE_BARRIER_ENV]: "1",
  [TEST_SANDBOX_NONCE_ENV]: RECEIPT_NONCE,
};
const receiptBase = {
  version: 1,
  backend: "bwrap",
  root: SANDBOX_MOUNT_ROOT,
  nonce: RECEIPT_NONCE,
  uid: process.getuid(),
  rootDev: "1",
  rootIno: "2",
  roWitness: "/run/h2a-test/ro-witness",
  checkout: "/repo",
  aliases: [],
};

function writeReceipt(t, extra) {
  const dir = scopedMkdtemp("h2a-receipt-fixture-", fixtureWorkspace, "temp-usage-tests", "");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "receipt.json");
  fs.writeFileSync(path, JSON.stringify({ ...receiptBase, ...extra }));
  return path;
}

test("a malformed writable witness entry is refused, never read as a valid grant", async t => {
  for (const writableWitness of [
    { path: "rel/path", token: RECEIPT_NONCE },
    { path: "/abs/root", token: "not-hex" },
    { path: "/abs/root", token: RECEIPT_NONCE.slice(1) },
    { path: "/abs/root" },
    { token: RECEIPT_NONCE },
    "abs/root",
  ]) {
    const receiptPath = writeReceipt(t, { writableWitness });
    assert.throws(
      () => readAndValidateSandboxReceipt(RECEIPT_ENV, receiptPath),
      /malformed writable witness entry in sandbox receipt/,
      `accepted malformed witness: ${JSON.stringify(writableWitness)}`,
    );
  }
  const valid = writeReceipt(t, { writableWitness: { path: "/abs/root", token: RECEIPT_NONCE } });
  assert.equal(readAndValidateSandboxReceipt(RECEIPT_ENV, valid).writableWitness.token, RECEIPT_NONCE);
});

test("a receipt witness and its env tuple must agree before any probe writes", () => {
  const witness = { path: "/abs/root", token: RECEIPT_NONCE };
  const tuple = `${witness.path}:${witness.token}`;
  assert.doesNotThrow(() => assertWritableWitnessAgreesWithEnv(witness, tuple));
  assert.doesNotThrow(() => assertWritableWitnessAgreesWithEnv(undefined, undefined));
  // No witness in the receipt but an env tuple: a stale witness would be honoured.
  assert.throws(
    () => assertWritableWitnessAgreesWithEnv(undefined, tuple),
    /names a writable witness the receipt does not declare/,
  );
  // A witness in the receipt but no env tuple: the probe would compare against nothing.
  assert.throws(
    () => assertWritableWitnessAgreesWithEnv(witness, undefined),
    /receipt declares a writable witness but H2A_TEST_SANDBOX_WITNESS is unset/,
  );
  assert.throws(
    () => assertWritableWitnessAgreesWithEnv(witness, `${witness.path}:${"d".repeat(32)}`),
    /writable witness path\/token mismatch/,
  );
  assert.equal(H2A_CUSTODY_WITNESS_ENV, "H2A_TEST_SANDBOX_WITNESS");
});

test("the witness must be its own read-write mount point, not a parent bind and not absent", () => {
  const witnessPath = "/runner/_temp/h2a-custody-fixtures";
  const at = (mountPoint, options) =>
    parseMountInfo(`20 1 0:21 / ${mountPoint} ${options} - tmpfs tmpfs ${options}`);
  assert.doesNotThrow(() => assertWritableWitnessMount(at(witnessPath, "rw"), witnessPath));
  // Scenario A: an ancestor is bound read-write, the witness itself is not a mount.
  assert.throws(
    () => assertWritableWitnessMount(at("/runner/_temp", "rw"), witnessPath),
    /is not a read-write mount point in mountinfo/,
  );
  // Scenario B: no bind at all is the same failure — an open() alone proves nothing.
  assert.throws(
    () => assertWritableWitnessMount([], witnessPath),
    /is not a read-write mount point in mountinfo/,
  );
  assert.throws(
    () => assertWritableWitnessMount(at(witnessPath, "ro"), witnessPath),
    /is not a read-write mount point in mountinfo/,
  );
});

test("the write probe creates its file inside the verified directory and refuses a symlink", async t => {
  const base = scopedMkdtemp("h2a-witness-probe-", fixtureWorkspace, "temp-usage-tests", "");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  const elsewhere = join(base, "elsewhere");
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(elsewhere, { mode: 0o700 });
  const token = "e".repeat(32);

  runWritableWitnessProbe({ path: root, token });
  // The probe cleans up after itself in the directory it actually wrote into.
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  // A witness path that is itself a symlink is refused, not followed.
  const link = join(base, "link");
  fs.symlinkSync(elsewhere, link);
  assert.throws(
    () => runWritableWitnessProbe({ path: link, token }),
    /is not writable: ENOTDIR/,
  );
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});
