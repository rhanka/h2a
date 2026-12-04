import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { identityKeyPaths } from "../identity/live.js";
import { ensureDurableDirectory } from "../identity/durable.js";
import { appendOperatorAudit, readOperatorJournal } from "../identity/operator-grant.js";
import { withLockSync } from "../local-files/locks.js";
import type { H2ASendSigner } from "../send.js";
import { createLocalStore } from "../local-files/store.js";
import { ALL_CAPABILITIES, readGrants, subcontractorPaths, writeHarnessGrant, type Capability } from "./grants.js";
import { runSubcontractorOperation, validateReserve, type HarnessAudit } from "./service.js";

export const SUBCONTRACTOR_USAGE = `Usage: h2a subcontractor <action> [options]
  trust --profile <cli> --workspace <path>
  hooks.list|approve|refuse|activate --profile codex --workspace <path> [--key <key> --digest <digest>]
  seat.read|request|release|apply [--profile <cli> --name <name> --units <n>] [--lease <id>]
  launch --lease <id> --workspace <path> --prompt-file <file>
  audit|audit.workstation [--limit <n>] [--before <cursor>]
  For session acts use --as <instance> --reason <text> [--root <path>].
  Owner terminal only:
    grant --as <instance> --capability <id> --expires <iso-time> --owner-key <pem>
    revoke --grant-id <id> --owner-key <pem>
    reserve --reserve-file <json> --owner-key <pem>
`;

interface Streams {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export async function runSubcontractorCli(argv: readonly string[], root: string, streams: Streams,
  env: NodeJS.ProcessEnv = process.env): Promise<number> {
  try {
    if (!argv.length || argv[0] === "--help" || argv[0] === "-h") { streams.stdout.write(SUBCONTRACTOR_USAGE); return 0; }
    const action = argv[0]!;
    const { values } = parseArgs({ args: argv.slice(1), options: {
      as: { type: "string" }, root: { type: "string" }, reason: { type: "string" }, profile: { type: "string" },
      workspace: { type: "string" }, key: { type: "string" }, digest: { type: "string" }, name: { type: "string" },
      lease: { type: "string" }, units: { type: "string" }, "prompt-file": { type: "string" }, limit: { type: "string" },
      before: { type: "string" }, "owner-key": { type: "string" }, capability: { type: "string" }, expires: { type: "string" },
      "grant-id": { type: "string" }, "reserve-file": { type: "string" },
    } });
    const store = createLocalStore({ root, initialize: false });
    if (["grant", "revoke", "reserve"].includes(action)) {
      const trust = await import("@sentropic/h2a-runtime/conductor-trust");
      const paths = subcontractorPaths(store);
      ensureDurableDirectory(paths.dir);
      const output = withLockSync(paths.lock, () => {
        const at = new Date().toISOString();
        const base = { id: randomUUID(), at, action: `owner.${action}`, target: paths.root, channel: "cli" as const,
          actor: { instance: null as string | null, conductorName: null, scope: null }, before: null, after: null };
        try {
          trust.assertOwnerTerminalAccess({ env });
          base.actor.instance = "owner-terminal";
          if (!values["owner-key"]) throw new Error("--owner-key is required");
          const ownerKey = readFileSync(values["owner-key"], "utf8");
          const events = readGrants(paths);
          let input: Parameters<typeof writeHarnessGrant>[4];
          let before: unknown = null;
          if (action === "grant") {
            if (!values.as || !values.expires || !ALL_CAPABILITIES.some(id => id === values.capability)) {
              throw new Error("grant requires --as, a known --capability and --expires");
            }
            const identity = trust.resolveConductorTrustContextSync(env, values.as, Date.now(), paths.root, undefined, false);
            input = { identity, capability: values.capability as Capability, expiresAt: values.expires };
          } else if (action === "revoke") {
            if (!values["grant-id"]) throw new Error("--grant-id is required");
            input = { revoke: values["grant-id"] };
            before = events.find(event => event.kind === "GRANT" && event.id === values["grant-id"]) ?? null;
          } else {
            if (!values["reserve-file"]) throw new Error("--reserve-file is required");
            input = { reserve: validateReserve(JSON.parse(readFileSync(values["reserve-file"], "utf8")), readOperatorJournal<HarnessAudit>(paths.audit)) };
            before = [...events].reverse().find(event => event.kind === "RESERVE") ?? null;
          }
          appendOperatorAudit(paths.audit, { ...base, phase: "admitted", before });
          const next = writeHarnessGrant(store, paths, ownerKey, at, input);
          appendOperatorAudit(paths.audit, { ...base, phase: "applied", before, after: next });
          return next;
        } catch (error) {
          appendOperatorAudit(paths.audit, { ...base, phase: "denied", reason: (error as Error).message });
          throw error;
        }
      });
      streams.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      return 0;
    }
    let signer: H2ASendSigner | undefined;
    if (values.as) {
      try { signer = { instance: values.as, privateKeyPem: readFileSync(identityKeyPaths(root, values.as).privateKeyPath, "utf8") }; }
      catch { /* The evaluator journals refusals without an available key. */ }
    }
    const input = Object.fromEntries(Object.entries({ action, workspace: values.workspace, profile: values.profile,
      name: values.name, reason: values.reason, key: values.key, digest: values.digest, lease: values.lease,
      before: values.before, units: values.units === undefined ? undefined : Number(values.units),
      limit: values.limit === undefined ? undefined : Number(values.limit),
      prompt: values["prompt-file"] && readFileSync(values["prompt-file"], "utf8"),
    }).filter(([, value]) => value !== undefined));
    const result = await runSubcontractorOperation({ store, channel: "cli", trustDeps: { env },
      caller: () => signer ? { signer } : undefined }, input);
    streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result && "error" in result ? 1 : 0;
  } catch (error) {
    streams.stderr.write(`h2a subcontractor: ${(error as Error).message}\n`);
    return 1;
  }
}
