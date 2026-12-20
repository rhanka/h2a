// SLO report schema v1 (contract v1.1 / r3 §6: adopted targets, A1..A15).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { summarizeLatencies } from "./probes.js";

export const SOAK_REPORT_SCHEMA_VERSION = 1;
export const TARGET_STATUS = "adopted";
export const CRITERIA_IDS = Object.freeze([
  "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8",
  "A9", "A10", "A11", "A12", "A13", "A14", "A15"
]);
export const PER_HOST_CRITERIA = new Set([
  "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A12", "A13"
]);
const VALID_STATUSES = new Set(["ok", "breach", "no-data", "N-A"]);

const TARGET_TEXT = Object.freeze({
  A1: "100% initialize answered; p99 <= 2000ms; 0 exits before EOF",
  A2: "100% followed <= 15s p99; 0 manual /mcp",
  A3: "100% attach <= 30s after central SERVING",
  A4: "self-heal <= 30s after fault clears",
  A5: "0 exits; 0 refusals of authentic predecessors",
  A6: "100% catalogue equals manifest or declared delta",
  A7: "100% delivery state tracked; 0 silent drops",
  A8: "L0 100%; L1 next turn; L2 <= 60s p95",
  A9: "event-loop lag p99 <= 200ms, max <= 2s; 0 watchdog exits",
  A10: "RSS <= 1MB/h; FD drift <= 10; 0 children in central cgroup (N-A in pod)",
  A11: "0 lock errors on read-only; busy <= 10s; 0 non-central lease writers",
  A12: "claim restored <= 10s; 1 live presence; audit + owner notice",
  A13: "end <= budget+5s; 0 calls > 25s; jobs survive generation change",
  A14: "<= 1 promotion/day; T3 report or signed emergency; publish never moves fleet",
  A15: "every host profile in the run has samples and ok per-host criteria"
});

function evalA1(records) {
  if (!records || records.length === 0) return { status: "no-data", value: null, samples: 0 };
  const answered = records.filter((r) => r.initialized === true).length;
  const exitedEarly = records.filter((r) => r.exitedBeforeEof === true).length;
  const latencies = summarizeLatencies(records.map((r) => r.initializeLatencyMs));
  const ok = answered === records.length && exitedEarly === 0 && (latencies.p99 === null || latencies.p99 <= 2000);
  return {
    status: ok ? "ok" : "breach",
    value: { answered, total: records.length, exitedBeforeEof: exitedEarly, p99Ms: latencies.p99 },
    samples: records.length
  };
}

function evalA3(records) {
  if (!records || records.length === 0) return { status: "no-data", value: null, samples: 0 };
  const attached = records.filter((r) => r.attached === true && (r.attachLatencyMs ?? 0) <= 30_000).length;
  const latencies = summarizeLatencies(records.map((r) => r.attachLatencyMs));
  return {
    status: attached === records.length ? "ok" : "breach",
    value: { attached, total: records.length, p99Ms: latencies.p99 },
    samples: records.length
  };
}

function groupByHost(records, hostProfiles, evaluator) {
  const byHost = {};
  for (const host of hostProfiles) {
    const hostRecords = (records ?? []).filter((r) => r.host === host);
    byHost[host] = evaluator(hostRecords);
  }
  return byHost;
}

function rollUpPerHost(byHost, hostProfiles) {
  const entries = hostProfiles.map((h) => byHost[h]);
  const totalSamples = entries.reduce((sum, e) => sum + e.samples, 0);
  if (totalSamples === 0) return { status: "no-data", value: null, samples: 0 };
  const hasBreach = entries.some((e) => e.status === "breach");
  const allOk = entries.every((e) => e.status === "ok" || e.status === "N-A");
  return {
    status: hasBreach ? "breach" : allOk ? "ok" : "no-data",
    value: {
      okHosts: entries.filter((e) => e.status === "ok").length,
      breachHosts: entries.filter((e) => e.status === "breach").length,
      noDataHosts: entries.filter((e) => e.status === "no-data").length
    },
    samples: totalSamples
  };
}

export function evaluateSloReport({
  scenario,
  seed = 0,
  hostProfiles = [],
  observations = {},
  startedAt = new Date().toISOString(),
  finishedAt = new Date().toISOString(),
  artefacts = {}
}) {
  const hosts = [...hostProfiles];
  const criteria = CRITERIA_IDS.map((id) => {
    if (id === "A1") {
      const byHost = groupByHost(observations.boot, hosts, evalA1);
      return { id, target: TARGET_TEXT[id], ...rollUpPerHost(byHost, hosts), byHost };
    }
    if (id === "A3") {
      const byHost = groupByHost(observations.rebootAttach, hosts, evalA3);
      return { id, target: TARGET_TEXT[id], ...rollUpPerHost(byHost, hosts), byHost };
    }
    if (id === "A15") {
      const covered = hosts.filter((host) =>
        Object.values(observations).some((arr) => Array.isArray(arr) && arr.some((r) => r?.host === host))
      );
      const ok = hosts.length > 0 && covered.length === hosts.length;
      return {
        id,
        target: TARGET_TEXT[id],
        status: hosts.length === 0 ? "no-data" : ok ? "ok" : "breach",
        value: { coveredHosts: covered.length, expectedHosts: hosts.length },
        samples: covered.length
      };
    }
    const base = { id, target: TARGET_TEXT[id], status: "no-data", value: null, samples: 0 };
    if (PER_HOST_CRITERIA.has(id)) {
      base.byHost = Object.fromEntries(hosts.map((h) => [h, { status: "no-data", value: null, samples: 0 }]));
    }
    return base;
  });

  const summary = {
    ok: criteria.filter((c) => c.status === "ok").length,
    breach: criteria.filter((c) => c.status === "breach").length,
    noData: criteria.filter((c) => c.status === "no-data").length,
    notApplicable: criteria.filter((c) => c.status === "N-A").length,
    overall: criteria.some((c) => c.status === "breach") ? "breach" : "ok"
  };

  return {
    schemaVersion: SOAK_REPORT_SCHEMA_VERSION,
    targetStatus: TARGET_STATUS,
    scenario,
    seed,
    startedAt,
    finishedAt,
    hosts,
    criteria,
    summary,
    artefacts
  };
}

export function validateSoakReport(report) {
  const errors = [];
  if (!report || typeof report !== "object") return { valid: false, errors: ["report must be an object"] };
  if (report.schemaVersion !== SOAK_REPORT_SCHEMA_VERSION) errors.push(`schemaVersion must be ${SOAK_REPORT_SCHEMA_VERSION}`);
  if (report.targetStatus !== TARGET_STATUS) errors.push(`targetStatus must be "${TARGET_STATUS}"`);
  if (typeof report.scenario !== "string" || report.scenario.length === 0) errors.push("scenario must be non-empty string");
  if (!Array.isArray(report.hosts)) errors.push("hosts must be an array");
  if (!Array.isArray(report.criteria) || report.criteria.length !== CRITERIA_IDS.length) {
    errors.push(`criteria must contain all ${CRITERIA_IDS.length} entries`);
  } else {
    const seen = new Set();
    for (const entry of report.criteria) {
      if (!entry || !CRITERIA_IDS.includes(entry.id)) {
        errors.push(`invalid criterion id: ${String(entry?.id)}`);
        continue;
      }
      if (seen.has(entry.id)) errors.push(`duplicate criterion id: ${entry.id}`);
      seen.add(entry.id);
      if (!VALID_STATUSES.has(entry.status)) errors.push(`${entry.id} has invalid status: ${String(entry.status)}`);
      if (typeof entry.samples !== "number" || entry.samples < 0) errors.push(`${entry.id}.samples must be >= 0`);
      if (PER_HOST_CRITERIA.has(entry.id)) {
        if (!entry.byHost || typeof entry.byHost !== "object") {
          errors.push(`${entry.id} must include byHost map`);
        } else if (Array.isArray(report.hosts)) {
          for (const host of report.hosts) {
            const h = entry.byHost[host];
            if (!h || !VALID_STATUSES.has(h.status)) errors.push(`${entry.id}.byHost.${host} missing or invalid`);
          }
        }
      }
    }
  }
  if (!report.summary || typeof report.summary !== "object") errors.push("summary must be an object");
  return { valid: errors.length === 0, errors };
}

export function writeSoakReport(filePath, report) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}
