/**
 * onboarding-core vendor sync guard (mirrors agy-claude-vendor-sync.test.ts).
 *
 * `src/onboarding-core.ts` is a vendored copy of `runtime/onboarding-core` in
 * `@sentropic/cluster-mesh/workstation/local/h2a` (the canonical copy, moved
 * there from packages/h2a; the installed package is compiled).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalModule, movedPath } from "../../../scripts/moved-source.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VENDORED = join(HERE, "onboarding-core.ts");
const CANONICAL = movedPath("runtime/onboarding-core.ts");
// One module, two spellings: the canonical copy lives inside cluster-mesh and
// imports the terminal detectors relatively; the vendored copy uses the export.
const TERMINAL = "@sentropic/cluster-mesh/workstation/terminal";
const TERMINAL_RELATIVE = "../../../terminal/index.js";

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    specs.push(match[1]!);
  }
  return specs;
}

describe("onboarding-core vendor sync", () => {
  it("keeps the vendored code identical to the canonical cluster-mesh copy", () => {
    const vendored = readFileSync(VENDORED, "utf8");
    const canonical = readFileSync(CANONICAL, "utf8");
    expect(canonical.split(`"${TERMINAL_RELATIVE}"`)).toHaveLength(2);
    expect(canonicalModule(vendored))
      .toBe(canonicalModule(canonical.replace(`"${TERMINAL_RELATIVE}"`, `"${TERMINAL}"`)));
  });

  it("keeps both copies free of non-node imports except cluster-mesh workstation/terminal", () => {
    for (const [file, terminal] of [[VENDORED, TERMINAL], [CANONICAL, TERMINAL_RELATIVE]] as const) {
      const specs = importSpecifiers(readFileSync(file, "utf8"));
      expect(specs.length).toBeGreaterThan(0);
      for (const spec of specs) {
        expect(
          spec.startsWith("node:") || spec === terminal,
        ).toBe(true);
      }
    }
  });
});
