import { pathToFileURL } from 'node:url'

const aliases = new Map([
  ['@firstpick/pi-utils', new URL('./test-shims/firstpick-pi-utils.ts', import.meta.url).href],
  [
    '@earendil-works/pi-coding-agent',
    new URL('./test-shims/pi-coding-agent.ts', import.meta.url).href
  ],
  ['@earendil-works/pi-tui', new URL('./test-shims/pi-tui.ts', import.meta.url).href],
  ['typebox', new URL('./test-shims/typebox.ts', import.meta.url).href]
])

export async function resolve(specifier, context, nextResolve) {
  const mapped = aliases.get(specifier)
  if (mapped) {
    return { url: mapped, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
