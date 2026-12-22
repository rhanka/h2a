/**
 * Test-only `--require` preload: append one JSON line to H2A_TEST_SQLITE_TRACE for every
 * request of `node:sqlite` (import, require or process.getBuiltinModule), one line for every
 * database opened, and one line when the process starts, so that an empty trace cannot be
 * read as a clean one.
 */
const { appendFileSync } = require("node:fs");
const { registerHooks, syncBuiltinESMExports } = require("node:module");

const sqlite = /^(?:node:)?sqlite$/;
const record = (event, from) => appendFileSync(process.env.H2A_TEST_SQLITE_TRACE, `${JSON.stringify({
  event, from, pid: process.pid, node: process.version, argv: process.argv.slice(1, 4)
})}\n`);

const getBuiltinModule = process.getBuiltinModule;
let watched = false;
// Only after the product asked for it: this preload must not load node:sqlite by itself.
function watchOpen() {
  if (watched) return;
  watched = true;
  const module = getBuiltinModule.call(process, "node:sqlite");
  module.DatabaseSync = new Proxy(module.DatabaseSync, {
    construct(target, args, newTarget) {
      record("open", String(args[0]));
      return Reflect.construct(target, args, newTarget);
    }
  });
  syncBuiltinESMExports();
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sqlite.test(specifier)) { record("sqlite", context.parentURL); watchOpen(); }
    return nextResolve(specifier, context);
  }
});
process.getBuiltinModule = (id) => {
  if (sqlite.test(id)) { record("sqlite", "process.getBuiltinModule"); watchOpen(); }
  return getBuiltinModule.call(process, id);
};
record("start");
