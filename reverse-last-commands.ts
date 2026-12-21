/// <reference path="./ambient-modules.d.ts" />
import * as path from 'node:path'
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import {
  hasUndoConflicts,
  type UndoBlockedInfo,
  type UndoExecutionResult,
  type UndoOperationOptions
} from './reverse-last-capture.ts'
import { selectOperationsFromUI } from './reverse-last-picker.ts'
import type { SessionEntryLike, UndoOperation } from './reverse-last-state.ts'

type UndoContext = {
  cwd: string
  sessionManager: {
    getSessionId(): string
    getLeafId(): string | null
    getBranch?: () => SessionEntryLike[]
    getEntries(): SessionEntryLike[]
  }
}

function previewPaths(cwd: string, paths: string[], max = 8): string {
  const labels = paths.slice(0, max).map((absPath) => path.relative(cwd, absPath) || absPath)
  const extra = paths.length > max ? `\n...and ${paths.length - max} more` : ''
  return `${labels.join('\n')}${extra}`
}

function describeBlocked(cwd: string, blocked: UndoBlockedInfo): string {
  const parts: string[] = []
  if (blocked.pinned.length > 0) {
    parts.push(`pinned deleted: ${blocked.pinned.map((p) => path.relative(cwd, p) || p).join(', ')}`)
  }
  if (blocked.outsideDeleted.length > 0) {
    parts.push(
      `deleted outside pi: ${blocked.outsideDeleted.map((p) => path.relative(cwd, p) || p).join(', ')}`
    )
  }
  if (blocked.untracked.length > 0) {
    parts.push(
      `untracked edits: ${blocked.untracked.map((p) => path.relative(cwd, p) || p).join(', ')}`
    )
  }
  return parts.join('; ')
}

async function confirmUndoConflicts(
  ctx: ExtensionCommandContext,
  conflicts: UndoBlockedInfo,
  startSessionId: string,
  startGen: number,
  pending: Map<string, UndoOperation>,
  getGeneration: () => number
): Promise<UndoOperationOptions | 'cancelled' | 'aborted'> {
  const isStaleOrPending = (): string | undefined => {
    if (pending.size > 0) {
      return '/undo aborted because a file change started while waiting for confirmation'
    }
    if (ctx.sessionManager.getSessionId() !== startSessionId || getGeneration() !== startGen) {
      return '/undo aborted because the session state changed while waiting for confirmation'
    }
    return undefined
  }

  const options: UndoOperationOptions = {}

  if (conflicts.pinned.length > 0) {
    const recreate = await ctx.ui.confirm(
      'Pinned deleted files',
      `These files were pinned as deleted outside pi. Recreate them for /undo?\n${previewPaths(ctx.cwd, conflicts.pinned)}`
    )
    const stale = isStaleOrPending()
    if (stale) {
      ctx.ui.notify(stale, 'warning')
      return 'aborted'
    }
    if (!recreate) {
      ctx.ui.notify('Undo cancelled to keep pinned deleted files deleted.', 'info')
      return 'cancelled'
    }
    options.allowPinned = true
    options.allowOutsideDeletions = true
  }

  if (conflicts.outsideDeleted.length > 0) {
    const recreate = await ctx.ui.confirm(
      'Files deleted outside pi',
      `These files were deleted outside pi. Recreate them for /undo?\n${previewPaths(ctx.cwd, conflicts.outsideDeleted)}`
    )
    const stale = isStaleOrPending()
    if (stale) {
      ctx.ui.notify(stale, 'warning')
      return 'aborted'
    }
    if (!recreate) {
      ctx.ui.notify('Undo cancelled to keep outside-deleted files deleted.', 'info')
      return 'cancelled'
    }
    options.allowOutsideDeletions = true
  }

  if (conflicts.untracked.length > 0) {
    const overwrite = await ctx.ui.confirm(
      'Untracked file edits',
      `These files changed outside captured write/edit snapshots. Overwrite them for /undo?\n${previewPaths(ctx.cwd, conflicts.untracked)}`
    )
    const stale = isStaleOrPending()
    if (stale) {
      ctx.ui.notify(stale, 'warning')
      return 'aborted'
    }
    if (!overwrite) {
      ctx.ui.notify('Undo cancelled to preserve untracked file edits.', 'info')
      return 'cancelled'
    }
    options.allowUntracked = true
  }

  return options
}

export function registerReverseLastCommands(
  pi: ExtensionAPI,
  dependencies: {
    pending: Map<string, UndoOperation>
    getGeneration: () => number
    getSelectionCandidates: (ctx: UndoContext) => UndoOperation[]
    previewUndoRecentConflicts: (ctx: UndoContext, count: number) => UndoBlockedInfo
    previewUndoSelectedConflicts: (ctx: UndoContext, selectedIds: Set<string>) => UndoBlockedInfo
    undoChanges: (
      ctx: UndoContext,
      count: number,
      options?: UndoOperationOptions
    ) => UndoExecutionResult
    undoSelectedChanges: (
      ctx: UndoContext,
      selectedIds: Set<string>,
      options?: UndoOperationOptions
    ) => UndoExecutionResult
  }
): void {
  const {
    pending,
    getGeneration,
    getSelectionCandidates,
    previewUndoRecentConflicts,
    previewUndoSelectedConflicts,
    undoChanges,
    undoSelectedChanges
  } = dependencies

  pi.registerCommand('undo', {
    description: 'Undo last Pi write/edit file changes. Usage: /undo [count]',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      await ctx.waitForIdle()
      if (pending.size > 0) {
        ctx.ui.notify(
          '/undo is temporarily unavailable while file changes are still being captured',
          'warning'
        )
        return
      }

      const trimmed = args.trim()
      if (!trimmed && ctx.hasUI) {
        const candidates = getSelectionCandidates(ctx)
        if (candidates.length === 0) {
          ctx.ui.notify('Nothing to undo in this session yet.', 'info')
          return
        }

        const startSessionId = ctx.sessionManager.getSessionId()
        const startGen = getGeneration()
        const pickerResult = await selectOperationsFromUI(ctx, candidates)
        if (pickerResult.status === 'busy') {
          ctx.ui.notify('An /undo picker is already open.', 'warning')
          return
        }
        if (pickerResult.status === 'unsupported') {
          ctx.ui.notify(
            'Interactive /undo picker is unavailable in this UI; use /undo <count> instead.',
            'warning'
          )
          return
        }
        if (pickerResult.status === 'cancelled') {
          ctx.ui.notify('Undo cancelled.', 'info')
          return
        }
        if (pickerResult.ids.size === 0) {
          ctx.ui.notify('No changes selected.', 'warning')
          return
        }

        if (pending.size > 0) {
          ctx.ui.notify(
            '/undo aborted because a file change is still being captured',
            'warning'
          )
          return
        }
        if (ctx.sessionManager.getSessionId() !== startSessionId || getGeneration() !== startGen) {
          ctx.ui.notify(
            '/undo aborted because the session state changed while the picker was open',
            'warning'
          )
          return
        }

        const conflicts = previewUndoSelectedConflicts(ctx, pickerResult.ids)
        let options: UndoOperationOptions | undefined
        if (hasUndoConflicts(conflicts)) {
          const decision = await confirmUndoConflicts(
            ctx,
            conflicts,
            startSessionId,
            startGen,
            pending,
            getGeneration
          )
          if (decision === 'cancelled' || decision === 'aborted') {
            return
          }
          options = decision
        }

        const result = undoSelectedChanges(ctx, pickerResult.ids, options)
        if (hasUndoConflicts(result.blocked)) {
          ctx.ui.notify(
            `/undo blocked (${describeBlocked(ctx.cwd, result.blocked!)}). No files were changed.`,
            'warning'
          )
          return
        }
        if (result.steps === 0) {
          ctx.ui.notify('Nothing to undo in this session yet.', 'info')
          return
        }
        ctx.ui.notify(formatNotification('selected change', result), 'info')
        return
      }

      if (trimmed && !/^[1-9]\d*$/.test(trimmed)) {
        ctx.ui.notify('Usage: /undo [count]  (count must be a positive integer)', 'warning')
        return
      }
      const count = trimmed ? Number(trimmed) : 1
      if (!Number.isSafeInteger(count) || count <= 0) {
        ctx.ui.notify('Usage: /undo [count]  (count must be a positive integer)', 'warning')
        return
      }

      const startSessionId = ctx.sessionManager.getSessionId()
      const startGen = getGeneration()
      const conflicts = previewUndoRecentConflicts(ctx, count)
      let options: UndoOperationOptions | undefined
      if (hasUndoConflicts(conflicts)) {
        if (!ctx.hasUI) {
          ctx.ui.notify(
            `/undo blocked (${describeBlocked(ctx.cwd, conflicts)}). No files were changed.`,
            'warning'
          )
          return
        }
        const decision = await confirmUndoConflicts(
          ctx,
          conflicts,
          startSessionId,
          startGen,
          pending,
          getGeneration
        )
        if (decision === 'cancelled' || decision === 'aborted') {
          return
        }
        options = decision
      }

      const result = undoChanges(ctx, count, options)
      if (hasUndoConflicts(result.blocked)) {
        ctx.ui.notify(
          `/undo blocked (${describeBlocked(ctx.cwd, result.blocked!)}). No files were changed.`,
          'warning'
        )
        return
      }
      if (result.steps === 0) {
        ctx.ui.notify('Nothing to undo in this session yet.', 'info')
        return
      }
      ctx.ui.notify(formatNotification('change', result), 'info')
    }
  })

  pi.registerTool({
    name: 'undo_files',
    label: 'Undo Files',
    description: 'Undo the most recent write/edit file changes captured in this session',
    parameters: Type.Object({
      count: Type.Optional(
        Type.Number({
          minimum: 1,
          maximum: 20,
          description: 'How many captured change steps to undo'
        })
      )
    }),
    async execute(
      _toolCallId: string,
      params: { count?: number },
      _signal: unknown,
      _onUpdate: unknown,
      ctx
    ) {
      if (pending.size > 0) {
        throw new Error(
          'undo_files is temporarily unavailable while file changes are still being captured'
        )
      }

      let count = 1
      if (params.count !== undefined) {
        if (
          typeof params.count !== 'number' ||
          !Number.isInteger(params.count) ||
          params.count < 1 ||
          params.count > 20
        ) {
          throw new Error('count must be an integer between 1 and 20')
        }
        count = params.count
      }

      const result = undoChanges(ctx, count)
      if (hasUndoConflicts(result.blocked)) {
        throw new Error(
          `undo_files blocked to avoid overwriting or recreating protected files (${describeBlocked(ctx.cwd, result.blocked!)})`
        )
      }
      if (result.steps === 0) {
        return {
          content: [{ type: 'text', text: 'Nothing to undo in this session yet.' }],
          details: result
        }
      }

      return {
        content: [{ type: 'text', text: formatNotification('change', result, 20) }],
        details: result
      }
    }
  })
}

function formatNotification(kind: string, result: UndoExecutionResult, maxFiles = 12): string {
  const suffix =
    result.restored.length > maxFiles ? `\n...and ${result.restored.length - maxFiles} more` : ''
  return `Reverted ${result.steps} ${kind}${result.steps === 1 ? '' : 's'}.\n${result.restored.slice(0, maxFiles).join('\n')}${suffix}`
}
