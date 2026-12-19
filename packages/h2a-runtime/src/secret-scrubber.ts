/** Remove every occurrence of a secret from text that may reach a log or an error. */
export function scrubSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

export interface SecretStreamScrubberOptions {
  /** Idle window after which a held trailing prefix is released as-is. */
  flushMs?: number;
  /** Receives scrubbed text, synchronously from feed()/end() or later from the idle flush. */
  emit: (text: string) => void;
}

export interface SecretStreamScrubber {
  feed(chunk: string): void;
  /** Release any held prefix now and cancel the idle timer. */
  end(): void;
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
 * Chunk-boundary-safe redaction for a live stream. A chunk is emitted on the
 * same feed() call unless it ends in a partial prefix of a secret; only those
 * trailing bytes are held, until the next chunk decides them or `flushMs` of
 * idle time elapses. Residual boundary: a secret interrupted by an escape
 * sequence, or echoed in a derived form (masked, encoded, truncated), is not
 * matched.
 */
export function createSecretStreamScrubber(secrets: readonly string[], options: SecretStreamScrubberOptions): SecretStreamScrubber {
  const flushMs = options.flushMs ?? 25;
  const tables = [...new Set(secrets.filter((secret) => secret.length > 0))]
    .sort((a, b) => b.length - a.length)
    .map((secret) => ({ secret, fail: failureTable(secret) }));
  let held = "";
  let timer: NodeJS.Timeout | undefined;
  const scrub = (text: string) => tables.reduce((acc, { secret }) => scrubSecret(acc, secret), text);
  const emit = (text: string) => { if (text) options.emit(text); };
  const release = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const text = held;
    held = "";
    emit(text);
  };
  return {
    feed(chunk: string): void {
      if (timer) clearTimeout(timer);
      timer = undefined;
      const pending = scrub(held + chunk);
      const hold = tables.reduce((max, { secret, fail }) => Math.max(max, heldPrefixLength(pending, secret, fail)), 0);
      held = pending.slice(pending.length - hold);
      emit(pending.slice(0, pending.length - hold));
      if (hold > 0) {
        timer = setTimeout(release, flushMs);
        timer.unref?.();
      }
    },
    end: release,
  };
}
