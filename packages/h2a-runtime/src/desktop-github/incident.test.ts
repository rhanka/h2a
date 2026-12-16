import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { runLauncher, type AgentEnv } from "./agent-launch.js";
import { consultIncident, publishIncident } from "./incident.js";
mkdirSync(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), { recursive: true });
const ROOT = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), "v03-incident-"));
const BIN = join(ROOT, "agent-bin");
mkdirSync(BIN, { recursive: true });
const [GH, GIT] = ["gh", "git"].map((name) => join(ROOT, name));
for (const file of [GH, GIT, join(BIN, "gh")]) writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const [GH_REAL, GIT_REAL] = [GH, GIT].map((file) => realpathSync(file));
void GH_REAL; void GIT_REAL;
let seq = 0;
function freshRuntime(): { runtime: string; root: string; env: AgentEnv } {
  const runtime = join(ROOT, `runtime-${seq++}`);
  mkdirSync(runtime, { recursive: true });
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
  const { root } = freshRuntime();
  const runner = join(ROOT, "race-runner.ts");
  const incidentTs = fileURLToPath(new URL("./incident.ts", import.meta.url));
  writeFileSync(runner, [
    `import { consultIncident, publishIncident } from ${JSON.stringify(incidentTs)};`,
    "const root = process.env.INCIDENT_ROOT!;",
    "const seen = consultIncident(root);",
    "if (seen.kind === \"invalid\") process.exit(78);",
    "if (seen.kind === \"open\") process.exit(75);",
    "const opened = publishIncident(root, \"KEYRING_LOCKED\");",
    "if (opened.kind === \"invalid\") process.exit(78);",
    "if (opened.kind === \"opened\")",
    "  console.log(`GITHUB_DESKTOP_INCIDENT_OPENED ${opened.incident.incidentId} KEYRING_LOCKED`);",
    "process.exit(75);", ""].join("\n"));
  const tsx = fileURLToPath(new URL("../../../node_modules/tsx/dist/cli.mjs", import.meta.url));
  const runOne = (): Promise<{ code: number; out: string }> => new Promise((resolve) => {
    const child = spawn(process.execPath, [tsx, runner],
      { env: { ...process.env, INCIDENT_ROOT: root }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("close", (code) => resolve({ code: code ?? -1, out })); });
  const results = await Promise.all(Array.from({ length: 30 }, runOne));
  expect(results.map((r) => r.code)).toEqual(Array(30).fill(75));
  const notices = results.flatMap((r) => r.out.split("\n"))
    .filter((l) => l.startsWith("GITHUB_DESKTOP_INCIDENT_OPENED"));
  expect(notices).toHaveLength(1);
  expect(readdirSync(root)).toEqual(["incident.json"]);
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
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^GITHUB_DESKTOP_INCIDENT_OPENED [0-9a-f-]{36} KEYRING_LOCKED$/);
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
      symlinkSync(join(root, "target.json"), join(root, "incident.json")); } ];
  for (const spoil of cases) {
    const { env, root } = freshRuntime();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    spoil(root);
    const probe: Probe = { status: 0, calls: 0 };
    const run = launch(env, probe);
    expect([run.code, probe.calls, run.spawns()]).toEqual([78, 0, 0]); } });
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
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
