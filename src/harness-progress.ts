/** External-harness progress belongs to the process disclosure, even when it shares a step with an answer. */
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'

/** The original position lets transcript exports restore the order of native items. */
export type HarnessProgress = { readonly id: string; readonly index: number; readonly text: string }

/** Keep the only reply visible unless the provider explicitly continues after a redirect. */
export function separateHarnessProgress(blocks: ContentBlock[], progress: HarnessProgress[], continuing = false) {
  if (progress.length > 0) {
    const positions = new Set(progress.map(row => row.index))
    const content = blocks.filter((_, index) => !positions.has(index))
    if (continuing || content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text.trim() !== ''))) {
      return { content, progress }
    }
  }
  return { content: blocks }
}

/** Read only the explicit, ordered progress annotations created by this projector. */
export function harnessProgressOf(message: Message): readonly HarnessProgress[] {
  if (message.role !== 'assistant') return []
  const provider = message.source?.provider
  if (typeof provider !== 'string' || !provider.startsWith('federated/')) return []
  const harness = provider.slice('federated/'.length)
  if (harness === '') return []
  const replay = message.source?.replayState
  if (typeof replay !== 'object' || replay === null
    || !('schema' in replay) || replay.schema !== 'dsh.federated.replay.v1'
    || !('harness' in replay) || replay.harness !== harness) return []
  const raw = 'progress' in replay && Array.isArray(replay.progress)
    ? replay.progress
    : harness === 'codex' && 'codexProgress' in replay && Array.isArray(replay.codexProgress)
      ? replay.codexProgress
      : undefined
  if (raw === undefined) return []
  const rows: HarnessProgress[] = []
  for (const row of raw) {
    if (typeof row !== 'object' || row === null || typeof row.id !== 'string' || typeof row.text !== 'string'
      || !Number.isSafeInteger(row.index) || row.index <= (rows.at(-1)?.index ?? -1)
      || row.index > message.content.length + rows.length) return []
    rows.push({ id: row.id, index: row.index, text: row.text })
  }
  return rows
}

/** Reassemble the full transcript for handoff, leaving the copyable answer untouched. */
export function transcriptContent(message: Message): readonly ContentBlock[] {
  const rows = harnessProgressOf(message)
  if (rows.length === 0) return message.content
  const blocks: ContentBlock[] = []
  let cursor = 0
  for (const row of rows) {
    while (blocks.length < row.index) blocks.push(message.content[cursor++]!)
    blocks.push({ type: 'text', text: row.text })
  }
  return blocks.concat(message.content.slice(cursor))
}
