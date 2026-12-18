// Independent of h2a, its resolver, key store, read path and canonicalizer.
import { verify } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync,
  readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { decode, requireProof, same, sha, uuid } from './bounded.mjs'

export function canonical(value) {
  return Buffer.from(JSON.stringify(value, (_, item) => {
    if (typeof item === 'number') requireProof(Number.isFinite(item))
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
  }))
}

export function activeKey(keys, pin) {
  requireProof(keys.length === 1 && keys[0].active === true, 'signer_missing')
  const { publicKey } = keys[0]
  requireProof(publicKey.type === 'public' && publicKey.asymmetricKeyType === 'ed25519' &&
    sha(publicKey.export({ type: 'spki', format: 'der' })) === pin, 'signer_missing')
  return publicKey
}

function directory(path) {
  const stat = lstatSync(path)
  requireProof(stat.isDirectory() && stat.uid === process.getuid() && realpathSync(path) === path)
  return readdirSync(path)
}

function file(root, recipient, id) {
  directory(root)
  const inbox = join(root, 'inbox')
  // M0 uses isolated stores and canonical ASCII labels. Reject mail anywhere
  // else, including raw-case, legacy alias and conflicting copies.
  const segment = recipient.replaceAll(':', '__')
  const dirs = directory(inbox)
  requireProof(dirs.includes(segment))
  const name = id.replaceAll(':', '__') + '.json'
  for (const dir of dirs) {
    requireProof(same(directory(join(inbox, dir)), dir === segment ? [name] : []))
  }
  const path = join(inbox, segment, name)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    requireProof(s.uid === process.getuid() && s.isFile() && s.nlink === 1 && s.size <= 65536)
    const bytes = readFileSync(fd)
    requireProof(bytes.length === s.size && lstatSync(path).ino === s.ino)
    return { envelope: decode(bytes), hash: sha(bytes), ino: s.ino, dev: s.dev }
  } finally {
    closeSync(fd)
  }
}

const instance = /^muse:[a-z0-9-]+(?::[a-z0-9-]+)*$/

// Called before accepting the write. Capture only digests for later comparisons.
// A shared seen set spans cases. A failed check permanently invalidates the item.
export function committed({ root, sender, recipient, token, pin, keys, seen, since, now }, result) {
  const check = ok => requireProof(ok, 'read_mismatch')
  check(instance.test(sender) && instance.test(recipient) && sender !== recipient)
  check(result.ok === true && result.from === sender && result.requestedRecipient === recipient &&
    result.recipient === recipient && result.recipientLive === true && result.freshSessions === 1 &&
    result.dormant === false && !result.error)
  const { signatures, ...view } = result.envelope
  const { id, createdAt, actor, body, target } = view
  check(id.startsWith('env:send:') && uuid(id.slice(9)) && !seen.has(id))
  seen.add(id)
  check(view.protocol === 'sentropic.h2a' && view.version === '0.1' && view.type === 'event' &&
    actor.instance === sender && same(target, { instance: recipient }) &&
    same(body, { kind: 'message', topic: 'MESSAGE', text: token }) &&
    Date.parse(createdAt) >= since && Date.parse(createdAt) <= now)
  check(signatures.length === 1 && signatures[0].by === sender && signatures[0].alg === 'ed25519')
  const signature = Buffer.from(signatures[0].value, 'base64')
  check(signature.toString('base64') === signatures[0].value &&
    verify(null, canonical(view), activeKey(keys(), pin), signature))
  const digest = sha(canonical(result.envelope))
  function inspect() {
    activeKey(keys(), pin)
    const { envelope, ...stamp } = file(root, recipient, id)
    check(sha(canonical(envelope)) === digest)
    return stamp
  }
  const original = inspect()
  let valid = true
  let read = false
  return {
    id, digest,
    confirm(response) {
      check(valid && !read)
      valid = false
      check(same(Object.keys(response), ['envelopes']) && response.envelopes.length === 1 &&
        sha(canonical(response.envelopes[0])) === digest && same(original, inspect()))
      read = valid = true
    },
    recheck(expectRead) {
      check(valid)
      valid = false
      check(read === expectRead && same(original, inspect()))
      valid = true
    }
  }
}
