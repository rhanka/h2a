/**
 * agy-claude vendor sync guard.
 *
 * `src/agy-claude.ts` is a vendored copy of `runtime/agy-claude` in
 * `@sentropic/cluster-mesh/workstation/local/h2a` (the canonical copy, moved
 * there from packages/h2a; the installed package is compiled). A cross-package import in either direction would create an
 * undeclared edge (isolated installs of this package crash with
 * MODULE_NOT_FOUND at host startup) or an unorderable `tsc -b` cycle, so
 * the contract is duplicated instead — and this test fails closed on any
 * drift: same code modulo comments and types, and node builtins only
 * (a non-`node:` import in either copy would reintroduce the edge).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalModule, movedPath } from "../../../scripts/moved-source.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED = join(HERE, "agy-claude.ts");
const CANONICAL = movedPath("runtime/agy-claude.ts");

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    specs.push(match[1]!);
  }
  return specs;
}

describe("agy-claude vendor sync", () => {
  it("keeps the vendored code identical to the canonical cluster-mesh copy", () => {
    const vendored = readFileSync(VENDORED, "utf8");
    const canonical = readFileSync(CANONICAL, "utf8");
    expect(canonicalModule(vendored)).toBe(canonicalModule(canonical));
  });

  it("keeps both copies free of non-node imports (no package edge)", () => {
    for (const file of [VENDORED, CANONICAL]) {
      const specs = importSpecifiers(readFileSync(file, "utf8"));
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) {
        expect(spec.startsWith("node:")).toBe(true);
      }
    }
  });
});
