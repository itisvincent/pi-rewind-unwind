import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const cwd = mkdtempSync(join(tmpdir(), 'pi-rewind-unwind-live-'))
const child = spawn(
  'cmd.exe',
  ['/c', 'E:\\pnpm\\pi.CMD', '--mode', 'rpc', '--no-session', '--no-approve'],
  {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  }
)

let buf = ''
const pending = new Map()
let seq = 0
const stderrChunks = []
const stdoutChunks = []

child.stdout.setEncoding('utf8')
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => {
  stderrChunks.push(chunk)
})
child.stdout.on('data', (chunk) => {
  stdoutChunks.push(chunk)
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).replace(/\r$/, '')
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.type === 'response' && msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }
})

function send(payload) {
  const id = `req-${++seq}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${payload.type}`)), 20000)
    pending.set(id, (msg) => {
      clearTimeout(timer)
      resolve(msg)
    })
    child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
  })
}

try {
  const commands = await send({ type: 'get_commands' })
  const list = commands.data?.commands ?? []
  const undoish = list.filter((c) => /undo|reverse|rewind/.test(`${c.name} ${c.description ?? ''}`))
  console.log(
    JSON.stringify(
      {
        cwd,
        success: commands.success,
        undoish,
        allExtensionCommands: list
          .filter((c) => c.source === 'extension')
          .map((c) => ({ name: c.name, description: c.description, path: c.path }))
      },
      null,
      2
    )
  )
} catch (error) {
  console.error('ERROR', error.message)
  console.error('stderr', stderrChunks.join('').slice(0, 4000))
  console.error('stdout', stdoutChunks.join('').slice(0, 4000))
  process.exitCode = 1
} finally {
  try {
    child.stdin.end()
  } catch {}
  child.kill()
  rmSync(cwd, { recursive: true, force: true })
}
