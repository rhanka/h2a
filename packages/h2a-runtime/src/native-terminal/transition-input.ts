/**
 * inc5-5 — keystrokes typed while a switched-to session is being opened.
 *
 * Once B is painted, the station still waits for the reply to its status
 * request (t6 sentinel) before it opens the input. Bytes reaching the station
 * in that window are of two kinds:
 *
 *  - terminal replies to the queries replayed with B's screen (DSR, DA, OSC
 *    colour reports…): escape sequences that must never reach the agent;
 *  - keystrokes the owner typed because B is already on screen: they belong to
 *    B and must not be lost (the first letter used to vanish).
 *
 * `TransitionKeystrokeFilter` keeps the second kind and drops every escape
 * sequence (CSI, SS3, OSC/DCS/APC/PM/SOS strings, two-byte escapes), even when
 * a sequence is split across reads. Plain text, UTF-8 and control keys (Enter,
 * Backspace, Tab, Ctrl-letters) are kept in order. Special keys that are
 * escape sequences themselves (arrows, Alt-letters, mouse) are dropped in that
 * window, as they were before.
 */
const ESC = 0x1b;
const BEL = 0x07;

type FilterState = "ground" | "esc" | "csi" | "ss3" | "string" | "string-esc";

export class TransitionKeystrokeFilter {
  #state: FilterState = "ground";

  /** Forget a sequence left unfinished by a previous window. */
  reset(): void {
    this.#state = "ground";
  }

  /** True while a sequence is still open (its end may arrive in a later read). */
  get pending(): boolean {
    return this.#state !== "ground";
  }

  /** Keep the keystrokes of `chunk`, drop its escape sequences. */
  feed(chunk: Buffer): Buffer {
    const kept: number[] = [];
    for (const byte of chunk) {
      switch (this.#state) {
        case "ground":
          if (byte === ESC) this.#state = "esc";
          else kept.push(byte);
          break;
        case "esc":
          if (byte === 0x5b /* [ */) this.#state = "csi";
          else if (byte === 0x4f /* O */) this.#state = "ss3";
          else if (
            byte === 0x5d /* ] */ ||
            byte === 0x50 /* P */ ||
            byte === 0x58 /* X */ ||
            byte === 0x5e /* ^ */ ||
            byte === 0x5f /* _ */
          ) {
            this.#state = "string";
          } else if (byte === ESC) {
            this.#state = "esc";
          } else {
            this.#state = "ground";
          }
          break;
        case "csi":
          if (byte >= 0x40 && byte <= 0x7e) this.#state = "ground";
          break;
        case "ss3":
          this.#state = "ground";
          break;
        case "string":
          if (byte === BEL) this.#state = "ground";
          else if (byte === ESC) this.#state = "string-esc";
          break;
        case "string-esc":
          this.#state = byte === 0x5c /* \ */ ? "ground" : byte === ESC ? "string-esc" : "string";
          break;
      }
    }
    return Buffer.from(kept);
  }
}
