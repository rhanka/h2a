import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { addAbortSignal } from "node:stream";
import { gatewayTurn, PromptError, readBounded } from "./gateway.mjs";

const promptUsage = "Use stp -p TEXT [--model ID] with one non-empty prompt";
export const limit = 64 * 1024;

export function parseOptions(args, chat = false) {
  const usage = new PromptError(chat ? "Use stp chat [--model ID]" : promptUsage);
  const options = {
    prompt: { type: "string", short: "p", multiple: true },
    model: { type: "string", multiple: true },
  };
  let values;
  try { ({ values } = parseArgs({ args, options })); }
  catch { throw usage; }
  if ((values.prompt?.length ?? 0) !== (chat ? 0 : 1)) throw usage;
  if (values.model && (values.model.length !== 1 || !values.model[0].trim())) throw usage;
  return { raw: values.prompt?.[0], model: values.model?.[0].trim() };
}

async function question(args, stdin, signal) {
  const { raw, model } = parseOptions(args);
  const prompt = raw === "-" ? await readBounded(addAbortSignal(signal, stdin), limit) : raw;
  if (!prompt.trim()) throw new PromptError(promptUsage);
  if (Buffer.byteLength(prompt) > limit) throw new PromptError("Prompt exceeds 64 KiB");
  return { prompt, model };
}

export async function ask(input, signal, deps) {
  const { env = process.env, turn = gatewayTurn } = deps;
  signal.throwIfAborted();
  const answer = await turn({ ...input, signal, env, home: env.HOME || homedir(), fetchImpl: deps.fetchImpl });
  signal.throwIfAborted();
  return answer;
}

export function diagnostic(err) {
  return err instanceof PromptError ? err.message : "Unable to read the prompt or contact the local gateway";
}

export async function runPrompt(argv, deps) {
  const { stdin = process.stdin, log, error } = deps;
  const controller = new AbortController();
  const signal = deps.signal ?? controller.signal;
  const cancel = () => controller.abort();
  if (!deps.signal) {
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
  }
  try {
    signal.throwIfAborted();
    const input = await question(argv, stdin, signal);
    input.onModel = (id) => { if (stdin.isTTY && process.stdout.isTTY) error(`Model: ${id}`); };
    log(await ask(input, signal, deps));
    return 0;
  } catch (err) {
    if (signal.aborted) return 130;
    error(diagnostic(err));
    return 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
