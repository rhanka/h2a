const MAX_ANSWER_BYTES = 64 * 1024;
// A JSON escape can take six bytes per answer byte. Reserve another 64 KiB for metadata.
const MAX_FRAME_BYTES = 6 * MAX_ANSWER_BYTES + 64 * 1024;

type ReviewResult = { finalAnswer: string } | { code: "agy-review-answer-invalid"; error: string };

/** Feed stdout only. The supervisor checks provider and process failures before using finish(). */
export class AgyReviewParser {
  private readonly frame = Buffer.alloc(MAX_FRAME_BYTES);
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private length = 0;
  private invalid = false;
  private conversationId?: string;
  private answer?: string;

  push(chunk: Buffer): void {
    // Split on LF bytes so even a split multibyte character is decoded exactly once.
    let start = 0;
    while (!this.invalid && start < chunk.length) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline < 0 ? chunk.length : newline;
      if (end - start > this.frame.length - this.length) {
        this.invalid = true;
        return;
      }
      this.length += chunk.copy(this.frame, this.length, start, end);
      if (newline < 0) return;
      this.consumeLine();
      start = newline + 1;
    }
  }

  finish(): ReviewResult {
    if (!this.invalid && this.length) this.consumeLine();
    if (this.invalid || this.answer === undefined) {
      return { code: "agy-review-answer-invalid", error: "Expected one valid terminal AGY review answer within 64 KiB" };
    }
    return { finalAnswer: this.answer };
  }

  private consumeLine(): void {
    const bytes = this.frame.subarray(0, this.length);
    this.length = 0;
    try {
      const line = this.decoder.decode(bytes);
      if (!line.trim()) return;
      const frame = JSON.parse(line);
      if (this.answer !== undefined || typeof frame?.event !== "string") {
        this.invalid = true;
      } else if (frame.event === "init") {
        const id = frame.conversation_id;
        if (this.conversationId || typeof id !== "string" || !id.trim()) this.invalid = true;
        else this.conversationId = id;
      } else if (frame.event === "result") {
        const result = frame.result;
        const answer = result?.response;
        if (!this.conversationId || result?.conversation_id !== this.conversationId ||
            result.status !== "SUCCESS" || typeof answer !== "string" || !answer.trim() ||
            /[\uD800-\uDFFF]/u.test(answer) || Buffer.byteLength(answer) > MAX_ANSWER_BYTES) {
          this.invalid = true;
        } else {
          this.answer = answer;
        }
      }
    } catch {
      this.invalid = true;
    }
  }
}
