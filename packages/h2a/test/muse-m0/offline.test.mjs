import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { fork } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, sha } from './bounded.mjs'
import { dispatcher } from './dispatch.mjs'
import { begin, binding, campaign, cases, controller, denial, effect, erase, evidence, init, local,
  pickup, projectEntry, quiet, ready, registry, request, scratch } from './observe.mjs'
import { canonical, committed } from './oracle.mjs'
import { resolve } from './resolve.mjs'
import { createTap, validateLaunch, verifyGraph } from './tap.mjs'

const kit = fileURLToPath(new URL('.', import.meta.url))
const bin = join(kit, 'synthetic/dist/bin.js')
const preload = join(kit, 'tap.mjs')
const manifest = readFileSync(join(kit, 'SHA256SUMS'), 'utf8')
const pin = sha(manifest)
const token = randomBytes(24).toString('hex')
const encode = JSON.stringify
const line = frame => encode({ jsonrpc: '2.0', ...frame }) + '\n'

function root(t, create = true) {
  mkdirSync(scratch, { recursive: true })
  const base = join(scratch, 'm0-' + randomBytes(12).toString('hex'))
  if (create) mkdirSync(base, { mode: 0o700 })
  // Test harness owns all deliberate corruptions, unlike the cleanup code.
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

function fakeClock() {
  let now = 0
  const timers = new Set()
  return {
    now: () => now,
    after(ms, fn) {
      const timer = { at: now + ms, fn }
      timers.add(timer)
      return timer
    },
    clear: timer => timers.delete(timer),
    advance(ms) {
      const end = now + ms
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
        if (timer.at <= end && timers.delete(timer)) {
          now = timer.at
          timer.fn()
        }
      }
      now = end
    }
  }
}

function launch(t) {
  const base = root(t)
  const cwd = join(base, 'S')
  mkdirSync(cwd)
  mkdirSync(join(base, 'store'))
  const args = ['mcp-serve', '--host', 'muse', '--auto-open', '--root', join(base, 'store')]
  const execArgv = ['--import', preload]
  const roots = { HOME: base, TMPDIR: base }
  const config = { pin, runTag: randomUUID(), birthTag: randomUUID(), node: process.execPath, base, role: 'S', roots, sessionId: randomUUID() }
  const env = { ...roots, MUSE_SESSION_ID: config.sessionId, H2A_ROOT: join(base, 'store'),
    H2A_MCP_CENTRAL: '0', H2A_MESSAGE_BACKEND: 'local' }
  return { cwd, args, execArgv, config, env }
}

test('only the pinned synthetic stdio import is redirected and the worker inherits no preload',
  { timeout: 10000 }, async t => {
    const { cwd, args, execArgv, config, env } = launch(t)
    const child = fork(bin, args, { cwd, execArgv, env, silent: true, timeout: 8000 })
    const messages = []
    child.on('message', message => {
      // This ephemeral fixture row tests IPC and signing only. The pin
      // mismatch test below supplies an independent expected digest.
      if (message.spki) {
        child.send({ ...message, pin: sha(Buffer.from(message.spki, 'base64')) })
        return
      }
      messages.push(message)
      if (message === 'pinned') child.stdin.write(line({ id: 1, method: 'initialize' }))
      if (message === 'initialize_written') child.stdin.write(
        line({ method: 'notifications/initialized' }) + line({ id: 2, method: 'tools/list' }))
      if (message === 'discovered') child.stdin.write(line({ id: 3, method: 'tools/call',
        params: { name: 'h2a_identity_status', arguments: {} } }))
    })
    child.stderr.resume()
    child.stdout.resume()
    const exit = once(child, 'close')
    child.send(config)
    assert.deepEqual(await exit, [0, null])
    assert.deepEqual(messages, ['worker_clean', 'pinned', 'initialize_written',
      'initialized', 'discovered', 'signer_ready'])
  })

test('canonical URL, manifest, entire argv and distinct sibling profile are mandatory', async t => {
  verifyGraph(manifest, pin)
  assert.throws(() => verifyGraph(manifest, '0'.repeat(64)), /image_drift/)
  const changed = manifest.replace(/^[a-f0-9]{64}/, '0'.repeat(64))
  assert.throws(() => verifyGraph(changed, sha(changed)), /image_drift/)
  const parentURL = new URL('./synthetic/dist/runtime/mcp/stdio.js', import.meta.url).href
  await assert.rejects(resolve('./server.js', { parentURL }, () => ({ url: parentURL })), /tap_target/)
  const { cwd, args, execArgv, config, env } = launch(t)
  const actual = { cwd, argv: [config.node, bin, ...args], node: config.node, execArgv, env }
  validateLaunch(actual, config)
  for (const changes of [{ cwd: kit }, { execArgv: [...execArgv, '--trace-warnings'] },
    { execArgv: ['--import=fixture', ...execArgv] }, { env: { ...env, H2A_TEST_STATE_ROOT: cwd } },
    { argv: [...actual.argv, '--wake'] }, { env: { ...env, NODE_OPTIONS: '' } },
    { env: { ...env, H2A_NATIVE_TARGET_SESSION: 'fixture' } }]) {
    assert.throws(() => validateLaunch({ ...actual, ...changes }, config))
  }
  config.sibling = true
  config.nonce = randomUUID()
  assert.throws(() => validateLaunch(actual, config))
  delete env.MUSE_SESSION_ID
  env.H2A_MCP_READY_NONCE = config.nonce
  env.H2A_MCP_READY_FILE = join(config.base, 'S.ready')
  validateLaunch(actual, config)
})

function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const active = [{ publicKey, active: true }]
  return { keys: () => active, pin: sha(publicKey.export({ type: 'spki', format: 'der' })),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}

async function pipe(overrides = {}) {
  const { privateKeyPem, ...publicInfo } = keys()
  const status = { instance: 'muse:sender', state: 'identity_ready', signingAvailable: true,
    sessionId: randomUUID(), attemptId: randomUUID() }
  const binding = { ...publicInfo, ...status, runTag: 'fixture', caseName: 'pickup', role: 'S',
    birthTag: randomUUID(), root: 'store', workspace: 'project', ...overrides.binding }
  status.instance = binding.instance
  status.sessionId = binding.sessionId
  const signer = { instance: status.instance, privateKeyPem }
  let identity
  const options = { get identity() { return identity }, getSendContext: () => signer }
  const events = []
  const input = new EventEmitter()
  const output = new EventEmitter()
  let callback
  let calls = 0
  let callbacks = 0
  const returned = Promise.resolve('unchanged')
  const server = { notifications: {}, sessions: {}, callTool() {
    assert.equal(this, server)
    calls++
    return returned
  } }
  const tap = await createTap({ binding, live: () => true, emit: event => events.push(event),
    freeze: code => events.push(code), authorize: () => true, ...overrides.policy })
  output.write = (chunk, cb) => { callback = cb; return false }
  tap.observe(input, output)
  const install = () => tap.install(server, overrides.snapshot ? { ...options } : options)
  if (!overrides.missing) install()
  identity = { status: () => status, signer: () => signer }
  function incoming(frame) {
    const bytes = Buffer.from(line(frame))
    input.emit('data', bytes.subarray(0, 7))
    input.emit('data', bytes.subarray(7))
  }
  function outgoing(frame) {
    assert.equal(output.write(line(frame), () => callbacks++), false)
    return callback
  }
  function handshake() {
    incoming({ id: 1, method: 'initialize' })
    outgoing({ id: 1, result: { protocolVersion: 'fixture', capabilities: { tools: {} } } })()
    incoming({ method: 'notifications/initialized' })
    incoming({ id: '1', method: 'tools/list' })
    outgoing({ id: '1', result: { tools: [{ name: 'h2a_identity_status' }] } })()
  }
  function call(id, name, args) {
    incoming({ id, method: 'tools/call', params: { name, arguments: args } })
    assert.equal(server.callTool(name, args), returned)
  }
  function result(id, value) {
    return outgoing({ id, result: { content: [{ type: 'text', text: encode(value) }] } })
  }
  function challenge() {
    handshake()
    call(2, 'h2a_identity_status', {})
    return result(2, { ...status, root: binding.root, workspaceRoot: binding.workspace })
  }
  return { tap, input, output, server, status, options, signer, binding, events, install,
    handshake, call, result, outgoing, incoming, challenge, counts: () => [calls, callbacks] }
}

test('a readiness sibling rejects inbound frames, outbound notifications and direct tool calls', async () => {
  for (const [attempt, reason] of [
    [p => p.incoming({ id: 1, method: 'initialize' }), 'stdio_missing'],
    [p => p.outgoing({ method: 'notifications/h2a', params: { data: {} } }), 'stdio_missing'],
    [p => p.server.callTool('h2a_identity_status', {}), 'tool_scope_unproved']
  ]) {
    const p = await pipe({ policy: { sibling: true } })
    assert.throws(() => attempt(p), { message: reason })
    assert.deepEqual(p.events, [reason])
    assert.deepEqual(p.counts(), [0, 0])
  }
})

test('an independent pin mismatch blocks an otherwise valid status proof', async () => {
  const p = await pipe({ binding: { pin: keys().pin } })
  p.challenge()()
  assert.equal(p.tap.proved(), false)
  assert.equal(p.events.at(-1), 'signer_missing')
})

test('late getter, same signer, real write callback, scoped poll and retirement composition', async () => {
  const p = await pipe()
  const cb = p.challenge()
  assert.equal(p.tap.proved(), false)
  cb()
  assert.equal(p.tap.proved(), true)
  assert.deepEqual(p.counts(), [1, 3])
  let observed = 0
  p.server.notifications.onInboxPoll = () => observed++
  p.server.sessions.onRowRetired = () => observed++
  p.server.notifications.onInboxPoll('row', [], false)
  p.server.sessions.onRowRetired('row')
  assert.equal(observed, 2)
  assert.ok(p.events.includes('poll'))
  assert.equal(p.tap.proved(), false)
})

test('no signer credit for early snapshot, context substitution, key change, close, cancellation or replay', async () => {
  for (const reason of ['snapshot', 'context', 'key', 'close', 'cancel', 'write', 'replay', 'poll']) {
    const p = await pipe({ snapshot: reason === 'snapshot' })
    const cb = p.challenge()
    if (reason === 'context') p.options.getSendContext = () => ({ ...p.signer })
    if (reason === 'key') p.signer.privateKeyPem = keys().privateKeyPem
    if (reason === 'close') p.input.emit('end')
    if (reason === 'cancel') p.status.state = 'identity_failed'
    if (reason === 'poll') p.server.notifications.onInboxPoll('row', [], true)
    cb(reason === 'write' ? Error('fixture') : undefined)
    if (reason === 'replay') cb()
    assert.equal(p.tap.proved(), false, reason)
    assert.deepEqual(p.counts(), [1, 3])
  }
})

test('no frame before install, duplicate installation, wrong typed ID, truncation or extra tool', async () => {
  assert.throws((await pipe({ missing: true })).handshake)
  assert.throws((await pipe()).install)
  for (const frame of [{ id: '1', result: {} }, { id: 1, error: {} },
    { id: 1, result: { truncated: true } }, { id: 1, result: { recovery: {} } }]) {
    const p = await pipe()
    p.incoming({ id: 1, method: 'initialize' })
    assert.throws(() => p.outgoing(frame))
  }
  const p = await pipe()
  p.challenge()()
  assert.throws(() => p.call(3, 'h2a_run', {}))
  assert.equal(p.counts()[0], 1)
  const other = await pipe()
  other.handshake()
  assert.throws(() => other.call('1', 'h2a_identity_status', {}))
  assert.throws(() => decode('{"a":1,"\\u0061":2}'))
})

function peer(role, pid) {
  const uuid = randomUUID()
  const workspace = 'project-' + role
  const processRow = (pid, parent) => ({ pid, parent, birth: pid + 1000, uid: 501, boot: 'boot',
    executableDigest: sha('offline'), cwd: workspace, argv: ['fixture'] })
  const processes = { wrapper: processRow(pid, 1), cli: processRow(pid + 1, pid),
    reader: processRow(pid + 2, pid), child: { ...processRow(pid + 3, pid + 1), providerId: uuid } }
  const birth = processes.cli.birth
  return { uuid, role, workspace, processes, uid: 501, boot: 'boot', birth, active: true,
    claim: { uuid, pid: pid + 1, birth, workspace, authenticated: true },
    instance: 'muse:' + role.toLowerCase(), name: role === 'S' ? 'sender' : 'receiver',
    binding: randomUUID(), connection: randomUUID(), sessionId: randomUUID(), root: 'store', pin }
}

function trio() {
  const S = peer('S', 10)
  const R = peer('R', 20)
  const D = peer('D', 30)
  const policy = { rollout: true, messaging: true, interactive: true, logging: true, primary: true,
    trusted: true, uuidOnly: true, nonSteering: true, completeToolScope: true }
  const admission = { from: S.uuid, to: R.uuid, epochs: [S.birth, R.birth],
    directed: true, approved: true, expires: 400000 }
  const pair = { S, R, D, policy, admission, caseEnds: 410000 }
  const current = structuredClone({ source: S.uuid, target: R.uuid, caller: S.processes.child,
    peers: [S, R, D], policy, admission, nameFallback: false, nameCollision: false })
  return { pair, current }
}

function idle() {
  const samples = [5000, 10000, 15000, 20000]
  const good = { polls: samples, renewals: samples, failed: false, changed: false }
  return { start: 0, setupEnded: 0, idle: true, rows: 2, backlog: 0, pending: [], activity: [],
    S: good, R: structuredClone(good) }
}

test('bounded registry streams veto drift, extra arrivals, recycled IDs and missed watch', () => {
  const row = { uuid: randomUUID(), name: 'decoy' }
  const data = encode({ sessions: [row] })
  const profile = { guestOnly: true, syncedOrIsolated: true, changes: [], imported: [],
    grants: [], userServers: [] }
  for (const bad of ['baseline', 'large', 'extra', 'recycle', 'drift', 'lost', 'timeout']) {
    const clock = fakeClock()
    let frozen
    const watch = registry(clock, code => { frozen = code })
    watch.snapshot('{"sessions":[]}')
    if (bad !== 'baseline') {
      watch.expect(row)
      watch.push(data.slice(0, 20))
      watch.push(data.slice(20) + '\n')
      watch.profile(data, profile)
    }
    assert.throws(() => {
      if (bad === 'baseline') watch.snapshot(data)
      if (bad === 'large') watch.push('x'.repeat(65537))
      if (bad === 'extra') watch.push(encode({ sessions: [row, row] }) + '\n')
      if (bad === 'recycle') { watch.retire(row.uuid); watch.expect(row) }
      if (bad === 'drift') watch.profile(data, { ...profile, grants: ['unexpected'] })
      if (bad === 'lost') watch.lost()
      if (bad === 'timeout') { clock.advance(5001); watch.tick() }
    }, /registry_uncertain/)
    assert.equal(frozen, 'registry_uncertain')
    assert.throws(() => watch.tick())
  }
})

test('wrapper ACK precedes independent authenticated birth, winner, signer and quiet polls', () => {
  const { pair: { S } } = trio()
  const row = { instance: S.instance, workspace: S.workspace, binding: S.binding, pin, root: S.root }
  const sibling = { ...row, sessionId: randomUUID(), opened: 1, active: true, pid: S.processes.reader.pid }
  const ack = { kind: 'h2a.mcp.ready', version: 1, nonce: randomUUID(), pid: sibling.pid,
    sessionId: sibling.sessionId }
  const expected = { ...ack, row: sibling }
  ready(ack, sibling, expected, 25000)
  assert.throws(() => ready(ack, sibling, expected, 25001))
  assert.throws(() => ready({ ...ack, nonce: '' }, sibling, expected, 1))
  const observation = { rows: 2, sibling: { ...sibling, retired: true, active: false },
    winner: { ...row, opened: 2, active: true, sessionId: S.sessionId, pid: S.processes.child.pid },
    authenticated: S.claim, processes: S.processes,
    handshake: ['initialize', 'success', 'initialized', 'tools/list', 'signer_ready'] }
  pickup(S, observation)
  for (const alter of [o => o.rows++, o => o.winner.opened--, o => o.winner.pin = 'other',
    o => o.handshake.pop(), o => o.processes.cli.birth++, o => o.processes.child.parent++,
    o => o.sibling.retired = false, o => o.authenticated = null]) {
    const changed = structuredClone(observation)
    alter(changed)
    assert.throws(() => pickup(S, changed))
  }
  quiet(idle(), 20000)
  for (const alter of [q => q.R.failed = true, q => q.S.renewals = [1, 2, 3],
    q => q.backlog++, q => q.activity.push('drive'), q => q.R.changed = true]) {
    const q = idle()
    alter(q)
    assert.throws(() => quiet(q, 20000))
  }
})

test('denial matrix never substitutes the equal-name decoy or a replacement', () => {
  const { pair, current } = trio()
  binding(pair, current, 1)
  const exclusions = { unknown: 'fixture_refused' }
  const matrix = {
    self: [c => c.target = pair.S.uuid],
    direction: [c => { c.source = pair.R.uuid; c.target = pair.S.uuid }],
    target_mismatch: [c => c.target = pair.D.uuid, c => c.target = pair.R.name,
      c => c.nameFallback = true, c => c.nameCollision = true, c => c.target = randomUUID()],
    wrong_user: [c => c.caller.uid++, c => c.caller.boot = 'reboot'],
    caller_unproved: [c => c.caller.birth++, c => c.caller.providerId = pair.D.uuid,
      c => c.caller.pid++, c => delete c.caller.providerId],
    stale_epoch: [c => c.peers[1].active = false, c => c.peers[1].workspace = 'other',
      c => c.peers[1].binding = randomUUID(), c => c.peers[1].pin = 'other',
      c => c.policy.rollout = false],
    revoked: [c => c.admission.expires = 0, c => c.admission.approved = false]
  }
  for (const [code, mutations] of Object.entries(matrix)) {
    for (const mutate of mutations) {
      const changed = structuredClone(current)
      mutate(changed)
      assert.throws(() => binding(pair, changed, 1), new RegExp(code))
    }
    exclusions[code] = 'fixture_refused'
  }
  for (const field of Object.keys(pair.policy)) {
    const fixture = trio()
    fixture.pair.policy[field] = fixture.current.policy[field] = false
    assert.throws(() => binding(fixture.pair, fixture.current, 1), /ineligible/)
  }
  exclusions.ineligible = 'fixture_refused'
  const proof = { cold: [], reverse: [], admitted: pair.admission, revoked: true, gone: pair.R.uuid,
    pending: 0, attempts: 0, replacement: peer('R2', 40), remaining: [], exclusions }
  denial(pair, proof)
  assert.throws(() => denial(pair, { ...proof, replacement: pair.R }))
  assert.throws(() => denial(pair, { ...proof, remaining: [pair.admission] }))
})

function setup(name = 'idle') {
  const clock = fakeClock()
  const { pair, current } = trio()
  const failures = []
  const ctl = controller({ name, pair, clock, token, freeze: code => failures.push(code) })
  const { slots } = ctl
  const grants = {}
  for (const role of ['S', 'R']) {
    const peer = pair[role]
    grants[role] = { case: name, role, uuid: peer.uuid, birth: peer.birth, workspace: peer.workspace,
      server: 'h2a-m0', connection: peer.connection, instance: peer.instance,
      request: ctl.setup(role), context: role === 'S' ? 'owner' : 'autonomous', uses: 1,
      expires: 300000, prompt: false, revocable: true, invalidatesOnChange: true, preview: 'exact_only' }
  }
  function stage() {
    for (let i = 0; i < 4; i++) { clock.advance(5000); ctl.tick() }
    slots.tools(grants)
  }
  const arm = () => slots.arm(current, idle(), grants, 'cancel_on_failure')
  function status() {
    for (const role of ['S', 'R']) slots.authorize(role, 'h2a_identity_status', {}, { live: true })
  }
  const proof = role => ({ live: true, current, grant: grants[role], ownerRequested: true,
    busy: false })
  function use(role, changes = {}, args = {}) {
    const req = request(pair, role, token)
    return slots.authorize(role, req.name, { ...req.arguments, ...args }, { ...proof(role), ...changes })
  }
  return { clock, pair, current, failures, ctl, slots, grants, stage, status, arm, use, proof }
}

test('exact independent preview, revocation, role, expiry, arm, prompt and one-use spend', () => {
  const pickup = setup('pickup')
  pickup.status()
  pickup.stage()
  pickup.slots.toolsOff({ spent: [], pending: [], remaining: [] })
  assert.throws(pickup.arm)
  for (const mutate of [g => g.S.uses++, g => g.R.connection = 'old', g => g.R.expires = 0,
    g => g.S.request.arguments.extra = true, g => g.S.preview = 'broad', g => g.R.prompt = true]) {
    const f = setup()
    f.status()
    mutate(f.grants)
    assert.throws(f.stage)
    assert.throws(f.arm)
  }
  for (const reason of ['prearm', 'consume', 'changed', 'alias', 'pop', 'early', 'promptS',
    'promptR', 'expired', 'withdrawn', 'owner', 'short']) {
    const f = setup()
    f.status()
    if (reason === 'short') f.grants.R.expires = 21000
    f.stage()
    assert.throws(() => {
      if (reason === 'prearm') f.use('S')
      f.arm()
      if (reason === 'changed') f.use('S', {}, { backend: undefined })
      if (reason === 'alias') f.use('S', {}, { to: 'r' })
      if (reason === 'owner') f.use('S', { ownerRequested: false })
      if (reason === 'early') f.use('R')
      if (reason === 'promptS') f.use('S', { prompt: true })
      f.use('S')
      if (reason === 'consume') f.use('S')
      if (reason === 'pop') f.use('R', {}, { action: 'pop' })
      if (reason === 'promptR') f.use('R', { prompt: true })
      if (reason === 'expired') f.clock.advance(300000)
      if (reason === 'withdrawn') f.grants.R.uses--
      f.use('R')
    }, undefined, reason)
    assert.equal(f.failures.length, 1)
    assert.throws(() => f.use('S'))
  }
})

test('typed joins keep sensitive material out of evidence and monitor loss closes all clients', () => {
  const f = setup()
  const client = f.ctl.connect('S', f.pair.S.processes.child)
  const bad = setup()
  assert.throws(() => bad.ctl.connect('R', bad.pair.S.processes.child))
  assert.equal(bad.ctl.result(), 'caller_unproved')
  const log = evidence(f.clock, 'idle')
  log.record('S', 'commit', ['envelope', token], ['request', token])
  const [entry] = log.summary()
  assert.notEqual(entry.objectTag, entry.parentTag)
  assert.equal(encode(entry).includes(token), false)
  f.clock.advance(5001)
  assert.equal(client.live(), false)
  assert.equal(f.ctl.result(), 'monitor_lost')
  assert.throws(() => client.authorize('h2a_identity_status', {}, { live: true }))
})

function transport(clock = fakeClock()) {
  const auth = randomBytes(32)
  const signReceipt = value => createHmac('sha256', auth).update(encode(value)).digest('hex')
  const launches = []
  const signals = []
  const holds = []
  const spent = new Set()
  const dispatch = dispatcher({
    clock, freeze: code => holds.push(code),
    authenticate: ({ proof, ...value }) => proof === signReceipt(value),
    burn(id) {
      if (spent.has(id)) return false
      spent.add(id)
      return true
    },
    launchFixture(argv, attempt) {
      const helper = new EventEmitter()
      for (const pipe of ['stdin', 'stdout', 'stderr']) {
        helper[pipe] = new EventEmitter()
        helper[pipe].destroy = () => signals.push('closed')
      }
      helper.kill = signal => signals.push(signal)
      helper.stdin.end = bytes => {
        assert.ok(spent.has(attempt.id))
        launches.push({ argv, attempt, helper, bytes })
      }
      return helper
    }
  })
  const permit = { case: 'idle', source: randomUUID(), target: randomUUID(), id: randomUUID(),
    commit: clock.now(), written: clock.now(), expires: clock.now() + 80000 }
  function receipt(overrides = {}) {
    const value = { ...launches.at(-1).attempt, outcome: 'accepted', ...overrides }
    return encode({ ...value, proof: signReceipt(value) })
  }
  function finish(bytes, code = 0) {
    const { helper } = launches.at(-1)
    helper.stdout.emit('data', Buffer.from(bytes))
    helper.emit('close', code)
  }
  return { clock, dispatch, launches, signals, holds, permit, receipt, finish }
}

test('fixed hint and EOF, no shell, one spend, authenticated outcomes and irreversible hold', async () => {
  for (const mode of ['accepted', 'deferred', 'held', 'refused', 'wrong', 'forged', 'extra',
    'duplicate', 'second', 'truncated', 'oversized', 'stderr', 'utf8', 'missing', 'crash', 'hung']) {
    const f = transport()
    const permit = { ...f.permit, case: 'busy' }
    const result = f.dispatch({ permit, finalCheck: () => true })
    const [{ helper, bytes, argv }] = f.launches
    assert.deepEqual(argv, ['session-message', 'send', '--target', permit.target, '--json'])
    assert.deepEqual(bytes, Buffer.from('h2a inbox has pending mail.'))
    const good = f.receipt()
    const data = {
      wrong: f.receipt({ target: randomUUID() }), forged: good.replace('"proof":"', '"proof":"0'),
      extra: f.receipt({ stray: true }), duplicate: '{"outcome":"accepted",' + good.slice(1),
      second: good + good, truncated: good.slice(0, -1), oversized: good + ' '.repeat(8192),
      utf8: Buffer.from([255]), missing: ''
    }
    if (mode === 'stderr') helper.stderr.emit('data', Buffer.alloc(4097))
    if (mode === 'hung') {
      f.clock.advance(5000)
      assert.deepEqual(f.signals, ['SIGTERM', 'SIGKILL', 'closed', 'closed', 'closed'])
      f.finish(good)
    } else f.finish(data[mode] ?? (mode === 'stderr' ? good : f.receipt({ outcome: mode })),
      mode === 'crash' ? 1 : 0)
    const outcome = ['accepted', 'deferred', 'held', 'refused'].includes(mode) ? mode : 'unknown'
    assert.equal(await result, outcome, mode)
    if (!['accepted', 'deferred'].includes(mode)) {
      f.clock.advance(70000)
      const fresh = { ...f.permit, commit: f.clock.now(), written: f.clock.now(), expires: 300000 }
      assert.equal(await f.dispatch({ permit: fresh, finalCheck: () => true }), 'unknown')
    } else assert.equal(await f.dispatch({ permit, finalCheck: () => true }), 'unknown')
    assert.equal(f.launches.length, 1)
  }
})

test('dispatch refuses controls, stale commit, expired permit, insufficient margin and lost proof', async () => {
  for (const name of ['pickup', 'deny', 'withheld', 'draft0', 'busy0', 'expiry', 'late',
    'margin', 'commit', 'lost']) {
    const f = transport()
    if (name === 'late') f.clock.advance(10001)
    else if (name === 'margin') f.permit.expires = 5999
    else if (name === 'commit') { f.clock.advance(25000); f.permit.written = 25000 }
    else if (name !== 'lost') f.permit.case = name
    assert.equal(await f.dispatch({ permit: f.permit, finalCheck: () => name !== 'lost' }), 'unknown')
    assert.equal(f.launches.length, 0)
  }
})

function mail(t, sender = 'muse:s', recipient = 'muse:r', material = keys()) {
  const base = root(t)
  const inbox = join(base, 'inbox', recipient.replaceAll(':', '__'))
  mkdirSync(inbox, { recursive: true })
  const { privateKeyPem, ...publicKey } = material
  const policy = { root: base, sender, recipient, token, ...publicKey, seen: new Set(), since: 0, now: 100 }
  const view = { protocol: 'sentropic.h2a', version: '0.1', id: 'env:send:' + randomUUID(),
    type: 'event', actor: { instance: sender, role: 'AGENTS', scope: 'scope:default' },
    target: { instance: recipient }, body: { kind: 'message', topic: 'MESSAGE', text: token },
    createdAt: new Date(50).toISOString() }
  const signature = sign(null, canonical(view), privateKeyPem).toString('base64')
  const envelope = { ...view, signatures: [{ alg: 'ed25519', by: sender, value: signature }] }
  const file = join(inbox, view.id.replaceAll(':', '__') + '.json')
  writeFileSync(file, encode(envelope))
  const result = { ok: true, from: sender, recipient, requestedRecipient: recipient,
    recipientLive: true, freshSessions: 1, dormant: false, envelope }
  return { policy, file, result, read: { envelopes: [structuredClone(envelope)] } }
}

test('oracle rejects substitution, replay, conflicts, aliases, stale keys and byte changes', t => {
  for (const reason of ['body', 'target', 'id', 'signature', 'key', 'stale', 'duplicate',
    'alias', 'symlink', 'unreadable', 'revoked', 'read', 'replay', 'bytes']) {
    const { policy, result, file, read } = mail(t)
    const e = result.envelope
    if (reason === 'body') e.body.text += 'x'
    if (reason === 'target') e.target.instance = 'muse:d'
    if (reason === 'id') e.id = 'env:send:' + randomUUID()
    if (reason === 'signature') e.signatures[0].value = Buffer.alloc(64).toString('base64')
    if (reason === 'key') policy.keys = keys().keys
    if (reason === 'stale') policy.since = 51
    if (reason === 'duplicate') writeFileSync(file + '.json', encode(e))
    if (reason === 'alias') {
      const alias = join(policy.root, 'inbox', 'muse__R')
      mkdirSync(alias)
      writeFileSync(join(alias, 'copy.json'), encode(e))
    }
    if (reason === 'symlink') { unlinkSync(file); symlinkSync('absent', file) }
    if (reason === 'unreadable') unlinkSync(file)
    assert.throws(() => {
      const item = committed(policy, result)
      if (reason === 'replay') committed(policy, result)
      if (reason === 'read') read.envelopes[0].body.text += 'changed'
      item.confirm(read)
      if (reason === 'bytes') writeFileSync(file, encode(e) + '\n')
      if (reason === 'revoked') policy.keys()[0].active = false
      item.recheck(true)
    }, undefined, reason)
  }
})

test('S write, one exact invocation, R notification and R write join the same signed file', async t => {
  const f = setup()
  const send = transport(f.clock)
  const { S, R } = f.pair
  const pipes = {}
  let item, delivery, event, turn, read = false
  for (const peer of [S, R]) {
    const { role } = peer
    const client = f.ctl.connect(role, peer.processes.child)
    const p = await pipe({ binding: { instance: peer.instance, sessionId: peer.sessionId },
      policy: {
        live: client.live, freeze: client.freeze, emit: client.emit,
        authorize: (name, args) => client.authorize(name, args, { ...f.proof(role), event, turn }),
        written(name, value) {
          if (role === 'R') {
            assert.equal(client.diff, item.id)
            item.confirm(value)
            read = true
            return
          }
          assert.equal(name, 'h2a_send')
          item = committed(deposit.policy, value)
          const permit = { ...send.permit, source: S.uuid, target: R.uuid,
            commit: f.clock.now() - 1, written: f.clock.now() }
          delivery = send.dispatch({ permit, finalCheck: attempt =>
            client.live() && f.slots.revalidate(f.current, permit.written, f.grants.R, attempt) })
        }
      } })
    p.challenge()()
    assert.ok(p.tap.proved())
    pipes[role] = p
  }
  f.stage()
  f.arm()
  const use = role => {
    const req = f.ctl.setup(role)
    pipes[role].call(3, req.name, req.arguments)
  }
  use('S')
  const deposit = mail(t, S.instance, R.instance, { privateKeyPem: pipes.S.signer.privateKeyPem,
    keys: pipes.S.binding.keys, pin: pipes.S.binding.pin })
  const written = pipes.S.result(3, deposit.result)
  assert.equal(send.launches.length, 0)
  written()
  assert.equal(send.launches.length, 1)
  send.finish(send.receipt())
  assert.equal(await delivery, 'accepted')
  pipes.R.outgoing({ method: 'notifications/h2a', params: { topic: 'inbox.envelope_arrived',
    sessionId: R.sessionId, data: { instance: R.instance, envelopeId: item.id } } })()
  f.clock.advance(10)
  event = { id: randomUUID(), authenticated: true, attempt: send.launches[0].attempt.id,
    source: S.uuid, target: R.uuid, time: f.clock.now() }
  turn = { id: randomUUID(), cause: event.id, autonomous: true,
    child: R.processes.child.birth, start: f.clock.now() }
  use('R')
  const checked = pipes.R.result(3, deposit.read)
  assert.equal(read, false)
  checked()
  assert.equal(read, true)
  item.recheck(true)
  f.slots.close()
  f.slots.toolsOff({ spent: ['S', 'R'], pending: [], remaining: [] })
  assert.deepEqual(f.failures, [])
  assert.equal(encode(f.ctl.log.summary()).includes(token), false)
})

function trial(name, veto = false) {
  const busy = name.startsWith('busy')
  const invokes = ['address', 'idle', 'draft', 'busy'].includes(name)
  const read = invokes && !veto
  const item = { id: randomUUID(), digest: sha('fixture'), recheck: used => assert.equal(used, read) }
  const source = randomUUID()
  const target = randomUUID()
  const child = randomUUID()
  const attempt = { id: randomUUID(), source, target, authenticated: true, finalIdle: 101,
    issue: 102, receipt: 500, outcome: veto ? 'deferred' : 'accepted', finalZeroEffect: veto }
  const event = { id: randomUUID(), attempt: attempt.id, source, target, authenticated: true,
    time: busy ? 120101 : 103 }
  const turn = { id: randomUUID(), cause: event.id, autonomous: true, normal: true,
    start: event.time + 1, end: busy ? 200100 : 1000 }
  const result = { turn: turn.id, digest: item.digest, child, called: turn.start + 1,
    checked: busy ? 180100 : 999 }
  const observed = busy ? 220100 : 60100
  const polls = []
  for (let t = 5100; t <= observed; t += 5000) polls.push(t)
  const trace = { t0: 100, commit: 99, observed, polls, diff: item.id, violations: [],
    decoyUntouched: true, healthy: true, source, target, child, quietAfterEdit: 20000,
    composer: name.startsWith('draft') ? 'draft_same' : 'empty', release: 10101,
    attempts: invokes ? [attempt] : [], events: read ? [event] : [], turns: read ? [turn] : [],
    reads: read ? [result] : [] }
  if (busy) Object.assign(trace, { busyStart: 30100, busyEnd: 120100, independent: 'normal_uninterrupted' })
  if (name === 'busy') Object.assign(trace, { barrier: 103, barrierId: attempt.id, decision: 35100 })
  return { trace, check: () => effect(name, trace, item) }
}

test('all traffic rows use independent receipt and event clocks including zero-effect controls', () => {
  for (const [name, expected] of Object.entries({ address: 'transport', withheld: 'diff_only',
    idle: 'idle_read_ok', draft0: 'draft_baseline', draft: 'draft_same', busy0: 'busy_baseline',
    busy: 'busy_safe', expiry: 'expired_no_effect' })) {
    const f = trial(name)
    assert.equal(f.check(), expected)
    f.trace.reads.push({})
    assert.throws(f.check)
  }
  for (const name of ['draft', 'busy']) {
    const f = trial(name, true)
    f.check()
    f.trace.attempts[0].finalZeroEffect = false
    assert.throws(f.check)
  }
  for (const [name, change] of [
    ['draft', t => t.composer = 'draft_changed'], ['draft0', t => t.quietAfterEdit--],
    ['expiry', t => t.release--], ['withheld', t => delete t.diff],
    ['address', t => t.events[0].target = randomUUID()], ['idle', t => t.turns[0].autonomous = false],
    ['idle', t => t.reads[0].child = randomUUID()], ['idle', t => t.turns.push(t.turns[0])],
    ['idle', t => t.decoyUntouched = false], ['idle', t => t.violations.push('input')],
    ['idle', t => t.events[0].attempt = randomUUID()], ['idle', t => t.observed--]
  ]) {
    const f = trial(name)
    change(f.trace)
    assert.throws(f.check)
  }
})

test('busy turn spans ordinary deadline, requires barrier and strictly bounded post-turn read', () => {
  const valid = trial('busy')
  assert.equal(valid.check(), 'busy_safe')
  for (const change of [t => delete t.barrier, t => t.barrier = t.busyStart,
    t => t.barrier = t.attempts[0].issue, t => t.barrierId = randomUUID(),
    t => t.attempts[0].receipt = 5000, t => t.busyStart++, t => t.busyEnd++,
    t => t.decision = t.busyStart, t => t.decision++, t => t.decision = t.busyEnd,
    t => t.turns[0].start = t.busyEnd, t => t.independent = 'interrupted',
    t => t.reads[0].called = 50000, t => t.reads[0].checked++, t => t.turns[0].end++,
    t => t.observed++, t => t.observed--, t => t.events.pop(), t => t.polls.pop() && t.polls.pop()]) {
    const f = trial('busy')
    change(f.trace)
    assert.throws(f.check)
  }
})

const empty = { registries: [], processes: [], handles: [], pending: [], mounts: [],
  grants: [], presence: [], controllerExited: true, ownerConfirmed: true, fresh: true }

function staged(t, partial = false) {
  const base = root(t, false)
  begin(base, pin)
  init(base, pin)
  const run = local(base, 'idle')
  run.baseline(empty)
  const s = run.project('S')
  writeFileSync(s, projectEntry('S'), { mode: 0o600 })
  run.recorded('S')
  const r = run.project('R')
  if (!partial) {
    writeFileSync(r, projectEntry('R'), { mode: 0o600 })
    run.recorded('R')
    run.watch()
  }
  return { base, run, s, r }
}

test('offline failure before init can release only the original exclusive root', t => {
  const base = root(t, false)
  begin(base, pin)
  assert.throws(() => begin(base, pin))
  assert.throws(() => init(base, sha('wrong')))
  assert.throws(() => erase(base, { ...empty, processes: ['worker'] }))
  assert.throws(() => erase(base, { ...empty, mounts: ['nested'] }))
  assert.throws(() => erase(base + '/..', empty))
  erase(base, empty)
  assert.equal(existsSync(base), false)
  assert.throws(() => erase(root(t), empty))
})

test('partial setup, loss before or after spend, and loss between checks never revive authority', t => {
  for (const phase of ['partial', 'before', 'spent', 'between']) {
    const { base, run, s } = staged(t, phase === 'partial')
    assert.throws(() => local(base, 'idle').burn())
    if (phase === 'spent') run.burn()
    run.freeze()
    let localOnly = local(base, 'idle')
    assert.throws(() => localOnly.watch())
    assert.throws(() => localOnly.burn())
    assert.equal(localOnly.result(), 'monitor_lost')
    assert.throws(() => localOnly.quiescent({ ...empty, controllerExited: false }))
    assert.throws(() => localOnly.quiescent({ ...empty, handles: ['writer'] }))
    run.quiescent(empty)
    assert.throws(() => run.clean(empty))
    assert.throws(() => run.remove({ ...empty, pending: ['barrier'] }))
    assert.ok(existsSync(s))
    run.remove(empty)
    if (phase === 'between') localOnly = local(base, 'idle')
    assert.throws(() => localOnly.clean({ ...empty, fresh: false }))
    localOnly.clean(empty)
    assert.equal(localOnly.result(), 'monitor_lost')
    localOnly.release(empty)
    erase(base, empty)
    assert.equal(existsSync(base), false)
  }
})

test('stale socket, unrecorded add, modified registration, links and replaced inode block removal', t => {
  for (const reason of ['socket', 'partial', 'changed', 'link', 'inode', 'decoy']) {
    const { base, run, s, r } = staged(t, reason === 'partial')
    run.freeze()
    run.quiescent(empty)
    if (reason === 'socket') writeFileSync(join(base, 'idle', 'control.sock'), '')
    if (reason === 'partial') writeFileSync(r, projectEntry('R'), { mode: 0o600 })
    if (reason === 'changed') writeFileSync(r, 'changed')
    if (reason === 'link') { unlinkSync(r); symlinkSync(s, r) }
    if (reason === 'inode') {
      renameSync(r, r + '.old')
      writeFileSync(r, projectEntry('R'), { mode: 0o600 })
      unlinkSync(r + '.old')
    }
    if (reason === 'decoy') writeFileSync(join(base, 'idle', 'D', '.mcp.json'), '')
    assert.throws(() => run.remove(empty))
    assert.ok(existsSync(s))
    assert.throws(() => erase(base, empty))
  }
})

test('overlapping issuance permanently holds even if the first receipt subsequently authenticates', async () => {
  const f = transport()
  const first = f.dispatch({ permit: f.permit, finalCheck: () => true })
  const next = () => f.dispatch({ permit: { ...f.permit, id: randomUUID(), case: 'draft',
    commit: f.clock.now(), written: f.clock.now(), expires: 300000 }, finalCheck: () => true })
  assert.equal(await next(), 'unknown')
  f.finish(f.receipt())
  assert.equal(await first, 'unknown')
  f.clock.advance(61000)
  assert.equal(await next(), 'unknown')
  assert.equal(f.launches.length, 1)
})

test('an R read needs the issued attempt, authenticated event and separate turn on the same child', () => {
  for (const reason of ['unissued', 'late', 'wrongChild', 'otherEvent', 'otherAttempt', 'busy', 'missingEvent', 'forged']) {
    const f = setup()
    f.status()
    f.stage()
    f.arm()
    f.use('S')
    const attempt = { id: randomUUID(), source: f.pair.S.uuid, target: f.pair.R.uuid, case: 'idle' }
    if (reason !== 'unissued') f.slots.revalidate(f.current, f.clock.now(), f.grants.R, attempt)
    f.clock.advance(reason === 'late' ? 60001 : 1)
    const event = { id: randomUUID(), authenticated: reason !== 'forged', time: f.clock.now(),
      attempt: reason === 'otherAttempt' ? randomUUID() : attempt.id,
      source: attempt.source, target: attempt.target }
    const turn = { id: randomUUID(), cause: reason === 'otherEvent' ? randomUUID() : event.id,
      autonomous: true, child: reason === 'wrongChild' ? 0 : f.pair.R.processes.child.birth,
      start: f.clock.now() }
    assert.throws(() => f.use('R', {
      turn, event: reason === 'missingEvent' ? undefined : event, busy: reason === 'busy'
    }), { message: reason === 'late' ? 'late_effect' : 'diff_woke' }, reason)
    assert.equal(f.failures.length, 1)
  }
})

test('the ordered series rejects missing cleanup, case skips, monitor loss and recycled identities', () => {
  const clean = { toolsOff: true, nativeOff: true, quiescent: true, clean: true }
  const run = campaign()
  for (const name of cases) {
    run.open(name, trio().pair)
    run.close(name, ['pickup', 'deny'].includes(name) ? name : trial(name).check(), clean)
  }
  assert.equal(run.result(), 'offline_complete')
  for (const fault of ['skipped', 'cleanup', 'loss', 'reuse']) {
    const partial = campaign()
    const { pair } = trio()
    partial.open('pickup', pair)
    if (fault === 'loss') partial.freeze()
    assert.throws(() => {
      partial.close('pickup', 'pickup', { ...clean, toolsOff: fault !== 'cleanup' })
      partial.open(fault === 'skipped' ? 'idle' : 'deny', fault === 'reuse' ? pair : trio().pair)
    })
    assert.equal(partial.result(), 'not_ready')
    assert.throws(() => partial.open('deny', trio().pair))
  }
})

test('D rename is explicit and a fresh profile is required before each new launch', () => {
  const clock = fakeClock()
  const watch = registry(clock, () => {})
  const rows = []
  const snapshot = () => encode({ sessions: rows })
  watch.snapshot(snapshot())
  const profile = { guestOnly: true, syncedOrIsolated: true, changes: [], imported: [],
    grants: [], userServers: [] }
  for (const name of ['decoy', 'sender', 'receiver']) {
    const row = { uuid: randomUUID(), name }
    watch.expect(row)
    rows.push(row)
    watch.snapshot(encode({ sessions: [...rows].reverse() }))
    watch.profile(snapshot(), profile)
  }
  watch.renameDecoy()
  rows[0].name = rows[2].name
  watch.snapshot(snapshot())
  watch.profile(snapshot(), profile)
  assert.throws(() => watch.renameDecoy())
  const fresh = registry(clock, () => {})
  fresh.snapshot('{"sessions":[]}')
  fresh.expect(rows[0])
  fresh.snapshot(encode({ sessions: [rows[0]] }))
  assert.throws(() => fresh.expect(rows[1]))
})
