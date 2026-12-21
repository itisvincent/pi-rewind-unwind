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
    | undefined,
  copyFileSync: undefined as
    | ((src: fs.PathLike, dst: fs.PathLike, actual: typeof fs.copyFileSync) => void)
    | undefined,
  unlinkSync: undefined as
    | ((p: fs.PathLike, actual: typeof fs.unlinkSync) => void)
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
        : actual.writeFileSync(file, data, options),
    copyFileSync: (src: fs.PathLike, dst: fs.PathLike) =>
      fsHooks.copyFileSync ? fsHooks.copyFileSync(src, dst, actual.copyFileSync) : actual.copyFileSync(src, dst),
    unlinkSync: (p: fs.PathLike) =>
      fsHooks.unlinkSync ? fsHooks.unlinkSync(p, actual.unlinkSync) : actual.unlinkSync(p)
  }
})

import reverseLastExtension from './index'
import {
  captureTurnLeafId,
  ensureLegacyHistory,
  recordCapturedOperation,
  recordUndoHistory,
  restoreOperationFiles,
  snapshotChangedFiles,
  undoRecentOperations,
  undoSelectedOperations,
  undoTurnLeafId
} from './reverse-last-capture'
import { selectOperationsFromUI } from './reverse-last-picker'
import {
  adoptCurrentDiskPaths,
  adoptUntrackedDiskEdits,
  applyTreeFileCheckoutDetailed,
  assembleOperationsFromPathSequences,
  computeStackFromHistory,
  desiredFileState,
  findOutsideDeletions,
  findUntrackedDiskEdits,
  getBranchEntryIds,
  isOutsideDeletion,
  loadState,
  MAX_STACK,
  pruneHistory,
  pruneStalePins,
  pruneStaleRewindDeleted,
  readFileSnapshot,
  readTextFile,
  rebuildStackFromHistory,
  removeEmptyParentDirs,
  removeOperationsAndSplice,
  saveState,
  TreeCheckoutError,
  updateDiskStackAfterUndo,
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
    fsHooks.copyFileSync = undefined
    fsHooks.unlinkSync = undefined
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
      ]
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

  it('P1-2b: consenting no-op jump aligns diskStack/diskMeta while declining protects untracked edit', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'revert.txt')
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
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'revert.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // User manually reverts to 'ext' (matching desired target 'ext' at root) and consents on /tree nA -> root
    fs.writeFileSync(absPath, 'ext', 'utf8')
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    // R3-P1-C: consenting overwrite when disk matches desired aligns diskStack=[] and refreshes diskMeta
    expect(loadState('test-session').diskStack).toEqual([])
    h.confirmTitles.length = 0
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'root' }, ctx)
    expect(h.confirmTitles).toEqual([])

    // Declining overwrite on a fresh untracked edit adopts it and protects it on the next jump
    fs.writeFileSync(absPath, 'user-edit', 'utf8')
    allowOverwrite = false
    h.confirmTitles.length = 0
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toContain('Untracked file edits')
    expect(fs.readFileSync(absPath, 'utf8')).toBe('user-edit')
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
    expect(state.stack[0]?.files[0]?.previousExists).toBe(false)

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

    let handler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined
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
    handler!('escape')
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
    expect(desiredFileState([op], [], absPath)).toEqual({ exists: false })
  })

  // --- Blind Review Regressions (3 P0, 8 P1, 8 P2) ---

  it('PR1-P0-A: selective undo only checks out targetPaths and preserves unselected untracked edits and pins', () => {
    const { cwd } = setupTempWorkspace()
    const fileA = path.join(cwd, 'a.ts')
    const fileB = path.join(cwd, 'b.ts')
    const fileC = path.join(cwd, 'c.ts')
    fs.writeFileSync(fileA, 'a1', 'utf8')
    fs.writeFileSync(fileB, 'user-work', 'utf8')
    // fileC deleted outside pi and pinned
    const opA = makeOp('opA', fileA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const opB = makeOp('opB', fileB, { exists: true, content: 'b0' }, { exists: true, content: 'b1' })
    const opC = makeOp('opC', fileC, { exists: true, content: 'c0' }, { exists: true, content: 'c1' })
    const state: SessionUndoState = {
      stack: [opA, opB, opC],
      diskStack: [opA, opB, opC],
      history: [],
      pins: [fileC]
    }

    const res = undoSelectedOperations(state, cwd, new Set(['opA']), 'n1')
    expect(res.steps).toBe(1)
    expect(fs.readFileSync(fileA, 'utf8')).toBe('a0')
    expect(fs.readFileSync(fileB, 'utf8')).toBe('user-work')
    expect(fs.existsSync(fileC)).toBe(false)
    expect(state.pins).toEqual([fileC])
    expect(state.diskStack?.map((o) => o.id)).toEqual(['opB', 'opC'])
  })

  it('PR1-P0-B: manual edit between two Pi edits is preserved on /undo 1', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const h = createHarness({ cwd })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'app.ts' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)

    // User manually edits between Pi edits
    fs.writeFileSync(absPath, 'user-work', 'utf8')

    await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'edit', input: { path: 'app.ts' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)

    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('user-work')
  })

  it('PR1-P0-C: branch B create after rewind does not overwrite branch A previousContent', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'original', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const h = createHarness({ cwd, initialEntries: [root, nA], confirmImpl: async () => true })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'app.ts' } }, ctx)
    fs.writeFileSync(absPath, 'branchA', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // Rewind to root (restores 'original'), delete manually, create on branch B
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('original')
    fs.rmSync(absPath)

    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'app.ts' } }, ctx)
    fs.writeFileSync(absPath, 'branchB', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // Return to branch A, restore 'branchA', then rewind to root -> must restore 'original', NOT delete!
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('branchA')

    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(true)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('original')
  })

  it('PR1-P1-A: declined /tree restore still blocks /undo conflicts and preserves unrelated diskStack', async () => {
    const { cwd } = setupTempWorkspace()
    const fileB = path.join(cwd, 'b.txt')
    fs.writeFileSync(fileB, 'b0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    let confirmAnswer = true
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async () => confirmAnswer
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'b.txt' } }, ctx)
    fs.writeFileSync(fileB, 'b1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // Jump to root (Yes -> diskStack = [], disk = 'b0')
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.readFileSync(fileB, 'utf8')).toBe('b0')

    // External edit, jump back to nA declining restore (stack = [opB], diskStack = [])
    fs.writeFileSync(fileB, 'user-work', 'utf8')
    confirmAnswer = false
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)

    await expect(h.tools.get('undo_files')!.execute('u1', { count: 1 }, null, null, ctx)).rejects.toThrow(
      /untracked/i
    )
    expect(fs.readFileSync(fileB, 'utf8')).toBe('user-work')

    // Sub-case 2: undoSelectedOperations preserves unrelated opA in diskStack
    const fileA = path.join(cwd, 'a.txt')
    fs.writeFileSync(fileA, 'a1', 'utf8')
    fs.writeFileSync(fileB, 'b1', 'utf8')
    const opA = makeOp('opA', fileA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const opB = makeOp('opB', fileB, { exists: true, content: 'b0' }, { exists: true, content: 'b1' })
    const state: SessionUndoState = {
      stack: [opB],
      diskStack: [opA],
      history: []
    }
    const sel = undoSelectedOperations(state, cwd, new Set(['opB']), 'nA', { allowUntracked: true })
    expect(sel.steps).toBe(1)
    expect(fs.readFileSync(fileB, 'utf8')).toBe('b0')
    expect(state.diskStack?.map((o) => o.id)).toEqual(['opA'])
  })

  it('PR1-P1-B: UTF-8 BOM is preserved across read, capture, /undo, and BOM-only edits', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'bom.ps1')
    const withBom = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x62])
    const withoutBom = Buffer.from([0x61, 0x62])
    fs.writeFileSync(absPath, withBom)

    const snap = readFileSnapshot(absPath)
    expect(snap.kind).toBe('ok')
    if (snap.kind === 'ok') {
      expect(snap.encoding).toBe('utf8')
      expect(snap.content).toBe('\uFEFFab')
    }

    const h = createHarness({ cwd })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'bom-1', toolName: 'write', input: { path: 'bom.ps1' } }, ctx)
    fs.writeFileSync(absPath, withoutBom)
    await h.handlers.get('tool_result')?.({ toolCallId: 'bom-1', isError: false }, ctx)

    expect(loadState('test-session').stack).toHaveLength(1)
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath).equals(withBom)).toBe(true)
  })

  it('PR1-P1-C: stat-only consent refreshes diskMeta and rollbacks refresh diskMeta', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'touch.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const h = createHarness({
      cwd,
      initialEntries: [root, nA],
      confirmImpl: async () => true
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'tc1', toolName: 'write', input: { path: 'touch.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'tc1', isError: false }, ctx)

    // External same-byte touch shifts mtime on the captured file at nA (expected='v1', desired='v1')
    const future = new Date(Date.now() + 15_000)
    fs.utimesSync(absPath, future, future)

    h.confirmTitles.length = 0
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toEqual(['Untracked file edits'])

    // Second jump must NOT prompt again because diskMeta was refreshed!
    h.confirmTitles.length = 0
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nA' }, ctx)
    expect(h.confirmTitles).toEqual([])

    // Sub-case 2: rollback refreshes diskMeta in restoreOperationFiles
    const f1 = path.join(cwd, 'rb1.txt')
    const f2 = path.join(cwd, 'rb2.txt')
    fs.writeFileSync(f1, 'a1', 'utf8')
    fs.writeFileSync(f2, 'b1', 'utf8')
    const multiOp: UndoOperation = {
      id: 'm1',
      toolName: 'write',
      timestamp: Date.now(),
      files: [
        { absPath: f1, previousExists: true, previousContent: 'a0', afterExists: true, afterContent: 'a1' },
        { absPath: f2, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }
      ]
    }
    let rbStats: Record<string, { mtimeMs: number; size: number; ino: number }> = {}
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === f2 && Buffer.from(data as Buffer).toString('utf8') === 'b0') {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      return actualWrite(p, data, enc)
    }
    expect(() =>
      restoreOperationFiles(cwd, multiOp, [], {
        onRollback: (stats) => {
          rbStats = stats
        }
      })
    ).toThrow('EIO')
    fsHooks.writeFileSync = undefined
    expect(rbStats[f1]).toBeDefined()
    expect(fs.readFileSync(f1, 'utf8')).toBe('a1')
  })

  it('PR1-P1-D: unalignedPaths in diskStack preserves per-path snapshot without overriding or poisoning siblings', async () => {
    const { cwd } = setupTempWorkspace()
    const fileA = path.join(cwd, 'ua.txt')
    const fileB = path.join(cwd, 'ub.txt')
    fs.writeFileSync(fileA, 'v0', 'utf8')
    fs.writeFileSync(fileB, 'b0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }

    // Outside-delete fileA at nA and decline "Files deleted outside pi" on nA -> nB (disk does NOT match opB's desired 'v2'):
    // fileA is genuinely unaligned so opA must remain last in diskStack (not overridden by opB!)
    const hUnal = createHarness({
      cwd,
      sessionId: 'pr1-p1d-unaligned',
      initialEntries: [root, nA],
      confirmImpl: async (title) => title !== 'Files deleted outside pi'
    })
    const cUnal = hUnal.makeCtx()
    await hUnal.handlers.get('session_start')?.({}, cUnal)
    fs.writeFileSync(fileA, 'v1', 'utf8')
    const opAUnal = makeOp('opA', fileA, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'nA' })
    const opBUnal = makeOp('opB', fileA, { exists: true, content: 'v0' }, { exists: true, content: 'v2' }, { sessionEntryId: 'nB' })
    saveState('pr1-p1d-unaligned', {
      stack: [opAUnal],
      diskStack: [opAUnal],
      history: [
        { type: 'capture', entryId: 'nA', operation: opAUnal },
        { type: 'capture', entryId: 'nB', operation: opBUnal }
      ]
    })
    await hUnal.handlers.get('session_start')?.({}, cUnal)
    fs.rmSync(fileA)
    hUnal.setBranch([root, nB])
    await hUnal.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, cUnal)

    const saved = loadState('pr1-p1d-unaligned')
    const fileAOps = (saved.diskStack ?? []).filter((o) => o.files.some((f) => f.absPath === fileA))
    // Must end with opA (not overridden by opB!)
    expect(fileAOps[fileAOps.length - 1]?.id).toBe('opA')

    // Multi-file sibling isolation check via mergeDiskStackForPaths indirectly:
    // fileA pinned on jump while fileB cleanly restored -> fileB must not be flagged next jump
    const s2 = createHarness({ cwd, sessionId: 'sibling-iso', initialEntries: [root, nA], confirmImpl: async (title) => title !== 'Files deleted outside pi' })
    const c2 = s2.makeCtx()
    fs.writeFileSync(fileA, 'a1', 'utf8')
    fs.writeFileSync(fileB, 'b1', 'utf8')
    const multi: UndoOperation = {
      id: 'm-ab',
      toolName: 'write',
      timestamp: Date.now(),
      sessionEntryId: 'nA',
      files: [
        { absPath: fileA, previousExists: true, previousContent: 'a0', afterExists: true, afterContent: 'a1' },
        { absPath: fileB, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }
      ]
    }
    saveState('sibling-iso', {
      stack: [multi],
      diskStack: [multi],
      history: [{ type: 'capture', entryId: 'nA', operation: multi }]
    })
    await s2.handlers.get('session_start')?.({}, c2)
    fs.rmSync(fileA) // outside delete on fileA only
    s2.setBranch([root])
    await s2.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, c2)
    expect(fs.readFileSync(fileB, 'utf8')).toBe('b0')
    expect(loadState('sibling-iso').pins).toEqual([fileA])
    s2.confirmTitles.length = 0
    await s2.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'root' }, c2)
    expect(s2.confirmTitles).toEqual([])
  })

  it('PR1-P1-E: legacy casing/custom-dir safety, newer .tmp beats stale .bak, and copy fallback verification', () => {
    const { cwd, agentDir } = setupTempWorkspace()
    const legacyDir = path.join(agentDir, 'state', 'reverse-last')
    fs.mkdirSync(legacyDir, { recursive: true })
    const legacyOp = makeOp('leg', '/a', { exists: false }, { exists: true, content: 'leg' })
    const newOp = makeOp('new', '/a', { exists: false }, { exists: true, content: 'new' })

    // 1. Custom PI_REWIND_UNWIND_STATE_DIR must NOT delete default legacy file
    const defaultLegacyFile = path.join(legacyDir, 'custom-dir-sess.json')
    fs.writeFileSync(defaultLegacyFile, JSON.stringify({ stack: [legacyOp], history: [] }), 'utf8')
    const customDir = path.join(cwd, 'custom-state')
    process.env.PI_REWIND_UNWIND_STATE_DIR = customDir
    saveState('custom-dir-sess', { stack: [newOp], history: [] })
    expect(fs.existsSync(defaultLegacyFile)).toBe(true)

    // 2. Pointing state dir to legacyDir with different casing (win32) must NOT self-delete
    const casedLegacyDir =
      process.platform === 'win32'
        ? legacyDir[0]!.toLowerCase() + legacyDir.slice(1)
        : legacyDir
    process.env.PI_REWIND_UNWIND_STATE_DIR = casedLegacyDir
    saveState('same-dir-sess', { stack: [newOp], history: [] })
    expect(fs.existsSync(path.join(legacyDir, 'same-dir-sess.json'))).toBe(true)

    // 3. Stale .bak vs newer valid .tmp: loadState prefers newer .tmp; fast-path save removes stale .bak
    delete process.env.PI_REWIND_UNWIND_STATE_DIR
    const stateDir = path.join(agentDir, 'state', 'rewind-unwind')
    const mainPath = path.join(stateDir, 'fresh.json')
    const bakPath = `${mainPath}.bak`
    const tmpPath = `${mainPath}.123.newer.tmp`
    fs.writeFileSync(bakPath, JSON.stringify({ stack: [legacyOp], history: [] }), 'utf8')
    fs.writeFileSync(tmpPath, JSON.stringify({ stack: [newOp], history: [] }), 'utf8')
    const past = new Date(Date.now() - 10_000)
    const future = new Date(Date.now() + 10_000)
    fs.utimesSync(bakPath, past, past)
    fs.utimesSync(tmpPath, future, future)
    expect(loadState('fresh').stack.map((o) => o.id)).toEqual(['new'])

    // Fast-path save clears stale .bak
    saveState('fresh', { stack: [newOp], history: [] })
    expect(fs.existsSync(bakPath)).toBe(false)

    // 4. Copy fallback cleans up bakTmp on failure
    const copyFailPath = path.join(stateDir, 'copyfail.json')
    fs.writeFileSync(copyFailPath, JSON.stringify({ stack: [legacyOp], history: [] }), 'utf8')
    let firstMainRename = true
    fsHooks.renameSync = (src, dst, actualRename) => {
      if (String(dst) === copyFailPath && firstMainRename) {
        firstMainRename = false
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      if (String(dst) === `${copyFailPath}.bak`) {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      }
      actualRename(src, dst)
    }
    fsHooks.copyFileSync = () => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    }
    expect(() => saveState('copyfail', { stack: [newOp], history: [] })).toThrow('ENOSPC')
    fsHooks.renameSync = undefined
    fsHooks.copyFileSync = undefined
    expect(fs.readdirSync(stateDir).some((n) => n.startsWith('copyfail.json.bak.'))).toBe(false)
    expect(loadState('copyfail').stack.map((o) => o.id)).toEqual(['leg'])
  })

  it('PR1-P1-F: removeEmptyParentDirs stops at symlink/junction and never deletes outside stopAtDir', () => {
    const { cwd } = setupTempWorkspace()
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-outside-'))
    dirs.push(outsideDir)
    const outsideSub = path.join(outsideDir, 'sub')
    fs.mkdirSync(outsideSub, { recursive: true })

    const linkDir = path.join(cwd, 'link')
    fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    removeEmptyParentDirs(path.join(linkDir, 'sub', 'a.txt'), cwd)
    expect(fs.existsSync(outsideSub)).toBe(true)
    expect(fs.existsSync(linkDir)).toBe(true)
  })

  it('PR1-P1-G: /undo <count> with conflict succeeds after lazy reloadForSession', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'lazy.txt')
    const op = makeOp('op1', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    saveState('lazy-sess', {
      stack: [op],
      diskStack: [op],
      history: [{ type: 'capture', entryId: 'root', operation: op }]
    })
    fs.writeFileSync(absPath, 'ext', 'utf8')

    // Create fresh harness WITHOUT calling session_start (triggers lazy reload inside previewUndoRecentConflicts)
    const h = createHarness({
      cwd,
      sessionId: 'lazy-sess',
      hasUI: true,
      confirmImpl: async () => true
    })
    const ctx = h.makeCtx()
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
    expect(h.notifications.some((n) => n.message.includes('Reverted 1 change'))).toBe(true)
  })

  it('PR1-P1-H: applyTreeFileCheckoutDetailed throws instead of unlinking an unreadable target', () => {
    const { cwd } = setupTempWorkspace()
    const dirTarget = path.join(cwd, 'is-a-dir')
    fs.mkdirSync(dirTarget)
    const op = makeOp('op1', dirTarget, { exists: false }, { exists: true, content: 'x' })

    expect(() => applyTreeFileCheckoutDetailed([op], [], cwd, { skipUntracked: false })).toThrow(
      TreeCheckoutError
    )
    expect(fs.existsSync(dirTarget)).toBe(true)
  })

  it('PR1-P2 fixes: unreadable keeps pins, undo pruning, picker error recovery, binary adopt, corrupt quarantine, >= lastUserIdx, partial undo gen bump', async () => {
    const { cwd, stateDir } = setupTempWorkspace()

    // P2-1: pruneStalePins / pruneStaleRewindDeleted preserve entries on transient unreadable (EISDIR)
    const dirAsFile = path.join(cwd, 'locked-dir')
    fs.mkdirSync(dirAsFile)
    const pState: SessionUndoState = { stack: [], history: [], pins: [dirAsFile], rewindDeleted: [dirAsFile] }
    pruneStalePins(pState)
    pruneStaleRewindDeleted(pState)
    expect(pState.pins).toEqual([dirAsFile])
    expect(pState.rewindDeleted).toEqual([dirAsFile])

    // P2-2: recordUndoHistory accepts activeBranchEntryIds
    const hState: SessionUndoState = {
      stack: [],
      history: [
        { type: 'capture', entryId: 'B', operation: makeOp('b1', '/b', { exists: false }, { exists: true, content: 'b' }) },
        { type: 'capture', entryId: 'A', operation: makeOp('a1', '/a', { exists: false }, { exists: true, content: 'a' }) }
      ]
    }
    recordUndoHistory(hState, 'A', ['a1'], new Set(['A']))
    expect(hState.history.some((r) => r.entryId === 'B')).toBe(true)

    // P2-5: getSelectionCandidates includes capture tagged directly on lastUserIdx
    const userEntry: SessionEntryLike = { id: 'u1', type: 'message', timestamp: 1000, message: { role: 'user', timestamp: 1000 } }
    const userEntry2: SessionEntryLike = { id: 'u2', type: 'message', timestamp: 2000, message: { role: 'user', timestamp: 2000 } }
    const fSel = path.join(cwd, 'sel.txt')
    fs.writeFileSync(fSel, 'v2', 'utf8')
    let pickerLines: string[] = []
    const hSel = createHarness({
      cwd,
      sessionId: 'sel-ge',
      hasUI: true,
      initialEntries: [userEntry, userEntry2],
      setWidgetImpl: (_k, lines) => {
        if (lines) {
          pickerLines = lines
        }
      },
      onTerminalInputImpl: (fn) => {
        queueMicrotask(() => fn('escape'))
        return () => {}
      }
    })
    const opU1 = makeOp('op-u1', fSel, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'u1' })
    const opU2 = makeOp('op-u2', fSel, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'u2' })
    saveState('sel-ge', {
      stack: [opU1, opU2],
      diskStack: [opU1, opU2],
      history: [
        { type: 'capture', entryId: 'u1', operation: opU1 },
        { type: 'capture', entryId: 'u2', operation: opU2 }
      ]
    })
    await hSel.handlers.get('session_start')?.({}, hSel.makeCtx())
    await hSel.commands.get('undo')?.handler('', hSel.makeCtx())
    expect(pickerLines.filter((l) => l.includes('[ ]'))).toHaveLength(1)

    // P2-6: picker recovers cleanly if unsubscribe and render/onTerminalInput throw
    const opPick = makeOp('op-p', path.join(cwd, 'pk.txt'), { exists: false }, { exists: true, content: 'p' })
    let handler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined
    const firstPick = selectOperationsFromUI(
      {
        cwd,
        hasUI: true,
        ui: {
          setWidget: (key, lines) => {
            if (lines && lines.some((l) => l.includes('>'))) {
              // throw on second render inside keypress
              if (handler) {
                throw new Error('render boom')
              }
            }
            void key
          },
          onTerminalInput: (fn) => {
            handler = fn
            return () => {
              throw new Error('unsub boom')
            }
          }
        }
      },
      [opPick]
    )
    handler!(' ')
    expect(await firstPick).toEqual({ status: 'cancelled' })
    // pickerActive must be reset so subsequent open works
    const nextPick = await selectOperationsFromUI({ cwd, hasUI: true, ui: {} }, [opPick])
    expect(nextPick).toEqual({ status: 'unsupported' })

    // P2-7: adoptUntrackedDiskEdits preserves binary base64 encoding
    const binFile = path.join(cwd, 'raw.bin')
    const rawBytes = Buffer.from([0x00, 0xfe, 0x01, 0xff])
    fs.writeFileSync(binFile, rawBytes)
    const binOp = makeOp('bin1', binFile, { exists: true, content: 'old' }, { exists: true, content: 'new' })
    adoptUntrackedDiskEdits([binOp], [binFile])
    expect(binOp.files[0]?.afterEncoding).toBe('base64')
    expect(binOp.files[0]?.previousEncoding).toBe('base64')
    expect(Buffer.from(binOp.files[0]!.afterContent!, 'base64').equals(rawBytes)).toBe(true)

    // P2-8: repeated loadState on corrupt file quarantines once without duplicate .corrupt.* accumulation
    const corruptPath = path.join(stateDir, 'quarantine.json')
    fs.writeFileSync(corruptPath, '{bad', 'utf8')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadState('quarantine')
    loadState('quarantine')
    expect(fs.existsSync(corruptPath)).toBe(false)
    expect(fs.readdirSync(stateDir).filter((n) => n.startsWith('quarantine.json.corrupt.'))).toHaveLength(1)
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // P2-4: partial undo throw bumps sessionGeneration (aborts an in-flight /tree confirm)
    const pf1 = path.join(cwd, 'pf1.txt')
    const pf2 = path.join(cwd, 'pf2.txt')
    fs.writeFileSync(pf1, 'a0', 'utf8')
    fs.writeFileSync(pf2, 'b0', 'utf8')
    const rootP: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nAP: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    let resolveTreeConfirm!: (v: boolean) => void
    const hPart = createHarness({
      cwd,
      sessionId: 'partial-gen',
      initialEntries: [rootP, nAP],
      confirmImpl: async () => new Promise<boolean>((r) => { resolveTreeConfirm = r })
    })
    const cPart = hPart.makeCtx()
    await hPart.handlers.get('session_start')?.({}, cPart)
    await hPart.handlers.get('tool_call')?.({ toolCallId: 'p1', toolName: 'write', input: { path: 'pf1.txt' } }, cPart)
    fs.writeFileSync(pf1, 'a1', 'utf8')
    await hPart.handlers.get('tool_result')?.({ toolCallId: 'p1', isError: false }, cPart)
    await hPart.handlers.get('tool_call')?.({ toolCallId: 'p2', toolName: 'write', input: { path: 'pf2.txt' } }, cPart)
    fs.writeFileSync(pf2, 'b1', 'utf8')
    await hPart.handlers.get('tool_result')?.({ toolCallId: 'p2', isError: false }, cPart)

    hPart.setBranch([rootP])
    const pendingTree = hPart.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, cPart)
    // Switch branch back to nA so undo('2') sees [p1, p2] while pendingTree awaits confirm
    hPart.setBranch([rootP, nAP])
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === pf1 && Buffer.from(data as Buffer).toString('utf8') === 'a0') {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      }
      return actualWrite(p, data, enc)
    }
    await expect(hPart.commands.get('undo')?.handler('2', cPart)).rejects.toThrow('EACCES')
    fsHooks.writeFileSync = undefined
    resolveTreeConfirm(true)
    await pendingTree
    expect(fs.readFileSync(pf1, 'utf8')).toBe('a1')
    expect(fs.readFileSync(pf2, 'utf8')).toBe('b0')
  })

  it('PR1-RT: declined jump + new capture + same-branch jump preserves earlier op for rewind to root', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'rt.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    let confirmAnswer = true
    const h = createHarness({
      cwd,
      sessionId: 'rt-declined',
      initialEntries: [root, nA],
      confirmImpl: async () => confirmAnswer
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'rt.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // Jump to nB declining restore (disk stays 'v1', diskStack keeps opA)
    confirmAnswer = false
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'rt.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // No-op jump to nB must retain opA in diskStack so rewinding to root deletes rt.txt
    confirmAnswer = true
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nB' }, ctx)
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(false)
  })

  it('PR1-RT2: jumping back to nB after root restore does not falsely prompt untracked edits when diskMeta matches v0', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'rt2.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    let confirmHandler: (title: string) => boolean = () => true
    const h = createHarness({
      cwd,
      sessionId: 'rt2-diskmeta',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return confirmHandler(title)
      }
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'rt2.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // Jump to nB declining restore (disk stays 'v1', diskStack keeps opA)
    confirmHandler = () => false
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)

    // Capture v2 on nB (opB: v1 -> v2)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'rt2.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // Jump to root restoring v0 (diskStack=[], diskMeta matches v0)
    confirmHandler = () => true
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')

    // Jump back to nB declining overwrite prompts, accepting restore: must NOT falsely prompt "Untracked file edits"
    titles.length = 0
    confirmHandler = (title) => !title.includes('Untracked')
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    expect(titles.some((t) => t.includes('Untracked file edits'))).toBe(false)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')
  })

  it('PR1-RT3: clean restore to nB after declined cross-branch jump rebases diskStack so returning to root restores initDisk', async () => {
    for (const initDisk of ['ABSENT', 'v0'] as const) {
      const { cwd } = setupTempWorkspace()
      const absPath = path.join(cwd, 'rt3.txt')
      if (initDisk === 'v0') {
        fs.writeFileSync(absPath, 'v0', 'utf8')
      }
      const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
      const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
      const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
      let confirmAnswer = true
      const h = createHarness({
        cwd,
        sessionId: `rt3-${initDisk}`,
        initialEntries: [root, nA],
        confirmImpl: async () => confirmAnswer
      })
      const ctx = h.makeCtx()

      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'rt3.txt' } }, ctx)
      fs.writeFileSync(absPath, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

      // Jump nA -> nB declining restore (disk stays 'v1', diskStack keeps opA)
      confirmAnswer = false
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)

      // Capture v2 on nB (opB.previous* stays 'v1'; treeBaseline inherits initDisk)
      await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'rt3.txt' } }, ctx)
      fs.writeFileSync(absPath, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

      // Jump nB -> root accepting restore (restores initDisk, clears diskStack)
      confirmAnswer = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      if (initDisk === 'ABSENT') {
        expect(fs.existsSync(absPath)).toBe(false)
      } else {
        expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
      }

      // Jump root -> nB accepting restore (restores v2 via opB.treeBaseline === initDisk)
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
      expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')

      // Return nB -> root accepting restore: MUST restore initDisk (ABSENT or 'v0'), NOT 'v1'
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      if (initDisk === 'ABSENT') {
        expect(fs.existsSync(absPath)).toBe(false)
      } else {
        expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
      }

      // Also verify nB -> nA -> nB -> root path (State 6->7->8) restores initDisk
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
      expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')
      h.setBranch([root, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
      expect(fs.readFileSync(absPath, 'utf8')).toBe('v1')
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      if (initDisk === 'ABSENT') {
        expect(fs.existsSync(absPath)).toBe(false)
      } else {
        expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
      }
    }
  })

  it('PR1-RT4: externally recreating a rewind-deleted file with bytes matching opB.prev still prompts untracked edit', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'rt4.txt')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    let confirmHandler: (title: string) => boolean = () => true
    const h = createHarness({
      cwd,
      sessionId: 'rt4-rwdel-recreate',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return confirmHandler(title)
      }
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'rt4.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // External edit to 'ext', then jump nA -> nB answering Yes to untracked and No to restore
    fs.writeFileSync(absPath, 'ext', 'utf8')
    confirmHandler = (title) => !title.includes('Restore files')
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)

    // Capture v1 on nB (opB inherits opA's prev because disk matched? No, ext was dirty -> opB.prev === 'ext')
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'rt4.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // Jump nB -> root accepting restore (deletes file; adds to rewindDeleted)
    confirmHandler = () => true
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(false)

    // User externally recreates file with exact bytes matching opB.prev ('ext')
    fs.writeFileSync(absPath, 'ext', 'utf8')

    // Adopt 'ext' on no-op jump root -> root (declining "Untracked file edits") — must NOT clear rewindDeleted
    confirmHandler = (title) => !title.includes('Untracked')
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'root' }, ctx)

    // Externally delete and recreate 'ext' with shifted mtime (invalidating adopted stat)
    fs.rmSync(absPath)
    fs.writeFileSync(absPath, 'ext', 'utf8')
    const shifted = new Date(Date.now() + 15_000)
    fs.utimesSync(absPath, shifted, shifted)

    // Jump root -> nB declining "Untracked file edits": MUST prompt and preserve 'ext' on disk
    titles.length = 0
    confirmHandler = (title) => !title.includes('Untracked')
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    expect(titles.some((t) => t.includes('Untracked file edits'))).toBe(true)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('ext')
  })

  // --- Round-2 Blind Review Regressions (2 P0, 2 P1, 8 P2) ---

  it('R2-P0-A: no content-blind diskMeta short-circuit after /undo or untracked multi-file rollback', async () => {
    // Scenario 1: /undo 1 restores 'user-work' -> /tree to nA must still prompt "Untracked file edits"
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'a.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    let confirmHandler: (title: string) => boolean = () => true
    const h = createHarness({
      cwd,
      sessionId: 'r2-p0a-1',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return confirmHandler(title)
      }
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')

    // User manually edits to 'user-work', captures opB on nB, then runs /undo 1
    fs.writeFileSync(absPath, 'user-work', 'utf8')
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('user-work')

    // Jumping to nA declining overwrite must prompt and keep 'user-work'
    titles.length = 0
    confirmHandler = (title) => !title.includes('Untracked')
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
    expect(titles.some((t) => t.includes('Untracked file edits'))).toBe(true)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('user-work')

    // Scenario 2: multi-file /tree rollback of untracked edit deletes diskMeta; clean rollback refreshes it
    const fA = path.join(cwd, 'rb-a.txt')
    const fB = path.join(cwd, 'rb-b.txt')
    const fC = path.join(cwd, 'rb-c.txt')
    fs.writeFileSync(fA, 'a0', 'utf8')
    fs.writeFileSync(fB, 'b0', 'utf8')
    fs.writeFileSync(fC, 'c0', 'utf8')
    const h2 = createHarness({
      cwd,
      sessionId: 'r2-p0a-2',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return true
      }
    })
    const c2 = h2.makeCtx()
    await h2.handlers.get('session_start')?.({}, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'mA', toolName: 'write', input: { path: 'rb-a.txt' } }, c2)
    fs.writeFileSync(fA, 'a1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'mA', isError: false }, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'mB', toolName: 'write', input: { path: 'rb-b.txt' } }, c2)
    fs.writeFileSync(fB, 'b1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'mB', isError: false }, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'mC', toolName: 'write', input: { path: 'rb-c.txt' } }, c2)
    fs.writeFileSync(fC, 'c1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'mC', isError: false }, c2)

    h2.setBranch([root])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, c2)
    // fA is untracked ('user-work'), fB is clean ('b0'), fC fails on write -> triggers rollback
    fs.writeFileSync(fA, 'user-work', 'utf8')
    h2.setBranch([root, nA])
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === fC && Buffer.from(data as Buffer).toString('utf8') === 'c1') {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      return actualWrite(p, data, enc)
    }
    await expect(h2.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, c2)).rejects.toThrow('EIO')
    fsHooks.writeFileSync = undefined
    expect(fs.readFileSync(fA, 'utf8')).toBe('user-work')
    expect(fs.readFileSync(fB, 'utf8')).toBe('b0')
    const afterRb = loadState('r2-p0a-2')
    expect(afterRb.diskMeta?.[fA]).toBeUndefined()
    expect(afterRb.diskMeta?.[fB]).toBeDefined()
    // Next /tree jump to nA must STILL prompt for untracked fA and must NOT falsely prompt for clean fB
    const nAStack = computeStackFromHistory(afterRb, c2.sessionManager)
    const dirtyCheck = findUntrackedDiskEdits(afterRb.diskStack ?? [], nAStack, afterRb.pins, {
      rewindDeleted: afterRb.rewindDeleted,
      diskMeta: afterRb.diskMeta,
      useTreeBaseline: true
    })
    expect(dirtyCheck).toContain(fA)
    expect(dirtyCheck).not.toContain(fB)
  })

  it('R2-P0-B: maskedUnreverted ignores disjoint identical-after branches and descendant extra ops', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'same.ts')
    fs.writeFileSync(absPath, 'original', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const h = createHarness({
      cwd,
      sessionId: 'r2-p0b-disjoint',
      initialEntries: [root, nA],
      confirmImpl: async () => true
    })
    const ctx = h.makeCtx()

    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'same.ts' } }, ctx)
    fs.writeFileSync(absPath, 'same', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    // Rewind to root ('original'), delete manually, create on branch B with identical after 'same'
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    fs.rmSync(absPath)
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'same.ts' } }, ctx)
    fs.writeFileSync(absPath, 'same', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    // No-op jump nB -> nA (identical 'same') must NOT retain opB in diskStack!
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
    expect(loadState('r2-p0b-disjoint').diskStack?.map((o) => o.id)).toEqual(['opA'])

    // Rewinding nA -> root must restore 'original', NOT delete!
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(fs.existsSync(absPath)).toBe(true)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('original')

    // Scenario 2: descendant [op1(v0->v1), op2(v1->v2), op3(v2->v1)] -> ancestor [op1] updates diskStack to [op1]
    const dPath = path.join(cwd, 'desc.ts')
    fs.writeFileSync(dPath, 'v0', 'utf8')
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const n2: SessionEntryLike = { id: 'n2', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const n3: SessionEntryLike = { id: 'n3', type: 'message', message: { role: 'assistant', timestamp: 4 } }
    const h2 = createHarness({
      cwd,
      sessionId: 'r2-p0b-desc',
      initialEntries: [root, n1],
      confirmImpl: async () => true
    })
    const c2 = h2.makeCtx()
    await h2.handlers.get('session_start')?.({}, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'desc.ts' } }, c2)
    fs.writeFileSync(dPath, 'v1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, c2)
    await h2.handlers.get('turn_end')?.({}, c2)

    h2.setBranch([root, n1, n2])
    await h2.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'desc.ts' } }, c2)
    fs.writeFileSync(dPath, 'v2', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, c2)
    await h2.handlers.get('turn_end')?.({}, c2)

    h2.setBranch([root, n1, n2, n3])
    await h2.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'desc.ts' } }, c2)
    fs.writeFileSync(dPath, 'v1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, c2)

    h2.setBranch([root, n1])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'n3', newLeafId: 'n1' }, c2)
    expect(loadState('r2-p0b-desc').diskStack?.map((o) => o.id)).toEqual(['op1'])
  })

  it('R2-P1-A: undoSelectedOperations checks out state.stack and updates diskStack on unrolled partial failure', () => {
    const { cwd } = setupTempWorkspace()
    const fileA = path.join(cwd, 'a.txt')
    const fileB = path.join(cwd, 'b.txt')
    fs.writeFileSync(fileA, 'a2', 'utf8')
    const opA = makeOp('opA', fileA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const opB = makeOp('opB', fileB, { exists: true, content: 'b0' }, { exists: true, content: 'b1' })
    const opBOnA = makeOp('opB2', fileA, { exists: true, content: 'other' }, { exists: true, content: 'a2' })

    // Scenario 1: wrong-branch restore must write 'other' (from state.stack), NOT 'a0' (from diskStack)
    const state1: SessionUndoState = {
      stack: [opBOnA],
      diskStack: [opA],
      history: []
    }
    const res1 = undoSelectedOperations(state1, cwd, new Set(['opB2']), 'nB', { allowUntracked: true })
    expect(res1.steps).toBe(1)
    expect(fs.readFileSync(fileA, 'utf8')).toBe('other')
    expect(state1.diskStack).toEqual([])

    // Scenario 2: !err.rolledBack updates state.diskStack surgically for unrolledPaths only
    fs.writeFileSync(fileA, 'a1', 'utf8')
    fs.writeFileSync(fileB, 'b1', 'utf8')
    const multi: UndoOperation = {
      id: 'mSel',
      toolName: 'write',
      timestamp: Date.now(),
      files: [
        { absPath: fileA, previousExists: true, previousContent: 'a0', afterExists: true, afterContent: 'a1' },
        { absPath: fileB, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }
      ]
    }
    const state2: SessionUndoState = {
      stack: [multi],
      diskStack: [multi],
      history: []
    }
    let failRollback = false
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      const text = Buffer.from(data as Buffer).toString('utf8')
      if (String(p) === fileB && text === 'b0') {
        failRollback = true
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      if (failRollback && String(p) === fileA && text === 'a1') {
        throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
      }
      return actualWrite(p, data, enc)
    }
    expect(() => undoSelectedOperations(state2, cwd, new Set(['mSel']), 'nA')).toThrow(TreeCheckoutError)
    fsHooks.writeFileSync = undefined
    expect(fs.readFileSync(fileA, 'utf8')).toBe('a0')
    expect(fs.readFileSync(fileB, 'utf8')).toBe('b1')
    expect(state2.diskStack?.flatMap((o) => o.files.map((f) => f.absPath))).toEqual([fileB])
  })

  it('R2-P1-B: /undo 1 after declined /tree restore uses real previous* and keeps prior-branch diskStack', async () => {
    // Scenario 1: feature.ts created on nA -> declined nA -> nB -> opB edits -> /undo 1 keeps 'v1-important'
    const { cwd } = setupTempWorkspace()
    const feat = path.join(cwd, 'feature.ts')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    let confirmAnswer = true
    const h = createHarness({
      cwd,
      sessionId: 'r2-p1b-1',
      initialEntries: [root, nA],
      confirmImpl: async () => confirmAnswer
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'feature.ts' } }, ctx)
    fs.writeFileSync(feat, 'v1-important', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    confirmAnswer = false
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'edit', input: { path: 'feature.ts' } }, ctx)
    fs.writeFileSync(feat, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.existsSync(feat)).toBe(true)
    expect(fs.readFileSync(feat, 'utf8')).toBe('v1-important')
    expect(loadState('r2-p1b-1').diskStack?.map((o) => o.id)).toEqual(['opA'])

    // Scenario 2: opA1(v0->v1) -> manual 'user-work' -> opA2('user-work'->v2) -> declined nA->nB -> opB(v2->v3) -> /undo 1 restores 'v2'
    const app = path.join(cwd, 'app.ts')
    fs.writeFileSync(app, 'v0', 'utf8')
    const h2 = createHarness({
      cwd,
      sessionId: 'r2-p1b-2',
      initialEntries: [root, nA],
      confirmImpl: async () => confirmAnswer
    })
    const c2 = h2.makeCtx()
    confirmAnswer = true
    await h2.handlers.get('session_start')?.({}, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'opA1', toolName: 'write', input: { path: 'app.ts' } }, c2)
    fs.writeFileSync(app, 'v1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'opA1', isError: false }, c2)
    fs.writeFileSync(app, 'user-work', 'utf8')
    await h2.handlers.get('tool_call')?.({ toolCallId: 'opA2', toolName: 'edit', input: { path: 'app.ts' } }, c2)
    fs.writeFileSync(app, 'v2', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'opA2', isError: false }, c2)

    confirmAnswer = false
    h2.setBranch([root, nB])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'edit', input: { path: 'app.ts' } }, c2)
    fs.writeFileSync(app, 'v3', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, c2)

    await h2.commands.get('undo')?.handler('1', c2)
    expect(fs.readFileSync(app, 'utf8')).toBe('v2')
    expect(loadState('r2-p1b-2').diskStack?.map((o) => o.id)).toEqual(['opA1', 'opA2'])
  })

  it('R2-P2 cleanups: symmetric unrolled session_tree, corrupt copy fallback, unreadable write, MAX_STACK fold, concurrent previousStat', async () => {
    const { cwd, stateDir } = setupTempWorkspace()

    // P2-1: symmetric !err.rolledBack in session_tree updates rewindDeleted on unrolled delete
    const d1 = path.join(cwd, 'del1.txt')
    const w2 = path.join(cwd, 'wr2.txt')
    fs.writeFileSync(d1, 'd1', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const hUnroll = createHarness({ cwd, sessionId: 'r2-p2-unroll', initialEntries: [root, nA], confirmImpl: async () => true })
    const cu = hUnroll.makeCtx()
    await hUnroll.handlers.get('session_start')?.({}, cu)
    // Capture created file FIRST so rewind deletes cr.txt before failing on del1.txt
    const created = path.join(cwd, 'cr.txt')
    await hUnroll.handlers.get('tool_call')?.({ toolCallId: 'u1', toolName: 'write', input: { path: 'cr.txt' } }, cu)
    fs.writeFileSync(created, 'c1', 'utf8')
    await hUnroll.handlers.get('tool_result')?.({ toolCallId: 'u1', isError: false }, cu)
    await hUnroll.handlers.get('tool_call')?.({ toolCallId: 'u2', toolName: 'write', input: { path: 'del1.txt' } }, cu)
    fs.writeFileSync(d1, 'd2', 'utf8')
    await hUnroll.handlers.get('tool_result')?.({ toolCallId: 'u2', isError: false }, cu)
    hUnroll.setBranch([root])
    let failUndoRollback = false
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === d1 && Buffer.from(data as Buffer).toString('utf8') === 'd1') {
        failUndoRollback = true
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      if (failUndoRollback && String(p) === created) {
        throw Object.assign(new Error('EROFS'), { code: 'EROFS' })
      }
      return actualWrite(p, data, enc)
    }
    await expect(hUnroll.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, cu)).rejects.toThrow('EIO')
    fsHooks.writeFileSync = undefined
    expect(loadState('r2-p2-unroll').rewindDeleted).toContain(created)

    // P2-2: saveState and loadState fold evicted baselines past MAX_STACK instead of raw .slice
    const bigOps: UndoOperation[] = []
    const bigFile = path.join(cwd, 'big.txt')
    for (let i = 0; i < MAX_STACK + 2; i++) {
      bigOps.push(makeOp(`b${i}`, bigFile, { exists: true, content: `v${i}` }, { exists: true, content: `v${i + 1}` }))
    }
    saveState('r2-p2-fold', { stack: bigOps, diskStack: bigOps, history: [] })
    const reloaded = loadState('r2-p2-fold')
    expect(reloaded.stack).toHaveLength(MAX_STACK)
    expect(reloaded.stack[0]?.files[0]?.previousContent).toBe('v0')
    expect(reloaded.diskStack?.[0]?.files[0]?.previousContent).toBe('v0')

    // P2-4: applyTreeFileCheckoutDetailed throws before.error on unreadable write target before mutating
    const dirTarget = path.join(cwd, 'ro-dir')
    fs.mkdirSync(dirTarget)
    const opWriteDir = makeOp('wd', dirTarget, { exists: false }, { exists: true, content: 'x' })
    expect(() => applyTreeFileCheckoutDetailed([], [opWriteDir], cwd, { skipUntracked: false })).toThrow(
      TreeCheckoutError
    )
    expect(fs.statSync(dirTarget).isDirectory()).toBe(true)

    // P2-5: preserveStateAsBackup copy fallback succeeds even when existing statePath is already corrupt
    const corruptMain = path.join(stateDir, 'corrupt-replace.json')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(corruptMain, '{corrupt', 'utf8')
    let firstRename = true
    fsHooks.renameSync = (src, dst, actualRename) => {
      if (String(dst) === corruptMain && firstRename) {
        firstRename = false
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }
      if (String(src) === corruptMain && String(dst) === `${corruptMain}.bak`) {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      }
      actualRename(src, dst)
    }
    const freshOp = makeOp('ok1', w2, { exists: false }, { exists: true, content: 'ok' })
    saveState('corrupt-replace', { stack: [freshOp], history: [] })
    fsHooks.renameSync = undefined
    expect(loadState('corrupt-replace').stack.map((o) => o.id)).toEqual(['ok1'])

    // P2-6: concurrent tool_call coalescing preserves previousStat and clears stale treeBaseline on rebase
    const ccFile = path.join(cwd, 'cc.txt')
    fs.writeFileSync(ccFile, 'v0', 'utf8')
    const hCc = createHarness({ cwd, sessionId: 'r2-p2-cc', initialEntries: [root, nA], confirmImpl: async () => true })
    const cCc = hCc.makeCtx()
    await hCc.handlers.get('session_start')?.({}, cCc)
    await hCc.handlers.get('tool_call')?.({ toolCallId: 'c1', toolName: 'write', input: { path: 'cc.txt' } }, cCc)
    await hCc.handlers.get('tool_call')?.({ toolCallId: 'c2', toolName: 'edit', input: { path: 'cc.txt' } }, cCc)
    fs.writeFileSync(ccFile, 'v1', 'utf8')
    await hCc.handlers.get('tool_result')?.({ toolCallId: 'c1', isError: false }, cCc)
    fs.writeFileSync(ccFile, 'v2', 'utf8')
    await hCc.handlers.get('tool_result')?.({ toolCallId: 'c2', isError: false }, cCc)
    const ccState = loadState('r2-p2-cc')
    expect(ccState.stack).toHaveLength(2)
    expect(ccState.stack[0]?.files[0]?.previousContent).toBe('v0')
    expect(ccState.stack[1]?.files[0]?.previousContent).toBe('v1')
    expect(ccState.stack[1]?.files[0]?.afterContent).toBe('v2')
  })

  // --- Round-3 Blind Review Regressions (3 P1, 4 P2) ---

  it('R3-P1-A: maskedUnreverted excludes selectively-undone ops and drops trailing descendant ops', async () => {
    // Scenario 1: op1(v0->v1) + op2(v1->v2) on n1, selective undo of op1 on child n2 ->
    //             n2 -> n1 -> n2 -> /undo 1 -> n2 -> root has ZERO false "Untracked file edits" prompts.
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'a.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const n2: SessionEntryLike = { id: 'n2', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    const h = createHarness({
      cwd,
      sessionId: 'r3-p1a-1',
      initialEntries: [root, n1],
      confirmImpl: async (title) => {
        titles.push(title)
        return true
      }
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)

    // Move to child n2 and selectively undo op1 directly on persisted state (matching picker undo on n2)
    h.setBranch([root, n1, n2])
    const s = loadState('r3-p1a-1')
    const selRes = undoSelectedOperations(s, cwd, new Set(['op1']), 'n2', {
      activeBranchEntryIds: new Set(['root', 'n1', 'n2'])
    })
    expect(selRes.steps).toBe(1)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v2')
    saveState('r3-p1a-1', s)
    await h.handlers.get('session_start')?.({}, ctx)

    // Jump n2 -> n1 (no-op -> diskStack has [op1, op2]) then n1 -> n2 (must NOT retain undone op1!)
    h.setBranch([root, n1])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'n2', newLeafId: 'n1' }, ctx)
    h.setBranch([root, n1, n2])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'n2' }, ctx)
    expect(loadState('r3-p1a-1').diskStack?.map((o) => o.id)).toEqual(['op2'])

    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
    expect(loadState('r3-p1a-1').diskStack).toEqual([])

    titles.length = 0
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'n2', newLeafId: 'root' }, ctx)
    expect(titles).toEqual([])

    // Scenario 2: genuine masked prefix [opA, opB1, opB2, opB3] -> [opB1] retains ONLY [opA, opB1] and drops opB2, opB3
    const p2 = path.join(cwd, 'p2.txt')
    fs.writeFileSync(p2, 'v1', 'utf8')
    const opA = makeOp('opA', p2, { exists: true, content: 'orig' }, { exists: true, content: 'v0' }, { sessionEntryId: 'nA' })
    const opB1 = makeOp('opB1', p2, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'n1' })
    const opB2 = makeOp('opB2', p2, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'n2' })
    const opB3 = makeOp('opB3', p2, { exists: true, content: 'v2' }, { exists: true, content: 'v1' }, { sessionEntryId: 'n3' })
    saveState('r3-p1a-2', {
      stack: [opB1, opB2, opB3],
      diskStack: [opA, opB1, opB2, opB3],
      history: [
        { type: 'capture', entryId: 'n1', operation: opB1 },
        { type: 'capture', entryId: 'n2', operation: opB2 },
        { type: 'capture', entryId: 'n3', operation: opB3 }
      ]
    })
    const n3: SessionEntryLike = { id: 'n3', type: 'message', message: { role: 'assistant', timestamp: 4 } }
    const h2 = createHarness({ cwd, sessionId: 'r3-p1a-2', initialEntries: [root, n1, n2, n3], confirmImpl: async () => true })
    const c2 = h2.makeCtx()
    await h2.handlers.get('session_start')?.({}, c2)
    h2.setBranch([root, n1])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'n3', newLeafId: 'n1' }, c2)
    expect(loadState('r3-p1a-2').diskStack?.map((o) => o.id)).toEqual(['opA', 'opB1'])
  })

  it('R3-P1-B: updateDiskStackAfterUndo drops foreign post-undone ops and keeps compatible prefix', async () => {
    // Scenario 1: opA on nA -> declined nA->nB -> opB on nB -> declined nB->nA -> /undo 1 on nA empties diskStack
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'f.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    let confirmAnswer = true
    const h = createHarness({
      cwd,
      sessionId: 'r3-p1b-1',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return confirmAnswer
      }
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'f.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    confirmAnswer = false
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'f.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v2', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, ctx)

    confirmAnswer = false
    h.setBranch([root, nA])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
    // User confirms overwriting 'v2' (foreign opB) on /undo 1
    confirmAnswer = true
    await h.commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('v0')
    expect(loadState('r3-p1b-1').diskStack).toEqual([])

    titles.length = 0
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(titles).toEqual([])

    // Scenario 2: [opA1(v0->v1), opA2(v1->v2)] + foreign opB(v2->v3) -> undo opA2 leaves [opA1] so next /undo 1 succeeds unblocked
    const g = path.join(cwd, 'g.txt')
    fs.writeFileSync(g, 'v3', 'utf8')
    const opA1 = makeOp('opA1', g, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const opA2 = makeOp('opA2', g, { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
    const opB = makeOp('opB', g, { exists: true, content: 'v2' }, { exists: true, content: 'v3' })
    const st: SessionUndoState = {
      stack: [opA1, opA2],
      diskStack: [opA1, opA2, opB],
      history: []
    }
    const u1 = undoRecentOperations(st, cwd, 1, 'nA', { allowUntracked: true })
    expect(u1.steps).toBe(1)
    expect(fs.readFileSync(g, 'utf8')).toBe('v1')
    expect(st.diskStack?.map((o) => o.id)).toEqual(['opA1'])
    const u2 = undoRecentOperations(st, cwd, 1, 'nA')
    expect(u2.steps).toBe(1)
    expect(u2.blocked).toBeUndefined()
    expect(fs.readFileSync(g, 'utf8')).toBe('v0')
    expect(st.diskStack).toEqual([])

    // Incompatible prefix check when remOps is empty: manual edit between op1 and op2 drops op1
    const inc = path.join(cwd, 'inc.txt')
    const i1 = makeOp('i1', inc, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const i2 = makeOp('i2', inc, { exists: true, content: 'manual' }, { exists: true, content: 'v2' })
    expect(updateDiskStackAfterUndo([i1, i2], [i1, i2], [], new Set(['i2']), new Set([inc]))).toEqual([])
  })

  it('R3-P1-C: consenting /tree jump aligns diskStack and diskMeta when disk matches desired target', async () => {
    // Scenario 1: manual revert to 'v0' -> consenting /tree nA -> root aligns diskStack/diskMeta so next jumps do not prompt
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'rev.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    const h = createHarness({
      cwd,
      sessionId: 'r3-p1c-1',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return true
      }
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'rev.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, ctx)

    fs.writeFileSync(absPath, 'v0', 'utf8')
    h.setBranch([root])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
    expect(loadState('r3-p1c-1').diskStack).toEqual([])

    titles.length = 0
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'root' }, ctx)
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)
    expect(titles).toEqual([])

    // Scenario 2: cross-branch manual edit 'v1' -> 'v2' -> consenting /tree nA -> nB aligns diskStack=[opB] so nB -> root restores 'original'
    const cb = path.join(cwd, 'cb.txt')
    fs.writeFileSync(cb, 'original', 'utf8')
    const h2 = createHarness({
      cwd,
      sessionId: 'r3-p1c-2',
      initialEntries: [root, nB],
      confirmImpl: async () => true
    })
    const c2 = h2.makeCtx()
    await h2.handlers.get('session_start')?.({}, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'opB', toolName: 'write', input: { path: 'cb.txt' } }, c2)
    fs.writeFileSync(cb, 'v2', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'opB', isError: false }, c2)

    h2.setBranch([root])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, c2)
    fs.rmSync(cb)
    h2.setBranch([root, nA])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, c2)
    await h2.handlers.get('tool_call')?.({ toolCallId: 'opA', toolName: 'write', input: { path: 'cb.txt' } }, c2)
    fs.writeFileSync(cb, 'v1', 'utf8')
    await h2.handlers.get('tool_result')?.({ toolCallId: 'opA', isError: false }, c2)

    fs.writeFileSync(cb, 'v2', 'utf8')
    h2.setBranch([root, nB])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, c2)
    expect(loadState('r3-p1c-2').diskStack?.map((o) => o.id)).toEqual(['opB'])

    h2.setBranch([root])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, c2)
    expect(fs.existsSync(cb)).toBe(true)
    expect(fs.readFileSync(cb, 'utf8')).toBe('original')
  })

  it('R3-P2: removeOperationsAndSplice clears treeBaseline when absent and rolled-back /tree preserves pre-jump state.stack', async () => {
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'tb.txt')

    // P2-1: first removed op lacks treeBaseline -> must clear surviving op's treeBaseline
    const op1 = makeOp('r1', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
    const op2: UndoOperation = {
      id: 'r2',
      toolName: 'write',
      timestamp: Date.now(),
      files: [
        {
          absPath,
          previousExists: true,
          previousContent: 'v1',
          afterExists: true,
          afterContent: 'v2',
          treeBaseline: { exists: false }
        }
      ]
    }
    const spliced = removeOperationsAndSplice([op1, op2], new Set(['r1']))
    expect(spliced[0]?.files[0]?.previousContent).toBe('v0')
    expect(spliced[0]?.files[0]?.treeBaseline).toBeUndefined()

    // P2-4: err.rolledBack === true in session_tree restores previousStack (not previousDiskStack)
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    fs.writeFileSync(absPath, 'v1', 'utf8')
    const opA = makeOp('opA', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'nA' })
    const opB = makeOp('opB', absPath, { exists: true, content: 'v0' }, { exists: true, content: 'v2' }, { sessionEntryId: 'nB' })
    saveState('r3-p2-stack', {
      stack: [opB],
      diskStack: [opA],
      history: [
        { type: 'capture', entryId: 'nA', operation: opA },
        { type: 'capture', entryId: 'nB', operation: opB }
      ]
    })
    const h = createHarness({ cwd, sessionId: 'r3-p2-stack', initialEntries: [root, nB], confirmImpl: async () => true })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    fsHooks.writeFileSync = (p, data, enc, actualWrite) => {
      if (String(p) === absPath && Buffer.from(data as Buffer).toString('utf8') === 'v0') {
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      }
      return actualWrite(p, data, enc)
    }
    h.setBranch([root])
    await expect(h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)).rejects.toThrow('EIO')
    fsHooks.writeFileSync = undefined
    const saved = loadState('r3-p2-stack')
    expect(saved.stack.map((o) => o.id)).toEqual(['opB'])
    expect(saved.diskStack?.map((o) => o.id)).toEqual(['opA'])
  })

  // --- Round-4 Blind Review Regressions (2 P1, 4 P2) ---

  it('R4-P1-A: masked prefix preserves exact chronological order for interleaved single-file and multi-file ops', async () => {
    // Scenario 1: root -> n1 -> nA / root -> n1 -> nB -> nB2:
    // op1(v0->v1) at n1, op2(v1->v2) at nA, declined nA->nB, op3(v2->v3) at nB, no-op nB->nB2.
    // Must preserve diskStack = [op1, op2, op3] (NOT [op2, op1, op3]).
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 4 } }
    const nB2: SessionEntryLike = { id: 'nB2', type: 'message', message: { role: 'assistant', timestamp: 5 } }

    const setupScenario1 = async (sessionId: string) => {
      const { cwd } = setupTempWorkspace()
      const absPath = path.join(cwd, 'a.txt')
      fs.writeFileSync(absPath, 'v0', 'utf8')
      let confirmAnswer = true
      const titles: string[] = []
      const h = createHarness({
        cwd,
        sessionId,
        initialEntries: [root, n1],
        confirmImpl: async (title) => {
          titles.push(title)
          return confirmAnswer
        }
      })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(absPath, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root, n1, nA])
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(absPath, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      confirmAnswer = false
      h.setBranch([root, n1, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(absPath, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      confirmAnswer = true
      h.setBranch([root, n1, nB, nB2])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nB2' }, ctx)
      return { cwd, absPath, h, ctx, titles }
    }

    // Branch A: rewind nB2 -> root must restore 'v0' (NOT 'v1')
    const s1Root = await setupScenario1('r4-p1a-1')
    expect(loadState('r4-p1a-1').diskStack?.map((o) => o.id)).toEqual(['op1', 'op2', 'op3'])
    s1Root.h.setBranch([root])
    await s1Root.h.handlers.get('session_tree')?.({ oldLeafId: 'nB2', newLeafId: 'root' }, s1Root.ctx)
    expect(fs.readFileSync(s1Root.absPath, 'utf8')).toBe('v0')

    // Branch B (fresh workspace, intact diskMeta): /undo 1 restores 'v2', leaves [op1, op2], and nB2 -> nA has zero prompts
    const s1Undo = await setupScenario1('r4-p1a-1-undo')
    expect(loadState('r4-p1a-1-undo').diskStack?.map((o) => o.id)).toEqual(['op1', 'op2', 'op3'])
    await s1Undo.h.commands.get('undo')?.handler('1', s1Undo.ctx)
    expect(fs.readFileSync(s1Undo.absPath, 'utf8')).toBe('v2')
    expect(loadState('r4-p1a-1-undo').diskStack?.map((o) => o.id)).toEqual(['op1', 'op2'])
    s1Undo.titles.length = 0
    s1Undo.h.setBranch([root, n1, nA])
    await s1Undo.h.handlers.get('session_tree')?.({ oldLeafId: 'nB2', newLeafId: 'nA' }, s1Undo.ctx)
    expect(s1Undo.titles).toEqual([])

    const { cwd } = s1Root
    // Scenario 2: multi-file [op1(B), op2(A,B), op3(A,B)] with nextStack=[op3(A,B)] (A before B).
    const fileA = path.join(cwd, 'ma.txt')
    const fileB = path.join(cwd, 'mb.txt')
    fs.writeFileSync(fileA, 'a2', 'utf8')
    fs.writeFileSync(fileB, 'b3', 'utf8')
    const op1: UndoOperation = {
      id: 'mp1',
      toolName: 'write',
      timestamp: 1,
      files: [{ absPath: fileB, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }]
    }
    const op2: UndoOperation = {
      id: 'mp2',
      toolName: 'write',
      timestamp: 2,
      files: [
        { absPath: fileA, previousExists: true, previousContent: 'a0', afterExists: true, afterContent: 'a1' },
        { absPath: fileB, previousExists: true, previousContent: 'b1', afterExists: true, afterContent: 'b2' }
      ]
    }
    const op3: UndoOperation = {
      id: 'mp3',
      toolName: 'write',
      timestamp: 3,
      files: [
        { absPath: fileA, previousExists: true, previousContent: 'a1', afterExists: true, afterContent: 'a2' },
        { absPath: fileB, previousExists: true, previousContent: 'b2', afterExists: true, afterContent: 'b3' }
      ]
    }
    saveState('r4-p1a-2', {
      stack: [op3],
      diskStack: [op1, op2, op3],
      history: [{ type: 'capture', entryId: 'nB', operation: op3 }]
    })
    const hMulti = createHarness({
      cwd,
      sessionId: 'r4-p1a-2',
      initialEntries: [root, nB],
      confirmImpl: async () => true
    })
    const cMulti = hMulti.makeCtx()
    await hMulti.handlers.get('session_start')?.({}, cMulti)
    hMulti.setBranch([root, nB, nB2])
    await hMulti.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nB2' }, cMulti)
    expect(loadState('r4-p1a-2').diskStack?.map((o) => o.id)).toEqual(['mp1', 'mp2', 'mp3'])

    hMulti.setBranch([root])
    await hMulti.handlers.get('session_tree')?.({ oldLeafId: 'nB2', newLeafId: 'root' }, cMulti)
    expect(fs.readFileSync(fileA, 'utf8')).toBe('a0')
    expect(fs.readFileSync(fileB, 'utf8')).toBe('b0')

    // Scenario 3 (TLC-caught trace from AncestorChainAndUndoOrder):
    // n1: op1(v0->v1) -> n1->root (Yes) -> root->nA (No) -> nA: op2(v0->v2) -> nA->n1 (No) ->
    // n1: op3(v2->v3) -> no-op n1->n1 must yield diskStack=[op2, op3] (NOT [op2, op3, op1]),
    // and n1->root must restore 'v0' with zero "Untracked file edits" prompts.
    const s3File = path.join(cwd, 'tlc-r4.txt')
    fs.writeFileSync(s3File, 'v0', 'utf8')
    let s3Confirm = true
    const s3Titles: string[] = []
    const h3 = createHarness({
      cwd,
      sessionId: 'r4-p1a-3',
      initialEntries: [root, n1],
      confirmImpl: async (title) => {
        s3Titles.push(title)
        return s3Confirm
      }
    })
    const c3 = h3.makeCtx()
    await h3.handlers.get('session_start')?.({}, c3)
    await h3.handlers.get('tool_call')?.({ toolCallId: 't1', toolName: 'write', input: { path: 'tlc-r4.txt' } }, c3)
    fs.writeFileSync(s3File, 'v1', 'utf8')
    await h3.handlers.get('tool_result')?.({ toolCallId: 't1', isError: false }, c3)
    await h3.handlers.get('turn_end')?.({}, c3)

    h3.setBranch([root])
    await h3.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, c3)
    expect(fs.readFileSync(s3File, 'utf8')).toBe('v0')

    s3Confirm = false
    h3.setBranch([root, n1, nA])
    await h3.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, c3)
    await h3.handlers.get('tool_call')?.({ toolCallId: 't2', toolName: 'write', input: { path: 'tlc-r4.txt' } }, c3)
    fs.writeFileSync(s3File, 'v2', 'utf8')
    await h3.handlers.get('tool_result')?.({ toolCallId: 't2', isError: false }, c3)
    await h3.handlers.get('turn_end')?.({}, c3)

    s3Confirm = false
    h3.setBranch([root, n1])
    await h3.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'n1' }, c3)
    await h3.handlers.get('tool_call')?.({ toolCallId: 't3', toolName: 'write', input: { path: 'tlc-r4.txt' } }, c3)
    fs.writeFileSync(s3File, 'v3', 'utf8')
    await h3.handlers.get('tool_result')?.({ toolCallId: 't3', isError: false }, c3)
    await h3.handlers.get('turn_end')?.({}, c3)

    s3Confirm = true
    await h3.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'n1' }, c3)
    expect(loadState('r4-p1a-3').diskStack?.map((o) => o.id)).toEqual(['t2', 't3'])

    s3Titles.length = 0
    h3.setBranch([root])
    await h3.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, c3)
    expect(s3Titles).not.toContain('Untracked file edits')
    expect(fs.readFileSync(s3File, 'utf8')).toBe('v0')

    // Scenario 4 (2nd TLC-caught trace from AncestorChainAndUndoOrder):
    // n1: s4-1(v0->v1) -> nA: undo(s4-1) -> nA->n1 (Yes -> 'v1') -> n1: s4-2(v1->v2) ->
    // n1->nA (no-op): undo(s4-1) preceded s4-2 so s4-2 was NOT spliced with 'v0'.
    // Must keep ['s4-1', 's4-2'] in diskStack and restore 'v0' on nA->root (NOT 'v1').
    const s4File = path.join(cwd, 'tlc-r4-unspliced.txt')
    fs.writeFileSync(s4File, 'v2', 'utf8')
    const s4Op1 = makeOp('s4-1', s4File, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'n1' })
    const s4Op2 = makeOp('s4-2', s4File, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'n1' })
    saveState('r4-p1a-4', {
      stack: [s4Op1, s4Op2],
      diskStack: [s4Op1, s4Op2],
      history: [
        { type: 'capture', entryId: 'n1', operation: s4Op1 },
        { type: 'undo', entryId: 'nA', operationIds: ['s4-1'] },
        { type: 'capture', entryId: 'n1', operation: s4Op2 }
      ]
    })
    const h4 = createHarness({ cwd, sessionId: 'r4-p1a-4', initialEntries: [root, n1], confirmImpl: async () => true })
    const c4 = h4.makeCtx()
    await h4.handlers.get('session_start')?.({}, c4)
    h4.setBranch([root, n1, nA])
    await h4.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'nA' }, c4)
    expect(loadState('r4-p1a-4').diskStack?.map((o) => o.id)).toEqual(['s4-1', 's4-2'])

    h4.setBranch([root])
    await h4.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, c4)
    expect(fs.readFileSync(s4File, 'utf8')).toBe('v0')
  })

  it('R4-P1-B: updateDiskStackAfterUndo keeps missing remOps, checks prevStack for empty remOps, and merges multi-file order cleanly', async () => {
    const { cwd } = setupTempWorkspace()
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const n2: SessionEntryLike = { id: 'n2', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 4 } }

    // Scenario 1: prevDiskStack=[op1], stack=[op1, op2], selective undo of op1 keeps [op2'] in diskStack
    const titles: string[] = []
    const setupR4P1B1 = async (sessionId: string) => {
      const ws = setupTempWorkspace()
      const s1File = path.join(ws.cwd, 's1.txt')
      fs.writeFileSync(s1File, 'v0', 'utf8')
      let confirmAnswer = true
      const h1 = createHarness({
        cwd: ws.cwd,
        sessionId,
        initialEntries: [root, n1],
        confirmImpl: async (title) => {
          titles.push(title)
          return confirmAnswer
        }
      })
      const c1 = h1.makeCtx()
      await h1.handlers.get('session_start')?.({}, c1)
      await h1.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 's1.txt' } }, c1)
      fs.writeFileSync(s1File, 'v1', 'utf8')
      await h1.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, c1)
      await h1.handlers.get('turn_end')?.({}, c1)

      h1.setBranch([root, n1, nA])
      await h1.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 's1.txt' } }, c1)
      fs.writeFileSync(s1File, 'v2', 'utf8')
      await h1.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, c1)
      await h1.handlers.get('turn_end')?.({}, c1)

      confirmAnswer = true
      h1.setBranch([root, n1])
      await h1.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'n1' }, c1)
      expect(fs.readFileSync(s1File, 'utf8')).toBe('v1')

      confirmAnswer = false
      h1.setBranch([root, n1, nA])
      await h1.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'nA' }, c1)

      const st1 = loadState(sessionId)
      expect(st1.stack.map((o) => o.id)).toEqual(['op1', 'op2'])
      expect(st1.diskStack?.map((o) => o.id)).toEqual(['op1'])
      const sel1 = undoSelectedOperations(st1, ws.cwd, new Set(['op1']), 'nA', {
        activeBranchEntryIds: new Set(['root', 'n1', 'nA'])
      })
      expect(sel1.blocked).toBeUndefined()
      expect(sel1.steps).toBe(1)
      expect(fs.readFileSync(s1File, 'utf8')).toBe('v2')
      expect(st1.diskStack?.map((o) => o.id)).toEqual(['op2'])
      saveState(sessionId, st1)
      confirmAnswer = true
      await h1.handlers.get('session_start')?.({}, c1)
      return { cwd: ws.cwd, s1File, h1, c1 }
    }

    // Verify rewind to root restores 'v0'
    const b1Root = await setupR4P1B1('r4-p1b-1')
    b1Root.h1.setBranch([root])
    await b1Root.h1.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, b1Root.c1)
    expect(fs.readFileSync(b1Root.s1File, 'utf8')).toBe('v0')

    // Verify /undo 1 on op2' succeeds unblocked and restores 'v0' (fresh workspace, intact diskMeta)
    const b1Undo = await setupR4P1B1('r4-p1b-1-undo')
    await b1Undo.h1.commands.get('undo')?.handler('1', b1Undo.c1)
    expect(fs.readFileSync(b1Undo.s1File, 'utf8')).toBe('v0')

    // Scenario 2: declined jump leaves prevDiskStack=[op1, op2] while stack=[op2'(prev=v0), op3(b)].
    // Undoing op2' must empty diskStack for a.txt instead of keeping stale [op1].
    const a2 = path.join(cwd, 'a2.txt')
    const b2 = path.join(cwd, 'b2.txt')
    fs.writeFileSync(a2, 'v2', 'utf8')
    fs.writeFileSync(b2, 'b0', 'utf8')
    const u1 = makeOp('u1', a2, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'n1' })
    const u2 = makeOp('u2', a2, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'n1' })
    const u2Prime = makeOp('u2', a2, { exists: true, content: 'v0' }, { exists: true, content: 'v2' }, { sessionEntryId: 'n1' })
    const u3 = makeOp('u3', b2, { exists: true, content: 'b0' }, { exists: true, content: 'b1' }, { sessionEntryId: 'n2' })
    saveState('r4-p1b-2', {
      stack: [u2Prime, u3],
      diskStack: [u1, u2],
      history: [
        { type: 'capture', entryId: 'n1', operation: u1 },
        { type: 'capture', entryId: 'n1', operation: u2 },
        { type: 'undo', entryId: 'n2', operationIds: ['u1'] },
        { type: 'capture', entryId: 'n2', operation: u3 }
      ]
    })
    const st2 = loadState('r4-p1b-2')
    const sel2 = undoSelectedOperations(st2, cwd, new Set(['u2']), 'n2', {
      activeBranchEntryIds: new Set(['root', 'n1', 'n2'])
    })
    expect(sel2.steps).toBe(1)
    expect(fs.readFileSync(a2, 'utf8')).toBe('v0')
    expect((st2.diskStack ?? []).filter((o) => o.files.some((f) => f.absPath === a2))).toEqual([])
    saveState('r4-p1b-2', st2)

    titles.length = 0
    const h2 = createHarness({
      cwd,
      sessionId: 'r4-p1b-2',
      initialEntries: [root, n1, n2],
      confirmImpl: async (title) => {
        titles.push(title)
        return true
      }
    })
    const c2 = h2.makeCtx()
    await h2.handlers.get('session_start')?.({}, c2)
    h2.setBranch([root])
    await h2.handlers.get('session_tree')?.({ oldLeafId: 'n2', newLeafId: 'root' }, c2)
    expect(titles).not.toContain('Untracked file edits')

    // Scenario 3: multi-file topological merge, checkout foreign-after drop, and cycle fallback
    const mfA = path.join(cwd, 'mfa.txt')
    const mfB = path.join(cwd, 'mfb.txt')
    const mOp1 = makeOp('mo1', mfA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const mOp2 = makeOp('mo2', mfA, { exists: true, content: 'a1' }, { exists: true, content: 'a2' })
    const mOp2Prime = makeOp('mo2', mfA, { exists: true, content: 'a0' }, { exists: true, content: 'a2' })
    const mOp3B: UndoOperation = {
      id: 'mo3',
      toolName: 'write',
      timestamp: 3,
      files: [{ absPath: mfB, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }]
    }
    const mOp3AB: UndoOperation = {
      id: 'mo3',
      toolName: 'write',
      timestamp: 3,
      files: [
        { absPath: mfA, previousExists: true, previousContent: 'a2', afterExists: true, afterContent: 'a3' },
        { absPath: mfB, previousExists: true, previousContent: 'b0', afterExists: true, afterContent: 'b1' }
      ]
    }
    const merged = updateDiskStackAfterUndo(
      [mOp3B],
      [mOp1, mOp2, mOp3AB],
      [mOp2Prime, mOp3AB],
      new Set(['mo1']),
      new Set([mfA]),
      'checkout'
    )
    expect(merged.map((o) => o.id)).toEqual(['mo2', 'mo3'])
    expect(merged[1]?.files.map((f) => f.absPath).sort()).toEqual([mfA, mfB].sort())

    // Checkout mode drops foreign op2 when undoing op3 from prevDiskStack=[op1, op2, op3]
    const f1 = makeOp('fo1', mfA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const f2 = makeOp('fo2', mfA, { exists: true, content: 'a1' }, { exists: true, content: 'a2' })
    const f3 = makeOp('fo3', mfA, { exists: true, content: 'a2' }, { exists: true, content: 'a3' })
    const f3OnStack = makeOp('fo3', mfA, { exists: true, content: 'a1' }, { exists: true, content: 'a3' })
    const dropped = updateDiskStackAfterUndo(
      [f1, f2, f3],
      [f1, f3OnStack],
      [f1],
      new Set(['fo3']),
      new Set([mfA]),
      'checkout'
    )
    expect(dropped.map((o) => o.id)).toEqual(['fo1'])

    // Synthetic cycle fallback terminates and preserves per-path sequences verbatim
    const cOp1 = makeOp('cyc1', mfA, { exists: true, content: 'a0' }, { exists: true, content: 'a1' })
    const cOp2 = makeOp('cyc2', mfA, { exists: true, content: 'a1' }, { exists: true, content: 'a2' })
    const cOp1B = makeOp('cyc1', mfB, { exists: true, content: 'b1' }, { exists: true, content: 'b2' })
    const cOp2B = makeOp('cyc2', mfB, { exists: true, content: 'b0' }, { exists: true, content: 'b1' })
    const cycSeq = new Map([
      [mfA, [{ op: cOp1, file: cOp1.files[0]! }, { op: cOp2, file: cOp2.files[0]! }]],
      [mfB, [{ op: cOp2B, file: cOp2B.files[0]! }, { op: cOp1B, file: cOp1B.files[0]! }]]
    ])
    const cycOut = assembleOperationsFromPathSequences(cycSeq, [])
    expect(cycOut.filter((o) => o.files.some((f) => f.absPath === mfA)).map((o) => o.id)).toEqual(['cyc1', 'cyc2'])
    expect(cycOut.filter((o) => o.files.some((f) => f.absPath === mfB)).map((o) => o.id)).toEqual(['cyc2', 'cyc1'])
  })

  it('R4-P2: undoSelectedOperations no-op refreshes diskMeta and MAX_STACK-evicted same-branch op is not re-prepended', async () => {
    // P2 #3: manually reverting v1 -> v0 (with new mtime) then selective undo refreshes diskMeta
    const { cwd } = setupTempWorkspace()
    const absPath = path.join(cwd, 'noop.txt')
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const titles: string[] = []
    const h = createHarness({
      cwd,
      sessionId: 'r4-p2-3',
      initialEntries: [root, nA],
      confirmImpl: async (title) => {
        titles.push(title)
        return true
      }
    })
    const ctx = h.makeCtx()
    await h.handlers.get('session_start')?.({}, ctx)
    await h.handlers.get('tool_call')?.({ toolCallId: 'nop1', toolName: 'write', input: { path: 'noop.txt' } }, ctx)
    fs.writeFileSync(absPath, 'v1', 'utf8')
    await h.handlers.get('tool_result')?.({ toolCallId: 'nop1', isError: false }, ctx)

    // Manual revert back to 'v0' with a distinct mtime so diskMeta is stale
    fs.writeFileSync(absPath, 'v0', 'utf8')
    const bumped = new Date(Date.now() + 5000)
    fs.utimesSync(absPath, bumped, bumped)

    const st = loadState('r4-p2-3')
    const sel = undoSelectedOperations(st, cwd, new Set(['nop1']), 'nA', {
      activeBranchEntryIds: new Set(['root', 'nA'])
    })
    expect(sel.steps).toBe(1)
    expect(sel.restored).toEqual([])
    expect(st.diskMeta?.[absPath]?.mtimeMs).toBeCloseTo(bumped.getTime(), -1)
    saveState('r4-p2-3', st)

    await h.handlers.get('session_start')?.({}, ctx)
    titles.length = 0
    h.setBranch([root, nB])
    await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
    expect(titles).toEqual([])

    // P2 #4 (genuine, non-vacuous): diskStack.length <= MAX_STACK so ev-1 is actually present
    // in previousDiskStack when session_tree runs (not stripped by saveState truncation).
    const evFile = path.join(cwd, 'ev.txt')
    const otherFile = path.join(cwd, 'other.txt')
    fs.writeFileSync(evFile, 'v2', 'utf8')
    const ev1 = makeOp('ev-1', evFile, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'nA' })
    const fillerOps: UndoOperation[] = []
    for (let i = 2; i <= MAX_STACK; i++) {
      fillerOps.push(
        makeOp(
          `other-${i}`,
          otherFile,
          { exists: true, content: `o${i - 2}` },
          { exists: true, content: `o${i - 1}` },
          { sessionEntryId: 'nA' }
        )
      )
    }
    const ev51 = makeOp('ev-51', evFile, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'nA' })
    const ev51Folded = makeOp('ev-51', evFile, { exists: true, content: 'v0' }, { exists: true, content: 'v2' }, { sessionEntryId: 'nA' })
    const allHistOps = [ev1, ...fillerOps, ev51]
    saveState('r4-p2-4', {
      stack: [...fillerOps, ev51Folded],
      diskStack: [ev1, ev51],
      history: allHistOps.map((op) => ({ type: 'capture' as const, entryId: 'nA', operation: op }))
    })
    expect(loadState('r4-p2-4').diskStack?.map((o) => o.id)).toEqual(['ev-1', 'ev-51'])
    const hEv = createHarness({ cwd, sessionId: 'r4-p2-4', initialEntries: [root, nA], confirmImpl: async () => true })
    const cEv = hEv.makeCtx()
    await hEv.handlers.get('session_start')?.({}, cEv)
    hEv.setBranch([root, nA, nB])
    await hEv.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, cEv)
    const savedEv = loadState('r4-p2-4')
    const evOps = (savedEv.diskStack ?? []).filter((o) => o.files.some((f) => f.absPath === evFile))
    expect(evOps.map((o) => o.id)).toEqual(['ev-51'])
    expect(evOps[0]?.files[0]?.previousContent).toBe('v0')
  })

  // --- Round-5 Blind Review Regressions (3 P1, 3 P2) ---

  it('R5-P1-A: restore-prev handles hasMissingRemOp, cross-branch opX, empty prevDS, and hasForeignAfter without stale remOps', async () => {
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 4 } }

    // Scenario 1: hasMissingRemOp on /undo 1
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const h = createHarness({ cwd, sessionId: 'r5-p1a-1', initialEntries: [root, n1], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root, n1, nA])
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'n1' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v1')

      ans = false
      h.setBranch([root, n1, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'nA' }, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v1')
      expect(loadState('r5-p1a-1').diskStack?.map((o) => o.id)).toEqual(['op1'])

      titles.length = 0
      ans = true
      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'n1' }, ctx)
      expect(titles).not.toContain('Untracked file edits')
    }

    // Scenario 2: cross-branch opX preserved when /undo 1 restores 'vX'
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const h = createHarness({ cwd, sessionId: 'r5-p1a-2', initialEntries: [root, n1], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root, n1, nA])
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      h.setBranch([root, nB])
      await h.handlers.get('tool_call')?.({ toolCallId: 'opX', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'vX', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'opX', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = false
      h.setBranch([root, n1, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('vX')
      expect(loadState('r5-p1a-2').diskStack?.map((o) => o.id)).toEqual(['opX'])

      titles.length = 0
      ans = true
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      expect(titles).not.toContain('Untracked file edits')
    }

    // Scenario 3: empty prevDS before op3, /undo 1 restores 'v0' -> diskStack becomes []
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const h = createHarness({ cwd, sessionId: 'r5-p1a-3', initialEntries: [root, n1], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root, n1, nA])
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, n1, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nA' }, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      expect(loadState('r5-p1a-3').diskStack).toEqual([])

      titles.length = 0
      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
      expect(titles).not.toContain('Untracked file edits')
    }

    // Scenario 4: hasForeignAfter in restore-prev keeps compatible [op1, op2]
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'f4.txt')
      const op1 = makeOp('op1', f, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
      const op2 = makeOp('op2', f, { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
      const op3 = makeOp('op3', f, { exists: true, content: 'v2' }, { exists: true, content: 'v3' })
      const op4 = makeOp('op4', f, { exists: true, content: 'v3' }, { exists: true, content: 'v4' })
      const res = updateDiskStackAfterUndo(
        [op1, op2, op3, op4],
        [op1, op3],
        [op1],
        new Set(['op3']),
        new Set([f]),
        'restore-prev'
      )
      expect(res.map((o) => o.id)).toEqual(['op1', 'op2'])
    }

    // Scenario 5 (TLC-caught trace from AncestorChainAndUndoOrder):
    // n1: op1(v0->v1) -> n1->root(Yes) -> root->n1(No) -> n1: op2(v0->v2) -> no-op n1->n1
    // must keep diskStack=['op2'] (NOT ['op1', 'op2']), and /undo 1 restores 'v0' with diskStack=[].
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a5.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const h = createHarness({ cwd, sessionId: 'r5-p1a-5', initialEntries: [root, n1], confirmImpl: async () => ans })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a5.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'n1' }, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a5.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'n1' }, ctx)
      expect(loadState('r5-p1a-5').diskStack?.map((o) => o.id)).toEqual(['op2'])

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      expect(loadState('r5-p1a-5').diskStack).toEqual([])
    }

    // Scenario 6 (2nd TLC-caught trace across BOTH specs):
    // n1: op1(v0->v1) -> root(Yes) -> n1(No) -> n1: op2(v0->v2) -> root(Yes) -> n1(Yes) ->
    // /undo 1 (op2) restores 'v0' and leaves diskStack=[] (NOT stale ['op1']), with zero
    // "Untracked file edits" prompts on subsequent n1->root.
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a6.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const h = createHarness({ cwd, sessionId: 'r5-p1a-6', initialEntries: [root, n1], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a6.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'n1' }, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a6.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'n1' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v2')

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      expect(loadState('r5-p1a-6').diskStack).toEqual([])

      titles.length = 0
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, ctx)
      expect(titles).not.toContain('Untracked file edits')
    }
  })

  it('R5-P1-B: firstUndoneIdx < 0 preserves compatible prevDiskStack ops in both restore-prev and checkout modes', async () => {
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 3 } }

    // Scenario 1: flat 1-level tree, both /undo 1 and selective undo with firstUndoneIdx < 0 and remOps = []
    for (const viaSelective of [false, true]) {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'b1.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const sid = viaSelective ? 'r5-p1b-1-sel' : 'r5-p1b-1-rec'
      const h = createHarness({ cwd, sessionId: sid, initialEntries: [root, nB], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'b1.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = false
      h.setBranch([root, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'b1.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v1')

      ans = false
      h.setBranch([root, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)

      if (viaSelective) {
        const st = loadState(sid)
        const sel = undoSelectedOperations(st, cwd, new Set(['op2']), 'nA', {
          activeBranchEntryIds: new Set(['root', 'nA'])
        })
        expect(sel.steps).toBe(1)
        saveState(sid, st)
        await h.handlers.get('session_start')?.({}, ctx)
      } else {
        await h.commands.get('undo')?.handler('1', ctx)
      }

      expect(fs.readFileSync(f, 'utf8')).toBe('v1')
      expect(loadState(sid).diskStack?.map((o) => o.id)).toEqual(['op1'])

      // Verify returning to nB does not falsely prompt "Untracked file edits"
      titles.length = 0
      ans = true
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      expect(titles).not.toContain('Untracked file edits')

      // And jumping to root restores 'v0' (does not strand 'v1')
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
    }

    // Scenario 2: firstUndoneIdx < 0 with non-empty remOps in both modes
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'b2.txt')
      const op1 = makeOp('op1', f, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
      const op2 = makeOp('op2', f, { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
      const op3 = makeOp('op3', f, { exists: true, content: 'v2' }, { exists: true, content: 'v3' })
      expect(
        updateDiskStackAfterUndo([op1, op2], [op1, op3], [op1], new Set(['op3']), new Set([f]), 'restore-prev').map((o) => o.id)
      ).toEqual(['op1', 'op2'])

      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const h = createHarness({ cwd, sessionId: 'r5-p1b-2', initialEntries: [root, nB], confirmImpl: async () => ans })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'b2.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = false
      h.setBranch([root, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'b2.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'b2.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      const branchNAWithExt: SessionEntryLike[] = [root, nA, { id: 'ext-2', type: 'custom' }]
      ans = true
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      ans = false
      h.setBranch(branchNAWithExt)
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)

      const st = loadState('r5-p1b-2')
      const sel = undoSelectedOperations(st, cwd, new Set(['op3']), 'nA', {
        activeBranchEntryIds: new Set(['root', 'nA', 'ext-2'])
      })
      expect(sel.blocked).toBeUndefined()
      expect(sel.steps).toBe(1)
      expect(st.diskStack?.map((o) => o.id)).toEqual(['op1', 'op2'])
      saveState('r5-p1b-2', st)
      await h.handlers.get('session_start')?.({}, ctx)

      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v1')
      expect(loadState('r5-p1b-2').diskStack?.map((o) => o.id)).toEqual(['op1'])

      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
    }

    // longestCompatiblePrefix picks the longest prefix matching target.previous*
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'lcp.txt')
      const opA = makeOp('opA', f, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
      const opB = makeOp('opB', f, { exists: true, content: 'v1' }, { exists: true, content: 'v2' })
      const opC = makeOp('opC', f, { exists: true, content: 'v1' }, { exists: true, content: 'v3' })
      expect(
        updateDiskStackAfterUndo([opA, opB], [opC], [], new Set(['opC']), new Set([f]), 'checkout').map((o) => o.id)
      ).toEqual(['opA'])
    }

    // Scenario 3 (TLC-caught trace from MultiFileUndoAndTreeAlignment):
    // nA: op1(v0->v1) -> nA->nB(No) -> nB: op2(v1->v2, tb='v0') -> nB->root(Yes) -> root->nB(No) ->
    // consenting selective undo of op2 writes 'v1' and synthesizes op2:baseline (v0->v1) so
    // nB->root restores 'v0' and nB->nA has zero "Untracked file edits" prompts.
    for (const jumpTarget of ['root', 'nA'] as const) {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'tb-synth.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const sid = `r5-p1b-3-${jumpTarget}`
      const h = createHarness({ cwd, sessionId: sid, initialEntries: [root, nA], confirmImpl: async (t) => { titles.push(t); return ans } })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'tb-synth.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = false
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'tb-synth.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)

      const st = loadState(sid)
      const sel = undoSelectedOperations(st, cwd, new Set(['op2']), 'nB', {
        allowUntracked: true,
        activeBranchEntryIds: new Set(['root', 'nB'])
      })
      expect(sel.steps).toBe(1)
      expect(fs.readFileSync(f, 'utf8')).toBe('v1')
      expect(st.diskStack?.map((o) => o.id)).toEqual(['op2:baseline'])
      expect(st.diskStack?.[0]?.files[0]?.previousContent).toBe('v0')
      expect(st.diskStack?.[0]?.files[0]?.afterContent).toBe('v1')
      saveState(sid, st)

      await h.handlers.get('session_start')?.({}, ctx)
      titles.length = 0
      ans = true
      if (jumpTarget === 'root') {
        h.setBranch([root])
        await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
        expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      } else {
        h.setBranch([root, nA])
        await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'nA' }, ctx)
        expect(titles).not.toContain('Untracked file edits')
      }
    }

    // Scenario 4 (TLC-caught trace from AncestorChainAndUndoOrder):
    // n1: op1(v0->v1) -> nA: op2(v1->v2) -> nA->nB(No) -> nB: op3(v2->v3) -> nB->root(Yes) -> root->nB(No) ->
    // op3 must inherit treeBaseline='v0' even though state.stack had non-contiguous op1(v0->v1), so
    // consenting /undo 1 on op3 restores 'v2', synthesizes op3:baseline (v0->v2), and nB->root restores 'v0'.
    {
      const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 1.5 } }
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'noncontig-tb.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const h = createHarness({
        cwd,
        sessionId: 'r5-p1b-4',
        initialEntries: [root, n1],
        confirmImpl: async (t) => {
          titles.push(t)
          return ans
        }
      })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'noncontig-tb.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      h.setBranch([root, n1, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'nA' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'noncontig-tb.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = false
      h.setBranch([root, n1, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nB' }, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'noncontig-tb.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      expect(loadState('r5-p1b-4').stack.find((o) => o.id === 'op3')?.files[0]?.treeBaseline).toEqual({
        exists: true,
        content: 'v0',
        encoding: 'utf8'
      })

      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, n1, nB])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'nB' }, ctx)

      ans = true
      await h.commands.get('undo')?.handler('1', ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v2')
      expect(loadState('r5-p1b-4').diskStack?.map((o) => o.id)).toEqual(['op3:baseline'])
      expect(loadState('r5-p1b-4').diskStack?.[0]?.files[0]?.previousContent).toBe('v0')
      expect(loadState('r5-p1b-4').diskStack?.[0]?.files[0]?.afterContent).toBe('v2')

      titles.length = 0
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nB', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      expect(titles).not.toContain('Untracked file edits')
    }
  })

  it('R5-P1-C & P2 #2/#3: evicted splice into foreign opX, transitive spliced-undo exclusion, and checkout foreign-tail strip preserving opX', async () => {
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const nB: SessionEntryLike = { id: 'nB', type: 'message', message: { role: 'assistant', timestamp: 4 } }
    const nA2: SessionEntryLike = { id: 'nA2', type: 'message', message: { role: 'assistant', timestamp: 5 } }

    // R5-P1-C: ev-1 evicted by MAX_STACK - 1 ops on b.txt, with foreign opX between ev-1 and ev-3 in diskStack.
    // No-op jump on a.txt must splice ev-1's 'v0' into opX so rewind to root restores 'v0' (NOT 'v1').
    {
      const { cwd } = setupTempWorkspace()
      const aFile = path.join(cwd, 'a.txt')
      const bFile = path.join(cwd, 'b.txt')
      fs.writeFileSync(aFile, 'v3', 'utf8')
      const ev1 = makeOp('ev-1', aFile, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'n1' })
      const opX = makeOp('opX', aFile, { exists: true, content: 'v1' }, { exists: true, content: 'vX' }, { sessionEntryId: 'nB' })
      const bOps: UndoOperation[] = []
      for (let i = 1; i <= MAX_STACK - 1; i++) {
        bOps.push(makeOp(`b-${i}`, bFile, { exists: true, content: `b${i - 1}` }, { exists: true, content: `b${i}` }, { sessionEntryId: 'nA' }))
      }
      const ev3 = makeOp('ev-3', aFile, { exists: true, content: 'vX' }, { exists: true, content: 'v3' }, { sessionEntryId: 'nA2' })
      const ev3Folded = makeOp('ev-3', aFile, { exists: true, content: 'v0' }, { exists: true, content: 'v3' }, { sessionEntryId: 'nA2' })
      saveState('r5-p1c', {
        stack: [...bOps, ev3Folded],
        diskStack: [ev1, bOps[0]!, opX, ev3],
        history: [
          { type: 'capture', entryId: 'n1', operation: ev1 },
          { type: 'capture', entryId: 'nB', operation: opX },
          ...bOps.map((op) => ({ type: 'capture' as const, entryId: 'nA', operation: op })),
          { type: 'capture', entryId: 'nA2', operation: ev3 }
        ]
      })
      const h = createHarness({ cwd, sessionId: 'r5-p1c', initialEntries: [root, n1, nA, nA2], confirmImpl: async () => true })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA2', newLeafId: 'nA2' }, ctx)
      const aOps = (loadState('r5-p1c').diskStack ?? []).filter((o) => o.files.some((f) => f.absPath === aFile))
      expect(aOps.map((o) => o.id)).toEqual(['opX', 'ev-3'])
      expect(aOps[0]?.files[0]?.previousContent).toBe('v0')

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA2', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(aFile, 'utf8')).toBe('v0')
    }

    // P2 #2: synthetic transitive spliced-undo exclusion
    {
      const { cwd } = setupTempWorkspace()
      const tf = path.join(cwd, 'trans.txt')
      fs.writeFileSync(tf, 'v4', 'utf8')
      const op0 = makeOp('t0', tf, { exists: true, content: 'v0' }, { exists: true, content: 'v1' }, { sessionEntryId: 'nA' })
      const op1 = makeOp('t1', tf, { exists: true, content: 'v1' }, { exists: true, content: 'v2' }, { sessionEntryId: 'nA' })
      const op2 = makeOp('t2', tf, { exists: true, content: 'v2' }, { exists: true, content: 'v3' }, { sessionEntryId: 'nA' })
      const op3 = makeOp('t3', tf, { exists: true, content: 'v3' }, { exists: true, content: 'v4' }, { sessionEntryId: 'nA' })
      const op3Folded = makeOp('t3', tf, { exists: true, content: 'v0' }, { exists: true, content: 'v4' }, { sessionEntryId: 'nA' })
      saveState('r5-p2-2', {
        stack: [op3Folded],
        diskStack: [op0, op1, op2, op3],
        history: [
          { type: 'capture', entryId: 'nA', operation: op0 },
          { type: 'capture', entryId: 'nA', operation: op1 },
          { type: 'capture', entryId: 'nA', operation: op2 },
          { type: 'undo', entryId: 'nA', operationIds: ['t1'] },
          { type: 'capture', entryId: 'nA', operation: op3 },
          { type: 'undo', entryId: 'nA', operationIds: ['t0'] },
          { type: 'undo', entryId: 'nA', operationIds: ['t2'] }
        ]
      })
      const h = createHarness({ cwd, sessionId: 'r5-p2-2', initialEntries: [root, nA], confirmImpl: async () => true })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: 'nA' }, ctx)
      const saved = loadState('r5-p2-2')
      expect(saved.diskStack?.map((o) => o.id)).toEqual(['t3'])
      expect(saved.diskStack?.[0]?.files[0]?.previousContent).toBe('v0')
    }

    // P2 #3: checkout mode strips foreign tail opY while keeping interleaved opX between op1 and op2
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'p23.txt')
      const op1 = makeOp('p1', f, { exists: true, content: 'v0' }, { exists: true, content: 'v1' })
      const opX = makeOp('pX', f, { exists: true, content: 'v1' }, { exists: true, content: 'vX' })
      const op2 = makeOp('p2', f, { exists: true, content: 'vX' }, { exists: true, content: 'v2' })
      const op3 = makeOp('p3', f, { exists: true, content: 'v2' }, { exists: true, content: 'v3' })
      const opY = makeOp('pY', f, { exists: true, content: 'v3' }, { exists: true, content: 'vY' })
      const res = updateDiskStackAfterUndo(
        [op1, opX, op2, op3, opY],
        [op1, op2, op3],
        [op1, op2],
        new Set(['p3']),
        new Set([f]),
        'checkout'
      )
      expect(res.map((o) => o.id)).toEqual(['p1', 'pX', 'p2'])
    }
  })

  it('R6-P1-A: hasUnchainedMissingNext keeps baseline-preserving spliced prefixEntries on tree jump (Scenarios 1 & 2)', async () => {
    const root: SessionEntryLike = { id: 'root', type: 'message', message: { role: 'user', timestamp: 1 } }
    const n1: SessionEntryLike = { id: 'n1', type: 'message', message: { role: 'assistant', timestamp: 2 } }
    const nA: SessionEntryLike = { id: 'nA', type: 'message', message: { role: 'assistant', timestamp: 3 } }
    const n2: SessionEntryLike = { id: 'n2', type: 'message', message: { role: 'assistant', timestamp: 4 } }

    // Scenario 1: pure Pi, linear root -> n1 -> nA, 3 ops; selective undo of {op1, op2} splices 'v0' into op3.
    {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const titles: string[] = []
      const sid = 'r6-p1a-1'
      const h = createHarness({
        cwd,
        sessionId: sid,
        initialEntries: [root, n1],
        confirmImpl: async (t) => {
          titles.push(t)
          return ans
        }
      })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      ans = true
      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n1', newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      ans = false
      h.setBranch([root, n1])
      await h.handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'n1' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')

      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      await h.handlers.get('tool_call')?.({ toolCallId: 'op3', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v3', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op3', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      const branchN1 = [...ctx.sessionManager.getBranch()]
      const n1Leaf = branchN1[branchN1.length - 1]!.id!

      h.setBranch([...branchN1, nA])
      await h.handlers.get('session_tree')?.({ oldLeafId: n1Leaf, newLeafId: 'nA' }, ctx)

      const st = loadState(sid)
      const sel = undoSelectedOperations(st, cwd, new Set(['op1', 'op2']), 'nA', {
        activeBranchEntryIds: new Set([...branchN1.map((e) => e.id!), 'nA'])
      })
      expect(sel.steps).toBe(2)
      expect(sel.blocked).toBeUndefined()
      expect(fs.readFileSync(f, 'utf8')).toBe('v3')
      expect(st.diskStack?.map((o) => o.id)).toEqual(['op3'])
      expect(st.diskStack?.[0]?.files[0]?.previousContent).toBe('v0')
      saveState(sid, st)
      await h.handlers.get('session_start')?.({}, ctx)

      ans = true
      titles.length = 0
      h.setBranch(branchN1)
      await h.handlers.get('session_tree')?.({ oldLeafId: 'nA', newLeafId: n1Leaf }, ctx)
      expect(titles).not.toContain('Untracked file edits')
      expect(fs.readFileSync(f, 'utf8')).toBe('v3')
      expect(loadState(sid).diskStack?.[0]?.files[0]?.previousContent).toBe('v0')

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: n1Leaf, newLeafId: 'root' }, ctx)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
      expect(titles).not.toContain('Untracked file edits')
    }

    // Scenario 2: ExternalDelete and ManualEdit variants preserve 'v0' baseline across n2 -> n1 -> root.
    for (const variant of ['delete', 'edit'] as const) {
      const { cwd } = setupTempWorkspace()
      const f = path.join(cwd, 'a.txt')
      fs.writeFileSync(f, 'v0', 'utf8')
      let ans = true
      const sid = `r6-p1a-2-${variant}`
      const h = createHarness({
        cwd,
        sessionId: sid,
        initialEntries: [root, n1],
        confirmImpl: async () => ans
      })
      const ctx = h.makeCtx()
      await h.handlers.get('session_start')?.({}, ctx)
      await h.handlers.get('tool_call')?.({ toolCallId: 'op1', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v1', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op1', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      if (variant === 'delete') {
        fs.unlinkSync(f)
      } else {
        fs.writeFileSync(f, 'ext', 'utf8')
      }

      await h.handlers.get('tool_call')?.({ toolCallId: 'op2', toolName: 'write', input: { path: 'a.txt' } }, ctx)
      fs.writeFileSync(f, 'v2', 'utf8')
      await h.handlers.get('tool_result')?.({ toolCallId: 'op2', isError: false }, ctx)
      await h.handlers.get('turn_end')?.({}, ctx)

      const branchN1 = [...ctx.sessionManager.getBranch()]
      const n1Leaf = branchN1[branchN1.length - 1]!.id!

      h.setBranch([...branchN1, n2])
      await h.handlers.get('session_tree')?.({ oldLeafId: n1Leaf, newLeafId: 'n2' }, ctx)

      const st = loadState(sid)
      const sel = undoSelectedOperations(st, cwd, new Set(['op1']), 'n2', {
        activeBranchEntryIds: new Set([...branchN1.map((e) => e.id!), 'n2'])
      })
      expect(sel.steps).toBe(1)
      expect(st.diskStack?.[0]?.files[0]?.previousExists).toBe(true)
      expect(st.diskStack?.[0]?.files[0]?.previousContent).toBe('v0')
      saveState(sid, st)
      await h.handlers.get('session_start')?.({}, ctx)

      ans = true
      h.setBranch(branchN1)
      await h.handlers.get('session_tree')?.({ oldLeafId: 'n2', newLeafId: n1Leaf }, ctx)
      expect(loadState(sid).diskStack?.[0]?.files[0]?.previousExists).toBe(true)
      expect(loadState(sid).diskStack?.[0]?.files[0]?.previousContent).toBe('v0')

      h.setBranch([root])
      await h.handlers.get('session_tree')?.({ oldLeafId: n1Leaf, newLeafId: 'root' }, ctx)
      expect(fs.existsSync(f)).toBe(true)
      expect(fs.readFileSync(f, 'utf8')).toBe('v0')
    }
  })

  it('R6 P2 #1: undoRecentOperations restoring previousExists=false onto already-missing file clears stale metadata and records rewindDeleted', () => {
    const { cwd } = setupTempWorkspace()
    const f = path.join(cwd, 'gone.txt')
    const op1 = makeOp('op1', f, { exists: false }, { exists: true, content: 'created' }, { sessionEntryId: 'n1' })
    const state: SessionUndoState = {
      stack: [op1],
      diskStack: [op1],
      history: [{ type: 'capture', entryId: 'n1', operation: op1 }],
      diskMeta: { [f]: { size: 7, mtimeMs: 1234, ino: 1 } },
      adopted: { [f]: { exists: true, content: 'created', encoding: 'utf8' } },
      pins: [f],
      rewindDeleted: []
    }
    const res = undoRecentOperations(state, cwd, 1, 'n1', {
      allowOutsideDeletions: true,
      allowPinned: true
    })
    expect(res.steps).toBe(1)
    expect(res.blocked).toBeUndefined()
    expect(state.diskMeta?.[f]).toBeUndefined()
    expect(state.adopted?.[f]).toBeUndefined()
    expect(state.pins).not.toContain(f)
    expect(state.rewindDeleted).toContain(f)
  })
})
