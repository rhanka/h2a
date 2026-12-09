import { describe, expect, it } from "vitest";

import {
  resumeLaunchConfigCapture,
  resumeLaunchConfigCaptureFailure,
} from "./resume-launch-config.js";

describe("AUTO6d — the resume captures the decision it actually made", () => {
  it("records no name for a resume that carried no choice, keeping both absences verified", () => {
    // The spawn gave this resume the default name and the shell's own cap; the
    // capture states what was DECIDED (nothing stored), so the row's cap reads
    // verified-absent instead of freezing the launching shell's environment.
    expect(
      resumeLaunchConfigCapture({
        choice: undefined,
        chosenName: "session-a",
        priorCapturedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toEqual({ optedOut: false });
  });

  it("records the name an explicit pin really carried", () => {
    expect(
      resumeLaunchConfigCapture({
        choice: { on: true, name: "bridge-b" },
        chosenName: "bridge-b",
        priorCapturedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toEqual({ remoteControlName: "bridge-b", optedOut: false });
  });

  it("records a bare --remote-control as a verified pin of the name the spawn used", () => {
    expect(
      resumeLaunchConfigCapture({
        choice: { on: true },
        chosenName: "session-a",
        priorCapturedAt: undefined,
      }),
    ).toEqual({ remoteControlName: "session-a", optedOut: false });
  });

  it("never turns a verified opt-out into a pin, whatever the prior row said", () => {
    expect(
      resumeLaunchConfigCapture({
        choice: { on: false },
        chosenName: undefined,
        priorCapturedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toEqual({ optedOut: true });
  });

  it("keeps the name a never-captured row already holds, upgrading only its stamp", () => {
    expect(
      resumeLaunchConfigCapture({
        choice: undefined,
        chosenName: "session-a",
        priorCapturedAt: undefined,
      }),
    ).toEqual({ optedOut: false });
  });
});

describe("AUTO6d — a capture that could not be written is reported, not swallowed", () => {
  it("writes one stderr line naming the session and the cause", () => {
    const lines: string[] = [];
    resumeLaunchConfigCaptureFailure(
      "session-a",
      new Error("registry row session-a is unreadable"),
      (chunk) => lines.push(chunk),
    );
    expect(lines.join("")).toBe(
      "[h2a] launch config not captured for session-a: registry row session-a is unreadable\n",
    );
  });
});
