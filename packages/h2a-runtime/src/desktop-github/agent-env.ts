/**
 * Child envs for the agent-only `git`/`gh` path (CM-VAULT-01 V02). The §4 delivery
 * condition is binding: the native desktop helper cannot run without a possible graphical
 * prompt after the V01 check (§1: the keyring may relock in between), so the HTTPS GitHub
 * path stays SUSPENDED — inherited helpers reset, askpass neutered, no silent fallback.
 */
import { isAbsolute, relative } from "node:path";
const NO_ASKPASS = "/bin/false";
export type AgentEnv = NodeJS.ProcessEnv;
export type LauncherConfig = { readonly agentBin: string; readonly realGh: string; readonly realGit: string };
export function readLauncherConfig(env: AgentEnv): LauncherConfig | null {
  const { H2A_AGENT_BIN: agentBin, H2A_REAL_GH: realGh, H2A_REAL_GIT: realGit } = env;
  if (env.H2A_DESKTOP_GITHUB !== "1" || !agentBin || !realGh || !realGit) return null;
  if (![agentBin, realGh, realGit].every(isAbsolute)) return null;
  if ([realGh, realGit].some((binary) => !relative(agentBin, binary).startsWith(".."))) return null;
  return { agentBin, realGh, realGit };
}
/** Command-scope Git config: applied last, so the reset wins over system/global/local files. */
export function buildGitEnv(base: AgentEnv): AgentEnv {
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: NO_ASKPASS, SSH_ASKPASS: NO_ASKPASS, SSH_ASKPASS_REQUIRE: "never",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: "",
  };
}
export function buildGhEnv(base: AgentEnv): AgentEnv {
  return { ...buildGitEnv(base), GH_PROMPT_DISABLED: "1", GH_PAGER: "cat", GH_DEBUG: "", PAGER: "cat" };
}
