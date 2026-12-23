import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { resolveHostConfigRoot, type ConfigurableHost } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/host-config-root";
import { assertNativePath } from "./native-files.js";
import { directHostArtifacts, inspectDirectArtifact } from "./native-skills.js";

type Action = "backup-and-replace" | "preserve";
export interface DirectArtifactAction {
  readonly kind: Action;
  readonly host: ConfigurableHost;
  readonly path: string;
}

export function parseDirectArtifactAction(args: readonly string[]) {
  const actions = ["--backup-and-replace", "--preserve"];
  const assignment = actions.find((flag) => args.some((arg) => arg.startsWith(`${flag}=`)));
  if (assignment) throw new Error(`use ${assignment} <path> without '='`);
  if (!actions.some((flag) => args.includes(flag))) return undefined;
  const parsed = new Map<string, string>();
  const values = ["--host", ...actions];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (parsed.has(flag)) throw new Error(`expected one ${flag}`);
    if (flag === "--repair" || flag === "--dry-run") {
      parsed.set(flag, "true");
      continue;
    }
    if (!values.includes(flag)) throw new Error(`unexpected argument ${flag}`);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error(`expected a value for ${flag}`);
    parsed.set(flag, value);
  }
  const host = parsed.get("--host");
  if (!parsed.has("--repair") || (host !== "claude" && host !== "codex")) {
    throw new Error("targeted copy actions require --repair and one explicit --host claude or --host codex");
  }
  const backup = parsed.get("--backup-and-replace");
  const preserve = parsed.get("--preserve");
  if (backup && preserve) throw new Error("--backup-and-replace and --preserve are mutually exclusive");
  const action: DirectArtifactAction = {
    kind: backup ? "backup-and-replace" : "preserve",
    host,
    path: (backup ?? preserve)!
  };
  return { action, dryRun: parsed.has("--dry-run") };
}

export function assertOwnedDirectArtifact(root: string, path: string): void {
  const absolute = resolve(path);
  const key = relative(root, absolute);
  if (!key || isAbsolute(key) || key.split(sep)[0] === "..") throw new Error(`artifact outside host root: ${path}`);
  assertNativePath(absolute);
  const uid = process.getuid?.();
  for (let current = absolute; ; current = dirname(current)) {
    const stat = lstatSync(current);
    if (uid === undefined || stat.uid !== uid) throw new Error(`unverified ownership: ${current}`);
    const expectedType = current === absolute ? stat.isFile() : stat.isDirectory();
    if (!expectedType) throw new Error(`expected a regular artifact inside a directory: ${current}`);
    if (current === root) return;
  }
}

export function selectDirectArtifact(action: DirectArtifactAction, home: string, version: string) {
  const { host, path } = action;
  if (!path || isAbsolute(path) || win32.isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
    throw new Error("expected a host-root-relative artifact path without traversal");
  }
  const configuredRoot = resolveHostConfigRoot(host, home);
  assertNativePath(configuredRoot);
  const root = realpathSync(configuredRoot);
  const absolute = join(root, path);
  const artifact = directHostArtifacts(host, root, version).find((entry) => entry.path === absolute);
  if (!artifact) throw new Error(`artifact is unknown to the ${host} direct installation catalogue: ${path}`);
  assertOwnedDirectArtifact(root, absolute);
  const observed = inspectDirectArtifact(artifact);
  if (observed.status !== "locally-modified") throw new Error(`artifact is not a locally modified copy: ${path}`);
  return { root, path: relative(root, absolute), artifact, observed };
}
