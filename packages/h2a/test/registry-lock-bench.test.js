import assert from "node:assert/strict";
import test from "node:test";
import { runRegistryLockBench } from "../scripts/bench-registry-lock.mjs";

test("deterministic registry-lock bench reports all four contention dimensions", { timeout: 90_000 }, async () => {
  const report = await runRegistryLockBench({
    rows: 200, quarantineFiles: 20, consentEntries: 10, concurrency: 2
  });
  assert.equal(report.params.rows, 200);
  assert.ok(report.scanSize.largeVerifyMs >= 0);
  assert.ok(report.scanSize.largePossessionMs >= 0);
  assert.ok(report.consentHistory.entriesNMs >= 0);
  assert.ok(report.quarantine.lockWithQuarantineMs >= 0);
  assert.equal(report.concurrentAcquisitions.succeeded + report.concurrentAcquisitions.failed, 2);
  assert.ok(report.concurrentAcquisitions.wallMs >= 0);
});
