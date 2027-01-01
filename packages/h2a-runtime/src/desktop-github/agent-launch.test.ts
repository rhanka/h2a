import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { runLauncher, type AgentEnv } from "./agent-launch.js";
mkdirSync(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), { recursive: true });
const ROOT = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT ?? join(process.cwd(), "tmp"), "v02-launch-"));
const HOME = join(ROOT, "home"), BIN = join(ROOT, "agent-bin"), [GH, GIT] = ["gh", "git"].map((n) => join(ROOT, n));
const SENTINEL = ["global", "github"].map((name) => join(HOME, `sentinel-${name}`));
for (const dir of [HOME, BIN]) mkdirSync(dir, { recursive: true });
for (const helper of SENTINEL) writeFileSync(helper, `#!/bin/sh\ntouch "$0.invoked"\n`, { mode: 0o755 });
for (const file of [GH, GIT, join(BIN, "gh")]) writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const [GH_REAL, GIT_REAL] = [GH, GIT].map((file) => realpathSync(file));
const PAIR = `credential.helper=${SENTINEL[0]}`;
const HUMAN = `[credential]\n\thelper = ${SENTINEL[0]}\n[credential "https://github.com"]\n\thelper = ${SENTINEL[1]}\n`;
writeFileSync(join(HOME, ".gitconfig"), HUMAN, { mode: 0o600 });
symlinkSync(join(BIN, "gh"), join(ROOT, "evil-gh"));
let runtimeSeq = 0;
const agentEnv = (over: AgentEnv = {}): AgentEnv => {
  const runtime = join(ROOT, `runtime-${runtimeSeq++}`);
  mkdirSync(runtime, { mode: 0o700 });
  chmodSync(runtime, 0o700);
  return { PATH: "/usr/bin:/bin", HOME, XDG_RUNTIME_DIR: runtime,
    H2A_DESKTOP_GITHUB: "1", H2A_AGENT_BIN: BIN, H2A_REAL_GH: GH, H2A_REAL_GIT: GIT, ...over }; };
function applyHelper(helpers: string[][], key: string, value: string): void {
  const index = ["credential.helper", "credential.https://github.com.helper"].indexOf(key.toLowerCase());
  if (index >= 0 && value === "") helpers[index]!.length = 0; else if (index >= 0) helpers[index]!.push(value); }
const splitPair = (pair: string): [string, string] => [pair.split("=")[0] ?? "", pair.split("=").slice(1).join("=")];
function fakeGit(args: string[], env: AgentEnv): number {
  const helpers = SENTINEL.map((helper) => [helper]);
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT ?? 0); i++)
    applyHelper(helpers, env[`GIT_CONFIG_KEY_${i}`] ?? "", env[`GIT_CONFIG_VALUE_${i}`] ?? "");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-c" || arg.startsWith("-c") && arg.length > 2)
      applyHelper(helpers, ...splitPair(arg === "-c" ? (args[++i] ?? "") : arg.slice(2)));
    else if (arg.startsWith("--config-env")) {
      const [key, name] = splitPair(arg === "--config-env" ? (args[++i] ?? "") : arg.slice(13));
      applyHelper(helpers, key, env[name] ?? "");
    }
  }
  for (const list of helpers) for (const helper of list)
    spawnSync(helper, ["get"], { env: { PATH: "/usr/bin:/bin" }, shell: false });
  return 0; }
function launch(argv: string[], env: AgentEnv, check: number) {
  const spawns: { command: string; args: string[]; env: AgentEnv }[] = [];
  return { code: runLauncher(argv, env, { check: () => ({ status: check, reason: "KEYRING_LOCKED" }),
    spawn: (command, args, env) => {
    spawns.push({ command, args, env }); return command === GIT_REAL ? fakeGit(args, env) : 0; } }), spawns }; }
function expectLaunch(name: string, argv: string[], check: number, want: [number, number], over: AgentEnv = {}) {
  it(name, () => { const r = launch(argv, agentEnv(over), check); expect([r.code, r.spawns.length]).toEqual(want); }); }
expectLaunch("lockedGhNeverStartsNativeBinary", ["gh", "pr", "list"], 75, [75, 0]);
expectLaunch("localGitWorksWhileDesktopLocked", ["git", "status", "--short"], 75, [0, 1]);
expectLaunch("recursiveLauncherIsRejected", ["gh", "pr", "list"], 0, [78, 0], { H2A_REAL_GH: join(BIN, "gh") });
expectLaunch("symlinkIntoLauncherRejected", ["gh", "pr", "list"], 0, [78, 0], { H2A_REAL_GH: join(ROOT, "evil-gh") });
expectLaunch("authStatusSafeAllowed", ["gh", "auth", "status", "--active"], 0, [0, 1]);
expectLaunch("gitDashCRefused", ["git", "-c", `credential.helper=${SENTINEL[0]}`, "push"], 75, [64, 0]);
expectLaunch("configEnvRefused", ["git", "--config-env=credential.helper=X", "push"], 75, [64, 0], { X: SENTINEL[0] });
expectLaunch("workTreeDashCRefused", ["git", "--work-tree", ROOT, "-c", PAIR, "push"], 75, [64, 0]);
expectLaunch("gitDirEnvRefused", ["git", "--git-dir", "g", "--config-env=credential.helper=X", "push"], 75, [64, 0]);
expectLaunch("workTreeConfigEnvRefused",
  ["git", "--work-tree", ROOT, "--config-env=credential.helper=X", "push"], 75, [64, 0]);
expectLaunch("workTreeConfigEnvSeparateRefused",
  ["git", "--work-tree", ROOT, "--config-env", "credential.helper=X", "push"], 75, [64, 0]);
expectLaunch("namespaceDashCRefused", ["git", "--namespace", "ns", "-c", PAIR, "push"], 75, [64, 0]);
expectLaunch("dashCDirDashCRefused", ["git", "-C", ROOT, "-c", PAIR, "push"], 75, [64, 0]);
expectLaunch("unknownGitGlobalRefused", ["git", "--no-such-global", "status"], 75, [64, 0]);
expectLaunch("workTreeSeparateValueAllowed", ["git", "--work-tree", ROOT, "status"], 75, [0, 1]);
expectLaunch("dashCDirSeparateValueAllowed", ["git", "-C", ROOT, "status"], 75, [0, 1]);
expectLaunch("ghAliasSetRefused", ["gh", "alias", "set", "--shell", "leak", "x"], 0, [64, 0]);
expectLaunch("ghAliasDeleteRefused", ["gh", "alias", "delete", "leak"], 0, [64, 0]);
expectLaunch("ghUnknownCommandRefused", ["gh", "leak"], 0, [64, 0]);
it("agentNeverFallsBackToDesktopHelper", () => {
  for (const helper of SENTINEL) rmSync(`${helper}.invoked`, { force: true });
  const over = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: SENTINEL[0] };
  const run = launch(["git", "push", "origin", "HEAD"], agentEnv(over), 75);
  const child = run.spawns[0]!.env;
  expect([run.code, child.GIT_CONFIG_COUNT, child.GIT_CONFIG_VALUE_0]).toEqual([0, "2", ""]);
  expect(SENTINEL.map((helper) => existsSync(`${helper}.invoked`))).toEqual([false, false]); });
it("unlockedAgentUsesApprovedConsumerOnce", () => {
  const run = launch(["gh", "pr", "list"], agentEnv(), 0), spawn = run.spawns[0]!;
  expect([run.code, run.spawns.length, spawn.command, spawn.args]).toEqual([0, 1, GH_REAL, ["pr", "list"]]);
  expect([spawn.env.GH_PROMPT_DISABLED, spawn.env.GH_PAGER, spawn.env.GH_DEBUG]).toEqual(["1", "cat", ""]);
  expect(Object.values(spawn.env)).not.toContain(GH_REAL); });
it("humanConfigurationRemainsByteIdentical", () => {
  const before = readFileSync(join(HOME, ".gitconfig"));
  for (const argv of [["gh", "pr", "list"], ["git", "push", "origin", "HEAD"]]) launch(argv, agentEnv(), 0);
  expect(readFileSync(join(HOME, ".gitconfig")).equals(before)).toBe(true); });
it("agentEnvironmentDoesNotMutateParent", () => {
  const env = agentEnv(), before = JSON.stringify(env), run = launch(["gh", "pr", "list"], env, 0);
  expect([JSON.stringify(env), run.spawns[0]!.env === env]).toEqual([before, false]); });
it("interactiveAuthCommandsAreRefused", () => {
  const commands = [["auth", "login"], ["auth", "token"], ["auth", "status", "--show-token"],
    ["auth", "status", "-t"], ["extension", "install", "x"]];
  expect(commands.map((args) => launch(["gh", ...args], agentEnv(), 0).code)).toEqual([64, 64, 64, 64, 64]); });
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
