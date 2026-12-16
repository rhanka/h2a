#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };
import { runBin } from "../src/index.mjs";
process.exitCode = await runBin(process.argv.slice(2), {
  version: manifest.version,
  expectedH2a: manifest.peerDependencies?.["@sentropic/h2a"] ?? manifest.dependencies?.["@sentropic/h2a"],
  h2aEntry: () => import.meta.resolve("@sentropic/h2a"),
  resolver: (specifier) => import.meta.resolve(specifier),
  importer: (specifier) => import(specifier),
});
