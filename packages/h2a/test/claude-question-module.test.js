import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url));
const json = (path) => JSON.parse(read(path));

test("the Claude question module is the exact file of the installed cluster-mesh", () => {
  assert.ok(
    read("../hooks/register.js").equals(
      read("../../../node_modules/@sentropic/cluster-mesh/assets/claude-live-text/hooks/register.js")
    ),
    "copy assets/claude-live-text/hooks/register.js from the pinned @sentropic/cluster-mesh, never edit it here"
  );
});

test("only the Claude manifest names the module: Codex refuses a hooks file with an unknown field", () => {
  assert.deepEqual(json("../.claude-plugin/plugin.json").hooks, ["./hooks/hooks.json", "./hooks/claude.json"]);
  assert.deepEqual(json("../hooks/claude.json"), { modules: ["./register.js"] });
  assert.equal(json("../.codex-plugin/plugin.json").hooks, "./hooks/hooks.json");
  assert.deepEqual(Object.keys(json("../hooks/hooks.json")).sort(), ["description", "hooks"]);
});
