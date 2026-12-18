import { register } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync, realpathSync, lstatSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { join } from 'node:path'

const fixture = fileURLToPath(new URL('.', import.meta.url))
const entry = join(fixture, 'synthetic/dist/bin.js')
const preload = fileURLToPath(import.meta.url)
const statusTool = 'h2a_identity_status'
let installedTap

function check(ok, code = 'stdio_missing') {
  if (!ok) throw Error(code)
}

export function verifyGraph(manifest, pin) {
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  check(digest(manifest) === pin, 'image_drift')
  const paths = new Set()
  for (const line of manifest.trimEnd().split('\n')) {
    const match = /^([0-9a-f]{64})  ([a-zA-Z0-9./-]+)$/.exec(line)
    check(match && !match[2].includes('..') && !paths.has(match[2]), 'image_drift')
    const file = join(fixture, match[2])
    check(realpathSync(file) === file && lstatSync(file).isFile() &&
      digest(readFileSync(file)) === match[1], 'image_drift')
    paths.add(match[2])
  }
  for (const path of ['tap.mjs', 'bounded.mjs', 'oracle.mjs', 'resolve.mjs', 'server-tap.mjs',
    'synthetic/dist/bin.js', 'synthetic/dist/runtime/mcp/server.js',
    'synthetic/dist/runtime/mcp/stdio.js', 'synthetic/dist/worker.js']) {
    check(paths.has(path), 'image_drift')
  }
}

// Environment comparison is exact. The sibling's readiness proof confers
// no tool authority. Only the synthetic provider child has a session ID.
export function validateLaunch({ argv, execArgv, node, cwd, env }, expected) {
  const { base, role, sibling, roots, sessionId, nonce } = expected
  check(['S', 'R', 'R2'].includes(role) && cwd === join(base, role))
  check(same(roots, { HOME: base, TMPDIR: base }) && realpathSync(cwd) === cwd)
  check(typeof (sibling ? nonce : sessionId) === 'string' && (sibling ? nonce : sessionId).length > 0)
  check(node === expected.node && realpathSync(node) === node)
  check(same(execArgv, ['--import', preload]) && realpathSync(entry) === entry)
  check(same(argv, [node, entry, 'mcp-serve', '--host', 'muse', '--auto-open',
    '--root', join(base, 'store')]))
  const profile = sibling
    ? { H2A_MCP_READY_FILE: join(base, role + '.ready'), H2A_MCP_READY_NONCE: nonce }
    : { MUSE_SESSION_ID: sessionId }
  check(same({ ...env }, { ...roots, H2A_ROOT: join(base, 'store'), H2A_MCP_CENTRAL: '0',
    H2A_MESSAGE_BACKEND: 'local', ...profile }), 'binding_lost')
}

if (isMainThread && process.argv[1] === entry) {
  // An inherited, private parent channel is mandatory. No environment switch
  // can redirect this preload to a real bin or enable an external transport.
  check(process.connected && process.send && !('NODE_OPTIONS' in process.env))
  const config = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('monitor_lost')), 5000)
    process.once('message', message => { clearTimeout(timer); resolve(message) })
  })
  validateLaunch({ argv: process.argv, execArgv: process.execArgv, env: process.env,
    node: process.execPath, cwd: process.cwd() }, config)
  verifyGraph(readFileSync(join(fixture, 'SHA256SUMS'), 'utf8'), config.pin)
  process.execArgv.splice(0, 2)
  register('./resolve.mjs', import.meta.url)
  let finished = false
  let binding
  process.once('message', row => {
    const publicKey = createPublicKey({ key: Buffer.from(row.spki, 'base64'), type: 'spki', format: 'der' })
    binding = { ...row, role: config.role, caseName: 'pickup', root: process.env.H2A_ROOT,
      workspace: process.cwd(), birthTag: config.birthTag, runTag: config.runTag,
      keys: () => [{ publicKey, active: true }] }
    process.send('pinned')
  })
  installedTap = await createTap({
    sibling: config.sibling,
    get binding() { return binding },
    live: () => process.connected,
    emit(event) {
      if (event === 'signer_ready') finished = true
      process.send(event)
    },
    freeze(code) { if (!finished || code !== 'finished') process.exitCode = 71 },
    authorize: name => name === statusTool && !!binding && !config.sibling
  })
  process.once('disconnect', () => installedTap.close('finished'))
  installedTap.observe(process.stdin, process.stdout)
}

export function install(server, options) {
  check(installedTap)
  installedTap.install(server, options)
}

function compose(target, key, observe) {
  let existing = target[key]
  const callback = function (...args) {
    try { return existing && Reflect.apply(existing, this, args) }
    finally { observe(...args) }
  }
  Object.defineProperty(target, key, {
    configurable: true,
    get: () => callback,
    set: fn => { if (fn !== callback) existing = fn }
  })
}

function challenge(options, binding, response, activeKey, live) {
  const { runTag, caseName, role, birthTag, instance, sessionId, attemptId, pin, keys } = binding
  check([runTag, caseName, role, birthTag, instance, sessionId, attemptId].every(
    value => typeof value === 'string' && value.length > 0), 'signer_missing')
  const wanted = { state: 'identity_ready', signingAvailable: true, instance, sessionId, attemptId }
  const ctl = options.identity
  const signer = ctl?.signer()
  function current() {
    check(live() && ctl && options.identity === ctl && signer?.instance === instance &&
      ctl.signer() === signer && options.getSendContext() === signer &&
      same(ctl.status(), wanted), 'signer_missing')
    return activeKey(keys(), pin)
  }
  const publicKey = current()
  check(Object.entries(wanted).every(([key, value]) => value && response[key] === value) &&
    response.root === binding.root && response.workspaceRoot === binding.workspace, 'signer_missing')
  const bytes = Buffer.from(JSON.stringify(['h2a-m0/signer/v2', runTag, caseName, role,
    birthTag, instance, sessionId, attemptId, randomBytes(32).toString('hex')]))
  const signature = sign(null, bytes, signer.privateKeyPem)
  check(verify(null, bytes, publicKey, signature), 'signer_missing')
  current()
}

export async function createTap(policy) {
  const { decode, lines } = await import('./bounded.mjs')
  const { activeKey } = await import('./oracle.mjs')
  const ids = new Set()
  let options
  let pending
  let phase = 'new'
  let closed = false
  let proved = false
  const live = () => !closed && policy.live() === true
  function close(code = 'binding_lost') {
    if (!closed) {
      closed = true
      proved = false
      pending = undefined
      policy.freeze(code)
    }
  }
  function guard(fn) {
    try {
      check(live(), 'monitor_lost')
      return fn()
    } catch (err) {
      const reason = ['signer_missing', 'monitor_lost', 'poll_gap', 'unexpected_prompt',
        'binding_lost', 'tool_scope_unproved'].includes(err.message) ? err.message : 'stdio_missing'
      close(reason)
      throw Error(reason)
    }
  }
  function install(server, originalOptions) {
    guard(() => {
      check(!options && originalOptions && typeof server.callTool === 'function')
      options = originalOptions
      compose(server.notifications, 'onInboxPoll', (id, ids, failed) => {
        if (failed !== false) return close('poll_gap')
        if (live()) policy.emit('poll', id, ids)
      })
      compose(server.sessions, 'onRowRetired', id => {
        policy.emit('retired', id)
        if (!policy.sibling) close()
      })
      const original = server.callTool
      server.callTool = function (...args) {
        guard(() => {
          const [name, input] = args
          check(pending?.method === 'tools/call' && !pending.called &&
            same(pending.params, { name, arguments: input }), 'tool_scope_unproved')
          check(name === statusTool ? !proved && same(input, {}) :
            proved && ['h2a_send', 'h2a_inbox'].includes(name), 'tool_scope_unproved')
          check(policy.authorize(name, input, pending.id) === true, 'tool_scope_unproved')
          pending.called = true
        })
        try { return Reflect.apply(original, this, args) }
        catch (error) { close('tool_failed'); throw error }
      }
    })
  }

  const inbound = lines(frame => {
    check(options && !policy.sibling && frame.jsonrpc === '2.0' && !pending)
    const { method, id, params } = frame
    if (phase === 'initialized') {
      check(method === 'notifications/initialized' && !('id' in frame))
      phase = 'discover'
      policy.emit('initialized')
      return
    }
    check(method === ({ new: 'initialize', discover: 'tools/list', ready: 'tools/call' })[phase])
    check((Number.isSafeInteger(id) || (typeof id === 'string' && id.length > 0)) &&
      !ids.has(id) && ids.size < 8)
    ids.add(id)
    pending = { method, id, params }
  })

  // stdio emits one complete newline-terminated frame per write. Credit it
  // only in that write's callback, never when it is formatted or enqueued.
  function outbound(chunk) {
    const bytes = Buffer.from(chunk)
    check(bytes.at(-1) === 10 && bytes.indexOf(10) === bytes.length - 1)
    const frame = decode(bytes)
    check(frame.jsonrpc === '2.0' && !('error' in frame) && !policy.sibling)
    if (frame.method === 'notifications/h2a') {
      check(!('id' in frame) && !('result' in frame) && frame.params?.data)
      return () => policy.emit('notification', frame.params)
    }
    const req = pending
    check(req && !req.writing && frame.id === req.id && !('method' in frame) &&
      same(Object.keys(frame).sort(), ['id', 'jsonrpc', 'result']))
    req.writing = true
    const { result } = frame
    check(result && !result.isError && !result.error && !result.truncated && !result.recovery)
    return () => {
      check(req === pending)
      pending = undefined
      if (req.method === 'initialize') {
        check(result.protocolVersion && result.capabilities?.tools)
        phase = 'initialized'
      } else if (req.method === 'tools/list') {
        check(result.tools.some(t => t.name === statusTool))
        phase = 'ready'
        policy.emit('discovered')
      } else {
        check(req.called && result.content.length === 1 && result.content[0].type === 'text')
        const value = decode(result.content[0].text)
        check(!value.error && !value.truncated && !value.recovery)
        if (req.params.name === statusTool) {
          challenge(options, policy.binding, value, activeKey, live)
          proved = true
          policy.emit('signer_ready')
        } else {
          policy.written(req.params.name, value, req.id)
        }
      }
    }
  }

  function observe(input, output) {
    const emit = input.emit
    input.emit = function (event, ...args) {
      if (event === 'data') guard(() => inbound.push(args[0]))
      if (['end', 'error', 'close'].includes(event)) close()
      return Reflect.apply(emit, this, [event, ...args])
    }
    output.once('close', () => close())
    output.once('error', () => close())
    const write = output.write
    output.write = function (...args) {
      const credit = guard(() => outbound(args[0]))
      const callback = args.at(-1)
      guard(() => check(typeof callback === 'function'))
      let done = false
      args[args.length - 1] = function (...result) {
        if (done) return close('write_failed')
        done = true
        try {
          if (result[0]) close('write_failed')
          else guard(credit)
        } catch { close('write_failed') }
        finally { Reflect.apply(callback, this, result) }
      }
      try { return Reflect.apply(write, this, args) }
      catch (error) { close('write_failed'); throw error }
    }
  }
  return { install, observe, close, proved: () => proved && live() }
}
