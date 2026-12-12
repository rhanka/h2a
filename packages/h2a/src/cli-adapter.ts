import { spawn } from "node:child_process";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";

export function run(argv: readonly string[]): Promise<number> {
  const bin = fileURLToPath(new URL("./bin.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...argv], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolve(signal ? 128 + constants.signals[signal] : code ?? 1);
    });
  });
}
