import { existsSync } from "node:fs";

// Big-bang P9: scoped-temp left `src/runtime/` with the cluster-mesh port;
// the canonical copy lives in `@sentropic/h2a-runtime` (a peer of this
// package). Checkout scripts can run before TypeScript builds, so prefer the
// sibling source file when present; packaged scripts use the subpath export.
const source = new URL("../../h2a-runtime/src/scoped-temp.mjs", import.meta.url);
export const { assertWorkPath, scopedLaunchEnv, scopedMkdtemp, scopedTempDir } = await import(
  existsSync(source) ? source.href : "@sentropic/h2a-runtime/scoped-temp"
);
