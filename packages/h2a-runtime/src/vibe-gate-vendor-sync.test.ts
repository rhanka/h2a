/**
 * vibe-gate vendor sync guard (mirrors onboarding-vendor-sync.test.ts).
 *
 * `src/vibe-gate.ts` is a vendored copy of `runtime/vibe-gate` in
 * `@sentropic/cluster-mesh/workstation/local/h2a` (the canonical copy, moved
 * there from packages/h2a; the installed package is compiled):
 * the MCP layer imports it, and a cross-package import in either
 * direction would create an undeclared edge. This test fails closed on drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalModule, movedPath } from "../../../scripts/moved-source.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED = join(HERE, "vibe-gate.ts");
const CANONICAL = movedPath("runtime/vibe-gate.ts");

describe("vibe-gate vendor sync", () => {
  it("keeps the runtime copy identical to the canonical cluster-mesh copy", () => {
    expect(canonicalModule(readFileSync(VENDORED, "utf8"))).toBe(canonicalModule(readFileSync(CANONICAL, "utf8")));
  });

  it("imports node builtins only", () => {
    for (const path of [VENDORED, CANONICAL]) {
      const imports = readFileSync(path, "utf8").match(/^import .* from "([^"]+)";$/gm) ?? [];
      expect(imports.length).toBeGreaterThan(0);
      for (const line of imports) expect(line).toMatch(/ from "node:/);
    }
  });
});
