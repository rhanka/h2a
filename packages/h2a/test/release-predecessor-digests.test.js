/**
 * MR-07 (MCP reliability plan r3, INV-3): predecessor-digest completeness gate.
 *
 * Incident replayed: v0.98.12 was cut from the rc.39 tree while `next` already
 * carried rc.40 and rc.41 (PR #1006, #1020). The compiled allow-list
 * `PRIOR_SHIPPED_ENTRY_DIGESTS` shipped in the stable stopped at rc.39, so a
 * bridge pinned on rc.40 or rc.41 was refused at runtime. Nothing in release
 * CI looked at the published graph, so the release went out green.
 *
 * The gate reads the published release graph (npm packument: dist-tags and
 * publish times), selects every version published on `latest` or `next` that
 * is a predecessor of the candidate inside the compatibility window (published
 * in the last 14 days, the current `latest` and `next` carriers, and N-1),
 * downloads each tarball, verifies its integrity, recomputes the registry entry
 * digest from the tarball bytes, and fails when that digest is absent from the
 * allow-list compiled into the candidate tarball.
 *
 * Fixtures only: the release graph is `fixtures/release-graph/v0.98.12-incident.json`;
 * tarballs are built here in memory; the CLI case serves them from a loopback
 * HTTP server. No external network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import YAML from "yaml";

import {
  allowListDigests,
  checkPredecessorDigests,
  entryDigest,
  readTarFile,
  verifyIntegrity,
  windowVersions,
} from "../../../scripts/check-predecessor-digests.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const GATE = resolve(REPO_ROOT, "scripts", "check-predecessor-digests.mjs");
// Disposable labs live in the worktree's ignored .tmp/, never in /tmp.
const WORKTREE_TMP = resolve(REPO_ROOT, ".tmp");
const GRAPH = JSON.parse(readFileSync(join(HERE, "fixtures", "release-graph", "v0.98.12-incident.json"), "utf8"));

// ---------- fixture builders (fictitious descriptors, deterministic bytes) ----------

function tarHeader(name, size) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write("        ", 148, "ascii");
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}

function makeTgz(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text, "utf8");
    blocks.push(tarHeader(name, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

function integrityOf(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** A fictitious registry entry file for `id` at `version`. */
function entriesText(id, packageName, version) {
  return `${JSON.stringify({
    format: "fixture.registry.v1",
    entries: [{ id, publisher: { packageName, packageVersion: version }, transport: { kind: "stdio", command: "fixture-bin" } }],
  }, null, 2)}\n`;
}

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

function expectedDigest(id, packageName, version) {
  const entry = JSON.parse(entriesText(id, packageName, version)).entries[0];
  return createHash("sha256").update(canonical(entry), "utf8").digest("hex");
}

/** The candidate's compiled prior-table module carrying the allow-list for `versions`. */
function bridgeLockJs(versions) {
  const lines = [];
  for (const [packageName, pkg] of Object.entries(GRAPH.packages)) {
    for (const version of versions) {
      const digest = expectedDigest(pkg.id, packageName, version);
      lines.push(`    ["${digest}", { id: "${pkg.id}", packageName: "${packageName}", packageVersion: "${version}" }],`);
    }
  }
  return [
    'export const CURRENT_FIXTURE_MARKER = "0000000000000000000000000000000000000000000000000000000000000000";',
    "export const PRIOR_SHIPPED_ENTRY_DIGESTS = new Map([",
    ...lines,
    "]);",
    'export const AFTER_MAP = "1111111111111111111111111111111111111111111111111111111111111111";',
    "",
  ].join("\n");
}

/** Published tarballs and packuments for the whole fixture graph. */
function buildRegistry({ tamper = new Set() } = {}) {
  const tarballs = new Map();
  const packuments = {};
  for (const [packageName, pkg] of Object.entries(GRAPH.packages)) {
    const versions = {};
    for (const version of Object.keys(pkg.time)) {
      const bytes = makeTgz({
        "package/package.json": `${JSON.stringify({ name: packageName, version })}\n`,
        "package/registry/entries.v1.json": entriesText(pkg.id, packageName, version),
      });
      const url = `fixture://${packageName}/-/${version}.tgz`;
      const served = tamper.has(`${packageName}@${version}`)
        ? makeTgz({ "package/registry/entries.v1.json": entriesText(pkg.id, packageName, `${version}-tampered`) })
        : bytes;
      tarballs.set(url, served);
      versions[version] = { name: packageName, version, dist: { integrity: integrityOf(bytes), tarball: url } };
    }
    packuments[packageName] = { name: packageName, "dist-tags": pkg["dist-tags"], time: { created: "2026-01-01T00:00:00.000Z", ...pkg.time }, versions };
  }
  return { tarballs, packuments };
}

function runGate({ allowList, tamper } = {}) {
  const { tarballs, packuments } = buildRegistry({ tamper });
  const lines = [];
  return checkPredecessorDigests({
    candidate: GRAPH.candidate,
    allowed: allowListDigests(bridgeLockJs(allowList ?? GRAPH.candidateAllowList)),
    readPackument: async (name) => packuments[name],
    fetchTarball: async (url) => tarballs.get(url),
    now: new Date(GRAPH.now),
    days: GRAPH.windowDays,
    log: (line) => lines.push(line),
  }).then((summary) => ({ summary, output: lines.join("\n") }));
}

// ---------------------------------- tests ----------------------------------

test("MR-07 RED replay: the v0.98.12 release graph fails because the rc.40 and rc.41 digests are missing", async () => {
  const { summary, output } = await runGate();
  assert.equal(summary.failed, true, "a stable whose allow-list stops at rc.39 must not publish");
  const missing = summary.missing.map(({ name, version }) => `${name}@${version}`).sort();
  assert.deepEqual(missing, [
    "@sentropic/h2a@0.98.12-rc.40",
    "@sentropic/h2a@0.98.12-rc.41",
    "@sentropic/track@0.98.12-rc.40",
    "@sentropic/track@0.98.12-rc.41",
  ]);
  for (const entry of summary.missing) {
    const pkg = GRAPH.packages[entry.name];
    assert.equal(entry.digest, expectedDigest(pkg.id, entry.name, entry.version), "the digest is recomputed from the tarball bytes");
  }
  assert.match(output, /::error::@sentropic\/h2a@0\.98\.12-rc\.40 .*PRIOR_SHIPPED_ENTRY_DIGESTS/);
  assert.deepEqual(summary.unverified, []);
});

test("MR-07 GREEN: the same graph passes once every predecessor in the window carries its digest", async () => {
  const { summary, output } = await runGate({ allowList: [...GRAPH.candidateAllowList, "0.98.12-rc.40", "0.98.12-rc.41"] });
  assert.equal(summary.failed, false);
  assert.deepEqual(summary.missing, []);
  assert.equal(summary.checked, 10, "5 window versions x 2 packages: 0.98.11 (latest carrier), rc.38 to rc.41; rc.37 and 0.98.10 are outside");
  assert.ok(!output.includes("::error::"));
});

test("MR-07 window: predecessors published in the last 14 days, the latest and next carriers and N-1; never the candidate or newer", () => {
  const { packuments } = buildRegistry();
  const packument = packuments["@sentropic/h2a"];
  const now = new Date(GRAPH.now);
  // rc.37 (15 days old) and 0.98.10 (old, not a carrier) are outside; 0.98.11 is the latest carrier.
  assert.deepEqual(windowVersions(packument, "0.98.12", { now, days: 14 }), ["0.98.11", "0.98.12-rc.38", "0.98.12-rc.39", "0.98.12-rc.40", "0.98.12-rc.41"]);
  // An RC candidate: newer versions and the candidate itself are never predecessors; N-1 is kept even when old.
  const old = new Date("2027-03-01T00:00:00.000Z");
  assert.deepEqual(windowVersions(packument, "0.98.12-rc.40", { now: old, days: 14 }), ["0.98.11", "0.98.12-rc.39"]);
  // A version missing from `versions` (unpublished) is ignored even if `time` lists it.
  const unpublished = { ...packument, versions: { ...packument.versions } };
  delete unpublished.versions["0.98.12-rc.41"];
  assert.ok(!windowVersions(unpublished, "0.98.12", { now, days: 14 }).includes("0.98.12-rc.41"));
});

test("MR-07 verified tarballs: an integrity mismatch is a failure, never a pass", async () => {
  const { summary, output } = await runGate({
    allowList: [...GRAPH.candidateAllowList, "0.98.12-rc.40", "0.98.12-rc.41"],
    tamper: new Set(["@sentropic/track@0.98.12-rc.40"]),
  });
  assert.equal(summary.failed, true);
  assert.deepEqual(summary.unverified.map(({ name, version }) => `${name}@${version}`), ["@sentropic/track@0.98.12-rc.40"]);
  assert.match(output, /::error::@sentropic\/track@0\.98\.12-rc\.40 .*integrity/);
});

test("MR-07 primitives: tar read, integrity, entry digest and allow-list parsing", () => {
  const text = entriesText("sentropic.h2a", "@sentropic/h2a", "0.98.12-rc.40");
  const tgz = makeTgz({ "package/a.txt": "x", "package/registry/entries.v1.json": text });
  assert.equal(readTarFile(tgz, "package/registry/entries.v1.json").toString("utf8"), text);
  assert.equal(readTarFile(tgz, "package/missing.json"), null);
  assert.equal(verifyIntegrity(tgz, integrityOf(tgz)), true);
  assert.equal(verifyIntegrity(tgz, integrityOf(Buffer.from("other"))), false);
  assert.equal(verifyIntegrity(tgz, undefined), false);
  assert.equal(entryDigest(text), expectedDigest("sentropic.h2a", "@sentropic/h2a", "0.98.12-rc.40"));
  const allowed = allowListDigests(bridgeLockJs(["0.98.11"]));
  assert.equal(allowed.size, 2, "only the digests inside the PRIOR_SHIPPED_ENTRY_DIGESTS map");
  assert.ok(!allowed.has("1".repeat(64)) && !allowed.has("0".repeat(64)));
  assert.throws(() => allowListDigests("export const X = 1;"), /PRIOR_SHIPPED_ENTRY_DIGESTS/);
});

test("MR-07 CLI: reads candidate tarballs, fetches the graph over the registry protocol and exits 1 on the incident", async () => {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const lab = mkdtempSync(join(WORKTREE_TMP, "mr07-"));
  const { tarballs, packuments } = buildRegistry();
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url.slice(1));
    const tgz = tarballs.get(`fixture://${path}`);
    if (tgz) return res.end(tgz);
    const doc = packuments[path];
    if (!doc) { res.statusCode = 404; return res.end("{}"); }
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify(doc).replaceAll("fixture://", `http://127.0.0.1:${server.address().port}/`));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const dir = join(lab, "dist-tarballs");
    mkdirSync(dir);
    const write = (allowList, tablePath = "package/dist/registry/prior-shipped-entry-digests.js") => {
      writeFileSync(join(dir, "sentropic-h2a-0.98.12.tgz"), makeTgz({
        "package/package.json": JSON.stringify({ name: "@sentropic/h2a", version: "0.98.12" }),
        [tablePath]: bridgeLockJs(allowList),
      }));
      writeFileSync(join(dir, "sentropic-h2a-runtime-0.98.12.tgz"), makeTgz({
        "package/package.json": JSON.stringify({ name: "@sentropic/h2a-runtime", version: "0.98.12" }),
      }));
    };
    const run = () => new Promise((done) => {
      const child = spawn(process.execPath, [GATE, "--tarballs", dir, "--now", GRAPH.now], {
        env: { ...process.env, npm_config_registry: `http://127.0.0.1:${server.address().port}/` },
      });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { out += chunk; });
      child.on("close", (code) => done({ code, out }));
    });
    write(GRAPH.candidateAllowList);
    const red = await run();
    assert.equal(red.code, 1, red.out);
    assert.match(red.out, /@sentropic\/h2a@0\.98\.12-rc\.41/);
    write([...GRAPH.candidateAllowList, "0.98.12-rc.40", "0.98.12-rc.41"]);
    const green = await run();
    assert.equal(green.code, 0, green.out);
    // C2 fallback: a pre-thin candidate keeping the table inside
    // bridge-lock.js (no prior-shipped-entry-digests.js) still gates green.
    write([...GRAPH.candidateAllowList, "0.98.12-rc.40", "0.98.12-rc.41"], "package/dist/registry/bridge-lock.js");
    const legacy = await run();
    assert.equal(legacy.code, 0, legacy.out);
  } finally {
    server.close();
    rmSync(lab, { recursive: true, force: true });
  }
});

test("MR-07 wiring: the release publish job runs the gate on the verified tarballs before any npm publish", () => {
  const release = YAML.parse(readFileSync(resolve(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8"));
  const steps = release.jobs.publish.steps;
  const gate = steps.findIndex((step) => /check-predecessor-digests\.mjs --tarballs dist-tarballs/.test(step.run ?? ""));
  const verify = steps.findIndex((step) => /sha256sum --check/.test(step.run ?? ""));
  const firstPublish = steps.findIndex((step) => /npm publish /.test(step.run ?? ""));
  assert.ok(gate > verify && verify >= 0, "the gate reads tarballs only after their sha256 check");
  assert.ok(firstPublish > gate, "the gate runs before the first npm publish");
  assert.equal(steps[gate].if, undefined, "the gate is unconditional");
});
