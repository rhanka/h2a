/**
 * Local `@xterm/headless` constructor loader for `@sentropic/cluster-mesh/workstation/terminal`.
 *
 * Justified local adapter (INTENTION.md point 2): `@sentropic/cluster-mesh/workstation/terminal`
 * forbids importing `@xterm/headless`, so this host-side module performs the single dynamic
 * import and injects the constructor via `registerHeadlessTerminalCtor`.
 */
import {
  registerHeadlessTerminalCtor,
  type HeadlessCtor,
} from "@sentropic/cluster-mesh/workstation/terminal";

let headlessCtor: HeadlessCtor | undefined;
let headlessLoading: Promise<HeadlessCtor> | undefined;

/** Load `@xterm/headless` once and register it with `@sentropic/cluster-mesh/workstation/terminal`. */
export function loadHeadlessTerminal(): Promise<HeadlessCtor> {
  if (headlessCtor) return Promise.resolve(headlessCtor);
  headlessLoading ??= import("@xterm/headless").then((mod) => {
    const xterm = ((mod as { default?: unknown }).default ?? mod) as { Terminal: HeadlessCtor };
    headlessCtor = xterm.Terminal;
    registerHeadlessTerminalCtor(headlessCtor);
    return headlessCtor;
  });
  return headlessLoading;
}
