/** Agent envs (V02): git HTTPS suspended, helpers reset, askpass off (§4); canonical paths only. */
import { realpathSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
const NO_ASKPASS = "/bin/false";
const LAUNCHER_PATH_KEYS = new Set(["H2A_REAL_GH", "H2A_REAL_GIT", "H2A_AGENT_BIN"]);
export type AgentEnv = NodeJS.ProcessEnv;
export function readLauncherConfig(env: AgentEnv): { agentBin: string; realGh: string; realGit: string } | null {
  const { H2A_AGENT_BIN: agentBin, H2A_REAL_GH: realGh, H2A_REAL_GIT: realGit } = env;
  if (env.H2A_DESKTOP_GITHUB !== "1" || !agentBin || !realGh || !realGit) return null;
  if (![agentBin, realGh, realGit].every(isAbsolute)) return null;
  const canon = (path: string): string | null => { try { return realpathSync(path); } catch { return null; } };
  const [bin, gh, git] = [agentBin, realGh, realGit].map(canon);
  if (!bin || !gh || !git || gh === git) return null;
  const prefix = bin === sep ? bin : `${bin}${sep}`;
  if ([gh, git].some((file) => file === bin || file.startsWith(prefix))) return null;
  return { agentBin: bin, realGh: gh, realGit: git }; }
export function buildGitEnv(base: AgentEnv): AgentEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith("GIT_CONFIG")
    && !LAUNCHER_PATH_KEYS.has(key)));
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: NO_ASKPASS, SSH_ASKPASS: NO_ASKPASS,
    SSH_ASKPASS_REQUIRE: "never", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: "" }; }
export const buildGhEnv = (base: AgentEnv): AgentEnv =>
  ({ ...buildGitEnv(base), GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", GH_DEBUG: "", PAGER: "cat" });
