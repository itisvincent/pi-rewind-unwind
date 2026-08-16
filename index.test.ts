import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  adoptUntrackedDiskEdits,
  applyTreeFileCheckout,
  findUntrackedDiskEdits,
  loadState,
  planTreeFileCheckout,
  plannedTreeFileChanges,
  rebuildStackFromHistory,
  saveState,
  type UndoOperation
} from './reverse-last-state'
import {
  captureTurnLeafId,
  recordCapturedOperation,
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
