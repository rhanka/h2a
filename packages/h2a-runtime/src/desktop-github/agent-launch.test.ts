import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runLauncher, type AgentEnv, type LauncherDeps } from "./agent-launch.js";
const ROOT = join(process.env.H2A_TEST_STATE_ROOT ?? process.cwd(), "tmp", "v02-launch");
const HOME = join(ROOT, "home");
mkdirSync(HOME, { recursive: true });
const BIN = join(ROOT, "agent-bin");
const [GH, GIT] = ["gh", "git"].map((name) => join(ROOT, name));
const SENTINEL = ["global", "github"].map((name) => join(HOME, `sentinel-${name}`));
for (const helper of SENTINEL) writeFileSync(helper, `#!/bin/sh\ntouch "$0.invoked"\n`, { mode: 0o755 });
const GITCONFIG = join(HOME, ".gitconfig");
const HUMAN = `[credential]\n\thelper = ${SENTINEL[0]}\n[credential "https://github.com"]\n\thelper = ${SENTINEL[1]}\n`;
writeFileSync(GITCONFIG, HUMAN, { mode: 0o600 });
function agentEnv(over: AgentEnv = {}): AgentEnv {
  const fixed = { H2A_DESKTOP_GITHUB: "1", H2A_AGENT_BIN: BIN, H2A_REAL_GH: GH, H2A_REAL_GIT: GIT };
  return { PATH: "/usr/bin:/bin", HOME, ...fixed, ...over };
}
type Spawned = { command: string; args: string[]; env: AgentEnv };
function save(spawns: Spawned[], command: string, args: string[], env: AgentEnv): number {
  spawns.push({ command, args, env });
  return 0;
}
function launch(argv: string[], env: AgentEnv, check: number): { code: number; spawns: Spawned[] } {
  const spawns: Spawned[] = [];
  const deps: LauncherDeps = { check: () => check, spawn: (cmd, args, env) => save(spawns, cmd, args, env) };
  return { code: runLauncher(argv, env, deps), spawns };
}
function expectLaunch(name: string, argv: string[], check: number, expected: [number, number], over: AgentEnv = {}) {
  it(name, () => {
    const run = launch(argv, agentEnv(over), check);
    expect([run.code, run.spawns.length]).toEqual(expected);
  });
}
expectLaunch("lockedGhNeverStartsNativeBinary", ["gh", "pr", "list"], 75, [75, 0]);
expectLaunch("localGitWorksWhileDesktopLocked", ["git", "status", "--short"], 75, [0, 1]);
expectLaunch("recursiveLauncherIsRejected", ["gh", "pr", "list"], 0, [78, 0], { H2A_REAL_GH: join(BIN, "gh") });
it("agentNeverFallsBackToDesktopHelper", () => {
  const env = launch(["git", "push", "origin", "HEAD"], agentEnv(), 75).spawns[0]!.env;
  const helper = [env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1];
  expect(helper).toEqual(["credential.helper", "", "credential.https://github.com.helper", ""]);
  expect(JSON.stringify(env)).not.toContain(SENTINEL[0]!);
  expect([existsSync(`${SENTINEL[0]}.invoked`), existsSync(`${SENTINEL[1]}.invoked`)]).toEqual([false, false]);
});
it("unlockedAgentUsesApprovedConsumerOnce", () => {
  const run = launch(["gh", "pr", "list"], agentEnv(), 0);
  const spawn = run.spawns[0]!;
  expect([run.code, run.spawns.length, spawn.command, spawn.args]).toEqual([0, 1, GH, ["pr", "list"]]);
  expect([spawn.env.GH_PROMPT_DISABLED, spawn.env.GH_PAGER, spawn.env.GH_DEBUG]).toEqual(["1", "cat", ""]);
});
it("humanConfigurationRemainsByteIdentical", () => {
  const before = readFileSync(GITCONFIG);
  launch(["gh", "pr", "list"], agentEnv(), 75);
  launch(["git", "push", "origin", "HEAD"], agentEnv(), 0);
  expect(readFileSync(GITCONFIG).equals(before)).toBe(true);
});
it("agentEnvironmentDoesNotMutateParent", () => {
  const env = agentEnv();
  const before = JSON.stringify(env);
  const run = launch(["gh", "pr", "list"], env, 0);
  expect([JSON.stringify(env), run.spawns[0]!.env === env]).toEqual([before, false]);
});
it("interactiveAuthCommandsAreRefused", () => {
  const commands = [["auth", "login"], ["auth", "token"], ["extension", "install", "x"]];
  const codes = commands.map((args) => launch(["gh", ...args], agentEnv(), 0).code);
  expect(codes).toEqual([64, 64, 64]);
});
