/**
 * Lot T0 — writers Muse/Codex + délégation par rôles déclarés (point 7).
 *
 * Refus à sha256 inchangé, succès déclaré sur W_real et worktree enregistré
 * (Muse + Codex), zéro écriture sur config corrompue / schema_version 2 /
 * TOML ambigu, révocation collante rejouée = refus.
 *
 * Confinement: HOME/XDG/H2A_ROOT jetables sous H2A_TEST_STATE_ROOT (barrière
 * CI) ou `.tmp/trust-t0` local (jamais /tmp: la garde conductor refuse les
 * racines sous /tmp). Aucune écriture hors sandbox, aucun prompt en flux
 * conductor, aucune commande de la CLI sur l'état vivant.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { durableWorkspaceId } from "@sentropic/track";
import { afterEach, describe, expect, it } from "vitest";

import {
  appendJsonlPrivate,
  codexConfigPath,
  collectTrustAlertsReadOnly,
  deriveTrustWorkspaceId,
  h2aTrustAuditPath,
  h2aOwnerAlertsPath,
  museTrustConfigPath,
  OnboardingLaunchError,
  trustConductorsPath,
} from "./onboarding-core.js";
import {
  resolveConductorTrustContextSync,
  runTrustCodexCommand,
  runTrustGrantConductorCommand,
  runTrustMuseCommand,
  runTrustPolicyCommand,
  type TrustCliDeps,
} from "./trust-cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const T0_MACHINE_ID = "0123456789abcdef0123456789abcdef";
const CONDUCTOR_INSTANCE = "h2a:conductor:abc123def456";
const CONDUCTOR_REASON = "acceptance worktree for subcontractor run";

const tempBases: string[] = [];

function scratchBase(): string {
  const fromBarrier = process.env.H2A_TEST_STATE_ROOT?.trim();
  if (fromBarrier) return join(fromBarrier, "trust-t0");
  return join(REPO_ROOT, ".tmp", "trust-t0");
}

function sha256File(path: string): string {
  if (!existsSync(path)) return "ABSENT";
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

interface T0Box {
  readonly base: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly store: string;
  readonly startLock: string;
  readonly now: number;
}

function makeBox(): T0Box {
  mkdirSync(scratchBase(), { recursive: true });
  const base = mkdtempSync(join(scratchBase(), "t0-"));
  tempBases.push(base);
  const home = join(base, "home");
  const config = join(base, "config");
  const state = join(base, "state");
  const store = join(base, "store");
  const runUser = join(base, "run");
  for (const dir of [home, config, state, store, runUser]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  return {
    base,
    home,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: config,
      XDG_STATE_HOME: state,
      H2A_ROOT: store,
      H2A_SESSION_CLASS: "human",
    },
    store,
    startLock: join(runUser, "agy-start.lock"),
    now,
  };
}

afterEach(() => {
  for (const dir of tempBases.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function silentCollector() {
  let out = "";
  let err = "";
  return {
    stdout: (s: string) => { out += s; },
    stderr: (s: string) => { err += s; },
    outText: () => out,
    errText: () => err,
  };
}

function ownerDeps(box: T0Box, answers: string[]): TrustCliDeps {
  const silent = silentCollector();
  let idx = 0;
  const { H2A_SESSION_CLASS: _drop, ...ownerEnv } = box.env;
  return {
    env: ownerEnv,
    stdinIsTTY: true,
    stdoutIsTTY: true,
    startLockPath: box.startLock,
    machineId: T0_MACHINE_ID,
    now: () => box.now,
    promptLine: async () => answers[idx++] ?? "",
    ...silent,
  };
}

function conductorDeps(box: T0Box, extra: Partial<TrustCliDeps> = {}): TrustCliDeps {
  const silent = silentCollector();
  return {
    env: { ...box.env },
    stdinIsTTY: false,
    stdoutIsTTY: false,
    startLockPath: box.startLock,
    machineId: T0_MACHINE_ID,
    now: () => box.now,
    promptLine: async () => { throw new Error("conductor flow must never prompt"); },
    ...silent,
    ...extra,
  };
}

function snapshotConfigs(box: T0Box): { readonly muse: string; readonly codex: string } {
  return {
    muse: sha256File(museTrustConfigPath(box.env)),
    codex: sha256File(codexConfigPath(box.env)),
  };
}

function clearPresence(box: T0Box): void {
  rmSync(join(box.store, "presence"), { recursive: true, force: true });
}

function writePresence(
  box: T0Box,
  input: { instance?: string; workspacePath: string; workspaceId?: string; ageMs?: number; name?: string },
): void {
  const instance = input.instance ?? CONDUCTOR_INSTANCE;
  const workspaceReal = realpathSync(resolve(input.workspacePath));
  const workspaceId = input.workspaceId ?? durableWorkspaceId(workspaceReal) ?? deriveTrustWorkspaceId(T0_MACHINE_ID, workspaceReal);
  mkdirSync(join(box.store, "presence"), { recursive: true, mode: 0o700 });
  const record = {
    sessionId: `sess-t0-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    instance,
    ...(input.name === undefined ? {} : { name: input.name }),
    heartbeatAt: new Date(box.now - (input.ageMs ?? 0)).toISOString(),
    state: "active",
    interests: [],
    subscribedTopics: [],
    workspace: { id: workspaceId, host: "h2a", label: basename(workspaceReal), path: workspaceReal },
  };
  writeFileSync(join(box.store, "presence", `${record.sessionId}.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

// #913 inc 8b: `h2a trust grant-conductor` is deprecated and refuses; legacy setups seed
// the retired `trust-conductors.jsonl` log directly (the read path and the
// `revoke-conductor` deny alias stay live for migration).
function seedConductorGrant(box: T0Box, workspaceDir: string, grant: { instance?: string; conductorName?: string }): void {
  const workspaceReal = realpathSync(resolve(workspaceDir));
  appendJsonlPrivate(trustConductorsPath(box.env), {
    ...grant, role: "CONDUCTOR", scope: deriveTrustWorkspaceId(T0_MACHINE_ID, workspaceReal),
    by: "owner-tty", at: new Date(box.now).toISOString(), workspaceReal,
  });
}

async function grantConductor(box: T0Box, instance: string, workspaceDir: string): Promise<void> {
  seedConductorGrant(box, workspaceDir, { instance });
}

function deniedAuditEntries(box: T0Box, cli: "muse" | "codex"): unknown[] {
  const auditPath = h2aTrustAuditPath(box.env);
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event["action"] === "denied" && event["cli"] === cli);
}

function gitAvailable(): boolean {
  const probe = spawnSync("git", ["--version"], { stdio: ["ignore", "ignore", "ignore"] });
  return !probe.error && probe.status === 0;
}

function gitInitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  expect(spawnSync("git", ["init", "-q", dir]).status).toBe(0);
  const commit = spawnSync("git", [
    "-C", dir, "-c", "user.email=t0@example.test", "-c", "user.name=t0", "commit", "--allow-empty", "-qm", `t0-${dir}`,
  ]);
  expect(commit.status).toBe(0);
}

function gitWorktreeAdd(repo: string, wtPath: string): void {
  const added = spawnSync("git", ["-C", repo, "worktree", "add", "--detach", wtPath, "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
  expect(added.status).toBe(0);
}

async function expectConductorRefusal(
  box: T0Box,
  cli: "muse" | "codex",
  target: string,
  options: { asInstance?: string; reason?: string; extraDeps?: Partial<TrustCliDeps> },
  expectedCode: string,
): Promise<void> {
  const before = snapshotConfigs(box);
  const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
  const invocation = run(
    target,
    { asInstance: options.asInstance ?? CONDUCTOR_INSTANCE, reason: options.reason ?? CONDUCTOR_REASON },
    conductorDeps(box, options.extraDeps),
  );
  await expect(invocation).rejects.toMatchObject({ code: expectedCode });
  expect(snapshotConfigs(box)).toEqual(before);
  const denied = deniedAuditEntries(box, cli);
  expect(denied.length).toBeGreaterThan(0);
  expect(denied[denied.length - 1]).toMatchObject({ actor: options.asInstance ?? CONDUCTOR_INSTANCE, reason: expectedCode });
}

describe("lot T0 point 7 — refus à sha256 inchangé", () => {
  it.each(["muse", "codex"] as const)("instance non déclarée: %s refuse (trust-caller-not-conductor)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws });
    await expectConductorRefusal(box, cli, ws, {}, "trust-caller-not-conductor");
  });

  it.each(["muse", "codex"] as const)("adresse subagent (~): %s refuse (trust-caller-subagent-forbidden)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { instance: `${CONDUCTOR_INSTANCE}~researcher`, workspacePath: ws });
    await expectConductorRefusal(box, cli, ws, { asInstance: `${CONDUCTOR_INSTANCE}~researcher` }, "trust-caller-subagent-forbidden");
  });

  it.each(["muse", "codex"] as const)("hors session: %s refuse (trust-caller-unverified)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    const { H2A_SESSION_CLASS: _drop, ...noSession } = box.env;
    const before = snapshotConfigs(box);
    const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
    await expect(
      run(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box, { env: noSession })),
    ).rejects.toMatchObject({ code: "trust-caller-unverified" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it.each(["muse", "codex"] as const)("workspace étranger: %s refuse (trust-scope-foreign-workspace)", async (cli) => {
    const box = makeBox();
    const wsA = join(box.home, "ws-a");
    const wsB = join(box.home, "ws-b");
    gitInitRepo(wsA);
    mkdirSync(wsB, { recursive: true });
    gitInitRepo(wsB);
    writePresence(box, { workspacePath: wsA });
    await grantConductor(box, CONDUCTOR_INSTANCE, wsA);
    await expectConductorRefusal(box, cli, wsB, {}, "trust-scope-foreign-workspace");
  });

  it.each(["muse", "codex"] as const)("worktree non enregistré: %s refuse (trust-scope-foreign-workspace)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const rogue = join(ws, "rogue-nested");
    gitInitRepo(rogue);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    await expectConductorRefusal(box, cli, rogue, {}, "trust-scope-foreign-workspace");
  });

  it.each(["muse", "codex"] as const)("symlink sortant: %s refuse (trust-scope-symlink-escape)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    const outside = join(box.base, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(ws, "escape-link"));
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    await expectConductorRefusal(box, cli, join(ws, "escape-link"), {}, "trust-scope-symlink-escape");
  });

  it.each(["muse", "codex"] as const)("$HOME: %s refuse (cli-trust-unsupported-cwd)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    await expectConductorRefusal(box, cli, box.home, {}, "cli-trust-unsupported-cwd");
  });

  it("échec git vaut refus (trust-scope-foreign-repo), zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    await expectConductorRefusal(
      box,
      "muse",
      ws,
      { extraDeps: { worktreeLister: () => { throw new Error("git exploded"); } } },
      "trust-scope-foreign-repo",
    );
  });

  it("présence périmée (> 90 s): refus trust-caller-not-conductor", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws, ageMs: 120_000 });
    await expectConductorRefusal(box, "muse", ws, {}, "trust-caller-not-conductor");
  });

  it("workspace.id incohérent: refus trust-caller-not-conductor", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws, workspaceId: "ws:00000000-0000-5000-8000-000000000000" });
    await expectConductorRefusal(box, "codex", ws, {}, "trust-caller-not-conductor");
  });

  it("machine-id indisponible: refus trust-caller-not-conductor, zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws });
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(
        ws,
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON },
        conductorDeps(box, { machineId: null }),
      ),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it("racine sous /tmp: refus cli-trust-unsupported-cwd, zéro écriture", async () => {
    const box = makeBox();
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(
        join(box.home, "ws"),
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON, rootFlag: join(box.base, "nope") },
        conductorDeps(box),
      ),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(snapshotConfigs(box)).toEqual(before);
    await expect(
      runTrustMuseCommand(
        join(box.home, "ws"),
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON, rootFlag: "/tmp/t0-conductor-root" },
        conductorDeps(box),
      ),
    ).rejects.toMatchObject({ code: "cli-trust-unsupported-cwd" });
    expect(snapshotConfigs(box)).toEqual(before);
  });
});

describe("lot T0 point 7 — succès déclaré (Muse + Codex)", () => {
  it.each(["muse", "codex"] as const)("conductor approuve W_real: %s écrit trusted exact", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
    expect(await run(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    if (cli === "muse") {
      const parsed = JSON.parse(readFileSync(museTrustConfigPath(box.env), "utf8")) as {
        schema_version: number;
        projects: Record<string, { decision: string }>;
      };
      expect(parsed.schema_version).toBe(1);
      expect(parsed.projects[realpathSync(ws)]).toMatchObject({ decision: "trusted" });
      expect(statSync(museTrustConfigPath(box.env)).mode & 0o777).toBe(0o600);
    } else {
      const content = readFileSync(codexConfigPath(box.env), "utf8");
      expect(content).toContain(`[projects."${realpathSync(ws)}"]`);
      expect(content).toContain('trust_level = "trusted"');
      expect(statSync(codexConfigPath(box.env)).mode & 0o777).toBe(0o600);
    }
  });

  it.each(["muse", "codex"] as const)("conductor approuve un worktree enregistré: %s écrit trusted", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const wt = join(ws, "wt-w0");
    gitWorktreeAdd(ws, wt);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
    expect(await run(wt, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    const targetReal = realpathSync(wt);
    if (cli === "muse") {
      const parsed = JSON.parse(readFileSync(museTrustConfigPath(box.env), "utf8")) as {
        projects: Record<string, { decision: string }>;
      };
      expect(parsed.projects[targetReal]).toMatchObject({ decision: "trusted" });
    } else {
      expect(readFileSync(codexConfigPath(box.env), "utf8")).toContain(`[projects."${targetReal}"]`);
    }
  });

  it("refuses a registered worktree physically outside the conductor workspace", async () => {
    const box = makeBox();
    const workspace = join(box.home, "repository");
    const outside = join(box.home, "external-worktree");
    gitInitRepo(workspace);
    gitWorktreeAdd(workspace, outside);
    writePresence(box, { workspacePath: workspace });
    await grantConductor(box, CONDUCTOR_INSTANCE, workspace);
    await expectConductorRefusal(box, "codex", outside, {}, "trust-scope-foreign-workspace");
  });

  it.each(["muse", "codex"] as const)("stable conductor grants restore and relaunch on %s", async cli => {
    const box = makeBox();
    const workspace = join(box.home, "repository");
    gitInitRepo(workspace);
    const name = "Conductor-Test";
    seedConductorGrant(box, workspace, { conductorName: name });
    const run = cli === "codex" ? runTrustCodexCommand : runTrustMuseCommand;
    const restarted = "h2a:conductor:restoredabcd";
    writePresence(box, { workspacePath: workspace, name });
    expect(await run(workspace, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    clearPresence(box);
    writePresence(box, { workspacePath: workspace, name, instance: restarted });
    expect(await run(workspace, { asInstance: restarted, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
  });

  it("uses the latest stable withdrawal across stable and legacy grants", async () => {
    const box = makeBox();
    const workspace = join(box.home, "repository");
    gitInitRepo(workspace);
    const name = "Conductor-Test";
    const stable = { name: true };
    writePresence(box, { workspacePath: workspace, name });
    await grantConductor(box, CONDUCTOR_INSTANCE, workspace);
    seedConductorGrant(box, workspace, { conductorName: name });
    expect(await runTrustGrantConductorCommand(name, workspace, { ...stable, revoke: true }, ownerDeps(box, [basename(workspace)]))).toBe(0);
    await expectConductorRefusal(box, "codex", workspace, {}, "trust-caller-not-conductor");
    const restarted = "h2a:conductor:restoredabcd";
    clearPresence(box);
    writePresence(box, { workspacePath: workspace, name, instance: restarted });
    await expectConductorRefusal(box, "codex", workspace, { asInstance: restarted }, "trust-caller-not-conductor");
  });

  it("refuses absent, mismatched and ambiguous conductor names", async () => {
    const box = makeBox();
    const workspace = join(box.home, "repository");
    gitInitRepo(workspace);
    const name = "Conductor-Test";
    seedConductorGrant(box, workspace, { conductorName: name });
    for (const claim of [undefined, name.toLowerCase()]) {
      clearPresence(box);
      writePresence(box, { workspacePath: workspace, ...(claim === undefined ? {} : { name: claim }) });
      await expectConductorRefusal(box, "muse", workspace, {}, "trust-caller-not-conductor");
    }
    clearPresence(box);
    writePresence(box, { workspacePath: workspace, name });
    writePresence(box, { workspacePath: workspace, name, instance: "h2a:conductor:secondabcd" });
    await expectConductorRefusal(box, "muse", workspace, {}, "trust-caller-not-conductor");
  });

  it("codex préserve commentaires et [plugins] (trusted_content_hash intact)", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const seed = [
      "# operator-managed header — must survive surgical upsert",
      "",
      "[plugins]",
      'trusted_content_hash = "abc123"',
      "",
      `[projects."${join(box.home, "other")}"]`,
      'trust_level = "trusted"',
      "",
    ].join("\n");
    mkdirSync(dirname(codexConfigPath(box.env)), { recursive: true, mode: 0o700 });
    writeFileSync(codexConfigPath(box.env), seed, { mode: 0o600 });
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    expect(await runTrustCodexCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    const content = readFileSync(codexConfigPath(box.env), "utf8");
    expect(content).toContain("# operator-managed header — must survive surgical upsert");
    expect(content).toContain('trusted_content_hash = "abc123"');
    expect(content).toContain(`[projects."${realpathSync(ws)}"]`);
  });

  it("muse préserve les clés sœurs et réécrit à l'identique (idempotent)", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const deps = conductorDeps(box);
    expect(await runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, deps)).toBe(0);
    const first = readFileSync(museTrustConfigPath(box.env), "utf8");
    expect(await runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, deps)).toBe(0);
    expect(readFileSync(museTrustConfigPath(box.env), "utf8")).toBe(first);
  });

  it("owner approuve puis refuse: --refuse écrit untrusted natif", async () => {
    const box = makeBox();
    const ws = join(box.home, "plain");
    mkdirSync(ws, { recursive: true });
    expect(await runTrustMuseCommand(ws, {}, ownerDeps(box, [basename(ws)]))).toBe(0);
    expect(await runTrustCodexCommand(ws, {}, ownerDeps(box, [basename(ws)]))).toBe(0);
    expect(await runTrustMuseCommand(ws, { refuse: true }, ownerDeps(box, [basename(ws)]))).toBe(0);
    expect(await runTrustCodexCommand(ws, { refuse: true }, ownerDeps(box, [basename(ws)]))).toBe(0);
    const muse = JSON.parse(readFileSync(museTrustConfigPath(box.env), "utf8")) as {
      projects: Record<string, { decision: string }>;
    };
    expect(muse.projects[realpathSync(ws)]?.decision).toBe("untrusted");
    expect(readFileSync(codexConfigPath(box.env), "utf8")).toContain('trust_level = "untrusted"');
  });
});

describe("lot T0 point 7 — zéro écriture (corrompu / schema 2 / TOML ambigu)", () => {
  it("muse corrompue (JSON invalide): zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    mkdirSync(dirname(museTrustConfigPath(box.env)), { recursive: true, mode: 0o700 });
    writeFileSync(museTrustConfigPath(box.env), "{not json", { mode: 0o600 });
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it("muse schema_version 2: zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    mkdirSync(dirname(museTrustConfigPath(box.env)), { recursive: true, mode: 0o700 });
    writeFileSync(museTrustConfigPath(box.env), JSON.stringify({ schema_version: 2, projects: {} }), { mode: 0o600 });
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it("codex sections dupliquées: zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const targetReal = realpathSync(ws);
    mkdirSync(dirname(codexConfigPath(box.env)), { recursive: true, mode: 0o700 });
    writeFileSync(
      codexConfigPath(box.env),
      `[projects."${targetReal}"]\ntrust_level = "trusted"\n\n[projects."${targetReal}"]\ntrust_level = "trusted"\n`,
      { mode: 0o600 },
    );
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      runTrustCodexCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it("codex double trust_level: zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const targetReal = realpathSync(ws);
    mkdirSync(dirname(codexConfigPath(box.env)), { recursive: true, mode: 0o700 });
    writeFileSync(
      codexConfigPath(box.env),
      `[projects."${targetReal}"]\ntrust_level = "trusted"\ntrust_level = "trusted"\n`,
      { mode: 0o600 },
    );
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      runTrustCodexCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-config-unreadable" });
    expect(snapshotConfigs(box)).toEqual(before);
  });
});

describe("lot T0 point 7 — révocation collante rejouée", () => {
  it.each(["muse", "codex"] as const)("refus owner rejoué par le conductor: %s refuse (cli-trust-refused)", async (cli) => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    const run = cli === "muse" ? runTrustMuseCommand : runTrustCodexCommand;
    expect(await run(ws, {}, ownerDeps(box, [basename(ws)]))).toBe(0);
    expect(await run(ws, { refuse: true }, ownerDeps(box, [basename(ws)]))).toBe(0);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      run(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "cli-trust-refused" });
    expect(snapshotConfigs(box)).toEqual(before);
    expect(await run(ws, {}, ownerDeps(box, [basename(ws)]))).toBe(0);
    expect(await run(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
  });
});

describe("lot T0 — R3 sonde d'écriture + restauration .bak", () => {
  it("sink d'audit en échec après mutation: config restaurée depuis le contenu précédent", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    expect(await runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    const healthy = readFileSync(museTrustConfigPath(box.env), "utf8");
    const failingSink = () => { throw new Error("EROFS simulated"); };
    await expect(
      runTrustCodexCommand(
        ws,
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON },
        conductorDeps(box, { auditSink: failingSink }),
      ),
    ).rejects.toThrow("EROFS simulated");
    expect(sha256File(codexConfigPath(box.env))).toBe("ABSENT");
    const other = join(box.home, "ws2");
    gitInitRepo(other);
    clearPresence(box);
    writePresence(box, { workspacePath: other });
    await grantConductor(box, CONDUCTOR_INSTANCE, other);
    expect(await runTrustMuseCommand(other, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    const beforeSecond = readFileSync(museTrustConfigPath(box.env), "utf8");
    await expect(
      runTrustMuseCommand(
        other,
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON },
        conductorDeps(box, { auditSink: failingSink }),
      ),
    ).rejects.toThrow("EROFS simulated");
    expect(readFileSync(museTrustConfigPath(box.env), "utf8")).toBe(beforeSecond);
    expect(healthy).toContain(realpathSync(ws));
  });

  it("audit non inscriptible (chemin répertoire): trust-audit-unwritable, zéro écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    rmSync(h2aTrustAuditPath(box.env), { force: true });
    mkdirSync(h2aTrustAuditPath(box.env), { recursive: true });
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-audit-unwritable" });
    expect(snapshotConfigs(box)).toEqual(before);
  });
});

describe("lot T0 — délégation grant-conductor / revoke-conductor", () => {
  it("grant-conductor déprécié refuse avec un code pointant vers h2a_trust / h2a trust, sans écriture", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    await expect(runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, ownerDeps(box, [basename(ws)])))
      .rejects.toMatchObject({ code: "cli-trust-refused" });
    await expect(runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, ownerDeps(box, [basename(ws)])))
      .rejects.toThrow(/deprecated.*h2a_trust.*h2a trust|deprecated.*h2a trust.*h2a_trust/s);
    expect(existsSync(trustConductorsPath(box.env))).toBe(false);

    // #913 inc 8b: the deprecation is a FALLBACK, never a shortcut. The owner-TTY gate
    // and the policy (kill switch, then profile/conductor deny lists) decide FIRST, so a
    // deprecated verb can never mask a security refusal — and still writes nothing.
    await expect(runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, { ...ownerDeps(box, [basename(ws)]), stdinIsTTY: false }))
      .rejects.toThrow(/interactive owner TTY required/);
    expect(existsSync(trustConductorsPath(box.env))).toBe(false);

    expect(await runTrustPolicyCommand("disable", {}, ownerDeps(box, []))).toBe(0);
    const killSwitch = await runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, ownerDeps(box, [basename(ws)]))
      .catch((e: unknown) => e);
    expect(killSwitch).toMatchObject({ code: "cli-trust-refused" });
    expect((killSwitch as Error).message).toMatch(/trust-policy-disabled/);
    expect((killSwitch as Error).message).not.toMatch(/deprecated/);
    expect(existsSync(trustConductorsPath(box.env))).toBe(false);

    expect(await runTrustPolicyCommand("enable", {}, ownerDeps(box, []))).toBe(0);
    expect(await runTrustPolicyCommand("set", { denyProfile: ["codex"] }, ownerDeps(box, []))).toBe(0);
    const deniedProfile = await runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, ownerDeps(box, [basename(ws)]))
      .catch((e: unknown) => e);
    expect((deniedProfile as Error).message).toMatch(/trust-profile-denied/);
    expect((deniedProfile as Error).message).not.toMatch(/deprecated/);

    expect(await runTrustPolicyCommand("set", { reset: true }, ownerDeps(box, []))).toBe(0);
    expect(await runTrustPolicyCommand("set", { denyConductor: [CONDUCTOR_INSTANCE] }, ownerDeps(box, []))).toBe(0);
    const deniedConductor = await runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, {}, ownerDeps(box, [basename(ws)]))
      .catch((e: unknown) => e);
    expect((deniedConductor as Error).message).toMatch(/trust-conductor-denied/);
    expect((deniedConductor as Error).message).not.toMatch(/deprecated/);
    expect(existsSync(trustConductorsPath(box.env))).toBe(false);
  });

  it("revoke-conductor (alias deny) retire la délégation seedée (conductor refusé)", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    gitInitRepo(ws);
    writePresence(box, { workspacePath: ws });
    seedConductorGrant(box, ws, { instance: CONDUCTOR_INSTANCE });
    const grants = readFileSync(trustConductorsPath(box.env), "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ instance: CONDUCTOR_INSTANCE, role: "CONDUCTOR", by: "owner-tty" });
    expect(await runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    expect(
      await runTrustGrantConductorCommand(CONDUCTOR_INSTANCE, ws, { revoke: true }, ownerDeps(box, [basename(ws)])),
    ).toBe(0);
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(snapshotConfigs(box)).toEqual(before);
  });

  it("deny écrit une alerte trust-denied-attempt visible dans l'audit", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    mkdirSync(ws, { recursive: true });
    writePresence(box, { workspacePath: ws });
    const before = snapshotConfigs(box);
    await expect(
      runTrustCodexCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
    ).rejects.toMatchObject({ code: "trust-caller-not-conductor" });
    expect(snapshotConfigs(box)).toEqual(before);
    const denied = deniedAuditEntries(box, "codex");
    expect(denied.length).toBeGreaterThan(0);
    const kinds = collectTrustAlertsReadOnly(box.env).alerts.map((alert) => alert.kind);
    expect(kinds).toContain("trust-denied-attempt");
    expect(existsSync(h2aOwnerAlertsPath(box.env))).toBe(true);
  });

  it("submodule refusé (R4): gitlink vers modules", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws");
    const moduleGitDir = join(box.home, "parent.git", "modules", "ws");
    mkdirSync(dirname(moduleGitDir), { recursive: true });
    expect(spawnSync("git", ["init", "-q", "--separate-git-dir", moduleGitDir, ws]).status).toBe(0);
    expect(
      spawnSync("git", [
        "-C", ws, "-c", "user.email=t0@example.test", "-c", "user.name=t0", "commit", "--allow-empty", "-qm", "t0",
      ]).status,
    ).toBe(0);
    writePresence(box, { workspacePath: ws });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const before = snapshotConfigs(box);
    await expect(
      runTrustMuseCommand(
        ws,
        { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON },
        conductorDeps(box, { worktreeLister: () => [realpathSync(ws)] }),
      ),
    ).rejects.toMatchObject({ code: "trust-scope-foreign-repo" });
    expect(snapshotConfigs(box)).toEqual(before);
  });
});

describe("issue #911 — presence workspace id derivation", () => {
  it("accepts presence-form ws:<64-hex> id for W, keeps deriveTrustWorkspaceId for grants, and enforces grant rules", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws-911");
    gitInitRepo(ws);
    const wsReal = realpathSync(ws);
    const presenceId = durableWorkspaceId(wsReal);
    expect(presenceId).toBeDefined();
    expect(presenceId).toMatch(/^ws:[0-9a-f]{64}$/);
    const trustScopeId = deriveTrustWorkspaceId(T0_MACHINE_ID, wsReal);
    expect(presenceId).not.toBe(trustScopeId);

    writePresence(box, { workspacePath: ws, workspaceId: presenceId });
    // Id check accepts W, then existing grant check refuses when no CONDUCTOR grant exists.
    expect(() =>
      resolveConductorTrustContextSync(box.env, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, true),
    ).toThrow(`instance ${CONDUCTOR_INSTANCE} holds no active CONDUCTOR grant for ${wsReal}`);

    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    const ctx = resolveConductorTrustContextSync(box.env, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, true);
    expect(ctx.workspaceReal).toBe(wsReal);
    expect(ctx.workspaceId).toBe(trustScopeId);

    expect(await runTrustMuseCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    expect(await runTrustCodexCommand(ws, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
  });

  it("refuses presence carrying another workspace id or uuid form for a committed git repo", async () => {
    const box = makeBox();
    const wsA = join(box.home, "ws-911-a");
    const wsB = join(box.home, "ws-911-b");
    gitInitRepo(wsA);
    gitInitRepo(wsB);
    const wsAReal = realpathSync(wsA);
    const idA = durableWorkspaceId(wsAReal)!;
    const idB = durableWorkspaceId(realpathSync(wsB))!;
    const trustScopeA = deriveTrustWorkspaceId(T0_MACHINE_ID, wsAReal);
    expect(idA).not.toBe(idB);
    await grantConductor(box, CONDUCTOR_INSTANCE, wsA);

    for (const wrongId of [idB, trustScopeA]) {
      clearPresence(box);
      writePresence(box, { workspacePath: wsA, workspaceId: wrongId });
      const before = snapshotConfigs(box);
      await expect(
        runTrustCodexCommand(wsA, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box)),
      ).rejects.toMatchObject({
        code: "trust-caller-not-conductor",
        message: `conductor workspace id mismatch for ${CONDUCTOR_INSTANCE} (presence ${wrongId} !== derived ${idA})`,
      });
      expect(snapshotConfigs(box)).toEqual(before);
    }
  });

  it("keeps the registered-worktree scope check unchanged for linked internal worktrees", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws-911-wt");
    gitInitRepo(ws);
    const wtInternal = join(ws, "tmp", "wt-911");
    const wtExternal = join(box.home, "wt-911-external");
    const rogue = join(ws, "rogue-911");
    gitWorktreeAdd(ws, wtInternal);
    gitWorktreeAdd(ws, wtExternal);
    gitInitRepo(rogue);

    const presenceId = durableWorkspaceId(realpathSync(ws))!;
    writePresence(box, { workspacePath: ws, workspaceId: presenceId });
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);

    expect(await runTrustCodexCommand(wtInternal, { asInstance: CONDUCTOR_INSTANCE, reason: CONDUCTOR_REASON }, conductorDeps(box))).toBe(0);
    expect(readFileSync(codexConfigPath(box.env), "utf8")).toContain(`[projects."${realpathSync(wtInternal)}"]`);
    await expectConductorRefusal(box, "codex", rogue, {}, "trust-scope-foreign-workspace");
    await expectConductorRefusal(box, "codex", wtExternal, {}, "trust-scope-foreign-workspace");
  });

  it("fails closed when env.PATH lacks git, git fails, or .git is damaged (no uuid fallback for git workspaces)", async () => {
    const box = makeBox();
    const ws = join(box.home, "ws-911-failclosed");
    gitInitRepo(ws);
    const wsReal = realpathSync(ws);
    const uuidId = deriveTrustWorkspaceId(T0_MACHINE_ID, wsReal);
    await grantConductor(box, CONDUCTOR_INSTANCE, ws);
    writePresence(box, { workspacePath: ws, workspaceId: uuidId });

    const emptyBin = join(box.base, "empty-bin");
    const failingBin = join(box.base, "failing-bin");
    const unexecBin = join(box.base, "unexec-bin");
    const signalBin = join(box.base, "signal-bin");
    for (const dir of [emptyBin, failingBin, unexecBin, signalBin]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(failingBin, "git"), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
    writeFileSync(join(unexecBin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    chmodSync(join(unexecBin, "git"), 0o600);
    writeFileSync(join(signalBin, "git"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o700 });

    const restrictedPaths = process.platform === "win32" ? [emptyBin, ""] : [emptyBin, "", failingBin, unexecBin, signalBin];
    for (const restrictedPath of restrictedPaths) {
      expect(() =>
        resolveConductorTrustContextSync(
          { ...box.env, PATH: restrictedPath },
          CONDUCTOR_INSTANCE,
          box.now,
          undefined,
          T0_MACHINE_ID,
          false,
        ),
      ).toThrow(/cannot verify conductor workspace id/);
    }

    // Damaged .git variants must fail closed instead of falling back to uuid.
    const damagedHead = join(box.home, "ws-911-bad-head");
    gitInitRepo(damagedHead);
    writeFileSync(join(damagedHead, ".git", "HEAD"), "corrupt-head\n");

    const damagedLink = join(box.home, "ws-911-bad-link");
    mkdirSync(damagedLink, { recursive: true });
    writeFileSync(join(damagedLink, ".git"), `gitdir: ${join(box.base, "nonexistent-gitdir")}\n`);

    const damagedObj = join(box.home, "ws-911-bad-obj");
    gitInitRepo(damagedObj);
    for (const entry of readdirSync(join(damagedObj, ".git", "objects"))) {
      if (entry !== "info" && entry !== "pack") {
        rmSync(join(damagedObj, ".git", "objects", entry), { recursive: true, force: true });
      }
    }

    for (const damaged of [damagedHead, damagedLink, damagedObj]) {
      clearPresence(box);
      writePresence(box, { workspacePath: damaged, workspaceId: deriveTrustWorkspaceId(T0_MACHINE_ID, realpathSync(damaged)) });
      expect(() =>
        resolveConductorTrustContextSync(box.env, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, false),
      ).toThrow(/cannot verify conductor workspace id/);
    }
  });

  it("scrubs GIT_DIR and GIT_WORK_TREE from process.env and passed env so foreign repos cannot spoof the id", () => {
    const box = makeBox();
    const repoA = join(box.home, "ws-911-gitdir-a");
    const repoB = join(box.home, "ws-911-gitdir-b");
    gitInitRepo(repoA);
    gitInitRepo(repoB);
    const repoAReal = realpathSync(repoA);
    const repoBReal = realpathSync(repoB);
    const idA = durableWorkspaceId(repoAReal)!;
    const idB = durableWorkspaceId(repoBReal)!;
    expect(idA).not.toBe(idB);

    const prevGitDir = process.env.GIT_DIR;
    const prevGitWorkTree = process.env.GIT_WORK_TREE;
    try {
      process.env.GIT_DIR = join(repoAReal, ".git");
      process.env.GIT_WORK_TREE = repoAReal;
      const poisonedEnv = { ...box.env, GIT_DIR: join(repoAReal, ".git"), GIT_WORK_TREE: repoAReal };
      for (const testEnv of [box.env, poisonedEnv]) {
        clearPresence(box);
        writePresence(box, { workspacePath: repoB, workspaceId: idA, name: "Conductor-911" });
        expect(() =>
          resolveConductorTrustContextSync(testEnv, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, false),
        ).toThrow(`conductor workspace id mismatch for ${CONDUCTOR_INSTANCE} (presence ${idA} !== derived ${idB})`);

        clearPresence(box);
        writePresence(box, { workspacePath: repoB, workspaceId: idB, name: "Conductor-911" });
        const ctx = resolveConductorTrustContextSync(testEnv, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, false);
        expect(ctx.workspaceReal).toBe(repoBReal);
      }
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevGitWorkTree;
    }
  });

  it("allows legacy path id only for a genuinely non-git directory while conductor trust still refuses non-git targets", async () => {
    const box = makeBox();
    const plain = mkdtempSync(join(tmpdir(), "h2a-t0-nongit-"));
    tempBases.push(plain);
    const plainReal = realpathSync(plain);
    const plainUuid = deriveTrustWorkspaceId(T0_MACHINE_ID, plainReal);
    writePresence(box, { workspacePath: plain, workspaceId: plainUuid });
    await grantConductor(box, CONDUCTOR_INSTANCE, plain);

    const ctx = resolveConductorTrustContextSync(box.env, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, true);
    expect(ctx.workspaceReal).toBe(plainReal);
    expect(ctx.workspaceId).toBe(plainUuid);

    // Conductor target scope still refuses non-git targets.
    await expectConductorRefusal(box, "codex", plain, {}, "trust-scope-foreign-repo");

    // Without git in env.PATH, even a non-git directory fails closed.
    const emptyBin = join(box.base, "empty-bin-nongit");
    mkdirSync(emptyBin, { recursive: true });
    expect(() =>
      resolveConductorTrustContextSync({ ...box.env, PATH: emptyBin }, CONDUCTOR_INSTANCE, box.now, undefined, T0_MACHINE_ID, false),
    ).toThrow(/cannot verify conductor workspace id/);
  });
});
