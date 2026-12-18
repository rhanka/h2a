// No child_process dependency. The only transport in this kit is a synthetic
// helper with pipes. Its receipt schema is deliberately fixture-specific.
import { decode, requireProof, same, uuid } from './bounded.mjs'

const hint = 'h2a inbox has pending mail.'
export const positives = ['address', 'idle', 'draft', 'busy']

function classify(bytes, attempt, authenticate) {
  const receipt = decode(bytes, 8192)
  const { outcome, proof, ...binding } = receipt
  requireProof(same(binding, attempt) && typeof proof === 'string' &&
    authenticate(receipt) === true)
  requireProof(['accepted', 'held', 'refused', 'deferred'].includes(outcome))
  // Only a final, authenticated zero-effect veto can be called deferred.
  requireProof(outcome !== 'deferred' || ['busy', 'draft'].includes(attempt.case))
  return outcome
}

function observeBounded(helper, clock, issue, attempt, authenticate) {
  return new Promise(resolve => {
    let stdout = Buffer.alloc(0)
    let errors = 0
    let uncertain = false
    let settled = false
    const fail = () => { uncertain = true }
    function terminate(signal) {
      fail()
      try { helper.kill(signal) } catch { /* deadline still applies */ }
    }
    function finish(code) {
      if (settled) return
      settled = true
      for (const timer of timers) clock.clear(timer)
      let outcome = 'unknown'
      try {
        const elapsed = clock.now() - issue
        requireProof(!uncertain && code === 0 && elapsed >= 0 && elapsed < 4000)
        outcome = classify(stdout, attempt, authenticate)
      } catch { /* discard malformed or unauthenticated output */ }
      stdout = undefined
      resolve(outcome)
    }
    const timers = [
      clock.after(4000, () => terminate('SIGTERM')),
      clock.after(4500, () => {
        terminate('SIGKILL')
        for (const stream of [helper.stdin, helper.stdout, helper.stderr]) stream.destroy()
      }),
      clock.after(5000, () => finish(null))
    ]
    for (const stream of [helper, helper.stdin, helper.stdout, helper.stderr]) stream.on('error', fail)
    helper.stdout.on('data', chunk => {
      if (settled || uncertain) return
      if (stdout.length + chunk.length > 8192) return fail()
      stdout = Buffer.concat([stdout, chunk])
    })
    helper.stderr.on('data', chunk => {
      errors += chunk.length
      if (errors > 4096) fail()
    })
    helper.once('close', finish)
    try { helper.stdin.end(Buffer.from(hint)) } catch { fail() }
  })
}

// One campaign-wide latch. Persist the unresolved state *before* issue via
// burn, so losing the controller can never make a fresh item eligible.
export function dispatcher({ clock, launchFixture, authenticate, burn, freeze }) {
  let inFlight = false
  let held = false
  let next = 0
  const used = new Set()
  return async function dispatch({ permit, finalCheck }) {
    try {
      requireProof(!held && !inFlight && positives.includes(permit.case) && !used.has(permit.case))
      inFlight = true
      used.add(permit.case)
      const { source, target, id, commit, written, expires } = permit
      requireProof(uuid(source) && uuid(target) && uuid(id) && source !== target)
      requireProof([commit, written, expires].every(t => Number.isSafeInteger(t) && t >= 0))
      const attempt = Object.freeze({ version: 'fixture-1', source, target, id, case: permit.case })
      const deadline = Math.min(commit + 30000, written + 10000, expires)
      requireProof(finalCheck(attempt) === true && !held)
      const issue = clock.now()
      requireProof(issue >= next && commit <= written && written <= issue && deadline - issue >= 6000)
      requireProof(burn(id) === true && !held && clock.now() <= deadline - 6000)
      const helper = launchFixture(['session-message', 'send', '--target', target, '--json'], attempt)
      const outcome = await observeBounded(helper, clock, issue, attempt, authenticate)
      if (held) return 'unknown'
      if (outcome === 'accepted' || outcome === 'deferred') {
        next = issue + Math.max(60000, permit.cooldown ?? 0)
        inFlight = false
      } else {
        held = true
        freeze(outcome)
      }
      return outcome
    } catch {
      held = true
      freeze('unknown')
      return 'unknown'
    }
  }
}
