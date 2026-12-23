#!/usr/bin/env node
import { generateKeyPairSync, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { appendJournalEntry, createJournalEntry, createLocalStore, signCanonical } from "../dist/index.js";
import { consentPairId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/drive/consent";
import { resolveLiveIdentityAsync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { preparePossession } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/possession";
import { observeLocks, withLockSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { negotiationJournalFile } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";

function makeKey() {
  const k = generateKeyPairSync("ed25519");
  return {
    priv: k.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    pub: k.publicKey.export({ format: "pem", type: "spki" }).toString()
  };
}

function seedInstances(root, count, keyPem, baseIso) {
  const lines = Array.from({ length: count }, (_, i) => {
    const id = `agent:bench-${String(i).padStart(5, "0")}`;
    return JSON.stringify({
      id, instance: id, agentUuid: `uuid-${i}`, roles: ["AGENTS"], scopes: ["scope:bench"],
      capabilities: [], endpoints: [{ kind: "local-files", uri: "file:///bench" }],
      publicKeys: [keyPem], acceptedPolicies: [], createdAt: baseIso
    });
  });
  fs.writeFileSync(join(root, "registry", "instances.jsonl"), `${lines.join("\n")}\n`, "utf8");
}

function seedConsentJournal(root, from, to, key, count, baseMs) {
  const pairId = consentPairId(from, to);
  const file = negotiationJournalFile({ root, negotiations: join(root, "negotiations") }, pairId);
  fs.mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const lines = [];
  let prev;
  for (let i = 0; i < count; i++) {
    const t = baseMs - 86_400_000 + i * 1000;
    const payload = {
      v: 1, kind: "h2a.drive.consent.request", from, to, fromAgentUuid: "uuid-0", toAgentUuid: "uuid-1",
      requestId: randomUUID(), scope: { action: "drive.instruction", direction: "from->to" },
      createdAt: new Date(t).toISOString(), answerBy: new Date(t + 60_000).toISOString(),
      requestedNotAfter: new Date(t + 120_000).toISOString()
    };
    const body = { kind: payload.kind, payload, signature: signCanonical(payload, { by: from, privateKeyPem: key.priv }) };
    const ev = { id: `ev-${i}`, type: "event", actor: { instance: from, role: "AGENTS", scope: "drive-consent" },
      negotiationId: pairId, createdAt: new Date(baseMs + i).toISOString(), body };
    prev = prev ? appendJournalEntry(prev, ev) : createJournalEntry(ev);
    lines.push(JSON.stringify(prev));
  }
  const audit = { id: "ev-a", type: "event", actor: { instance: to, role: "AGENTS", scope: "drive-consent" },
    negotiationId: pairId, createdAt: new Date(baseMs + count).toISOString(), body: { kind: "drive-consent.audit", observedAt: baseMs } };
  prev = prev ? appendJournalEntry(prev, audit) : createJournalEntry(audit);
  lines.push(JSON.stringify(prev));
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

const timeMs = (fn) => { const t0 = performance.now(); fn(); return Number((performance.now() - t0).toFixed(2)); };

export async function runRegistryLockBench(opts = {}) {
  const rows = opts.rows ?? 4000, quarantineFiles = opts.quarantineFiles ?? 250;
  const consentEntries = opts.consentEntries ?? 200, concurrency = opts.concurrency ?? 8;
  const root = fs.mkdtempSync(join(opts.tmpBase ?? process.env.TMPDIR ?? tmpdir(), "h2a-reglock-bench-"));
  const baseMs = Date.UTC(2026, 11, 1), baseIso = new Date(baseMs).toISOString();
  try {
    createLocalStore({ root, deferConsentHistoryVerification: true });
    const kFrom = makeKey(), from = "agent:bench-00000", to = "agent:bench-00001";
    fs.mkdirSync(join(root, "keys"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(join(root, "keys", "agent-bench-00000.key.pem"), kFrom.priv, { mode: 0o600 });
    fs.writeFileSync(join(root, "keys", "agent-bench-00000.pub.pem"), kFrom.pub);
    seedConsentJournal(root, from, to, kFrom, 8, baseMs);
    seedInstances(root, 100, kFrom.pub, baseIso);
    const smallVerifyMs = timeMs(() => createLocalStore({ root, initialize: false }));
    const smallPossessionMs = timeMs(() => preparePossession(root, from));

    seedInstances(root, rows, kFrom.pub, baseIso);
    const largeVerifyMs = timeMs(() => createLocalStore({ root, initialize: false }));
    let possessionHoldMs = 0;
    const largePossessionMs = timeMs(() => observeLocks(
      (ev) => { if (ev.event === "released" && ev.lock === "registry") possessionHoldMs = ev.holdMs ?? 0; },
      () => preparePossession(root, from)
    ));
    seedConsentJournal(root, from, to, kFrom, consentEntries, baseMs);
    const longConsentVerifyMs = timeMs(() => createLocalStore({ root, initialize: false }));

    const lockPath = join(root, "registry", ".lock");
    const lockNoQuarantineMs = timeMs(() => withLockSync(lockPath, () => undefined));
    for (let i = 0; i < quarantineFiles; i++) {
      fs.writeFileSync(`${lockPath}.quarantine-${String(i).padStart(6, "0")}`, "{}", { mode: 0o600 });
    }
    const lockWithQuarantineMs = timeMs(() => withLockSync(lockPath, () => undefined));

    const t0 = performance.now();
    let maxHoldMs = 0, maxWaitMs = 0;
    const results = await Promise.allSettled(Array.from({ length: concurrency }, (_, idx) =>
      observeLocks((ev) => {
        if (ev.lock === "registry" && ev.event === "released") maxHoldMs = Math.max(maxHoldMs, ev.holdMs ?? 0);
        if (ev.lock === "registry" && ev.event === "acquired") maxWaitMs = Math.max(maxWaitMs, ev.waitMs ?? 0);
      }, () => resolveLiveIdentityAsync({
        root, host: "claude", cwd: root, name: `bench-${idx}`,
        readers: {
          env: (name) => name === "CLAUDE_CODE_SESSION_ID" ? `bench-sess-${idx}-${randomUUID()}` : undefined,
          codexThreadForCwd: () => undefined, geminiSessionForCwd: () => undefined, agyConversationForCwd: () => undefined
        }
      }, { deadlineMs: 10_000, registryLockTimeoutMs: 250 }))
    ));
    return {
      params: { rows, quarantineFiles, consentEntries, concurrency },
      scanSize: { smallVerifyMs, largeVerifyMs, smallPossessionMs, largePossessionMs, possessionHoldMs },
      consentHistory: { entries8Ms: largeVerifyMs, entriesNMs: longConsentVerifyMs },
      quarantine: { lockNoQuarantineMs, lockWithQuarantineMs },
      concurrentAcquisitions: {
        wallMs: Number((performance.now() - t0).toFixed(2)),
        maxRegistryHoldMs: maxHoldMs, maxRegistryWaitMs: maxWaitMs,
        succeeded: results.filter((r) => r.status === "fulfilled").length,
        failed: results.filter((r) => r.status === "rejected").length
      }
    };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
  console.log(JSON.stringify(await runRegistryLockBench({
    rows: arg("rows", 4000), quarantineFiles: arg("quarantine", 250),
    consentEntries: arg("consent-entries", 200), concurrency: arg("concurrency", 8)
  }), null, 2));
}
