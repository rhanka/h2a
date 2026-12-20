// Scenario S01: single-shot boot with central absent (#1080).
// Boots each host profile once against an empty disposable env (no central started or stopped).
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDisposableEnv, startMcpClient } from "../fleet.js";
import { getHostProfile, MATRIX_HOST_IDS } from "../host-model.js";
import { evaluateSloReport } from "../slo.js";

const H2A_BIN = resolve(import.meta.dirname, "../../../dist/bin.js");

function argsForHost(profile, env) {
  if (profile.transport === "registry-bridge") {
    return [
      H2A_BIN,
      "registry-bridge",
      "serve",
      "--host", profile.id,
      "--profile", "default",
      "--lock", join(env.XDG_CONFIG_HOME, "bridge.lock")
    ];
  }
  return [H2A_BIN, "mcp-serve"];
}

export async function runS01({
  workDir,
  hosts = MATRIX_HOST_IDS,
  seed = 1080,
  timeoutMs = 5000
}) {
  const startedAt = new Date().toISOString();
  const boot = [];
  const rebootAttach = [];

  for (const hostId of hosts) {
    const profile = getHostProfile(hostId);
    const hostDir = join(workDir, `s01-${profile.id}`);
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    const env = createDisposableEnv(hostDir);
    const args = argsForHost(profile, env);

    // Central absent (no marker in XDG_RUNTIME_DIR, no bridge lock provisioned); central-up transition is deferred.
    const client = startMcpClient({ hostProfile: profile, args, env, timeoutMs });
    let init;
    try {
      init = await client.initialize(timeoutMs);
      if (!init.ok) await client.waitForExit(1000);
    } finally {
      await client.close();
    }
    const snap = client.snapshot();
    boot.push({
      host: profile.id,
      transport: profile.transport,
      initialized: init.ok && snap.initialized,
      initializeLatencyMs: init.latencyMs,
      exitedBeforeEof: snap.exitedBeforeEof,
      exitCode: snap.exitCode,
      error: snap.initializeError?.message ?? null
    });
    rebootAttach.push({
      host: profile.id,
      attached: init.ok && snap.initialized && !snap.exitedBeforeEof,
      attachLatencyMs: init.ok ? init.latencyMs : null
    });
  }

  return evaluateSloReport({
    scenario: "S01",
    seed,
    hostProfiles: hosts,
    startedAt,
    finishedAt: new Date().toISOString(),
    observations: { boot, rebootAttach }
  });
}
