// Only the synthetic graph is addressable from this offline loader.
const mcp = new URL('./synthetic/dist/runtime/mcp/', import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
  const target = await nextResolve(specifier, context)
  if (context.parentURL !== mcp + 'stdio.js' || specifier !== './server.js') return target
  if (target.url !== mcp + 'server.js') throw Error('tap_target')
  return { url: new URL('./server-tap.mjs', import.meta.url).href, shortCircuit: true }
}
