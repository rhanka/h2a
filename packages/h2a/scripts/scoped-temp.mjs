import { existsSync } from "node:fs";

// Checkout scripts can run before TypeScript builds. Packaged scripts use the
// same helper emitted in dist, so they have no dependency on another package.
const source = new URL("../src/runtime/scoped-temp.mjs", import.meta.url);
export const { assertWorkPath, scopedLaunchEnv, scopedMkdtemp, scopedTempDir } = await import(
  (existsSync(source) ? source : new URL("../dist/runtime/scoped-temp.mjs", import.meta.url)).href
);
