import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import * as stdio from './runtime/mcp/stdio.js'
import * as direct from './runtime/mcp/server.js'

if (direct.calls !== 1 || stdio.createMcpServer === direct.createMcpServer ||
    stdio.isMcpTransportResult !== direct.isMcpTransportResult ||
    process.execArgv.length) throw Error('tap_target')

const worker = fork(new URL('./worker.js', import.meta.url), [], { silent: true })
const exit = once(worker, 'exit')
const [proof] = await once(worker, 'message')
if (!proof.clean || (await exit)[0] !== 0) throw Error('worker_changed')

const frames = createInterface({ input: process.stdin })
frames.on('line', line => {
  const { method, id, params } = JSON.parse(line)
  if (method === 'notifications/initialized') return
  const result = method === 'initialize'
    ? { protocolVersion: 'fixture', capabilities: { tools: {} } }
    : method === 'tools/list' ? { tools: [{ name: 'h2a_identity_status' }] }
      : stdio.server.callTool(params.name, params.arguments)
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n', err => {
    if (err) process.exitCode = 1
    else if (method === 'initialize') process.send('initialize_written')
    if (method === 'tools/call') {
      frames.close()
      process.stdin.pause()
      process.disconnect()
    }
  })
})
process.send('worker_clean')
process.send(stdio.activate())
