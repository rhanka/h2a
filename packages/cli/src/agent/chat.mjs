import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { ask, diagnostic, limit, parseOptions } from "./prompt.mjs";
import { PromptError } from "./gateway.mjs";

// Bound an unterminated pipe line before decoding. Reserve one byte for CRLF.
async function* pipeLines(stdin) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const line = Buffer.alloc(limit + 1);
  let used = 0;
  for await (const chunk of stdin) {
    const data = Buffer.from(chunk);
    for (let start = 0; start < data.length;) {
      const newline = data.indexOf(10, start);
      const end = newline < 0 ? data.length : newline;
      if (used + end - start > line.length) throw new PromptError("Prompt exceeds 64 KiB");
      used += data.copy(line, used, start, end);
      if (used > limit && line[limit] !== 13) throw new PromptError("Prompt exceeds 64 KiB");
      if (newline < 0) break;
      yield decoder.decode(line.subarray(0, used)).replace(/\r$/, "");
      used = 0;
      start = newline + 1;
    }
  }
  if (used) yield decoder.decode(line.subarray(0, used)).replace(/\r$/, "");
}

export async function runChat(argv, deps) {
  const { stdin = process.stdin, stderr = process.stderr, log, error, signal } = deps;
  let options;
  try { options = parseOptions(argv, true); }
  catch (err) { error(diagnostic(err)); return 1; }
  if (signal?.aborted) return 130;

  const terminal = Boolean(stdin.isTTY && stderr.isTTY);
  const tty = stdin.isTTY ? createInterface({ input: stdin, output: stderr, terminal, prompt: "stp> " }) : null;
  let active, stopped = false;
  const stop = () => {
    stopped = true;
    active?.abort();
    if (tty) tty.close();
    else stdin.destroy();
  };
  const interrupt = () => active ? active.abort() : stop();
  tty?.on("SIGINT", interrupt);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", stop);
  signal?.addEventListener("abort", stop);

  let history = [], clientSessionId = randomUUID(), model = options.model;
  const onModel = (id) => {
    if (terminal && !history.length) error(`Model: ${id}`);
    model = id;
  };
  const promptNext = () => { if (terminal && !tty.closed) tty.prompt(true); };
  try {
    promptNext();
    for await (const prompt of tty || pipeLines(stdin)) {
      if (stopped) break;
      const command = prompt.trim();
      if (command === "/exit") break;
      if (command === "/help") {
        error("/clear starts a new conversation. /exit closes chat. Ctrl-C cancels the current reply.");
      } else if (command === "/clear") {
        history = [];
        clientSessionId = randomUUID();
        model = options.model;
      } else if (command) {
        active = new AbortController();
        try {
          if (Buffer.byteLength(prompt) > limit) throw new PromptError("Prompt exceeds 64 KiB");
          const answer = await ask({ prompt, history, clientSessionId, model, onModel }, active.signal, deps);
          log(answer);
          history = [...history, { role: "user", content: prompt }, { role: "assistant", content: answer }];
        } catch (err) {
          if (!active.signal.aborted) {
            error(diagnostic(err));
            if (!stdin.isTTY) return 1;
          }
        } finally {
          if (active.signal.aborted && !stopped) error("Cancelled");
          active = undefined;
        }
      }
      promptNext();
    }
    return stopped ? 130 : 0;
  } catch (err) {
    if (stopped) return 130;
    error(diagnostic(err));
    return 1;
  } finally {
    tty?.close();
    tty?.off("SIGINT", interrupt);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", stop);
    signal?.removeEventListener("abort", stop);
  }
}
