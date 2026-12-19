// H-2 (decision-dossier return flow, contract C2): the publish ledger is written only after a
// successful Focus publish. Fixtures and a fake worker only: no Pages binding is ever touched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createFocusBuildManager } from "../dist/index.js";

const ARTIFACT_ID = "0b6f2d4e-1c3a-4f5e-9a7b-2d1e3f4a5b6c";
const JOBS_HREF = new URL("../dist/runtime/mcp/focus-jobs.js", import.meta.url).href;
const REQUESTER = {
  instance: "workstation-a:fixture-builder",
  h2aSessionId: "sess-fixture-0001",
  repoRoot: "/fixture/repo",
  trackWorkspace: "ws:fixture"
};

function dossier() {
  const option = (id, label) => ({ kind: "option", id, targetRef: id, label, annotation: "none" });
  return {
    ref: "dec-fixture-ledger",
    title: "Fixture dossier",
    sections: [
      { kind: "question", id: "q-banner", targetRef: "q-banner", question: "Which color for the banner?", state: "open" },
      {
        kind: "optionSet", id: "os-banner", targetRef: "os-banner", questionId: "q-banner",
        options: [option("opt-blue", "Blue"), option("opt-green", "Green")]
      },
      { kind: "question", id: "D7", targetRef: "D7", question: "Rotate the signing keys of the relay?", state: "open" },
      {
        kind: "optionSet", id: "os-keys", targetRef: "os-keys", questionId: "D7",
        options: [option("opt-now", "Now"), option("opt-later", "Later"), option("opt-never", "Never")]
      }
    ]
  };
}

function fakeWorker(dir, { ok, releaseId }) {
  const path = join(dir, `worker-${releaseId}.mjs`);
  const result = ok
    ? {
        ok: true, bytes: 1, warnings: [],
        publish: {
          federation: "fixture-prod", workspaceRef: "ws-fixture", bindingName: "focus-fixture",
          artifactId: ARTIFACT_ID, releaseId, digest: `sha256:${"a".repeat(64)}`, files: [], restricted: true
        }
      }
    : { ok: false, error: "publish refused", refusals: [{ code: "publish_failed", message: "publish refused" }] };
  writeFileSync(path, `
import { FOCUS_WORKER_RESULT_MARKER } from ${JSON.stringify(JOBS_HREF)};
for await (const _ of process.stdin) {}
process.stdout.write(FOCUS_WORKER_RESULT_MARKER + ${JSON.stringify(JSON.stringify(result))} + "\\n");
`, "utf8");
  return path;
}

async function publishOnce(t, root, input, worker, dossierReturn) {
  const manager = createFocusBuildManager({ stateRoot: root, workerScript: worker, now: () => Date.parse("2026-12-19T10:00:00Z") });
  t.after(() => manager.close());
  const submitted = manager.submit({
    workspaceRoot: root, input, publish: { artifactId: ARTIFACT_ID }, dossierReturn
  });
  assert.equal(submitted.ok, true);
  const result = await manager.getResult(submitted.jobId, 15_000);
  assert.ok(result.state === "succeeded" || result.state === "failed", JSON.stringify(result));
  return result;
}

function fixtureRoot(t) {
  const base = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "h2-ledger-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "dossier.json");
  writeFileSync(input, JSON.stringify(dossier()), "utf8");
  return { root, input, ledger: join(root, "dossier-return", "ledger", `${ARTIFACT_ID}.json`) };
}

test("H-2: a successful publish writes the C2 ledger with release map, requester and owner default", async (t) => {
  const { root, input, ledger } = fixtureRoot(t);
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-1" }), {
    requester: REQUESTER, claimOk: ["D1", "D7"]
  });
  assert.ok(existsSync(ledger), "publish fixture left no ledger");
  const doc = JSON.parse(readFileSync(ledger, "utf8"));
  assert.equal(doc.v, 1);
  assert.equal(doc.artifactId, ARTIFACT_ID);
  assert.equal(doc.federation, "fixture-prod");
  assert.equal(doc.workspaceRef, "ws-fixture");
  assert.deepEqual(doc.requester, REQUESTER);
  assert.equal(doc.allowedResponders, "owner");
  assert.equal(doc.currentReleaseId, "rel-1");
  assert.equal(doc.open, true);
  assert.equal(doc.closeAfter, "2027-01-02T10:00:00.000Z");
  const hash12 = createHash("sha256").update(root).digest("hex").slice(0, 12);
  assert.equal(doc.relay, `focus:dossier-return:${hash12}`);
  assert.equal(doc.releases.length, 1);
  const [release] = doc.releases;
  assert.equal(release.releaseId, "rel-1");
  assert.equal(release.documentDigest, `sha256:${"a".repeat(64)}`);
  assert.equal(release.publishedAt, "2026-12-19T10:00:00.000Z");
  assert.deepEqual(release.questions, [
    {
      code: "D1", questionId: "q-banner", trackDecisionId: null, proof: "claim-ok",
      options: [{ code: "A", optionId: "opt-blue" }, { code: "B", optionId: "opt-green" }]
    },
    {
      // Denylisted class (keys/signers): forced to native-required even though the requester asked claim-ok.
      code: "D7", questionId: "D7", trackDecisionId: null, proof: "native-required",
      options: [{ code: "A", optionId: "opt-now" }, { code: "B", optionId: "opt-later" }, { code: "C", optionId: "opt-never" }]
    }
  ]);
});

test("H-2: without a claim-ok request every question stays native-required", async (t) => {
  const { root, input, ledger } = fixtureRoot(t);
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-1" }), { requester: REQUESTER });
  const doc = JSON.parse(readFileSync(ledger, "utf8"));
  assert.deepEqual(doc.releases[0].questions.map((q) => q.proof), ["native-required", "native-required"]);
});

test("H-2: a republish appends a release and moves currentReleaseId", async (t) => {
  const { root, input, ledger } = fixtureRoot(t);
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-1" }), { requester: REQUESTER });
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-2" }), { requester: REQUESTER });
  const doc = JSON.parse(readFileSync(ledger, "utf8"));
  assert.equal(doc.currentReleaseId, "rel-2");
  assert.deepEqual(doc.releases.map((r) => r.releaseId), ["rel-1", "rel-2"]);
});

test("H-2: a failed publish or a publish without requester writes no ledger", async (t) => {
  const { root, input, ledger } = fixtureRoot(t);
  const failed = await publishOnce(t, root, input, fakeWorker(root, { ok: false, releaseId: "rel-x" }), { requester: REQUESTER });
  assert.equal(failed.state, "failed");
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-y" }), undefined);
  assert.equal(existsSync(ledger), false);
});

test("H-2: ledger codes match focus-interactive decisionCodes()/optionCode() (drift guard)", async (t) => {
  const { decisionCodes, optionCode } = await import("../../focus-interactive/dist/response-line.js");
  const { root, input, ledger } = fixtureRoot(t);
  await publishOnce(t, root, input, fakeWorker(root, { ok: true, releaseId: "rel-1" }), { requester: REQUESTER });
  const doc = JSON.parse(readFileSync(ledger, "utf8"));
  const questions = dossier().sections.filter((s) => s.kind === "question");
  assert.deepEqual(doc.releases[0].questions.map((q) => q.code), decisionCodes(questions));
  for (const q of doc.releases[0].questions) {
    assert.deepEqual(q.options.map((o) => o.code), q.options.map((_, i) => optionCode(i)));
  }
});
