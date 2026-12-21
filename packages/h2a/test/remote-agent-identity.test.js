import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

import { runCli } from "../dist/index.js";
import { generateNodeKey, loadNodeKey } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { computeExpectedWET2Fingerprint } from "./helpers/remote-trunk-peer.js";

const H2A_BIN = join(process.cwd(), "packages/h2a/dist/bin.js");
const KEY_ID_RE = /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/;

function makeFixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "remote-identity-"));
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  const home = join(base, "home");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome
  };
  return {
    base,
    configHome,
    configDir,
    home,
    env,
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

function captureStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: {
        write: (chunk) => {
          stdout += String(chunk);
          return true;
        }
      },
      stderr: {
        write: (chunk) => {
          stderr += String(chunk);
          return true;
        }
      },
      cwd: () => process.cwd()
    },
    out: () => stdout,
    err: () => stderr
  };
}

function listTree(dir, out = []) {
  if (!existsSync(dir)) {
    return out;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      listTree(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function snapshot(dir) {
  return listTree(dir)
    .sort()
    .map((file) => ({
      path: relative(dir, file),
      mode: statSync(file).mode & 0o777,
      bytes: readFileSync(file).toString("base64")
    }));
}

function snapshotWithMtime(dir) {
  return listTree(dir)
    .sort()
    .map((file) => {
      const st = statSync(file);
      return {
        path: relative(dir, file),
        mode: st.mode & 0o777,
        mtimeMs: st.mtimeMs,
        bytes: readFileSync(file).toString("base64")
      };
    });
}

function canonicalSpki(publicKeyPem) {
  return createPublicKey(publicKeyPem)
    .export({ format: "pem", type: "spki" })
    .toString();
}

function expectedFingerprint(publicKeyPem) {
  const der = createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });
  return computeExpectedWET2Fingerprint(der.subarray(12));
}

function privateBodyToken(privateKeyPem) {
  const lines = privateKeyPem
    .trim()
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("-----"));
  return lines.join("");
}

test("RED-1: prints nodeId, keyId, re-exported SPKI PEM and fingerprint for a fictitious keyring", async () => {
  const fx = makeFixture();
  try {
    const generated = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(generated.state, "present");
    const wantPem = canonicalSpki(generated.publicKeyPem);
    const wantFp = expectedFingerprint(generated.publicKeyPem);

    const jsonCap = captureStreams();
    const jsonRc = await runCli(
      ["remote", "identity", "--json"],
      jsonCap.streams,
      { env: fx.env }
    );
    assert.equal(jsonRc, 0, jsonCap.err());
    assert.equal(jsonCap.err(), "");
    const parsed = JSON.parse(jsonCap.out());
    assert.deepEqual(
      Object.keys(parsed).sort(),
      ["fingerprint", "keyId", "nodeId", "publicKeyPem"]
    );
    assert.equal(parsed.nodeId, generated.nodeId);
    assert.equal(parsed.keyId, generated.keyId);
    assert.equal(parsed.fingerprint, wantFp);
    assert.match(parsed.fingerprint, KEY_ID_RE);
    assert.equal(parsed.publicKeyPem, wantPem);
    assert.equal(parsed.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----"), true);

    const textCap = captureStreams();
    const textRc = await runCli(
      ["remote", "identity", "--config-dir", fx.configDir],
      textCap.streams,
      { env: { PATH: fx.env.PATH, HOME: fx.home, TMPDIR: fx.env.TMPDIR } }
    );
    assert.equal(textRc, 0, textCap.err());
    assert.equal(textCap.err(), "");
    assert.match(textCap.out(), new RegExp(generated.nodeId));
    assert.match(textCap.out(), new RegExp(generated.keyId));
    assert.match(textCap.out(), new RegExp(wantFp));
    assert.equal(textCap.out().includes(wantPem.trim()), true);

    // Non-canonical stored whitespace/CRLF must be re-exported from parsed key, not verbatim.
    const keyPath = join(fx.configDir, "remote", "keyring", `${generated.keyId}.json`);
    const stored = JSON.parse(readFileSync(keyPath, "utf8"));
    const nonCanonicalPem = `  ${stored.publicKeyPem.replace(/\n/g, "\r\n")}  `;
    writeFileSync(
      keyPath,
      `${JSON.stringify({ ...stored, publicKeyPem: nonCanonicalPem }, null, 2)}\n`
    );
    const reexportCap = captureStreams();
    const reexportRc = await runCli(
      ["remote", "identity", "--config-dir", fx.configDir, "--json"],
      reexportCap.streams,
      { env: fx.env }
    );
    assert.equal(reexportRc, 0, reexportCap.err());
    const reexported = JSON.parse(reexportCap.out());
    assert.notEqual(reexported.publicKeyPem, nonCanonicalPem);
    assert.equal(reexported.publicKeyPem, wantPem);

    // Real bin invocation works without H2A_REMOTE_CONTROL=1.
    const binRes = spawnSync(
      process.execPath,
      [H2A_BIN, "remote", "identity", "--config-dir", fx.configDir, "--json"],
      { encoding: "utf8", env: fx.env, timeout: 30_000 }
    );
    assert.ifError(binRes.error);
    assert.equal(binRes.status, 0, binRes.stderr);
    assert.equal(JSON.parse(binRes.stdout).nodeId, generated.nodeId);
  } finally {
    fx.dispose();
  }
});

test("RED-2: output never contains PRIVATE nor any private key bytes", async () => {
  const fx = makeFixture();
  try {
    const generated = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(generated.state, "present");
    const privToken = privateBodyToken(generated.privateKeyPem);
    const privPrefix = privToken.slice(0, 24);
    const privSuffix = privToken.slice(-24);

    for (const argv of [
      ["remote", "identity", "--json"],
      ["remote", "identity"]
    ]) {
      const cap = captureStreams();
      const rc = await runCli(argv, cap.streams, { env: fx.env });
      assert.equal(rc, 0, cap.err());
      const combined = `${cap.out()}\n${cap.err()}`;
      assert.equal(/private/i.test(combined), false, "must never mention PRIVATE");
      assert.equal(combined.includes(privToken), false, "must never emit private key");
      assert.equal(combined.includes(privPrefix), false, "must never emit private prefix");
      assert.equal(combined.includes(privSuffix), false, "must never emit private suffix");
      assert.equal(combined.includes(generated.createdAt), false, "must emit exact 4 fields");
    }

    // Even if someone puts private PEM material into publicKeyPem, it is rejected and never printed.
    const keyPath = join(fx.configDir, "remote", "keyring", `${generated.keyId}.json`);
    const stored = JSON.parse(readFileSync(keyPath, "utf8"));
    writeFileSync(
      keyPath,
      `${JSON.stringify({ ...stored, publicKeyPem: generated.privateKeyPem }, null, 2)}\n`
    );
    const poisonedCap = captureStreams();
    const poisonedRc = await runCli(
      ["remote", "identity", "--json"],
      poisonedCap.streams,
      { env: fx.env }
    );
    assert.notEqual(poisonedRc, 0);
    const poisonedOut = `${poisonedCap.out()}\n${poisonedCap.err()}`;
    assert.equal(/private/i.test(poisonedOut), false);
    assert.equal(poisonedOut.includes(privPrefix), false);
  } finally {
    fx.dispose();
  }
});

test("RED-3: missing keyring exits non-zero and creates nothing on disk", async () => {
  const fx = makeFixture();
  try {
    const emptyBefore = snapshot(fx.configDir);
    for (const argv of [
      ["remote", "identity", "--json"],
      ["remote", "identity"]
    ]) {
      const cap = captureStreams();
      const rc = await runCli(argv, cap.streams, { env: fx.env });
      assert.notEqual(rc, 0);
      const combined = `${cap.out()}\n${cap.err()}`;
      assert.match(combined, /missing/i);
      if (argv.includes("--json")) {
        const parsed = JSON.parse(cap.out());
        assert.equal(parsed.ok, false);
        assert.equal(parsed.reason, "missing");
      } else {
        assert.equal(cap.out(), "");
      }
    }
    assert.deepEqual(snapshot(fx.configDir), emptyBefore);
    assert.deepEqual(readdirSync(fx.home), []);

    // Non-existent configDir must also stay non-existent.
    const absentDir = join(fx.base, "never-created");
    const absentCap = captureStreams();
    const absentRc = await runCli(
      ["remote", "identity", "--config-dir", absentDir, "--json"],
      absentCap.streams,
      { env: fx.env }
    );
    assert.notEqual(absentRc, 0);
    assert.equal(existsSync(absentDir), false);
    assert.equal(JSON.parse(absentCap.out()).reason, "missing");
  } finally {
    fx.dispose();
  }
});

test("RED-3b: legacy node-key.json is read read-only without migrating or touching disk", async () => {
  const fx = makeFixture();
  try {
    const pair = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" }
    });
    const der = createPublicKey(pair.publicKey).export({ format: "der", type: "spki" });
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(der).digest("hex");
    const uuid = "12345678-1234-4123-8123-123456789abc";
    const remoteDir = join(fx.configDir, "remote");
    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    const legacyFile = join(remoteDir, "node-key.json");
    writeFileSync(
      legacyFile,
      `${JSON.stringify(
        {
          nodeId: `node:${uuid}`,
          publicKeyPem: pair.publicKey,
          privateKeyPem: pair.privateKey,
          fingerprint: sha,
          createdAt: "2026-11-21T00:00:00.000Z",
          algorithm: "ed25519",
          version: 1
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
    const before = snapshot(fx.configDir);

    const cap = captureStreams();
    const rc = await runCli(["remote", "identity", "--json"], cap.streams, { env: fx.env });
    assert.equal(rc, 0, cap.err());
    const parsed = JSON.parse(cap.out());
    assert.equal(parsed.nodeId, uuid);
    assert.equal(parsed.fingerprint, expectedFingerprint(pair.publicKey));
    assert.equal(parsed.keyId, parsed.fingerprint);
    assert.equal(parsed.publicKeyPem, canonicalSpki(pair.publicKey));
    assert.deepEqual(snapshot(fx.configDir), before, "must never migrate legacy file");
    assert.equal(existsSync(join(remoteDir, "keyring")), false);
  } finally {
    fx.dispose();
  }
});

test("RED-4: invalid record exits non-zero with typed reason and leaves disk untouched", async () => {
  const cases = [
    {
      name: "corrupt node.json",
      corrupt: (dir) => {
        writeFileSync(join(dir, "remote", "keyring", "node.json"), "not-json");
      }
    },
    {
      name: "extra field in node.json",
      corrupt: (dir) => {
        const nodeFile = join(dir, "remote", "keyring", "node.json");
        const node = JSON.parse(readFileSync(nodeFile, "utf8"));
        writeFileSync(nodeFile, JSON.stringify({ ...node, sessionToken: "bad" }));
      }
    },
    {
      name: "missing default key file",
      corrupt: (dir, key) => {
        rmSync(join(dir, "remote", "keyring", `${key.keyId}.json`));
      }
    },
    {
      name: "mismatched publicKeyPem in key file",
      corrupt: (dir, key) => {
        const other = generateKeyPairSync("ed25519", {
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" }
        });
        const keyFile = join(dir, "remote", "keyring", `${key.keyId}.json`);
        const stored = JSON.parse(readFileSync(keyFile, "utf8"));
        writeFileSync(keyFile, JSON.stringify({ ...stored, publicKeyPem: other.publicKey }));
      }
    }
  ];

  for (const item of cases) {
    const fx = makeFixture();
    try {
      const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
      assert.equal(key.state, "present");
      item.corrupt(fx.configDir, key);
      const before = snapshot(fx.configDir);

      const jsonCap = captureStreams();
      const jsonRc = await runCli(
        ["remote", "identity", "--json"],
        jsonCap.streams,
        { env: fx.env }
      );
      assert.notEqual(jsonRc, 0, `${item.name} (--json) must fail`);
      const parsed = JSON.parse(jsonCap.out());
      assert.equal(parsed.ok, false, item.name);
      assert.equal(parsed.reason, "invalid", item.name);

      const textCap = captureStreams();
      const textRc = await runCli(
        ["remote", "identity"],
        textCap.streams,
        { env: fx.env }
      );
      assert.notEqual(textRc, 0, `${item.name} (text) must fail`);
      assert.equal(textCap.out(), "", item.name);
      assert.match(textCap.err(), /invalid/i, item.name);
      assert.deepEqual(snapshot(fx.configDir), before, `${item.name}: disk untouched`);
    } finally {
      fx.dispose();
    }
  }
});

test("help and argument validation for h2a remote identity", async () => {
  const helpCap = captureStreams();
  assert.equal(await runCli(["--help"], helpCap.streams), 0);
  assert.equal(helpCap.out().includes("h2a remote identity"), true);
  assert.equal(helpCap.out().includes("--create"), true);

  const subHelpCap = captureStreams();
  assert.equal(await runCli(["remote", "identity", "--help"], subHelpCap.streams), 0);
  assert.match(subHelpCap.out(), /h2a remote identity/);
  assert.match(subHelpCap.out(), /--create/);

  const badFlagCap = captureStreams();
  assert.equal(await runCli(["remote", "identity", "--bogus"], badFlagCap.streams), 1);
  assert.match(badFlagCap.err(), /unsupported/i);

  const extraArgCap = captureStreams();
  assert.equal(await runCli(["remote", "identity", "extra"], extraArgCap.streams), 1);
  assert.match(extraArgCap.err(), /unsupported/i);
});

test("INC2-RED-1: --create on missing keyring creates 0700 dirs, 0600 files, and prints identity", async () => {
  const fx = makeFixture();
  try {
    const jsonCap = captureStreams();
    const jsonRc = await runCli(
      ["remote", "identity", "--create", "--json"],
      jsonCap.streams,
      { env: fx.env }
    );
    assert.equal(jsonRc, 0, jsonCap.err());
    assert.equal(jsonCap.err(), "");

    const remoteDir = join(fx.configDir, "remote");
    const keyringDir = join(remoteDir, "keyring");
    assert.equal(statSync(remoteDir).mode & 0o777, 0o700);
    assert.equal(statSync(keyringDir).mode & 0o777, 0o700);
    const files = readdirSync(keyringDir).sort();
    const parsed = JSON.parse(jsonCap.out());
    assert.deepEqual(files, [`${parsed.keyId}.json`, "node.json"].sort());
    for (const name of files) {
      assert.equal(statSync(join(keyringDir, name)).mode & 0o777, 0o600);
    }

    const loaded = loadNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(loaded.state, "present");
    assert.equal(parsed.nodeId, loaded.nodeId);
    assert.equal(parsed.keyId, loaded.keyId);
    assert.equal(parsed.fingerprint, loaded.fingerprint);
    assert.match(parsed.fingerprint, KEY_ID_RE);
    assert.equal(parsed.publicKeyPem, canonicalSpki(loaded.publicKeyPem));
    assert.deepEqual(readdirSync(fx.home), []);

    const textDir = join(fx.base, "create-text-config");
    const textCap = captureStreams();
    const textRc = await runCli(
      ["remote", "identity", "--create", "--config-dir", textDir],
      textCap.streams,
      { env: { PATH: fx.env.PATH, HOME: fx.home, TMPDIR: fx.env.TMPDIR } }
    );
    assert.equal(textRc, 0, textCap.err());
    assert.equal(textCap.err(), "");
    const textLoaded = loadNodeKey({ configDir: textDir, env: fx.env });
    assert.equal(textLoaded.state, "present");
    assert.match(textCap.out(), new RegExp(textLoaded.nodeId));
    assert.match(textCap.out(), new RegExp(textLoaded.keyId));
    assert.equal(textCap.out().includes(canonicalSpki(textLoaded.publicKeyPem).trim()), true);

    const binDir = join(fx.base, "create-bin-config");
    const binRes = spawnSync(
      process.execPath,
      [H2A_BIN, "remote", "identity", "--create", "--config-dir", binDir, "--json"],
      { encoding: "utf8", env: fx.env, timeout: 30_000 }
    );
    assert.ifError(binRes.error);
    assert.equal(binRes.status, 0, binRes.stderr);
    const binParsed = JSON.parse(binRes.stdout);
    const binLoaded = loadNodeKey({ configDir: binDir, env: fx.env });
    assert.equal(binLoaded.state, "present");
    assert.equal(binParsed.nodeId, binLoaded.nodeId);
  } finally {
    fx.dispose();
  }
});

test("INC2-RED-2: --create on existing keyring changes no bytes or mtime and prints same identity", async () => {
  const fx = makeFixture();
  try {
    const generated = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(generated.state, "present");
    const readCap = captureStreams();
    assert.equal(
      await runCli(["remote", "identity", "--json"], readCap.streams, { env: fx.env }),
      0,
      readCap.err()
    );
    const before = snapshotWithMtime(fx.configDir);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));

    const createJsonCap = captureStreams();
    const createJsonRc = await runCli(
      ["remote", "identity", "--create", "--json"],
      createJsonCap.streams,
      { env: fx.env }
    );
    assert.equal(createJsonRc, 0, createJsonCap.err());
    assert.equal(createJsonCap.err(), "");
    assert.deepEqual(JSON.parse(createJsonCap.out()), JSON.parse(readCap.out()));
    assert.deepEqual(snapshotWithMtime(fx.configDir), before);

    const createTextCap = captureStreams();
    const createTextRc = await runCli(
      ["remote", "identity", "--create"],
      createTextCap.streams,
      { env: fx.env }
    );
    assert.equal(createTextRc, 0, createTextCap.err());
    assert.match(createTextCap.out(), new RegExp(generated.nodeId));
    assert.deepEqual(snapshotWithMtime(fx.configDir), before);
  } finally {
    fx.dispose();
  }
});

test("INC2-RED-3: --create on invalid keyring exits non-zero and changes nothing", async () => {
  const cases = [
    {
      name: "corrupt node.json",
      corrupt: (dir) => {
        writeFileSync(join(dir, "remote", "keyring", "node.json"), "not-json");
      }
    },
    {
      name: "missing default key file",
      corrupt: (dir, key) => {
        rmSync(join(dir, "remote", "keyring", `${key.keyId}.json`));
      }
    },
    {
      name: "corrupt privateKeyPem in key file",
      corrupt: (dir, key) => {
        const keyFile = join(dir, "remote", "keyring", `${key.keyId}.json`);
        const stored = JSON.parse(readFileSync(keyFile, "utf8"));
        writeFileSync(keyFile, JSON.stringify({ ...stored, privateKeyPem: "corrupt" }));
      }
    }
  ];

  for (const item of cases) {
    const fx = makeFixture();
    try {
      const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
      assert.equal(key.state, "present");
      item.corrupt(fx.configDir, key);
      const before = snapshotWithMtime(fx.configDir);
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));

      const jsonCap = captureStreams();
      const jsonRc = await runCli(
        ["remote", "identity", "--create", "--json"],
        jsonCap.streams,
        { env: fx.env }
      );
      assert.notEqual(jsonRc, 0, `${item.name} (--json) must fail`);
      const parsed = JSON.parse(jsonCap.out());
      assert.equal(parsed.ok, false, item.name);
      assert.equal(parsed.reason, "invalid", item.name);
      assert.deepEqual(snapshotWithMtime(fx.configDir), before, `${item.name}: json disk untouched`);

      const textCap = captureStreams();
      const textRc = await runCli(
        ["remote", "identity", "--create"],
        textCap.streams,
        { env: fx.env }
      );
      assert.notEqual(textRc, 0, `${item.name} (text) must fail`);
      assert.equal(textCap.out(), "", item.name);
      assert.match(textCap.err(), /invalid/i, item.name);
      assert.deepEqual(snapshotWithMtime(fx.configDir), before, `${item.name}: text disk untouched`);
    } finally {
      fx.dispose();
    }
  }
});

test("INC2-RED-4: --create output never contains PRIVATE nor private key bytes", async () => {
  const fx = makeFixture();
  try {
    const jsonCap = captureStreams();
    assert.equal(
      await runCli(["remote", "identity", "--create", "--json"], jsonCap.streams, { env: fx.env }),
      0,
      jsonCap.err()
    );
    const loaded = loadNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(loaded.state, "present");
    const privToken = privateBodyToken(loaded.privateKeyPem);
    const privPrefix = privToken.slice(0, 24);
    const privSuffix = privToken.slice(-24);

    const textCap = captureStreams();
    assert.equal(
      await runCli(["remote", "identity", "--create"], textCap.streams, { env: fx.env }),
      0,
      textCap.err()
    );

    for (const combined of [
      `${jsonCap.out()}\n${jsonCap.err()}`,
      `${textCap.out()}\n${textCap.err()}`
    ]) {
      assert.equal(/private/i.test(combined), false, "must never emit PRIVATE");
      assert.equal(combined.includes(privToken), false, "must never emit private key");
      assert.equal(combined.includes(privPrefix), false, "must never emit private prefix");
      assert.equal(combined.includes(privSuffix), false, "must never emit private suffix");
      assert.equal(combined.includes(loaded.createdAt), false, "must emit exact 4 fields");
    }
  } finally {
    fx.dispose();
  }
});
