import { readFileSync, realpathSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path"; import { randomUUID } from "node:crypto";
const MAX = 64 * 1024;
const redact = (t, tok) => !tok || typeof tok !== "string" ? String(t) : String(t).split(tok).join("[REDACTED]");
const loop = (u) => { try { const x = new URL(u); return x.protocol === "http:" && !x.username && !x.password && (x.hostname === "127.0.0.1" || x.hostname === "localhost" || x.hostname === "::1"); } catch { return false; } };
function parse(argv) {
  let prompt, model;
  for (let i = 0; i < argv.length; i++)
    { const a = argv[i], n = argv[i + 1];
      if (a === "-p" || a === "--prompt") { if (prompt !== undefined || n === undefined || (n.startsWith("-") && ["--model","--prompt","-p"].includes(n.split("=")[0]))) throw new Error("stp: -p requires a prompt"); if (prompt !== undefined) throw new Error("stp: ambiguous prompt flags"); prompt = n; i++; }
      else if (a.startsWith("--prompt=")) { if (prompt !== undefined) throw new Error("stp: ambiguous prompt flags"); prompt = a.slice(9); }
      else if (a === "--model") { if (model !== undefined || n === undefined || n.startsWith("-")) throw new Error("stp: --model requires an id"); model = n; i++; }
      else if (a.startsWith("--model=")) { if (model !== undefined) throw new Error("stp: ambiguous --model flags"); model = a.slice(8); }
      else if (a.startsWith("-") && a !== "-") throw new Error(`stp: unexpected flag ${JSON.stringify(a)}`);
      else throw new Error(`stp: unexpected argument ${JSON.stringify(a)}`); }
  if (prompt === undefined) throw new Error("stp: -p requires a prompt");
  if (prompt === "" || prompt.trim() === "") throw new Error("stp: -p requires a non-empty prompt");
  if (model === "") throw new Error("stp: --model requires an id");
  return { prompt, model };
}
async function stdinText(stdin) {
  const parts = []; let total = 0;
  for await (const c of stdin) { const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c)); total += b.length; if (total > MAX) throw new Error("stp: stdin exceeds 64 KiB bound"); parts.push(b); }
  const text = Buffer.concat(parts).toString("utf8");
  if (!text.trim()) throw new Error("stp: -p requires a non-empty prompt");
  return text;
}
function gatewayBase(home) {
  const f = join(home, ".sentropic", "llm-mesh-token.json"); let raw;
  try { raw = readFileSync(f, "utf8"); } catch { throw new Error(`local llm-mesh gateway metadata missing (${f}); start it with \`h2a llm-mesh start\` and retry`); }
  let d;
  try { d = JSON.parse(raw); } catch { throw new Error(`local llm-mesh gateway metadata invalid (${f}); start it with \`h2a llm-mesh start\` and retry`); }
  if (!d || typeof d.baseUrl !== "string" || !loop(d.baseUrl) || !Number.isInteger(d.pid)) throw new Error("local llm-mesh gateway metadata invalid; start it with `h2a llm-mesh start` and retry");
  return { baseUrl: d.baseUrl.replace(/\/+$/, ""), pid: d.pid };
}
function defModel(env, home) {
  try { const x = env.XDG_CONFIG_HOME ?? join(home, ".config"); const d = JSON.parse(readFileSync(join(x, "sentropic", "stp", "config.json"), "utf8")); if (typeof d?.defaultModel === "string" && d.defaultModel.trim()) return d.defaultModel.trim(); } catch {}
  return undefined;
}
const withT = (s, ms) => { const t = AbortSignal.timeout(ms); return s && typeof AbortSignal.any === "function" ? AbortSignal.any([s, t]) : s ?? t; };
export async function runPrompt(argv, deps = {}) {
  const log = deps.log ?? console.log, error = deps.error ?? console.error, env = deps.env ?? process.env, fn = deps.fetchImpl ?? fetch, stdin = deps.stdin ?? process.stdin, home = env.HOME ?? homedir();
  const ac = new AbortController(); let aborted = false, sig, token;
  const onAbort = () => { aborted = true; ac.abort(); };
  if (deps.signal) deps.signal.addEventListener("abort", onAbort, { once: true }); else { process.once("SIGINT", onAbort); process.once("SIGTERM", onAbort); sig = onAbort; }
  const fail = (m, tok) => { error(redact(m, tok)); return 1; };
  try {
    let parsed; try { parsed = parse(argv); } catch (e) { return fail(e.message); }
    let text = parsed.prompt;
    if (text === "-") { try { text = await stdinText(stdin); } catch (e) { return fail(e.message); } }
    if (Buffer.byteLength(text, "utf8") > MAX) return fail("stp: prompt exceeds 64 KiB bound");
    let base; try { base = gatewayBase(home); } catch (e) { return fail(e.message); }
    const { baseUrl, pid } = base;
    let ready; try { ready = await fn(`${baseUrl}/readyz`, { signal: withT(ac.signal, 5000), redirect: "manual" }); } catch (e) { if (aborted || e?.name === "AbortError") return 130; return fail(`local llm-mesh gateway is not running (${e?.message ?? e}); start it with \`h2a llm-mesh start\` and retry`); }
    if (ready.status >= 300 && ready.status < 400) return fail("local llm-mesh gateway redirected; start it with `h2a llm-mesh start` and retry");
    if (!ready.ok) return fail("local llm-mesh gateway is not running; start it with `h2a llm-mesh start` and retry");
    const hp = Number.parseInt(ready.headers.get("x-h2a-gateway-pid") ?? "", 10);
    if (!Number.isInteger(hp) || hp !== pid) return fail("local llm-mesh gateway is stale: PID mismatch; start it with `h2a llm-mesh start` and retry");
    const sid = randomUUID(); let ws = process.cwd(); try { ws = realpathSync(ws); } catch {}
    let mint; try { mint = await fn(`${baseUrl}/v1/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: sid, clientSessionId: sid, workspaceId: ws }), signal: withT(ac.signal, 5000), redirect: "manual" }); } catch (e) { if (aborted || e?.name === "AbortError") return 130; return fail("local llm-mesh gateway is not running; start it with `h2a llm-mesh start` and retry"); }
    if (mint.status >= 300 && mint.status < 400) return fail("local llm-mesh gateway redirected; start it with `h2a llm-mesh start` and retry");
    if (!mint.ok) return fail("local llm-mesh gateway refused session mint; start it with `h2a llm-mesh start` and retry");
    let ses; try { ses = await mint.json(); } catch { return fail("local llm-mesh gateway returned invalid session"); }
    if (!ses?.gatewayToken || typeof ses.gatewayToken !== "string") return fail("local llm-mesh gateway returned no gatewayToken; start it with `h2a llm-mesh start` and retry");
    token = ses.gatewayToken;
    let chosen = parsed.model ?? env.STP_MODEL?.trim() ?? defModel(env, home);
    if (!chosen) {
      let r; try { r = await fn(`${baseUrl}/v1/models`, { headers: { "x-api-key": token }, signal: withT(ac.signal, 5000), redirect: "manual" }); } catch (e) { if (aborted || e?.name === "AbortError") return 130; return fail("local llm-mesh gateway /v1/models failed; start it with `h2a llm-mesh start` and retry", token); }
      if (r.status >= 300 && r.status < 400) return fail("local llm-mesh gateway redirected; start it with `h2a llm-mesh start` and retry", token);
      if (!r.ok) return fail(`local llm-mesh gateway refused /v1/models (HTTP ${r.status})`, token);
      let b; try { b = await r.json(); } catch { return fail("local llm-mesh gateway returned invalid /v1/models", token); }
      const d = Array.isArray(b?.data) ? b.data : []; const first = d.find((m) => typeof m?.id === "string" && m.id.trim());
      if (!first) return fail("no models available from local llm-mesh gateway; enroll an account with `h2a llm-mesh start` and retry", token);
      chosen = first.id;
    }
    if (!chosen) return fail("stp: --model requires an id");
    const tty = deps.isTTY ?? (stdin.isTTY && process.stdout.isTTY); if (tty) error(redact(`model: ${chosen}`, token));
    let turn; try { turn = await fn(`${baseUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": token }, body: JSON.stringify({ model: chosen, max_tokens: 1024, stream: false, messages: [{ role: "user", content: text }] }), signal: withT(ac.signal, 60000), redirect: "manual" }); } catch (e) { if (aborted || e?.name === "AbortError") return 130; return fail("local llm-mesh gateway turn failed; start it with `h2a llm-mesh start` and retry", token); }
    if (aborted) return 130;
    if (turn.status >= 300 && turn.status < 400) return fail(`local llm-mesh gateway refused model "${chosen}": redirect not allowed`, token);
    if (!turn.ok) { let detail = `HTTP ${turn.status}`; try { const t = await turn.text(); let j; try { j = JSON.parse(t); } catch {} detail = j?.error?.message ?? j?.message ?? (t ? t.slice(0, 512) : detail); } catch {} return fail(`local llm-mesh gateway refused model "${chosen}": ${detail}`, token); }
    let data; try { data = await turn.json(); } catch { return fail("local llm-mesh gateway returned invalid turn", token); }
    if (!Array.isArray(data?.content)) return fail("local llm-mesh gateway returned incomplete turn", token);
    const texts = data.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text);
    if (!texts.length || texts.join("").trim() === "") return fail("local llm-mesh gateway returned incomplete turn", token);
    if (data.stop_reason === "max_tokens" || data.stop_reason === "tool_use") return fail("local llm-mesh gateway returned incomplete turn", token);
    if (aborted) return 130;
    log(texts.join("")); return 0;
  } catch (e) { if (aborted || e?.name === "AbortError") return 130; return fail(e?.message ?? String(e), token); }
  finally { if (sig) { process.removeListener("SIGINT", sig); process.removeListener("SIGTERM", sig); } }
}
