import { clearCompaction, isCompactMode, nativeCommands } from './session-commands.ts'
import { EXTERNAL_HARNESS_IDS, isHarness, isExternalHarness } from './harness-ids.ts'
import { acpTailForkReady } from './acp-fork.ts'
import { isClaudeUuid } from './claude-fork.ts'
import { codexTurnForNativeItem } from './codex-fork.ts'
import { sliceNotesAtTime } from './notes-entries.ts'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {
  ExternalHarnessId,
  FederatedSessionState,
  HarnessBinding,
  HarnessId,
  HarnessMode,
  HarnessSelection,
  NewConversationDefaults,
} from './contracts.ts'
import { federatedRoot } from './notes-paths.ts'

/**
 * Default handoff root: the plugin's own directory under the DSH home, keyed
 * per Session — never the user's project folder. Handoff envelopes,
 * transcripts, notes, and sidecar state are harness plumbing, and writing
 * them into the workspace would leak DSH internals into every repository the
 * user opens.
 */
export const DEFAULT_HANDOFF_ROOT = join(federatedRoot(), 'sessions')

/** Upper bound on sibling state directories scanned when `parentSession` is absent. */
const MAX_SIBLING_SCAN_DIRS = 64
/** Upper bound on Codex rollout files scanned during fallback sibling discovery. */
const MAX_CODEX_ROLLOUT_SCANS = 24
/** Maximum leading events scanned to locate a Session's anchor human message id. */
const ANCHOR_SCAN_LIMIT = 64
/** Concurrency batch size when ranking large session roots by sidecar mtime. */
const STAT_BATCH_SIZE = 16
/** Ignore synthetic/zero timestamps when slicing notes by fork cut time. */
const MIN_CUT_EPOCH_MS = 86_400_000

/**
 * First human `user/message` id recorded in a Session. Because a seeded fork
 * inherits the parent's leading events verbatim, matching this id identifies
 * the parent branch even when Desktop omits `header.parentSession`.
 */
export function firstUserMessageId(session: Session): string | undefined {
  if (typeof session.snapshotEvents !== 'function') return undefined
  const events = session.snapshotEvents()
  const limit = Math.min(events.length, ANCHOR_SCAN_LIMIT)
  for (let index = 0; index < limit; index += 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'user/message') continue
    if (event.data.source?.kind !== 'user') continue
    const id = String(event.data.id ?? '')
    if (id.length > 0) return id
  }
  return undefined
}

/**
 * Timestamp (epoch ms) at the end of a seeded fork's inherited prefix.
 * Used to slice inherited session notes so decisions recorded in later turns
 * of the parent branch do not leak into an earlier fork or edit.
 */
export function forkCutTimeMs(session: Session): number | undefined {
  if (!session.header.isSeeded || typeof session.snapshotEvents !== 'function') return undefined
  const count = Number(session.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  const events = session.snapshotEvents()
  for (let index = Math.min(count, events.length) - 1; index >= 0; index -= 1) {
    const time = events[index]?.time
    if (typeof time === 'number' && Number.isFinite(time) && time > MIN_CUT_EPOCH_MS) {
      return time
    }
  }
  return undefined
}

/** Convert an opaque Session id to one path component without path traversal. */
function sessionComponent(id: SessionId): string {
  return encodeURIComponent(String(id))
}

/** Resolve the configured handoff root against a Session workspace. */
export function resolveHandoffDirectory(cwd: string, root: string, id: SessionId): string {
  const base = isAbsolute(root) ? root : resolve(cwd, root)
  return join(base, sessionComponent(id))
}

/** Atomically replace an owner-only JSON file in its destination directory. */
export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const directory = resolve(path, '..')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, path)
    if (process.platform !== 'win32') {
      const directoryHandle = await open(directory, 'r')
      try {
        await directoryHandle.sync()
      } finally {
        await directoryHandle.close()
      }
    }
  } catch (error: unknown) {
    await handle?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function isMode(value: unknown): value is HarnessMode {
  return value === 'default' || value === 'plan'
}

function binding(value: unknown): HarnessBinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  if (typeof input.nativeSessionId !== 'string' || input.nativeSessionId.length === 0) return
  if (!Number.isSafeInteger(input.cursor) || (input.cursor as number) < 0) return
  if (typeof input.updatedAt !== 'string') return
  if (input.model !== undefined && typeof input.model !== 'string') return
  if (input.turnId !== undefined && typeof input.turnId !== 'string') return
  if (input.promptUuid !== undefined && typeof input.promptUuid !== 'string') return
  if (input.rewindToUuid !== undefined && typeof input.rewindToUuid !== 'string') return
  if (input.lastUuid !== undefined && typeof input.lastUuid !== 'string') return
  if (input.transcriptPath !== undefined && typeof input.transcriptPath !== 'string') return
  if (input.projectedEvents !== undefined && !Number.isSafeInteger(input.projectedEvents)) return
  return {
    nativeSessionId: input.nativeSessionId,
    ...(Array.isArray(input.commands) && { commands: nativeCommands(input.commands) }),
    cursor: input.cursor as number,
    updatedAt: input.updatedAt,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.promptUuid === undefined ? {} : { promptUuid: input.promptUuid }),
    ...(input.rewindToUuid === undefined ? {} : { rewindToUuid: input.rewindToUuid }),
    ...(input.lastUuid === undefined ? {} : { lastUuid: input.lastUuid }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.transcriptPath === undefined ? {} : { transcriptPath: input.transcriptPath }),
    ...(input.projectedEvents === undefined ? {} : { projectedEvents: input.projectedEvents as number }),
  }
}

function withCommands(previous: HarnessBinding | undefined, next: HarnessBinding): HarnessBinding {
  return previous?.nativeSessionId === next.nativeSessionId && previous.commands && !next.commands
    ? { ...next, commands: previous.commands } : next
}

function optionalModel(value: unknown): string | undefined {
  return value === undefined ? undefined : typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Validate a sidecar read before it can select an executable Harness. */
export function parseFederatedState(value: unknown, expectedSessionId: string): FederatedSessionState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('federated-harness: state file must contain an object')
  }
  const input = value as Record<string, unknown>
  if (input.schema !== 'dsh.federated.state.v1') {
    throw new Error('federated-harness: unsupported state schema')
  }
  if (input.dshSessionId !== expectedSessionId) {
    throw new Error('federated-harness: state file belongs to another DSH session')
  }
  const parentSessionId = optionalModel(input.parentSessionId)
  if (input.parentSessionId !== undefined && parentSessionId === undefined) {
    throw new Error('federated-harness: state parentSessionId must be a non-empty string')
  }
  const anchorUserId = optionalModel(input.anchorUserId)
  if (input.anchorUserId !== undefined && anchorUserId === undefined) {
    throw new Error('federated-harness: state anchorUserId must be a non-empty string')
  }
  if (typeof input.selected !== 'object' || input.selected === null || Array.isArray(input.selected)) {
    throw new Error('federated-harness: state selection must be an object')
  }
  const selected = input.selected as Record<string, unknown>
  if (!isHarness(selected.harness) || !isMode(selected.mode)) {
    throw new Error('federated-harness: state selection has an unknown harness or mode')
  }
  const selectedModel = optionalModel(selected.model)
  if (selected.model !== undefined && selectedModel === undefined) {
    throw new Error('federated-harness: state selection has an invalid model')
  }
  const selectedEffort = optionalModel(selected.effort)
  if (selected.effort !== undefined && selectedEffort === undefined) {
    throw new Error('federated-harness: state selection has an invalid reasoning effort')
  }
  if (selected.previousHarness !== undefined && !isHarness(selected.previousHarness)) {
    throw new Error('federated-harness: state selection has an unknown previous harness')
  }
  if (typeof input.bindings !== 'object' || input.bindings === null || Array.isArray(input.bindings)) {
    throw new Error('federated-harness: state bindings must be an object')
  }
  const bindingsInput = input.bindings as Record<string, unknown>
  const bindings: Partial<Record<ExternalHarnessId, HarnessBinding>> = {}
  for (const id of EXTERNAL_HARNESS_IDS) {
    const value = bindingsInput[id]
    if (value === undefined) continue
    const decoded = binding(value)
    if (decoded === undefined) throw new Error(`federated-harness: invalid ${id} binding`)
    bindings[id] = decoded
  }
  if (typeof input.updatedAt !== 'string') {
    throw new Error('federated-harness: state updatedAt must be a string')
  }
  if (input.lastRunHarness !== undefined && !isExternalHarness(input.lastRunHarness)) {
    throw new Error('federated-harness: state lastRunHarness is unknown')
  }
  if (input.handoffRequired !== undefined && typeof input.handoffRequired !== 'boolean') {
    throw new Error('federated-harness: state handoffRequired must be a boolean')
  }
  const pending = input.pendingCompaction
  let pendingCompaction: FederatedSessionState['pendingCompaction']
  if (pending !== undefined) {
    if (!pending || typeof pending !== 'object' || !('harness' in pending)
      || !isExternalHarness(pending.harness) || pending.harness !== selected.harness || !('mode' in pending) || !isCompactMode(pending.mode)) {
      throw new Error('federated-harness: invalid pending compaction')
    }
    pendingCompaction = { harness: pending.harness, mode: pending.mode }
  }
  return {
    schema: 'dsh.federated.state.v1',
    dshSessionId: expectedSessionId,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(anchorUserId === undefined ? {} : { anchorUserId }),
    ...(pendingCompaction && { pendingCompaction }),
    selected: {
      harness: selected.harness,
      mode: selected.mode,
      ...(selectedModel === undefined ? {} : { model: selectedModel }),
      ...(selectedEffort === undefined ? {} : { effort: selectedEffort }),
      ...(selected.previousHarness === undefined ? {} : { previousHarness: selected.previousHarness }),
    },
    bindings,
    ...(input.lastRunHarness === undefined ? {} : { lastRunHarness: input.lastRunHarness }),
    ...(input.handoffRequired === undefined ? {} : { handoffRequired: input.handoffRequired }),
    updatedAt: input.updatedAt,
  }
}

/**
 * Read one Session's persisted routing selection synchronously.
 *
 * A projection initializer runs during the replay fold, where a sidecar read
 * cannot await. It needs the Session's own routing choice, though: seeding a
 * projection from the remembered last selection shows a Harness the Session
 * will not route to, and a client that trusts the seat then skips the very
 * selection command that would have made the two agree.
 * @param cwd - Session workspace the handoff root resolves against.
 * @param root - Configured handoff root.
 * @param id - Session whose sidecar to read.
 * @returns The persisted selection, or undefined for a Session with no sidecar.
 */
export function readPersistedSelection(
  cwd: string,
  root: string,
  id: SessionId,
): HarnessSelection | undefined {
  const path = join(resolveHandoffDirectory(cwd, root, id), 'state.v1.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    // A missing sidecar lets replay recover from the Session log.
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return undefined
    throw error
  }
  try {
    return parseFederatedState(JSON.parse(raw), String(id)).selected
  } catch {
    // A sidecar this build cannot read names no trustworthy route; treating it
    // as absent lets the projection recover from the log.
    return undefined
  }
}

/** Serialized sidecar state with per-session write ordering. */
export class FederatedStateStore {
  private readonly cache = new Map<string, FederatedSessionState>()
  private readonly writes = new Map<string, Promise<void>>()
  /** Sessions whose sidecar was never persisted, so `read()` returned the fresh seed. */
  private readonly unpersisted = new Set<string>()
  /** Parent session id inferred for a seeded fork when `header.parentSession` was absent. */
  private readonly resolvedParents = new Map<string, string>()
  private readonly defaults: NewConversationDefaults
  /** Selection a Session without sidecar state starts with, beyond the static defaults. */
  private readonly seedSelection: (() => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>) | undefined

  constructor(
    private readonly root: string,
    defaultsOrHarness: NewConversationDefaults | HarnessId,
    legacyMode?: HarnessMode,
    seedSelection?: () => Pick<HarnessSelection, 'harness' | 'mode' | 'model' | 'effort'>,
  ) {
    this.defaults = typeof defaultsOrHarness === 'string'
      ? { harness: defaultsOrHarness, mode: legacyMode ?? 'default' }
      : defaultsOrHarness
    this.seedSelection = seedSelection
  }

  /** Return the path of the resumable state document for a Session. */
  pathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'state.v1.json')
  }

  /** Return the handoff document path consumed by external Harnesses. */
  handoffPathFor(cwd: string, id: SessionId): string {
    return join(resolveHandoffDirectory(cwd, this.root, id), 'dsh.handoff.v1.json')
  }

  /** Directory holding one Session's handoff envelope, transcript, and notes. */
  handoffDirectoryFor(cwd: string, id: SessionId): string {
    return resolveHandoffDirectory(cwd, this.root, id)
  }

  private fresh(session: Session): FederatedSessionState {
    const now = new Date().toISOString()
    // A seeded fresh state carries the remembered last selection, so a new
    // conversation starts on the Harness, mode, and model the user last chose
    // instead of the deployment's static default.
    const seeded = this.seedSelection?.()
    const parentSessionId = session.header.parentSession !== undefined
      && session.header.parentSession !== session.id
      ? String(session.header.parentSession)
      : undefined
    const anchorUserId = firstUserMessageId(session)
    return {
      schema: 'dsh.federated.state.v1',
      dshSessionId: String(session.id),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      ...(anchorUserId === undefined ? {} : { anchorUserId }),
      selected: seeded === undefined
        ? { ...this.defaults }
        : {
            harness: seeded.harness,
            mode: seeded.mode,
            ...(seeded.model === undefined ? {} : { model: seeded.model }),
            ...(seeded.effort === undefined ? {} : { effort: seeded.effort }),
          },
      bindings: {},
      updatedAt: now,
    }
  }

  /** Read and validate state, or create the configured in-memory default. */
  async read(session: Session): Promise<FederatedSessionState> {
    const key = String(session.id)
    const pending = this.writes.get(key)
    if (pending !== undefined) await pending
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const cwd = session.header.cwd
    if (cwd === undefined) {
      const value = this.fresh(session)
      this.cache.set(key, value)
      return value
    }
    let raw: string
    try {
      raw = await readFile(this.pathFor(cwd, session.id), 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const value = this.fresh(session)
      this.cache.set(key, value)
      this.unpersisted.add(key)
      return value
    }
    const value = parseFederatedState(JSON.parse(raw), key)
    this.cache.set(key, value)
    return value
  }

  /** Whether no sidecar has ever been persisted for this Session. */
  isUnpersisted(session: Session): boolean {
    return this.unpersisted.has(String(session.id))
  }

  /**
   * Persist the selection recovered from this Session's log. Native bindings
   * are recovered separately; selection alone does not authorize thread reuse.
   * @param session - Session without a sidecar.
   * @param selection - Route recovered from its log.
   * @returns The persisted Session state.
   */
  adoptInheritedSelection(session: Session, selection: HarnessSelection): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...current,
      selected: selection,
      bindings: {},
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Read one sibling Session's validated sidecar state from a handoff root. */
  private async readSiblingState(
    root: string,
    entry: string,
  ): Promise<FederatedSessionState | undefined> {
    let raw: string
    try {
      raw = await readFile(join(root, entry, 'state.v1.json'), 'utf8')
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return undefined
      throw error
    }
    let owner: unknown
    try {
      owner = (JSON.parse(raw) as { dshSessionId?: unknown }).dshSessionId
    } catch {
      // Unreadable JSON names no reusable thread; the fork hands off.
      return undefined
    }
    if (typeof owner !== 'string') return undefined
    try {
      // Validate the document against the Session it claims to belong to —
      // this sidecar belongs to the fork parent, not to the fork.
      return parseFederatedState(JSON.parse(raw), owner)
    } catch {
      // A sidecar this build cannot read names no reusable thread; the fork
      // hands off instead of failing the turn.
      return undefined
    }
  }

  /** Read one sibling Session's binding for a Harness from a handoff root. */
  private async readSiblingBinding(
    root: string,
    entry: string,
    harness: ExternalHarnessId,
  ): Promise<HarnessBinding | undefined> {
    return (await this.readSiblingState(root, entry))?.bindings[harness]
  }

  /**
   * Read the direct parent Session's binding for one Harness. Uses O(1) lookup
   * when DSH recorded `parentSession` on the fork header, and falls back to a
   * bounded recent-sibling match (preferring identical `anchorUserId` and
   * verifying exact-tail readiness) when Desktop omitted `parentSession`.
   * @param session - Seeded fork Session.
   * @param harness - External Harness to inspect on the parent sidecar.
   * @returns The parent's binding, or undefined when unavailable or ambiguous.
   */
  async parentBinding(
    session: Session,
    harness: ExternalHarnessId,
  ): Promise<HarnessBinding | undefined> {
    const parentId = session.header.parentSession
    if (parentId !== undefined && parentId !== session.id) {
      const root = resolve(this.handoffDirectoryFor(session.header.cwd ?? '', session.id), '..')
      return await this.readSiblingBinding(root, sessionComponent(parentId), harness)
    }
    if (!session.header.isSeeded) return undefined
    const anchor = firstUserMessageId(session)
    const siblings = await this.siblingStates(session)
    const candidates = siblings.filter(sibling => {
      if (anchor !== undefined && sibling.anchorUserId !== undefined && sibling.anchorUserId !== anchor) {
        return false
      }
      const candidate = sibling.bindings[harness]
      return candidate?.projectedEvents !== undefined
        && acpTailForkReady(session, harness, candidate.projectedEvents)
    })
    if (candidates.length === 0) return undefined
    if (anchor !== undefined) {
      const anchored = candidates.filter(sibling => sibling.anchorUserId === anchor)
      if (anchored.length === 1) {
        this.resolvedParents.set(String(session.id), anchored[0]!.dshSessionId)
        return anchored[0]!.bindings[harness]
      }
      if (anchored.length > 1) return undefined
    }
    if (candidates.length === 1) {
      this.resolvedParents.set(String(session.id), candidates[0]!.dshSessionId)
      return candidates[0]!.bindings[harness]
    }
    return undefined
  }

  /**
   * Ordered candidate Claude native session UUIDs that may contain the
   * transcript message closing a seeded fork's inherited prefix.
   *
   * Walks the `parentSession` ancestry chain first (handling chained forks where
   * an intermediate branch was created without running a Claude turn), and
   * falls back to bounded sibling Claude bindings only when `parentSession` is absent.
   * @param session - Seeded fork Session whose sidecar has no Claude binding yet.
   * @returns Deduplicated candidate parent Claude session UUIDs, nearest ancestor first.
   */
  async claudeInheritedForkCandidates(session: Session): Promise<readonly string[]> {
    const root = resolve(this.handoffDirectoryFor(session.header.cwd ?? '', session.id), '..')
    const parentId = session.header.parentSession
    if (parentId !== undefined && parentId !== session.id) {
      const candidates: string[] = []
      const seenSessions = new Set<string>([String(session.id)])
      const seenNative = new Set<string>()
      let cursor: string | undefined = String(parentId)
      for (let depth = 0; depth < 16 && cursor !== undefined; depth += 1) {
        if (seenSessions.has(cursor)) break
        seenSessions.add(cursor)
        const ancestor = await this.readSiblingState(root, sessionComponent(cursor as SessionId))
        if (ancestor === undefined) break
        const nativeId = ancestor.bindings.claude?.nativeSessionId
        if (isClaudeUuid(nativeId) && !seenNative.has(nativeId)) {
          seenNative.add(nativeId)
          candidates.push(nativeId)
        }
        cursor = ancestor.parentSessionId
      }
      return candidates
    }
    const anchor = firstUserMessageId(session)
    const siblings = this.prioritizeSiblings(await this.siblingStates(session), anchor)
    const unique = new Set<string>()
    for (const sibling of siblings) {
      if (anchor !== undefined && sibling.anchorUserId !== undefined && sibling.anchorUserId !== anchor) continue
      const nativeId = sibling.bindings.claude?.nativeSessionId
      if (isClaudeUuid(nativeId)) unique.add(nativeId)
    }
    return [...unique]
  }

  /**
   * List sibling handoff directories capped to `MAX_SIBLING_SCAN_DIRS`.
   * Small roots avoid extra `stat()` calls; large multi-session roots rank by
   * sidecar `mtimeMs` in bounded batches so fork lookup stays fast even with
   * hundreds of historical sessions on disk.
   */
  private async listRecentSiblingEntries(root: string, own: string): Promise<string[]> {
    let dirents
    try {
      dirents = await readdir(root, { withFileTypes: true })
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const dirs = dirents
      .filter(entry => entry.isDirectory() && entry.name !== own)
      .map(entry => entry.name)
    if (dirs.length <= MAX_SIBLING_SCAN_DIRS) return dirs.sort()
    const ranked: Array<{ readonly name: string; readonly mtimeMs: number }> = []
    for (let offset = 0; offset < dirs.length; offset += STAT_BATCH_SIZE) {
      const batch = dirs.slice(offset, offset + STAT_BATCH_SIZE)
      const stats = await Promise.all(batch.map(async name => {
        try {
          const info = await stat(join(root, name, 'state.v1.json'))
          return { name, mtimeMs: info.mtimeMs }
        } catch {
          return undefined
        }
      }))
      for (const item of stats) {
        if (item !== undefined) ranked.push(item)
      }
    }
    ranked.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    return ranked.slice(0, MAX_SIBLING_SCAN_DIRS).map(item => item.name)
  }

  /** Read validated sidecar states for up to `MAX_SIBLING_SCAN_DIRS` recent sibling sessions. */
  private async siblingStates(session: Session): Promise<FederatedSessionState[]> {
    const directory = this.handoffDirectoryFor(session.header.cwd ?? '', session.id)
    const root = resolve(directory, '..')
    const own = sessionComponent(session.id)
    const entries = await this.listRecentSiblingEntries(root, own)
    const states: FederatedSessionState[] = []
    for (const entry of entries) {
      const sibling = await this.readSiblingState(root, entry)
      if (sibling !== undefined) states.push(sibling)
    }
    return states
  }

  /** Order siblings with matching `anchorUserId` first, then newest `updatedAt` first. */
  private prioritizeSiblings(
    siblings: readonly FederatedSessionState[],
    anchor: string | undefined,
  ): FederatedSessionState[] {
    return [...siblings].sort((a, b) => {
      const aMatch = anchor !== undefined && a.anchorUserId === anchor ? 1 : 0
      const bMatch = anchor !== undefined && b.anchorUserId === anchor ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
      return b.updatedAt.localeCompare(a.updatedAt) || a.dshSessionId.localeCompare(b.dshSessionId)
    })
  }

  /** Read the bindings other Sessions of this handoff root recorded for one Harness. */
  private async siblingBindings(session: Session, harness: ExternalHarnessId): Promise<HarnessBinding[]> {
    const bindings: HarnessBinding[] = []
    for (const sibling of await this.siblingStates(session)) {
      const found = sibling.bindings[harness]
      if (found !== undefined) bindings.push(found)
    }
    return bindings
  }

  /**
   * Copy pre-fork session notes (`notes.md`) from the parent session into a
   * seeded fork, slicing out timestamped entries recorded strictly after the
   * fork cut. Uses `O_EXCL` (`wx`) so existing child notes are never clobbered.
   * @param session - Seeded fork Session.
   * @param explicitParentId - Optional parent session id already known to caller.
   * @returns `'copied'` when notes were inherited, `'kept'` if child already had notes, or `'none'`.
   */
  async inheritParentNotes(
    session: Session,
    explicitParentId?: string,
  ): Promise<'copied' | 'kept' | 'none'> {
    if (!session.header.isSeeded && explicitParentId === undefined) return 'none'
    const cwd = session.header.cwd
    if (cwd === undefined) return 'none'
    const destDir = this.handoffDirectoryFor(cwd, session.id)
    const destPath = join(destDir, 'notes.md')
    try {
      await stat(destPath)
      return 'kept'
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const root = resolve(destDir, '..')
    const ownId = String(session.id)
    const candidateIds: string[] = []
    const pushCandidate = (id: string | undefined): void => {
      if (id === undefined || id === '' || id === ownId || candidateIds.includes(id)) return
      candidateIds.push(id)
    }
    pushCandidate(explicitParentId)
    if (session.header.parentSession !== undefined) {
      pushCandidate(String(session.header.parentSession))
    }
    pushCandidate(this.resolvedParents.get(ownId))
    const cachedState = this.cache.get(ownId)
    pushCandidate(cachedState?.parentSessionId)
    if (candidateIds.length === 0) {
      const anchor = firstUserMessageId(session)
      if (anchor !== undefined) {
        const siblings = this.prioritizeSiblings(await this.siblingStates(session), anchor)
        for (const sibling of siblings) {
          if (sibling.anchorUserId === anchor) pushCandidate(sibling.dshSessionId)
        }
      }
    }
    if (candidateIds.length === 0) return 'none'
    const cutTimeMs = forkCutTimeMs(session)
    for (const parentId of candidateIds) {
      const sourcePath = join(root, sessionComponent(parentId as SessionId), 'notes.md')
      let raw: string
      try {
        raw = await readFile(sourcePath, 'utf8')
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') continue
        throw error
      }
      const sliced = sliceNotesAtTime(raw, cutTimeMs)
      if (sliced.trim() === '') return 'none'
      await mkdir(destDir, { recursive: true, mode: 0o700 })
      let handle: Awaited<ReturnType<typeof open>> | undefined
      try {
        handle = await open(destPath, 'wx', 0o600)
        await handle.writeFile(sliced, 'utf8')
        await handle.close()
        handle = undefined
        return 'copied'
      } catch (error: unknown) {
        await handle?.close().catch(() => {})
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'kept'
        throw error
      }
    }
    return 'none'
  }

  /**
   * Find the native binding a seeded fork continues when its inherited history
   * contains the parent's last projected native item and its recorded event
   * watermark. A native reply id alone cannot account for subsequent steering.
   * @param session - Seeded Session whose sidecar is still empty.
   * @param harness - External Harness the fork routes to.
   * @param nativeItemId - Newest native item id in the inherited history.
   * @returns The unique parent binding, or undefined when none or several match.
   */
  async inheritedBinding(
    session: Session,
    harness: ExternalHarnessId,
    nativeItemId: string,
  ): Promise<HarnessBinding | undefined> {
    const matches = (await this.siblingBindings(session, harness)).filter(binding =>
      (binding.lastUuid === nativeItemId || binding.promptUuid === nativeItemId)
      && binding.projectedEvents !== undefined
      && binding.projectedEvents <= Number(session.inheritedEventCount))
    return matches.length === 1 ? matches[0] : undefined
  }

  /**
   * Find the Codex thread and completed turn that close a seeded fork's
   * inherited history. When DSH records `parentSession`, check that parent's
   * rollout directly in O(1); otherwise fall back to scanning bounded sibling
   * Codex rollouts (prioritizing matching `anchorUserId`, deduplicated by path,
   * refusing conflicting turn evidence and preferring the oldest UUIDv7 thread
   * on ties).
   * @param session - Seeded Session whose sidecar is still empty.
   * @param nativeItemId - Codex native message id closing the inherited prefix.
   * @returns The parent thread and inclusive cut turn, or undefined.
   */
  async codexInheritedFork(
    session: Session,
    nativeItemId: string,
  ): Promise<{ readonly threadId: string; readonly lastTurnId: string } | undefined> {
    const parentId = session.header.parentSession
    if (parentId !== undefined && parentId !== session.id) {
      const root = resolve(this.handoffDirectoryFor(session.header.cwd ?? '', session.id), '..')
      const parentBinding = await this.readSiblingBinding(root, sessionComponent(parentId), 'codex')
      if (parentBinding?.transcriptPath !== undefined) {
        const lastTurnId = await codexTurnForNativeItem(
          parentBinding.transcriptPath, parentBinding.nativeSessionId, nativeItemId,
        )
        if (lastTurnId !== undefined) {
          return { threadId: parentBinding.nativeSessionId, lastTurnId }
        }
      }
    }
    const anchor = firstUserMessageId(session)
    const siblings = this.prioritizeSiblings(await this.siblingStates(session), anchor)
    const matches: Array<{ readonly threadId: string; readonly lastTurnId: string; readonly sessionId: string }> = []
    const seenPaths = new Set<string>()
    let scanned = 0
    for (const sibling of siblings) {
      if (anchor !== undefined && sibling.anchorUserId !== undefined && sibling.anchorUserId !== anchor) continue
      const binding = sibling.bindings.codex
      if (binding?.transcriptPath === undefined) continue
      const key = `${binding.nativeSessionId}\0${binding.transcriptPath}`
      if (seenPaths.has(key)) continue
      seenPaths.add(key)
      if (scanned >= MAX_CODEX_ROLLOUT_SCANS) break
      scanned += 1
      const lastTurnId = await codexTurnForNativeItem(binding.transcriptPath, binding.nativeSessionId, nativeItemId)
      if (lastTurnId !== undefined) matches.push({ threadId: binding.nativeSessionId, lastTurnId, sessionId: sibling.dshSessionId })
    }
    const first = matches[0]
    if (first === undefined) return undefined
    if (matches.some(match => match.lastTurnId !== first.lastTurnId)) return undefined
    const chosen = matches.reduce((oldest, match) => match.threadId < oldest.threadId ? match : oldest)
    this.resolvedParents.set(String(session.id), chosen.sessionId)
    return { threadId: chosen.threadId, lastTurnId: chosen.lastTurnId }
  }

  /**
   * Persist the binding a seeded fork continues or creates, replacing the
   * handoff its empty sidecar would otherwise require.
   * @param session - Seeded Session adopting the binding.
   * @param harness - Harness the binding belongs to.
   * @param binding - Inherited or newly forked native thread.
   * @returns The persisted state.
   */
  adoptBinding(
    session: Session,
    harness: ExternalHarnessId,
    binding: HarnessBinding,
  ): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...current,
      bindings: { ...current.bindings, [harness]: binding },
      lastRunHarness: harness,
      handoffRequired: false,
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Serialize one state transition after every earlier write for the Session. */
  async update(
    session: Session,
    mutate: (current: FederatedSessionState) => FederatedSessionState,
  ): Promise<FederatedSessionState> {
    const cwd = session.header.cwd
    if (cwd === undefined) {
      throw new Error('federated-harness: external Harness selection requires a Session workspace')
    }
    const key = String(session.id)
    const previous = this.writes.get(key) ?? Promise.resolve()
    let result!: FederatedSessionState
    const write = previous.catch(() => {}).then(async () => {
      const current = this.cache.get(key) ?? await this.readUnqueued(session)
      result = mutate(current)
      if (result.anchorUserId === undefined) {
        const anchorUserId = firstUserMessageId(session)
        if (anchorUserId !== undefined) result = { ...result, anchorUserId }
      }
      await atomicWriteJson(this.pathFor(cwd, session.id), result)
      this.cache.set(key, result)
      this.unpersisted.delete(key)
    })
    this.writes.set(key, write)
    try {
      await write
      return result
    } finally {
      if (this.writes.get(key) === write) this.writes.delete(key)
    }
  }

  private async readUnqueued(session: Session): Promise<FederatedSessionState> {
    const cached = this.cache.get(String(session.id))
    if (cached !== undefined) return cached
    const cwd = session.header.cwd
    if (cwd === undefined) return this.fresh(session)
    try {
      const raw = await readFile(this.pathFor(cwd, session.id), 'utf8')
      return parseFederatedState(JSON.parse(raw), String(session.id))
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.fresh(session)
      throw error
    }
  }

  /** Select a Harness and preserve the preceding selection for handoff metadata. */
  select(
    session: Session,
    harness: HarnessId,
    mode: HarnessMode,
    model?: string,
    effort?: string,
  ): Promise<FederatedSessionState> {
    return this.update(session, current => {
      const routeChanged = current.selected.harness !== harness
      const next: FederatedSessionState = {
        ...(routeChanged ? clearCompaction(current) : current),
        selected: {
          harness,
          mode,
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          previousHarness: current.selected.harness,
        },
        // Only a route change asks for a handoff; re-selecting the same Harness
        // keeps the product conversation continuous. Switching back to the
        // harness whose native session last served the conversation needs no
        // handoff either — its binding is still current, so the product thread
        // simply resumes. (A DSH-served turn ends that currency; the runtime
        // drops `lastRunHarness` there.) The flag stays truthful to the run
        // record: a route change FROM a never-run harness still reads as a
        // change, because what decides the actual handoff is the target's
        // binding, not this flag.
        ...(routeChanged
          ? { handoffRequired: current.lastRunHarness !== harness }
          : {}),
        updatedAt: new Date().toISOString(),
      }
      return next
    })
  }

  /**
   * End the currency of the last external leg: a DSH-served turn produced
   * conversation content that leg never saw, so a later switch back to it must
   * hand off again and must not ask that harness to author the summary.
   */
  dropLastRun(session: Session): Promise<FederatedSessionState> {
    return this.update(session, current => {
      if (current.lastRunHarness === undefined) return current
      const next: FederatedSessionState = { ...current, updatedAt: new Date().toISOString() }
      delete (next as { lastRunHarness?: unknown }).lastRunHarness
      return next
    })
  }

  /**
   * Forget a binding whose native thread no longer matches this Session log.
   *
   * An out-of-band restore or rewind moves the transcript back past the turns
   * that thread produced, so continuing it would resume a conversation DSH can
   * no longer replay. Dropping the binding makes the next external turn hand
   * off instead.
   * @param session - Session whose log was rewound.
   * @param harness - Harness whose binding no longer applies.
   * @returns The persisted state, now owing a handoff.
   */
  dropBinding(session: Session, harness: ExternalHarnessId): Promise<FederatedSessionState> {
    return this.update(session, current => {
      const bindings = { ...current.bindings }
      delete bindings[harness]
      const next: FederatedSessionState = {
        ...current,
        bindings,
        handoffRequired: true,
        updatedAt: new Date().toISOString(),
      }
      if (current.lastRunHarness === harness) delete (next as { lastRunHarness?: unknown }).lastRunHarness
      return next
    })
  }

  /** Store an allocated native thread without claiming that it has received its first prompt. */
  bindAllocated(session: Session, harness: ExternalHarnessId, value: HarnessBinding, pendingHandoff: boolean): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...current,
      bindings: { ...current.bindings, [harness]: withCommands(current.bindings[harness], value) },
      ...(pendingHandoff ? { handoffRequired: true } : {}),
      updatedAt: new Date().toISOString(),
    }))
  }

  /** Commit confirmed native input or a settled turn without consuming a later route change. */
  bind(
    session: Session,
    harness: ExternalHarnessId,
    value: HarnessBinding,
    rotated = false,
  ): Promise<FederatedSessionState> {
    return this.update(session, current => ({
      ...(rotated && current.pendingCompaction?.harness === harness ? clearCompaction(current) : current),
      selected: current.selected.harness === harness
        ? { ...current.selected, previousHarness: harness }
        : current.selected,
      bindings: { ...current.bindings, [harness]: withCommands(current.bindings[harness], value) },
      lastRunHarness: harness,
      handoffRequired: current.selected.harness !== harness,
      updatedAt: new Date().toISOString(),
    }))
  }
}
