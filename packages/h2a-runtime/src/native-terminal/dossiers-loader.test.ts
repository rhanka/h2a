import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DossiersLoader,
  dossierOpenCommand,
  dossiersFromIndexJson,
  launchDossierTarget,
  resolveDossierTarget,
} from "./dossiers-loader.js";
import type { SiblingExecFn, SiblingExecResult } from "./right-panel-snapshot.js";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const TARGET = { command: "track-test", prefixArgs: ["entry.js"] } as const;

function indexJson(workspaces: unknown[]): string {
  return JSON.stringify({ schema: "track.dossiers.v1", generatedAt: "", roots: [], workspaces });
}

const SAMPLE = indexJson([
  {
    name: "h2a",
    dossiers: [
      {
        key: "track:D1",
        title: "Pick a transport",
        status: "awaiting",
        date: "2026-11-27T10:00:00.000Z",
        openQuestions: 2,
        open: { kind: "url", url: "https://claude.ai/artifact/abc" },
      },
      {
        key: "focus:h2a:panel",
        title: "Panel layout",
        status: "decided",
        date: "2026-11-20T10:00:00.000Z",
        openQuestions: 0,
        open: { kind: "file", path: "/src/h2a/docs/dossier-panel.html" },
      },
      // Malformed rows are dropped, never shown half-read.
      { key: "bad", title: "no status", open: { kind: "file", path: "/x" } },
      { key: "bad2", title: "bad target", status: "awaiting", open: { kind: "ftp" } },
    ],
  },
  { name: "empty", dossiers: [] },
  {
    name: "radar",
    dossiers: [
      {
        key: "track:D9",
        title: "Deferred one",
        status: "deferred",
        date: "2026-11-01T00:00:00.000Z",
        openQuestions: null,
        open: { kind: "track-focus", trackDir: "/src/radar/.track", decisionId: "D9", workspace: "ws:radar" },
      },
    ],
  },
]);

/** An exec double whose calls settle only when the test says so. */
function deferredExec() {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string | undefined; settle: (r: SiblingExecResult) => void }> = [];
  const exec: SiblingExecFn = (command, args, options) =>
    new Promise((settle) => {
      calls.push({ command, args, cwd: options.cwd, settle });
    });
  return { exec, calls };
}

describe("dossiersFromIndexJson", () => {
  it("retains counts for a workspace with no readable rows", () => {
    const model = dossiersFromIndexJson(JSON.parse(indexJson([{ name: "acme", dossiers: [], restrictedFiles: 3, degraded: [{ path: "journal" }] }])));
    expect(model.groups).toEqual([{ name: "acme", awaiting: 0, total: 0, dossiers: [], restrictedFiles: 3, unreadableJournals: 1 }]);
  });

  it("maps the track index to panel groups, dropping malformed rows and empty workspaces", () => {
    const model = dossiersFromIndexJson(JSON.parse(SAMPLE));
    expect(model.state).toBe("ready");
    expect(model.groups.map((group) => [group.name, group.awaiting, group.total])).toEqual([
      ["h2a", 1, 2],
      ["radar", 0, 1],
    ]);
    expect(model.awaiting).toBe(1);
    expect(model.total).toBe(3);
    expect(model.groups[1]!.dossiers[0]!.openQuestions).toBeNull();
    expect(model.groups[1]!.dossiers[0]!.open).toEqual({
      kind: "track-focus",
      trackDir: "/src/radar/.track",
      decisionId: "D9",
      workspace: "ws:radar",
    });
  });

  it("refuses an output of another schema", () => {
    const model = dossiersFromIndexJson({ schema: "track.other.v1", workspaces: [] });
    expect(model.state).toBe("unavailable");
    expect(model.reason).toMatch(/unexpected output/);
  });
});

describe("DossiersLoader", () => {
  it.each([
    ["environment roots", { H2A_DOSSIER_ROOTS: "/a:/b:/a:rel" }, ["/configured"], ["--root", "/a", "--root", "/b"]],
    ["configured roots", {}, ["/configured", "relative"], ["--root", "/configured"]],
    ["station projects", {}, [], ["--project-dir", "/src/project/worktree"]],
  ] as const)("passes the discovery scope from %s to Track", async (_source, env, configuredRoots, expected) => {
    const { exec, calls } = deferredExec();
    const loader = new DossiersLoader({ exec, target: TARGET, env, configuredRoots });
    const work = loader.maybeRefresh(["/src/project/worktree", "relative"]);
    expect(calls).toHaveLength(0);
    await Promise.resolve();
    expect(calls[0]?.args.slice(4)).toEqual(expected);
    calls[0]!.settle({ ok: true, stdout: SAMPLE, stderr: "" });
    await work;
  });

  it("reads off the caller's turn: one exec, coalesced, the list unchanged until it answers", async () => {
    const { exec, calls } = deferredExec();
    const updates: string[] = [];
    const loader = new DossiersLoader({
      exec,
      target: TARGET,
      env: { H2A_DOSSIER_ROOTS: "/src", H2A_DOSSIERS_RESTRICTED: "client-a, client-b" },
      restricted: ["client-c"],
      onUpdate: (next) => updates.push(next.state),
    });
    const first = loader.maybeRefresh(["/src/h2a"]);
    const second = loader.maybeRefresh(["/src/h2a"]);
    expect(second).toBe(first);
    // The caller got control back before any output: nothing waits on the scan.
    expect(loader.current().state).toBe("loading");
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("track-test");
    expect(calls[0]!.args).toEqual([
      "entry.js",
      "dossiers",
      "--format",
      "json",
      "--root",
      "/src",
      "--restricted",
      "client-a",
      "--restricted",
      "client-b",
      "--restricted",
      "client-c",
    ]);
    expect(calls[0]!.cwd).toBeUndefined();
    calls[0]!.settle({ ok: true, stdout: SAMPLE, stderr: "" });
    const loaded = await first;
    expect(loaded?.state).toBe("ready");
    expect(loader.current().total).toBe(3);
    expect(updates).toEqual(["ready"]);
  });

  it("re-reads only past its TTL, or when forced", async () => {
    let now = 0;
    let execs = 0;
    const exec: SiblingExecFn = async () => {
      execs += 1;
      return { ok: true, stdout: SAMPLE, stderr: "" };
    };
    const loader = new DossiersLoader({ exec, target: TARGET, env: { H2A_DOSSIER_ROOTS: "/src" }, ttlMs: 1_000, now: () => now });
    await loader.maybeRefresh([]);
    expect(loader.maybeRefresh([])).toBeUndefined();
    now = 999;
    expect(loader.maybeRefresh([])).toBeUndefined();
    now = 1_000;
    await loader.maybeRefresh([]);
    await loader.maybeRefresh([], true);
    expect(execs).toBe(3);
  });

  it("keeps the last good list on screen when a later read fails", async () => {
    const outcomes: SiblingExecResult[] = [
      { ok: true, stdout: SAMPLE, stderr: "" },
      { ok: false, reason: "timeout", message: "killed" },
      { ok: true, stdout: "not json", stderr: "" },
      { ok: true, stdout: "{}", stderr: "" },
      { ok: false, reason: "enoent", message: "ENOENT" },
    ];
    const exec: SiblingExecFn = async () => outcomes.shift()!;
    const loader = new DossiersLoader({ exec, target: TARGET, env: { H2A_DOSSIER_ROOTS: "/src" } });
    await loader.maybeRefresh([], true);
    for (const reason of ["track dossiers: timeout", "track dossiers: invalid JSON", "unexpected output of track dossiers", "track not found"]) {
      const next = await loader.maybeRefresh([], true);
      expect(next?.state).toBe("unavailable");
      expect(next?.reason).toBe(reason);
      expect(next?.total).toBe(3);
    }
  });

  it("says why when no project directory is known, and stops after dispose", async () => {
    let execs = 0;
    const exec: SiblingExecFn = async () => {
      execs += 1;
      return { ok: true, stdout: SAMPLE, stderr: "" };
    };
    const loader = new DossiersLoader({ exec, target: TARGET, env: {} });
    const next = await loader.maybeRefresh(["relative"]);
    expect(next?.state).toBe("unavailable");
    expect(next?.reason).toBe("no project directory known");
    expect(execs).toBe(0);
    loader.dispose();
    expect(loader.maybeRefresh(["/src"], true)).toBeUndefined();
  });
});

describe("opening a dossier", () => {
  it("hands only https links and existing absolute files to the opener, never through a shell", async () => {
    const dir = tempDir("dossier-open-");
    const file = join(dir, "dossier.html");
    writeFileSync(file, "<title>x</title>");
    expect(await dossierOpenCommand("https://claude.ai/artifact/abc", "linux")).toEqual({
      command: "xdg-open",
      args: ["https://claude.ai/artifact/abc"],
    });
    expect(await dossierOpenCommand("http://example.com/x", "linux")).toBeUndefined();
    expect(await dossierOpenCommand("https://user:pw@example.com/x", "linux")).toBeUndefined();
    expect(await dossierOpenCommand("docs/dossier.md", "linux")).toBeUndefined();
    expect(await dossierOpenCommand(join(dir, "missing.html"), "linux")).toBeUndefined();
    expect(await dossierOpenCommand(file, "linux")).toEqual({ command: "xdg-open", args: [file] });
    expect(await dossierOpenCommand(file, "darwin")).toEqual({ command: "open", args: [file] });
    expect(await dossierOpenCommand(file, "win32")).toBeUndefined();

    const spawned: Array<{ command: string; args: readonly string[]; shell: unknown; detached: unknown }> = [];
    const spawn = (command: string, args: readonly string[], options: { shell?: unknown; detached?: unknown }) => {
      spawned.push({ command, args, shell: options.shell, detached: options.detached });
      return { once: (event: string, fn: () => void) => { if (event === "spawn") queueMicrotask(fn); }, unref: () => undefined } as never;
    };
    expect(await launchDossierTarget(file, { platform: "linux", spawn })).toBe(true);
    expect(await launchDossierTarget("chat:thread-1", { platform: "linux", spawn })).toBe(false);
    expect(spawned).toEqual([{ command: "xdg-open", args: [file], shell: false, detached: true }]);
  });

  it("renders a Track decision with no stored view into a private file", async () => {
    const renderDir = join(tempDir("dossier-render-"), "dossiers");
    const seen: Array<{ args: readonly string[]; cwd: string | undefined }> = [];
    const exec: SiblingExecFn = async (_command, args, options) => {
      seen.push({ args, cwd: options.cwd });
      return { ok: true, stdout: "<html>D9</html>", stderr: "" };
    };
    const result = await resolveDossierTarget(
      { open: { kind: "track-focus", trackDir: "/src/radar/.track", decisionId: "D9/../x", workspace: "ws:radar" } },
      { renderDir, exec, target: TARGET },
    );
    expect(result).toEqual({ ok: true, target: join(renderDir, "D9_.._x.html") });
    expect(readFileSync(join(renderDir, "D9_.._x.html"), "utf8")).toBe("<html>D9</html>");
    expect(seen).toEqual([
      {
        args: ["entry.js", "dossiers", "render", "D9/../x", "--workspace", "ws:radar", "--track-dir", "/src/radar/.track"],
        cwd: "/src/radar",
      },
    ]);
    const missing = await resolveDossierTarget({ open: { kind: "file", path: "/nonexistent/dossier.html" } });
    expect(missing).toEqual({ ok: false, reason: "missing file /nonexistent/dossier.html" });
    const noDir = await resolveDossierTarget({
      open: { kind: "track-focus", trackDir: "/t/.track", decisionId: "D1", workspace: "w" },
    });
    expect(noDir.ok).toBe(false);
  });
});
