import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { runLauncher, type AgentEnv } from "./agent-launch.js";
import { clearIncident, consultIncident, publishIncident } from "./incident.js";
mkdirSync(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), { recursive: true });
const ROOT = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), "v03-incident-"));
const BIN = join(ROOT, "agent-bin");
mkdirSync(BIN, { recursive: true });
const [GH, GIT] = ["gh", "git"].map((name) => join(ROOT, name));
for (const file of [GH, GIT, join(BIN, "gh")]) writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
let seq = 0;
function freshRuntime(): { runtime: string; root: string; env: AgentEnv } {
  const runtime = join(ROOT, `runtime-${seq++}`);
  mkdirSync(runtime, { mode: 0o700 });
  chmodSync(runtime, 0o700);
  const env: AgentEnv = { PATH: "/usr/bin:/bin", HOME: join(ROOT, "home"), XDG_RUNTIME_DIR: runtime,
    H2A_DESKTOP_GITHUB: "1", H2A_AGENT_BIN: BIN, H2A_REAL_GH: GH, H2A_REAL_GIT: GIT };
  return { runtime, root: join(runtime, "h2a", "desktop-github"), env }; }
type Probe = { status: number; reason?: string; calls: number };
function launch(env: AgentEnv, probe: Probe, spawnCode = 0) {
  const lines: string[] = [];
  let spawns = 0;
  const code = runLauncher(["gh", "pr", "list"], env, {
    check: () => { probe.calls++; return { status: probe.status, reason: probe.reason }; },
    spawn: () => { spawns++; return spawnCode; }, notify: (line) => lines.push(line) });
  return { code, lines, spawns: () => spawns }; }
function recover(env: AgentEnv, probe: Probe, args: string[] = []) {
  const lines: string[] = [];
  const code = runLauncher(["recover", ...args], env, {
    check: () => { probe.calls++; return { status: probe.status, reason: probe.reason }; },
    spawn: () => 0, notify: (line) => lines.push(line) });
  return { code, lines }; }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function expectValidIncident(root: string, reason: string) {
  const raw = readFileSync(join(root, "incident.json"), "utf8");
  const data = JSON.parse(raw) as Record<string, unknown>;
  expect(Object.keys(data).sort()).toEqual(["incidentId", "openedAt", "reason", "state", "version"]);
  expect([data.version, data.state, data.reason]).toEqual([1, "open", reason]);
  expect(data.incidentId).toMatch(UUID);
  expect(data.openedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  expect(statSync(root).mode & 0o777).toBe(0o700);
  expect(statSync(join(root, "incident.json")).mode & 0o777).toBe(0o600);
  return data; }
it("thirtyFailuresProduceOneIncident", async () => {
  const { root, env } = freshRuntime();
  const runner = join(ROOT, "race-runner.ts");
  const launchTs = fileURLToPath(new URL("./agent-launch.ts", import.meta.url));
  writeFileSync(runner, [
    `import { runLauncher } from ${JSON.stringify(launchTs)};`,
    "const code = runLauncher([\"gh\", \"pr\", \"list\"], { ...process.env }, {",
    "  check: () => ({ status: 75, reason: \"KEYRING_LOCKED\" }),",
    "  spawn: () => { console.log(\"CONSUMER_SPAWNED\"); return 0; },",
    "  notify: (line) => console.log(line) });",
    "process.exit(code);", ""].join("\n"));
  const tsx = fileURLToPath(new URL("../../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
  const runOne = (): Promise<{ code: number; out: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [tsx, runner],
      { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("close", (code) => resolve({ code: code ?? -1, out })); });
  const results = await Promise.all(Array.from({ length: 30 }, runOne));
  // Nonblocking lock: the winner opens (75); a loser that finds the incident
  // already open suspends (75), a loser that finds the lock busy fails
  // closed (78). No loser may spawn the consumer or open a second incident.
  expect(results.every((r) => r.code === 75 || r.code === 78)).toBe(true);
  const allLines = results.flatMap((r) => r.out.split("\n"));
  const notices = allLines.filter((l) => l.startsWith("GITHUB_DESKTOP_INCIDENT_OPENED"));
  expect(notices).toHaveLength(1);
  expect(allLines.filter((l) => l === "GITHUB_DESKTOP_SUSPENDED"
    || l === "INCIDENT_STATE_INVALID")).toHaveLength(29);
  expect(allLines.filter((l) => l === "CONSUMER_SPAWNED")).toHaveLength(0);
  expect(readdirSync(root).sort()).toEqual([".incident.lock", "incident.json"]);
  const data = expectValidIncident(root, "KEYRING_LOCKED");
  expect(notices[0]).toBe(`GITHUB_DESKTOP_INCIDENT_OPENED ${data.incidentId} KEYRING_LOCKED`); }, 60000);
it("openIncidentSkipsDesktopAndGithub", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  const codes: number[] = [];
  let spawns = 0;
  const lines: string[] = [];
  for (let i = 0; i < 101; i++) codes.push(runLauncher(["gh", "pr", "list"], env, {
    check: () => { probe.calls++; return { status: probe.status, reason: probe.reason }; },
    spawn: () => { spawns++; return 0; }, notify: (line) => lines.push(line) }));
  expect(codes).toEqual(Array(101).fill(75));
  expect([probe.calls, spawns]).toEqual([1, 0]);
  expect(lines).toHaveLength(101);
  expect(lines[0]).toMatch(/^GITHUB_DESKTOP_INCIDENT_OPENED [0-9a-f-]{36} KEYRING_LOCKED$/);
  expect(lines.slice(1)).toEqual(Array(100).fill("GITHUB_DESKTOP_SUSPENDED"));
  expectValidIncident(root, "KEYRING_LOCKED"); });
it("failedRecoveryPreservesIncident", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  expect(launch(env, probe).code).toBe(75);
  const before = readFileSync(join(root, "incident.json"));
  const refused = recover(env, probe);
  expect([refused.code, probe.calls]).toEqual([75, 2]);
  expect(readFileSync(join(root, "incident.json")).equals(before)).toBe(true);
  expect(consultIncident(root).kind).toBe("open"); });
it("successfulRecoveryAllowsNextOperation", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_TIMEOUT", calls: 0 };
  expect(launch(env, probe).code).toBe(75);
  probe.status = 0; probe.reason = undefined;
  const done = recover(env, probe);
  expect([done.code, done.lines]).toEqual([0, ["GITHUB_DESKTOP_RECOVERED"]]);
  expect(existsSync(join(root, "incident.json"))).toBe(false);
  const next = launch(env, probe);
  expect([next.code, next.spawns()]).toEqual([0, 1]); });
it("corruptIncidentFailsClosed", () => {
  const valid = { version: 1, incidentId: "123e4567-e89b-42d3-a456-426614174000",
    openedAt: "2026-12-15T00:00:00.000Z", reason: "KEYRING_LOCKED", state: "open" };
  const cases: ((root: string) => void)[] = [
    (root) => writeFileSync(join(root, "incident.json"), "not json\n", { mode: 0o600 }),
    (root) => writeFileSync(join(root, "incident.json"),
      `${JSON.stringify({ ...valid, extra: 1 })}\n`, { mode: 0o600 }),
    (root) => { writeFileSync(join(root, "incident.json"), `${JSON.stringify(valid)}\n`, { mode: 0o600 });
      chmodSync(join(root, "incident.json"), 0o644); },
    (root) => { writeFileSync(join(root, "target.json"), `${JSON.stringify(valid)}\n`, { mode: 0o600 });
      symlinkSync(join(root, "target.json"), join(root, "incident.json")); },
    (root) => writeFileSync(join(root, "incident.json"),
      `${JSON.stringify({ ...valid, openedAt: "2026-02-30T00:00:00.000Z" })}\n`, { mode: 0o600 }),
    (root) => writeFileSync(join(root, "incident.json"),
      `${JSON.stringify({ ...valid, openedAt: "2026-02-29T00:00:00.000Z" })}\n`, { mode: 0o600 }),
    (root) => writeFileSync(join(root, "incident.json"),
      `${JSON.stringify({ ...valid, openedAt: "2026-12-15T24:00:00.000Z" })}\n`, { mode: 0o600 }),
    (root) => writeFileSync(join(root, "incident.json"),
      `${JSON.stringify(valid)}\n${" ".repeat(5000)}`, { mode: 0o600 }) ];
  for (const spoil of cases) {
    const { env, root, runtime } = freshRuntime();
    mkdirSync(dirname(root), { mode: 0o700 });
    mkdirSync(root, { mode: 0o700 });
    chmodSync(runtime, 0o700);
    chmodSync(dirname(root), 0o700);
    chmodSync(root, 0o700);
    spoil(root);
    const probe: Probe = { status: 0, calls: 0 };
    const run = launch(env, probe);
    expect([run.code, probe.calls, run.spawns(), run.lines]).toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]); } });
it("ordinaryGithubFailureDoesNotOpenIncident", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 0, calls: 0 };
  const run = launch(env, probe, 3);
  expect([run.code, run.spawns(), existsSync(join(root, "incident.json"))]).toEqual([3, 1, false]);
  expect(consultIncident(root)).toEqual({ kind: "absent" }); });
it("secondPublisherLosesWithoutReplacingIncident", () => {
  const { root } = freshRuntime();
  const first = publishIncident(root, "KEYRING_UNAVAILABLE");
  const second = publishIncident(root, "KEYRING_LOCKED");
  expect([first.kind, second.kind]).toEqual(["opened", "exists"]);
  const sameId = second.kind === "exists" && first.kind === "opened"
    && second.incident.incidentId === first.incident.incidentId;
  expect(sameId).toBe(true);
  expectValidIncident(root, "KEYRING_UNAVAILABLE"); });
it("nonTemporaryProbeRefusalOpensNoIncident", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 78, calls: 0 };
  const run = launch(env, probe);
  expect([run.code, run.spawns(), existsSync(join(root, "incident.json"))]).toEqual([78, 0, false]); });
it("symlinkedParentRefusedBeforeProbe", () => {
  const { env, runtime } = freshRuntime();
  const target = join(ROOT, `target-${seq++}`);
  mkdirSync(join(target, "desktop-github"), { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  chmodSync(join(target, "desktop-github"), 0o700);
  const valid = `${JSON.stringify({ version: 1, incidentId: "123e4567-e89b-42d3-a456-426614174000",
    openedAt: "2026-12-15T00:00:00.000Z", reason: "KEYRING_LOCKED", state: "open" })}\n`;
  writeFileSync(join(target, "desktop-github", "incident.json"), valid, { mode: 0o600 });
  symlinkSync(target, join(runtime, "h2a"));
  const probe: Probe = { status: 0, calls: 0 };
  const run = launch(env, probe);
  expect([run.code, probe.calls, run.spawns(), run.lines]).toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]); });
it("absentRuntimeNotRecreated", () => {
  const { env: base } = freshRuntime();
  const runtime = join(ROOT, `missing-runtime-${seq++}`);
  const env: AgentEnv = { ...base, XDG_RUNTIME_DIR: runtime };
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  const run = launch(env, probe);
  expect([run.code, probe.calls, run.spawns(), run.lines]).toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]);
  expect(existsSync(runtime)).toBe(false); });
it("looseParentRefusedBeforeProbe", () => {
  const { env, runtime } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  expect(launch(env, probe).code).toBe(75);
  chmodSync(join(runtime, "h2a"), 0o755);
  const unlocked: Probe = { status: 0, calls: 0 };
  const run = launch(env, unlocked);
  expect([run.code, unlocked.calls, run.spawns(), run.lines]).toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]); });
it("clearWithNullNeverDeletesIncident", () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const cleared = clearIncident(root, null);
  expect(cleared.kind).not.toBe("cleared");
  const seen = consultIncident(root);
  expect(seen.kind === "open" && opened.kind === "opened"
    && seen.incident.incidentId === opened.incident.incidentId).toBe(true); });
it("recoveryDoesNotDeleteNewerIncidentAfterAbsentObservation", () => {
  const { env, root } = freshRuntime();
  const lines: string[] = [];
  let newerId = "";
  const code = runLauncher(["recover"], env, {
    check: () => { const opened = publishIncident(root, "KEYRING_UNAVAILABLE");
      if (opened.kind === "opened") newerId = opened.incident.incidentId;
      return { status: 0, reason: undefined }; },
    spawn: () => 0, notify: (line) => lines.push(line) });
  expect([code, lines]).toEqual([75, ["GITHUB_DESKTOP_SUSPENDED"]]);
  const seen = consultIncident(root);
  expect(seen.kind === "open" && seen.incident.incidentId === newerId && newerId !== "").toBe(true); });
it("recoveryDoesNotDeleteNewerIncidentAfterObservedCleared", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  expect(launch(env, probe).code).toBe(75);
  const first = consultIncident(root);
  const firstId = first.kind === "open" ? first.incident.incidentId : "";
  const lines: string[] = [];
  let newerRaw = "";
  const code = runLauncher(["recover"], env, {
    check: () => { clearIncident(root, firstId);
      const opened = publishIncident(root, "KEYRING_TIMEOUT");
      if (opened.kind === "opened") newerRaw = readFileSync(join(root, "incident.json"), "utf8");
      return { status: 0, reason: undefined }; },
    spawn: () => 0, notify: (line) => lines.push(line) });
  expect([code, lines]).toEqual([75, ["GITHUB_DESKTOP_SUSPENDED"]]);
  expect(readFileSync(join(root, "incident.json"), "utf8")).toBe(newerRaw); });
it("fifoIncidentFailsClosedWithoutBlocking", () => {
  const { env, root, runtime } = freshRuntime();
  mkdirSync(dirname(root), { mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  chmodSync(runtime, 0o700);
  chmodSync(dirname(root), 0o700);
  chmodSync(root, 0o700);
  expect(spawnSync("mkfifo", [join(root, "incident.json")]).status).toBe(0);
  const probe: Probe = { status: 0, calls: 0 };
  const run = launch(env, probe);
  expect([run.code, probe.calls, run.spawns(), run.lines]).toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]); });
it("exactModesRefusedWith78", () => {
  const valid = { version: 1, incidentId: "123e4567-e89b-42d3-a456-426614174000",
    openedAt: "2026-12-15T00:00:00.000Z", reason: "KEYRING_LOCKED", state: "open" };
  const chmods: ((p: { root: string; runtime: string }) => string[])[] = [
    ({ root }) => { chmodSync(root, 0o500); return [root]; },
    ({ root }) => { chmodSync(dirname(root), 0o500); return [dirname(root)]; },
    ({ runtime }) => { chmodSync(runtime, 0o500); return [runtime]; },
    ({ root }) => { chmodSync(join(root, "incident.json"), 0o400);
      return [join(root, "incident.json")]; } ];
  for (const spoil of chmods) {
    const { env, root, runtime } = freshRuntime();
    mkdirSync(dirname(root), { mode: 0o700 });
    mkdirSync(root, { mode: 0o700 });
    chmodSync(runtime, 0o700);
    chmodSync(dirname(root), 0o700);
    chmodSync(root, 0o700);
    writeFileSync(join(root, "incident.json"), `${JSON.stringify(valid)}\n`, { mode: 0o600 });
    const touched = spoil({ root, runtime });
    try {
      const probe: Probe = { status: 0, calls: 0 };
      const run = launch(env, probe);
      expect([run.code, probe.calls, run.spawns(), run.lines])
        .toEqual([78, 0, 0, ["INCIDENT_STATE_INVALID"]]);
      expect(consultIncident(root).kind).toBe("invalid"); }
    finally {
      for (const path of touched) chmodSync(path, path.endsWith("incident.json") ? 0o600 : 0o700); } } });
it("heldLockBlocksPublishAndClearWithoutTouchingIncident", () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  const before = readFileSync(join(root, "incident.json"));
  const lock = join(root, ".incident.lock");
  const heldFd = openSync(lock, "w+", 0o600);
  const flockTool = ["/usr/bin/flock", "/bin/flock"].find((tool) => existsSync(tool)) ?? "";
  const held = spawnSync(flockTool, ["--exclusive", "--nonblock", "3"],
    { stdio: ["ignore", "ignore", "ignore", heldFd], env: {} });
  expect(held.status).toBe(0);
  const busyStart = Date.now();
  expect(clearIncident(root, id).kind).toBe("invalid");
  expect(publishIncident(root, "KEYRING_TIMEOUT").kind).toBe("invalid");
  // Nonblocking: a busy lock answers at once, never after a bounded wait.
  expect(Date.now() - busyStart).toBeLessThan(1000);
  expect(readFileSync(join(root, "incident.json")).equals(before)).toBe(true);
  closeSync(heldFd);
  expect(clearIncident(root, id).kind).toBe("cleared");
  expect(existsSync(join(root, "incident.json"))).toBe(false); }, 60000);
it("recoveryInterleavingLeavesNewerIncidentAndSuspends", () => {
  const { env, root } = freshRuntime();
  const probe: Probe = { status: 75, reason: "KEYRING_LOCKED", calls: 0 };
  expect(launch(env, probe).code).toBe(75);
  const first = consultIncident(root);
  const firstId = first.kind === "open" ? first.incident.incidentId : "";
  const lines: string[] = [];
  let newerRaw = "";
  let secondKind = "";
  const code = runLauncher(["recover"], env, {
    check: () => { expect(clearIncident(root, firstId).kind).toBe("cleared");
      const opened = publishIncident(root, "KEYRING_TIMEOUT");
      if (opened.kind === "opened") newerRaw = readFileSync(join(root, "incident.json"), "utf8");
      secondKind = publishIncident(root, "KEYRING_UNAVAILABLE").kind;
      return { status: 0, reason: undefined }; },
    spawn: () => 0, notify: (line) => lines.push(line) });
  expect([code, lines, secondKind]).toEqual([75, ["GITHUB_DESKTOP_SUSPENDED"], "exists"]);
  expect(readFileSync(join(root, "incident.json"), "utf8")).toBe(newerRaw);
  const next: Probe = { status: 0, calls: 0 };
  const run = launch(env, next);
  expect([run.code, next.calls, run.spawns()]).toEqual([75, 0, 0]); });
it("clearRevalidatesIncidentReplacedAfterInitialVerification", () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  const replacement = { version: 1, incidentId: "223e4567-e89b-42d3-a456-426614174001",
    openedAt: "2026-12-15T00:00:00.000Z", reason: "KEYRING_TIMEOUT", state: "open" };
  const rawY = `${JSON.stringify(replacement)}\n`;
  // The hook runs between the initial identity verification and the
  // under-lock revalidation: it replaces X with Y at exactly that point.
  const cleared = clearIncident(root, id, { afterInitialVerification: () => {
    unlinkSync(join(root, "incident.json"));
    writeFileSync(join(root, "incident.json"), rawY, { mode: 0o600 }); } });
  expect(cleared.kind).toBe("mismatch");
  expect(readFileSync(join(root, "incident.json"), "utf8")).toBe(rawY); });
it("clearRevalidatesCorruptReplacementAfterInitialVerification", () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  // Same interleaving point, corrupt replacement: only the under-lock
  // revalidation can answer "invalid" (a blind rename-and-restore would
  // answer "mismatch"), so the result kind pins the revalidation itself.
  const cleared = clearIncident(root, id, { afterInitialVerification: () => {
    unlinkSync(join(root, "incident.json"));
    writeFileSync(join(root, "incident.json"), "garbage\n", { mode: 0o600 }); } });
  expect(cleared.kind).toBe("invalid");
  expect(readFileSync(join(root, "incident.json"), "utf8")).toBe("garbage\n"); });
it("crashedHolderLockDoesNotBlockRecovery", async () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  const holder = join(ROOT, `holder-${seq++}.mjs`);
  const ready = join(ROOT, `holder-ready-${seq++}`);
  writeFileSync(holder, [
    "import { spawnSync } from \"node:child_process\";",
    "import { openSync, writeFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "const [root, ready, tool] = process.argv.slice(2);",
    "const fd = openSync(join(root, \".incident.lock\"), \"w+\", 0o600);",
    "const locked = spawnSync(tool, [\"--exclusive\", \"--nonblock\", \"3\"],",
    "  { stdio: [\"ignore\", \"ignore\", \"ignore\", fd], env: {} });",
    "if (locked.status !== 0) process.exit(2);",
    "writeFileSync(ready, \"ready\\n\");",
    "setInterval(() => undefined, 1000);", ""].join("\n"));
  const flockTool = ["/usr/bin/flock", "/bin/flock"].find((tool) => existsSync(tool)) ?? "";
  const child = spawn(process.execPath, [holder, root, ready, flockTool], { stdio: "ignore" });
  const closed = new Promise<number | null>((done) => child.on("close", done));
  for (let i = 0; i < 200 && !existsSync(ready); i++)
    await new Promise((done) => setTimeout(done, 25));
  expect(existsSync(ready)).toBe(true);
  const before = readFileSync(join(root, "incident.json"));
  const busyStart = Date.now();
  expect(clearIncident(root, id).kind).toBe("invalid");
  expect(Date.now() - busyStart).toBeLessThan(1000);
  expect(readFileSync(join(root, "incident.json")).equals(before)).toBe(true);
  child.kill("SIGKILL");
  await closed;
  const freedStart = Date.now();
  expect(clearIncident(root, id).kind).toBe("cleared");
  expect(Date.now() - freedStart).toBeLessThan(1000);
  expect(existsSync(join(root, "incident.json"))).toBe(false);
  expect(readdirSync(root)).toEqual([".incident.lock"]); }, 60000);
it("concurrentReclaimersNeverDoubleHoldLock", async () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  const holder = join(ROOT, `holder5-${seq++}.mjs`);
  const holderReady = join(ROOT, `holder5-ready-${seq++}`);
  writeFileSync(holder, [
    "import { spawnSync } from \"node:child_process\";",
    "import { openSync, writeFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "const [root, ready, tool] = process.argv.slice(2);",
    "const fd = openSync(join(root, \".incident.lock\"), \"w+\", 0o600);",
    "const locked = spawnSync(tool, [\"--exclusive\", \"--nonblock\", \"3\"],",
    "  { stdio: [\"ignore\", \"ignore\", \"ignore\", fd], env: {} });",
    "if (locked.status !== 0) process.exit(2);",
    "writeFileSync(ready, \"ready\\n\");",
    "setInterval(() => undefined, 1000);", ""].join("\n"));
  const flockTool = ["/usr/bin/flock", "/bin/flock"].find((tool) => existsSync(tool)) ?? "";
  const holderChild = spawn(process.execPath, [holder, root, holderReady, flockTool],
    { stdio: "ignore" });
  const holderClosed = new Promise<number | null>((done) => holderChild.on("close", done));
  for (let i = 0; i < 200 && !existsSync(holderReady); i++)
    await new Promise((done) => setTimeout(done, 25));
  expect(existsSync(holderReady)).toBe(true);
  holderChild.kill("SIGKILL");
  await holderClosed;
  const signals = join(ROOT, `race5-${seq++}`);
  mkdirSync(signals, { mode: 0o700 });
  const at = (name: string) => join(signals, name);
  const runner = join(ROOT, `race5-runner-${seq++}.ts`);
  const incidentTs = fileURLToPath(new URL("./incident.ts", import.meta.url));
  writeFileSync(runner, [
    "import { existsSync, writeFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    `import { clearIncident } from ${JSON.stringify(incidentTs)};`,
    "const [role, root, signals, id] = process.argv.slice(2);",
    "const at = (name: string) => join(signals, name);",
    "const cell = new Int32Array(new SharedArrayBuffer(4));",
    "const waitFor = (name: string) => {",
    "  const deadline = Date.now() + 30000;",
    "  while (!existsSync(at(name))) {",
    "    if (Date.now() > deadline) throw new Error(\"timeout \" + name);",
    "    Atomics.wait(cell, 0, 0, 10); } };",
    "const mark = (name: string) => writeFileSync(at(name), \"x\\n\");",
    "const hooks = role === \"a\"",
    "  ? { afterLockAcquired: () => { mark(\"a-holds\"); waitFor(\"release-a\"); } }",
    "  : { afterLockBusy: () => { mark(\"b-observed\"); waitFor(\"go-b\"); } };",
    "console.log(clearIncident(root, id, hooks).kind.toUpperCase());",
    ""].join("\n"));
  const tsx = fileURLToPath(new URL("../../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
  type RoleRun = { child: ReturnType<typeof spawn>; settled: () => boolean;
    closed: Promise<{ code: number | null; out: string }> };
  const runRole = (role: string): RoleRun => {
    const child = spawn(process.execPath, [tsx, runner, role, root, signals, id],
      { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const closed = new Promise<{ code: number | null; out: string }>((done) => {
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.on("close", (code) => { settled = true; done({ code, out }); }); });
    return { child, settled: () => settled, closed }; };
  const poll = async (ready: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 1200; i++) {
      if (ready()) return true;
      await new Promise((done) => setTimeout(done, 25)); }
    return ready(); };
  let b: RoleRun | undefined;
  let a: RoleRun | undefined;
  try {
    a = runRole("a");
    expect(await poll(() => existsSync(at("a-holds")))).toBe(true);
    b = runRole("b");
    expect(await poll(() => existsSync(at("b-observed")))).toBe(true);
    const contender = publishIncident(root, "KEYRING_TIMEOUT", {
      afterLockAcquired: () => writeFileSync(at("c-holds"), "x\n") });
    expect(contender.kind).toBe("invalid");
    expect(existsSync(at("c-holds"))).toBe(false);
    writeFileSync(at("go-b"), "x\n");
    writeFileSync(at("release-a"), "x\n");
    const both = await Promise.all([a.closed, b.closed]);
    expect([both[0]!.code, both[1]!.code]).toEqual([0, 0]);
    expect(existsSync(at("c-holds"))).toBe(false);
    expect(both[0]!.out).toContain("CLEARED");
    expect(both[1]!.out).toContain("INVALID");
    expect(existsSync(join(root, "incident.json"))).toBe(false);
    expect(readdirSync(root)).toEqual([".incident.lock"]); }
  finally {
    for (const run of [a, b]) {
      if (run !== undefined && !run.settled()) run.child.kill("SIGKILL"); } } }, 60000);
it("threeContendersNeverHoldReacquiredLockTogether", async () => {
  const { root } = freshRuntime();
  const opened = publishIncident(root, "KEYRING_LOCKED");
  expect(opened.kind).toBe("opened");
  const id = opened.kind === "opened" ? opened.incident.incidentId : "";
  const holder = join(ROOT, `holder6-${seq++}.mjs`);
  const holderReady = join(ROOT, `holder6-ready-${seq++}`);
  writeFileSync(holder, [
    "import { readFileSync, writeFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "const [root, ready] = process.argv.slice(2);",
    "const raw = readFileSync(\"/proc/\" + process.pid + \"/stat\", \"utf8\");",
    "const start = raw.slice(raw.lastIndexOf(\") \") + 2).split(\" \")[19];",
    "for (const name of [\".incident.lock\"]) {",
    "  const line = process.pid + \" \" + start + \" \" + crypto.randomUUID() + \"\\n\";",
    "  writeFileSync(join(root, name), line, { mode: 0o600 }); }",
    "writeFileSync(ready, \"ready\\n\");",
    "setInterval(() => undefined, 1000);", ""].join("\n"));
  const holderChild = spawn(process.execPath, [holder, root, holderReady], { stdio: "ignore" });
  const holderClosed = new Promise<number | null>((done) => holderChild.on("close", done));
  for (let i = 0; i < 200 && !existsSync(holderReady); i++)
    await new Promise((done) => setTimeout(done, 25));
  expect(existsSync(holderReady)).toBe(true);
  holderChild.kill("SIGKILL");
  await holderClosed;
  const signals = join(ROOT, `race6-${seq++}`);
  mkdirSync(signals, { mode: 0o700 });
  const at = (name: string) => join(signals, name);
  const runner = join(ROOT, `race6-runner-${seq++}.ts`);
  const incidentTs = fileURLToPath(new URL("./incident.ts", import.meta.url));
  writeFileSync(runner, [
    "import { existsSync, writeFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    `import { clearIncident } from ${JSON.stringify(incidentTs)};`,
    "const [role, root, signals, id] = process.argv.slice(2);",
    "const at = (name: string) => join(signals, name);",
    "const cell = new Int32Array(new SharedArrayBuffer(4));",
    "const waitFor = (name: string) => {",
    "  const deadline = Date.now() + 30000;",
    "  while (!existsSync(at(name))) {",
    "    if (Date.now() > deadline) throw new Error(\"timeout \" + name);",
    "    Atomics.wait(cell, 0, 0, 10); } };",
    "const mark = (name: string) => writeFileSync(at(name), \"x\\n\");",
    "const hooks = role === \"a\"",
    "  ? { afterLockBusy: () => { mark(\"a-observed\"); waitFor(\"go-a\"); } }",
    "  : { afterLockAcquired: () => { mark(\"b-holds\"); waitFor(\"release-b\"); } };",
    "console.log(clearIncident(root, id, hooks).kind.toUpperCase());",
    ""].join("\n"));
  const tsx = fileURLToPath(new URL("../../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
  type RoleRun = { child: ReturnType<typeof spawn>; settled: () => boolean;
    closed: Promise<{ code: number | null; out: string }> };
  const runRole = (role: string): RoleRun => {
    const child = spawn(process.execPath, [tsx, runner, role, root, signals, id],
      { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let settled = false;
    const closed = new Promise<{ code: number | null; out: string }>((done) => {
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.on("close", (code) => { settled = true; done({ code, out }); }); });
    return { child, settled: () => settled, closed }; };
  const poll = async (ready: () => boolean): Promise<boolean> => {
    for (let i = 0; i < 1200; i++) {
      if (ready()) return true;
      await new Promise((done) => setTimeout(done, 25)); }
    return ready(); };
  const go = (name: string) => writeFileSync(at(name), "x\n");
  let b: RoleRun | undefined;
  let a: RoleRun | undefined;
  try {
    b = runRole("b");
    expect(await poll(() => existsSync(at("b-holds")))).toBe(true);
    a = runRole("a");
    expect(await poll(() => existsSync(at("a-observed")))).toBe(true);
    const contender = publishIncident(root, "KEYRING_TIMEOUT", {
      afterLockAcquired: () => writeFileSync(at("c-holds"), "x\n") });
    expect(contender.kind).toBe("invalid");
    expect(existsSync(at("c-holds"))).toBe(false);
    go("go-a");
    go("release-b");
    const both = await Promise.all([a.closed, b.closed]);
    expect([both[0]!.code, both[1]!.code]).toEqual([0, 0]);
    expect(both[1]!.out).toContain("CLEARED");
    expect(both[0]!.out).toContain("INVALID");
    expect(existsSync(at("c-holds"))).toBe(false);
    expect(existsSync(join(root, "incident.json"))).toBe(false);
    expect(readdirSync(root)).toEqual([".incident.lock"]); }
  finally {
    for (const name of ["go-a", "release-b"])
      try { go(name); } catch { /* already released */ }
    for (const run of [a, b]) {
      if (run !== undefined && !run.settled()) run.child.kill("SIGKILL"); } } }, 60000);
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
