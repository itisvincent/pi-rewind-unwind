import { register } from 'node:module'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  readdirSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

register('./live-extension-loader.mjs', pathToFileURL('./live-extension-loader.mjs'))

const cwd = mkdtempSync(join(tmpdir(), 'pi-rewind-unwind-harness-'))
const stateDir = join(cwd, 'state')
mkdirSync(stateDir, { recursive: true })
process.env.PI_REVERSE_LAST_STATE_DIR = stateDir

const target = join(cwd, 'note.txt')
writeFileSync(target, 'before\n', 'utf8')

const handlers = new Map()
const commands = new Map()
const tools = new Map()
let leafId = 'assistant-leaf'
const sessionId = 'live-session'
const entries = [{ id: 'root', type: 'message', message: { role: 'user', timestamp: Date.now() } }]

const ctx = {
  cwd,
  sessionManager: {
    getSessionId: () => sessionId,
    getLeafId: () => leafId,
    getEntries: () => entries,
    getBranch: () => entries
  },
  ui: {
    notify(message, type) {
      console.log(`[notify:${type ?? 'info'}] ${message}`)
    },
    async confirm() {
      return false
    }
  }
}

const pi = {
  on(event, handler) {
    handlers.set(event, handler)
  },
  appendEntry(customType, data) {
    leafId = `${customType}-${Date.now()}`
    entries.push({ id: leafId, type: 'custom', customType, data })
  },
  registerCommand(name, command) {
    commands.set(name, command)
  },
  registerTool(tool) {
    tools.set(tool.name, tool)
  }
}

const mod = await import(
  pathToFileURL(join('E:/Workspace/programming/javascript/orca/pi-rewind-unwind/index.ts')).href
)
mod.default(pi)

await handlers.get('session_start')({}, ctx)
await handlers.get('tool_call')(
  {
    toolCallId: 'write-1',
    toolName: 'write',
    input: { path: 'note.txt' }
  },
  ctx
)
writeFileSync(target, 'after\n', 'utf8')
await handlers.get('tool_result')({ toolCallId: 'write-1', isError: false }, ctx)

const afterWrite = readFileSync(target, 'utf8')
const undo = commands.get('undo')
if (!undo) {
  throw new Error(`undo command missing; registered=${[...commands.keys()].join(',')}`)
}
await undo.handler('1', {
  ...ctx,
  hasUI: false,
  async waitForIdle() {}
})
const afterUndo = existsSync(target) ? readFileSync(target, 'utf8') : '<missing>'

console.log(
  JSON.stringify(
    {
      registeredCommands: [...commands.keys()],
      registeredTools: [...tools.keys()],
      afterWrite,
      afterUndo,
      restored: afterUndo === 'before\n',
      stateFiles: existsSync(stateDir) ? readdirSync(stateDir) : []
    },
    null,
    2
  )
)

rmSync(cwd, { recursive: true, force: true })
