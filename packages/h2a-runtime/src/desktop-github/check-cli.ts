import { checkDesktop } from "./desktop-check.js";

const result = checkDesktop({ env: process.env });
process.stdout.write(`${result.code}\n`);
process.exitCode = result.exitCode;
