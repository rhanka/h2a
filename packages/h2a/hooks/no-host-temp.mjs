import { readFileSync } from "node:fs";
import { shellWords } from "./workspace-scope-shell.mjs";

// An installed plugin has no node_modules: the refusal must work without the full policy text.
const { NO_HOST_TEMP_POLICY } = await import("@sentropic/h2a-runtime/scoped-temp").catch((error) => {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return { NO_HOST_TEMP_POLICY: "No harness work may read or write the host's /tmp: use <repo>/tmp/.h2a-tmp/<scope> or the session scratchpad." };
});

const input = JSON.parse(readFileSync(0, "utf8"));
const command = input.tool_input?.command;
if (typeof command === "string") {
  const hostPath = /(?:^|[\s=<>;|&("'\x60])(?:file:\/\/)?\/+(?:private\/+)?tmp(?=$|[\/\s;|&)"'\x60])/;
  const words = shellWords(command).groups.flatMap(group => group.words);
  if (hostPath.test(command) || words.some(word => hostPath.test(word))) {
    process.stderr.write(`${NO_HOST_TEMP_POLICY}\n`);
    process.exitCode = 2;
  }
}
