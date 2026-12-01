import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { setLayoutGroupOpen, type SetLayoutGroupOpenResult } from "../config.js";

// Keep the entire existing atomic writer, including its synchronous lock wait
// and fsync, off the station event loop.
export function writePortfolioOpen(groupKey: string, open: boolean): Promise<SetLayoutGroupOpenResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { groupKey, open },
      execArgv: [],
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`portfolio writer exited (${code})`)));
    // A detached station must never wait for a write or for a held lock.
    worker.unref();
  });
}

if (!isMainThread && parentPort) {
  const { groupKey, open } = workerData as { groupKey: string; open: boolean };
  parentPort.postMessage(setLayoutGroupOpen(groupKey, open));
}
