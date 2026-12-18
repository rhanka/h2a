import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export const same = isDeepStrictEqual
export const sha = bytes => createHash('sha256').update(bytes).digest('hex')
export const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)

export function requireProof(ok, code = 'unknown') {
  if (!ok) throw new Error(code)
}

// JSON.parse checks the grammar, but silently collapses duplicate keys. Walk
// the original tokens too, decoding escapes before comparing member names.
export function decode(bytes, limit = 65536) {
  requireProof(Buffer.byteLength(bytes) <= limit)
  const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(bytes))
  const value = JSON.parse(text)
  const stack = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}\[\]]/g)) {
    if (token === '{' || token === '[') {
      requireProof(stack.length < 48)
      stack.push(new Set())
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1))
      const keys = stack.at(-1)
      requireProof(key !== '__proto__' && !keys.has(key))
      keys.add(key)
    }
  }
  requireProof(value && typeof value === 'object' && !Array.isArray(value))
  return value
}

export function lines(accept, limit = 65536) {
  let tail = Buffer.alloc(0)
  return {
    push(chunk) {
      const data = Buffer.from(chunk)
      let start = 0
      while (start < data.length) {
        const end = data.indexOf(10, start)
        const part = data.subarray(start, end < 0 ? data.length : end)
        requireProof(tail.length + part.length <= limit)
        tail = Buffer.concat([tail, part])
        if (end < 0) break
        const frame = decode(tail, limit)
        tail = Buffer.alloc(0)
        accept(frame)
        start = end + 1
      }
    },
    end() { requireProof(!tail.length) }
  }
}
