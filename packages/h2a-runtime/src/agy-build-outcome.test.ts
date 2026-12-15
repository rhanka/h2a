import { describe, expect, it } from "vitest";
import { consumeAgyBuildOutcome } from "./agy-build-outcome.js";

const proof = { version: 1, model: "model-a", effort: "high" } as const;
const identity = { type: "identity", model: proof.model, effort: proof.effort };
const tool = { type: "tool_result", operation: "write", status: "ok" };
const denied = { ...tool, status: "denied" };
const done = { type: "result", status: "ok" };
const refused = { type: "error", code: "refused" };
const quota = { type: "error", code: "quota" };
const line = (event: unknown) => JSON.stringify(event) + "\n";
const stream = (...events: unknown[]) => Buffer.from(events.map(line).join(""));
const run = (...events: unknown[]) => consumeAgyBuildOutcome([stream(...events)], 0, ["write"], proof);

describe("AGY BUILD outcome v1", () => {
  it("exit zero following a denied required operation is failure", () => {
    expect(run(identity, denied, done)).toMatchObject({ ok: false, reason: "agy-tool-denied" });
  });

  const complete = stream(identity, tool, done);
  const consume = (chunks: Uint8Array[], exit: number | null = 0) =>
    consumeAgyBuildOutcome(chunks, exit, ["write"], proof);
  const invalid = { ok: false, reason: "agy-output-invalid" };
  const incomplete = { ok: false, reason: "agy-output-incomplete" };
  const unverified = { ok: false, reason: "agy-model-unverified" };

  it("accepts every split including a UTF-8 split and CRLF", () => {
    const bytes = stream(identity, { ...tool, operation: "é" }, done);
    for (let i = 0; i <= bytes.length; i++) {
      const chunks = [bytes.subarray(0, i), bytes.subarray(i)];
      expect(consumeAgyBuildOutcome(chunks, 0, ["é"], proof).ok).toBe(true);
    }
    expect(consume([Buffer.from(complete.toString().replaceAll("\n", "\r\n"))]).ok).toBe(true);
  });

  it("rejects empty streams and missing terminal results", () => {
    expect(consume([])).toMatchObject(incomplete);
    expect(run(identity, tool)).toMatchObject(incomplete);
  });

  it("rejects a truncated final line even after a result", () => {
    for (const trim of [1, 5]) expect(consume([complete.subarray(0, -trim)])).toMatchObject(incomplete);
    expect(consume([complete, Buffer.from("{")])).toMatchObject(incomplete);
  });

  it("bounds a split line in bytes excluding LF", () => {
    const padding = Buffer.alloc(65_536 - stream(identity).length + 1, 32);
    expect(consume([padding, complete]).ok).toBe(true);
    expect(consume([padding, Buffer.from(" "), complete])).toMatchObject(invalid);
  });

  it("bounds total bytes including LF", () => {
    const block = Buffer.from(line(identity).padStart(65_536));
    const prefix = Array<Buffer>(15).fill(block);
    const tail = Buffer.alloc(65_536 - complete.length, 32);
    expect(consume([...prefix, tail, complete]).ok).toBe(true);
    expect(consume([...prefix, tail, complete, Buffer.from(" ")])).toMatchObject(invalid);
  });

  it("bounds event count", () => {
    const prefix = Buffer.from(line(identity).repeat(1021));
    expect(consume([prefix, complete]).ok).toBe(true);
    expect(consume([prefix, stream(identity), complete])).toMatchObject(invalid);
  });

  it("recognizes provider refusal and quota without a result", () => {
    expect(run(refused)).toMatchObject({ ok: false, reason: "agy-provider-refused" });
    expect(run(quota)).toMatchObject({ ok: false, reason: "agy-provider-quota" });
  });

  it("requires each distinct operation and preserves failures across retries", () => {
    expect(run(identity, { ...tool, operation: "read" }, done)).toMatchObject(incomplete);
    expect(consumeAgyBuildOutcome([complete], 0, ["write", "read"], proof)).toMatchObject(incomplete);
    expect(consumeAgyBuildOutcome([complete], 0, ["write", "write"], proof)).toMatchObject(invalid);
    expect(consumeAgyBuildOutcome([complete], 0, [""], proof)).toMatchObject(invalid);
    expect(consumeAgyBuildOutcome([complete], 0, ["a".repeat(257)], proof)).toMatchObject(invalid);
    expect(run(identity, { ...tool, status: "failed" }, tool, done)).toMatchObject(invalid);
    expect(run(identity, { ...tool, status: "failed" }, done)).toMatchObject(invalid);
    expect(run(identity, tool, denied, done)).toMatchObject({ ok: false, reason: "agy-tool-denied" });
    expect(run(identity, { ...denied, operation: "read" }, tool, done).ok).toBe(true);
    const quotedOp = 'a"b":c';
    expect(consumeAgyBuildOutcome([stream(identity, { ...tool, operation: quotedOp }, done)], 0, [quotedOp], proof).ok).toBe(true);
  });

  it("requires successful process and terminal status", () => {
    expect(consume([complete], 7)).toMatchObject(incomplete);
    expect(consume([complete], null)).toMatchObject(incomplete);
    expect(run(identity, tool, { ...done, status: "failed" })).toMatchObject(invalid);
  });

  it("rejects absent, uncorroborated and conflicting claims", () => {
    expect(run(tool, done)).toMatchObject(unverified);
    expect(consumeAgyBuildOutcome([complete], 0, ["write"])).toMatchObject(unverified);
    for (const change of [{ model: "other" }, { effort: "low" }]) {
      expect(run({ ...identity, ...change }, tool, done)).toMatchObject(unverified);
      expect(run({ ...identity, ...change }, identity, tool, done)).toMatchObject(unverified);
    }
    const extra = { ...proof, source: "stream" };
    expect(consumeAgyBuildOutcome([complete], 0, ["write"], extra)).toMatchObject(unverified);
    expect(consumeAgyBuildOutcome([complete], 0, ["write"], { ...proof, version: 2 as never })).toMatchObject(unverified);
  });

  it("accepts a corroborated model and effort", () => {
    expect(consume([complete])).toEqual({
      ok: true, verified: true, diagnostics: { events: 3, missing: 0, exitZero: true },
    });
  });

  it("applies precedence independently of failure order", () => {
    expect(run(denied, quota, null)).toMatchObject({ reason: "agy-tool-denied" });
    expect(run(quota, null)).toMatchObject({ reason: "agy-provider-quota" });
    expect(run(refused, null)).toMatchObject({ reason: "agy-provider-refused" });
    expect(run(quota, denied, refused, tool)).toMatchObject({ reason: "agy-tool-denied" });
    expect(run(denied, tool, quota)).toMatchObject({ reason: "agy-tool-denied" });
    expect(run(identity, { ...tool, status: "failed" }, denied, done)).toMatchObject({ reason: "agy-tool-denied" });
    expect(run(identity, { ...tool, status: "failed" }, quota, done)).toMatchObject({ reason: "agy-provider-quota" });
    expect(run(identity, { ...tool, status: "failed" }, refused, done)).toMatchObject({ reason: "agy-provider-refused" });
    expect(run(refused, quota)).toMatchObject({ reason: "agy-provider-quota" });
    expect(run(quota, refused)).toMatchObject({ reason: "agy-provider-quota" });
    expect(run(null)).toMatchObject(invalid);
    expect(run(done)).toMatchObject(incomplete);
  });

  it("rejects malformed UTF-8, JSON, ambiguous records and trailing events", () => {
    for (const bad of [Buffer.from([255, 10]), Buffer.from("{\n"), Buffer.from("\n"),
      Buffer.from('{"type":"result","status":"failed","status":"ok"}\n'),
      Buffer.from('AGY_ERROR {"status":"RESOURCE_EXHAUSTED"}\n')]) {
      expect(consume([stream(identity, tool), bad])).toMatchObject(invalid);
    }
    for (const event of [[], null, { type: "unknown" }, { model: proof.model },
      { type: "tool_result", operation: { name: "write" }, status: "ok" },
      { type: "event", message: { model: proof.model } },
      { ...tool, operation: "   " }, { ...tool, status: true }, { ...quota, code: "other" }]) {
      expect(run(identity, event, tool, done)).toMatchObject(invalid);
    }
    expect(run(identity, tool, done, done)).toMatchObject(invalid);
  });

  it("never projects raw content or parser errors", () => {
    const secret = "PRIVATE-CONTENT";
    const claim = { ...identity, model: secret };
    expect(run(claim, { ...denied, operation: secret }, done)).toEqual({
      ...incomplete, diagnostics: { events: 3, missing: 1, exitZero: true },
    });
    for (const field of ["prompt", "arguments", "contents"]) {
      expect(run(identity, { ...tool, [field]: secret }, done)).toEqual({
        ...invalid, diagnostics: { events: 1, missing: 1, exitZero: true },
      });
    }
    expect(JSON.stringify(consume([Buffer.from(secret + "\n")]))).not.toContain(secret);
  });
});
