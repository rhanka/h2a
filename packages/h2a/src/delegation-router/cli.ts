#!/usr/bin/env node
/**
 * Local delegation planner (lot 1). No new `h2a` CLI verb — the public
 * contract is untouched. MCP stays disconnected: this command reads files
 * and stdin only, starts zero processes, performs zero network calls.
 *
 *   node packages/h2a/dist/delegation-router/cli.js plan \
 *     --policy packages/h2a/delegation-router/h-cond-2026-11-30.1.json \
 *     --request-stdin --snapshot '<json>' --json
 *
 * `--request-stdin` reads the routing request as UTF-8 JSON; `--snapshot`
 * (or `--snapshot-file`) carries the timestamped, bounded live snapshot.
 * Exit codes: 0 receipt on stdout (ready, deferred or refused) ·
 * 1 bad input · 2 invalid policy or snapshot (fail-closed, zero launches).
 */
import { readFileSync } from "node:fs";

import { loadPolicyFile } from "./index.js";
import { routeDelegation } from "./selector.js";
import { DelegationRouterError } from "./types.js";

function usage(): string {
  return [
    "delegation-router: local plan by model class and live capacity (MCP offline)",
    "  plan --policy <path> --request-stdin [--snapshot <json>|--snapshot-file <path>] [--json|--pretty]",
    "Options: --request <json> (instead of stdin), --now <iso> (frozen clock, replay only), --help"
  ].join("\n");
}

const VALUE_FLAGS = new Set(["policy", "request", "snapshot", "snapshot-file", "now"]);
const BOOL_FLAGS = new Set(["request-stdin", "json", "pretty", "help"]);

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) throw new Error(`Missing command.\n${usage()}`);
  const flags: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (!arg.startsWith("--")) throw new Error(`Unexpected positional argument ${JSON.stringify(arg)}.\n${usage()}`);
    const key = arg.slice(2);
    if (BOOL_FLAGS.has(key)) {
      flags[key] = "true";
      continue;
    }
    if (!VALUE_FLAGS.has(key)) throw new Error(`Unknown flag --${key}.\n${usage()}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for --${key}.\n${usage()}`);
    flags[key] = value;
    i++;
  }
  return { cmd, flags };
}

function fail(code: 1 | 2, message: string): never {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
  throw new Error(message);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  let cmd: string;
  let flags: Record<string, string>;
  try {
    ({ cmd, flags } = parseArgs(process.argv.slice(2)));
  } catch (error) {
    fail(1, (error as Error).message);
  }
  if (flags["help"] === "true" || cmd !== "plan") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (flags["policy"] === undefined) fail(1, `Missing --policy.\n${usage()}`);
  const useStdin = flags["request-stdin"] === "true";
  if (useStdin && flags["request"] !== undefined) {
    fail(1, "Pass either --request-stdin or --request, not both.");
  }
  if (!useStdin && flags["request"] === undefined) {
    fail(1, `Missing request (--request-stdin or --request).\n${usage()}`);
  }
  if (flags["snapshot"] !== undefined && flags["snapshot-file"] !== undefined) {
    fail(1, "Pass either --snapshot or --snapshot-file, not both.");
  }

  let policy;
  try {
    policy = loadPolicyFile(flags["policy"] as string);
  } catch (error) {
    const code = error instanceof DelegationRouterError ? 2 : 1;
    fail(code, (error as Error).message);
  }

  let requestRaw: string;
  if (useStdin) requestRaw = await readStdin();
  else requestRaw = flags["request"] as string;
  let request: unknown;
  try {
    request = JSON.parse(requestRaw) as unknown;
  } catch {
    fail(1, "Request is not valid JSON.");
  }

  let snapshot: unknown;
  try {
    if (flags["snapshot"] !== undefined) snapshot = JSON.parse(flags["snapshot"] as string) as unknown;
    else if (flags["snapshot-file"] !== undefined) {
      snapshot = JSON.parse(readFileSync(flags["snapshot-file"] as string, "utf8")) as unknown;
    } else {
      fail(1, `Missing snapshot (--snapshot or --snapshot-file).\n${usage()}`);
    }
  } catch (error) {
    if (error instanceof DelegationRouterError) throw error;
    fail(1, `Snapshot is not valid JSON: ${(error as Error).message}`);
  }

  try {
    const receipt = routeDelegation({
      request: request as Parameters<typeof routeDelegation>[0]["request"],
      policy,
      snapshot: snapshot as Parameters<typeof routeDelegation>[0]["snapshot"],
      ...(flags["now"] === undefined ? {} : { now: flags["now"] as string })
    });
    process.stdout.write(
      `${JSON.stringify(receipt, null, flags["pretty"] === "true" ? 2 : 0)}\n`
    );
  } catch (error) {
    if (error instanceof DelegationRouterError) fail(2, error.message);
    fail(1, (error as Error).message);
  }
}

await main();
