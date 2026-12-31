#!/usr/bin/env node
/** `cluster-mesh` command: runs the CLI of the cluster-mesh installed with h2a, in this process. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE = "@sentropic/cluster-mesh";

/** The package does not export its CLI nor its manifest: climb from an exported file, then read `bin`. */
function clusterMeshCli(): string {
  let directory = dirname(realpathSync(fileURLToPath(import.meta.resolve(PACKAGE))));
  for (;;) {
    const manifest = readManifest(join(directory, "package.json"));
    if (manifest?.name === PACKAGE) {
      const bin = manifest.bin?.["cluster-mesh"];
      if (!bin) throw new Error(`${PACKAGE} declares no cluster-mesh command`);
      return realpathSync(join(directory, bin));
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`${PACKAGE} was not found next to h2a`);
    directory = parent;
  }
}

function readManifest(path: string): { name?: string; bin?: Record<string, string> } | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// The CLI starts only when it is itself the launched file.
const cli = clusterMeshCli();
process.argv[1] = cli;
await import(pathToFileURL(cli).href);
