import { randomUUID } from "node:crypto";
import { SessionChatError, stationSessionChat } from "../sentropic/session-chat.js";
import type { SessionTurnAddress, SessionTurnEvent, SessionTurnMeter } from "../sentropic/session-turn-wire.js";
import type { RightPanelOverlay } from "./right-panel.js";
const terminalLabels = { final: "Completed", cancelled: "Cancelled", exhausted: "Limit exhausted", failed: "Failed" };
export type SessionChatPane = RightPanelOverlay & { resume(): void; hasTurn(): boolean };
export function openSessionChat(cwd: string | undefined, env: NodeJS.ProcessEnv, paint: () => void, close: () => void,
  wrap: (line: string, width: number) => string[]): SessionChatPane {
  let draft = "", status = "Checking mesh…", ready = false, busy = false;
  let output = "";
  let meter: SessionTurnMeter | undefined;
  let viewer: AbortController | undefined;
  let turn: SessionTurnAddress | undefined;
  let cursor = 0, finished = false, attached = true, expired = false;
  let pending: { turnId: string; task: string } | undefined;
  const connection = (async () => {
    const chat = stationSessionChat(cwd, env);
    await chat.transport.probe();
    ready = true;
    status = "Enter to send · Esc to close";
    paint();
    return chat;
  })();
  const refused = (error: unknown) => {
    // A generation refusal is terminal: the pane keeps the message and sends nothing more for that generation.
    if (error instanceof SessionChatError && error.code === "generation") { expired = true; viewer?.abort(); viewer = undefined; }
    status = error instanceof Error ? error.message : "Session chat unavailable";
    paint();
  };
  const follow = () => {
    if (!attached || viewer || !turn || finished || expired) return;
    const active = turn;
    const controller = viewer = new AbortController();
    status = "Streaming · Ctrl-C to cancel · Esc to detach";
    paint();
    const receive = (event: SessionTurnEvent) => {
      if (controller.signal.aborted) return;
      cursor = event.sequence;
      meter = event.meter;
      if (event.type === "terminal") {
        finished = true;
        status = terminalLabels[event.reason] ?? "Unknown turn outcome";
      } else {
        const text = typeof event.data === "string" ? event.data : JSON.stringify(event.data) ?? "";
        output = (output + text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, "")).slice(-16_384);
      }
      paint();
    };
    void connection.then(async ({ transport }) => {
      const read = () => transport.stream({ ...active, afterSequence: cursor }, controller.signal, receive);
      let end = await read();
      if (end === "gap" && !controller.signal.aborted) end = await read();
      if (end !== "terminal" && !controller.signal.aborted) status = "Stream interrupted · Enter to resume";
    }).catch(error => {
      if (!controller.signal.aborted) refused(error);
    }).finally(() => {
      if (viewer === controller) { viewer = undefined; paint(); }
    });
  };
  void connection.then(({ address, reattach }) => {
    if (!reattach) return;
    turn = { ...address, turnId: reattach.turnId };
    cursor = reattach.afterSequence;
    follow();
  }).catch(refused);
  return {
    detach() {
      attached = false;
      viewer?.abort();
      viewer = undefined;
    },
    resume() { attached = true; follow(); },
    hasTurn: () => turn !== undefined || pending !== undefined,
    render(width, rows) {
      const lines = output.split("\n").flatMap(line => wrap(line, width));
      const usage = meter ? [
        `${meter.elapsedMs} ms · ${meter.contextTokens} context tokens`,
        `${meter.inputTokens} in · ${meter.outputTokens} out`,
        `${meter.estimatedSpendMicros} spent · ${meter.remainingBudgetMicros} left (µ)`,
      ].flatMap(line => wrap(line, width)) : [];
      const footer = [status, ...usage, `> ${draft}`].map(line => line.replace(/[\p{Cc}\p{Cf}]/gu, " "));
      const room = rows - footer.length - 1;
      return ["Chat", ...(room > 0 ? lines.slice(-room) : []), ...footer];
    },
    handleKey(event) {
      if (event.type === "escape") { this.detach?.(); close(); return true; }
      if (expired) return true;
      if (turn && !finished) {
        const active = turn;
        if (event.type === "enter") follow();
        if (event.type === "interrupt") {
          status = "Cancelling…";
          void connection.then(({ transport }) => transport.cancel(active)).catch(error => {
            if (turn === active && !finished) refused(error);
          });
        }
        return true;
      }
      if (!ready || busy) return true;
      if (event.type === "interrupt" && pending) {
        // The mesh may hold a turn it never acknowledged: abandoning it also cancels it, best effort (unknown turn = 404).
        const { turnId } = pending;
        pending = undefined;
        status = "Submission abandoned · Enter to send";
        void connection.then(({ transport, address }) => transport.cancel({ ...address, turnId })).catch(() => {});
        return true;
      }
      if (event.type === "char") draft += event.char;
      if (event.type === "backspace") draft = draft.slice(0, -1);
      if (event.type === "enter" && draft) {
        pending ??= { turnId: randomUUID(), task: draft };
        if (pending.task !== draft) { status = "Turn input conflict · Ctrl-C to abandon"; return true; }
        const { turnId, task } = pending;
        busy = true;
        void connection.then(async ({ transport, address }) => {
          const submitted = { ...address, turnId };
          await transport.submit(submitted, task);
          turn = submitted;
          cursor = 0;
          finished = false;
          pending = undefined;
          draft = output = "";
          meter = undefined;
          follow();
        }).catch(error => {
          // A typed 4xx is a definitive refusal: nothing was accepted, so the draft is free for a new turn.
          if (error instanceof SessionChatError && typeof error.code === "number" && error.code >= 400 && error.code < 500) pending = undefined;
          refused(error);
          // Anything else may have been accepted: keep the turn id for an identical replay, or let the user abandon it.
          if (pending && !expired) status += " · Enter to retry · Ctrl-C to abandon";
        }).finally(() => { busy = false; paint(); });
      }
      return true;
    },
  };
}
