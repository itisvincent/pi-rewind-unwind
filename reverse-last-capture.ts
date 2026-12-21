import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  afterMatchesPrevious,
  applyTreeFileCheckoutDetailed,
  baselineFromSnapshot,
  desiredFileState,
  fileSnapshotMatchesPlanned,
  getBranchEntryIds,
  isAdoptedDiskEdit,
  isOutsideDeletion,
  isPinnedDeleted,
  isUntrackedDiskEdit,
  MAX_STACK,
  mergeDiskStackForPaths,
  pruneHistory,
  pruneStalePins,
  readFileSnapshot,
  removeEmptyParentDirs,
  removeOperationsAndSplice,
  statsMatch,
  TreeCheckoutError,
  truncateStackFoldingEvicted,
  updateDiskStackAfterUndo,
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
  activeBranchEntryIds?: Set<string>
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

export function ensureLegacyHistory(state: SessionUndoState): void {
  if (state.history.length === 0 && state.stack.length > 0) {
    state.history = state.stack.map((legacyOperation) => ({
      type: 'capture' as const,
      legacy: true,
      entryId: legacyOperation.sessionEntryId,
      operation: legacyOperation
    }))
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
  state.diskMeta ??= {}
  state.diskStack ??= [...state.stack]

  const normalizedFiles: FileSnapshot[] = operation.files.map((file) => {
    const { previousStat, ...baseFile } = file
    const stackOps = state.stack.filter((op) =>
      op.files.some((item) => item.absPath === file.absPath)
    )
    if (stackOps.length > 0) {
      const lastStackFile = stackOps[stackOps.length - 1]!.files.find(
        (item) => item.absPath === file.absPath
      )!
      if (afterMatchesPrevious(lastStackFile, file)) {
        return baseFile
      }
    }
    const prevDiskOps = state.diskStack!.filter((op) =>
      op.files.some((item) => item.absPath === file.absPath)
    )
    if (prevDiskOps.length === 0) {
      return baseFile
    }
    const lastAfter = prevDiskOps[prevDiskOps.length - 1]!.files.find(
      (item) => item.absPath === file.absPath
    )!
    const firstPrev = prevDiskOps[0]!.files.find((item) => item.absPath === file.absPath)!
    const matchesAfter = file.previousExists
      ? lastAfter.afterExists === true &&
        file.previousContent === lastAfter.afterContent &&
        (file.previousEncoding ?? 'utf8') === (lastAfter.afterEncoding ?? 'utf8')
      : lastAfter.afterExists === false
    const cleanStat =
      !file.previousExists ||
      !state.diskMeta?.[file.absPath] ||
      Boolean(previousStat && statsMatch(previousStat, state.diskMeta[file.absPath]!))
    if (!matchesAfter || !cleanStat) {
      return baseFile
    }
    const inheritedTreeBaseline = firstPrev.treeBaseline
      ? { ...firstPrev.treeBaseline }
      : baselineFromSnapshot(firstPrev)
    return {
      ...baseFile,
      treeBaseline: inheritedTreeBaseline
    }
  })

  const captured: UndoOperation = { ...operation, files: normalizedFiles, sessionEntryId }

  for (const file of captured.files) {
    if (file.afterStat) {
      state.diskMeta[file.absPath] = file.afterStat
    } else if (file.afterExists === false) {
      delete state.diskMeta[file.absPath]
    }
  }

  state.stack.push(captured)
  if (state.stack.length > MAX_STACK) {
    state.stack = truncateStackFoldingEvicted(state.stack, MAX_STACK)
  }

  state.diskStack.push(captured)
  if (state.diskStack.length > MAX_STACK) {
    state.diskStack = truncateStackFoldingEvicted(state.diskStack, MAX_STACK)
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
  const prevDiskStack = state.diskStack ?? state.stack
  const blocked: UndoBlockedInfo = { pinned: [], outsideDeleted: [], untracked: [] }
  const seen = new Set<string>()
  for (const absPath of targetPaths) {
    if (seen.has(absPath)) {
      continue
    }
    seen.add(absPath)
    // Desired state comes from state.stack vs remainingStack (what /undo will actually write).
    const des = desiredFileState(state.stack, remainingStack, absPath)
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
      isOutsideDeletion(absPath, prevDiskStack, state.stack, state.pins, state.rewindDeleted)
    ) {
      blocked.outsideDeleted.push(absPath)
      continue
    }
    if (
      isUntrackedDiskEdit(absPath, prevDiskStack, state.stack, {
        rewindDeleted: state.rewindDeleted,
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

function applyRollbackDiskMeta(
  state: SessionUndoState,
  rolledBackStats: Record<string, FileStatFingerprint>,
  rolledBackDeleted: string[]
): void {
  state.diskMeta ??= {}
  for (const [absPath, stat] of Object.entries(rolledBackStats)) {
    state.diskMeta[absPath] = stat
  }
  for (const absPath of rolledBackDeleted) {
    delete state.diskMeta[absPath]
  }
}

function reconcileAlignedPathMetadata(
  state: SessionUndoState,
  absPath: string,
  expected: { exists: boolean; content?: string; encoding?: FileEncoding }
): void {
  const planned = expected.exists
    ? expected.content !== undefined
      ? { exists: true as const, content: expected.content, encoding: expected.encoding }
      : undefined
    : { exists: false as const }
  if (!planned) {
    return
  }
  const snap = readFileSnapshot(absPath)
  if (!fileSnapshotMatchesPlanned(snap, planned)) {
    return
  }
  state.diskMeta ??= {}
  if (snap.kind === 'ok') {
    if (snap.stat) {
      state.diskMeta[absPath] = snap.stat
    }
    if (state.pins) {
      state.pins = state.pins.filter((p) => p !== absPath)
    }
    if (state.rewindDeleted) {
      state.rewindDeleted = state.rewindDeleted.filter((p) => p !== absPath)
    }
    if (state.adopted) {
      delete state.adopted[absPath]
    }
  } else if (snap.kind === 'missing' && !planned.exists) {
    delete state.diskMeta[absPath]
    if (state.adopted) {
      delete state.adopted[absPath]
    }
    if (state.pins) {
      state.pins = state.pins.filter((p) => p !== absPath)
    }
    const rw = state.rewindDeleted ?? []
    if (!rw.includes(absPath)) {
      rw.push(absPath)
    }
    state.rewindDeleted = rw
  }
}

export function restoreOperationFiles(
  cwd: string,
  op: UndoOperation,
  restored: string[],
  options?: {
    untrackedPaths?: Set<string>
    onRollback?: (
      rolledBackStats: Record<string, FileStatFingerprint>,
      rolledBackDeleted: string[]
    ) => void
  }
): { writtenStats: Record<string, FileStatFingerprint>; deletedPaths: string[] } {
  const writtenStats: Record<string, FileStatFingerprint> = {}
  const deletedPaths: string[] = []
  const opRestored: string[] = []
  const rollbackLog: Array<{
    absPath: string
    existed: boolean
    content?: string
    encoding?: FileEncoding
    wasUntracked: boolean
  }> = []

  try {
    for (const file of op.files) {
      const target: FileBaseline = {
        exists: file.previousExists,
        content: file.previousContent,
        encoding: file.previousEncoding
      }
      const wasUntracked = Boolean(options?.untrackedPaths?.has(file.absPath))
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
        if (before.kind === 'unreadable') {
          throw before.error
        }
        const stat = writeFileContent(file.absPath, target.content, target.encoding ?? 'utf8')
        if (before.kind === 'ok') {
          rollbackLog.push({
            absPath: file.absPath,
            existed: true,
            content: before.content,
            encoding: before.encoding,
            wasUntracked
          })
        } else if (before.kind === 'missing') {
          rollbackLog.push({ absPath: file.absPath, existed: false, wasUntracked })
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
            encoding: before.encoding,
            wasUntracked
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
    const rolledBackStats: Record<string, FileStatFingerprint> = {}
    const rolledBackDeleted: string[] = []
    for (let index = rollbackLog.length - 1; index >= 0; index--) {
      const entry = rollbackLog[index]!
      try {
        if (entry.existed && entry.content !== undefined) {
          const stat = writeFileContent(entry.absPath, entry.content, entry.encoding ?? 'utf8')
          if (entry.wasUntracked) {
            rolledBackDeleted.push(entry.absPath)
          } else if (stat) {
            rolledBackStats[entry.absPath] = stat
          }
        } else if (readFileSnapshot(entry.absPath).kind !== 'missing') {
          fs.unlinkSync(entry.absPath)
          removeEmptyParentDirs(entry.absPath, cwd)
          rolledBackDeleted.push(entry.absPath)
        }
      } catch {
        // Best-effort rollback within the failed operation.
      }
    }
    options?.onRollback?.(rolledBackStats, rolledBackDeleted)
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

  const remaining = removeOperationsAndSplice(state.stack, selectedIds)
  const targetPathSet = new Set(selected.flatMap((op) => op.files.map((file) => file.absPath)))

  const preview = previewUndoConflicts(state, remaining, targetPathSet)
  const conflicts = filterUnallowedConflicts(preview, options)
  if (hasUndoConflicts(conflicts)) {
    return { steps: 0, restored: [], blocked: conflicts }
  }

  const prevStack = [...state.stack]
  const prevDiskStack = state.diskStack ?? state.stack
  let detail: ReturnType<typeof applyTreeFileCheckoutDetailed>
  try {
    detail = applyTreeFileCheckoutDetailed(prevStack, remaining, cwd, {
      onlyPaths: targetPathSet,
      skipUntracked: false,
      allowOutsideDeletions: true,
      allowPinned: true,
      pins: [],
      rewindDeleted: state.rewindDeleted,
      adopted: undefined,
      diskMeta: state.diskMeta,
      untrackedPaths: new Set(preview.untracked),
      useTreeBaseline: false
    })
  } catch (err) {
    if (err instanceof TreeCheckoutError) {
      applyRollbackDiskMeta(state, err.rolledBackStats, [
        ...err.rolledBackDeleted,
        ...err.rolledBackDirtyPaths
      ])
      if (!err.rolledBack) {
        applyPostRestoreMetadata(state, err.unrolledWrittenStats, err.unrolledDeletedPaths)
        const unrolledPaths = new Set([
          ...Object.keys(err.unrolledWrittenStats),
          ...err.unrolledDeletedPaths
        ])
        const fullUpdated = updateDiskStackAfterUndo(
          prevDiskStack,
          prevStack,
          remaining,
          selectedIds,
          targetPathSet,
          'checkout'
        )
        state.diskStack = mergeDiskStackForPaths(prevDiskStack, fullUpdated, unrolledPaths)
      }
    }
    throw err
  }

  state.stack = remaining
  state.diskStack = updateDiskStackAfterUndo(
    prevDiskStack,
    prevStack,
    remaining,
    selectedIds,
    targetPathSet,
    'checkout'
  )
  applyPostRestoreMetadata(state, detail.writtenStats, detail.deletedPaths)
  for (const absPath of targetPathSet) {
    if (
      Object.prototype.hasOwnProperty.call(detail.writtenStats, absPath) ||
      detail.deletedPaths.includes(absPath)
    ) {
      continue
    }
    const des = desiredFileState(prevStack, remaining, absPath)
    if (des && !('unknown' in des)) {
      reconcileAlignedPathMetadata(state, absPath, des)
    }
  }
  pruneStalePins(state)
  const undoneIds = selected.map((operation) => operation.id)
  recordUndoHistory(state, sessionEntryId, undoneIds, options?.activeBranchEntryIds)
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

  const preview = previewUndoConflicts(state, rawRemaining, targetPaths)
  const conflicts = filterUnallowedConflicts(preview, options)
  if (hasUndoConflicts(conflicts)) {
    return { steps: 0, restored: [], blocked: conflicts }
  }
  const untrackedSet = new Set(preview.untracked)

  const restored: string[] = []
  const undoneIds: string[] = []

  try {
    for (let index = 0; index < steps; index++) {
      const operation = state.stack[state.stack.length - 1]
      if (!operation) {
        break
      }

      const detail = restoreOperationFiles(cwd, operation, restored, {
        untrackedPaths: untrackedSet,
        onRollback: (stats, deleted) => applyRollbackDiskMeta(state, stats, deleted)
      })
      const prevStack = [...state.stack]
      const prevDiskStack = state.diskStack ?? prevStack
      state.stack.pop()
      const opPaths = new Set(operation.files.map((file) => file.absPath))
      state.diskStack = updateDiskStackAfterUndo(
        prevDiskStack,
        prevStack,
        state.stack,
        new Set([operation.id]),
        opPaths,
        'restore-prev'
      )
      applyPostRestoreMetadata(state, detail.writtenStats, detail.deletedPaths)
      for (const file of operation.files) {
        if (
          Object.prototype.hasOwnProperty.call(detail.writtenStats, file.absPath) ||
          detail.deletedPaths.includes(file.absPath)
        ) {
          continue
        }
        reconcileAlignedPathMetadata(state, file.absPath, {
          exists: file.previousExists,
          content: file.previousContent,
          encoding: file.previousEncoding
        })
      }
      undoneIds.push(operation.id)
    }
  } finally {
    pruneStalePins(state)
    if (undoneIds.length > 0) {
      recordUndoHistory(state, sessionEntryId, undoneIds, options?.activeBranchEntryIds)
      options?.onProgress?.(undoneIds, restored)
    }
  }

  return { steps: undoneIds.length, restored, undoneIds }
}
