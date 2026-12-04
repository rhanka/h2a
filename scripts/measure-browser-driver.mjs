#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { connectFixtureClient, makeBrowserFixture, startFixtureCentral } from "../packages/h2a/test/helpers/central-browser-fixture.js";

const [chromium, playwright] = process.argv.slice(2);
if (!chromium || !playwright || process.platform !== "linux") {
  throw new Error("Supply an installed Chromium executable and a cached Playwright MCP cli.js on Linux.");
}
const seconds = Number(process.env.H2A_BROWSER_BENCH_SECONDS ?? 60);
const repetitions = 3;
const intervalMs = Number(process.env.H2A_BROWSER_BENCH_INTERVAL_MS ?? 2500);
const cases = (process.env.H2A_BROWSER_BENCH_CASES ?? "1:1,4:1,8:1,4:2,8:2").split(",").map(value => value.split(":").map(Number));
assert.ok(Number.isFinite(seconds) && seconds > 0 && Number.isFinite(intervalMs) && intervalMs > 0);
const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];

function footprint(browserPids, driverPids, shimPids, centralPid) {
  const processes = execFileSync("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8" }).trim().split("\n")
    .map(line => line.trim().split(/\s+/).map(Number));
  const descendants = new Set(browserPids);
  let count;
  do {
    count = descendants.size;
    for (const [pid, parent] of processes) if (descendants.has(parent)) descendants.add(pid);
  } while (descendants.size > count);
  const driver = new Set(driverPids);
  const shims = new Set(shimPids);
  const memory = { browser: 0, playwright: 0, shims: 0, central: 0 };
  const ticks = new Map();
  for (const [pid, , rss] of processes) {
    const role = pid === centralPid ? "central" : descendants.has(pid) ? "browser" : driver.has(pid) ? "playwright" : shims.has(pid) ? "shims" : undefined;
    if (!role) continue;
    memory[role] += rss / 1024;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
      ticks.set(pid, Number(fields[11]) + Number(fields[12]));
    } catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
  }
  return { memory, ticks };
}

const call = async (session, name, args) => {
  const result = await session.client.callTool({ name, arguments: args }, undefined, { timeout: 10000 });
  assert.ok(!result.isError, JSON.stringify(result.content));
};

async function measure(agents, endpoints, mode) {
  const f = await makeBrowserFixture(chromium, { endpoints });
  const clients = [];
  try {
    const central = await startFixtureCentral(f);
    for (let i = 0; i < agents; i++) clients.push(await connectFixtureClient(f, `agent-${i}`));
    const shims = clients.map(client => client.pid);
    const baseline = footprint([], [], shims, central.pid).memory.central;
    const users = mode === "central" ? clients.slice() : [];
    if (mode === "legacy") {
      for (let i = 0; i < agents; i++) {
        const session = await connectFixtureClient(f, `playwright-${i}`, { playwright, endpoint: f.browsers[i % endpoints].url });
        users.push(session);
        clients.push(session);
      }
    }
    const getFootprint = () => footprint(f.browsers.map(browser => browser.pid), mode === "legacy" ? users.map(user => user.pid) : [], shims, central.pid);
    const browserLatencies = [];
    const identityLatencies = [];
    let identityFailures = 0;
    let browserFailures = 0;
    let missed = 0;
    async function sequence(user, i, record) {
      const before = performance.now();
      await call(user, "browser_navigate", { url: f.origin + `/agent-${i}`, ...(mode === "central" ? { endpoint: `browser-${i % endpoints}` } : {}) });
      await call(user, "browser_type", { element: "Name", target: "#name", text: "fixture" });
      await call(user, "browser_click", { element: "Click me", target: "button" });
      await call(user, "browser_evaluate", { function: "() => document.querySelector('#output').textContent" });
      if (record) browserLatencies.push(performance.now() - before);
      const identityStart = performance.now();
      try {
        await call(clients[i], "h2a_identity_status", {});
        if (record) identityLatencies.push(performance.now() - identityStart);
      } catch (error) {
        if (!record) throw error;
        identityFailures++;
      }
    }
    for (const [i, user] of users.entries()) await sequence(user, i, false);
    await delay(1000);
    const idle = [];
    const active = [];
    let cpuSeconds = 0;
    let completed = 0;
    for (let repeat = 0; repeat < repetitions; repeat++) {
      const idleEnd = performance.now() + seconds * 1000;
      while (performance.now() < idleEnd) {
        idle.push(getFootprint().memory);
        await delay(500);
      }
      const before = getFootprint();
      const activeStart = performance.now();
      const activeEnd = activeStart + seconds * 1000;
      const record = setInterval(() => active.push(getFootprint().memory), 500);
      try {
        await Promise.all(users.map(async (user, i) => {
          // Stagger agents and use the same offered schedule in both modes.
          for (let due = activeStart + i * intervalMs / agents; due < activeEnd; due += intervalMs) {
            const now = performance.now();
            if (now - due >= intervalMs) {
              missed++;
              continue;
            }
            if (now < due) await delay(due - now);
            try {
              await sequence(user, i, true);
              completed++;
            } catch {
              browserFailures++;
            }
          }
        }));
      } finally { clearInterval(record); }
      const after = getFootprint();
      for (const [pid, ticks] of after.ticks) cpuSeconds += (ticks - (before.ticks.get(pid) ?? ticks)) / ticksPerSecond;
      active.push(after.memory);
    }
    const aggregate = samples => {
      const median = key => percentile(samples.map(row => row[key]), 0.5);
      return {
        central: median("central"), centralExtra: median("central") - baseline,
        playwright: median("playwright"), shims: median("shims"), browser: median("browser"),
        total: percentile(samples.map(row => Object.values(row).reduce((sum, rss) => sum + rss, 0)), 0.5)
      };
    };
    return { agents, endpoints, mode, seconds, repetitions, intervalMs, baseline, missed, identityFailures, browserFailures, idle: aggregate(idle), active: aggregate(active), completed,
      cpuSecondsPerSequence: cpuSeconds / completed, browserP95Ms: percentile(browserLatencies, 0.95), identityP95Ms: percentile(identityLatencies, 0.95) };
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await f.stop();
  }
}

for (const [agents, endpoints] of cases) {
  for (const mode of ["central", "legacy"]) {
    process.stdout.write(JSON.stringify(await measure(agents, endpoints, mode)) + "\n");
  }
}
