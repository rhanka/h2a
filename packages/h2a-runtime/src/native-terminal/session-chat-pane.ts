import { randomUUID } from "node:crypto";
import { stationSessionChat } from "../sentropic/session-chat.js";
import type { SessionTurnMeter } from "../sentropic/session-turn-wire.js";
import type { RightPanelOverlay } from "./right-panel.js";
export function openSessionChat(cwd: string | undefined, env: NodeJS.ProcessEnv, paint: () => void, close: () => void,
  wrap: (line: string, width: number) => string[]): RightPanelOverlay {
  let draft = "", status = "Checking mesh…", ready = false, busy = false;
  let output = "";
  let meter: SessionTurnMeter | undefined;
  const viewer = new AbortController();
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
    status = error instanceof Error ? error.message : "Session chat unavailable";
    paint();
  };
  void connection.catch(refused);
  return {
    render(width, rows) {
      const lines = output.split("\n").flatMap(line => wrap(line, width));
      const usage = meter ? [
        `${meter.elapsedMs} ms · ${meter.contextTokens} context tokens`,
        `${meter.inputTokens} in · ${meter.outputTokens} out`,
        `${meter.estimatedSpendMicros} spent · ${meter.remainingBudgetMicros} left (µ)`,
      ].flatMap(line => wrap(line, width)) : [];
      const footer = [status.replace(/[\p{Cc}\p{Cf}]/gu, " "), ...usage, `> ${draft}`];
      const room = rows - footer.length - 1;
      return ["Chat", ...(room > 0 ? lines.slice(-room) : []), ...footer];
    },
    handleKey(event) {
      if (event.type === "escape") { viewer.abort(); close(); return true; }
      if (!ready || busy) return true;
      if (event.type === "char") draft += event.char;
      if (event.type === "backspace") draft = draft.slice(0, -1);
      if (event.type === "enter" && draft) {
        pending ??= { turnId: randomUUID(), task: draft };
        if (pending.task !== draft) { status = "Turn input conflict"; return true; }
        const { turnId, task } = pending;
        busy = true;
        void connection.then(async ({ transport, address }) => {
          const turn = { ...address, turnId };
          await transport.submit(turn, task);
          pending = undefined;
          draft = output = "";
          meter = undefined;
          status = "Streaming · Esc to close";
          paint();
          const end = await transport.stream({ ...turn, afterSequence: 0 }, viewer.signal, event => {
            meter = event.meter;
            if (event.type === "terminal") status = event.reason;
            else {
              const text = typeof event.data === "string" ? event.data : JSON.stringify(event.data) ?? "";
              output = (output + text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, "")).slice(-16_384);
            }
            paint();
          });
          if (end !== "terminal") status = "Stream disconnected";
        }).catch(refused).finally(() => { busy = false; paint(); });
      }
      return true;
    },
  };
}
