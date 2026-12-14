import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reduceAccount } from "./account.js";
import { ptyLimitReading } from "./account-pty.js";
import { saveFirstLimitTail } from "./node/account-tail.js";

// Fictitious screens: no real Vibe or Muse tail has been measured yet, which is the gap this probe names.
const T0 = Date.parse("2026-03-02T09:00:00.000Z");
const screen = (...last: string[]): string => [...Array.from({ length: 50 }, (_, row) => `row ${row + 1}`), ...last, "", ""].join("\r\n");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("pane-core account-pty", () => {
  it("reads the limit line at the end of a Vibe or Muse screen as exhausted, reset unknown, window source-gap", () => {
    const reading = ptyLimitReading(screen("> build the orchard", "Error: rate limit exceeded   ", "press enter to retry"), T0, "pty:vibe-orchard");
    expect(reading?.observation).toEqual({ key: "unknown", signal: "limit", window: "source-gap", observedAt: new Date(T0).toISOString(), source: "pty-screen", evidenceRef: "pty:vibe-orchard#L52" });
    expect(reduceAccount("unknown", [reading!.observation], T0 + 30 * 24 * 3_600_000)).toMatchObject({ state: "exhausted", nextResetAt: null, windows: [{ kind: "source-gap" }] });
    expect(reading?.tail.split("\n")).toHaveLength(40);
    expect(reading?.tail.endsWith("Error: rate limit exceeded\npress enter to retry")).toBe(true);
    for (const line of ["You’ve hit your usage limit", "You have hit your usage limit.", "Usage limit reached", "quota exhausted", "insufficient credits"]) expect(ptyLimitReading(screen(line), T0, "pty")).toBeDefined();
  });

  it("reads the CLI's own usage-limit wording as the error form it is", () => {
    for (const line of ["You have hit your usage limit.",
      "You have hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 6:06 AM.",
      "Error: You have hit your 5-hour limit · resets 14:00", "You've hit your usage limit", "You’ve hit your weekly limit", "you have hit your rate limit", "You have hit your monthly limit"]) {
      expect(ptyLimitReading(screen("> build the orchard", line), T0, "pty")).toBeDefined();
    }
  });

  it("reads nothing from a provider sentence or a report about the rate limit", () => {
    for (const line of ["the rate limit reached by the API", "Rate limit reached for gpt-5 by the API", "the usage limit reached by the API",
      "You hit your usage limit", "You can hit your usage limit"]) {
      expect(ptyLimitReading(screen(line), T0, "pty")).toBeUndefined();
    }
  });

  it("reads nothing from a working screen or from a line further up the scrollback", () => {
    expect(ptyLimitReading(screen("thinking about rate limits", "esc to interrupt"), T0, "pty")).toBeUndefined();
    expect(ptyLimitReading(screen("the rate limit reached by the API"), T0, "pty")).toBeUndefined();
    expect(ptyLimitReading(screen("quota exceeded", ...Array.from({ length: 12 }, (_, row) => `later ${row}`)), T0, "pty")).toBeUndefined();
    expect(ptyLimitReading(screen("quota exceeded", ...Array.from({ length: 11 }, (_, row) => `later ${row}`)), T0, "pty")).toBeDefined();
    expect(ptyLimitReading("", T0, "pty")).toBeUndefined();
  });

  it("saves the first real tail of a CLI on the station and never replaces it", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "account-tail-")), "limit-tails");
    dirs.push(join(dir, ".."));
    const path = saveFirstLimitTail(dir, "vibe", "first tail");
    expect(path).toBe(join(dir, "vibe-limit-tail.txt"));
    expect(statSync(path!).mode & 0o777).toBe(0o600);
    expect(saveFirstLimitTail(dir, "vibe", "second tail")).toBeUndefined();
    expect(readFileSync(path!, "utf8")).toBe("first tail\n");
    expect(saveFirstLimitTail(dir, "muse", "muse tail")).toBe(join(dir, "muse-limit-tail.txt"));
    for (const refused of [["../vibe", "tail"], ["vibe", ""]] as const) expect(saveFirstLimitTail(dir, refused[0], refused[1])).toBeUndefined();
  });
});
