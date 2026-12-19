/** Remove every occurrence of a secret from text that may reach a log or an error. */
export function scrubSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

export interface SecretStreamScrubberOptions {
  /** Idle window after which a held trailing prefix is replaced by the marker. */
  flushMs?: number;
  /** Receives scrubbed text, synchronously from feed()/end() or later from the idle flush. */
  emit: (text: string) => void;
}

export interface SecretStreamScrubber {
  /**
   * Text chunks only: callers holding bytes must decode them incrementally (StringDecoder) first.
   * Non-reentrant: a feed()/end() issued while the sink runs is queued and processed, in order,
   * only after the sink returns, so each emission and its state commit are atomic to the sink.
   * A sink that throws ends the scrubber: nothing is emitted after the error.
   */
  feed(chunk: string): void;
  /** Terminal: replace any held prefix by the marker, cancel the timer, drop later feeds. Queued like feed(). */
  end(): void;
}

/** First marker that no configured secret can overlap in the output; [REDACTED] keeps Vibe parity. */
const MARKERS = ["[REDACTED]", "<redacted>", "***", "###"];

/** True when `secret` could appear in output across a `marker`: inside it, around it, or sharing a border. */
function overlapsMarker(secret: string, marker: string): boolean {
  if (marker.includes(secret) || secret.includes(marker)) return true;
  for (let n = 1; n < Math.min(secret.length, marker.length); n++) {
    if (secret.endsWith(marker.slice(0, n)) || secret.startsWith(marker.slice(-n))) return true;
  }
  return false;
}

/** KMP failure table: fail[i] = length of the longest proper border of secret[0..i]. */
function failureTable(secret: string): number[] {
  const fail = new Array<number>(secret.length).fill(0);
  for (let i = 1, k = 0; i < secret.length; i++) {
    while (k > 0 && secret[i] !== secret[k]) k = fail[k - 1] ?? 0;
    if (secret[i] === secret[k]) k++;
    fail[i] = k;
  }
  return fail;
}

/** Length of the longest suffix of `text` that is a proper prefix of `secret`. */
function heldPrefixLength(text: string, secret: string, fail: number[]): number {
  let q = 0;
  for (let i = Math.max(0, text.length - secret.length + 1); i < text.length; i++) {
    while (q > 0 && text[i] !== secret[q]) q = fail[q - 1] ?? 0;
    if (text[i] === secret[q]) q++;
    if (q === secret.length) q = fail[q - 1] ?? 0;
  }
  return q;
}

/**
 * Left-to-right merge of every secret's occurrences into spans, with one
 * cursor per secret as scratch (no per-occurrence storage). The first
 * `masked` chars already sit behind an emitted marker: that span is emitted.
 */
function* redactionSpans(text: string, secrets: readonly string[], masked: number): Generator<[number, number, boolean]> {
  const next = secrets.map((secret) => text.indexOf(secret));
  let [start, end, emitted] = [0, masked, masked > 0];
  for (;;) {
    const k = next.reduce((best, at, j) => (at >= 0 && (best < 0 || at < (next[best] ?? 0)) ? j : best), -1);
    const at = next[k] ?? -1;
    if (at < 0 || at >= end) {
      if (end > start) yield [start, end, emitted];
      if (at < 0) return;
      [start, end, emitted] = [at, at, false];
    }
    end = Math.max(end, at + (secrets[k] ?? "").length);
    next[k] = text.indexOf(secrets[k] ?? "", at + 1);
  }
}

/**
 * Chunk-boundary-safe redaction for a live stream. Matching runs on the
 * original text, so nested or overlapping secrets are redacted as one span.
 * A chunk is emitted on the same feed() call unless it ends in a partial
 * prefix of a secret; only those trailing chars are held (fewer than the
 * longest secret). Fail-closed idle flush: after `flushMs` the held chars are
 * replaced by the marker, and a later continuation of that prefix stays
 * behind it. Residual boundary: a secret interrupted by an escape sequence,
 * or echoed in a derived form (masked, encoded, truncated), is not matched.
 */
export function createSecretStreamScrubber(secrets: readonly string[], options: SecretStreamScrubberOptions): SecretStreamScrubber {
  const flushMs = options.flushMs ?? 25;
  const list = [...new Set(secrets.filter((secret) => secret.length > 0))];
  const marker = MARKERS.find((candidate) => !list.some((secret) => overlapsMarker(secret, candidate)));
  if (marker === undefined) throw new Error("secret-scrubber: every redaction marker collides with a configured secret");
  const tables = list.map((secret) => ({ secret, fail: failureTable(secret) }));
  let held = "";
  let masked = 0; // leading chars of `held` already behind the last emitted marker
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const queue: Array<() => void> = []; // queue[0] is the running op: non-empty means busy
  const emit = (text: string) => { if (text) options.emit(text); };
  const clear = () => { clearTimeout(timer); timer = undefined; };
  // Serializes feed()/end()/idle flush: an op issued from the sink waits until the current op returns.
  const run = (op: () => void) => {
    if (ended || queue.push(op) > 1) return;
    try {
      for (; queue.length > 0; queue.shift()) if (!ended) queue[0]?.();
    } catch (error) {
      [ended, queue.length] = [true, 0]; // a failed sink is terminal
      clear();
      throw error;
    }
  };
  const flush = () => run(mask);
  const mask = () => {
    clear();
    const fresh = held.length > masked && masked === 0;
    masked = held.length;
    if (fresh) emit(marker);
  };
  return {
    feed: (chunk: string) => run(() => {
      clear();
      const text = held + chunk;
      const hold = tables.reduce((max, { secret, fail }) => Math.max(max, heldPrefixLength(text, secret, fail)), 0);
      const cut = text.length - hold;
      let out = "";
      let pos = 0;
      for (const [start, end, emitted] of redactionSpans(text, list, masked)) {
        if (start >= cut && !emitted) break;
        out += text.slice(pos, start) + (emitted ? "" : marker);
        pos = end;
      }
      out += text.slice(pos, cut);
      masked = Math.max(0, pos - cut);
      held = Buffer.from(text.slice(cut), "utf16le").toString("utf16le"); // fresh copy: never pins the chunk
      if (held.length > masked) {
        timer = setTimeout(flush, flushMs);
        timer.unref?.();
      }
      emit(out);
    }),
    end: () => run(() => {
      ended = true; // queued feed()/end() from the sink below are dropped
      mask();
      held = "";
    }),
  };
}
