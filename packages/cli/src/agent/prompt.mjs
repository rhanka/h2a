import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { addAbortSignal } from "node:stream";
import { gatewayTurn, PromptError, readBounded } from "./gateway.mjs";
import { openJournal } from "./journal.mjs";

const limit = 64 * 1024;

async function question(args, stdin, signal) {
  const usage = new PromptError("Use stp -p TEXT [--model ID] with one non-empty prompt");
  const options = {
    prompt: { type: "string", short: "p", multiple: true },
    model: { type: "string", multiple: true },
  };
  let values;
  try { ({ values } = parseArgs({ args, options })); }
  catch { throw usage; }
  if (values.prompt?.length !== 1 || (values.model && (values.model.length !== 1 || !values.model[0].trim()))) throw usage;
  const [raw] = values.prompt;
  const prompt = raw === "-" ? await readBounded(addAbortSignal(signal, stdin), limit) : raw;
  if (!prompt.trim()) throw usage;
  if (Buffer.byteLength(prompt) > limit) throw new PromptError("Prompt exceeds 64 KiB");
  return { prompt, model: values.model?.[0].trim() };
}

export async function runPrompt(argv, deps) {
  const { env = process.env, stdin = process.stdin, log, error, turn = gatewayTurn } = deps;
  const controller = new AbortController();
  const signal = deps.signal ?? controller.signal;
  const cancel = () => controller.abort();
  if (!deps.signal) {
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
  }
  let journal, model;
  try {
    signal.throwIfAborted();
    const input = await question(argv, stdin, signal);
    const sessionId = randomUUID(), home = env.HOME || homedir();
    try { journal = openJournal({ ...deps.journalScope, env, home }, sessionId); }
    catch { throw new PromptError("Cannot open the local session journal"); }
    const answer = await turn({
      ...input, sessionId, signal, env, home, fetchImpl: deps.fetchImpl,
      onModel: (id) => {
        model = id;
        if (stdin.isTTY && process.stdout.isTTY) error(`Model: ${id}`);
      },
    });
    signal.throwIfAborted();
    try {
      journal.append({ type: "commit", model, prompt: input.prompt, content: answer });
      journal.close();
    } catch { throw new PromptError("Cannot commit the local session journal"); }
    log(answer);
    return 0;
  } catch (err) {
    if (signal.aborted) return 130;
    error(err instanceof PromptError ? err.message : "Unable to read the prompt or contact the local gateway");
    return 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    journal?.close();
  }
}
