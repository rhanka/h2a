#!/usr/bin/env node
import { runStp } from "@sentropic/h2a/stp";
import manifest from "../package.json" with { type: "json" };

process.exitCode = await runStp(process.argv.slice(2), { version: manifest.version, importer: specifier => import(specifier) });
