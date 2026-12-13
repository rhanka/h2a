#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };
import { runStp } from "@sentropic/h2a-runtime/stp";
process.exitCode = await runStp(process.argv.slice(2), {
  version: manifest.version, expected: manifest.dependencies["@sentropic/h2a"],
  entry: () => import.meta.resolve("@sentropic/h2a"), importer: specifier => import(specifier),
});
