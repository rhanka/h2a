import { StringDecoder } from "node:string_decoder";
import { runInNewContext } from "node:vm";
import { setFlagsFromString } from "node:v8";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecretStreamScrubber, scrubSecret } from "../dist/secret-scrubber.js";

// Fictitious values only: never a real credential.
const KEY = "fict-KEY-0123456789abcdef";
const OTHER = "zz-other-fictitious-token";

function collect(secrets: readonly string[]) {
  const out: string[] = [];
  const scrubber = createSecretStreamScrubber(secrets, { flushMs: 25, emit: (text) => out.push(text) });
  return { out, scrubber, text: () => out.join("") };
}

describe("secret-scrubber", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("redacts secrets split across arbitrary chunk boundaries, flushes held prefixes within 25 ms, and emits non-prefix chunks immediately", () => {
    expect(scrubSecret(`a ${KEY} b ${KEY}`, KEY)).toBe("a [REDACTED] b [REDACTED]");
    expect(scrubSecret("unchanged", undefined)).toBe("unchanged");

    const { out, scrubber } = collect([KEY, OTHER, ""]);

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
    for (const char of `x${KEY}y${OTHER}${KEY}!`) scrubber.feed(char);
    const joined = out.join("");
    expect(joined).toBe("x[REDACTED]y[REDACTED][REDACTED]!");
    expect(joined).not.toContain(KEY.slice(0, 6));

    // A self-overlapping false start ("ff" before "fict-") holds only the real prefix tail.
    out.length = 0;
    scrubber.feed("ff");
    expect(out.join("")).toBe("f");
    scrubber.feed(`ict-KEY-0123456789abcdef!`);
    expect(out.join("")).toBe("f[REDACTED]!");

    // No secret configured: chunks pass through untouched and nothing is held.
    const plain = collect([]);
    plain.scrubber.feed("fict-");
    expect(plain.out).toEqual(["fict-"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails closed on idle flush: a held prefix becomes a marker within 25 ms and a late continuation never completes the secret", () => {
    const { scrubber, text } = collect(["fict-KEY"]);
    scrubber.feed("tail fict-");
    expect(text()).toBe("tail ");
    vi.advanceTimersByTime(24);
    expect(text()).toBe("tail ");
    vi.advanceTimersByTime(1);
    expect(text()).toBe("tail [REDACTED]");
    scrubber.feed("KEY done");
    expect(text()).toBe("tail [REDACTED] done");
    expect(text()).not.toContain("KEY");

    // A held prefix that turns out not to be a secret stays masked (lossy, never leaky).
    const lossy = collect(["fict-KEY"]);
    lossy.scrubber.feed("fict-");
    vi.advanceTimersByTime(25);
    lossy.scrubber.feed("K");
    vi.advanceTimersByTime(25);
    lossy.scrubber.feed("Xok");
    expect(lossy.text()).toBe("[REDACTED]Xok");
  });

  it("end() is terminal: a held prefix becomes a marker and later feeds are dropped", () => {
    const { scrubber, text } = collect(["fict-KEY"]);
    scrubber.feed("last fict-");
    scrubber.end();
    expect(text()).toBe("last [REDACTED]");
    scrubber.feed("KEY");
    scrubber.feed("plain");
    vi.advanceTimersByTime(100);
    expect(text()).toBe("last [REDACTED]");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tracks nested and boundary-overlapping secrets on the original stream", () => {
    for (const [secrets, chunks] of [
      [["abcd", "bc"], ["abc", "d"]],
      [["abc", "bcd"], ["abc", "d"]],
      [["abc", "bcd"], ["a", "b", "c", "d"]],
      [["abcd", "bc"], ["abcd"]],
    ] as const) {
      const { scrubber, text } = collect(secrets);
      for (const chunk of chunks) scrubber.feed(chunk);
      expect(text(), `${secrets.join("|")} fed ${chunks.join("|")}`).toBe("[REDACTED]");
    }
  });

  it("never lets the redaction marker carry a configured secret", () => {
    for (const secrets of [["REDACTED", "x"], ["A"], ["fict-KEY", "D]"], ["fict-KEY", "x[R"]]) {
      const { scrubber, text } = collect(secrets);
      scrubber.feed("x fict-KEY A x");
      scrubber.end();
      for (const secret of secrets) expect(text(), secrets.join("|")).not.toContain(secret);
    }
    // Every fallback marker collides: refuse to build a scrubber rather than leak.
    expect(() => createSecretStreamScrubber(["A", "e", "*", "#"], { emit: () => {} })).toThrow(/marker/);
    // The standalone helper keeps the Vibe behaviour.
    expect(scrubSecret("A", "A")).toBe("[REDACTED]");
  });

  it("does not retain the backing allocation of a large chunk in the held suffix", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    gc();
    const before = process.memoryUsage().heapUsed;
    const scrubber = createSecretStreamScrubber([KEY], { emit: () => {} });
    let chunk: string | undefined = `${"q".repeat(16 * 1024 * 1024)}${KEY.slice(0, 20)}`;
    scrubber.feed(chunk);
    chunk = undefined;
    gc();
    const retained = process.memoryUsage().heapUsed - before;
    expect(retained).toBeLessThan(4 * 1024 * 1024);
    scrubber.end();
  });

  it("handles Unicode secrets, empty-only lists and a noncolliding one-character secret", () => {
    const secret = "fict-\u00e9\u{1f511}-key";
    for (let cut = 1; cut < secret.length; cut++) {
      const { scrubber, text } = collect([secret]);
      scrubber.feed(`<${secret.slice(0, cut)}`);
      scrubber.feed(`${secret.slice(cut)}>`);
      expect(text()).toBe("<[REDACTED]>");
    }
    const empty = collect(["", ""]);
    empty.scrubber.feed("abc");
    expect(empty.text()).toBe("abc");
    const one = collect(["x"]);
    one.scrubber.feed("axb");
    expect(one.text()).toBe("a[REDACTED]b");
  });

  it("commits masking state before calling the sink, so re-entrant feed()/end() from the sink cannot corrupt the stream", () => {
    // Idle flush: the sink feeds again while receiving the idle marker.
    const out: string[] = [];
    let reenter = true;
    const idle = createSecretStreamScrubber(["fict-KEY", "ab"], {
      flushMs: 25,
      emit: (text) => {
        out.push(text);
        if (reenter && text === "[REDACTED]") { reenter = false; idle.feed("afict-"); }
      },
    });
    idle.feed("fict-");
    vi.advanceTimersByTime(25);
    idle.feed("KEYb");
    expect(out.join("")).toBe("[REDACTED]a[REDACTED]b");
    expect(out.join("")).not.toContain("ab");

    // Terminal path: a feed from the end() callback is dropped, never emitted after the terminal flush.
    const tail: string[] = [];
    let ending = false;
    const terminal = createSecretStreamScrubber(["fict-KEY"], {
      emit: (text) => { tail.push(text); if (ending) terminal.feed("KEY plain"); },
    });
    terminal.feed("last fict-");
    ending = true;
    terminal.end();
    expect(tail.join("")).toBe("last [REDACTED]");
    expect(vi.getTimerCount()).toBe(0);

    // Synchronous path: a feed from inside feed()'s emit sees committed state.
    const sync: string[] = [];
    let once = true;
    const nested = createSecretStreamScrubber(["fict-KEY"], {
      emit: (text) => { sync.push(text); if (once) { once = false; nested.feed("KEY!"); } },
    });
    nested.feed("go fict-");
    nested.feed("x fict-KEY.");
    expect(sync.join("")).toBe("go [REDACTED]!x [REDACTED].");
  });

  it("matches a dense, self-overlapping 1 MiB chunk with bounded scratch memory", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const out: string[] = [];
    const scrubber = createSecretStreamScrubber(["xx", "xxx", "fict-KEY"], { emit: (text) => out.push(text) });
    const chunk = `${"x".repeat(1024 * 1024)}.`;
    gc();
    const before = process.memoryUsage().heapUsed;
    scrubber.feed(chunk);
    const growth = process.memoryUsage().heapUsed - before;
    expect(out.join("")).toBe("[REDACTED].");
    expect(growth).toBeLessThan(8 * 1024 * 1024);
  });

  it("redacts across every UTF-8 byte cut when bytes are decoded with a shared StringDecoder", () => {
    const secret = "fict-\u00e9\u{1f511}-key";
    const bytes = Buffer.from(`<${secret}>`, "utf8");
    for (let cut = 1; cut < bytes.length; cut++) {
      const decoder = new StringDecoder("utf8");
      const { scrubber, text } = collect([secret]);
      scrubber.feed(decoder.write(bytes.subarray(0, cut)));
      scrubber.feed(decoder.write(bytes.subarray(cut)));
      scrubber.feed(decoder.end());
      expect(text(), `cut ${cut}`).toBe("<[REDACTED]>");
    }
  });

  it("queues a feed() issued by the sink before it appends the idle marker (reviewer example)", () => {
    const out: string[] = [];
    let reenter = true;
    const scrubber = createSecretStreamScrubber(["ab", "fict-KEY"], {
      flushMs: 25,
      emit: (text) => {
        if (reenter && text === "[REDACTED]") { reenter = false; scrubber.feed("KEYb"); }
        out.push(text);
      },
    });
    scrubber.feed("afict-");
    vi.advanceTimersByTime(25);
    expect(out.join("")).toBe("a[REDACTED]b");
  });

  it("makes a sink failure terminal: no later feed can emit after the sink threw", () => {
    const out: string[] = [];
    const scrubber = createSecretStreamScrubber(["ab", "fict-KEY"], {
      flushMs: 25,
      emit: (text) => { if (text === "[REDACTED]") throw new Error("sink down"); out.push(text); },
    });
    scrubber.feed("afict-");
    expect(() => vi.advanceTimersByTime(25)).toThrow("sink down");
    scrubber.feed("KEYb");
    scrubber.end();
    expect(out.join("")).toBe("a");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never exposes a configured secret when the sink feeds back before or after appending (seeded property)", () => {
    let seed = 0x1140;
    const rand = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
    const pick = (alphabet: string, max: number) =>
      Array.from({ length: 1 + Math.floor(rand() * max) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join("");
    for (let run = 0; run < 3000; run++) {
      const secrets = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick("ab-c", 5)).filter((s) => s.length > 1);
      const out: string[] = [];
      let budget = 6;
      const scrubber = createSecretStreamScrubber(secrets, {
        flushMs: 25,
        emit: (text) => {
          const before = rand() < 0.5;
          const again = budget > 0 && rand() < 0.6 ? (budget--, pick("ab-c", 4)) : undefined;
          if (before && again) scrubber.feed(again);
          out.push(text);
          if (!before && again) scrubber.feed(again);
        },
      });
      for (let step = 0; step < 6; step++) {
        scrubber.feed(pick("ab-c", 4));
        if (rand() < 0.4) vi.advanceTimersByTime(25);
      }
      scrubber.end();
      const text = out.join("");
      for (const secret of secrets) expect(text, `run ${run} secrets ${JSON.stringify(secrets)}`).not.toContain(secret);
    }
  });
});
