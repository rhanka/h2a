import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createMcpServer, isMcpTransportResult } from './server.js'

export { createMcpServer, isMcpTransportResult }
let ctl
export const server = createMcpServer({
  get identity() {
    if (!ctl) throw Error('early_snapshot')
    return ctl
  },
  getSendContext: () => ctl.signer()
})

// Only the public row crosses the fixture IPC channel.
export function activate() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const status = { state: 'identity_ready', signingAvailable: true, instance: 'muse:s',
    sessionId: randomUUID(), attemptId: randomUUID() }
  const signer = { instance: status.instance, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
  ctl = { status: () => status, signer: () => signer }
  return { ...status, spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }
}
