/**
 * Functional: the station loader against the REAL sibling `track` binary, over
 * real git checkouts (two clones of one project, one other project), a real
 * Track journal and real dossier files. Nothing is doubled but the opener.
 */
import { execFile as execFileCb, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DossiersLoader, resolveDossierTarget } from "./dossiers-loader.js";
import type { SiblingBinaryTarget } from "./right-panel-snapshot.js";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const TRACK_BIN = resolve(HERE, "../../../track/dist/cli/bin.js");
const TARGET: SiblingBinaryTarget = { command: process.execPath, prefixArgs: [TRACK_BIN] };

let root: string;
let src: string;
let decisionId: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    stdio: "ignore",
  });
}

async function track(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile(process.execPath, [TRACK_BIN, ...args, "--track-dir", join(cwd, ".track")], {
    cwd,
    env: { ...process.env, TRACK_ACTOR: "human:owner" },
    timeout: 20_000,
  });
  return stdout.trim();
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "dossiers-functional-"));
  src = join(root, "src");
  const radar = join(src, "radar");
  mkdirSync(radar, { recursive: true });
  git(radar, "init", "-q");
  writeFileSync(join(radar, "README.md"), "radar\n");
  // A committed Focus dossier with one open question and its HTML build.
  const dossierDir = join(radar, "docs", "zoning");
  mkdirSync(dossierDir, { recursive: true });
  writeFileSync(
    join(dossierDir, "dossier.json"),
    JSON.stringify({
      ref: "decision:zoning-r2",
      title: "Zoning sources",
      sections: [{ kind: "question", id: "q1", question: "Which source?", state: "open" }],
    }),
  );
  writeFileSync(join(dossierDir, "dossier.html"), "<title>Zoning sources</title>");
  git(radar, "add", ".");
  git(radar, "commit", "-q", "-m", "init");
  // A clone of the same project: its committed dossier is the same dossier.
  git(src, "clone", "-q", radar, "radar-fix-1");

  const other = join(src, "other");
  mkdirSync(other, { recursive: true });
  git(other, "init", "-q");
  writeFileSync(join(other, "README.md"), "other\n");
  git(other, "add", ".");
  git(other, "commit", "-q", "-m", "init");
  await track(other, ["init"]);
  const item = (await track(other, ["item", "new", "--kind", "feature", "--title", "Work", "--workspace", "ws:other"])).match(
    /[0-9A-HJKMNP-TV-Z]{26}/,
  )![0]!;
  decisionId = (
    await track(other, [
      "decision",
      "new",
      "--kind",
      "orientation",
      "--title",
      "Pick the queue",
      "--workspace",
      "ws:other",
      "--targets",
      item,
      "--context",
      "Two queues are possible.",
      "--options-json",
      JSON.stringify([
        { id: "a", title: "Keep", summary: "Keep the queue" },
        { id: "b", title: "Change", summary: "Change the queue" },
      ]),
      "--recommendation",
      "a",
      "--rationale",
      "Fixture",
    ])
  ).match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("dossiers view against the real track binary", () => {
  it("lists every dossier by workspace, clones folded, and opens each kind of target", async () => {
    const journal = join(src, "other", ".track", "events.jsonl");
    const before = readFileSync(journal, "utf8");
    const loader = new DossiersLoader({ target: TARGET, env: { ...process.env, H2A_DOSSIER_ROOTS: src } });
    const started = performance.now();
    const pending = loader.maybeRefresh([]);
    // The call returned before the scan: the caller's turn is not held.
    const returnedAfterMs = performance.now() - started;
    expect(loader.current().state).toBe("loading");
    const model = await pending;
    expect(returnedAfterMs).toBeLessThan(50);
    expect(model?.state).toBe("ready");
    // Both workspaces await an answer: the most recent change leads.
    expect(model?.groups.map((group) => [group.name, group.awaiting, group.total])).toEqual([
      ["other", 1, 1],
      ["radar", 1, 1],
    ]);
    const radar = model!.groups.find((group) => group.name === "radar")!;
    const zoning = radar.dossiers[0]!;
    expect(zoning).toMatchObject({ title: "Zoning sources", status: "awaiting", openQuestions: 1 });
    expect(zoning.open.kind).toBe("file");
    const queue = model!.groups.find((group) => group.name === "other")!.dossiers[0]!;
    expect(queue).toMatchObject({ key: `track:${decisionId}`, title: "Pick the queue", status: "awaiting" });

    // The Focus build opens as the file itself (newest of the two clones).
    const file = await resolveDossierTarget(zoning);
    expect(file.ok && file.target.endsWith(join("docs", "zoning", "dossier.html"))).toBe(true);
    // The Track decision with no stored view is rendered by `track focus`.
    const renderDir = join(root, "station", "dossiers");
    const page = await resolveDossierTarget(queue, { renderDir, target: TARGET, env: process.env });
    expect(page).toEqual({ ok: true, target: join(renderDir, `${decisionId}.html`) });
    expect(readFileSync(join(renderDir, `${decisionId}.html`), "utf8")).toContain("Pick the queue");

    // Read-only: the journal is byte-identical.
    expect(readFileSync(journal, "utf8")).toBe(before);
  }, 60_000);
});
