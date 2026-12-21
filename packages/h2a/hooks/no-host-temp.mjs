import { readFileSync } from "node:fs";
import { NO_HOST_TEMP_POLICY } from "@sentropic/h2a-runtime/scoped-temp";
import { shellWords } from "./workspace-scope-shell.mjs";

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
