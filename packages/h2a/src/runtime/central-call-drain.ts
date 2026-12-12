export const HANDOVER_CALL_CANCELLED = "handover_call_cancelled";

type Wait = "lock" | "io" | "child";
export type WaitFor = <T>(wait: Wait, budgetMs: number, run: (signal: AbortSignal, progress: () => void) => Promise<T>) => Promise<T>;
type Call = {
  tool: string;
  attachmentId: string;
  startedAt: number;
  phase: "lock" | "unclassified";
  waiting?: { kind: Wait; deadline: number; cancel(): void };
};

export class CentralCallDrain {
  private readonly active = new Set<Call>();
  constructor(private readonly now = () => performance.now()) {}

  start(tool: string, attachmentId: string) {
    const call: Call = { tool, attachmentId, startedAt: Date.now(), phase: "lock" };
    this.active.add(call);
    const waitFor: WaitFor = async (kind, budgetMs, work) => {
      const controller = new AbortController();
      let rejectWait!: (error: Error) => void;
      const cancelled = new Promise<never>((_, reject) => { rejectWait = reject; });
      const waiting = { kind, deadline: this.now() + budgetMs, cancel() {
        const error = new Error(HANDOVER_CALL_CANCELLED);
        rejectWait(error);
        controller.abort(error);
      } };
      call.waiting = waiting;
      const progress = () => { waiting.deadline = this.now() + budgetMs; };
      try { return await Promise.race([cancelled, Promise.resolve().then(() => work(controller.signal, progress))]); }
      finally { if (call.waiting === waiting) delete call.waiting; }
    };
    return { waitFor, dispatch: () => { call.phase = "unclassified"; }, finish: () => this.active.delete(call) };
  }

  blockers() {
    return [...this.active].map(({ waiting, phase, ...call }) => ({ ...call, wait: waiting?.kind ?? phase }));
  }

  cancelExpired(): number {
    let cancelled = 0;
    for (const call of this.active) {
      const wait = call.waiting;
      if (!wait || this.now() <= wait.deadline) continue;
      delete call.waiting;
      wait.cancel();
      cancelled++;
    }
    return cancelled;
  }
}
