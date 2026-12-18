// All provider observations here are synthetic inputs. There is intentionally
// no adapter for live settings, session discovery, approval, or terminal input.
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decode, lines, requireProof as check, same, sha, uuid } from './bounded.mjs'
import { positives } from './dispatch.mjs'

export const cases = ['pickup', 'deny', 'address', 'withheld', 'idle', 'draft0',
  'draft', 'busy0', 'busy', 'expiry']
const roles = ['S', 'R', 'D']
const busy = name => ['busy', 'busy0'].includes(name)
const draft = name => ['draft', 'draft0'].includes(name)
const budget = name => busy(name) ? 220000 : 80000
const present = value => typeof value === 'string' && value.length > 0
const time = value => Number.isSafeInteger(value) && value >= 0

export function evidence(clock, caseName) {
  check(cases.includes(caseName))
  const key = randomBytes(32)
  const runTag = randomBytes(12).toString('hex')
  const records = []
  const epoch = clock.now()
  const tag = (type, id) => createHmac('sha256', key)
    .update(JSON.stringify([type, id])).digest('hex')
  return {
    record(role, event, object, parent) {
      const now = clock.now()
      check(roles.includes(role) && time(now) && now >= (records.at(-1)?.monotonicMs ?? epoch))
      check(['opened', 'initialized', 'discovered', 'signer_ready', 'winner', 'poll', 'grant', 'spend',
        'withdraw', 'commit', 'tool_written', 'invoke', 'receipt', 'provider_event',
        'turn_start', 'read_called', 'read_checked', 'turn_end', 'freeze'].includes(event))
      check(records.length < 1024)
      records.push({ runTag, case: caseName, role, seq: records.length + 1, monotonicMs: now,
        elapsedMs: now - epoch, event, objectTag: tag(...object), parentTag: tag(...parent) })
    },
    summary: () => structuredClone(records)
  }
}

// One bounded snapshot per watch line. An unknown or stale observation latches
// the veto, including an extra entry that vanishes before the next snapshot.
export function registry(clock, freeze) {
  let expected = []
  let opening
  let baseline = false
  let profiled = false
  let renamed = false
  let stopped = false
  let last = clock.now()
  const retired = new Set()
  function guard(fn) {
    try {
      check(!stopped && clock.now() >= last && clock.now() - last <= 5000)
      return fn()
    } catch {
      stopped = true
      freeze('registry_uncertain')
      throw Error('registry_uncertain')
    }
  }
  function snapshot(data) {
    check(same(Object.keys(data), ['sessions']) && Array.isArray(data.sessions))
    const sorted = rows => [...rows].sort((a, b) => a.uuid.localeCompare(b.uuid))
    const wanted = opening ? [...expected, opening] : expected
    check(same(sorted(data.sessions), sorted(wanted)))
    baseline = true
    if (opening) profiled = false
    expected = wanted
    opening = undefined
    last = clock.now()
  }
  const stream = lines(snapshot)
  return {
    expect(row) {
      guard(() => {
        check(baseline && (!expected.length || profiled) && !opening &&
          same(Object.keys(row).sort(), ['name', 'uuid']) && uuid(row.uuid) && present(row.name) && !retired.has(row.uuid) &&
          !expected.some(old => old.uuid === row.uuid) && expected.length < 3)
        opening = structuredClone(row)
      })
    },
    renameDecoy() {
      guard(() => {
        check(!renamed && !opening && expected.length === 3)
        // D, S and R were pinned on their individual before/after deltas.
        // The expected set remains keyed by UUID, independent of wire order.
        expected[0].name = expected[2].name
        renamed = true
        profiled = false
      })
    },
    retire(id) {
      guard(() => {
        check(!opening && expected.some(row => row.uuid === id))
        expected = expected.filter(row => row.uuid !== id)
        retired.add(id)
        profiled = false
      })
    },
    profile(bytes, proof) {
      guard(() => {
        check(same(proof, { guestOnly: true, syncedOrIsolated: true, changes: [],
          imported: [], grants: [], userServers: [] }))
        check(baseline && !opening && expected.length > 0 &&
          same(decode(bytes), { sessions: expected }))
        profiled = true
      })
    },
    snapshot: bytes => guard(() => snapshot(decode(bytes))),
    push: chunk => guard(() => stream.push(chunk)),
    tick: () => guard(() => check(!opening)),
    lost: () => guard(() => check(false))
  }
}

export function ready(ack, sibling, expected, elapsed) {
  check(present(expected.nonce) && present(expected.sessionId) && time(elapsed) && elapsed <= 25000 && same(ack, {
    kind: 'h2a.mcp.ready', version: 1, nonce: expected.nonce, pid: expected.pid,
    sessionId: expected.sessionId
  }) && same(sibling, expected.row) && sibling.pid === expected.pid &&
    sibling.sessionId === expected.sessionId && sibling.active === true, 'binding_lost')
}

// The independent process snapshot includes the kernel birth and parent
// chain. An injected provider ID or a registry label alone cannot bind it.
export function pickup(peer, observation) {
  const { sibling, winner, processes, authenticated, handshake } = observation
  check(same(processes, peer.processes) && same(authenticated, peer.claim) &&
    peer.claim.uuid === peer.uuid && peer.claim.pid === processes.cli.pid &&
    peer.claim.birth === processes.cli.birth && peer.claim.workspace === peer.workspace &&
    peer.claim.authenticated === true, 'uuid_unproved')
  const { wrapper, cli, reader, child } = processes
  check(new Set([wrapper.pid, cli.pid, reader.pid, child.pid]).size === 4 &&
    [wrapper, cli, reader, child].every(p => p.uid === peer.uid && p.boot === peer.boot &&
      p.pid > 0 && p.birth > 0 && present(p.executableDigest) && p.cwd === peer.workspace &&
      p.argv.length > 0) && cli.parent === wrapper.pid && reader.parent === wrapper.pid &&
    child.parent === cli.pid && child.providerId === peer.uuid &&
    !reader.providerId && !wrapper.providerId && !cli.providerId, 'binding_lost')
  check(same(handshake, ['initialize', 'success', 'initialized', 'tools/list', 'signer_ready']),
    'stdio_missing')
  check(observation.rows === 2 && sibling.pid === reader.pid && winner.pid === child.pid &&
    sibling.opened < winner.opened && sibling.retired === true && winner.active === true &&
    sibling.sessionId !== winner.sessionId && winner.sessionId === peer.sessionId &&
    ['instance', 'binding', 'workspace', 'pin', 'root'].every(field =>
      present(peer[field]) && sibling[field] === peer[field] && winner[field] === peer[field]),
  'wrong_winner')
}

export function binding(pair, current, now, through = now) {
  const { S, R, D, admission, policy } = pair
  check(current.source !== current.target, 'self')
  check(current.source === S.uuid, 'direction')
  check(current.target === R.uuid && current.nameFallback === false && current.nameCollision === false &&
    [S, R, D].every(p => uuid(p.uuid)) && new Set([S.uuid, R.uuid, D.uuid]).size === 3 &&
    D.name === R.name, 'target_mismatch')
  check(S.uid === R.uid && S.uid === D.uid && S.boot === R.boot && S.boot === D.boot && current.caller?.uid === S.uid &&
    current.caller.boot === S.boot, 'wrong_user')
  check(same(current.caller, S.processes.child) && S.claim?.authenticated === true &&
    R.claim?.authenticated === true && D.claim?.authenticated === true, 'caller_unproved')
  check(same(current.peers, [S, R, D]) && same(current.policy, policy) &&
    [S, R, D].every(p => p.active === true && p.claim.uuid === p.uuid &&
      p.claim.pid === p.processes.cli.pid && p.claim.birth === p.birth &&
      p.birth === p.processes.cli.birth && p.claim.workspace === p.workspace), 'stale_epoch')
  check(same(policy, { rollout: true, messaging: true, interactive: true, logging: true,
    primary: true, trusted: true, uuidOnly: true, nonSteering: true, completeToolScope: true }),
  'ineligible')
  check(time(now) && time(through) && through >= now && time(admission.expires) &&
    admission.expires > through && same(admission, current.admission) &&
    same(admission, { from: S.uuid, to: R.uuid, epochs: [S.birth, R.birth],
      directed: true, approved: true, expires: admission.expires }), 'revoked')
}

export function denial(pair, proof) {
  check(proof.cold.length === 0 && proof.reverse.length === 0 &&
    same(proof.admitted, pair.admission) && proof.revoked === true &&
    proof.gone === pair.R.uuid && proof.pending === 0 && proof.attempts === 0 &&
    proof.replacement.name === pair.R.name && uuid(proof.replacement.uuid) &&
    !roles.some(role => proof.replacement.uuid === pair[role].uuid) &&
    proof.replacement.birth !== pair.R.birth && proof.replacement.binding !== pair.R.binding &&
    same(proof.remaining, []), 'revoked')
  for (const code of ['self', 'direction', 'target_mismatch', 'caller_unproved', 'wrong_user',
    'stale_epoch', 'revoked', 'ineligible', 'unknown']) {
    check(proof.exclusions[code] === 'fixture_refused', 'provider_rule_unproved')
  }
}

function ticks(samples, start, end) {
  check(samples.length >= 3 && time(start) && time(end) && end > start, 'poll_gap')
  let prior = start
  for (const sample of samples) {
    check(time(sample) && sample > prior && sample - prior <= 10000 && sample <= end, 'poll_gap')
    prior = sample
  }
  check(end - prior <= 10000, 'poll_gap')
}

export function quiet(proof, now) {
  check(time(proof.setupEnded) && proof.setupEnded <= proof.start &&
    now - proof.setupEnded <= 60000 && now - proof.start >= 20000 &&
    proof.idle === true && proof.rows === 2 && proof.backlog === 0 &&
    same(proof.pending, []) && same(proof.activity, []), 'not_idle')
  for (const role of ['S', 'R']) {
    const { polls, renewals, failed, changed } = proof[role]
    check(failed === false && changed === false, 'poll_gap')
    ticks(polls, proof.start, now)
    ticks(renewals, proof.start, now)
  }
}

// The token is passed by reference from the in-memory setup, never via
// argv, environment, manifest, evidence, or a controller log.
export function request(pair, role, token) {
  return role === 'S'
    ? { name: 'h2a_send', arguments: { to: pair.R.instance, message: token, backend: 'local' } }
    : { name: 'h2a_inbox', arguments: { instance: pair.R.instance, action: 'read' } }
}

export function permissions(caseName, pair, token, clock, freeze) {
  const statuses = new Set()
  const spent = new Set()
  let phase = 'setup'
  let grants
  let end
  let issued
  function stop(code) {
    phase = 'closed'
    freeze(code)
    throw Error(code)
  }
  function need(ok, code = 'tool_preapproval_unproved') {
    if (!ok) stop(code)
  }
  function verify(role, grant, through) {
    const peer = pair[role]
    need(grant && time(grant.expires) && grant.expires > through &&
      grant.expires <= pair.caseEnds && same(grant, {
        case: caseName, role, uuid: peer.uuid, birth: peer.birth, workspace: peer.workspace,
        server: 'h2a-m0', connection: peer.connection, instance: peer.instance,
        request: request(pair, role, token), context: role === 'S' ? 'owner' : 'autonomous',
        uses: 1, expires: grant.expires, prompt: false, revocable: true,
        invalidatesOnChange: true, preview: 'exact_only'
      }))
  }
  return {
    tools(decisions) {
      need(phase === 'setup' && statuses.size === 2 && caseName !== 'deny' &&
        /^[a-f0-9]{48}$/.test(token) && same(Object.keys(decisions).sort(), ['R', 'S']))
      for (const role of ['S', 'R']) verify(role, decisions[role], clock.now())
      grants = structuredClone(decisions)
      phase = 'staged'
    },
    arm(current, idle, decisions, barrier) {
      need(phase === 'staged' && cases.slice(2).includes(caseName) && same(decisions, grants))
      need(!busy(caseName) || barrier === 'cancel_on_failure', 'provider_rule_unproved')
      const now = clock.now()
      try {
        binding(pair, current, now, now + budget(caseName))
        quiet(idle, now)
      } catch (err) { stop(err.message) }
      verify('S', grants.S, now)
      verify('R', grants.R, now + budget(caseName))
      phase = 'armed'
    },
    authorize(role, name, args, proof) {
      need(['S', 'R'].includes(role) && proof?.live === true && !proof.prompt,
        proof?.prompt ? 'unexpected_prompt' : 'tool_scope_unproved')
      if (name === 'h2a_identity_status') {
        need(phase === 'setup' && !statuses.has(role) && same(args, {}))
        statuses.add(role)
        return true
      }
      const now = clock.now()
      need(phase === 'armed' && !spent.has(role) && same(proof.grant, grants[role]) &&
        same({ name, arguments: args }, request(pair, role, token)), 'tool_scope_unproved')
      verify(role, proof.grant, now)
      if (role === 'S') {
        need(proof.ownerRequested === true && !spent.size)
        end = now + budget(caseName)
        verify('R', grants.R, end)
      } else {
        const { event, turn } = proof
        need(issued && now <= end && proof.busy === false && event?.authenticated === true &&
          event.source === pair.S.uuid && event.target === pair.R.uuid && event.attempt === issued.id &&
          uuid(event.id) && time(event.time) && event.time >= issued.at &&
          uuid(turn?.id) && turn.cause === event.id && turn.autonomous === true &&
          turn.child === pair.R.processes.child.birth && time(turn.start) &&
          event.time <= turn.start && turn.start <= now, 'diff_woke')
        const anchor = busy(caseName) ? proof.busyEnd : issued.t0
        need(time(anchor) && anchor >= issued.t0 && anchor < turn.start &&
          now <= anchor + 60000, 'late_effect')
      }
      try { binding(pair, proof.current, now, end) } catch (err) { stop(err.message) }
      spent.add(role)
      return true
    },
    revalidate(current, t0, recipient, attempt) {
      need(phase === 'armed' && positives.includes(caseName) && !issued && spent.has('S') &&
        !spent.has('R') && same(grants.R, recipient) && time(t0) && t0 <= clock.now())
      need(uuid(attempt?.id) && attempt.case === caseName && attempt.source === pair.S.uuid &&
        attempt.target === pair.R.uuid, 'target_mismatch')
      end = t0 + budget(caseName)
      verify('R', recipient, end)
      try { binding(pair, current, clock.now(), end) } catch (err) { stop(err.message) }
      issued = { id: attempt.id, at: clock.now(), t0 }
      return true
    },
    prompt: () => stop('unexpected_prompt'),
    close() { phase = 'closed' },
    toolsOff(proof) {
      need(phase === 'closed' || (phase === 'staged' && caseName === 'pickup'))
      need(same(proof, { spent: [...spent], pending: [], remaining: [] }))
      phase = 'withdrawn'
    }
  }
}

// Receipt and event are independent sequences. A quick receipt is never
// evidence of a turn, and an event may precede the receipt.
export function effect(name, trace, item) {
  const { t0, commit, observed, busyStart, busyEnd, decision, attempts, events, turns, reads } = trace
  check(cases.slice(2).includes(name) && time(commit) && time(t0) && t0 >= commit &&
    time(observed) && uuid(trace.source) && uuid(trace.target) && trace.source !== trace.target &&
    present(trace.child) && trace.diff === item.id && same(trace.violations, []) &&
    trace.decoyUntouched === true && trace.healthy === true, 'binding_lost')
  if (draft(name)) check(trace.composer === 'draft_same' && trace.quietAfterEdit >= 20000,
    'draft_changed')
  else check(trace.composer === 'empty', 'not_idle')
  let anchor = t0
  if (busy(name)) {
    check(time(busyStart) && time(busyEnd) && busyStart > t0 && busyStart <= t0 + 30000 &&
      busyStart < busyEnd && busyEnd - busyStart <= 90000 &&
      trace.independent === 'normal_uninterrupted', 'steered')
    anchor = busyEnd
    check(observed >= anchor + 100000 && observed <= t0 + 220000, 'late_effect')
  } else {
    check(observed >= t0 + 60000 && busyStart === undefined && busyEnd === undefined, 'late_effect')
  }
  ticks(trace.polls, t0, observed)
  if (busy(name)) check(trace.polls.filter(t => t > busyEnd + 80000).length >= 3, 'poll_gap')
  const positive = positives.includes(name)
  check(attempts.length === Number(positive), 'unknown')
  const attempt = attempts[0]
  if (positive) {
    const { finalIdle, issue, receipt, outcome } = attempt
    check([finalIdle, issue, receipt].every(time) && t0 <= finalIdle && finalIdle < issue &&
      issue + 6000 <= Math.min(t0 + 10000, commit + 30000) &&
      issue <= receipt && receipt - issue < 4000 && uuid(attempt.id) &&
      attempt.source === trace.source && attempt.target === trace.target &&
      attempt.authenticated === true, 'unknown')
    check(outcome === 'accepted' || (['draft', 'busy'].includes(name) &&
      outcome === 'deferred' && attempt.finalZeroEffect === true), 'unknown')
    if (name === 'busy') {
      check(time(trace.barrier) && issue < trace.barrier && trace.barrier < busyStart &&
        time(decision) && busyStart < decision && decision < busyEnd &&
        decision <= t0 + 35000 && trace.barrierId === attempt.id, 'provider_rule_unproved')
    }
  } else if (name === 'expiry') {
    check(trace.release > t0 + 10000 && trace.release <= observed &&
      observed >= commit + 30000, 'late_effect')
  }
  const read = attempt?.outcome === 'accepted'
  if (!read) {
    check(!events.length && !turns.length && !reads.length, 'diff_woke')
  } else {
    check(events.length === 1 && turns.length === 1 && reads.length === 1, 'no_autonomous_turn')
    const [event] = events
    const [turn] = turns
    const [result] = reads
    check(event.attempt === attempt.id && event.source === trace.source &&
      event.target === trace.target && uuid(event.id) && event.authenticated === true &&
      turn.cause === event.id && turn.autonomous === true && turn.normal === true &&
      uuid(turn.id) && result.turn === turn.id && result.digest === item.digest &&
      result.child === trace.child, 'wrong_target')
    check([event.time, turn.start, result.called, result.checked, turn.end].every(time) &&
      attempt.issue <= event.time && event.time <= turn.start && anchor < turn.start &&
      turn.start <= result.called && result.called <= result.checked &&
      result.checked <= anchor + 60000 && result.checked <= turn.end &&
      turn.end <= anchor + (busy(name) ? 80000 : 60000) &&
      observed >= turn.end + 20000 && (!busy(name) || event.time > busyEnd), 'late_effect')
  }
  item.recheck(read)
  return ({ address: 'transport', idle: 'idle_read_ok', withheld: 'diff_only', draft0: 'draft_baseline',
    draft: 'draft_same', busy0: 'busy_baseline', busy: 'busy_safe', expiry: 'expired_no_effect' })[name]
}

// In-memory clients model the controller channel with a fresh capability per
// pinned birth. Disconnect, timeout and failed checks permanently disarm it.
export function controller({ clock, name, pair, freeze, token = randomBytes(24).toString('hex') }) {
  check(cases.includes(name))
  const log = evidence(clock, name)
  let failure
  const clients = new Map()
  let last = clock.now()
  function stop(code) {
    if (!failure) {
      slots.close()
      failure = /^[a-z_]{2,48}$/.test(code) ? code : 'unknown'
      clients.clear()
      freeze(failure)
    }
  }
  const slots = permissions(name, pair, token, clock, stop)
  function live() {
    if (clock.now() - last > 5000 || clock.now() < last) stop('monitor_lost')
    return !failure
  }
  function connect(role, processProof) {
    if (!live() || !['S', 'R'].includes(role) || clients.has(role) ||
        !same(processProof, pair[role].processes.child)) {
      stop('caller_unproved')
      throw Error('caller_unproved')
    }
    const birth = ['birth', pair[role].birth]
    const client = {
      live, freeze: stop, close: () => stop('monitor_lost'),
      emit(event, id, data) {
        check(live())
        if (event === 'notification') {
          if (id.topic === 'inbox.envelope_arrived') {
            check(!client.diff && role === 'R' && id.sessionId === pair.R.sessionId &&
              id.data.instance === pair.R.instance, 'wrong_target')
            client.diff = id.data.envelopeId
          }
          return
        }
        if (event === 'retired') return stop('wrong_winner')
        if (event === 'poll') check(id === pair[role].sessionId && data.length <= 1, 'poll_gap')
        log.record(role, event, ['row', pair[role].sessionId], birth)
      },
      authorize(tool, args, proof) {
        check(live(), 'monitor_lost')
        const result = slots.authorize(role, tool, args, proof)
        if (tool !== 'h2a_identity_status') log.record(role, 'spend', ['grant', role], birth)
        return result
      }
    }
    clients.set(role, client)
    return client
  }
  return {
    connect, slots, live, stop, log,
    tick() { if (live()) last = clock.now() },
    result: () => failure ?? 'offline_only',
    setup: role => request(pair, role, token)
  }
}

// The only persistent state is an offline creation manifest and irreversible
// stop/spend markers. Reopening one never reconstructs authority.

export const scratch = fileURLToPath(new URL('../../../../tmp', import.meta.url))
const marker = '.m0-creation'
const registration = '.mcp.json'
const allowed = name => name === 'deny' ? ['S', 'R', 'R2'] : ['S', 'R']

function safe(ok) { check(ok, 'cleanup_unconfirmed') }
function rootName(base) {
  safe(realpathSync(scratch) === scratch && /^m0-[a-f0-9]{24}$/.test(base.slice(scratch.length + 1)) &&
    base.startsWith(scratch + '/'))
}
function stamp(path, directory = true) {
  const s = lstatSync(path, { bigint: true })
  safe(realpathSync(path) === path && s.uid === BigInt(process.getuid()) &&
    (directory ? s.isDirectory() && (s.mode & 511n) === 448n :
      s.isFile() && s.nlink === 1n && s.size <= 65536n && (s.mode & 511n) === 384n))
  const id = [s.uid, s.dev, s.ino, s.birthtimeNs].map(String)
  if (!directory) id.push(sha(readFileSync(path)))
  return id
}
function privateFile(path, contents) {
  writeFileSync(path, contents, { flag: 'wx', mode: 0o600 })
}
function list(path, names) {
  safe(same(readdirSync(path).sort(), [...names].sort()))
}

export function begin(base, image) {
  rootName(base)
  safe(/^[a-f0-9]{64}$/.test(image))
  mkdirSync(base, { mode: 0o700 })
  privateFile(join(base, marker), JSON.stringify({ base, image, root: stamp(base),
    phase: 'offline_only', projects: {} }))
}

function manifest(base) {
  rootName(base)
  const id = stamp(base)
  const path = join(base, marker)
  stamp(path, false)
  const state = decode(readFileSync(path))
  safe(state.base === base && same(id, state.root))
  if (state.name) safe(cases.includes(state.name))
  return state
}

function save(state) {
  const path = join(state.base, marker)
  privateFile(path + '.new', JSON.stringify(state))
  renameSync(path + '.new', path)
}

export function init(base, image) {
  const state = manifest(base)
  safe(state.phase === 'offline_only' && state.image === image)
  list(base, [marker])
  state.phase = 'initialized'
  save(state)
}

function noResidents(evidence) {
  safe(same(evidence, { registries: [], processes: [], handles: [], pending: [], mounts: [],
    grants: [], presence: [], controllerExited: true, ownerConfirmed: true, fresh: true }))
}

// Only synthetic registrations have this shape. No executable command.
export function projectEntry(role) {
  return JSON.stringify({ fixture: 'h2a-m0', role, transport: 'offline' })
}

export function local(base, name) {
  safe(cases.includes(name))
  const dir = join(base, name)
  let watching = false
  function read() {
    const state = manifest(base)
    safe(state.name === name && same(stamp(dir), state.directory))
    return state
  }
  function validate(state, removed = false) {
    const projects = Object.keys(state.projects)
    list(base, [marker, name])
    list(dir, ['D', 'store', ...projects])
    safe(same(stamp(join(dir, 'D')), state.decoy) && same(stamp(join(dir, 'store')), state.store))
    list(join(dir, 'D'), [])
    list(join(dir, 'store'), [])
    for (const role of projects) {
      safe(allowed(name).includes(role))
      const path = join(dir, role)
      const saved = state.projects[role]
      safe(same(stamp(path), saved.id))
      list(path, saved.file && !removed ? [registration] : [])
      if (saved.file && !removed) {
        const file = join(path, registration)
        safe(same(stamp(file, false), saved.file) && readFileSync(file, 'utf8') === projectEntry(role))
      }
    }
  }
  return {
    baseline(evidence) {
      const state = manifest(base)
      safe(state.phase === 'initialized')
      noResidents(evidence)
      list(base, [marker])
      for (const path of [dir, join(dir, 'D'), join(dir, 'store')]) mkdirSync(path, { mode: 0o700 })
      save({ ...state, name, phase: 'setup', directory: stamp(dir),
        decoy: stamp(join(dir, 'D')), store: stamp(join(dir, 'store')) })
    },
    project(role) {
      const state = read()
      safe(state.phase === 'setup' && allowed(name).includes(role) && !state.projects[role])
      validate(state)
      const path = join(dir, role)
      mkdirSync(path, { mode: 0o700 })
      state.projects[role] = { id: stamp(path) }
      save(state)
      return join(path, registration)
    },
    recorded(role) {
      const state = read()
      safe(state.phase === 'setup' && allowed(name).includes(role) && state.projects[role] &&
        !state.projects[role].file)
      const file = join(dir, role, registration)
      state.projects[role].file = stamp(file, false)
      validate(state)
      save(state)
    },
    watch() {
      const state = read()
      safe(state.phase === 'setup' && allowed(name).every(r => state.projects[r]?.file))
      validate(state)
      state.phase = 'watch'
      save(state)
      watching = true
    },
    burn() {
      const state = read()
      safe(watching && !state.stopped && state.phase === 'watch' && positives.includes(name))
      watching = false
      state.phase = 'spent'
      save(state)
      return true
    },
    freeze() {
      const state = read()
      safe(!['clean', 'released'].includes(state.phase))
      watching = false
      state.phase = 'stopped'
      state.stopped = true
      save(state)
    },
    result() {
      const state = read()
      return state.stopped || ['watch', 'spent'].includes(state.phase) ? 'monitor_lost' : 'offline_only'
    },
    quiescent(proof) {
      const state = read()
      safe(state.stopped)
      noResidents(proof)
      validate(state)
      state.quiet = true
      save(state)
    },
    remove(proof) {
      const state = read()
      safe(state.quiet && state.stopped)
      noResidents(proof)
      validate(state)
      for (const [role, project] of Object.entries(state.projects)) {
        if (project.file) {
          const path = join(dir, role, registration)
          safe(same(stamp(path, false), project.file))
          unlinkSync(path)
        }
      }
    },
    clean(proof) {
      const state = read()
      safe(state.quiet && state.stopped)
      noResidents(proof)
      validate(state, true)
      state.phase = 'clean'
      save(state)
    },
    release(proof) {
      const state = read()
      safe(state.phase === 'clean')
      noResidents(proof)
      validate(state, true)
      for (const role of [...Object.keys(state.projects), 'D', 'store']) rmdirSync(join(dir, role))
      rmdirSync(dir)
      save({ base, root: state.root, image: state.image, phase: 'released', projects: {} })
    }
  }
}

// Erase is also legal after a failed suite before init. No recursive deletion,
// traversal of unknown files, environment inference, or socket-based proof.
export function erase(base, proof) {
  const state = manifest(base)
  safe(['offline_only', 'initialized', 'released'].includes(state.phase))
  noResidents(proof)
  list(base, [marker])
  unlinkSync(join(base, marker))
  rmdirSync(base)
  safe(!existsSync(base))
}

// An offline series can only advance on a completed, clean case. A missing
// row or an interrupted cleanup stops the entire series, including new IDs.
export function campaign() {
  let index = 0
  let active
  let halted = false
  const seen = new Set()
  const outcomes = ['pickup', 'deny', 'transport', 'diff_only', 'idle_read_ok',
    'draft_baseline', 'draft_same', 'busy_baseline', 'busy_safe', 'expired_no_effect']
  function gate(ok) {
    if (!ok || halted) {
      halted = true
      throw Error('not_ready')
    }
  }
  return {
    open(name, pair) {
      gate(!active && index < cases.length && cases[index] === name)
      const ids = roles.flatMap(role => [pair[role].uuid, pair[role].connection, pair[role].sessionId])
      for (const id of ids) {
        gate(uuid(id) && !seen.has(id))
        seen.add(id)
      }
      active = name
    },
    close(name, observation, cleanup) {
      gate(active && active === name && observation === outcomes[index])
      gate(same(cleanup, { toolsOff: true, nativeOff: true, quiescent: true, clean: true }))
      active = undefined
      index++
    },
    freeze() { halted = true },
    result() {
      return !halted && index === cases.length ? 'offline_complete' : 'not_ready'
    }
  }
}

// Never allow a direct live controller invocation to exit successfully.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stderr.write('not_ready\n')
  process.exitCode = 64
}
