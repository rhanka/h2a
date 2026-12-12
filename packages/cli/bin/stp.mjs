#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };

const h2aEntry = import.meta.resolve("@sentropic/h2a");
const { runStp } = await import(new URL("./stp.mjs", h2aEntry));
process.exitCode = await runStp(process.argv.slice(2), { version: manifest.version, importer: specifier => import(specifier) });
