import { describe, expect, it } from "vitest";
import {
  defaultNativeTerminalSocketPath,
  knownNativeTerminalSocketPaths,
  launchNativeTerminalSocketPaths,
} from "./socket-path.js";

describe("native terminal socket selection", () => {
  it("inventories the canonical pair by default and from either pair pin", () => {
    const paths = knownNativeTerminalSocketPaths({ XDG_RUNTIME_DIR: "/private" });
    expect(paths).toEqual([
      defaultNativeTerminalSocketPath({ XDG_RUNTIME_DIR: "/private" }),
      defaultNativeTerminalSocketPath({ XDG_RUNTIME_DIR: "/private" }).replace(/\.sock$/, ".lf1.sock"),
    ]);
    for (const path of paths) {
      expect(knownNativeTerminalSocketPaths({ H2A_NATIVE_SOCKET: path })).toEqual(paths);
      expect(launchNativeTerminalSocketPaths({ H2A_NATIVE_SOCKET: path })).toEqual([path]);
    }
  });

  it("permits an explicit reserve read and refuses a reserve launch", () => {
    const path = defaultNativeTerminalSocketPath({ XDG_RUNTIME_DIR: "/private" }).replace(/\.sock$/, ".lf2.sock");
    const env = { H2A_NATIVE_SOCKET: path };
    expect(knownNativeTerminalSocketPaths(env)).toEqual([path]);
    expect(() => launchNativeTerminalSocketPaths(env)).toThrow(/launches are disabled/);
  });
});
