import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCli } from "../dist/index.js";

const FIXTURE_TGZ = fileURLToPath(new URL("./fixtures/sentropic-h2a-0.98.0.tgz", import.meta.url));
const EXPECTED_SHA256 = "3de15d2ebce30ef5b27748ad06696844980c3c3d2ac5dfd4c6f5f7ff8c66d9a3";
const INCIDENT_BYTES = readFileSync(fileURLToPath(new URL("./fixtures/pilot-mcp.json.pre-incident", import.meta.url)));
assert.equal(createHash("sha256").update(INCIDENT_BYTES).digest("hex"), "51ee038c1d07c8354c3de1992e7b698d363388de32fe136cc7640d11ad19a303");

async function load0980Cli() {
  const content = readFileSync(FIXTURE_TGZ);
  const actualHash = createHash("sha256").update(content).digest("hex");
  assert.equal(actualHash, EXPECTED_SHA256, "0.98.0 fixture SHA256 integrity check");
  const targetDir = fileURLToPath(new URL("../../../.qual-tmp/h2a-v0980", import.meta.url));
  mkdirSync(targetDir, { recursive: true });
  execFileSync("tar", ["-xzf", FIXTURE_TGZ, "-C", targetDir]);
  const entryPath = join(targetDir, "package", "dist", "index.js");
  const mod = await import(pathToFileURL(entryPath).href);
  process.on("exit", () => {
    try { rmSync(targetDir, { recursive: true, force: true }); } catch {}
  });
  return { runCli0980: mod.runCli, targetDir };
}

const { runCli0980, targetDir: targetDir0980 } = await load0980Cli();

const healthy = () => ({ ok: true, hosts: [{ host: "claude", ok: true, unrepaired: [] }] });
function setup(path, extra = []) {
  let stderr = "";
  const code = runCli(["host", "setup", "--host", "claude", "--write", path, ...extra], {
    stdout: { write() {} }, stderr: { write(text) { stderr += text; } }
  }, { doctorHostInstallations: healthy });
  return { code, stderr };
}

test("host setup preserves sample-graph, Track and every byte outside the h2a value, with a backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-config-preserve-"));
  try {
    const path = join(dir, "host.json");
    const prefix = '{\r\n "theme" : "雪", "mcpServers" : { "sample-graph" : { "command" : "npx", "args" : ["sample-graph"] }, "track-mcp": {"command":"track-mcp"}, "h2a" : ';
    const suffix = ' , "immo" : { "command" : "immo" } }\r\n}\r\n';
    const original = prefix + '{"command":"old-h2a"}' + suffix;
    writeFileSync(path, original, { mode: 0o640 });
    assert.equal(setup(path).code, 0);
    const written = readFileSync(path, "utf8");
    assert.ok(written.startsWith(prefix));
    assert.ok(written.endsWith(suffix));
    assert.equal(JSON.parse(written).mcpServers["sample-graph"].command, "npx");
    assert.equal(JSON.parse(written).mcpServers["track-mcp"].command, "track-mcp");
    assert.equal(statSync(path).mode & 0o777, 0o640, "existing mode is preserved");
    const backups = readdirSync(dir).filter(name => name.startsWith("host.json.backup-"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(dir, backups[0]), "utf8"), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("host setup refuses a git-tracked config unless --allow-tracked is explicit", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-config-tracked-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    const path = join(dir, ".mcp.json");
    const original = INCIDENT_BYTES;
    writeFileSync(path, original, { mode: 0o640 });
    execFileSync("git", ["-C", dir, "add", ".mcp.json"]);
    assert.equal(setup(path).code, 2);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(setup(path, ["--allow-tracked"]).code, 0);
    const written = readFileSync(path, "utf8");
    assert.deepEqual(JSON.parse(written).mcpServers["sample-graph"], JSON.parse(original.toString("utf8")).mcpServers["sample-graph"]);
    const foreignEnd = original.toString("utf8").lastIndexOf("\n  }");
    assert.ok(written.startsWith(original.toString("utf8").slice(0, foreignEnd)), "all original foreign bytes are preserved");
    assert.equal(statSync(path).mode & 0o777, 0o640);
    const backups = readdirSync(dir).filter(name => name.startsWith(".mcp.json.backup-"));
    assert.equal(backups.length, 1);
    assert.deepEqual(readFileSync(join(dir, backups[0])), original);
    console.log(`R6 explicit write: trackedRefusal=2 allowTracked=0 foreignBytesEqual=true mode=640 backupBytesEqual=true`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("host setup refuses malformed and ambiguous configs even with --force", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-config-invalid-"));
  try {
    for (const original of ['{broken', '{"mcpServers":{},"mcpServers":{"sample-graph":{}}}']) {
      const path = join(dir, "host.json");
      writeFileSync(path, original);
      assert.equal(setup(path, ["--force"]).code, 2);
      assert.equal(readFileSync(path, "utf8"), original);
    }
    assert.equal(existsSync(join(dir, "host.json.backup")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("host setup refuses undecodable UTF-8 instead of changing foreign bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-config-encoding-"));
  try {
    const path = join(dir, "host.json");
    const original = Buffer.concat([Buffer.from('{"foreign":"'), Buffer.from([0xff]), Buffer.from('","mcpServers":{}}')]);
    writeFileSync(path, original);
    assert.equal(setup(path).code, 2);
    assert.deepEqual(readFileSync(path), original);
    assert.deepEqual(readdirSync(dir), ["host.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("published 0.98.0 writer removes Track and reformats JSON while preserving the foreign server; candidate preserves foreign bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-config-repro-"));
  try {
    const path0980 = join(dir, "host-0980.json");
    const pathCandidate = join(dir, "host-candidate.json");

    // Synthetic fixture containing sample-graph and standalone track-mcp.
    const original = '{\r\n  "mcpServers" : {\r\n    "sample-graph" : {\r\n      "command": "npx",\r\n      "args": ["sample-graph"]\r\n    },\r\n    "track-mcp": {\r\n      "command": "track-mcp"\r\n    },\r\n    "h2a": {\r\n      "command": "old-h2a"\r\n    }\r\n  }\r\n}\r\n';

    // 1. Execute the published 0.98.0 runCli module with a healthy doctor seam.
    writeFileSync(path0980, original, { mode: 0o640 });
    let out0980 = "", err0980 = "";
    const code0980 = runCli0980(
      ["host", "setup", "--host", "claude", "--write", path0980],
      { stdout: { write(s) { out0980 += s; } }, stderr: { write(s) { err0980 += s; } }, cwd: () => dir },
      { doctorHostInstallations: () => ({ ok: true, hosts: [{ host: "claude", ok: true, unrepaired: [] }] }) }
    );
    assert.equal(code0980, 0);
    const written0980 = readFileSync(path0980, "utf8");
    const parsed0980 = JSON.parse(written0980);
    // 0.98.0 destroys standalone track-mcp entry silently
    assert.equal(parsed0980.mcpServers["track-mcp"], undefined, "0.98.0 binary deleted standalone track-mcp entry");
    // 0.98.0 reformats the entire file and destroys CRLF line endings
    assert.notEqual(written0980, original);
    assert.equal(written0980.includes("\r\n"), false, "0.98.0 stripped CRLF line endings");
    // 0.98.0 creates zero backups
    const backups0980 = readdirSync(dir).filter(name => name.startsWith("host-0980.json.backup-"));
    assert.equal(backups0980.length, 0, "0.98.0 created no backup");

    // 2. Exact pre-incident bytes supplied from pilot-repo at pinned.
    const pathConsumer0980 = join(dir, "host-consumer-0980.json");
    const consumerOriginal = INCIDENT_BYTES.toString("utf8");
    writeFileSync(pathConsumer0980, consumerOriginal, { mode: 0o600 });
    const codeConsumer0980 = runCli0980(
      ["host", "setup", "--host", "claude", "--write", pathConsumer0980],
      { stdout: { write() {} }, stderr: { write() {} }, cwd: () => dir },
      { doctorHostInstallations: () => ({ ok: true, hosts: [{ host: "claude", ok: true, unrepaired: [] }] }) }
    );
    assert.equal(codeConsumer0980, 0);
    const writtenConsumer0980 = readFileSync(pathConsumer0980, "utf8");
    const parsedConsumer0980 = JSON.parse(writtenConsumer0980);
    // Under 0.98.0 host setup, sample-graph is NOT deleted (foreignPreserved: true), but file is reformatted without backup
    assert.deepEqual(parsedConsumer0980.mcpServers["sample-graph"], JSON.parse(consumerOriginal).mcpServers["sample-graph"]);
    const backupsConsumer0980 = readdirSync(dir).filter(name => name.startsWith("host-consumer-0980.json.backup-"));
    assert.equal(backupsConsumer0980.length, 0, "0.98.0 created no backup on consumer fixture");
    console.log("R6 0.98.0 direct writer: exactInput=true foreignDestroyed=false backupCount=0");

    // 3. Candidate behavior on the exact same evidenced fixture
    writeFileSync(pathCandidate, original, { mode: 0o640 });
    assert.equal(setup(pathCandidate).code, 0);
    const writtenCandidate = readFileSync(pathCandidate, "utf8");
    const parsedCandidate = JSON.parse(writtenCandidate);
    // Candidate preserves both foreign entries: sample-graph AND track-mcp
    assert.deepEqual(parsedCandidate.mcpServers["sample-graph"], { command: "npx", args: ["sample-graph"] });
    assert.deepEqual(parsedCandidate.mcpServers["track-mcp"], { command: "track-mcp" });
    // Candidate preserves CRLF line endings and surrounding bytes
    assert.ok(writtenCandidate.includes("\r\n"));
    assert.ok(writtenCandidate.includes('"sample-graph"'));
    assert.ok(writtenCandidate.includes('"track-mcp"'));
    assert.equal(statSync(pathCandidate).mode & 0o777, 0o640, "candidate preserves file mode");
    // Candidate creates an exact backup
    const backupsCandidate = readdirSync(dir).filter(name => name.startsWith("host-candidate.json.backup-"));
    assert.equal(backupsCandidate.length, 1, "candidate created exact backup");
    assert.equal(readFileSync(join(dir, backupsCandidate[0]), "utf8"), original);

    // 4. Candidate behavior on the same exact incident fixture.
    const pathConsumerCandidate = join(dir, "host-consumer-candidate.json");
    writeFileSync(pathConsumerCandidate, consumerOriginal, { mode: 0o600 });
    assert.equal(setup(pathConsumerCandidate).code, 0);
    const writtenConsumerCandidate = readFileSync(pathConsumerCandidate, "utf8");
    const parsedConsumerCandidate = JSON.parse(writtenConsumerCandidate);
    assert.deepEqual(parsedConsumerCandidate.mcpServers["sample-graph"], JSON.parse(consumerOriginal).mcpServers["sample-graph"]);
    assert.ok(writtenConsumerCandidate.includes("@example/sample-graph@0.23.1"));
    const backupsConsumerCandidate = readdirSync(dir).filter(name => name.startsWith("host-consumer-candidate.json.backup-"));
    assert.equal(backupsConsumerCandidate.length, 1, "candidate created exact backup for consumer fixture");
    assert.equal(readFileSync(join(dir, backupsConsumerCandidate[0]), "utf8"), consumerOriginal);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (targetDir0980 && existsSync(targetDir0980)) {
      rmSync(targetDir0980, { recursive: true, force: true });
    }
  }
});

