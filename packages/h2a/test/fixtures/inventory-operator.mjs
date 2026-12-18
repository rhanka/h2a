// Preload only in synthetic CLI children. Shared CI ancestors can be writable or
// owned by another uid. Keep the actual checks below the isolated HOME intact.
import fs from "node:fs";
import child from "node:child_process";
import net from "node:net";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, basename } from "node:path";

function forbidden() {
  process.stderr.write("FORBIDDEN_IO\n");
  throw Error("CANARY");
}
const ancestors = new Set();
for (let p = dirname(process.env.HOME); ; p = dirname(p)) {
  const s = fs.statSync(p, { bigint: true });
  ancestors.add(s.dev + "/" + s.ino);
  if (p === dirname(p)) break;
}
const root = process.getuid?.() === 0;
if (root) process.getuid = process.geteuid = () => 1000;
for (const method of ["lstatSync", "fstatSync"]) {
  const original = fs[method];
  fs[method] = (path, opts) => {
    if (opts?.bigint && process.env.NO_INVENTORY_IO) forbidden();
    if (opts?.bigint && typeof path === "string" && path.startsWith("/proc/self/fd/")) {
      const name = basename(path);
      if (/^[0-9a-f]{64}\.json$/.test(name) && !process.env.ALLOWED.split(",").includes(name)) forbidden();
      if (name === ".key" && process.env.NO_FILE_KEY) forbidden();
    }
    const s = original(path, opts);
    if (opts?.bigint && s) {
      if (ancestors.has(s.dev + "/" + s.ino)) {
        Object.assign(s, { uid: 0n, mode: s.mode & ~0o022n, ctimeNs: 0n, size: 0n });
      } else if (root) s.uid = 1000n;
    }
    return s;
  };
}
for (const name of ["mkdir", "cp", "rename", "chmod", "unlink", "rm", "writeFile", "appendFile", "symlink"]) {
  fs[name] = fs[name + "Sync"] = fs.promises[name] = forbidden;
}
for (const name of ["exec", "execSync", "execFile", "execFileSync", "fork", "spawn", "spawnSync"]) child[name] = forbidden;
net.Socket.prototype.connect = globalThis.fetch = forbidden;
syncBuiltinESMExports();
if (process.env.FAIL_IMPORT) registerHooks({
  resolve(name, context, next) {
    if (name.endsWith(process.env.FAIL_IMPORT)) throw Error("CANARY");
    return next(name, context);
  },
});
if (process.env.PLATFORM) Object.defineProperty(process, "platform", { value: process.env.PLATFORM });
