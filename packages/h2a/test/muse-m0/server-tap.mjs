import { createMcpServer as real } from './synthetic/dist/runtime/mcp/server.js'
export * from './synthetic/dist/runtime/mcp/server.js'
import { install } from './tap.mjs'

export function createMcpServer(options) {
  const server = real(options)
  install(server, options)
  return server
}
