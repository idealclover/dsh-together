import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import { assistantText } from '../../../packages/client/ui-chat/src/client/chat/turn-assistant.ts'
import { turnProcessAlwaysOpen } from '../../../packages/client/ui-chat/src/client/contract/turn-process.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { toolDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/tool.ts'
import { turnProcessDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { turnTailDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-tail.ts'
import { HARNESS_PROGRESS_NODE, harnessProgressDefinition } from '../src/client/harness-progress-node.ts'
import type { ExternalHarnessId } from '../src/harness-ids.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testSession } from './harness.ts'

function transcript(
  withTool: boolean,
  interrupted = false,
  options: { readonly harness?: ExternalHarnessId; readonly withReasoning?: boolean } = {},
) {
  const harness = options.harness ?? 'codex'
  const session = testSession('/tmp', 'progress-ui')
  session.append('turn/start', { turn: 1 })
  const projector = new DshTurnProjector(session, 1, 1, harness, harness === 'antigravity' ? 'gemini-4-neon' : 'gpt-5.6-luna')
  projector.begin([createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] })])
  projector.accept({
    type: 'assistant',
    id: 'a',
    phase: 'commentary',
    content: [
      ...(options.withReasoning ? [{ type: 'reasoning' as const, text: 'Thinking.' }] : []),
      { type: 'text', text: 'Checking.' },
    ],
  })
  if (withTool) {
    projector.accept({ type: 'tool-started', id: 't', name: 'read', arguments: {} })
    projector.accept({ type: 'tool-completed', id: 't', output: 'ok', isError: false })
  }
  if (interrupted) projector.fail(new Error('stopped'))
  else {
    projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'Answer.' }] })
    projector.finish()
  }
  session.append('turn/end', {
    turn: 1,
    reason: interrupted ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' },
  })
  return session.snapshotEvents().map(event => ({ type: 'event' as const, event }))
}

/** Synthesize a historical session entry that stored stripped progress metadata. */
function withLegacyProgress(
  entries: ReturnType<typeof transcript>,
  field: 'progress' | 'codexProgress',
) {
  let patched = false
  return entries.map(entry => {
    const event = entry.event
    if (patched || event.type !== 'assistant/message') return entry
    const { message } = event.data
    const textIndex = message.content.findIndex(block => block.type === 'text' && block.text === 'Checking.')
    if (textIndex < 0) return entry
    patched = true
    const content = message.content.filter((_, i) => i !== textIndex)
    const replay = (message.source?.replayState as Record<string, unknown> | undefined) ?? {}
    const source = {
      ...message.source,
      replayState: {
        ...replay,
        [field]: [{ id: 'a', index: textIndex, text: 'Checking.' }],
      },
    }
    return { ...entry, event: { ...event, data: { ...event.data, message: { ...message, content, source } } } }
  })
}

function assemble() {
  return new ConversationNodeAssembler({
    entries: () => [messageDefinition, assistantDefinition, toolDefinition, turnProcessDefinition, turnTailDefinition, harnessProgressDefinition],
    fallbackEntry: () => undefined,
  }, { entries: () => [chatViewDefinition] })
}

function read(assembler: ConversationNodeAssembler) {
  assembler.flush()
  const chat = assembler.snapshot('chat') as ChatSnapshot
  const nodes = chat.order.flatMap(key => {
    const node = chat.nodes.get(key) as ChatNode | undefined
    return node?.visibility === 'visible' ? [node] : []
  })
  const progress = nodes.filter(node => node.kind === HARNESS_PROGRESS_NODE)
  const assistants = nodes.filter((node): node is ChatNode<'assistant-step'> => node.kind === 'assistant-step')
  const closing = nodes.find(node => node.kind === 'turn-tail')?.data.closing
  return { chat, nodes, progress, assistants, copy: closing ? assistantText(closing.blocks) : null }
}

describe('External harness commentary in Chat', () => {
  it.each([true, false])('keeps Codex commentary as normal assistant steps controlled by DSH foldedReplies and copies only the answer (tool: %s)', withTool => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(withTool), false)
    assembler.activateTarget('chat')
    const { chat, assistants, progress, copy } = read(assembler)
    expect(progress).toHaveLength(0)
    expect(assistants).toHaveLength(2)
    expect(assistants[0]!.data.blocks).toMatchObject(
      withTool
        ? [{ kind: 'text', text: 'Checking.' }, { kind: 'tool-call', name: 'read' }]
        : [{ kind: 'text', text: 'Checking.' }],
    )
    expect(assistants[1]!.data.blocks).toMatchObject([{ kind: 'text', text: 'Answer.' }])
    expect(copy).toBe('Answer.')
    const firstProcess = chat.nodes.processSource(assistants[0]!.key).getSnapshot()!
    expect(firstProcess).toMatchObject({ turnClosed: true, hasExternalProcess: true, hasInterleavedInput: false })
    expect(assistants[0]!.anchorSeq).toBeLessThan(firstProcess.spec.answerAnchorSeq!)
    expect(turnProcessAlwaysOpen(assistants[0]!)).toBe(false)
  })

  it.each(['antigravity', 'copilot'] as const)('keeps %s commentary as ordinary text in its tool step after reasoning and before the tool call', harness => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(true, false, { harness, withReasoning: true }), false)
    assembler.activateTarget('chat')
    const { nodes, assistants, progress, copy } = read(assembler)
    expect(progress).toHaveLength(0)
    expect(assistants).toHaveLength(2)
    expect(assistants[0]!.data.blocks).toMatchObject([
      { kind: 'reasoning', text: 'Thinking.' },
      { kind: 'text', text: 'Checking.' },
      { kind: 'tool-call', name: 'read' },
    ])
    expect(copy).toBe('Answer.')
    const step1Index = nodes.indexOf(assistants[0]!)
    const toolIndex = nodes.findIndex(node => node.kind === 'tool-call')
    const answerIndex = nodes.indexOf(assistants[1]!)
    expect(step1Index).toBeGreaterThanOrEqual(0)
    expect(step1Index).toBeLessThan(toolIndex)
    expect(toolIndex).toBeLessThan(answerIndex)
  })

  it.each(['codexProgress', 'progress'] as const)('still renders historical %s records without migration', field => {
    const entries = withLegacyProgress(transcript(true), field)
    const assembler = assemble()
    assembler.replaceWindow(entries, false)
    assembler.activateTarget('chat')
    const { progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toMatchObject([{ groupTree: 'process', data: { rows: [{ text: 'Checking.' }] } }])
  })

  it('still renders historical Antigravity progress records between reasoning and tool call', () => {
    const entries = withLegacyProgress(transcript(true, false, { harness: 'antigravity', withReasoning: true }), 'progress')
    const assembler = assemble()
    assembler.replaceWindow(entries, false)
    assembler.activateTarget('chat')
    const { nodes, progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toHaveLength(1)
    const reasoningIndex = nodes.findIndex(node => node.kind === 'assistant-step')
    const progressIndex = nodes.indexOf(progress[0]!)
    const toolIndex = nodes.findIndex(node => node.kind === 'tool-call')
    expect(reasoningIndex).toBeLessThan(progressIndex)
    expect(progressIndex).toBeLessThan(toolIndex)
  })

  it('keeps an interrupted step open and readable', () => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(true, true, { harness: 'antigravity', withReasoning: true }), false)
    assembler.activateTarget('chat')
    const { assistants } = read(assembler)
    expect(assistants).toHaveLength(1)
    expect(turnProcessAlwaysOpen(assistants[0])).toBe(true)
  })
})
