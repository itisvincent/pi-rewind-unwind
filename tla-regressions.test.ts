import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsHooks = vi.hoisted(() => ({
  renameSync: undefined as
    | ((
        src: fs.PathLike,
        dst: fs.PathLike,
        actual: typeof fs.renameSync
      ) => void)
    | undefined,
  writeFileSync: undefined as
    | ((
        file: fs.PathOrFileDescriptor,
        data: string | NodeJS.ArrayBufferView,
        options: fs.WriteFileOptions | undefined,
        actual: typeof fs.writeFileSync
      ) => void)
    | undefined
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: (src: fs.PathLike, dst: fs.PathLike) =>
      fsHooks.renameSync ? fsHooks.renameSync(src, dst, actual.renameSync) : actual.renameSync(src, dst),
    writeFileSync: (
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions
    ) =>
      fsHooks.writeFileSync
        ? fsHooks.writeFileSync(file, data, options, actual.writeFileSync)
        : actual.writeFileSync(file, data, options)
  }
})

import reverseLastExtension from './index'
import {
  captureTurnLeafId,
  ensureLegacyHistory,
  recordCapturedOperation,
  snapshotChangedFiles,
  undoRecentOperations,
  undoSelectedOperations,
  undoTurnLeafId
} from './reverse-last-capture'
import { selectOperationsFromUI } from './reverse-last-picker'
import {
  adoptCurrentDiskPaths,
  applyTreeFileCheckoutDetailed,
  computeStackFromHistory,
  desiredFileState,
  findOutsideDeletions,
  findUntrackedDiskEdits,
  getBranchEntryIds,
  isOutsideDeletion,
  loadState,
  MAX_STACK,
  pruneHistory,
  readFileSnapshot,
  readTextFile,
  rebuildStackFromHistory,
  removeEmptyParentDirs,
  saveState,
  TreeCheckoutError,
  type FileBaseline,
  type SessionEntryLike,
  type SessionUndoState,
  type UndoOperation
} from './reverse-last-state'

function makeOp(
  id: string,
  absPath: string,
  previous: { exists: boolean; content?: string; encoding?: 'utf8' | 'base64' },
  after?: { exists: boolean; content?: string; encoding?: 'utf8' | 'base64' },
  extra?: Partial<UndoOperation>
): UndoOperation {
  return {
    id,
    toolName: 'write',
    timestamp: Date.now(),
    files: [
      {
        absPath,
        previousExists: previous.exists,
        previousContent: previous.content,
        previousEncoding: previous.encoding,
        afterExists: after?.exists,
        afterContent: after?.content,
        afterEncoding: after?.encoding
      }
    ],
    ...extra
  }
}

type EventHandler = (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
type CommandHandler = { handler: (args: string, ctx: unknown) => Promise<void> }
type ToolHandler = {
  execute: (
    toolCallId: string,
    params: { count?: number },
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>
}

function createHarness(options: {
  cwd: string
  sessionId?: string
  hasUI?: boolean
  initialEntries?: SessionEntryLike[]
  initialLeafId?: string | null
  confirmImpl?: (title: string, message: string) => Promise<boolean>
  setWidgetImpl?: (key: string, content: string[] | undefined) => void
  onTerminalInputImpl?: (
    handler: (data: string) => { consume?: boolean; data?: string } | undefined
  ) => () => void
}) {
  const handlers = new Map<string, EventHandler>()
  const commands = new Map<string, CommandHandler>()
  const tools = new Map<string, ToolHandler>()
  const notifications: Array<{ message: string; type?: string }> = []
  const confirmTitles: string[] = []
  const entries: SessionEntryLike[] = options.initialEntries
    ? [...options.initialEntries]
    : [{ id: 'root', type: 'message', message: { role: 'user', timestamp: 1000 } }]
  let branch: SessionEntryLike[] = [...entries]
  let leafId: string | null =
    options.initialLeafId !== undefined
      ? options.initialLeafId
      : (entries[entries.length - 1]?.id ?? null)
  let sessionId = options.sessionId ?? 'test-session'
  let appendCounter = 0

  const makeCtx = (overrides?: Partial<{ hasUI: boolean; sessionId: string }>) => ({
    cwd: options.cwd,
    hasUI: overrides?.hasUI ?? options.hasUI ?? false,
    waitForIdle: async () => {},
    sessionManager: {
      getSessionId: () => overrides?.sessionId ?? sessionId,
      getLeafId: () => leafId,
      getEntries: () => entries,
      getBranch: () => branch
    },
    ui: {
      notify(message: string, type?: 'info' | 'warning' | 'error') {
        notifications.push({ message, type })
      },
      async confirm(title: string, message: string) {
        confirmTitles.push(title)
        if (options.confirmImpl) {
          return options.confirmImpl(title, message)
        }
        return true
      },
      setWidget: options.setWidgetImpl,
      onTerminalInput: options.onTerminalInputImpl
    }
  })

  reverseLastExtension({
    on(event: string, handler: EventHandler) {
      handlers.set(event, handler)
    },
    appendEntry(customType: string, data?: unknown) {
      appendCounter += 1
      const id = `ext-${appendCounter}`
      const entry: SessionEntryLike = {
        id,
        parentId: leafId,
        type: 'custom',
        customType,
        timestamp: Date.now() + appendCounter,
        ...(data && typeof data === 'object' ? {} : {})
      }
      entries.push(entry)
      branch.push(entry)
      leafId = id
    },
    registerCommand(name: string, command: CommandHandler) {
      commands.set(name, command)
    },
    registerTool(tool: ToolHandler & { name: string }) {
      tools.set(tool.name, tool)
    }
  } as never)

  return {
    handlers,
    commands,
    tools,
    notifications,
    confirmTitles,
    entries,
    getBranch: () => branch,
    setBranch: (next: SessionEntryLike[]) => {
      branch = next
      leafId = next[next.length - 1]?.id ?? null
    },
    getLeafId: () => leafId,
    setLeafId: (next: string | null) => {
      leafId = next
    },
    setSessionId: (next: string) => {
      sessionId = next
    },
    makeCtx
  }
}

describe('TLA+ & Static regressions', () => {
  const dirs: string[] = []
  const origStateDir = process.env.PI_REWIND_UNWIND_STATE_DIR
  const origLegacyEnv = process.env.PI_REVERSE_LAST_STATE_DIR
  const origAgentDir = process.env.PI_AGENT_DIR

  afterEach(() => {
    fsHooks.renameSync = undefined
    fsHooks.writeFileSync = undefined
    vi.restoreAllMocks()
    if (origStateDir === undefined) {
      delete process.env.PI_REWIND_UNWIND_STATE_DIR
    } else {
      process.env.PI_REWIND_UNWIND_STATE_DIR = origStateDir
    }
    if (origLegacyEnv === undefined) {
      delete process.env.PI_REVERSE_LAST_STATE_DIR
    } else {
      process.env.PI_REVERSE_LAST_STATE_DIR = origLegacyEnv
    }
    if (origAgentDir === undefined) {
      delete process.env.PI_AGENT_DIR
    } else {
      process.env.PI_AGENT_DIR = origAgentDir
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function setupTempWorkspace() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-reg-'))
    const agentDir = path.join(cwd, '.agent')
    const stateDir = path.join(agentDir, 'state', 'rewind-unwind')
    fs.mkdirSync(stateDir, { recursive: true })
    dirs.push(cwd)
    process.env.PI_AGENT_DIR = agentDir
    delete process.env.PI_REWIND_UNWIND_STATE_DIR
    delete process.env.PI_REVERSE_LAST_STATE_DIR
    return { cwd, agentDir, stateDir }
  }

  // --- P0 ---

  it('P0-1: Pi rewind deletion does not trigger false "Files deleted outside pi" prompt', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'created.ts')
    const rootEntry: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({ cwd, initialEntries: [rootEntry, nA], confirmImpl: async () => true })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'created.ts' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)
    expect(fs.existsSync(absPath)).toBe(true)

    // Jump back to root: Pi itself deletes created.ts
    h.setBranch([rootEntry])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(false)

    // Jump forward back to nA: must prompt "Restore files?", NOT "Files deleted outside pi"
    h.confirmTitles.length = 0
    h.setBranch([rootEntry, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toEqual(['Restore files?'])
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v1')
  })

  it('P0-2: selective undo rebases later op previousContent so full undo restores initial disk', () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'file.txt')
    fs.writeFileSync(absPath, 'v2', 'utf8')
    const op1 = makeOp('op1', absPath, { exists: false }, { exists: true, content: 'v1' })
    const op2 = makeOp('op2', absPath, { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
    const state: SessionUndoState = {
      stack: [op1, op2],
      diskStack: [op1, op2],
      history: [
        { type: 'capture', entryId: 'n1', operation: op1 },
        { type: 'capture', entryId: 'n1', operation: op2 }
      ],
      baselines: { [absPath]: { exists: false } }
    }

    const r1 = undoSelectedOperations(state, cwd, new Set(['op1']), 'n1')
    expect(r1.steps).toBe(1)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0]?.files[0]?.previousExists).toBe(false)

    const r2 = undoRecentOperations(state, cwd, 1, 'n1')
    expect(r2.steps).toBe(1)
    expect(state.stack).toEqual([])
    expect(fs.existsSync(absPath)).toBe(false)
  })

  it('P0-3: session_tree resets turnLeafId preventing cross-branch capture leaks', async () => {
    const { cwd } = setupTempWorkspace()
    const fileA = path.join(cwd, 'a.txt')
    const fileB = path.join(cwd, 'b.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const asstA: SessionEntryLike = { id: 'asstA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const asstB: SessionEntryLike = { id: 'asstB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const h = createHarness({
      cwd,
      initialEntries: [root, asstA],
      confirmImpl: async () => false
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tcA', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(fileA, 'fromA', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tcA', isError: false }, ctx)

    // Jump to branch B mid-turn without turn_end
    h.setBranch([root, asstB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'asstA', newLeafId: 'asstB' }, ctx)

    await h.handlers.get('tool_call')?.({ toolCallId: 'tcB', toolName: 'write', input: { path: 'b.txt' } }, ctx)
    fs.writeFileSync(fileB, 'fromB', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tcB', isError: false }, ctx)

    const saved = loadState('test-session')
    const onA = computeStackFromHistory(saved, { getBranch: () => [root, asstA], getEntries: () => [root, asstA] })
    const onB = computeStackFromHistory(saved, { getBranch: () => [root, asstB], getEntries: () => [root, asstB] })
    expect(onA.map((o) => o.id)).toEqual(['tcA'])
    expect(onB.map((o) => o.id)).toEqual(['tcB'])
  })

  it('P0-4 & P0-5: concurrent write/edit tool calls keep coherent snapshot chain and accurate /undo', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'shared.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    // Both start before either writes
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'shared.txt' } }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc2', toolName: 'edit', input: { path: 'shared.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    fs.writeFileSync(absPath, 'v2', 'utf8')
    // Results arrive (even out of order)
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc2', isError: false }, ctx)
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    const saved = loadState('test-session')
    for (let i = 1; i < saved.stack.length; i++) {
      expect(saved.stack[i]!.files[0]!.previousContent).toBe(saved.stack[i - 1]!.files[0]!.afterContent)
    }
    expect(saved.stack[saved.stack.length - 1]?.files[0]?.afterContent).toBe('v2')

    await h.commands.get('undo')?.handler(String(saved.stack.length), ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
  })

  it('P0-6 & P0-7: stale session_tree confirm aborts on session switch and re-entrant /tree jump', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'f.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const resolvers: Array<(v: boolean) => void> = []

    const h = createHarness({
      cwd,
      sessionId: 'S1',
      initialEntries: [root, nA],
      confirmImpl: async () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve)
        })
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'f.txt' } }, ctx)
    fs.writeFileSync(absPath, 'vA', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // P0-7: Re-entrant tree jump overwrites generation; stale confirm must abort
    h.setBranch([root])
    const jump1 = h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(resolvers).toHaveLength(1)

    h.setBranch([root, nB])
    const jump2 = h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    // Resolve stale first prompt -> must NOT overwrite disk or commit stale state
    resolvers[0]!(true)
    await jump1
    expect(fs.readFileSync(absPath, 'utf8')).toBe('vA')
    if (resolvers[1]) {
      resolvers[1]!(false)
    }
    await jump2

    // P0-6: Session switch while awaiting confirm aborts stale handler
    h.setBranch([root])
    const jump3 = h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
    h.setSessionId('S2')
    await h.handlers.get('session_start')?.({}, h.makeCtx())
    resolvers[resolvers.length - 1]!(true)
    await jump3
    expect(fs.readFileSync(absPath, 'utf8')).toBe('vA')
    expect(loadState('S2').stack).toEqual([])
  })

  it('P0-8 & P1-12: saveState preserves .bak recovery, uses unique .tmp, and avoids legacy resurrection', () => {
    const { agentDir, stateDir } = setupTempWorkspace()
    const legacyDir = path.join(agentDir, 'state', 'reverse-last')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyPath = path.join(legacyDir, 's-atomic.json')
    const mainPath = path.join(stateDir, 's-atomic.json')

    const legacyOp = makeOp('legacy-op', '/repo/a.ts', { exists: false }, { exists: true, content: 'leg' })
    const modernOp = makeOp('modern-op', '/repo/a.ts', { exists: false }, { exists: true, content: 'mod' })
    fs.writeFileSync(legacyPath, JSON.stringify({ stack: [legacyOp], history: [] }), 'utf8')

    // First durable save removes stale legacy file
    saveState('s-atomic', { stack: [modernOp], history: [] })
    expect(fs.existsSync(mainPath)).toBe(true)
    expect(fs.existsSync(legacyPath)).toBe(false)
    expect(fs.readdirSync(stateDir).filter((n) => n.endsWith('.tmp'))).toEqual([])

    // Simulate renameSync failing once so saveState exercises .bak path
    let failCount = 0
    fsHooks.renameSync = (src, dst, actualRename) => {
      if (String(dst) === mainPath && failCount === 0) {
        failCount += 1
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      actualRename(src, dst)
    }

    const modernOp2 = makeOp('modern-op-2', '/repo/a.ts', { exists: false }, { exists: true, content: 'mod2' })
    saveState('s-atomic', { stack: [modernOp2], history: [] })
    fsHooks.renameSync = undefined
    expect(fs.existsSync(`${mainPath}.bak`)).toBe(true)
    expect(loadState('s-atomic').stack.map((o) => o.id)).toEqual(['modern-op-2'])

    // Even if main vanishes after crash, loadState recovers from .bak (never empty or legacy)
    fs.rmSync(mainPath)
    expect(loadState('s-atomic').stack.map((o) => o.id)).toEqual(['modern-op'])

    // Even if both main and .bak vanish, loadState recovers from a valid unique .tmp
    fs.rmSync(`${mainPath}.bak`)
    fs.writeFileSync(
      `${mainPath}.999.uuid-1.tmp`,
      JSON.stringify({ stack: [modernOp2], history: [] }),
      'utf8'
    )
    expect(loadState('s-atomic').stack.map((o) => o.id)).toEqual(['modern-op-2'])
  })

  // --- P1 ---

  it('P1-1: dropped tool_result is cleared at turn_end so /undo and /tree recover', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'a.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // Dropped tool_result
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc-dropped', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v1') // blocked while pending

    await h.handlers.get('turn_end')?.({}, ctx)
    expect(h.notifications.some((n) => n.message.includes('orphaned pending'))).toBe(true)

    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
  })

  it('P1-2: external revert matching a historical snapshot still prompts "Untracked file edits"', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'doc.txt')
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async (title) => title !== 'Untracked file edits'
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'doc.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // User externally reverts file back to historical snapshot 'ext'
    fs.writeFileSync(absPath, 'ext', 'utf8')
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toContain('Untracked file edits')
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')
  })

  it('P1-2b: consenting overwrite when plan is no-op retains diskStack guard on next /tree jump', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'revert.txt')
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    let callIdx = 0
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async () => {
        callIdx += 1
        // Allow overwrite on jump to root (plan is no-op), decline on subsequent jump back to nA
        return callIdx === 1
      }
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'revert.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    fs.writeFileSync(absPath, 'ext', 'utf8')
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    // Even without stat mismatch, diskStack kept tc1 so jumping back to nA still prompts
    const saved = loadState('test-session')
    expect(saved.diskStack?.map((o) => o.id)).toEqual(['tc1'])

    h.confirmTitles.length = 0
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toContain('Untracked file edits')
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')
  })

  it('P1-2c: pinned outside deletion retains diskStack so external recreate with baseline still prompts', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'pin-recreate.txt')
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async () => false
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'pin-recreate.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    fs.rmSync(absPath)
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(loadState('test-session').pins).toEqual([absPath])
    expect(loadState('test-session').diskStack?.map((o) => o.id)).toEqual(['tc1'])

    // External recreate with baseline content 'ext'
    fs.writeFileSync(absPath, 'ext', 'utf8')
    h.confirmTitles.length = 0
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toContain('Untracked file edits')
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')
  })

  it('P1-2d: diskMeta stat check catches external delete+recreate with identical baseline bytes', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'stat-check.txt')
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    let allowOverwrite = true
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async (title) => (title === 'Untracked file edits' ? allowOverwrite : true)
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'stat-check.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // Jump to root: Pi restores 'ext' and records diskMeta stat
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')

    // External delete + recreate with identical bytes and shifted mtime
    fs.rmSync(absPath)
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const future = new Date(Date.now() + 10_000)
    fs.utimesSync(absPath, future, future)

    allowOverwrite = false
    h.confirmTitles.length = 0
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toContain('Untracked file edits')
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')
  })

  it('P1-3: declining /tree restore preserves diskStack so retrying restores disk', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'note.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    let restoreAnswer = false
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async () => restoreAnswer
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'note.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // Decline restore on jump to root
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(true)
    expect(loadState('test-session').diskStack).toHaveLength(1)

    // Retry jump to root with Yes: disk must now be restored (deleted)
    restoreAnswer = true
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(false)
  })

  it('P1-4: keeping untracked disk edits does not mutate other branches history snapshots', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'shared.ts')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async (title) => title !== 'Untracked file edits'
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tcA', toolName: 'write', input: { path: 'shared.ts' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tcA', isError: false }, ctx)

    // External edit then jump to root choosing Keep current files
    fs.writeFileSync(absPath, 'ext', 'utf8')
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)

    const saved = loadState('test-session')
    const cap = saved.history.find((r) => r.type === 'capture')
    expect(cap?.type === 'capture' ? cap.operation.files[0]?.afterContent : undefined).toBe('v1')
    expect(saved.adopted?.[absPath]?.content).toBe('ext')

    // Branch-safe helper directly
    adoptCurrentDiskPaths(saved, [absPath])
    expect(cap?.type === 'capture' ? cap.operation.files[0]?.afterContent : undefined).toBe('v1')
  })

  it('P1-5: MAX_STACK eviction preserves per-file initial baseline for full LIFO round-trip', () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'many.txt')
    const state: SessionUndoState = { stack: [], history: [] }
    let prev: string | undefined = undefined

    for (let i = 1; i <= MAX_STACK + 5; i++) {
      const next = `v${i}`
      recordCapturedOperation(
        state,
        makeOp(
          `op-${i}`,
          absPath,
          { exists: prev !== undefined, content: prev },
          { exists: true, content: next }
        ),
        'n1'
      )
      prev = next
    }
    fs.writeFileSync(absPath, prev!, 'utf8')
    expect(state.stack).toHaveLength(MAX_STACK)
    expect(state.baselines?.[absPath]).toEqual({ exists: false })

    undoRecentOperations(state, cwd, MAX_STACK, 'n1')
    expect(state.stack).toEqual([])
    expect(fs.existsSync(absPath)).toBe(false)
  })

  it('P1-6: undoSelectedOperations blocks ghost no-op on outside-deleted file unless allowed', () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'gone.txt')
    const op = makeOp('op1', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const state: SessionUndoState = { stack: [op], diskStack: [op], history: [] }

    const blocked = undoSelectedOperations(state, cwd, new Set(['op1']), 'n1')
    expect(blocked.steps).toBe(0)
    expect(blocked.blocked?.outsideDeleted).toEqual([absPath])
    expect(state.stack).toHaveLength(1)

    const allowed = undoSelectedOperations(state, cwd, new Set(['op1']), 'n1', {
      allowOutsideDeletions: true
    })
    expect(allowed.steps).toBe(1)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
    expect(state.stack).toEqual([])
  })

  it('P1-7 & P1-8: /undo and undo_files protect untracked edits and pinned-deleted files, pruning pins on restore', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'p.txt')
    // File was deleted outside pi and pinned as deleted
    const op = makeOp('op1', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const state: SessionUndoState = {
      stack: [op],
      diskStack: [op],
      history: [{ type: 'capture', entryId: 'root', operation: op }],
      pins: [absPath]
    }
    saveState('test-session', state)

    // P1-8: Pinned-deleted file blocked by default, recreated and unpinned when allowed
    const blockedPin = undoRecentOperations(state, cwd, 1, 'root')
    expect(blockedPin.steps).toBe(0)
    expect(blockedPin.blocked?.pinned).toEqual([absPath])
    expect(state.pins).toEqual([absPath])

    const unpinned = undoRecentOperations(state, cwd, 1, 'root', {
      allowPinned: true,
      allowOutsideDeletions: true
    })
    expect(unpinned.steps).toBe(1)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
    expect(state.pins).toEqual([])

    // P1-7: undo_files throws on untracked edit without mutating disk or stack
    const h = createHarness({ cwd, sessionId: 'test-session-untracked' })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'p.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)
    fs.writeFileSync(absPath, 'external', 'utf8')

    await expect(h.tools.get('undo_files')!.execute('u1', { count: 1 }, null, null, ctx)).rejects.toThrow(
      /untracked/i
    )
    expect(fs.readFileSync(absPath, 'utf8')).toBe('external')
    expect(loadState('test-session-untracked').stack).toHaveLength(1)
  })

  it('P1-9: /tree jump to assistant leaf does not resurrect undone operations', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'u.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const asstA: SessionEntryLike = { id: 'asstA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({ cwd, initialEntries: [root, asstA] })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'u.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')

    const saved = loadState('test-session')
    const atAsst = computeStackFromHistory(saved, {
      getBranch: () => [root, asstA],
      getEntries: () => [root, asstA]
    })
    expect(atAsst).toEqual([])
  })

  it('P1-10 & P1-11: session_tree and /undo picker abort if a tool call starts during await', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'race.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }

    let resolveConfirm!: (v: boolean) => void
    let termHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined
    const h = createHarness({
      cwd,
      hasUI: true,
      initialEntries: [root, nA],
      confirmImpl: async () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve
        }),
      setWidgetImpl: () => {},
      onTerminalInputImpl: (fn) => {
        termHandler = fn
        return () => {}
      }
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'race.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // P1-10: tool_call starts while session_tree awaits confirm
    h.setBranch([root])
    const treePromise = h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc2', toolName: 'write', input: { path: 'race.txt' } }, ctx)
    fs.writeFileSync(absPath, 'vTool', 'utf8')
    resolveConfirm(true)
    await treePromise
    expect(fs.readFileSync(absPath, 'utf8')).toBe('vTool')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc2', isError: false }, ctx)

    // P1-11: tool_call starts while /undo picker is open
    h.setBranch([root, nA])
    const undoPromise = h.commands.get('undo')?.handler('', ctx)
    await new Promise((r) => setTimeout(r, 10))
    expect(termHandler).toBeDefined()
    termHandler!(' ')
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc3', toolName: 'write', input: { path: 'race.txt' } }, ctx)
    fs.writeFileSync(absPath, 'vTool2', 'utf8')
    termHandler!('enter')
    await undoPromise
    expect(fs.readFileSync(absPath, 'utf8')).toBe('vTool2')
  })

  it('P1-13, P1-14 & P1-15: mid-operation I/O failure preserves un-reverted ops, persists progress, and avoids split-brain', () => {
    const { cwd } = setupTempWorkspace()
    const f1 = path.join(cwd, 'f1.txt')
    const f2 = path.join(cwd, 'f2.txt')
    fs.writeFileSync(f1, 'a1', 'utf8')
    fs.writeFileSync(f2, 'b1', 'utf8')
    const op1 = makeOp('op1', f1, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const op2 = makeOp('op2', f2, { exists: true, content: 'b0' }, { exists: true, content: 'b1' })
    const state: SessionUndoState = {
      stack: [op1, op2],
      diskStack: [op1, op2],
      history: [
        { type: 'capture', entryId: 'n1', operation: op1 },
        { type: 'capture', entryId: 'n1', operation: op2 }
      ]
    }

    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === f1 && String(data) === 'a0') {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      }
      return actualWrite(p, data, enc)
    }

    expect(() => undoRecentOperations(state, cwd, 2, 'n1')).toThrow('EACCES')
    fsHooks.writeFileSync = undefined
    // op2 succeeded and was recorded; op1 failed and remained on stack
    expect(fs.readFileSync(f2, 'utf8')).toBe('b0')
    expect(fs.readFileSync(f1, 'utf8')).toBe('a1')
    expect(state.stack.map((o) => o.id)).toEqual(['op1'])
    expect(state.history.at(-1)).toMatchObject({ type: 'undo', operationIds: ['op2'] })

    rebuildStackFromHistory(state, { getBranch: () => [{ id: 'n1' }], getEntries: () => [{ id: 'n1' }] })
    expect(state.stack.map((o) => o.id)).toEqual(['op1'])

    // P1-15: applyTreeFileCheckoutDetailed rolls back f2 when f1 fails
    fs.writeFileSync(f1, 'a1', 'utf8')
    fs.writeFileSync(f2, 'b1', 'utf8')
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === f1 && String(data) === 'a0') {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      return actualWrite(p, data, enc)
    }

    let caught: unknown
    try {
      applyTreeFileCheckoutDetailed([op2, op1], [], cwd)
    } catch (err) {
      caught = err
    }
    fsHooks.writeFileSync = undefined
    expect(caught).toBeInstanceOf(TreeCheckoutError)
    expect((caught as TreeCheckoutError).rolledBack).toBe(true)
    expect(fs.readFileSync(f2, 'utf8')).toBe('b1')
    expect(fs.readFileSync(f1, 'utf8')).toBe('a1')
  })

  // --- P2 ---

  it('P2-1: isError tool_result still captures partial disk writes', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'partial.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc-err', toolName: 'write', input: { path: 'partial.txt' } }, ctx)
    fs.writeFileSync(absPath, 'partial', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc-err', isError: true }, ctx)

    const saved = loadState('test-session')
    expect(saved.stack).toHaveLength(1)
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
  })

  it('P2-2: legacy-state /undo runs ensureLegacyHistory so /tree before undo restores op', () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'leg.txt')
    fs.writeFileSync(absPath, 'v1', 'utf8')
    const op = makeOp('op1', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const state: SessionUndoState = { stack: [op], history: [] }

    ensureLegacyHistory(state)
    expect(state.history).toHaveLength(1)
    undoRecentOperations(state, cwd, 1, 'undo-leaf')
    expect(state.stack).toEqual([])
    const beforeUndo = computeStackFromHistory(state, {
      getBranch: () => [{ id: 'root' }],
      getEntries: () => [{ id: 'root' }, { id: 'undo-leaf' }]
    })
    expect(beforeUndo.map((o) => o.id)).toEqual(['op1'])
  })

  // --- Static Findings ---

  it('Static #1: readTextFile distinguishes ENOENT from EACCES/EISDIR and preserves binary bytes', () => {
    const { cwd } = setupTempWorkspace()
    const missing = path.join(cwd, 'missing.txt')
    expect(readTextFile(missing)).toBeUndefined()
    expect(readFileSnapshot(missing)).toEqual({ kind: 'missing' })

    const dirPath = path.join(cwd, 'adir')
    fs.mkdirSync(dirPath)
    expect(readFileSnapshot(dirPath).kind).toBe('unreadable')
    expect(() => readTextFile(dirPath)).toThrow()

    const binPath = path.join(cwd, 'data.bin')
    const raw = Buffer.from([0x00, 0xff, 0x01, 0xfe, 0x42])
    fs.writeFileSync(binPath, raw)
    const snap = readFileSnapshot(binPath)
    expect(snap.kind).toBe('ok')
    if (snap.kind === 'ok') {
      expect(snap.encoding).toBe('base64')
      const changed = snapshotChangedFiles([
        { absPath: binPath, previousExists: false }
      ])
      expect(changed[0]?.afterEncoding).toBe('base64')
      expect(Buffer.from(changed[0]!.afterContent!, 'base64').equals(raw)).toBe(true)
    }
  })

  it('Static #2: cross-session tool_result is rejected before recording into the new session', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'cross.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd, sessionId: 'S1' })

    await h.handlers.get('session_start')?.({}, h.makeCtx())
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'cross.txt' } }, h.makeCtx())
    fs.writeFileSync(absPath, 'v1', 'utf8')

    // Session ID changes on tool_result without session_start
    h.setSessionId('S2')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, h.makeCtx())
    expect(loadState('S2').stack).toEqual([])
  })

  it('Static #3: pruneHistory preserves inactive branch captures beyond MAX_HISTORY', () => {
    const inactive = {
      type: 'capture' as const,
      entryId: 'branch-B',
      operation: makeOp('op-b', '/repo/b.ts', { exists: false }, { exists: true, content: 'b' })
    }
    const active = Array.from({ length: 12 }, (_, i) => ({
      type: 'capture' as const,
      entryId: 'branch-A',
      operation: makeOp(`op-a-${i}`, '/repo/a.ts', { exists: false }, { exists: true, content: `a${i}` })
    }))
    const pruned = pruneHistory([inactive, ...active], new Set(['branch-A']), 10)
    expect(pruned).toHaveLength(10)
    expect(pruned.some((r) => r.type === 'capture' && r.operation.id === 'op-b')).toBe(true)
  })

  it('Static #4: unscoped modern captures do not leak across branches and getBranch fallback uses parentId', () => {
    const unscoped = makeOp('u1', '/repo/u.ts', { exists: false }, { exists: true, content: 'u' })
    const state: SessionUndoState = {
      stack: [],
      history: [{ type: 'capture', operation: unscoped }]
    }
    const stack = computeStackFromHistory(state, {
      getBranch: () => [{ id: 'branch-x' }],
      getEntries: () => [{ id: 'branch-x' }, { id: 'branch-y' }]
    })
    expect(stack).toEqual([])

    const ids = getBranchEntryIds({
      getLeafId: () => 'a2',
      getEntries: () => [
        { id: 'root', parentId: null },
        { id: 'a1', parentId: 'root' },
        { id: 'b1', parentId: 'root' },
        { id: 'a2', parentId: 'a1' }
      ]
    })
    expect([...ids].sort()).toEqual(['a1', 'a2', 'root'])
  })

  it('Static #5: desiredFileState evaluates newest-to-oldest and does not default missing previousContent to ""', () => {
    const olderUnknown = makeOp('o1', '/repo/f.ts', { exists: true, content: 'v0' })
    const newerKnown = makeOp('o2', '/repo/f.ts', { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
    expect(desiredFileState([], [olderUnknown, newerKnown], '/repo/f.ts')).toEqual({
      exists: true,
      content: 'v2',
      encoding: undefined
    })

    const missingPrev = makeOp('o3', '/repo/f.ts', { exists: true })
    expect(desiredFileState([missingPrev], [], '/repo/f.ts')).toEqual({ unknown: true })
  })

  it('Static #6: concurrent /undo pickers return busy and unsupported UI returns unsupported', async () => {
    const { cwd } = setupTempWorkspace()
    const op = makeOp('o1', path.join(cwd, 'a.ts'), { exists: false }, { exists: true, content: 'a' })
    const unsupported = await selectOperationsFromUI(
      { cwd, hasUI: true, ui: {} },
      [op]
    )
    expect(unsupported).toEqual({ status: 'unsupported' })

    let handler!: (data: string) => { consume?: boolean; data?: string } | undefined
    const ui = {
      setWidget: () => {},
      onTerminalInput: (fn: typeof handler) => {
        handler = fn
        return () => {}
      }
    }
    const first = selectOperationsFromUI({ cwd, hasUI: true, ui }, [op])
    const second = await selectOperationsFromUI({ cwd, hasUI: true, ui }, [op])
    expect(second).toEqual({ status: 'busy' })
    handler('escape')
    expect(await first).toEqual({ status: 'cancelled' })
  })

  it('Static #7: strict count parsing rejects trailing garbage in /undo and invalid counts in undo_files', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'c.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'c.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    await h.commands.get('undo')?.handler('2foo', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v1')
    expect(h.notifications.at(-1)?.message).toMatch(/positive integer/i)

    await expect(h.tools.get('undo_files')!.execute('u1', { count: 2.5 }, null, null, ctx)).rejects.toThrow(
      /integer between 1 and 20/i
    )
    await expect(h.tools.get('undo_files')!.execute('u2', { count: 25 }, null, null, ctx)).rejects.toThrow(
      /integer between 1 and 20/i
    )
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v1')
  })

  it('Static #8: corrupt JSON state file is backed up with a warning and blocks stale legacy fallback', () => {
    const { agentDir, stateDir } = setupTempWorkspace()
    const legacyDir = path.join(agentDir, 'state', 'reverse-last')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(
      path.join(legacyDir, 'corrupt.json'),
      JSON.stringify({ stack: [makeOp('leg', '/a', { exists: false })], history: [] }),
      'utf8'
    )
    fs.writeFileSync(path.join(stateDir, 'corrupt.json'), '{not-json', 'utf8')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const loaded = loadState('corrupt')
    expect(loaded).toEqual({ stack: [], history: [] })
    expect(warnSpy).toHaveBeenCalled()
    expect(fs.readdirSync(stateDir).some((n) => n.startsWith('corrupt.json.corrupt.'))).toBe(true)
  })

  it('Static #9: getSelectionCandidates uses branch entry order and parses timestamp edge cases', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 't.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const user1: SessionEntryLike = { id: 'u1', type: 'message', timestamp: 'not-a-date', message: { role: 'user' } }
    const asst1: SessionEntryLike = { id: 'a1', type: 'message', timestamp: String(Date.now()), message: { role: 'assistant' } }
    const user2: SessionEntryLike = { id: 'u2', type: 'message', timestamp: '2099-01-01T00:00:00.000Z', message: { role: 'user' } }
    const asst2: SessionEntryLike = { id: 'a2', type: 'message', timestamp: '2099-01-01T00:00:01.000Z', message: { role: 'assistant' } }

    let capturedOps: string[] = []
    const h = createHarness({
      cwd,
      hasUI: true,
      initialEntries: [user1, asst1],
      setWidgetImpl: (_k, lines) => {
        if (lines) {
          capturedOps = lines
        }
      },
      onTerminalInputImpl: (fn) => {
        queueMicrotask(() => fn('escape'))
        return () => {}
      }
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 't.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // Advance to next user turn in future timestamp; capture on asst2 must be selected even if wall clock < 2099
    h.setBranch([user1, asst1, user2, asst2])
    await h.handlers.get('turn_end')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc2', toolName: 'write', input: { path: 't.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc2', isError: false }, ctx)

    await h.commands.get('undo')?.handler('', ctx)
    const candidateLines = capturedOps.filter((l) => l.includes('[ ]'))
    expect(candidateLines).toHaveLength(1)
  })

  it('Static #10: removeEmptyParentDirs cleans created empty dirs and stops at workspace root', () => {
    const { cwd } = setupTempWorkspace()
    const nested = path.join(cwd, 'deep', 'nested', 'file.txt')
    fs.mkdirSync(path.dirname(nested), { recursive: true })
    fs.writeFileSync(nested, 'hello', 'utf8')
    fs.unlinkSync(nested)

    removeEmptyParentDirs(nested, cwd)
    expect(fs.existsSync(path.join(cwd, 'deep'))).toBe(false)
    expect(fs.existsSync(cwd)).toBe(true)

    const siblingDir = path.join(cwd, 'keep', 'child')
    fs.mkdirSync(siblingDir, { recursive: true })
    fs.writeFileSync(path.join(cwd, 'keep', 'stay.txt'), 'x', 'utf8')
    const gone = path.join(siblingDir, 'gone.txt')
    removeEmptyParentDirs(gone, cwd)
    expect(fs.existsSync(siblingDir)).toBe(false)
    expect(fs.existsSync(path.join(cwd, 'keep'))).toBe(true)
  })

  it('helpers export sanity: undoTurnLeafId, isOutsideDeletion, findOutsideDeletions, findUntrackedDiskEdits', () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'x.ts')
    const op = makeOp('op1', absPath, { exists: false }, { exists: true, content: 'x' })
    expect(isOutsideDeletion(absPath, [op], [], [], [absPath])).toBe(false)
    expect(findOutsideDeletions([op], [], [], { rewindDeleted: [absPath] })).toEqual([])
    fs.writeFileSync(absPath, 'other', 'utf8')
    expect(findUntrackedDiskEdits([op], [])).toEqual([absPath])
    expect(
      captureTurnLeafId({ getLeafId: () => 'asst', getBranch: () => [{ id: 'root' }, { id: 'asst' }] }, 'stale')
    ).toBe('asst')
    expect(
      undoTurnLeafId(
        {
          getLeafId: () => 'ext-1',
          getBranch: () => [
            { id: 'asst', type: 'message' },
            { id: 'ext-1', type: 'custom', customType: 'reverse-last' }
          ],
          getEntries: () => []
        },
        'asst',
        new Set(['ext-1'])
      )
    ).toBe('asst')
    const base: Record<string, FileBaseline> = { [absPath]: { exists: false } }
    expect(desiredFileState([op], [], absPath, base)).toEqual({ exists: false })
  })
})
