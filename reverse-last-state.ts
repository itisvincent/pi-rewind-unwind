/// <reference path="./ambient-modules.d.ts" />
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { getAgentDir, resolvePathFromAgentDir } from '@firstpick/pi-utils'

export type FileEncoding = 'utf8' | 'base64'

export type FileBaseline = {
  exists: boolean
  content?: string
  encoding?: FileEncoding
}

export type FileStatFingerprint = {
  mtimeMs: number
  size: number
  ino: number
  sha256?: string
}

export type AdoptedFileState = FileBaseline & {
  stat?: FileStatFingerprint
}

export type FileReadResult =
  | { kind: 'missing' }
  | { kind: 'ok'; content: string; encoding: FileEncoding; stat?: FileStatFingerprint }
  | { kind: 'unreadable'; code?: string; error: unknown }

export type FileSnapshot = {
  absPath: string
  previousExists: boolean
  previousContent?: string
  previousEncoding?: FileEncoding
  /** Transient pre-tool stat fingerprint (stripped before persisting). */
  previousStat?: FileStatFingerprint
  /** Inherited root baseline from clean un-reverted cross-branch diskStack; used only by /tree. */
  treeBaseline?: FileBaseline
  afterExists?: boolean
  afterContent?: string
  afterEncoding?: FileEncoding
  afterStat?: FileStatFingerprint
}

export type FileCheckoutAction =
  | { kind: 'write'; absPath: string; content: string; encoding?: FileEncoding }
  | { kind: 'delete'; absPath: string }

type PlannedFileState =
  | { exists: true; content: string; encoding?: FileEncoding }
  | { exists: false }
  | { unknown: true }

export type UndoOperation = {
  id: string
  toolName: 'write' | 'edit'
  timestamp: number
  files: FileSnapshot[]
  sessionEntryId?: string
}

export type UndoHistoryRecord =
  | {
      type: 'capture'
      entryId?: string
      legacy?: boolean
      operation: UndoOperation
    }
  | {
      type: 'undo'
      entryId?: string
      operationIds: string[]
    }

export type SessionUndoState = {
  stack: UndoOperation[]
  history: UndoHistoryRecord[]
  /** Files the user chose to leave deleted after an outside (non-pi) deletion. */
  pins?: string[]
  /** Last stack actually checked out to disk (separate from conversation branch stack). */
  diskStack?: UndoOperation[]
  /** Per-file initial baselines preserved outside the MAX_STACK window. */
  baselines?: Record<string, FileBaseline>
  /** Files Pi itself deleted during a rewind or undo (distinct from outside deletions). */
  rewindDeleted?: string[]
  /** Branch-safe record of untracked disk edits the user chose to keep. */
  adopted?: Record<string, AdoptedFileState>
  /** Stat fingerprints of files last written/captured by Pi. */
  diskMeta?: Record<string, FileStatFingerprint>
}

export type SessionEntryLike = {
  id?: string
  parentId?: string | null
  type?: string
  customType?: string
  timestamp?: string | number
  message?: { role?: string; timestamp?: number }
}

export type TreeCheckoutOptions = {
  skipUntracked?: boolean
  pins?: string[]
  allowOutsideDeletions?: boolean
  allowPinned?: boolean
  onlyPaths?: Set<string>
  rewindDeleted?: string[]
  baselines?: Record<string, FileBaseline>
  adopted?: Record<string, AdoptedFileState>
  diskMeta?: Record<string, FileStatFingerprint>
  useTreeBaseline?: boolean
  untrackedPaths?: Set<string>
}

export class TreeCheckoutError extends Error {
  readonly cause: unknown
  readonly rolledBack: boolean
  readonly appliedPaths: string[]
  readonly failedPath: string
  readonly rolledBackStats: Record<string, FileStatFingerprint>
  readonly rolledBackDeleted: string[]
  readonly rolledBackDirtyPaths: string[]
  readonly unrolledWrittenStats: Record<string, FileStatFingerprint>
  readonly unrolledDeletedPaths: string[]

  constructor(
    message: string,
    details: {
      cause: unknown
      rolledBack: boolean
      appliedPaths: string[]
      failedPath: string
      rolledBackStats?: Record<string, FileStatFingerprint>
      rolledBackDeleted?: string[]
      rolledBackDirtyPaths?: string[]
      unrolledWrittenStats?: Record<string, FileStatFingerprint>
      unrolledDeletedPaths?: string[]
    }
  ) {
    super(message)
    this.name = 'TreeCheckoutError'
    this.cause = details.cause
    this.rolledBack = details.rolledBack
    this.appliedPaths = details.appliedPaths
    this.failedPath = details.failedPath
    this.rolledBackStats = details.rolledBackStats ?? {}
    this.rolledBackDeleted = details.rolledBackDeleted ?? []
    this.rolledBackDirtyPaths = details.rolledBackDirtyPaths ?? []
    this.unrolledWrittenStats = details.unrolledWrittenStats ?? {}
    this.unrolledDeletedPaths = details.unrolledDeletedPaths ?? []
  }
}

export const MAX_STACK = 100
const MAX_HISTORY = MAX_STACK * 4
const STATE_DIR_NAME = 'rewind-unwind'
const LEGACY_STATE_DIR_NAME = 'reverse-last'

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function defaultStateDir(): string {
  return path.join(getAgentDir(), 'state', STATE_DIR_NAME)
}

function legacyStateDir(): string {
  return path.join(getAgentDir(), 'state', LEGACY_STATE_DIR_NAME)
}

function getStateDir(): string {
  const configured = (
    process.env.PI_REWIND_UNWIND_STATE_DIR ?? process.env.PI_REVERSE_LAST_STATE_DIR
  )?.trim()
  if (configured) {
    return path.isAbsolute(configured)
      ? path.normalize(configured)
      : resolvePathFromAgentDir(configured)
  }

  return defaultStateDir()
}

function getStatePath(sessionId: string): string {
  return path.join(getStateDir(), `${sessionId}.json`)
}

function getLegacyStatePath(sessionId: string): string {
  return path.join(legacyStateDir(), `${sessionId}.json`)
}

function isMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function samePath(a: string, b: string): boolean {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function tryStatFingerprint(absPath: string, buf?: Buffer): FileStatFingerprint | undefined {
  try {
    const st = fs.statSync(absPath)
    const fp: FileStatFingerprint = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino }
    if (buf !== undefined) {
      fp.sha256 = sha256Hex(buf)
    }
    return fp
  } catch {
    return undefined
  }
}

// Note: OS filesystem timestamp granularity (e.g., ~15.6ms on Windows NTFS) means a same-tick
// in-place rewrite with identical bytes and inode can collide on { mtimeMs, size, ino, sha256 }.
export function statsMatch(a: FileStatFingerprint, b: FileStatFingerprint): boolean {
  if (a.mtimeMs !== b.mtimeMs || a.size !== b.size || a.ino !== b.ino) {
    return false
  }
  if (a.sha256 !== undefined && b.sha256 !== undefined && a.sha256 !== b.sha256) {
    return false
  }
  return true
}

function isValidStatFingerprint(value: unknown): value is FileStatFingerprint {
  if (!value || typeof value !== 'object') {
    return false
  }
  const obj = value as Partial<FileStatFingerprint>
  if (obj.sha256 !== undefined && typeof obj.sha256 !== 'string') {
    return false
  }
  return (
    typeof obj.mtimeMs === 'number' &&
    Number.isFinite(obj.mtimeMs) &&
    typeof obj.size === 'number' &&
    Number.isFinite(obj.size) &&
    typeof obj.ino === 'number' &&
    Number.isFinite(obj.ino)
  )
}

function isValidEncoding(value: unknown): value is FileEncoding {
  return value === 'utf8' || value === 'base64'
}

function sanitizeFileBaseline(raw: unknown): FileBaseline | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const obj = raw as Partial<FileBaseline>
  if (typeof obj.exists !== 'boolean') {
    return undefined
  }
  const entry: FileBaseline = { exists: obj.exists }
  if (typeof obj.content === 'string') {
    entry.content = obj.content
  }
  if (isValidEncoding(obj.encoding)) {
    entry.encoding = obj.encoding
  }
  return entry
}

function sanitizeOperation(op: UndoOperation): UndoOperation {
  const files = op.files.map((file) => {
    const { previousStat: _dropStat, treeBaseline, ...rest } = file
    void _dropStat
    const cleanBase = sanitizeFileBaseline(treeBaseline)
    if (cleanBase) {
      return { ...rest, treeBaseline: cleanBase }
    }
    return rest
  })
  return { ...op, files }
}

function sanitizeBaselines(raw: unknown): Record<string, FileBaseline> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const out: Record<string, FileBaseline> = {}
  for (const [key, value] of Object.entries(raw)) {
    const entry = sanitizeFileBaseline(value)
    if (entry) {
      out[key] = entry
    }
  }
  return out
}

function sanitizeAdopted(raw: unknown): Record<string, AdoptedFileState> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const out: Record<string, AdoptedFileState> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      continue
    }
    const obj = value as Partial<AdoptedFileState>
    if (typeof obj.exists !== 'boolean') {
      continue
    }
    const entry: AdoptedFileState = { exists: obj.exists }
    if (typeof obj.content === 'string') {
      entry.content = obj.content
    }
    if (isValidEncoding(obj.encoding)) {
      entry.encoding = obj.encoding
    }
    if (isValidStatFingerprint(obj.stat)) {
      entry.stat = obj.stat
    }
    out[key] = entry
  }
  return out
}

function sanitizeDiskMeta(raw: unknown): Record<string, FileStatFingerprint> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined
  }
  const out: Record<string, FileStatFingerprint> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (isValidStatFingerprint(value)) {
      out[key] = value
    }
  }
  return out
}

function historyEntryId(record: UndoHistoryRecord): string | undefined {
  return record.entryId ?? (record.type === 'capture' ? record.operation.sessionEntryId : undefined)
}

export function pruneHistory(
  history: UndoHistoryRecord[],
  activeBranchEntryIds?: Set<string>,
  maxTotal = MAX_HISTORY
): UndoHistoryRecord[] {
  if (maxTotal <= 0) {
    return []
  }
  if (history.length <= maxTotal) {
    return [...history]
  }

  const trimByGroupOldest = (indices: number[], keepCount: number): number[] => {
    if (indices.length <= keepCount) {
      return indices
    }
    const groups = new Map<string, number[]>()
    for (const idx of indices) {
      const rec = history[idx]
      const key = (rec ? historyEntryId(rec) : undefined) ?? '__unscoped__'
      const list = groups.get(key)
      if (list) {
        list.push(idx)
      } else {
        groups.set(key, [idx])
      }
    }
    const dropped = new Set<number>()
    let remaining = indices.length
    while (remaining > keepCount) {
      let bestKey: string | undefined
      let bestList: number[] | undefined
      for (const [key, list] of groups.entries()) {
        if (list.length === 0) {
          continue
        }
        if (!bestList || list.length > bestList.length) {
          bestKey = key
          bestList = list
        } else if (list.length === bestList.length && list[0]! < bestList[0]!) {
          bestKey = key
          bestList = list
        }
      }
      if (!bestList || bestKey === undefined) {
        break
      }
      const victim = bestList.shift()!
      dropped.add(victim)
      remaining -= 1
    }
    return indices.filter((idx) => !dropped.has(idx))
  }

  if (activeBranchEntryIds && activeBranchEntryIds.size > 0) {
    const activeIndices: number[] = []
    const inactiveIndices: number[] = []
    for (let i = 0; i < history.length; i++) {
      const rec = history[i]!
      const entryId = historyEntryId(rec)
      if (entryId !== undefined && activeBranchEntryIds.has(entryId)) {
        activeIndices.push(i)
      } else {
        inactiveIndices.push(i)
      }
    }

    const inactiveQuota = Math.floor(maxTotal / 2)
    let keptActive: number[]
    let keptInactive: number[]

    if (inactiveIndices.length <= inactiveQuota) {
      keptInactive = inactiveIndices
      const activeBudget = maxTotal - keptInactive.length
      keptActive = activeIndices.slice(-activeBudget)
    } else if (activeIndices.length <= maxTotal - inactiveQuota) {
      keptActive = activeIndices
      const inactiveBudget = maxTotal - keptActive.length
      keptInactive = trimByGroupOldest(inactiveIndices, inactiveBudget)
    } else {
      keptInactive = trimByGroupOldest(inactiveIndices, inactiveQuota)
      keptActive = activeIndices.slice(-(maxTotal - keptInactive.length))
    }

    const kept = [...keptActive, ...keptInactive].sort((a, b) => a - b)
    return kept.map((idx) => history[idx]!)
  }

  const allIndices = Array.from({ length: history.length }, (_, i) => i)
  return trimByGroupOldest(allIndices, maxTotal).map((idx) => history[idx]!)
}

function parseStateStrict(
  raw: string
): { ok: true; state: SessionUndoState } | { ok: false; reason: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as SessionUndoState).stack)) {
    return { ok: false, reason: 'missing stack array' }
  }

  const obj = parsed as SessionUndoState
  const stack = truncateStackFoldingEvicted(
    obj.stack
      .filter((item) => item && Array.isArray(item.files))
      .map((item) => sanitizeOperation(item)),
    MAX_STACK
  )
  const history = Array.isArray(obj.history)
    ? pruneHistory(
        obj.history
          .filter(
            (item) =>
              item &&
              ((item.type === 'capture' && item.operation && Array.isArray(item.operation.files)) ||
                (item.type === 'undo' && Array.isArray(item.operationIds)))
          )
          .map((item) =>
            item.type === 'capture' ? { ...item, operation: sanitizeOperation(item.operation) } : item
          )
      )
    : []
  const pins = Array.isArray(obj.pins)
    ? obj.pins.filter((item): item is string => typeof item === 'string')
    : []
  const diskStack = Array.isArray(obj.diskStack)
    ? truncateStackFoldingEvicted(
        obj.diskStack
          .filter((item) => item && Array.isArray(item.files))
          .map((item) => sanitizeOperation(item)),
        MAX_STACK
      )
    : undefined
  const baselines = sanitizeBaselines(obj.baselines)
  const rewindDeleted = Array.isArray(obj.rewindDeleted)
    ? obj.rewindDeleted.filter((item): item is string => typeof item === 'string')
    : undefined
  const adopted = sanitizeAdopted(obj.adopted)
  const diskMeta = sanitizeDiskMeta(obj.diskMeta)

  const state: SessionUndoState = { stack, history, pins }
  if (diskStack !== undefined) {
    state.diskStack = diskStack
  }
  if (baselines !== undefined) {
    state.baselines = baselines
  }
  if (rewindDeleted !== undefined) {
    state.rewindDeleted = rewindDeleted
  }
  if (adopted !== undefined) {
    state.adopted = adopted
  }
  if (diskMeta !== undefined) {
    state.diskMeta = diskMeta
  }
  return { ok: true, state }
}

function quarantineCorruptStateFile(filePath: string, raw: string): void {
  const backupPath = `${filePath}.corrupt.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.json`
  try {
    fs.renameSync(filePath, backupPath)
    console.warn(`[pi-rewind-unwind] Corrupt state file quarantined to ${backupPath}`)
    return
  } catch {
    // Fall back to writing a copy if renaming the corrupt file fails.
  }
  try {
    fs.writeFileSync(backupPath, raw, 'utf8')
    console.warn(`[pi-rewind-unwind] Corrupt state file backed up to ${backupPath}`)
  } catch (err) {
    console.warn(
      `[pi-rewind-unwind] Failed to back up corrupt state file ${filePath}:`,
      err instanceof Error ? err.message : String(err)
    )
  }
}

function tryLoadFromBackupOrTmp(statePath: string, sessionId: string): SessionUndoState | undefined {
  const bakPath = `${statePath}.bak`
  const stateDir = path.dirname(statePath)
  const prefix = `${sessionId}.json.`
  const bakTmpPrefix = `${sessionId}.json.bak.`
  const candidates: Array<{ filePath: string; mtimeMs: number; isBak: boolean }> = []

  try {
    const bakStat = fs.statSync(bakPath)
    candidates.push({ filePath: bakPath, mtimeMs: bakStat.mtimeMs, isBak: true })
  } catch (err) {
    if (!isMissingError(err)) {
      console.warn(
        `[pi-rewind-unwind] Failed to stat backup state ${bakPath}:`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  try {
    for (const name of fs.readdirSync(stateDir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp') || name.startsWith(bakTmpPrefix)) {
        continue
      }
      const filePath = path.join(stateDir, name)
      try {
        const st = fs.statSync(filePath)
        candidates.push({ filePath, mtimeMs: st.mtimeMs, isBak: false })
      } catch {
        // Ignore vanished temp files
      }
    }
  } catch {
    // Still inspect bakPath if present
  }

  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs
    }
    return a.isBak === b.isBak ? 0 : a.isBak ? -1 : 1
  })

  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate.filePath, 'utf8')
      const parsed = parseStateStrict(raw)
      if (parsed.ok) {
        return parsed.state
      }
      if (candidate.isBak) {
        quarantineCorruptStateFile(candidate.filePath, raw)
      }
    } catch (err) {
      if (candidate.isBak && !isMissingError(err)) {
        console.warn(
          `[pi-rewind-unwind] Failed to read backup state ${candidate.filePath}:`,
          err instanceof Error ? err.message : String(err)
        )
      }
    }
  }
  return undefined
}

function hasCorruptBackup(statePath: string, sessionId: string): boolean {
  const stateDir = path.dirname(statePath)
  const prefix = `${sessionId}.json.corrupt.`
  try {
    return fs.readdirSync(stateDir).some((name) => name.startsWith(prefix))
  } catch {
    return false
  }
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

export function readFileSnapshot(absPath: string): FileReadResult {
  let buf: Buffer
  try {
    buf = fs.readFileSync(absPath)
  } catch (err) {
    if (isMissingError(err)) {
      return { kind: 'missing' }
    }
    return {
      kind: 'unreadable',
      code: (err as NodeJS.ErrnoException | undefined)?.code,
      error: err
    }
  }

  const stat = tryStatFingerprint(absPath, buf)
  if (buf.includes(0)) {
    return { kind: 'ok', content: buf.toString('base64'), encoding: 'base64', stat }
  }
  try {
    const content = utf8FatalDecoder.decode(buf)
    return { kind: 'ok', content, encoding: 'utf8', stat }
  } catch {
    return { kind: 'ok', content: buf.toString('base64'), encoding: 'base64', stat }
  }
}

export function readTextFile(absPath: string): string | undefined {
  const result = readFileSnapshot(absPath)
  if (result.kind === 'missing') {
    return undefined
  }
  if (result.kind === 'unreadable') {
    throw result.error
  }
  return result.content
}

export function writeFileContent(
  absPath: string,
  content: string,
  encoding: FileEncoding = 'utf8'
): FileStatFingerprint | undefined {
  ensureDir(path.dirname(absPath))
  const buf = encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')
  fs.writeFileSync(absPath, buf)
  return tryStatFingerprint(absPath, buf)
}

function isStrictlyInsideDir(candidateDir: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidateDir)
  if (!rel || rel === '.') {
    return false
  }
  if (path.isAbsolute(rel)) {
    return false
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) {
    return false
  }
  return !samePath(rootDir, candidateDir)
}

export function removeEmptyParentDirs(absPath: string, stopAtDir: string): void {
  const root = path.resolve(stopAtDir)
  let rootReal: string
  try {
    rootReal = fs.realpathSync(root)
  } catch {
    return
  }
  let dir = path.dirname(path.resolve(absPath))
  while (isStrictlyInsideDir(dir, root)) {
    let lstat: fs.Stats
    try {
      lstat = fs.lstatSync(dir)
    } catch {
      break
    }
    if (lstat.isSymbolicLink()) {
      break
    }
    let dirReal: string
    try {
      dirReal = fs.realpathSync(dir)
    } catch {
      break
    }
    if (!isStrictlyInsideDir(dirReal, rootReal)) {
      break
    }
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    } catch {
      break
    }
    if (entries.length > 0) {
      break
    }
    try {
      fs.rmdirSync(dir)
    } catch {
      break
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      break
    }
    dir = parent
  }
}

export function resolveToolPath(cwd: string, inputPath: string): string {
  return path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(cwd, inputPath)
}

export function loadState(sessionId: string): SessionUndoState {
  const statePath = getStatePath(sessionId)
  try {
    const raw = fs.readFileSync(statePath, 'utf8')
    const parsed = parseStateStrict(raw)
    if (parsed.ok) {
      return parsed.state
    }
    quarantineCorruptStateFile(statePath, raw)
    return tryLoadFromBackupOrTmp(statePath, sessionId) ?? { stack: [], history: [] }
  } catch (err) {
    if (!isMissingError(err)) {
      console.warn(
        `[pi-rewind-unwind] Failed to read state file ${statePath}:`,
        err instanceof Error ? err.message : String(err)
      )
      return tryLoadFromBackupOrTmp(statePath, sessionId) ?? { stack: [], history: [] }
    }
  }

  const recovered = tryLoadFromBackupOrTmp(statePath, sessionId)
  if (recovered) {
    return recovered
  }

  if (hasCorruptBackup(statePath, sessionId)) {
    return { stack: [], history: [] }
  }

  const legacyPath = getLegacyStatePath(sessionId)
  if (samePath(statePath, legacyPath)) {
    return { stack: [], history: [] }
  }
  try {
    const raw = fs.readFileSync(legacyPath, 'utf8')
    const parsed = parseStateStrict(raw)
    if (parsed.ok) {
      return parsed.state
    }
    quarantineCorruptStateFile(legacyPath, raw)
    return { stack: [], history: [] }
  } catch {
    return { stack: [], history: [] }
  }
}

function preserveStateAsBackup(statePath: string, bakPath: string): void {
  if (!fs.existsSync(statePath)) {
    return
  }
  try {
    fs.renameSync(statePath, bakPath)
    return
  } catch {
    // On Windows renameSync may fail when destination already exists; statePath is still intact.
  }

  if (fs.existsSync(statePath)) {
    try {
      fs.rmSync(bakPath, { force: true })
      fs.renameSync(statePath, bakPath)
      return
    } catch {
      // Fall back to copying statePath into bakPath via temp file.
    }
  }

  const srcBytes = fs.readFileSync(statePath)
  const srcValid = parseStateStrict(srcBytes.toString('utf8')).ok
  const bakTmp = `${bakPath}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    fs.copyFileSync(statePath, bakTmp)
    try {
      fs.renameSync(bakTmp, bakPath)
    } catch {
      fs.rmSync(bakPath, { force: true })
      fs.renameSync(bakTmp, bakPath)
    }
  } catch (err) {
    try {
      if (fs.existsSync(bakTmp)) {
        fs.rmSync(bakTmp, { force: true })
      }
    } catch {
      // Ignore cleanup failure.
    }
    throw err
  }

  // Only remove statePath once bakPath is durably verified on disk.
  // If statePath was already corrupt, verify byte equality so saveState can replace it.
  const bakBytes = fs.readFileSync(bakPath)
  if (srcValid) {
    const verified = parseStateStrict(bakBytes.toString('utf8'))
    if (!verified.ok) {
      throw new Error(`Backup verification failed for ${bakPath}: ${verified.reason}`)
    }
  } else if (!bakBytes.equals(srcBytes)) {
    throw new Error(`Backup byte verification failed for ${bakPath}`)
  }
  fs.rmSync(statePath, { force: true })
}

export function saveState(
  sessionId: string,
  state: SessionUndoState,
  activeBranchEntryIds?: Set<string>
): void {
  const stateDir = getStateDir()
  ensureDir(stateDir)
  const statePath = getStatePath(sessionId)
  const bakPath = `${statePath}.bak`
  const tempPath = `${statePath}.${process.pid}.${crypto.randomUUID()}.tmp`

  const payloadObj: SessionUndoState = {
    stack: truncateStackFoldingEvicted(state.stack, MAX_STACK),
    history: pruneHistory(state.history, activeBranchEntryIds),
    pins: state.pins ?? []
  }
  if (state.diskStack !== undefined) {
    payloadObj.diskStack = truncateStackFoldingEvicted(state.diskStack, MAX_STACK)
  }
  if (state.rewindDeleted !== undefined) {
    payloadObj.rewindDeleted = state.rewindDeleted
  }
  if (state.adopted !== undefined) {
    payloadObj.adopted = state.adopted
  }
  if (state.diskMeta !== undefined) {
    payloadObj.diskMeta = state.diskMeta
  }

  fs.writeFileSync(tempPath, JSON.stringify(payloadObj), 'utf8')

  let renamed = false
  let usedFallback = false
  try {
    fs.renameSync(tempPath, statePath)
    renamed = true
  } catch {
    usedFallback = true
    try {
      preserveStateAsBackup(statePath, bakPath)
      fs.renameSync(tempPath, statePath)
      renamed = true
    } catch (retryErr) {
      if (!fs.existsSync(statePath) && fs.existsSync(bakPath)) {
        try {
          fs.renameSync(bakPath, statePath)
        } catch {
          // Leave bakPath intact for loadState recovery.
        }
      }
      if (fs.existsSync(statePath) || fs.existsSync(bakPath)) {
        try {
          fs.rmSync(tempPath, { force: true })
        } catch {
          // Ignore cleanup failure.
        }
      }
      throw retryErr
    }
  }

  if (renamed) {
    if (!usedFallback) {
      try {
        if (fs.existsSync(bakPath)) {
          fs.rmSync(bakPath, { force: true })
        }
      } catch {
        // Ignore stale backup cleanup failure; tryLoadFromBackupOrTmp orders by mtimeMs.
      }
    }
    const legacyPath = getLegacyStatePath(sessionId)
    if (samePath(stateDir, defaultStateDir()) && !samePath(stateDir, legacyStateDir())) {
      try {
        if (fs.existsSync(legacyPath)) {
          fs.rmSync(legacyPath, { force: true })
        }
      } catch {
        // Ignore legacy cleanup failure; modern statePath is authoritative.
      }
    }
  }
}

export function getBranchEntryIds(sessionManager: {
  getBranch?: () => SessionEntryLike[]
  getEntries(): SessionEntryLike[]
  getLeafId?: () => string | null
}): Set<string> {
  if (sessionManager.getBranch) {
    const entries = sessionManager.getBranch()
    return new Set(
      entries.map((entry) => entry.id).filter((id): id is string => typeof id === 'string')
    )
  }

  const entries = sessionManager.getEntries()
  const leafId = sessionManager.getLeafId?.() ?? null
  if (leafId) {
    const hasParentLinks = entries.some((entry) => entry.parentId !== undefined)
    if (hasParentLinks) {
      const byId = new Map<string, SessionEntryLike>()
      for (const entry of entries) {
        if (typeof entry.id === 'string') {
          byId.set(entry.id, entry)
        }
      }
      if (byId.has(leafId)) {
        const ids = new Set<string>()
        let current: string | null | undefined = leafId
        while (typeof current === 'string' && !ids.has(current)) {
          ids.add(current)
          current = byId.get(current)?.parentId
        }
        return ids
      }
    } else {
      const leafIndex = entries.findIndex((entry) => entry.id === leafId)
      if (leafIndex >= 0) {
        return new Set(
          entries
            .slice(0, leafIndex + 1)
            .map((entry) => entry.id)
            .filter((id): id is string => typeof id === 'string')
        )
      }
    }
  }

  return new Set(
    entries.map((entry) => entry.id).filter((id): id is string => typeof id === 'string')
  )
}

function baselineToPlannedState(baseline: FileBaseline): PlannedFileState {
  if (!baseline.exists) {
    return { exists: false }
  }
  if (baseline.content === undefined) {
    return { unknown: true }
  }
  return { exists: true, content: baseline.content, encoding: baseline.encoding }
}

function previousFileState(file: FileSnapshot): PlannedFileState {
  if (!file.previousExists) {
    return { exists: false }
  }
  if (file.previousContent === undefined) {
    return { unknown: true }
  }
  return { exists: true, content: file.previousContent, encoding: file.previousEncoding }
}

function fileBaselineState(file: FileSnapshot, useTreeBaseline?: boolean): PlannedFileState {
  if (useTreeBaseline && file.treeBaseline) {
    return baselineToPlannedState(file.treeBaseline)
  }
  return previousFileState(file)
}

function afterFileState(file: FileSnapshot): PlannedFileState {
  if (file.afterExists === undefined && file.afterContent === undefined) {
    return { unknown: true }
  }
  if (file.afterExists === false) {
    return { exists: false }
  }
  if (file.afterContent === undefined) {
    return { unknown: true }
  }
  return { exists: true, content: file.afterContent, encoding: file.afterEncoding }
}

export function baselineFromSnapshot(file: FileSnapshot): FileBaseline {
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

function applyBaselineToSnapshot(target: FileSnapshot, base: FileBaseline): void {
  if (!base.exists) {
    target.previousExists = false
    target.previousContent = undefined
    delete target.previousEncoding
    return
  }
  target.previousExists = true
  target.previousContent = base.content
  if (base.encoding) {
    target.previousEncoding = base.encoding
  } else {
    delete target.previousEncoding
  }
}

/**
 * Remove the given operation IDs from `stack` and splice each removed operation's
 * `previous*` snapshot ONLY into the next surviving operation touching the same path.
 * Surviving operations whose predecessor was NOT removed keep their own `previous*`,
 * preserving manual user edits made between Pi edits.
 */
export function removeOperationsAndSplice(
  stack: UndoOperation[],
  removedIds: Set<string>
): UndoOperation[] {
  const pendingPrev = new Map<string, FileBaseline>()
  const pendingTreeBase = new Map<string, FileBaseline | null>()
  const result: UndoOperation[] = []
  for (const operation of stack) {
    if (removedIds.has(operation.id)) {
      for (const file of operation.files) {
        if (!pendingPrev.has(file.absPath)) {
          pendingPrev.set(file.absPath, baselineFromSnapshot(file))
          pendingTreeBase.set(
            file.absPath,
            file.treeBaseline ? { ...file.treeBaseline } : null
          )
        }
      }
      continue
    }

    let modified = false
    const clonedFiles = operation.files.map((file) => {
      const inherited = pendingPrev.get(file.absPath)
      if (!inherited) {
        return file
      }
      modified = true
      pendingPrev.delete(file.absPath)
      const next: FileSnapshot = { ...file }
      applyBaselineToSnapshot(next, inherited)
      const tb = pendingTreeBase.get(file.absPath)
      pendingTreeBase.delete(file.absPath)
      if (tb) {
        next.treeBaseline = { ...tb }
      } else {
        delete next.treeBaseline
      }
      return next
    })
    result.push(modified ? { ...operation, files: clonedFiles } : operation)
  }
  return result
}

/**
 * Truncate `stack` to `maxStack` by folding the earliest evicted operation's
 * `previous*` snapshot into the earliest surviving operation touching each path.
 * Avoids mutable session-global baselines that can clobber across branches.
 */
export function truncateStackFoldingEvicted(
  stack: UndoOperation[],
  maxStack = MAX_STACK
): UndoOperation[] {
  if (stack.length <= maxStack) {
    return [...stack]
  }
  const splitIdx = stack.length - maxStack
  const evicted = stack.slice(0, splitIdx)
  const kept = stack.slice(splitIdx)

  const evictedFirstPrev = new Map<string, FileBaseline>()
  const evictedFirstTreeBase = new Map<string, FileBaseline | null>()
  for (const op of evicted) {
    for (const file of op.files) {
      if (!evictedFirstPrev.has(file.absPath)) {
        evictedFirstPrev.set(file.absPath, baselineFromSnapshot(file))
        evictedFirstTreeBase.set(
          file.absPath,
          file.treeBaseline ? { ...file.treeBaseline } : null
        )
      }
    }
  }

  return kept.map((op) => {
    let modified = false
    const files = op.files.map((file) => {
      const folded = evictedFirstPrev.get(file.absPath)
      if (!folded) {
        return file
      }
      modified = true
      evictedFirstPrev.delete(file.absPath)
      const next: FileSnapshot = { ...file }
      applyBaselineToSnapshot(next, folded)
      const tb = evictedFirstTreeBase.get(file.absPath)
      evictedFirstTreeBase.delete(file.absPath)
      if (tb) {
        next.treeBaseline = { ...tb }
      } else {
        delete next.treeBaseline
      }
      return next
    })
    return modified ? { ...op, files } : op
  })
}

export function afterMatchesPrevious(afterFile: FileSnapshot, prevFile: FileSnapshot): boolean {
  if (afterFile.afterExists === undefined && afterFile.afterContent === undefined) {
    return false
  }
  if (afterFile.afterExists === false) {
    return prevFile.previousExists === false
  }
  return (
    prevFile.previousExists &&
    afterFile.afterContent === prevFile.previousContent &&
    (afterFile.afterEncoding ?? 'utf8') === (prevFile.previousEncoding ?? 'utf8')
  )
}

function baselineMatchesPrevious(base: FileBaseline, file: FileSnapshot): boolean {
  if (!base.exists) {
    return !file.previousExists
  }
  return (
    file.previousExists &&
    base.content === file.previousContent &&
    (base.encoding ?? 'utf8') === (file.previousEncoding ?? 'utf8')
  )
}

function synthesizeBaselineOp(entry: PathOpEntry): PathOpEntry | undefined {
  const tb = entry.file.treeBaseline
  if (!tb || baselineMatchesPrevious(tb, entry.file)) {
    return undefined
  }
  const snap: FileSnapshot = {
    absPath: entry.file.absPath,
    previousExists: tb.exists,
    previousContent: tb.exists ? tb.content : undefined,
    ...(tb.exists && tb.encoding ? { previousEncoding: tb.encoding } : {}),
    afterExists: entry.file.previousExists,
    afterContent: entry.file.previousExists ? entry.file.previousContent : undefined,
    ...(entry.file.previousExists && entry.file.previousEncoding
      ? { afterEncoding: entry.file.previousEncoding }
      : {})
  }
  return {
    op: { ...entry.op, id: `${entry.op.id}:baseline`, files: [snap] },
    file: snap
  }
}

function sliceOpToPath(op: UndoOperation, absPath: string): UndoOperation {
  return { ...op, files: op.files.filter((f) => f.absPath === absPath) }
}

export type PathOpEntry = {
  op: UndoOperation
  file: FileSnapshot
}

function pathEntries(stack: UndoOperation[], absPath: string): PathOpEntry[] {
  const entries: PathOpEntry[] = []
  for (const op of stack) {
    const file = op.files.find((item) => item.absPath === absPath)
    if (file) {
      entries.push({ op, file })
    }
  }
  return entries
}

function fileSnapshotsEqual(a: FileSnapshot, b: FileSnapshot): boolean {
  return (
    a.previousExists === b.previousExists &&
    a.previousContent === b.previousContent &&
    (a.previousEncoding ?? 'utf8') === (b.previousEncoding ?? 'utf8') &&
    a.afterExists === b.afterExists &&
    a.afterContent === b.afterContent &&
    (a.afterEncoding ?? 'utf8') === (b.afterEncoding ?? 'utf8')
  )
}

/**
 * Assemble a combined operation list from per-path chronological sequences using
 * head-pointer topological merge, breaking ties by earliest occurrence across
 * `orderHintLists`. Guarantees `operationsTouchingPath(result, p)` equals
 * `seqByPath.get(p)` in exact order and content for every path `p`.
 */
export function assembleOperationsFromPathSequences(
  seqByPath: Map<string, PathOpEntry[]>,
  orderHintLists: UndoOperation[][]
): UndoOperation[] {
  const rank = new Map<string, number>()
  let nextRank = 0
  for (const list of orderHintLists) {
    for (const op of list) {
      if (!rank.has(op.id)) {
        rank.set(op.id, nextRank++)
      }
    }
  }

  const paths = [...seqByPath.keys()].filter((p) => (seqByPath.get(p)?.length ?? 0) > 0)
  const cursor = new Map<string, number>()
  let remainingTotal = 0
  for (const p of paths) {
    cursor.set(p, 0)
    remainingTotal += seqByPath.get(p)!.length
  }

  const result: UndoOperation[] = []
  while (remainingTotal > 0) {
    const headIds: string[] = []
    const seenHeadIds = new Set<string>()
    for (const p of paths) {
      const idx = cursor.get(p)!
      const seq = seqByPath.get(p)!
      if (idx < seq.length) {
        const id = seq[idx]!.op.id
        if (!seenHeadIds.has(id)) {
          seenHeadIds.add(id)
          headIds.push(id)
        }
      }
    }

    let bestId: string | undefined
    let bestRank = Number.MAX_SAFE_INTEGER
    for (const id of headIds) {
      let blocked = false
      for (const p of paths) {
        const idx = cursor.get(p)!
        const seq = seqByPath.get(p)!
        for (let j = idx + 1; j < seq.length; j++) {
          if (seq[j]!.op.id === id) {
            blocked = true
            break
          }
        }
        if (blocked) {
          break
        }
      }
      if (blocked) {
        continue
      }
      const r = rank.get(id) ?? Number.MAX_SAFE_INTEGER
      if (bestId === undefined || r < bestRank) {
        bestId = id
        bestRank = r
      }
    }

    if (bestId !== undefined) {
      let metaOp: UndoOperation | undefined
      const files: FileSnapshot[] = []
      for (const p of paths) {
        const idx = cursor.get(p)!
        const seq = seqByPath.get(p)!
        if (idx < seq.length && seq[idx]!.op.id === bestId) {
          const entry = seq[idx]!
          if (!metaOp) {
            metaOp = entry.op
          }
          files.push(entry.file)
          cursor.set(p, idx + 1)
          remainingTotal -= 1
        }
      }
      if (metaOp && files.length > 0) {
        result.push({ ...metaOp, files })
      }
    } else {
      // Defensive fallback for synthetic cycles: emit one single-file op for the first unfinished path.
      for (const p of paths) {
        const idx = cursor.get(p)!
        const seq = seqByPath.get(p)!
        if (idx < seq.length) {
          const entry = seq[idx]!
          result.push({ ...entry.op, files: [entry.file] })
          cursor.set(p, idx + 1)
          remainingTotal -= 1
          break
        }
      }
    }
  }

  return result
}

/**
 * Surgically update `prevDiskStack` after undoing `undoneIds` on `targetPaths`:
 * - Non-target paths preserve `prevDiskStack` entries verbatim.
 * - In `restore-prev` mode (`undoRecentOperations`, writes `firstUndoneInStack.previous*`),
 *   pick the longest compatible prefix matching `firstUndoneInStack.previous*`, or `remOps`
 *   only when `remOps`'s tail matches what was restored (never replacing disk with stale `remOps`).
 * - In `checkout` mode (`undoSelectedOperations`, writes `desired(prevStack, remainingStack)`),
 *   strip foreign ops strictly after `firstUndoneIdx` before splicing (preserving interleaved
 *   ops before `firstUndoneIdx`), check `remOps` order/snapshots, and fall back to
 *   `[...compatiblePrefixBefore(prefix, remOps[0]), ...remOps]`.
 * - Handles `firstUndoneIdx < 0` in both modes without wiping compatible `prevDiskStack` ops.
 * - Reassemble across all paths with topological merge so multi-file order is never inverted.
 */
export function updateDiskStackAfterUndo(
  prevDiskStack: UndoOperation[],
  prevStack: UndoOperation[],
  remainingStack: UndoOperation[],
  undoneIds: Set<string>,
  targetPaths: Set<string>,
  mode: 'checkout' | 'restore-prev' = 'checkout'
): UndoOperation[] {
  if (targetPaths.size === 0) {
    return [...prevDiskStack]
  }
  const allPaths = new Set<string>(targetPaths)
  for (const op of prevDiskStack) {
    for (const file of op.files) {
      allPaths.add(file.absPath)
    }
  }
  for (const op of remainingStack) {
    for (const file of op.files) {
      allPaths.add(file.absPath)
    }
  }

  const seqByPath = new Map<string, PathOpEntry[]>()
  for (const absPath of allPaths) {
    const prevOps = pathEntries(prevDiskStack, absPath)
    if (!targetPaths.has(absPath)) {
      if (prevOps.length > 0) {
        seqByPath.set(absPath, prevOps)
      }
      continue
    }

    const prevStackOps = pathEntries(prevStack, absPath)
    const remOps = pathEntries(remainingStack, absPath)
    const firstUndoneIdx = prevOps.findIndex((e) => undoneIds.has(e.op.id))
    const firstUndoneInStack = prevStackOps.find((e) => undoneIds.has(e.op.id))
    const prefix = firstUndoneIdx >= 0 ? prevOps.slice(0, firstUndoneIdx) : prevOps
    const remIds = new Set(remOps.map((e) => e.op.id))
    const remById = new Map(remOps.map((e) => [e.op.id, e]))

    const longestCompatiblePrefix = (
      prefixOps: PathOpEntry[],
      targetFile: FileSnapshot
    ): PathOpEntry[] => {
      for (let i = prefixOps.length - 1; i >= 0; i--) {
        if (afterMatchesPrevious(prefixOps[i]!.file, targetFile)) {
          return prefixOps.slice(0, i + 1)
        }
      }
      return []
    }

    const compatiblePrefixBefore = (
      prefixOps: PathOpEntry[],
      targetFirstOp: PathOpEntry
    ): PathOpEntry[] => {
      const firstRemInPrefix = prefixOps.findIndex((e) => remIds.has(e.op.id))
      const slice = firstRemInPrefix >= 0 ? prefixOps.slice(0, firstRemInPrefix) : prefixOps
      return longestCompatiblePrefix(slice, targetFirstOp.file)
    }

    let pathResult: PathOpEntry[]
    if (mode === 'restore-prev') {
      const compatPrefix = firstUndoneInStack
        ? longestCompatiblePrefix(prefix, firstUndoneInStack.file)
        : []
      if (compatPrefix.length > 0) {
        pathResult = compatPrefix
      } else if (
        remOps.length > 0 &&
        firstUndoneInStack &&
        afterMatchesPrevious(remOps[remOps.length - 1]!.file, firstUndoneInStack.file)
      ) {
        pathResult = [...compatiblePrefixBefore(prefix, remOps[0]!), ...remOps]
      } else {
        const synth = firstUndoneInStack ? synthesizeBaselineOp(firstUndoneInStack) : undefined
        pathResult = synth ? [synth] : []
      }
    } else if (remOps.length === 0) {
      const compatPrefix = firstUndoneInStack
        ? longestCompatiblePrefix(prefix, firstUndoneInStack.file)
        : []
      if (compatPrefix.length > 0) {
        pathResult = compatPrefix
      } else {
        const synth = firstUndoneInStack ? synthesizeBaselineOp(firstUndoneInStack) : undefined
        pathResult = synth ? [synth] : []
      }
    } else {
      let usedSpliced: PathOpEntry[] | undefined
      if (firstUndoneIdx >= 0) {
        const cleaned = prevOps.filter(
          (e, idx) => idx < firstUndoneIdx || undoneIds.has(e.op.id) || remIds.has(e.op.id)
        )
        const cleanedIds = new Set(cleaned.map((e) => e.op.id))
        const hasMissingRemOp = remOps.some((e) => !cleanedIds.has(e.op.id))
        if (!hasMissingRemOp) {
          const slicedCleaned = cleaned.map((e) => sliceOpToPath(e.op, absPath))
          const spliced = removeOperationsAndSplice(slicedCleaned, undoneIds)
          const splicedTailMatches =
            spliced.length > 0 && spliced[spliced.length - 1]!.id === remOps[remOps.length - 1]!.op.id
          const splicedRemIds = spliced.filter((op) => remIds.has(op.id)).map((op) => op.id)
          const expectedRemIds = remOps.map((e) => e.op.id)
          const remOrderMatches =
            splicedRemIds.length === expectedRemIds.length &&
            splicedRemIds.every((id, idx) => id === expectedRemIds[idx])
          const remSnapshotsMatch = spliced.every((op) => {
            const remEntry = remById.get(op.id)
            return !remEntry || fileSnapshotsEqual(op.files[0]!, remEntry.file)
          })
          if (splicedTailMatches && remOrderMatches && remSnapshotsMatch) {
            usedSpliced = spliced.map((op) => remById.get(op.id) ?? { op, file: op.files[0]! })
          }
        }
      }
      pathResult = usedSpliced ?? [...compatiblePrefixBefore(prefix, remOps[0]!), ...remOps]
    }

    if (pathResult.length > 0) {
      seqByPath.set(absPath, pathResult)
    }
  }

  return assembleOperationsFromPathSequences(seqByPath, [prevDiskStack, remainingStack])
}

/**
 * Surgically replace per-path entries in `baseStack` with those from `overrideStack`
 * for `overridePaths` only, placing override snapshots last so they never get
 * shadowed by `baseStack` and never poison sibling files of multi-file operations.
 */
export function mergeDiskStackForPaths(
  baseStack: UndoOperation[],
  overrideStack: UndoOperation[],
  overridePaths: Set<string>
): UndoOperation[] {
  if (overridePaths.size === 0) {
    return [...baseStack]
  }
  const strippedBase: UndoOperation[] = []
  for (const op of baseStack) {
    if (op.files.every((f) => !overridePaths.has(f.absPath))) {
      strippedBase.push(op)
      continue
    }
    const remainingFiles = op.files.filter((f) => !overridePaths.has(f.absPath))
    if (remainingFiles.length > 0) {
      strippedBase.push({ ...op, files: remainingFiles })
    }
  }
  const extractedOverride: UndoOperation[] = []
  for (const op of overrideStack) {
    if (op.files.every((f) => overridePaths.has(f.absPath))) {
      extractedOverride.push(op)
      continue
    }
    const matchingFiles = op.files.filter((f) => overridePaths.has(f.absPath))
    if (matchingFiles.length > 0) {
      extractedOverride.push({ ...op, files: matchingFiles })
    }
  }
  return [...strippedBase, ...extractedOverride]
}

export function computeStackFromHistory(
  state: SessionUndoState,
  sessionManager: {
    getBranch?: () => SessionEntryLike[]
    getEntries(): SessionEntryLike[]
    getLeafId?: () => string | null
  }
): UndoOperation[] {
  if (state.history.length === 0) {
    return truncateStackFoldingEvicted(state.stack, MAX_STACK)
  }

  const branchEntryIds = getBranchEntryIds(sessionManager)
  let stack: UndoOperation[] = []
  for (const record of state.history) {
    const recordEntryId = historyEntryId(record)
    if (recordEntryId !== undefined) {
      if (!branchEntryIds.has(recordEntryId)) {
        continue
      }
    } else if (record.type === 'capture' && record.legacy === true) {
      // Migrated legacy captures apply across branches until superseded.
    } else if (branchEntryIds.size === 0) {
      // Pre-entry root with no IDs yet.
    } else {
      continue
    }

    if (record.type === 'capture') {
      stack.push(record.operation)
      continue
    }

    stack = removeOperationsAndSplice(stack, new Set(record.operationIds))
  }

  return truncateStackFoldingEvicted(stack, MAX_STACK)
}

export function rebuildStackFromHistory(
  state: SessionUndoState,
  sessionManager: {
    getBranch?: () => SessionEntryLike[]
    getEntries(): SessionEntryLike[]
    getLeafId?: () => string | null
  }
): void {
  if (state.history.length === 0) {
    return
  }
  state.stack = computeStackFromHistory(state, sessionManager)
}

function operationsTouchingPath(stack: UndoOperation[], absPath: string): UndoOperation[] {
  return stack.filter((operation) => operation.files.some((file) => file.absPath === absPath))
}

export function desiredFileState(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  absPath: string,
  options?: { useTreeBaseline?: boolean }
): PlannedFileState | undefined {
  const nextOps = operationsTouchingPath(nextStack, absPath)
  if (nextOps.length > 0) {
    for (let index = nextOps.length - 1; index >= 0; index--) {
      const file = nextOps[index]?.files.find((item) => item.absPath === absPath)
      if (file) {
        return afterFileState(file)
      }
    }
  }

  const previousOps = operationsTouchingPath(previousStack, absPath)
  if (previousOps.length > 0) {
    const first = previousOps[0]?.files.find((item) => item.absPath === absPath)
    return first ? fileBaselineState(first, options?.useTreeBaseline) : undefined
  }
  return undefined
}

export function expectedCurrentDiskState(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  absPath: string,
  options?: { rewindDeleted?: string[]; useTreeBaseline?: boolean }
): PlannedFileState | undefined {
  if (operationsTouchingPath(previousStack, absPath).length > 0) {
    return desiredFileState([], previousStack, absPath)
  }
  if ((options?.rewindDeleted ?? []).includes(absPath)) {
    return { exists: false }
  }
  const nextOps = operationsTouchingPath(nextStack, absPath)
  const first = nextOps[0]?.files.find((item) => item.absPath === absPath)
  return first ? fileBaselineState(first, options?.useTreeBaseline) : undefined
}

export function planTreeFileCheckout(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  onlyPaths?: Set<string>,
  options?: { useTreeBaseline?: boolean }
): FileCheckoutAction[] {
  const paths = new Set<string>()
  for (const operation of [...previousStack, ...nextStack]) {
    for (const file of operation.files) {
      if (!onlyPaths || onlyPaths.has(file.absPath)) {
        paths.add(file.absPath)
      }
    }
  }

  const actions: FileCheckoutAction[] = []
  for (const absPath of paths) {
    const desired = desiredFileState(previousStack, nextStack, absPath, {
      useTreeBaseline: options?.useTreeBaseline
    })
    if (!desired || 'unknown' in desired) {
      continue
    }
    if (desired.exists) {
      const action: FileCheckoutAction = { kind: 'write', absPath, content: desired.content }
      if (desired.encoding) {
        action.encoding = desired.encoding
      }
      actions.push(action)
    } else {
      actions.push({ kind: 'delete', absPath })
    }
  }
  return actions
}

export function fileSnapshotMatchesPlanned(
  snap: FileReadResult,
  state: PlannedFileState
): boolean {
  if ('unknown' in state) {
    return true
  }
  if (snap.kind === 'unreadable') {
    return false
  }
  if (state.exists) {
    return (
      snap.kind === 'ok' &&
      snap.content === state.content &&
      (state.encoding ?? 'utf8') === snap.encoding
    )
  }
  return snap.kind === 'missing'
}

/** A pin is honored only while the file is still absent from disk. */
export function isPinnedDeleted(pins: string[] | undefined, absPath: string): boolean {
  return (pins ?? []).includes(absPath) && readFileSnapshot(absPath).kind === 'missing'
}

/** Tracks deletions performed by Pi itself during rewind/undo while the file stays absent. */
export function isRewindDeleted(rewindDeleted: string[] | undefined, absPath: string): boolean {
  return (rewindDeleted ?? []).includes(absPath) && readFileSnapshot(absPath).kind === 'missing'
}

export function isAdoptedDiskEdit(
  adopted: Record<string, AdoptedFileState> | undefined,
  absPath: string
): boolean {
  const entry = adopted?.[absPath]
  if (!entry) {
    return false
  }
  const snap = readFileSnapshot(absPath)
  if (snap.kind === 'unreadable') {
    return false
  }
  if (!entry.exists) {
    return snap.kind === 'missing'
  }
  if (snap.kind !== 'ok') {
    return false
  }
  if (entry.content !== snap.content || (entry.encoding ?? 'utf8') !== snap.encoding) {
    return false
  }
  if (entry.stat && snap.stat && !statsMatch(entry.stat, snap.stat)) {
    return false
  }
  return true
}

export function isUntrackedDiskEdit(
  absPath: string,
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  options?: {
    rewindDeleted?: string[]
    baselines?: Record<string, FileBaseline>
    adopted?: Record<string, AdoptedFileState>
    diskMeta?: Record<string, FileStatFingerprint>
    useTreeBaseline?: boolean
  }
): boolean {
  if (isAdoptedDiskEdit(options?.adopted, absPath)) {
    return false
  }
  const snap = readFileSnapshot(absPath)
  if (snap.kind === 'unreadable') {
    return true
  }
  const expected = expectedCurrentDiskState(previousStack, nextStack, absPath, {
    rewindDeleted: options?.rewindDeleted,
    useTreeBaseline: options?.useTreeBaseline
  })
  if (!expected || 'unknown' in expected) {
    return false
  }
  if (!fileSnapshotMatchesPlanned(snap, expected)) {
    return true
  }
  if (
    snap.kind === 'ok' &&
    snap.stat &&
    options?.diskMeta?.[absPath] &&
    !statsMatch(snap.stat, options.diskMeta[absPath]!)
  ) {
    return true
  }
  return false
}

/**
 * The file is gone from disk, was not deleted by Pi itself during rewind/undo,
 * and a capture still on either branch claims it should exist (afterExists).
 */
export function isOutsideDeletion(
  absPath: string,
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  pins?: string[],
  rewindDeleted?: string[]
): boolean {
  if (isPinnedDeleted(pins, absPath)) {
    return false
  }
  if (isRewindDeleted(rewindDeleted, absPath)) {
    return false
  }
  if (readFileSnapshot(absPath).kind !== 'missing') {
    return false
  }
  return [...previousStack, ...nextStack].some((operation) =>
    operation.files.some((file) => file.absPath === absPath && file.afterExists === true)
  )
}

/** Files deleted outside pi that this jump's plan would silently recreate. */
export function findOutsideDeletions(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  pins?: string[],
  options?: { rewindDeleted?: string[]; onlyPaths?: Set<string>; useTreeBaseline?: boolean }
): string[] {
  const deletions: string[] = []
  for (const action of planTreeFileCheckout(previousStack, nextStack, options?.onlyPaths, {
    useTreeBaseline: options?.useTreeBaseline
  })) {
    if (action.kind !== 'write') {
      continue
    }
    if (isOutsideDeletion(action.absPath, previousStack, nextStack, pins, options?.rewindDeleted)) {
      deletions.push(action.absPath)
    }
  }
  return deletions
}

/** Drop pins only when the file is confirmed back on disk (preserve across transient read errors). */
export function pruneStalePins(state: SessionUndoState): void {
  if (!state.pins) {
    return
  }
  state.pins = state.pins.filter((absPath) => readFileSnapshot(absPath).kind !== 'ok')
}

export function pruneStaleRewindDeleted(state: SessionUndoState): void {
  if (!state.rewindDeleted) {
    return
  }
  state.rewindDeleted = state.rewindDeleted.filter(
    (absPath) => readFileSnapshot(absPath).kind !== 'ok'
  )
}

export function pruneStaleAdoptions(state: SessionUndoState): void {
  if (!state.adopted) {
    return
  }
  for (const absPath of Object.keys(state.adopted)) {
    if (!isAdoptedDiskEdit(state.adopted, absPath)) {
      delete state.adopted[absPath]
    }
  }
}

export function findUntrackedDiskEdits(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  pins?: string[],
  options?: {
    rewindDeleted?: string[]
    baselines?: Record<string, FileBaseline>
    adopted?: Record<string, AdoptedFileState>
    diskMeta?: Record<string, FileStatFingerprint>
    useTreeBaseline?: boolean
  }
): string[] {
  const paths = new Set<string>()
  for (const operation of [...previousStack, ...nextStack]) {
    for (const file of operation.files) {
      paths.add(file.absPath)
    }
  }
  return [...paths].filter(
    (absPath) =>
      !isPinnedDeleted(pins, absPath) &&
      !isOutsideDeletion(absPath, previousStack, nextStack, pins, options?.rewindDeleted) &&
      !isAdoptedDiskEdit(options?.adopted, absPath) &&
      isUntrackedDiskEdit(absPath, previousStack, nextStack, options)
  )
}

export function adoptCurrentDiskPaths(state: SessionUndoState, absPaths: string[]): number {
  state.adopted ??= {}
  let updated = 0
  for (const absPath of absPaths) {
    const snap = readFileSnapshot(absPath)
    if (snap.kind === 'unreadable') {
      continue
    }
    if (snap.kind === 'missing') {
      state.adopted[absPath] = { exists: false }
    } else {
      state.adopted[absPath] = {
        exists: true,
        content: snap.content,
        encoding: snap.encoding,
        stat: snap.stat
      }
    }
    updated += 1
  }
  return updated
}

function adoptDiskIntoSnapshot(file: FileSnapshot, snap: FileReadResult): void {
  if (snap.kind === 'unreadable') {
    throw snap.error
  }
  if (snap.kind === 'missing') {
    file.previousExists = false
    file.previousContent = undefined
    delete file.previousEncoding
    file.afterExists = false
    file.afterContent = undefined
    delete file.afterEncoding
    return
  }
  file.previousExists = true
  file.previousContent = snap.content
  file.afterExists = true
  file.afterContent = snap.content
  if (snap.encoding === 'base64') {
    file.previousEncoding = 'base64'
    file.afterEncoding = 'base64'
  } else {
    delete file.previousEncoding
    delete file.afterEncoding
  }
}

export function adoptUntrackedDiskEdits(operations: UndoOperation[], absPaths: string[]): number {
  const targets = new Set(absPaths)
  let updated = 0
  for (const operation of operations) {
    for (const file of operation.files) {
      if (!targets.has(file.absPath)) {
        continue
      }
      adoptDiskIntoSnapshot(file, readFileSnapshot(file.absPath))
      updated += 1
    }
  }
  return updated
}

export function plannedTreeFileChanges(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  options?: TreeCheckoutOptions
): FileCheckoutAction[] {
  const skipUntracked = options?.skipUntracked ?? true
  const allowOutsideDeletions = options?.allowOutsideDeletions ?? false
  const allowPinned = options?.allowPinned ?? false
  return planTreeFileCheckout(previousStack, nextStack, options?.onlyPaths, {
    useTreeBaseline: options?.useTreeBaseline
  }).filter((action) => {
    if (!allowPinned && isPinnedDeleted(options?.pins, action.absPath)) {
      return false
    }
    if (skipUntracked && isAdoptedDiskEdit(options?.adopted, action.absPath)) {
      return false
    }
    const outside = isOutsideDeletion(
      action.absPath,
      previousStack,
      nextStack,
      options?.pins,
      options?.rewindDeleted
    )
    if (outside && !allowOutsideDeletions) {
      return false
    }
    if (
      skipUntracked &&
      !outside &&
      isUntrackedDiskEdit(action.absPath, previousStack, nextStack, {
        rewindDeleted: options?.rewindDeleted,
        adopted: options?.adopted,
        diskMeta: options?.diskMeta,
        useTreeBaseline: options?.useTreeBaseline
      })
    ) {
      return false
    }
    const snap = readFileSnapshot(action.absPath)
    if (action.kind === 'write') {
      if (snap.kind === 'missing') {
        return true
      }
      if (snap.kind === 'unreadable') {
        return !skipUntracked
      }
      return snap.content !== action.content || snap.encoding !== (action.encoding ?? 'utf8')
    }
    return snap.kind !== 'missing'
  })
}

export function applyTreeFileCheckoutDetailed(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  cwd: string,
  options?: TreeCheckoutOptions
): {
  restored: string[]
  writtenStats: Record<string, FileStatFingerprint>
  deletedPaths: string[]
} {
  const restored: string[] = []
  const writtenStats: Record<string, FileStatFingerprint> = {}
  const deletedPaths: string[] = []
  const rollbackLog: Array<{
    absPath: string
    existed: boolean
    content?: string
    encoding?: FileEncoding
    wasUntracked: boolean
  }> = []
  const appliedPaths: string[] = []

  for (const action of plannedTreeFileChanges(previousStack, nextStack, options)) {
    const label = path.relative(cwd, action.absPath) || action.absPath
    const wasUntracked = options?.untrackedPaths
      ? options.untrackedPaths.has(action.absPath)
      : isUntrackedDiskEdit(action.absPath, previousStack, nextStack, {
          rewindDeleted: options?.rewindDeleted,
          adopted: options?.adopted,
          diskMeta: options?.diskMeta,
          useTreeBaseline: options?.useTreeBaseline
        })
    let before: FileReadResult
    try {
      before = readFileSnapshot(action.absPath)
    } catch (err) {
      before = { kind: 'unreadable', error: err }
    }

    try {
      if (action.kind === 'write') {
        if (before.kind === 'unreadable') {
          throw before.error
        }
        if (
          before.kind === 'ok' &&
          before.content === action.content &&
          before.encoding === (action.encoding ?? 'utf8')
        ) {
          continue
        }
        const stat = writeFileContent(action.absPath, action.content, action.encoding ?? 'utf8')
        if (before.kind === 'ok') {
          rollbackLog.push({
            absPath: action.absPath,
            existed: true,
            content: before.content,
            encoding: before.encoding,
            wasUntracked
          })
        } else if (before.kind === 'missing') {
          rollbackLog.push({ absPath: action.absPath, existed: false, wasUntracked })
        }
        if (stat) {
          writtenStats[action.absPath] = stat
        }
        appliedPaths.push(action.absPath)
        restored.push(label)
        continue
      }

      if (before.kind === 'missing') {
        continue
      }
      if (before.kind === 'unreadable') {
        throw before.error
      }
      fs.unlinkSync(action.absPath)
      rollbackLog.push({
        absPath: action.absPath,
        existed: true,
        content: before.content,
        encoding: before.encoding,
        wasUntracked
      })
      removeEmptyParentDirs(action.absPath, cwd)
      deletedPaths.push(action.absPath)
      appliedPaths.push(action.absPath)
      restored.push(`${label} (deleted)`)
    } catch (err) {
      let rolledBack = true
      const rolledBackStats: Record<string, FileStatFingerprint> = {}
      const rolledBackDeleted: string[] = []
      const rolledBackDirtyPaths: string[] = []
      const unrolledWrittenStats: Record<string, FileStatFingerprint> = { ...writtenStats }
      const unrolledDeletedSet = new Set(deletedPaths)

      for (let index = rollbackLog.length - 1; index >= 0; index--) {
        const entry = rollbackLog[index]!
        try {
          if (entry.existed && entry.content !== undefined) {
            const stat = writeFileContent(entry.absPath, entry.content, entry.encoding ?? 'utf8')
            if (entry.wasUntracked) {
              rolledBackDirtyPaths.push(entry.absPath)
            } else if (stat) {
              rolledBackStats[entry.absPath] = stat
            }
            delete unrolledWrittenStats[entry.absPath]
            unrolledDeletedSet.delete(entry.absPath)
          } else if (readFileSnapshot(entry.absPath).kind !== 'missing') {
            fs.unlinkSync(entry.absPath)
            removeEmptyParentDirs(entry.absPath, cwd)
            rolledBackDeleted.push(entry.absPath)
            delete unrolledWrittenStats[entry.absPath]
            unrolledDeletedSet.delete(entry.absPath)
          }
        } catch {
          rolledBack = false
        }
      }
      throw new TreeCheckoutError(
        `Failed to apply /tree file checkout on ${label}: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
          rolledBack,
          appliedPaths,
          failedPath: action.absPath,
          rolledBackStats,
          rolledBackDeleted,
          rolledBackDirtyPaths,
          unrolledWrittenStats,
          unrolledDeletedPaths: [...unrolledDeletedSet]
        }
      )
    }
  }

  return { restored, writtenStats, deletedPaths }
}

export function applyTreeFileCheckout(
  previousStack: UndoOperation[],
  nextStack: UndoOperation[],
  cwd: string,
  options?: TreeCheckoutOptions
): string[] {
  return applyTreeFileCheckoutDetailed(previousStack, nextStack, cwd, options).restored
}
