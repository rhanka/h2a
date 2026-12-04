import { randomUUID } from "node:crypto";
import { stationSessionChat } from "../sentropic/session-chat.js";
import type { RightPanelOverlay } from "./right-panel.js";
export function openSessionChat(cwd: string | undefined, env: NodeJS.ProcessEnv, paint: () => void, close: () => void): RightPanelOverlay {
  let draft = "", status = "Checking mesh…", ready = false, busy = false;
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
    render: () => ["Chat", status.replace(/[\p{Cc}\p{Cf}]/gu, " "), `> ${draft}`],
    handleKey(event) {
      if (event.type === "escape") close();
      if (!ready || busy) return true;
      if (event.type === "char") draft += event.char;
      if (event.type === "backspace") draft = draft.slice(0, -1);
      if (event.type === "enter" && draft) {
        pending ??= { turnId: randomUUID(), task: draft };
        if (pending.task !== draft) { status = "Turn input conflict"; return true; }
        const { turnId, task } = pending;
        busy = true;
        void connection.then(({ transport, address }) => transport.submit({ ...address, turnId }, task))
          .then(() => { pending = undefined; draft = ""; status = "Turn accepted"; })
          .catch(refused).finally(() => { busy = false; paint(); });
      }
      return true;
    },
  };
}
