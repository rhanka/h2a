import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecretStreamScrubber, scrubSecret } from "../dist/secret-scrubber.js";

// Fictitious values only: never a real credential.
const KEY = "fict-KEY-0123456789abcdef";
const OTHER = "zz-other-fictitious-token";

describe("secret-scrubber", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("redacts secrets split across arbitrary chunk boundaries, flushes held prefixes within 25 ms, and emits non-prefix chunks immediately", () => {
    expect(scrubSecret(`a ${KEY} b ${KEY}`, KEY)).toBe("a [REDACTED] b [REDACTED]");
    expect(scrubSecret("unchanged", undefined)).toBe("unchanged");

    const out: string[] = [];
    const scrubber = createSecretStreamScrubber([KEY, OTHER, ""], { flushMs: 25, emit: (text) => out.push(text) });

    // A chunk that does not end in any secret prefix is emitted on the same feed() call.
    scrubber.feed("hello world\n");
    expect(out).toEqual(["hello world\n"]);

    // Every split point of each secret is redacted, including a split after its first character.
    for (const secret of [KEY, OTHER]) {
      for (let cut = 1; cut < secret.length; cut++) {
        out.length = 0;
        scrubber.feed(`pre ${secret.slice(0, cut)}`);
        expect(out.join("")).toBe("pre ");
        scrubber.feed(`${secret.slice(cut)} post`);
        expect(out.join("")).toBe("pre [REDACTED] post");
      }
    }

    // One character at a time, with both secrets interleaved: nothing leaks.
    out.length = 0;
    for (const char of `x${KEY}y${OTHER}${KEY}z`) scrubber.feed(char);
    scrubber.end();
    const joined = out.join("");
    expect(joined).toBe("x[REDACTED]y[REDACTED][REDACTED]z");
    expect(joined).not.toContain(KEY.slice(0, 6));

    // A self-overlapping false start ("ff" before "fict-") holds only the real prefix tail.
    out.length = 0;
    scrubber.feed("ff");
    expect(out.join("")).toBe("f");
    scrubber.feed(`ict-KEY-0123456789abcdef!`);
    expect(out.join("")).toBe("f[REDACTED]!");

    // A trailing partial prefix that never completes is flushed after the 25 ms idle window.
    out.length = 0;
    scrubber.feed("tail fict-K");
    expect(out.join("")).toBe("tail ");
    vi.advanceTimersByTime(24);
    expect(out.join("")).toBe("tail ");
    vi.advanceTimersByTime(1);
    expect(out.join("")).toBe("tail fict-K");

    // end() flushes a held prefix immediately and cancels the pending timer.
    out.length = 0;
    scrubber.feed("last z");
    expect(out.join("")).toBe("last ");
    scrubber.end();
    expect(out.join("")).toBe("last z");
    vi.advanceTimersByTime(100);
    expect(out.join("")).toBe("last z");

    // No secret configured: chunks pass through untouched and nothing is held.
    const plain: string[] = [];
    const passthrough = createSecretStreamScrubber([], { flushMs: 25, emit: (text) => plain.push(text) });
    passthrough.feed("fict-");
    expect(plain).toEqual(["fict-"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
