import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tryAcquireArchiveLock, releaseArchiveLock } from "../../h2a-runtime/dist/session-archive.js";

const moduleUrl = new URL("../../h2a-runtime/dist/native-terminal/chat-control.js", import.meta.url).href;
const lease = { role: "controller", id: "fixture", incarnation: "inc", generation: "gen", controllerId: "remote", epoch: 7 };
const input = { operation: "sx.input", id: "7.abc123", value: " private fixture ", shareRevision: "rev", deadline: 12345 };
const permission = { ...input, operation: "sx.permission", decision: "deny", id: "alias", value: "d".repeat(64) };
const secret = Buffer.alloc(32, 9);

function fixture(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR, "h12-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const journal = join(dir, "fence-journal.jsonl");
  const effects = [];
  const control = {
    dir, secret, withAuthority: (_lease, _command, run) => run(),
    bind: (_, cmd) => ({
      pendingId: "private native id", ready: () => true,
      apply: () => { effects.push(cmd.decision ?? cmd.value); return true; }
    })
  };
  const reserve = async (cmd = input, owner = lease) =>
    (await import(moduleUrl)).reserveChat(control, owner, cmd, () => true);
  return { dir, journal, effects, control, reserve };
}

// Abrupt process exit on either side of the real journal commit. No finally or cleanup in the child.
for (const crash of ["before", "after", "after-effect"]) {
  test(`H12 crash ${crash} reservation and replay after restart has at most one effect`, async t => {
    const f = fixture(t);
    const child = spawnSync("nice", ["-n", "19", "timeout", "120", process.execPath, "--input-type=module", "-e", `
      import { reserveChat } from "${moduleUrl}";
      import { appendFileSync } from "node:fs";
      const phase = "${crash}";
      const control = {
        dir: ${JSON.stringify(f.dir)}, secret: Buffer.alloc(32, 9), withAuthority: (_, __, run) => run(),
        bind() {
          if (phase === "before") process.exit(71);
          return { ready: () => true, apply: () => {
            appendFileSync(control.dir + "/effects", "1");
            process.exit(71);
          } };
        }
      };
      const apply = await reserveChat(control, ${JSON.stringify(lease)}, ${JSON.stringify(input)}, () => true);
      if (!apply) process.exit(72);
      if (phase === "after") process.exit(71);
      apply();
    `], { encoding: "utf8" });
    assert.equal(child.status, 71, child.stderr);
    const first = await f.reserve();
    assert.equal(first?.(), crash === "before" ? true : undefined);
    assert.equal(await f.reserve(), undefined);
    const prior = crash === "after-effect" ? readFileSync(join(f.dir, "effects"), "utf8").length : 0;
    assert.equal(prior + f.effects.length, crash === "after" ? 0 : 1);
    assert.equal(await f.reserve({ ...input, value: "changed" }), undefined);
  });
}

test("H12 corrupt journal refuses fresh work even after a valid prefix", async t => {
  const f = fixture(t);
  assert.ok(await f.reserve());
  appendFileSync(f.journal, '{"v":');
  assert.equal(await f.reserve({ ...input, id: "7.fresh" }), undefined);
  assert.deepEqual(f.effects, []);
});

test("H12 a competing journal owner cannot reserve", async t => {
  const f = fixture(t);
  const lock = tryAcquireArchiveLock(f.journal);
  assert.ok(lock);
  try { assert.equal(await f.reserve(), undefined); }
  finally { releaseArchiveLock(lock); }
  assert.deepEqual(f.effects, []);
});

test("H12 replay of an old epoch under a fresh controller cannot reserve", async t => {
  const f = fixture(t);
  const next = { ...lease, epoch: 8 };
  for (const id of ["7.abc123", "80.abc", "8.", "8", "8." + "a".repeat(63)]) {
    assert.equal(await f.reserve({ ...input, id }, next), undefined);
  }
  assert.deepEqual(f.effects, []);
  assert.equal((await f.reserve({ ...input, id: "8.fresh" }, next))(), true);
});

test("H12 human denial consumes the native pending identity across aliases, choices and epochs", async t => {
  const f = fixture(t);
  const apply = await f.reserve(permission);
  assert.equal(apply(), true);
  assert.equal(apply(), false);
  for (const decision of ["allow-once", "allow-always", "deny"]) {
    assert.equal(await f.reserve({ ...permission, decision, id: "fresh" }, { ...lease, epoch: 8 }), undefined);
  }
  assert.deepEqual(f.effects, ["deny"]);
  assert.equal((await f.reserve(input))(), true);
  const raw = readFileSync(f.journal, "utf8");
  assert.doesNotMatch(raw, /private|fixture|alias|deny|abc123|dddddddd/);
  for (const line of raw.trim().split("\n")) {
    const record = JSON.parse(line);
    assert.equal(record.decision, "consumed");
    assert.match(record.digest, /^[a-f0-9]{64}$/);
  }
});

test("H12 refuses ambiguous answers, absent native identity and unsupported input", async t => {
  const f = fixture(t);
  for (const cmd of [{ ...permission, decision: "allow" }, { ...permission, value: "bad" },
    { ...input, decision: "deny" }, { ...input, value: "  " }, { ...input, value: "\x1b" }]) {
    assert.equal(await f.reserve(cmd), undefined);
  }
  f.control.bind = () => ({ ready: () => true, apply: assert.fail });
  assert.equal(await f.reserve(permission), undefined);
  assert.deepEqual(f.effects, []);
});

test("H12 restarting with a changed digest secret never reopens a consumed key", async t => {
  const f = fixture(t);
  assert.equal((await f.reserve())(), true);
  f.control.secret = Buffer.alloc(32, 2);
  assert.equal(await f.reserve(), undefined);
  assert.deepEqual(f.effects, [input.value]);
});

test("H12 a late or repeated gate callback cannot fire a provider twice", async t => {
  const f = fixture(t);
  let late;
  f.control.withAuthority = (_, __, run) => { late = run; };
  assert.equal((await f.reserve())(), false);
  late();
  assert.deepEqual(f.effects, []);
  f.control.withAuthority = (_, __, run) => { run(); run(); };
  assert.equal((await f.reserve(permission))(), true);
  assert.deepEqual(f.effects, ["deny"]);
});
