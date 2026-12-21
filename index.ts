/// <reference path="./ambient-modules.d.ts" />
import * as path from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { isToolCallEventType } from '@earendil-works/pi-coding-agent'
import { normalizeTimestampMs } from '@firstpick/pi-utils'
import {
  afterMatchesPrevious,
  applyTreeFileCheckoutDetailed,
  assembleOperationsFromPathSequences,
  computeStackFromHistory,
  desiredFileState,
  fileSnapshotMatchesPlanned,
  findOutsideDeletions,
  findUntrackedDiskEdits,
  getBranchEntryIds,
  isAdoptedDiskEdit,
  loadState,
  mergeDiskStackForPaths,
  plannedTreeFileChanges,
  pruneStaleAdoptions,
  pruneStalePins,
  readFileSnapshot,
  rebuildStackFromHistory,
  removeOperationsAndSplice,
  resolveToolPath,
  saveState,
  TreeCheckoutError,
  type AdoptedFileState,
  type FileEncoding,
  type PathOpEntry,
  type SessionEntryLike,
  type SessionUndoState,
  type UndoOperation
} from './reverse-last-state.ts'
import {
  captureTurnLeafId,
  ensureLegacyHistory,
  previewUndoConflicts,
  recordCapturedOperation,
  snapshotChangedFiles,
  undoRecentOperations,
  undoSelectedOperations,
  undoTurnLeafId,
  type UndoOperationOptions
} from './reverse-last-capture.ts'
import { registerReverseLastCommands } from './reverse-last-commands.ts'

const EXTENSION_ID = 'reverse-last'

function toolCallIdFromEvent(event: { toolCallId?: unknown }): string | undefined {
  return typeof event.toolCallId === 'string' ? event.toolCallId : undefined
}

function reverseOperations(operations: UndoOperation[]): UndoOperation[] {
  const reversed: UndoOperation[] = []
  for (let index = operations.length - 1; index >= 0; index--) {
    const operation = operations[index]
    if (operation) {
      reversed.push(operation)
    }
  }
  return reversed
}

function parseEntryTimestampMs(entry: SessionEntryLike): number | null {
  const msgTs = entry.message?.timestamp
  if (typeof msgTs === 'number' && Number.isFinite(msgTs)) {
    return normalizeTimestampMs(msgTs)
  }

  const rawTs = entry.timestamp
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return normalizeTimestampMs(rawTs)
  }
  if (typeof rawTs === 'string') {
    const trimmed = rawTs.trim()
    if (!trimmed) {
      return null
    }
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed)
      return Number.isFinite(numeric) ? normalizeTimestampMs(numeric) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function adoptPathsIntoMap(adopted: Record<string, AdoptedFileState>, absPaths: string[]): void {
  for (const absPath of absPaths) {
    const snap = readFileSnapshot(absPath)
    if (snap.kind === 'unreadable') {
      continue
    }
    if (snap.kind === 'missing') {
      adopted[absPath] = { exists: false }
    } else {
      adopted[absPath] = {
        exists: true,
        content: snap.content,
        encoding: snap.encoding,
        stat: snap.stat
      }
    }
  }
}

export default function reverseLastExtension(pi: ExtensionAPI) {
  const pending = new Map<string, UndoOperation>()
  const pendingMeta = new Map<string, { sessionId: string; order: number }>()
  const extensionEntryIds = new Set<string>()

  let nextPendingOrder = 0
  let activeSessionId = ''
  let turnLeafId: string | undefined
  let sessionGeneration = 0
  let state: SessionUndoState = { stack: [], history: [] }

  const appendTrackedEntry = (
    sessionManager: { getLeafId(): string | null },
    data: unknown
  ) => {
    const before = sessionManager.getLeafId()
    pi.appendEntry(EXTENSION_ID, data)
    const after = sessionManager.getLeafId()
    if (after && after !== before) {
      extensionEntryIds.add(after)
    }
  }

  const reloadForSession = (
    sessionId: string,
    sessionManager?: {
      getBranch?: () => SessionEntryLike[]
      getEntries(): SessionEntryLike[]
      getLeafId?: () => string | null
    }
  ) => {
    sessionGeneration += 1
    activeSessionId = sessionId
    pending.clear()
    pendingMeta.clear()
    turnLeafId = undefined
    extensionEntryIds.clear()
    state = loadState(sessionId)
    ensureLegacyHistory(state)
    if (state.diskStack === undefined) {
      state.diskStack = [...state.stack]
    }
    if (sessionManager) {
      rebuildStackFromHistory(state, sessionManager)
    }
    pruneStalePins(state)
    pruneStaleAdoptions(state)
  }

  pi.on('session_start', async (_event, ctx) => {
    reloadForSession(ctx.sessionManager.getSessionId(), ctx.sessionManager)
  })

  pi.on('turn_end', async (_event, ctx) => {
    turnLeafId = undefined
    if (pending.size > 0) {
      const count = pending.size
      pending.clear()
      pendingMeta.clear()
      sessionGeneration += 1
      ctx?.ui?.notify?.(
        `Cleared ${count} orphaned pending file capture${count === 1 ? '' : 's'} at turn end so /undo and /tree remain available.`,
        'warning'
      )
    }
  })

  pi.on('session_tree', async (event, ctx) => {
    turnLeafId = undefined
    const sessionId = ctx.sessionManager.getSessionId()
    const sameSession = Boolean(activeSessionId) && sessionId === activeSessionId

    if (!sameSession) {
      reloadForSession(sessionId, ctx.sessionManager)
      if (activeSessionId) {
        saveState(activeSessionId, state, getBranchEntryIds(ctx.sessionManager))
      }
      return
    }

    const myGen = ++sessionGeneration
    const isStale = () =>
      myGen !== sessionGeneration ||
      activeSessionId !== sessionId ||
      ctx.sessionManager.getSessionId() !== sessionId

    const branchIds = getBranchEntryIds(ctx.sessionManager)
    const previousStack = [...state.stack]
    const previousDiskStack = [...(state.diskStack ?? state.stack)]
    const nextStack = computeStackFromHistory(state, ctx.sessionManager)
    let localPins = (state.pins ?? []).filter(
      (absPath) => readFileSnapshot(absPath).kind !== 'ok'
    )
    let localRewindDeleted = [...(state.rewindDeleted ?? [])]
    const localAdopted: Record<string, AdoptedFileState> = {}
    if (state.adopted) {
      for (const [absPath, entry] of Object.entries(state.adopted)) {
        if (isAdoptedDiskEdit(state.adopted, absPath)) {
          localAdopted[absPath] = { ...entry }
        }
      }
    }

    const commitConversationOnly = () => {
      state.stack = nextStack
      state.pins = localPins
      state.rewindDeleted = localRewindDeleted
      state.adopted = localAdopted
      state.diskStack ??= previousDiskStack
    }

    const abortIfStale = (): boolean => {
      if (!isStale()) {
        return false
      }
      if (pending.size > 0 && activeSessionId === sessionId) {
        commitConversationOnly()
        ctx.ui.notify(
          'Skipped file restore on /tree because a file change started while waiting for confirmation',
          'warning'
        )
        saveState(activeSessionId, state, branchIds)
      } else {
        ctx.ui.notify(
          'Skipped /tree file restore because the session or tree target changed while waiting for confirmation',
          'warning'
        )
      }
      return true
    }

    if (pending.size > 0) {
      commitConversationOnly()
      ctx.ui.notify(
        'Skipped file restore on /tree because a file change is still being captured',
        'warning'
      )
      if (activeSessionId) {
        saveState(activeSessionId, state, branchIds)
      }
      return
    }

    const deletionPaths = findOutsideDeletions(previousDiskStack, nextStack, localPins, {
      rewindDeleted: localRewindDeleted,
      useTreeBaseline: true
    })
    let allowOutsideDeletions = false
    if (deletionPaths.length > 0) {
      const preview = deletionPaths
        .slice(0, 8)
        .map((absPath) => path.relative(ctx.cwd, absPath) || absPath)
      const extra = deletionPaths.length > 8 ? `\n...and ${deletionPaths.length - 8} more` : ''
      const recreate = await ctx.ui.confirm(
        'Files deleted outside pi',
        `These captured files were deleted outside pi (shell/editor). Recreate them for this jump?\n${preview.join('\n')}${extra}\n\nAnswer No to leave them deleted; pi will not ask again until they change.`
      )
      if (abortIfStale()) {
        return
      }
      if (recreate) {
        allowOutsideDeletions = true
      } else {
        localPins = [
          ...localPins,
          ...deletionPaths.filter((absPath) => !localPins.includes(absPath))
        ]
        ctx.ui.notify(
          `Left ${deletionPaths.length} file${deletionPaths.length === 1 ? '' : 's'} deleted. pi will not ask about ${deletionPaths.length === 1 ? 'it' : 'them'} again until ${deletionPaths.length === 1 ? 'it' : 'they'} change.\n${preview.join('\n')}${extra}`,
          'info'
        )
      }
    }

    const dirty = findUntrackedDiskEdits(previousDiskStack, nextStack, localPins, {
      rewindDeleted: localRewindDeleted,
      adopted: localAdopted,
      diskMeta: state.diskMeta,
      useTreeBaseline: true
    })
    let skipUntracked = true
    if (dirty.length > 0) {
      const preview = dirty
        .slice(0, 8)
        .map((absPath) => path.relative(ctx.cwd, absPath) || absPath)
      const extra = dirty.length > 8 ? `\n...and ${dirty.length - 8} more` : ''
      const overwrite = await ctx.ui.confirm(
        'Untracked file edits',
        `These files changed outside captured write/edit snapshots. Overwrite them for /tree?\n${preview.join('\n')}${extra}`
      )
      if (abortIfStale()) {
        return
      }
      skipUntracked = !overwrite
      if (skipUntracked) {
        adoptPathsIntoMap(localAdopted, dirty)
        ctx.ui.notify(
          `Kept current files and updated baseline for ${dirty.length} file${dirty.length === 1 ? '' : 's'}. /tree will not ask about them again unless they change.\n${preview.join('\n')}${extra}`,
          'info'
        )
      }
    }

    const planned = plannedTreeFileChanges(previousDiskStack, nextStack, {
      skipUntracked,
      pins: localPins,
      allowOutsideDeletions,
      rewindDeleted: localRewindDeleted,
      adopted: localAdopted,
      diskMeta: state.diskMeta,
      useTreeBaseline: true
    })
    if (planned.length > 0) {
      const preview = planned.slice(0, 8).map((action) => {
        const label = path.relative(ctx.cwd, action.absPath) || action.absPath
        if (action.kind === 'delete') {
          return `${label} (delete)`
        }
        return readFileSnapshot(action.absPath).kind === 'missing' ? `${label} (recreate)` : label
      })
      const extra = planned.length > 8 ? `\n...and ${planned.length - 8} more` : ''
      const restoreFiles = await ctx.ui.confirm(
        'Restore files?',
        `Restore captured files to this /tree node, or keep the current files and only move the conversation?\n${preview.join('\n')}${extra}`
      )
      if (abortIfStale()) {
        return
      }
      if (!restoreFiles) {
        commitConversationOnly()
        ctx.ui.notify('Jumped in the conversation only. Files were left unchanged.', 'info')
        if (activeSessionId) {
          saveState(activeSessionId, state, branchIds)
        }
        return
      }
    }

    state.pins = localPins
    state.rewindDeleted = localRewindDeleted
    state.adopted = localAdopted

    try {
      const detail = applyTreeFileCheckoutDetailed(previousDiskStack, nextStack, ctx.cwd, {
        skipUntracked,
        pins: localPins,
        allowOutsideDeletions,
        rewindDeleted: localRewindDeleted,
        adopted: localAdopted,
        diskMeta: state.diskMeta,
        untrackedPaths: new Set(dirty),
        useTreeBaseline: true
      })

      state.diskMeta ??= {}
      for (const [absPath, stat] of Object.entries(detail.writtenStats)) {
        state.diskMeta[absPath] = stat
        state.pins = state.pins.filter((p) => p !== absPath)
        state.rewindDeleted = state.rewindDeleted.filter((p) => p !== absPath)
        delete state.adopted[absPath]
      }
      for (const absPath of detail.deletedPaths) {
        delete state.diskMeta[absPath]
        delete state.adopted[absPath]
        if (!state.rewindDeleted.includes(absPath)) {
          state.rewindDeleted.push(absPath)
        }
      }

      state.stack = nextStack
      const unalignedPaths = new Set<string>()
      if (!skipUntracked) {
        for (const absPath of dirty) {
          if (
            Object.prototype.hasOwnProperty.call(detail.writtenStats, absPath) ||
            detail.deletedPaths.includes(absPath)
          ) {
            continue
          }
          // User explicitly consented to overwrite and disk already matches desired target state:
          // align diskStack/diskMeta/rewindDeleted so subsequent jumps do not loop infinitely.
          const snap = readFileSnapshot(absPath)
          const des = desiredFileState(previousDiskStack, nextStack, absPath, {
            useTreeBaseline: true
          })
          if (des && !('unknown' in des) && fileSnapshotMatchesPlanned(snap, des)) {
            if (snap.kind === 'ok') {
              if (snap.stat) {
                state.diskMeta[absPath] = snap.stat
              }
              state.pins = state.pins.filter((p) => p !== absPath)
              state.rewindDeleted = state.rewindDeleted.filter((p) => p !== absPath)
              delete state.adopted[absPath]
            } else if (snap.kind === 'missing' && !des.exists) {
              delete state.diskMeta[absPath]
              delete state.adopted[absPath]
              state.pins = state.pins.filter((p) => p !== absPath)
              if (!state.rewindDeleted.includes(absPath)) {
                state.rewindDeleted.push(absPath)
              }
            }
          } else {
            unalignedPaths.add(absPath)
          }
        }
      }
      for (const absPath of [
        ...(!allowOutsideDeletions ? deletionPaths : []),
        ...localPins
      ]) {
        if (
          !Object.prototype.hasOwnProperty.call(detail.writtenStats, absPath) &&
          !detail.deletedPaths.includes(absPath)
        ) {
          unalignedPaths.add(absPath)
        }
      }
      // Preserve ONLY non-excluded unshared prefix ops in exact previousDiskStack chronological
      // order when previousDiskStack shares a later op on absPath with nextStack. Excludes:
      // 1. MAX_STACK-evicted same-branch captures (already folded into nextStack), and
      // 2. Branch undo records that actually spliced into a surviving shared op (capIdx < uIdx).
      // Keeps un-spliced undone ops (where undo preceded the surviving capture) so baseline
      // restoration to root is never lost, and never appends un-emitted ops before lastSharedInNext.
      const nextOpIds = new Set(nextStack.map((op) => op.id))
      const branchCaptureIdx = new Map<string, number>()
      const branchUndoIdx = new Map<string, number>()
      for (let i = 0; i < state.history.length; i++) {
        const record = state.history[i]!
        const recordEntryId =
          record.entryId ?? (record.type === 'capture' ? record.operation.sessionEntryId : undefined)
        const onBranch =
          recordEntryId !== undefined
            ? branchIds.has(recordEntryId)
            : (record.type === 'capture' && record.legacy === true) || branchIds.size === 0
        if (!onBranch) {
          continue
        }
        if (record.type === 'undo') {
          for (const id of record.operationIds) {
            if (!branchUndoIdx.has(id)) {
              branchUndoIdx.set(id, i)
            }
          }
        } else if (!branchCaptureIdx.has(record.operation.id)) {
          branchCaptureIdx.set(record.operation.id, i)
        }
      }
      const branchEvictedIds = new Set<string>()
      for (const id of branchCaptureIdx.keys()) {
        if (!nextOpIds.has(id) && !branchUndoIdx.has(id)) {
          branchEvictedIds.add(id)
        }
      }

      const prevByPath = new Map<string, PathOpEntry[]>()
      for (const op of previousDiskStack) {
        for (const file of op.files) {
          let list = prevByPath.get(file.absPath)
          if (!list) {
            list = []
            prevByPath.set(file.absPath, list)
          }
          list.push({ op, file })
        }
      }
      const nextByPath = new Map<string, PathOpEntry[]>()
      for (const op of nextStack) {
        for (const file of op.files) {
          let list = nextByPath.get(file.absPath)
          if (!list) {
            list = []
            nextByPath.set(file.absPath, list)
          }
          list.push({ op, file })
        }
      }

      const allDiskPaths = new Set<string>([...prevByPath.keys(), ...nextByPath.keys()])
      const seqByPath = new Map<string, PathOpEntry[]>()
      for (const absPath of allDiskPaths) {
        const prevOpsOnPath = prevByPath.get(absPath) ?? []
        const nextOpsOnPath = nextByPath.get(absPath) ?? []
        if (unalignedPaths.has(absPath)) {
          if (prevOpsOnPath.length > 0) {
            seqByPath.set(absPath, prevOpsOnPath)
          }
          continue
        }
        if (
          nextOpsOnPath.length > 0 &&
          !Object.prototype.hasOwnProperty.call(detail.writtenStats, absPath) &&
          !detail.deletedPaths.includes(absPath)
        ) {
          const nextById = new Map(nextOpsOnPath.map((e) => [e.op.id, e]))
          let lastSharedIdx = -1
          for (let i = prevOpsOnPath.length - 1; i >= 0; i--) {
            if (nextById.has(prevOpsOnPath[i]!.op.id)) {
              lastSharedIdx = i
              break
            }
          }
          const excludedPrefixIds = new Set<string>()
          if (lastSharedIdx > 0) {
            const splicedIntoNext = new Set<string>()
            for (let i = 0; i <= lastSharedIdx; i++) {
              const id = prevOpsOnPath[i]!.op.id
              if (nextById.has(id)) {
                splicedIntoNext.add(id)
              }
            }
            for (let i = lastSharedIdx - 1; i >= 0; i--) {
              const id = prevOpsOnPath[i]!.op.id
              if (nextById.has(id)) {
                continue
              }
              if (branchEvictedIds.has(id)) {
                excludedPrefixIds.add(id)
                splicedIntoNext.add(id)
                continue
              }
              const uIdx = branchUndoIdx.get(id)
              if (uIdx === undefined) {
                continue
              }
              for (let j = i + 1; j <= lastSharedIdx; j++) {
                const laterId = prevOpsOnPath[j]!.op.id
                if (splicedIntoNext.has(laterId)) {
                  const capIdx = branchCaptureIdx.get(laterId)
                  if (capIdx !== undefined && capIdx < uIdx) {
                    excludedPrefixIds.add(id)
                    splicedIntoNext.add(id)
                    break
                  }
                }
              }
            }
          }
          let hasMaskedPrefix = false
          if (lastSharedIdx > 0) {
            for (let i = 0; i < lastSharedIdx; i++) {
              const id = prevOpsOnPath[i]!.op.id
              if (!nextById.has(id) && !excludedPrefixIds.has(id)) {
                hasMaskedPrefix = true
                break
              }
            }
          }
          const prevIdSet = new Set(prevOpsOnPath.map((e) => e.op.id))
          const lastSharedId = lastSharedIdx >= 0 ? prevOpsOnPath[lastSharedIdx]!.op.id : undefined
          const lastSharedInNext =
            lastSharedId !== undefined ? nextOpsOnPath.findIndex((e) => e.op.id === lastSharedId) : -1
          let hasUnchainedMissingNext = false
          if (lastSharedIdx >= 0 && lastSharedInNext > 0) {
            for (let k = 0; k < lastSharedInNext; k++) {
              const cur = nextOpsOnPath[k]!
              const nxt = nextOpsOnPath[k + 1]!
              if (!prevIdSet.has(cur.op.id) && !afterMatchesPrevious(cur.file, nxt.file)) {
                hasUnchainedMissingNext = true
                break
              }
            }
          }
          if (hasMaskedPrefix || hasUnchainedMissingNext) {
            const rawPrefixSlice = prevOpsOnPath.slice(0, lastSharedIdx + 1)
            const prefixEntries: PathOpEntry[] =
              excludedPrefixIds.size > 0
                ? removeOperationsAndSplice(
                    rawPrefixSlice.map((e) => ({ ...e.op, files: [e.file] })),
                    excludedPrefixIds
                  ).map((op) => ({ op, file: op.files[0]! }))
                : rawPrefixSlice
            const pathSeq: PathOpEntry[] = []
            const emittedIds = new Set<string>()
            for (const entry of prefixEntries) {
              const id = entry.op.id
              if (emittedIds.has(id)) {
                continue
              }
              emittedIds.add(id)
              pathSeq.push(nextById.get(id) ?? entry)
            }
            const trailingNext =
              lastSharedInNext >= 0 ? nextOpsOnPath.slice(lastSharedInNext + 1) : []
            for (const entry of trailingNext) {
              if (!emittedIds.has(entry.op.id)) {
                emittedIds.add(entry.op.id)
                pathSeq.push(entry)
              }
            }
            if (pathSeq.length > 0) {
              seqByPath.set(absPath, pathSeq)
            }
            continue
          }
        }
        if (nextOpsOnPath.length > 0) {
          seqByPath.set(absPath, nextOpsOnPath)
        }
      }
      state.diskStack = assembleOperationsFromPathSequences(seqByPath, [previousDiskStack, nextStack])

      if (detail.restored.length > 0) {
        const suffix = detail.restored.length > 12 ? `\n...and ${detail.restored.length - 12} more` : ''
        ctx.ui.notify(
          `Restored ${detail.restored.length} file${detail.restored.length === 1 ? '' : 's'} for /tree.\n${detail.restored.slice(0, 12).join('\n')}${suffix}`,
          'info'
        )
        appendTrackedEntry(ctx.sessionManager, {
          type: 'tree-restore',
          at: Date.now(),
          oldLeafId: event.oldLeafId,
          newLeafId: event.newLeafId,
          count: detail.restored.length,
          files: detail.restored
        })
      }
    } catch (err) {
      if (err instanceof TreeCheckoutError) {
        state.diskMeta ??= {}
        for (const [absPath, stat] of Object.entries(err.rolledBackStats)) {
          state.diskMeta[absPath] = stat
        }
        for (const absPath of [...err.rolledBackDeleted, ...err.rolledBackDirtyPaths]) {
          delete state.diskMeta[absPath]
        }
        if (err.rolledBack) {
          state.stack = previousStack
          state.diskStack = previousDiskStack
        } else {
          state.pins ??= []
          state.rewindDeleted ??= []
          state.adopted ??= {}
          for (const [absPath, stat] of Object.entries(err.unrolledWrittenStats)) {
            state.diskMeta[absPath] = stat
            state.pins = state.pins.filter((p) => p !== absPath)
            state.rewindDeleted = state.rewindDeleted.filter((p) => p !== absPath)
            delete state.adopted[absPath]
          }
          for (const absPath of err.unrolledDeletedPaths) {
            delete state.diskMeta[absPath]
            delete state.adopted[absPath]
            if (!state.rewindDeleted.includes(absPath)) {
              state.rewindDeleted.push(absPath)
            }
          }
          const unrolledPaths = new Set([
            ...Object.keys(err.unrolledWrittenStats),
            ...err.unrolledDeletedPaths
          ])
          state.diskStack = mergeDiskStackForPaths(previousDiskStack, nextStack, unrolledPaths)
        }
      } else {
        state.diskStack = previousDiskStack
      }
      throw err
    } finally {
      if (activeSessionId && !isStale()) {
        saveState(activeSessionId, state, branchIds)
      }
    }
  })

  pi.on('session_shutdown', async () => {
    if (!activeSessionId) {
      return
    }
    saveState(activeSessionId, state)
  })

  pi.on('tool_call', async (event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId()
    if (!activeSessionId || sessionId !== activeSessionId) {
      reloadForSession(sessionId, ctx.sessionManager)
    }

    if (!isToolCallEventType('write', event) && !isToolCallEventType('edit', event)) {
      return
    }

    sessionGeneration += 1
    const absPath = resolveToolPath(ctx.cwd, String(event.input.path))
    const snap = readFileSnapshot(absPath)
    if (snap.kind === 'unreadable') {
      ctx.ui.notify(
        `Could not snapshot ${absPath} before ${event.toolName} (${snap.code ?? 'read error'}); skipping capture.`,
        'warning'
      )
      return
    }

    pending.set(event.toolCallId, {
      id: event.toolCallId,
      toolName: event.toolName === 'edit' ? 'edit' : 'write',
      timestamp: Date.now(),
      files: [
        {
          absPath,
          previousExists: snap.kind === 'ok',
          previousContent: snap.kind === 'ok' ? snap.content : undefined,
          previousEncoding: snap.kind === 'ok' ? snap.encoding : undefined,
          ...(snap.kind === 'ok' && snap.stat ? { previousStat: snap.stat } : {})
        }
      ]
    })
    pendingMeta.set(event.toolCallId, { sessionId, order: ++nextPendingOrder })
  })

  pi.on('tool_result', async (event, ctx) => {
    const toolCallId = toolCallIdFromEvent(event)
    if (!toolCallId) {
      return
    }
    const op = pending.get(toolCallId)
    if (!op) {
      return
    }
    const meta = pendingMeta.get(toolCallId)
    const sessionId = ctx.sessionManager.getSessionId()

    if (meta && meta.sessionId !== sessionId) {
      pending.delete(toolCallId)
      pendingMeta.delete(toolCallId)
      if (sessionId !== activeSessionId) {
        reloadForSession(sessionId, ctx.sessionManager)
      }
      return
    }

    pending.delete(toolCallId)
    pendingMeta.delete(toolCallId)

    if (!activeSessionId || sessionId !== activeSessionId) {
      reloadForSession(sessionId, ctx.sessionManager)
    }

    const effectiveFiles = op.files.map((file) => {
      let earliestOrder = meta?.order ?? Number.POSITIVE_INFINITY
      let earliestState: {
        previousExists: boolean
        previousContent?: string
        previousEncoding?: FileEncoding
        previousStat?: typeof file.previousStat
        treeBaseline?: typeof file.treeBaseline
      } = {
        previousExists: file.previousExists,
        previousContent: file.previousContent,
        previousEncoding: file.previousEncoding,
        previousStat: file.previousStat,
        treeBaseline: file.treeBaseline
      }
      for (const [otherId, otherOp] of pending.entries()) {
        const otherMeta = pendingMeta.get(otherId)
        if (otherMeta && otherMeta.sessionId !== sessionId) {
          continue
        }
        const otherFile = otherOp.files.find((f) => f.absPath === file.absPath)
        if (otherFile && otherMeta && otherMeta.order < earliestOrder) {
          earliestOrder = otherMeta.order
          earliestState = {
            previousExists: otherFile.previousExists,
            previousContent: otherFile.previousContent,
            previousEncoding: otherFile.previousEncoding,
            previousStat: otherFile.previousStat,
            treeBaseline: otherFile.treeBaseline
          }
        }
      }
      return { ...file, ...earliestState }
    })

    const changedFiles = snapshotChangedFiles(effectiveFiles)

    // Rebase any remaining in-flight tool calls touching the same paths to the current disk state
    // so concurrent writes produce a coherent snapshot chain (stack[i].prev === stack[i-1].after).
    for (const file of effectiveFiles) {
      const changed = changedFiles.find((f) => f.absPath === file.absPath)
      const currentAfter = changed
        ? {
            exists: Boolean(changed.afterExists),
            content: changed.afterContent,
            encoding: changed.afterEncoding,
            stat: changed.afterStat
          }
        : (() => {
            const snap = readFileSnapshot(file.absPath)
            if (snap.kind === 'unreadable') {
              return undefined
            }
            return snap.kind === 'ok'
              ? { exists: true, content: snap.content, encoding: snap.encoding, stat: snap.stat }
              : { exists: false, content: undefined, encoding: undefined, stat: undefined }
          })()
      if (!currentAfter) {
        continue
      }
      for (const [otherId, otherOp] of pending.entries()) {
        const otherMeta = pendingMeta.get(otherId)
        if (otherMeta && otherMeta.sessionId !== sessionId) {
          continue
        }
        for (const otherFile of otherOp.files) {
          if (otherFile.absPath !== file.absPath) {
            continue
          }
          otherFile.previousExists = currentAfter.exists
          otherFile.previousContent = currentAfter.content
          if (currentAfter.encoding) {
            otherFile.previousEncoding = currentAfter.encoding
          } else {
            delete otherFile.previousEncoding
          }
          if (currentAfter.stat) {
            otherFile.previousStat = currentAfter.stat
          } else {
            delete otherFile.previousStat
          }
          delete otherFile.treeBaseline
        }
      }
    }

    if (changedFiles.length === 0) {
      return
    }

    ensureLegacyHistory(state)

    turnLeafId = captureTurnLeafId(ctx.sessionManager, turnLeafId)
    const branchIds = getBranchEntryIds(ctx.sessionManager)
    const operation = recordCapturedOperation(
      state,
      {
        ...op,
        files: changedFiles,
        timestamp: Date.now()
      },
      turnLeafId,
      branchIds
    )

    appendTrackedEntry(ctx.sessionManager, {
      type: 'capture',
      at: Date.now(),
      operationId: operation.id,
      toolName: op.toolName,
      count: changedFiles.length,
      files: changedFiles.map((f) => path.relative(ctx.cwd, f.absPath) || f.absPath)
    })
    sessionGeneration += 1
    if (activeSessionId) {
      saveState(activeSessionId, state, branchIds)
    }
  })

  const ensureCurrentSessionState = (ctx: {
    sessionManager: {
      getSessionId(): string
      getBranch?: () => SessionEntryLike[]
      getEntries(): SessionEntryLike[]
      getLeafId?: () => string | null
    }
  }) => {
    const sessionId = ctx.sessionManager.getSessionId()
    if (!activeSessionId || sessionId !== activeSessionId) {
      reloadForSession(sessionId, ctx.sessionManager)
    } else {
      ensureLegacyHistory(state)
      rebuildStackFromHistory(state, ctx.sessionManager)
      pruneStalePins(state)
      pruneStaleAdoptions(state)
    }
  }

  const appendUndoEntry = (
    sessionManager: { getLeafId(): string | null },
    operationIds: string[],
    files: string[]
  ) => {
    appendTrackedEntry(sessionManager, {
      type: 'undo',
      at: Date.now(),
      operationIds,
      count: files.length,
      files
    })
  }

  const previewUndoRecentConflicts = (
    ctx: {
      cwd: string
      sessionManager: {
        getSessionId(): string
        getLeafId(): string | null
        getBranch?: () => SessionEntryLike[]
        getEntries(): SessionEntryLike[]
      }
    },
    count: number
  ) => {
    ensureCurrentSessionState(ctx)
    if (state.stack.length === 0 || count <= 0) {
      return { pinned: [], outsideDeleted: [], untracked: [] }
    }
    const steps = Math.min(count, state.stack.length)
    const remaining = state.stack.slice(0, state.stack.length - steps)
    const opsToUndo = state.stack.slice(state.stack.length - steps)
    const targetPaths = opsToUndo.flatMap((op) => op.files.map((file) => file.absPath))
    return previewUndoConflicts(state, remaining, targetPaths)
  }

  const previewUndoSelectedConflicts = (
    ctx: {
      cwd: string
      sessionManager: {
        getSessionId(): string
        getLeafId(): string | null
        getBranch?: () => SessionEntryLike[]
        getEntries(): SessionEntryLike[]
      }
    },
    selectedIds: Set<string>
  ) => {
    ensureCurrentSessionState(ctx)
    const selected = state.stack.filter((op) => selectedIds.has(op.id))
    if (selected.length === 0) {
      return { pinned: [], outsideDeleted: [], untracked: [] }
    }
    const remaining = removeOperationsAndSplice(state.stack, selectedIds)
    const targetPaths = selected.flatMap((op) => op.files.map((file) => file.absPath))
    return previewUndoConflicts(state, remaining, targetPaths)
  }

  const undoChanges = (
    ctx: {
      cwd: string
      sessionManager: {
        getSessionId(): string
        getLeafId(): string | null
        getBranch?: () => SessionEntryLike[]
        getEntries(): SessionEntryLike[]
      }
    },
    count: number,
    options?: UndoOperationOptions
  ) => {
    ensureCurrentSessionState(ctx)
    const branchIds = getBranchEntryIds(ctx.sessionManager)
    const undoLeafId = undoTurnLeafId(
      ctx.sessionManager,
      turnLeafId,
      extensionEntryIds,
      EXTENSION_ID
    )
    let recordedIds: string[] = []
    let recordedFiles: string[] = []
    try {
      const result = undoRecentOperations(state, ctx.cwd, count, undoLeafId, {
        ...options,
        activeBranchEntryIds: branchIds,
        onProgress: (undoneIds, restored) => {
          recordedIds = undoneIds
          recordedFiles = restored
          options?.onProgress?.(undoneIds, restored)
        }
      })
      return result
    } finally {
      if (recordedIds.length > 0) {
        sessionGeneration += 1
        appendUndoEntry(ctx.sessionManager, recordedIds, recordedFiles)
      }
      if (activeSessionId) {
        saveState(activeSessionId, state, branchIds)
      }
    }
  }

  const getSelectionCandidates = (ctx: {
    sessionManager: {
      getEntries(): SessionEntryLike[]
      getSessionId(): string
      getBranch?: () => SessionEntryLike[]
      getLeafId?: () => string | null
    }
  }) => {
    ensureCurrentSessionState(ctx)
    if (state.stack.length === 0) {
      return [] as UndoOperation[]
    }

    const entries = ctx.sessionManager.getBranch
      ? ctx.sessionManager.getBranch()
      : ctx.sessionManager.getEntries()
    let lastUserIdx = -1
    let lastUserTs: number | null = null
    const entryIndex = new Map<string, number>()

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) {
        continue
      }
      if (typeof entry.id === 'string') {
        entryIndex.set(entry.id, i)
      }
      if (entry.type === 'message' && entry.message?.role === 'user') {
        lastUserIdx = i
        lastUserTs = parseEntryTimestampMs(entry)
      }
    }

    if (lastUserIdx < 0) {
      return reverseOperations(state.stack)
    }

    const filtered = state.stack.filter((op) => {
      if (op.sessionEntryId && entryIndex.has(op.sessionEntryId)) {
        return entryIndex.get(op.sessionEntryId)! >= lastUserIdx
      }
      if (lastUserTs !== null) {
        return normalizeTimestampMs(op.timestamp) >= lastUserTs
      }
      return false
    })
    if (filtered.length === 0) {
      return reverseOperations(state.stack)
    }
    return reverseOperations(filtered)
  }

  const undoSelectedChanges = (
    ctx: {
      cwd: string
      sessionManager: {
        getSessionId(): string
        getLeafId(): string | null
        getBranch?: () => SessionEntryLike[]
        getEntries(): SessionEntryLike[]
      }
    },
    selectedIds: Set<string>,
    options?: UndoOperationOptions
  ) => {
    ensureCurrentSessionState(ctx)
    const branchIds = getBranchEntryIds(ctx.sessionManager)
    const undoLeafId = undoTurnLeafId(
      ctx.sessionManager,
      turnLeafId,
      extensionEntryIds,
      EXTENSION_ID
    )
    let recordedIds: string[] = []
    let recordedFiles: string[] = []
    try {
      const result = undoSelectedOperations(state, ctx.cwd, selectedIds, undoLeafId, {
        ...options,
        activeBranchEntryIds: branchIds,
        onProgress: (undoneIds, restored) => {
          recordedIds = undoneIds
          recordedFiles = restored
          options?.onProgress?.(undoneIds, restored)
        }
      })
      return result
    } finally {
      if (recordedIds.length > 0) {
        sessionGeneration += 1
        appendUndoEntry(ctx.sessionManager, recordedIds, recordedFiles)
      }
      if (activeSessionId) {
        saveState(activeSessionId, state, branchIds)
      }
    }
  }

  registerReverseLastCommands(pi, {
    pending,
    getGeneration: () => sessionGeneration,
    getSelectionCandidates,
    previewUndoRecentConflicts,
    previewUndoSelectedConflicts,
    undoChanges,
    undoSelectedChanges
  })
}
