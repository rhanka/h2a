/**
 * vibe-gate vendor sync guard (mirrors onboarding-vendor-sync.test.ts).
 *
 * `src/vibe-gate.ts` is a vendored copy of
 * `packages/h2a/src/runtime/vibe-gate.ts` (core owns the canonical source):
 * the core's MCP layer imports it, and a cross-package import in either
 * direction would create an undeclared edge. This test fails closed on drift.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED = join(HERE, "vibe-gate.ts");
const CANONICAL = join(HERE, "..", "..", "h2a", "src", "runtime", "vibe-gate.ts");

describe("vibe-gate vendor sync", () => {
  it("keeps the runtime copy identical to the canonical core copy", () => {
    expect(readFileSync(VENDORED, "utf8")).toBe(readFileSync(CANONICAL, "utf8"));
  });

  it("imports node builtins only", () => {
    for (const path of [VENDORED, CANONICAL]) {
      const imports = readFileSync(path, "utf8").match(/^import .* from "([^"]+)";$/gm) ?? [];
      expect(imports.length).toBeGreaterThan(0);
      for (const line of imports) expect(line).toMatch(/ from "node:/);
    }
  });
});
