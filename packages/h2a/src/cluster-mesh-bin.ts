#!/usr/bin/env node
/** `cluster-mesh` on the PATH, from the version h2a carries. Its CLI starts only when argv[1] is its own file. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.resolve("@sentropic/cluster-mesh"));
const { bin } = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as { bin: Record<string, string> };
const entry = new URL(bin["cluster-mesh"], root);
process.argv[1] = fileURLToPath(entry);
await import(entry.href);
