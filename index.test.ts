import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  adoptUntrackedDiskEdits,
  applyTreeFileCheckout,
  findOutsideDeletions,
  findUntrackedDiskEdits,
  loadState,
  planTreeFileCheckout,
  plannedTreeFileChanges,
  pruneStalePins,
  rebuildStackFromHistory,
  saveState,
  type UndoOperation
} from './reverse-last-state'
import {
  captureTurnLeafId,
  recordCapturedOperation,
  undoRecentOperations,
  undoSelectedOperations
} from './reverse-last-capture'
import reverseLastExtension from './index'

type Operation = {
  id: string
  toolName: 'write'
  timestamp: number
  files: []
  sessionEntryId: string
}

function operation(id: string, entryId: string): Operation {
  return { id, toolName: 'write', timestamp: 1, files: [], sessionEntryId: entryId }
}

function manager(...ids: string[]) {
  return {
    getBranch: () => ids.map((id) => ({ id })),
    getEntries: () => ids.map((id) => ({ id }))
  }
}

describe('rebuildStackFromHistory', () => {
  it('keeps captures that belong to the active /tree branch', () => {
    const first = operation('first', 'capture-a')
    const second = operation('second', 'capture-b')
    const state = {
      stack: [] as Operation[],
      history: [
        { type: 'capture' as const, entryId: 'capture-a', operation: first },
        { type: 'capture' as const, entryId: 'capture-b', operation: second }
      ]
    }

    rebuildStackFromHistory(state, manager('root', 'capture-a'))

    expect(state.stack.map((item) => item.id)).toEqual(['first'])
  })

  it('replays undo records only when their branch is active', () => {
    const first = operation('first', 'capture-a')
    const state = {
      stack: [] as Operation[],
      history: [
        { type: 'capture' as const, entryId: 'capture-a', operation: first },
        { type: 'undo' as const, entryId: 'undo-a', operationIds: ['first'] }
      ]
    }

    rebuildStackFromHistory(state, manager('root', 'capture-a', 'undo-a'))
    expect(state.stack).toEqual([])

    rebuildStackFromHistory(state, manager('root', 'capture-a'))
    expect(state.stack.map((item) => item.id)).toEqual(['first'])
  })

  it('limits the reconstructed stack to the newest 100 operations', () => {
    const history = Array.from({ length: 105 }, (_, index) => {
      const id = `operation-${index}`
      const entryId = `capture-${index}`
      return { type: 'capture' as const, entryId, operation: operation(id, entryId) }
    })
    const state = { stack: [] as Operation[], history }

    rebuildStackFromHistory(state, manager(...history.map((item) => item.entryId)))

    expect(state.stack).toHaveLength(100)
    expect(state.stack[0]?.id).toBe('operation-5')
    expect(state.stack[99]?.id).toBe('operation-104')
  })
})

function fileOperation(
  id: string,
  absPath: string,
  previous: { exists: boolean; content?: string },
  after?: { exists: boolean; content?: string }
): UndoOperation {
  return {
    id,
    toolName: 'write',
    timestamp: 1,
    files: [
      {
        absPath,
        previousExists: previous.exists,
        previousContent: previous.content,
        afterExists: after?.exists,
        afterContent: after?.content
      }
    ]
  }
}

describe('planTreeFileCheckout', () => {
  it('restores the pre-edit file when /tree leaves that capture behind', () => {
    const edit = fileOperation(
      'edit',
      '/repo/app.ts',
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(planTreeFileCheckout([edit], [])).toEqual([
      { kind: 'write', absPath: '/repo/app.ts', content: 'old' }
    ])
  })

  it('reapplies the captured file when /tree returns to that node', () => {
    const edit = fileOperation(
      'edit',
      '/repo/app.ts',
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(planTreeFileCheckout([], [edit])).toEqual([
      { kind: 'write', absPath: '/repo/app.ts', content: 'new' }
    ])
  })

  it('restores the intermediate file when jumping to the first of two edits', () => {
    const first = fileOperation(
      'first',
      '/repo/app.ts',
      { exists: true, content: 'a' },
      { exists: true, content: 'b' }
    )
    const second = fileOperation(
      'second',
      '/repo/app.ts',
      { exists: true, content: 'b' },
      { exists: true, content: 'c' }
    )

    expect(planTreeFileCheckout([first, second], [first])).toEqual([
      { kind: 'write', absPath: '/repo/app.ts', content: 'b' }
    ])
  })

  it('deletes a created file when /tree leaves the create behind', () => {
    const created = fileOperation(
      'create',
      '/repo/new.ts',
      { exists: false },
      { exists: true, content: 'hello' }
    )

    expect(planTreeFileCheckout([created], [])).toEqual([
      { kind: 'delete', absPath: '/repo/new.ts' }
    ])
  })

  it('recreates a created file when /tree returns to that node', () => {
    const created = fileOperation(
      'create',
      '/repo/new.ts',
      { exists: false },
      { exists: true, content: 'hello' }
    )

    expect(planTreeFileCheckout([], [created])).toEqual([
      { kind: 'write', absPath: '/repo/new.ts', content: 'hello' }
    ])
  })

  it('skips a file when the destination capture has no after-snapshot', () => {
    const edit = fileOperation('edit', '/repo/app.ts', { exists: true, content: 'old' })

    expect(planTreeFileCheckout([], [edit])).toEqual([])
  })
})

describe('capture leaf tagging', () => {
  it('tags captures with the leaf from before appendEntry', () => {
    let leafId = 'assistant-1'
    const sessionManager = {
      getLeafId: () => leafId,
      appendEntry() {
        leafId = 'capture-card-1'
      }
    }

    const sessionEntryId = captureTurnLeafId(sessionManager)
    sessionManager.appendEntry()
    const state = { stack: [] as UndoOperation[], history: [] }
    const captured = recordCapturedOperation(
      state,
      fileOperation(
        'write-1',
        '/repo/app.ts',
        { exists: true, content: 'old' },
        { exists: true, content: 'new' }
      ),
      sessionEntryId
    )

    expect(captured.sessionEntryId).toBe('assistant-1')
    expect(state.history[0]).toMatchObject({ type: 'capture', entryId: 'assistant-1' })
    expect(sessionManager.getLeafId()).toBe('capture-card-1')
  })

  it('reuses the same assistant leaf for two captures in one turn', () => {
    let leafId = 'assistant-1'
    const sessionManager = {
      getLeafId: () => leafId,
      appendEntry(index: number) {
        leafId = `capture-card-${index}`
      }
    }

    let turnLeafId: string | undefined
    const state = { stack: [] as UndoOperation[], history: [] }
    const ids: Array<string | undefined> = []
    for (const index of [1, 2]) {
      turnLeafId = captureTurnLeafId(sessionManager, turnLeafId)
      sessionManager.appendEntry(index)
      ids.push(
        recordCapturedOperation(
          state,
          fileOperation(
            `write-${index}`,
            `/repo/file-${index}.ts`,
            { exists: true, content: 'old' },
            { exists: true, content: 'new' }
          ),
          turnLeafId
        ).sessionEntryId
      )
    }

    expect(ids).toEqual(['assistant-1', 'assistant-1'])
  })
})

describe('disk checkout', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-'))
    dirs.push(dir)
    return dir
  }

  it('restores a captured file when /tree leaves that capture behind', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'new', 'utf8')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(applyTreeFileCheckout([edit], [], cwd)).toEqual(['app.ts'])
    expect(fs.readFileSync(absPath, 'utf8')).toBe('old')
  })

  it('skips an untracked disk edit that matches neither snapshot', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'editor-change', 'utf8')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(findUntrackedDiskEdits([edit], [])).toEqual([absPath])
    expect(applyTreeFileCheckout([edit], [], cwd)).toEqual([])
    expect(fs.readFileSync(absPath, 'utf8')).toBe('editor-change')
  })

  it('overwrites an untracked disk edit when skipUntracked is false', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'editor-change', 'utf8')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(applyTreeFileCheckout([edit], [], cwd, { skipUntracked: false })).toEqual(['app.ts'])
    expect(fs.readFileSync(absPath, 'utf8')).toBe('old')
  })

  it('lists files that /tree would change so the user can keep conversation only', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'new', 'utf8')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(plannedTreeFileChanges([edit], [])).toEqual([{ kind: 'write', absPath, content: 'old' }])
    expect(plannedTreeFileChanges([edit], [edit])).toEqual([])
  })

  it('adopts current disk text so /tree stops treating the file as untracked', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'editor-change', 'utf8')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )
    const stack = [edit]

    expect(findUntrackedDiskEdits(stack, [])).toEqual([absPath])
    expect(adoptUntrackedDiskEdits(stack, [absPath])).toBe(1)
    expect(edit.files[0]?.previousContent).toBe('editor-change')
    expect(edit.files[0]?.afterContent).toBe('editor-change')
    expect(findUntrackedDiskEdits(stack, [])).toEqual([])
    expect(plannedTreeFileChanges(stack, [])).toEqual([])
  })
})

describe('outside deletions', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-'))
    dirs.push(dir)
    return dir
  }

  it('detects a bash-deleted created file and keeps it out of the silent plan', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'created.ts')
    const created = fileOperation(
      'create',
      absPath,
      { exists: false },
      { exists: true, content: 'hello' }
    )

    expect(findOutsideDeletions([], [created])).toEqual([absPath])
    expect(plannedTreeFileChanges([], [created])).toEqual([])
    expect(plannedTreeFileChanges([], [created], { allowOutsideDeletions: true })).toEqual([
      { kind: 'write', absPath, content: 'hello' }
    ])
  })

  it('routes a bash-deleted pre-existing file to the deletion dialog, not the untracked dialog', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'app.ts')
    const edit = fileOperation(
      'edit',
      absPath,
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    expect(findOutsideDeletions([edit], [])).toEqual([absPath])
    expect(findUntrackedDiskEdits([edit], [])).toEqual([])
    expect(plannedTreeFileChanges([edit], [])).toEqual([])
  })

  it('skips pinned files until they change again', () => {
    const cwd = tempDir()
    const absPath = path.join(cwd, 'created.ts')
    const created = fileOperation(
      'create',
      absPath,
      { exists: false },
      { exists: true, content: 'hello' }
    )

    expect(findOutsideDeletions([], [created], [absPath])).toEqual([])
    expect(findUntrackedDiskEdits([created], [], [absPath])).toEqual([])
    expect(plannedTreeFileChanges([], [created], { pins: [absPath] })).toEqual([])
    expect(plannedTreeFileChanges([], [created], { pins: [absPath], allowOutsideDeletions: true })).toEqual(
      []
    )

    fs.writeFileSync(absPath, 'recreated by user', 'utf8')
    const state = { stack: [] as UndoOperation[], history: [] as never[], pins: [absPath] }
    pruneStalePins(state)
    expect(state.pins).toEqual([])
  })

  it('unpins a file when a new capture touches it', () => {
    const state = { stack: [] as UndoOperation[], history: [] as never[], pins: ['/repo/app.ts'] }
    recordCapturedOperation(
      state,
      fileOperation(
        'write',
        '/repo/app.ts',
        { exists: true, content: 'old' },
        { exists: true, content: 'new' }
      ),
      'leaf-1'
    )

    expect(state.pins).toEqual([])
  })

  it('round-trips pins through saveState and loadState', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-state-'))
    dirs.push(dir)
    process.env.PI_REVERSE_LAST_STATE_DIR = dir

    saveState('session-pins', { stack: [], history: [], pins: ['/repo/app.ts'] })

    expect(loadState('session-pins').pins).toEqual(['/repo/app.ts'])
    delete process.env.PI_REVERSE_LAST_STATE_DIR
  })
})

describe('selected undo', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('replays later edits after undoing an older capture on the same file', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-'))
    dirs.push(cwd)
    const absPath = path.join(cwd, 'app.ts')
    fs.writeFileSync(absPath, 'c', 'utf8')
    const first = fileOperation(
      'first',
      absPath,
      { exists: true, content: 'a' },
      { exists: true, content: 'b' }
    )
    const second = fileOperation(
      'second',
      absPath,
      { exists: true, content: 'b' },
      { exists: true, content: 'c' }
    )
    const state = { stack: [first, second], history: [] as [] }

    const result = undoSelectedOperations(state, cwd, new Set(['first']), 'undo-leaf')

    expect(result.steps).toBe(1)
    expect(state.stack.map((item) => item.id)).toEqual(['second'])
    expect(fs.readFileSync(absPath, 'utf8')).toBe('c')
    expect(state.history.at(-1)).toMatchObject({
      type: 'undo',
      entryId: 'undo-leaf',
      operationIds: ['first']
    })
  })
})

describe('saveState', () => {
  const dirs: string[] = []

  afterEach(() => {
    delete process.env.PI_REVERSE_LAST_STATE_DIR
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes through a temp file then rename', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-state-'))
    dirs.push(dir)
    process.env.PI_REVERSE_LAST_STATE_DIR = dir
    const first = fileOperation(
      'first',
      '/repo/app.ts',
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )

    saveState('session-1', {
      stack: [first],
      history: [{ type: 'capture', entryId: 'assistant-1', operation: first }]
    })

    expect(fs.existsSync(path.join(dir, 'session-1.json.tmp'))).toBe(false)
    expect(loadState('session-1').stack.map((item) => item.id)).toEqual(['first'])
  })

  it('writes to rewind-unwind and still reads legacy reverse-last files', () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-agent-'))
    dirs.push(agentDir)
    process.env.PI_AGENT_DIR = agentDir
    delete process.env.PI_REVERSE_LAST_STATE_DIR
    delete process.env.PI_REWIND_UNWIND_STATE_DIR
    const first = fileOperation(
      'first',
      '/repo/app.ts',
      { exists: true, content: 'old' },
      { exists: true, content: 'new' }
    )
    const legacyDir = path.join(agentDir, 'state', 'reverse-last')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(
      path.join(legacyDir, 'legacy-session.json'),
      JSON.stringify({
        stack: [first],
        history: [{ type: 'capture', entryId: 'assistant-1', operation: first }]
      }),
      'utf8'
    )

    expect(loadState('legacy-session').stack.map((item) => item.id)).toEqual(['first'])

    saveState('new-session', {
      stack: [first],
      history: [{ type: 'capture', entryId: 'assistant-1', operation: first }]
    })
    expect(fs.existsSync(path.join(agentDir, 'state', 'rewind-unwind', 'new-session.json'))).toBe(
      true
    )
    delete process.env.PI_AGENT_DIR
  })
})

describe('installed /undo command', () => {
  const dirs: string[] = []

  afterEach(() => {
    delete process.env.PI_REVERSE_LAST_STATE_DIR
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restores a captured write through /undo', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-live-'))
    const stateDir = path.join(cwd, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    dirs.push(cwd)
    process.env.PI_REVERSE_LAST_STATE_DIR = stateDir
    const absPath = path.join(cwd, 'note.txt')
    fs.writeFileSync(absPath, 'before\n', 'utf8')

    const handlers = new Map<
      string,
      (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
    >()
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
    const tools = new Map<string, { name: string }>()
    let leafId: string | null = 'assistant-leaf'
    const entries = [
      { id: 'root', type: 'message', message: { role: 'user', timestamp: Date.now() } },
      {
        id: 'assistant-leaf',
        type: 'message',
        message: { role: 'assistant', timestamp: Date.now() }
      }
    ]
    const ctx = {
      cwd,
      hasUI: false,
      waitForIdle: async () => {},
      sessionManager: {
        getSessionId: () => 'live-session',
        getLeafId: () => leafId,
        getEntries: () => entries,
        getBranch: () => entries
      },
      ui: {
        notify() {},
        async confirm() {
          return false
        }
      }
    }

    reverseLastExtension({
      on(
        event: string,
        handler: (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
      ) {
        handlers.set(event, handler)
      },
      appendEntry() {
        leafId = 'capture-card'
      },
      registerCommand(
        name: string,
        command: { handler: (args: string, ctx: unknown) => Promise<void> }
      ) {
        commands.set(name, command)
      },
      registerTool(tool: { name: string }) {
        tools.set(tool.name, tool)
      }
    } as never)

    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('tool_call')?.(
      {
        toolCallId: 'write-1',
        toolName: 'write',
        input: { path: 'note.txt' }
      },
      ctx
    )
    fs.writeFileSync(absPath, 'after\n', 'utf8')
    await handlers.get('tool_result')?.({ toolCallId: 'write-1', isError: false }, ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('after\n')
    expect([...commands.keys()]).toEqual(['undo'])
    expect([...tools.keys()]).toEqual(['undo_files'])

    await commands.get('undo')?.handler('1', ctx)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('before\n')
  })
})

describe('outside deletion /tree flow', () => {
  const dirs: string[] = []

  afterEach(() => {
    delete process.env.PI_REVERSE_LAST_STATE_DIR
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  async function setup(answers: boolean[]) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-tree-'))
    dirs.push(cwd)
    const stateDir = path.join(cwd, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    process.env.PI_REVERSE_LAST_STATE_DIR = stateDir
    const absPath = path.join(cwd, 'note.txt')
    fs.writeFileSync(absPath, 'before\n', 'utf8')

    const handlers = new Map<
      string,
      (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
    >()
    let leafId: string | null = 'assistant-leaf'
    const entries = [
      { id: 'root', type: 'message', message: { role: 'user', timestamp: Date.now() } },
      { id: 'assistant-leaf', type: 'message', message: { role: 'assistant', timestamp: Date.now() } }
    ]
    let confirmCalls = 0
    const confirmTitles: string[] = []
    const ctx = {
      cwd,
      hasUI: false,
      waitForIdle: async () => {},
      sessionManager: {
        getSessionId: () => 'tree-session',
        getLeafId: () => leafId,
        getEntries: () => entries,
        getBranch: () => entries
      },
      ui: {
        notify() {},
        async confirm(title: string) {
          const answer = answers[Math.min(confirmCalls, answers.length - 1)]
          confirmCalls += 1
          confirmTitles.push(title)
          return answer
        }
      }
    }

    reverseLastExtension({
      on(
        event: string,
        handler: (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
      ) {
        handlers.set(event, handler)
      },
      appendEntry() {
        leafId = 'capture-card'
      },
      registerCommand() {},
      registerTool() {}
    } as never)

    await handlers.get('session_start')?.({}, ctx)
    await handlers.get('tool_call')?.(
      { toolCallId: 'write-1', toolName: 'write', input: { path: 'note.txt' } },
      ctx
    )
    fs.writeFileSync(absPath, 'after\n', 'utf8')
    await handlers.get('tool_result')?.({ toolCallId: 'write-1', isError: false }, ctx)

    const jump = () =>
      handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'assistant-leaf' }, ctx)
    const write = async (id: string, content: string) => {
      await handlers.get('tool_call')?.(
        { toolCallId: id, toolName: 'write', input: { path: 'note.txt' } },
        ctx
      )
      fs.writeFileSync(absPath, content, 'utf8')
      await handlers.get('tool_result')?.({ toolCallId: id, isError: false }, ctx)
    }

    return {
      absPath,
      jump,
      write,
      getConfirmCalls: () => confirmCalls,
      getConfirmTitles: () => confirmTitles
    }
  }

  it('asks once and pins on leave-deleted, staying silent on later jumps', async () => {
    const { absPath, jump, getConfirmCalls, getConfirmTitles } = await setup([false])
    fs.rmSync(absPath) // bash deletion

    await jump()

    expect(getConfirmTitles()).toEqual(['Files deleted outside pi'])
    expect(fs.existsSync(absPath)).toBe(false)
    expect(loadState('tree-session').pins).toEqual([absPath])

    await jump()
    await jump()

    expect(getConfirmCalls()).toBe(1)
    expect(fs.existsSync(absPath)).toBe(false)
  })

  it('recreates on consent and restores the node content', async () => {
    const { absPath, jump, getConfirmCalls, getConfirmTitles } = await setup([true, true])
    fs.rmSync(absPath) // bash deletion

    await jump()

    expect(getConfirmTitles()).toEqual(['Files deleted outside pi', 'Restore files?'])
    expect(getConfirmCalls()).toBe(2)
    expect(fs.readFileSync(absPath, 'utf8')).toBe('after\n')
    expect(loadState('tree-session').pins).toEqual([])
  })

  it('unpins when a new capture touches the file, then asks again after another deletion', async () => {
    const { absPath, jump, write, getConfirmCalls } = await setup([false, false])
    fs.rmSync(absPath) // bash deletion
    await jump()
    expect(getConfirmCalls()).toBe(1)
    expect(loadState('tree-session').pins).toEqual([absPath])

    // pi writes the file again: the new capture unpins it
    await write('write-2', 'revived\n')
    expect(loadState('tree-session').pins).toEqual([])

    fs.rmSync(absPath) // deleted outside again
    await jump()
    expect(getConfirmCalls()).toBe(2)
  })

  it('reproduces the handover scenario: backward jump silent, forward jump asks once', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-branch-'))
    dirs.push(cwd)
    const stateDir = path.join(cwd, 'state')
    fs.mkdirSync(stateDir, { recursive: true })
    process.env.PI_REVERSE_LAST_STATE_DIR = stateDir
    const absPath = path.join(cwd, 'sim.ts')
    const handlers = new Map<
      string,
      (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
    >()
    let leafId: string | null = 'assistant-leaf'
    const rootEntry = { id: 'root', type: 'message', message: { role: 'user', timestamp: Date.now() } }
    const captureEntry = {
      id: 'assistant-leaf',
      type: 'message',
      message: { role: 'assistant', timestamp: Date.now() }
    }
    const branch: typeof rootEntry[] = [rootEntry, captureEntry]
    let confirmCalls = 0
    const ctx = {
      cwd,
      hasUI: false,
      waitForIdle: async () => {},
      sessionManager: {
        getSessionId: () => 'branch-session',
        getLeafId: () => leafId,
        getEntries: () => branch,
        getBranch: () => branch
      },
      ui: {
        notify() {},
        async confirm() {
          confirmCalls += 1
          return false
        }
      }
    }

    reverseLastExtension({
      on(
        event: string,
        handler: (event: Record<string, unknown>, ctx: unknown) => Promise<void> | void
      ) {
        handlers.set(event, handler)
      },
      appendEntry() {
        leafId = 'capture-card'
      },
      registerCommand() {},
      registerTool() {}
    } as never)

    await handlers.get('session_start')?.({}, ctx)
    // handover repro: pi writes the file (content A), then edits it (content B)
    await handlers.get('tool_call')?.(
      { toolCallId: 'write-1', toolName: 'write', input: { path: 'sim.ts' } },
      ctx
    )
    fs.writeFileSync(absPath, 'content A', 'utf8')
    await handlers.get('tool_result')?.({ toolCallId: 'write-1', isError: false }, ctx)
    await handlers.get('tool_call')?.(
      { toolCallId: 'edit-1', toolName: 'edit', input: { path: 'sim.ts' } },
      ctx
    )
    fs.writeFileSync(absPath, 'content B', 'utf8')
    await handlers.get('tool_result')?.({ toolCallId: 'edit-1', isError: false }, ctx)

    fs.rmSync(absPath) // bash deletion, like the handover repro

    // /tree jump to a node before the capture: branch no longer contains it
    branch.splice(1)
    await handlers.get('session_tree')?.({ oldLeafId: 'assistant-leaf', newLeafId: 'root' }, ctx)
    expect(confirmCalls).toBe(0) // silent: nothing to change on disk
    expect(fs.existsSync(absPath)).toBe(false)

    // /tree jump forward to latest: the capture is back on the branch
    branch.push(captureEntry)
    await handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'assistant-leaf' }, ctx)
    expect(confirmCalls).toBe(1) // outside-deletion question, not a generic restore prompt
    expect(loadState('branch-session').pins).toEqual([absPath])

    // every later forward jump stays silent
    await handlers.get('session_tree')?.({ oldLeafId: 'root', newLeafId: 'assistant-leaf' }, ctx)
    expect(confirmCalls).toBe(1)
  })
})

describe('undo after outside deletion', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still reports a create-undo as deleted when the file was bash-deleted afterwards', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rewind-unwind-undo-'))
    dirs.push(cwd)
    const absPath = path.join(cwd, 'sim.ts')
    const created = fileOperation(
      'create',
      absPath,
      { exists: false },
      { exists: true, content: 'content A' }
    )
    const state = { stack: [created], history: [] as never[] }

    const result = undoRecentOperations(state, cwd, 1, 'undo-leaf')

    expect(result.steps).toBe(1)
    expect(result.restored).toEqual([`${path.relative(cwd, absPath) || absPath} (deleted)`])
    expect(fs.existsSync(absPath)).toBe(false)
    expect(state.stack).toEqual([])
  })
})
