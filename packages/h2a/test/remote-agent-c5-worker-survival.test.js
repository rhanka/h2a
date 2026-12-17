import assert from "node:assert/strict";
import test from "node:test";

import {
  installRunnerWorkerLifetimeDeadline,
  installRunnerWorkerParentDeathHandler
} from "../dist/runtime/remote-agent/runner-control.js";

// Remote activation condition (5), PR1 H8: detached worker survival.
// In production detached mode the worker must NOT install parent-death
// suicide or the 2-hour kill timer; both are test-only.

test("C5-WORK-01: parent-death handler is inert without a test-only opt-in", () => {
  const beforeDisconnect = process.listenerCount("disconnect");
  const beforeSighup = process.listenerCount("SIGHUP");
  const disarm = installRunnerWorkerParentDeathHandler({ onDie: () => {} });
  try {
    assert.equal(process.listenerCount("disconnect"), beforeDisconnect, "no disconnect handler in production");
    assert.equal(process.listenerCount("SIGHUP"), beforeSighup, "no SIGHUP handler in production");
  } finally {
    disarm();
  }
});

test("C5-WORK-01b: parent-death handler arms with explicit test-only opt-in", () => {
  const before = process.listenerCount("disconnect");
  const disarm = installRunnerWorkerParentDeathHandler({ onDie: () => {}, testOnly: true });
  try {
    assert.ok(process.listenerCount("disconnect") > before, "test-only arms the handler");
  } finally {
    disarm();
  }
  assert.equal(process.listenerCount("disconnect"), before);
});

test("C5-WORK-02: lifetime deadline arms a finite pre-ready ceiling without maxLifetimeMs", () => {
  // Amendment 12: unbounded lifetime is not approved. Production passes no
  // maxLifetimeMs and must still arm a finite default ceiling.
  let armedMs = null;
  const disarm = installRunnerWorkerLifetimeDeadline({
    onDie: () => {},
    setTimeout: (_fn, ms) => { armedMs = ms; return 1; },
    clearTimeout: () => {}
  });
  try {
    assert.equal(typeof disarm, "function");
    assert.equal(armedMs, 2 * 60 * 60 * 1000, "finite default ceiling");
  } finally {
    disarm();
  }
});

test("C5-WORK-02b: lifetime deadline arms when a test injects maxLifetimeMs", () => {
  let armed = null;
  let died = null;
  const realExit = process.exit;
  process.exit = () => { throw new Error("exit-called"); };
  try {
    const disarm = installRunnerWorkerLifetimeDeadline({
      onDie: (reason) => { died = reason; },
      maxLifetimeMs: 60_000,
      setTimeout: (fn) => { armed = fn; return 1; },
      clearTimeout: () => {}
    });
    assert.ok(armed, "explicit test bound arms a timer");
    assert.throws(() => armed(), /exit-called/);
    assert.equal(died, "lifetime-exceeded", "explicit test bound still fires");
    disarm();
  } finally {
    process.exit = realExit;
  }
});
