import { describe, expect, it } from "vitest";

import { MEMORY_MAX_ENV } from "./launch-config-capture.js";
import {
  resumeLaunchConfigCapture,
  resumeLaunchConfigCaptureEnv,
  resumeLaunchConfigCaptureFailure,
} from "./resume-launch-config.js";

const CAPTURED_AT = "2026-01-01T00:00:00.000Z";

describe("AUTO6d — the resume captures the decision it actually made", () => {
  it("records no name for a resume that carried no choice, keeping both absences verified", () => {
    // The spawn used the default name and the launching shell's cap: neither was
    // decided here, so the row must not freeze either as a verified pin.
    expect(
      resumeLaunchConfigCapture({
        choice: undefined,
        chosenName: "session-a",
        priorCapturedAt: CAPTURED_AT,
      }),
    ).toEqual({ optedOut: false });
  });

  it("records the name an explicit pin really carried", () => {
    expect(
      resumeLaunchConfigCapture({
        choice: { on: true, name: "bridge-b" },
        chosenName: "bridge-b",
        priorCapturedAt: CAPTURED_AT,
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
        priorCapturedAt: CAPTURED_AT,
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
    ).toEqual({ remoteControlName: "session-a", optedOut: false });
  });
});

describe("AUTO6d — the resume imposes no memory cap of its own", () => {
  it("leaves no cap for the capture to read, whatever the launching shell holds", () => {
    // A resume imposes no memory cap of its own. Passing process.env straight
    // through would record the launching shell's H2A_NATIVE_SESSION_MEMORY_MAX
    // as this row's verified capture, and the next launch would impose it.
    const saved = process.env[MEMORY_MAX_ENV];
    try {
      process.env[MEMORY_MAX_ENV] = "4294967296";
      expect(
        resumeLaunchConfigCaptureEnv({
          choice: { on: true },
          chosenName: "session-a",
          priorCapturedAt: CAPTURED_AT,
        }),
      ).toEqual({ remoteControlName: "session-a", optedOut: false, env: {} });
    } finally {
      if (saved === undefined) delete process.env[MEMORY_MAX_ENV];
      else process.env[MEMORY_MAX_ENV] = saved;
    }
  });
});

describe("AUTO6d — a failed capture is reported, not swallowed", () => {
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
