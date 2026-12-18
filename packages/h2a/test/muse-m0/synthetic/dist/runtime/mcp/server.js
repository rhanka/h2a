export const isMcpTransportResult = () => false
export let calls = 0
export function createMcpServer(options) {
  calls++
  return {
    notifications: {}, sessions: {},
    callTool(name) {
      if (name !== 'h2a_identity_status') throw Error('unexpected_tool')
      const value = { ...options.identity.status(), root: process.env.H2A_ROOT, workspaceRoot: process.cwd() }
      return { content: [{ type: 'text', text: JSON.stringify(value) }] }
    }
  }
}
