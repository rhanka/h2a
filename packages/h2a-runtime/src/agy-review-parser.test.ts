import { expect, it } from "vitest";
import { AgyReviewParser } from "./agy-review-parser.js";

const init = JSON.stringify({ event: "init", conversation_id: "review-a", init: { model: "example" } });
const delta = JSON.stringify({
  event: "step_update", step_update: { conversation_id: "review-a", text_delta: "draft verdict" },
});
const tool = JSON.stringify({ event: "tool_output", result: { status: "SUCCESS", response: "tool text" } });
function result(response: unknown, status = "SUCCESS", conversation_id = "review-a") {
  return JSON.stringify({ event: "result", result: { conversation_id, status, response } });
}

function parse(...chunks: (string | Buffer)[]) {
  const parser = new AgyReviewParser();
  for (const chunk of chunks) parser.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return parser.finish();
}

const invalid = { code: "agy-review-answer-invalid" };

it("reviewTakesOnlySuccessfulResultResponse", () => {
  const interim = [init, delta, tool, ""].join("\r\n");
  const finalAnswer = "  Verdict\nSee sample.ts line 8.\n";
  expect(parse(interim, result(finalAnswer) + "\n")).toEqual({ finalAnswer });
  expect(parse(interim)).toMatchObject(invalid);
  expect(parse(interim, result("failure details", "ERROR"))).toMatchObject(invalid);
});

it("splitUtf8AndFinalLineWithoutNewline", () => {
  const finalAnswer = "Vérifié 🧭 — 合格";
  const bytes = Buffer.from([init, delta, result(finalAnswer)].join("\n"));
  const parser = new AgyReviewParser();
  for (let i = 0; i < bytes.length; i++) parser.push(bytes.subarray(i, i + 1));
  expect(parser.finish()).toEqual({ finalAnswer });
});

it("rejectMissingConflictingOrOversizeAnswer", () => {
  const valid = result("verdict");
  const limit = "é".repeat(32_768);
  expect(parse(init + "\n", result(limit))).toEqual({ finalAnswer: limit });
  // JSON escaping can expand one answer byte to six bytes on the wire.
  const escaped = "\0".repeat(65_536);
  expect(parse(init + "\n", result(escaped))).toEqual({ finalAnswer: escaped });

  for (const [reason, frames] of Object.entries({
    empty: [], missingInit: [valid], missingResult: [init], missingResponse: [init, result(undefined)],
    blank: [init, result(" \t\n")], wrongType: [init, result(["verdict"])],
    malformed: [init, '{"event":"result"'], surrogate: [init, result("\ud800")],
    foreign: [init, result("other", "SUCCESS", "review-b")], missingId: [init, result("text", "SUCCESS", "")],
    duplicate: [init, valid, valid], conflicting: [init, valid, result("other")],
    failedFirst: [init, result("failure", "ERROR"), valid], nonterminal: [init, valid, delta],
    overflow: [init, result(limit + "!")],
  })) {
    expect(parse(frames.join("\n")), reason).toMatchObject(invalid);
  }

  const corrupt = Buffer.from(valid);
  corrupt[corrupt.indexOf("verdict")] = 0xff;
  expect(parse(init + "\n", corrupt)).toMatchObject(invalid);
  // A buffer limit must never turn the tail of an oversized line into a new frame.
  expect(parse(init + "\n", "x".repeat(1024 * 1024), valid)).toMatchObject(invalid);
});
