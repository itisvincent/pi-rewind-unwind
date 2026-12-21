import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  applyTreeFileCheckoutDetailed,
  desiredFileState,
  fileSnapshotMatchesPlanned,
  getBranchEntryIds,
  isAdoptedDiskEdit,
  isOutsideDeletion,
  isPinnedDeleted,
  isUntrackedDiskEdit,
  MAX_STACK,
  pruneHistory,
  pruneStalePins,
  readFileSnapshot,
  rebaseStackFileChains,
  removeEmptyParentDirs,
  writeFileContent,
  type FileBaseline,
  type FileEncoding,
  type FileReadResult,
  type FileSnapshot,
  type FileStatFingerprint,
  type SessionEntryLike,
  type SessionUndoState,
  type UndoOperation
} from './reverse-last-state.ts'

export const MAX_HISTORY = MAX_STACK * 4

export type UndoBlockedInfo = {
  pinned: string[]
  outsideDeleted: string[]
  untracked: string[]
}

export type UndoOperationOptions = {
  allowUntracked?: boolean
  allowOutsideDeletions?: boolean
  allowPinned?: boolean
  onProgress?: (undoneIds: string[], restored: string[]) => void
}

export type UndoExecutionResult = {
  steps: number
  restored: string[]
  undoneIds?: string[]
  blocked?: UndoBlockedInfo
}

export function hasUndoConflicts(blocked: UndoBlockedInfo | undefined): boolean {
  if (!blocked) {
    return false
  }
  return blocked.pinned.length > 0 || blocked.outsideDeleted.length > 0 || blocked.untracked.length > 0
}

export function currentSessionLeafId(sessionManager: { getLeafId(): string | null }): string | undefined {
  return sessionManager.getLeafId() ?? undefined
}

export function captureTurnLeafId(
  sessionManager: {
    getLeafId(): string | null
    getBranch?: () => SessionEntryLike[]
    getEntries?: () => SessionEntryLike[]
  },
  cached?: string
): string | undefined {
  if (cached) {
    if (sessionManager.getBranch) {
      const branchIds = new Set(
        sessionManager
          .getBranch()
          .map((entry) => entry.id)
          .filter((id): id is string => typeof id === 'string')
      )
      if (branchIds.has(cached)) {
        return cached
      }
    } else {
      return cached
    }
  }

  const leafId = currentSessionLeafId(sessionManager)
  if (leafId) {
    return leafId
  }
  if (sessionManager.getBranch) {
    const branch = sessionManager.getBranch()
    for (let i = branch.length - 1; i >= 0; i--) {
      if (typeof branch[i]?.id === 'string') {
        return branch[i]!.id
      }
    }
  }
  return undefined
}

export function undoTurnLeafId(
  sessionManager: {
    getLeafId(): string | null
    getBranch?: () => SessionEntryLike[]
    getEntries(): SessionEntryLike[]
  },
  cachedTurnLeafId?: string,
  extensionEntryIds?: Set<string>,
  extensionId = 'reverse-last'
): string | undefined {
  const leafId = currentSessionLeafId(sessionManager)
  const isExtensionEntry = (entry: SessionEntryLike): boolean =>
    Boolean(
      (entry.id && extensionEntryIds?.has(entry.id)) ||
        (entry.type === 'custom' && entry.customType === extensionId)
    )

  if (sessionManager.getBranch) {
    const branch = sessionManager.getBranch()
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]
      if (!entry || isExtensionEntry(entry)) {
        continue
      }
      if (typeof entry.id === 'string') {
        return entry.id
      }
    }
  } else {
    const branchIds = getBranchEntryIds(sessionManager)
    const entries = sessionManager.getEntries()
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      if (!entry || typeof entry.id !== 'string' || !branchIds.has(entry.id)) {
        continue
      }
      if (!isExtensionEntry(entry)) {
        return entry.id
      }
    }
  }

  if (leafId && extensionEntryIds?.has(leafId) && cachedTurnLeafId) {
    return cachedTurnLeafId
  }
  return leafId
}

function baselineFromSnapshot(file: FileSnapshot): FileBaseline {
  if (!file.previousExists) {
    return { exists: false }
  }
  const base: FileBaseline = { exists: true }
  if (file.previousContent !== undefined) {
    base.content = file.previousContent
  }
  if (file.previousEncoding) {
    base.encoding = file.previousEncoding
  }
  return base
}

export function ensureLegacyHistory(state: SessionUndoState): void {
  if (state.history.length === 0 && state.stack.length > 0) {
    state.history = state.stack.map((legacyOperation) => ({
      type: 'capture' as const,
      legacy: true,
      entryId: legacyOperation.sessionEntryId,
      operation: legacyOperation
    }))
    state.baselines ??= {}
    for (const op of state.stack) {
      for (const file of op.files) {
        if (!Object.prototype.hasOwnProperty.call(state.baselines, file.absPath)) {
          state.baselines[file.absPath] = baselineFromSnapshot(file)
        }
      }
    }
  }
  if (state.diskStack === undefined && state.stack.length > 0) {
    state.diskStack = [...state.stack]
  }
}

export function recordCapturedOperation(
  state: SessionUndoState,
  operation: UndoOperation,
  sessionEntryId: string | undefined,
  activeBranchEntryIds?: Set<string>
): UndoOperation {
  const captured: UndoOperation = { ...operation, sessionEntryId }
  state.baselines ??= {}
  state.diskMeta ??= {}
  state.diskStack ??= [...state.stack]

  for (const file of captured.files) {
    const stackTouches = state.stack.some((op) => op.files.some((f) => f.absPath === file.absPath))
    const diskStackTouches = state.diskStack.some((op) =>
      op.files.some((f) => f.absPath === file.absPath)
    )
    if (
      !Object.prototype.hasOwnProperty.call(state.baselines, file.absPath) ||
      (!stackTouches && !diskStackTouches)
    ) {
      state.baselines[file.absPath] = baselineFromSnapshot(file)
    }
    if (file.afterStat) {
      state.diskMeta[file.absPath] = file.afterStat
    } else if (file.afterExists === false) {
      delete state.diskMeta[file.absPath]
    }
  }

  state.stack.push(captured)
  if (state.stack.length > MAX_STACK) {
    state.stack = rebaseStackFileChains(state.stack.slice(-MAX_STACK), state.baselines)
  }

  state.diskStack.push(captured)
  if (state.diskStack.length > MAX_STACK) {
    state.diskStack = rebaseStackFileChains(state.diskStack.slice(-MAX_STACK), state.baselines)
  }

  state.history.push({ type: 'capture', entryId: sessionEntryId, operation: captured })
  state.history = pruneHistory(state.history, activeBranchEntryIds, MAX_HISTORY)

  const touched = new Set(operation.files.map((file) => file.absPath))
  if (state.pins) {
    state.pins = state.pins.filter((absPath) => !touched.has(absPath))
  }
  if (state.rewindDeleted) {
    state.rewindDeleted = state.rewindDeleted.filter((absPath) => !touched.has(absPath))
  }
  if (state.adopted) {
    for (const absPath of touched) {
      delete state.adopted[absPath]
    }
  }
  return captured
}

export function recordUndoHistory(
  state: SessionUndoState,
  entryId: string | undefined,
  operationIds: string[],
  activeBranchEntryIds?: Set<string>
): void {
  state.history.push({ type: 'undo', entryId, operationIds })
  state.history = pruneHistory(state.history, activeBranchEntryIds, MAX_HISTORY)
}

export function snapshotChangedFiles(files: FileSnapshot[]): FileSnapshot[] {
  return files.flatMap<FileSnapshot>((file) => {
    const snap = readFileSnapshot(file.absPath)
    if (snap.kind === 'unreadable') {
      return []
    }
    const prevEncoding: FileEncoding = file.previousEncoding ?? 'utf8'
    const changed = file.previousExists
      ? snap.kind !== 'ok' || snap.content !== file.previousContent || snap.encoding !== prevEncoding
      : snap.kind === 'ok'
    if (!changed) {
      return []
    }
    if (snap.kind === 'ok') {
      return [
        {
          ...file,
          afterExists: true,
          afterContent: snap.content,
          afterEncoding: snap.encoding,
          afterStat: snap.stat
        }
      ]
    }
    return [
      {
        ...file,
        afterExists: false,
        afterContent: undefined,
        afterEncoding: undefined,
        afterStat: undefined
      }
    ]
  })
}

export function previewUndoConflicts(
  state: SessionUndoState,
  remainingStack: UndoOperation[],
  targetPaths: Iterable<string>
): UndoBlockedInfo {
  const prevStack = state.diskStack ?? state.stack
  const blocked: UndoBlockedInfo = { pinned: [], outsideDeleted: [], untracked: [] }
  const seen = new Set<string>()
  for (const absPath of targetPaths) {
    if (seen.has(absPath)) {
      continue
    }
    seen.add(absPath)
    const des = desiredFileState(prevStack, remainingStack, absPath, state.baselines)
    if (!des || 'unknown' in des) {
      continue
    }
    const snap = readFileSnapshot(absPath)
    if (fileSnapshotMatchesPlanned(snap, des)) {
      continue
    }
    if (des.exists && isPinnedDeleted(state.pins, absPath)) {
      blocked.pinned.push(absPath)
      continue
    }
    if (
      des.exists &&
      isOutsideDeletion(absPath, prevStack, remainingStack, state.pins, state.rewindDeleted)
    ) {
      blocked.outsideDeleted.push(absPath)
      continue
    }
    if (
      isUntrackedDiskEdit(absPath, prevStack, remainingStack, {
        baselines: state.baselines,
        adopted: state.adopted,
        diskMeta: state.diskMeta
      }) ||
      isAdoptedDiskEdit(state.adopted, absPath)
    ) {
      blocked.untracked.push(absPath)
    }
  }
  return blocked
}

function filterUnallowedConflicts(
  conflicts: UndoBlockedInfo,
  options?: UndoOperationOptions
): UndoBlockedInfo {
  return {
    pinned: options?.allowPinned ? [] : conflicts.pinned,
    outsideDeleted: options?.allowOutsideDeletions ? [] : conflicts.outsideDeleted,
    untracked: options?.allowUntracked ? [] : conflicts.untracked
  }
}

function applyPostRestoreMetadata(
  state: SessionUndoState,
  writtenStats: Record<string, FileStatFingerprint>,
  deletedPaths: string[]
): void {
  state.diskMeta ??= {}
  for (const [absPath, stat] of Object.entries(writtenStats)) {
    state.diskMeta[absPath] = stat
    if (state.pins) {
      state.pins = state.pins.filter((p) => p !== absPath)
    }
    if (state.rewindDeleted) {
      state.rewindDeleted = state.rewindDeleted.filter((p) => p !== absPath)
    }
    if (state.adopted) {
      delete state.adopted[absPath]
    }
  }
  if (deletedPaths.length > 0) {
    const rw = state.rewindDeleted ?? []
    for (const absPath of deletedPaths) {
      delete state.diskMeta[absPath]
      if (state.adopted) {
        delete state.adopted[absPath]
      }
      if (!rw.includes(absPath)) {
        rw.push(absPath)
      }
    }
    state.rewindDeleted = rw
  }
}

export function restoreOperationFiles(
  cwd: string,
  op: UndoOperation,
  restored: string[],
  overrides?: Map<string, FileBaseline>
): { writtenStats: Record<string, FileStatFingerprint>; deletedPaths: string[] } {
  const writtenStats: Record<string, FileStatFingerprint> = {}
  const deletedPaths: string[] = []
  const opRestored: string[] = []
  const rollbackLog: Array<{
    absPath: string
    existed: boolean
    content?: string
    encoding?: FileEncoding
  }> = []

  try {
    for (const file of op.files) {
      const target: FileBaseline = overrides?.get(file.absPath) ?? {
        exists: file.previousExists,
        content: file.previousContent,
        encoding: file.previousEncoding
      }
      const label = path.relative(cwd, file.absPath) || file.absPath
      const before: FileReadResult = (() => {
        try {
          return readFileSnapshot(file.absPath)
        } catch (err) {
          return { kind: 'unreadable', error: err }
        }
      })()

      if (target.exists) {
        if (target.content === undefined) {
          throw new Error(`Missing previous snapshot content for ${file.absPath}`)
        }
        const stat = writeFileContent(file.absPath, target.content, target.encoding ?? 'utf8')
        if (before.kind === 'ok') {
          rollbackLog.push({
            absPath: file.absPath,
            existed: true,
            content: before.content,
            encoding: before.encoding
          })
        } else if (before.kind === 'missing') {
          rollbackLog.push({ absPath: file.absPath, existed: false })
        }
        if (stat) {
          writtenStats[file.absPath] = stat
        }
        opRestored.push(label)
      } else {
        if (before.kind === 'ok') {
          fs.unlinkSync(file.absPath)
          rollbackLog.push({
            absPath: file.absPath,
            existed: true,
            content: before.content,
            encoding: before.encoding
          })
          removeEmptyParentDirs(file.absPath, cwd)
          deletedPaths.push(file.absPath)
        } else if (before.kind === 'unreadable') {
          throw before.error
        }
        opRestored.push(`${label} (deleted)`)
      }
    }
  } catch (err) {
    for (let index = rollbackLog.length - 1; index >= 0; index--) {
      const entry = rollbackLog[index]!
      try {
        if (entry.existed && entry.content !== undefined) {
          writeFileContent(entry.absPath, entry.content, entry.encoding ?? 'utf8')
        } else if (readFileSnapshot(entry.absPath).kind !== 'missing') {
          fs.unlinkSync(entry.absPath)
          removeEmptyParentDirs(entry.absPath, cwd)
        }
      } catch {
        // Best-effort rollback within the failed operation.
      }
    }
    throw err
  }

  restored.push(...opRestored)
  return { writtenStats, deletedPaths }
}

export function undoSelectedOperations(
  state: SessionUndoState,
  cwd: string,
  selectedIds: Set<string>,
  sessionEntryId: string | undefined,
  options?: UndoOperationOptions
): UndoExecutionResult {
  ensureLegacyHistory(state)
  if (state.stack.length === 0 || selectedIds.size === 0) {
    return { steps: 0, restored: [] }
  }

  const selected = state.stack.filter((operation) => selectedIds.has(operation.id))
  if (selected.length === 0) {
    return { steps: 0, restored: [] }
  }

  const rawRemaining = state.stack.filter((operation) => !selectedIds.has(operation.id))
  const remaining = rebaseStackFileChains(rawRemaining, state.baselines)
  const targetPaths = selected.flatMap((op) => op.files.map((file) => file.absPath))

  const conflicts = filterUnallowedConflicts(
    previewUndoConflicts(state, remaining, targetPaths),
    options
  )
  if (hasUndoConflicts(conflicts)) {
    return { steps: 0, restored: [], blocked: conflicts }
  }

  const detail = applyTreeFileCheckoutDetailed(state.stack, remaining, cwd, {
    skipUntracked: false,
    allowOutsideDeletions: true,
    allowPinned: true,
    pins: [],
    rewindDeleted: state.rewindDeleted,
    baselines: state.baselines,
    adopted: undefined,
    diskMeta: state.diskMeta
  })

  state.stack = remaining
  state.diskStack = [...remaining]
  applyPostRestoreMetadata(state, detail.writtenStats, detail.deletedPaths)
  pruneStalePins(state)
  const undoneIds = selected.map((operation) => operation.id)
  recordUndoHistory(state, sessionEntryId, undoneIds)
  options?.onProgress?.(undoneIds, detail.restored)
  return { steps: selected.length, restored: detail.restored, undoneIds }
}

export function undoRecentOperations(
  state: SessionUndoState,
  cwd: string,
  count: number,
  sessionEntryId: string | undefined,
  options?: UndoOperationOptions
): UndoExecutionResult {
  ensureLegacyHistory(state)
  if (state.stack.length === 0 || count <= 0) {
    return { steps: 0, restored: [] }
  }

  const steps = Math.min(count, state.stack.length)
  const rawRemaining = state.stack.slice(0, state.stack.length - steps)
  const opsToUndo = state.stack.slice(state.stack.length - steps)
  const targetPaths = opsToUndo.flatMap((op) => op.files.map((file) => file.absPath))

  const conflicts = filterUnallowedConflicts(
    previewUndoConflicts(state, rawRemaining, targetPaths),
    options
  )
  if (hasUndoConflicts(conflicts)) {
    return { steps: 0, restored: [], blocked: conflicts }
  }

  const restored: string[] = []
  const undoneIds: string[] = []

  try {
    for (let index = 0; index < steps; index++) {
      const operation = state.stack[state.stack.length - 1]
      if (!operation) {
        break
      }
      const earlier = state.stack.slice(0, -1)
      const overrides = new Map<string, FileBaseline>()
      if (state.baselines) {
        for (const file of operation.files) {
          const earlierTouches = earlier.some((op) =>
            op.files.some((f) => f.absPath === file.absPath)
          )
          if (!earlierTouches && Object.prototype.hasOwnProperty.call(state.baselines, file.absPath)) {
            overrides.set(file.absPath, state.baselines[file.absPath]!)
          }
        }
      }

      const detail = restoreOperationFiles(cwd, operation, restored, overrides)
      state.stack.pop()
      if (state.diskStack) {
        for (let d = state.diskStack.length - 1; d >= 0; d--) {
          if (state.diskStack[d]?.id === operation.id) {
            state.diskStack.splice(d, 1)
            break
          }
        }
      }
      applyPostRestoreMetadata(state, detail.writtenStats, detail.deletedPaths)
      undoneIds.push(operation.id)
    }
  } finally {
    pruneStalePins(state)
    if (undoneIds.length > 0) {
      recordUndoHistory(state, sessionEntryId, undoneIds)
      options?.onProgress?.(undoneIds, restored)
    }
  }

  return { steps: undoneIds.length, restored, undoneIds }
}
