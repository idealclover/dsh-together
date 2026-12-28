/** Render settled external-harness commentary inside the host's own turn disclosure. */
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { harnessProgressOf, type HarnessProgress } from '../harness-progress.ts'

export const HARNESS_PROGRESS_NODE = 'federated-harness-progress'

/**
 * Chat keeps turns with interleaved human input open. Share one disclosure
 * among their progress rows, leaving each row at its original position.
 * The first row's identity is scoped to the loaded conversation and turn.
 */
export function steeredProgressHead(chat: ChatSnapshot, key: string): readonly HarnessProgress[] | undefined {
  const process = chat.nodes.processSource(key).getSnapshot()
  if (!process?.turnClosed || !process.hasInterleavedInput || process.spec.answerAnchorSeq === null) return
  const location = chat.nodes.get(key)?.location
  if (location?.kind !== 'step') return
  const reason = location.turn.end?.data.reason.kind
  if (reason !== 'completed' && reason !== 'blocked') return
  return chat.nodes.turnDataSource(process.turn, HARNESS_PROGRESS_NODE).getSnapshot()[0]?.rows
}

interface ProgressState {
  readonly anchorSeq: number
  readonly rows: readonly HarnessProgress[]
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [HARNESS_PROGRESS_NODE]: { readonly rows: readonly HarnessProgress[] }
  }
}

/** Live chunks use the normal assistant renderer until their message replaces them. */
export const harnessProgressDefinition: ConversationNodeDefinition<ProgressState | null> = {
  kind: HARNESS_PROGRESS_NODE,
  target: 'chat',
  match: event => event.type === 'assistant/message' && event.surfaceOp === 'append'
    && typeof event.data.message.source?.provider === 'string'
    && event.data.message.source.provider.startsWith('federated/')
    ? { id: String(event.seq), role: 'start' } : null,
  start: (_, { event }, reader) => {
    if (event.type !== 'assistant/message') return null
    const rows = harnessProgressOf(event.data.message).filter(row => row.text.trim() !== '')
    if (rows.length === 0) return null
    // A streamed reply keeps its first visible chunk's position after settlement.
    // On replay, the first visible event is the message or its following tool/call.
    const live = reader.previous('assistant-step')?.matches.find(({ event: candidate }) => {
      if (candidate.type !== 'assistant/live-chunk' || candidate.data.turn !== event.data.turn
        || candidate.data.step !== event.data.step) return false
      const chunk = candidate.data.chunk
      return (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.trim() !== ''
    })
    const content = event.data.message.content
    const callOnly = content.every(block => block.type === 'tool-call')
    const hasReplyContent = content.some(block =>
      block.type !== 'reasoning' && block.type !== 'tool-call'
      && (block.type !== 'text' || block.text.trim() !== ''))
    const hasReasoning = content.some(block => block.type === 'reasoning' && block.text.trim() !== '')
    const firstVisible = live?.event.seq ?? event.seq + (callOnly ? 1 : 0)
    // When reasoning preceded commentary in a tool-call step (e.g. Antigravity),
    // place progress between the reasoning block and its following tool/call.
    // Otherwise DSH anchors its disclosure 0.1 before the first visible event.
    const afterReasoning = !hasReplyContent && hasReasoning && rows[0]!.index > 0
    return { rows, anchorSeq: firstVisible + (afterReasoning ? 0.05 : -0.05) }
  },
  update: ({ state }) => state,
  buildViewNode: ({ key, id, start, state }) => {
    if (start?.location.kind !== 'step' || state == null) return null
    // `groupTree: 'process'` is consumed by DSH >=0.3.0-rc.4 to fold progress
    // rows under the Turn process disclosure; older ui-chat type declarations
    // omit the field while safely ignoring it at runtime.
    const node: ChatNode<typeof HARNESS_PROGRESS_NODE> & { readonly groupTree?: 'process' } = {
      key, id, target: 'chat', kind: HARNESS_PROGRESS_NODE,
      anchorSeq: state.anchorSeq,
      location: start.location, groupTree: 'process', visibility: 'visible',
      data: { rows: state.rows },
    }
    return node
  },
}
