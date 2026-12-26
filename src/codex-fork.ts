/** Evidence that a seeded DSH fork can continue as an independent Codex thread. */
import { open, readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { Session } from '@deepseek-ai/dsh-session'

/** Rollouts larger than this are scanned in fixed chunks instead of buffered whole. */
export const ROLLOUT_STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024
const ROLLOUT_CHUNK_BYTES = 1024 * 1024

interface CodexRolloutLine {
  readonly type?: unknown
  readonly payload?: {
    readonly type?: unknown
    readonly turn_id?: unknown
    readonly item?: { readonly id?: unknown }
  }
}

/**
 * Native Codex message that closes a seeded fork's inherited history when that
 * history ends exactly at a completed (or blocked) turn boundary.
 *
 * Final answers from OpenAI models carry `phase: 'final'`; custom/third-party
 * Responses-API models omit `item.phase` and land as `phase: 'unknown'`. Both
 * close a turn cleanly, whereas `phase: 'commentary'`, an open turn, a
 * DSH-owned answer, or trailing native tool work cannot be cut natively and
 * keep the handoff fallback.
 *
 * @param session - Seeded DSH Session whose inherited prefix is being adopted.
 * @returns The last Codex native message id, or undefined for a cut that is not exact.
 */
export function codexForkSeedItem(session: Session): string | undefined {
  if (!session.header.isSeeded) return undefined
  const count = Number(session.inheritedEventCount)
  if (!Number.isSafeInteger(count) || count <= 0) return undefined
  const events = session.snapshotEvents()
  if (count > events.length) return undefined
  // A branch that already produced its own turns after the seed cannot fork
  // from the earlier inherited Codex prefix without dropping those turns.
  for (let index = count; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'assistant/message' || type === 'tool/call') return undefined
  }
  const cut = events[count - 1]
  if (cut?.type !== 'turn/end') return undefined
  const reason = (cut.data as { readonly reason?: { readonly kind?: unknown } }).reason?.kind
  if (reason !== 'completed' && reason !== 'blocked') return undefined
  // Walk to the last native item; trailing tool work means DSH has not shown
  // the whole turn the Codex thread would copy.
  let index = count - 1
  while (index >= 0 && events[index]?.type !== 'assistant/message') {
    const type = events[index]?.type
    if (type === 'tool/call' || type === 'user/message') return undefined
    index -= 1
  }
  const answer = events[index]
  if (answer?.type !== 'assistant/message') return undefined
  const message = answer.data.message as { readonly source?: unknown } | undefined
  const source = message?.source as {
    readonly kind?: unknown
    readonly provider?: unknown
    readonly replayState?: { readonly harness?: unknown; readonly phase?: unknown; readonly nativeMessageId?: unknown }
  } | undefined
  if (source?.kind !== 'model' || source.provider !== 'federated/codex') return undefined
  const replay = source.replayState
  if (replay?.harness !== 'codex') return undefined
  if (replay.phase !== 'final' && replay.phase !== 'unknown') return undefined
  const id = replay.nativeMessageId
  if (typeof id !== 'string' || id === '' || id.startsWith('synthetic-') || id.startsWith('codex:')) return undefined
  return id
}

function parseCompletedTurnFromLine(line: string, nativeItemId: string): string | undefined {
  try {
    const row = JSON.parse(line) as CodexRolloutLine
    const payload = row.payload
    if (row.type === 'event_msg' && payload?.type === 'item_completed' && payload.item?.id === nativeItemId
      && typeof payload.turn_id === 'string' && payload.turn_id !== '') {
      return payload.turn_id
    }
  } catch {
    // Prose or a partial record is not evidence.
  }
  return undefined
}

function scanBufferForNativeItem(
  raw: Buffer,
  needle: Buffer,
  nativeItemId: string,
  state: { found: string | undefined; conflict: boolean },
): void {
  for (let hit = raw.indexOf(needle); hit !== -1;) {
    const start = raw.lastIndexOf(0x0a, hit) + 1
    const end = raw.indexOf(0x0a, hit)
    hit = end !== -1 ? raw.indexOf(needle, end + 1) : -1
    const turnId = parseCompletedTurnFromLine(raw.toString('utf8', start, end === -1 ? raw.length : end), nativeItemId)
    if (turnId === undefined) continue
    // One native item belongs to one turn. Conflicting evidence is not a boundary.
    if (state.found !== undefined && state.found !== turnId) {
      state.conflict = true
      return
    }
    state.found = turnId
  }
}

async function scanLargeRolloutForNativeItem(
  transcriptPath: string,
  needle: Buffer,
  nativeItemId: string,
): Promise<string | undefined> {
  const handle = await open(transcriptPath, 'r')
  try {
    const chunk = Buffer.allocUnsafe(ROLLOUT_CHUNK_BYTES)
    const state = { found: undefined as string | undefined, conflict: false }
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0)
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead)
      const combined = carry.length === 0 ? slice : Buffer.concat([carry, slice])
      const lastNewline = combined.lastIndexOf(0x0a)
      if (lastNewline === -1) {
        // Extremely long single line: retain only if it could still match or already contains needle.
        carry = Buffer.from(combined)
        continue
      }
      const complete = combined.subarray(0, lastNewline + 1)
      if (complete.indexOf(needle) !== -1) {
        scanBufferForNativeItem(complete, needle, nativeItemId, state)
        if (state.conflict) return undefined
      }
      carry = lastNewline + 1 < combined.length ? Buffer.from(combined.subarray(lastNewline + 1)) : Buffer.alloc(0)
    }
    if (carry.length > 0 && carry.indexOf(needle) !== -1) {
      scanBufferForNativeItem(carry, needle, nativeItemId, state)
      if (state.conflict) return undefined
    }
    return state.found
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Find the turn that completed one native item in a Codex rollout.
 *
 * `thread/fork.lastTurnId` is inclusive and copied turns keep their ids, so a
 * completed item gives the exact cut even when the parent has continued past
 * it since the DSH fork was made.
 *
 * @param transcriptPath - Absolute Codex rollout path recorded on the binding.
 * @param threadId - Native thread named by the binding; the rollout file carries its id.
 * @param nativeItemId - DSH-visible native item id.
 * @returns The completed turn id containing the item, or undefined.
 */
export async function codexTurnForNativeItem(
  transcriptPath: string,
  threadId: string,
  nativeItemId: string,
): Promise<string | undefined> {
  const name = basename(transcriptPath)
  if (!isAbsolute(transcriptPath) || nativeItemId === ''
    || !name.startsWith('rollout-') || !name.endsWith(`-${threadId}.jsonl`)) return undefined
  let size: number
  try {
    size = (await stat(transcriptPath)).size
  } catch {
    return undefined
  }
  // Rollouts can be very large; search raw bytes and parse only matching lines.
  const needle = Buffer.from(nativeItemId, 'utf8')
  if (size > ROLLOUT_STREAM_THRESHOLD_BYTES) {
    try {
      return await scanLargeRolloutForNativeItem(transcriptPath, needle, nativeItemId)
    } catch {
      return undefined
    }
  }
  let raw: Buffer
  try {
    raw = await readFile(transcriptPath)
  } catch {
    return undefined
  }
  const state = { found: undefined as string | undefined, conflict: false }
  scanBufferForNativeItem(raw, needle, nativeItemId, state)
  return state.conflict ? undefined : state.found
}
