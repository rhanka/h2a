import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
// provisionBridgeLock reads the h2a host paths in this process.
import "../../dist/cm-injections.js";
import { provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const central = new URL("../../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp-central.js", import.meta.url).href;
const bin = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
// The moved runtime starts only after an h2a host module registered its seams;
// cli.js also registers the synchronous runMcpServe that attachments need.
const seams = new URL("../../dist/cm-injections.js", import.meta.url).href;
const cli = new URL("../../dist/cli.js", import.meta.url).href;
const shim = new URL("../../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp-central-shim.js", import.meta.url).href;
const worktree = fileURLToPath(new URL("../../../../", import.meta.url));

export async function eventually(action, message, timeout = 12_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const result = await action();
    if (result) return result;
    await delay(50);
  }
  throw new Error(message);
}

export async function stopChild(child, ownGroup = false) {
  if (!child.pid) return;
  const signal = type => {
    try {
      if (ownGroup) process.kill(-child.pid, type);
      else child.kill(type);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    signal("SIGTERM");
    const watchdog = setTimeout(() => signal("SIGKILL"), 3000);
    try { await exited; } finally { clearTimeout(watchdog); }
  }
  if (ownGroup) signal("SIGKILL");
}

export async function makeBrowserFixture(chromium, { endpoints = 1, enabled = true, deviceScaleFactor = 1 } = {}) {
  const parent = process.env.H2A_TEST_STATE_ROOT ?? join(worktree, ".tmp");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(parent, "cdp-"));
  await chmod(dir, 0o700);
  const root = join(dir, "state");
  const runtimeBase = join(dir, "run");
  const env = { PATH: process.env.PATH, H2A_ROOT: root, H2A_MCP_CENTRAL: "1", H2A_TEST_BROWSER_RUNTIME: runtimeBase };
  for (const [key, path] of Object.entries({
    HOME: "home", TMPDIR: "temp", XDG_CONFIG_HOME: "config", XDG_CACHE_HOME: "cache", XDG_DATA_HOME: "data",
    XDG_STATE_HOME: "xdg-state", XDG_RUNTIME_DIR: "run", CODEX_HOME: "codex", REMOTE_CLI_CONFIG_HOME: "home"
  })) {
    env[key] = join(dir, path);
    await mkdir(env[key], { recursive: true, mode: 0o700 });
  }
  const processes = [];
  const browserGroups = new Set();
  const html = createServer((request, response) => {
    if (request.url.startsWith("/redirect")) {
      response.writeHead(302, { location: "/second?redirect-secret=hidden" }).end();
      return;
    }
    if (request.url.startsWith("/api")) { response.end("fixture"); return; }
    const name = new URL(request.url, "http://fixture").pathname.slice(1) || "fixture";
    const title = name.replace(/[^a-z0-9-]/gi, "");
    response.setHeader("Content-Type", "text/html");
    response.end(`<!DOCTYPE html><title>${title}</title><h1>${title}</h1>
      <label>Name <input id="name"></label>
      <label>Choice <select id="choice"><option>one</option><option>two</option><option value="three">Third choice</option></select></label>
      <label>Check <input id="check" type="checkbox"></label>
      <button onclick="output.textContent='clicked'; console.info('fixture log'); fetch('/api');" onmouseover="this.dataset.hovered='yes'">Click me</button>
      <button id="remove" onclick="this.remove(); output.textContent='Removed'">Remove me</button>
      <output id="output"></output><a href="/second">Next</a>
      <a href="/popup" target="_blank" rel="opener">Open popup</a>`);
  });
  html.listen(0, "127.0.0.1");
  const stop = async () => {
    await Promise.allSettled(processes.reverse().map(child => stopChild(child, browserGroups.has(child))));
    if (html.listening) await new Promise(resolve => { html.close(resolve); html.closeAllConnections(); });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    if (!html.listening) await once(html, "listening");
    const origin = `http://127.0.0.1:${html.address().port}`;
    const alternateOrigin = `http://fixture-alt.test:${html.address().port}`;
    const browsers = [];
    for (let i = 0; i < endpoints; i++) {
      const profile = join(dir, `chrome-${i}`);
      const detached = process.platform === "linux";
      const shortTemp = detached && Buffer.byteLength(env.TMPDIR) > 59 ? "/proc/self/cwd/temp" : env.TMPDIR;
      const child = spawn(chromium, [
        "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking",
        "--disable-component-update", "--disable-sync", "--disable-breakpad", "--disable-crash-reporter",
        "--no-first-run", "--no-default-browser-check", "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0", `--force-device-scale-factor=${deviceScaleFactor}`,
        "--host-resolver-rules=MAP fixture-alt.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        `--user-data-dir=${profile}`, "about:blank"
      ], {
        // Use a short spelling of this fixture's private temp directory for Chromium's Unix socket.
        env: { ...env, TMPDIR: shortTemp },
        cwd: dir, detached, stdio: ["ignore", "ignore", "pipe"]
      });
      if (detached) browserGroups.add(child);
      processes.push(child);
      let diagnostic = "";
      let advertisedPort;
      let spawnError;
      child.on("error", error => { spawnError = error; });
      child.stderr.on("data", chunk => {
        diagnostic = (diagnostic + chunk).slice(-4000);
        advertisedPort ??= /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(diagnostic)?.[1];
      });
      const version = await eventually(async () => {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error("Disposable Chromium exited");
        const port = advertisedPort ?? await readFile(join(profile, "DevToolsActivePort"), "utf8")
          .then(contents => contents.split("\n")[0], () => null);
        if (!port) return null;
        const url = `http://127.0.0.1:${port}`;
        return fetch(url + "/json/version", { signal: AbortSignal.timeout(1000) })
          .then(async res => res.ok ? { ...await res.json(), url } : null).catch(() => null);
      }, "Disposable Chromium did not become ready").catch(error => {
        throw new Error(`${error.message}\n${diagnostic}`, { cause: error });
      });
      browsers.push({ ...version, pid: child.pid });
    }
    const config = join(env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
    await mkdir(config, { recursive: true, mode: 0o700 });
    await writeFile(join(config, "config.json"), JSON.stringify({ h2a: { browser: {
      enabled, endpoints: Object.fromEntries(browsers.map((browser, i) => [`browser-${i}`, { url: browser.url, scopes: ["scope:default"] }]))
    } } }));
    return { dir, env, root, runtimeBase, origin, alternateOrigin, browsers, stop, processes, configPath: join(config, "config.json") };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startFixtureCentral(f) {
  const entry = join(f.dir, "central.mjs");
  await writeFile(entry, `
    import ${JSON.stringify(seams)};
    import ${JSON.stringify(cli)};
    import { startCentralMcpServer } from ${JSON.stringify(central)};
    const server = await startCentralMcpServer({
      root: process.env.H2A_ROOT, runtimeBase: process.env.H2A_TEST_BROWSER_RUNTIME,
      idleTimeoutMs: 0, sessionLeaseMs: 12000, unmanagedHandover: false
    });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void server.stop());
    process.stdout.write(JSON.stringify({ endpoint: server.endpoint, markerPath: server.markerPath }) + "\\n");
  `);
  const child = spawn(process.execPath, [entry], { cwd: f.dir, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  f.processes.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8000); });
  f.centralDiagnostic = () => stderr;
  const ready = await eventually(() => {
    if (child.exitCode !== null) throw new Error(stderr);
    const line = stdout.split("\n").find(value => value.startsWith('{"endpoint":'));
    return line ? JSON.parse(line) : undefined;
  }, "Central did not become ready");
  return { ...ready, pid: child.pid, child };
}

export async function connectFixtureClient(f, id, { host = "claude", playwright, endpoint = f.browsers[0]?.url, plugin = false } = {}) {
  const cwd = join(f.dir, `workspace-${id}`);
  await mkdir(cwd, { recursive: true });
  let args = playwright ? [playwright, "--cdp-endpoint", endpoint, "--isolated"] : ["--input-type=module", "-e", `
    import ${JSON.stringify(seams)};
    import { runCentralShim } from ${JSON.stringify(shim)};
    process.exitCode = await runCentralShim({
      host: ${JSON.stringify(host)}, "auto-open": "true", "runtime-base": process.env.H2A_TEST_BROWSER_RUNTIME, name: ${JSON.stringify(id)}
    }, process.env.H2A_ROOT);
  `];
  const env = { ...f.env, CLAUDE_CODE_SESSION_ID: `session-${id}` };
  if (playwright && process.platform === "linux") env.PWTEST_SOCKETS_DIR = "/proc/self/cwd";
  if (plugin) {
    const lockPath = join(cwd, "bridge.lock.json");
    provisionBridgeLock({ lockPath, host });
    args = [bin, "registry-bridge", "serve", "--host", host, "--lock", lockPath, "--runtime-base", f.runtimeBase, "--auto-open", "--name", id];
    if (host === "codex") {
      env.H2A_NATIVE_PRESENCE_NAME = id;
      env.H2A_NATIVE_PRESENCE_BINDING = `codex:${randomUUID()}`;
      env.H2A_NATIVE_PTY_SESSION = `h2a-${id}`;
    }
  }
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd, env, stderr: "pipe" });
  const client = new Client({ name: "central-browser-fixture", version: "1.0.0" });
  let stderr = "";
  transport.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  try {
    await client.connect(transport);
    const status = playwright ? null : await eventually(async () => {
      const result = await client.callTool({ name: "h2a_identity_status", arguments: {} });
      const value = JSON.parse(result.content[0].text);
      if (value.state === "identity_failed") throw new Error(JSON.stringify(value));
      return value.state === "identity_ready" && value.signingAvailable ? value : undefined;
    }, "Fixture identity did not become ready");
    return { client, status, pid: transport.pid, close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => {});
    throw new Error(`Fixture MCP failed: ${error.message}\n${stderr}\n${f.centralDiagnostic?.() ?? ""}`);
  }
}

export async function rawBrowser(browser) {
  const socket = new WebSocket(browser.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  return {
    close: () => socket.close(),
    send(method, params = {}, sessionId) {
      const current = ++id;
      return new Promise((resolve, reject) => {
        const listener = ({ data }) => {
          const frame = JSON.parse(data);
          if (frame.id !== current) return;
          clearTimeout(timer);
          socket.removeEventListener("message", listener);
          if (frame.error) reject(new Error(frame.error.message));
          else resolve(frame.result);
        };
        const timer = setTimeout(() => { socket.removeEventListener("message", listener); reject(new Error(method)); }, 3000);
        socket.addEventListener("message", listener);
        socket.send(JSON.stringify({ id: current, method, params, sessionId }));
      });
    }
  };
}
