// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ConversationNodeAssembler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import { assistantText } from '../../../packages/client/ui-chat/src/client/chat/turn-assistant.ts'
import { turnProcessAlwaysOpen } from '../../../packages/client/ui-chat/src/client/contract/turn-process.ts'
import { assistantDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/assistant.ts'
import { chatViewDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts'
import { messageDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/message.ts'
import { toolDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/tool.ts'
import { processEvidenceDefinition, turnProcessDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-process.ts'
import { turnTailDefinition } from '../../../packages/client/ui-chat/src/client/conversation-nodes/turn-tail.ts'
import { HARNESS_PROGRESS_NODE, harnessProgressDefinition, steeredProgressHead } from '../src/client/harness-progress-node.ts'
import { HarnessProgressRows } from '../src/client/HarnessProgressRows.tsx'
import { zh, type FederatedHarnessKey } from '../src/client/locales.ts'
import type { ExternalHarnessId } from '../src/harness-ids.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { testSession } from './harness.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  DisclosureRow: ({ open, title, onToggle }: { open: boolean; title: string; onToggle: () => void }) =>
    createElement('button', { 'aria-expanded': open, onClick: onToggle }, title),
  IconClockOutlineRegular: () => null,
  MarkdownText: ({ text }: { text: string }) => createElement('span', null, text),
}))

function transcript(
  withTool: boolean,
  interrupted = false,
  options: { readonly harness?: ExternalHarnessId; readonly withReasoning?: boolean; readonly steer?: boolean } = {},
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
  if (options.steer) {
    projector.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Also check this.' }] }))
    projector.accept({ type: 'assistant', id: 'steered', phase: 'commentary', content: [{ type: 'text', text: 'Rechecking.' }] })
    projector.accept({ type: 'tool-started', id: 't2', name: 'read', arguments: {} })
    projector.accept({ type: 'tool-completed', id: 't2', output: 'ok', isError: false })
  }
  if (interrupted) projector.fail(new Error('stopped'))
  else {
    projector.accept({ type: 'assistant', id: 'b', phase: 'final', content: [{ type: 'text', text: 'Answer.' }] })
    projector.finish()
  }
  session.append('turn/end', {
    turn: 1,
    reason: interrupted ? { kind: 'aborted', reason: { kind: 'user' } } : options.steer ? { kind: 'blocked' } : { kind: 'completed' },
  })
  return session.snapshotEvents().map(event => ({ type: 'event' as const, event }))
}

function assemble() {
  return new ConversationNodeAssembler({
    entries: () => [messageDefinition, assistantDefinition, toolDefinition, processEvidenceDefinition, turnProcessDefinition, turnTailDefinition, harnessProgressDefinition],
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
  const closing = nodes.find(node => node.kind === 'turn-tail')?.data.closing
  return { chat, nodes, progress, copy: closing ? assistantText(closing.blocks) : null }
}

describe('External harness commentary in Chat', () => {
  it('opens and closes only the progress rows of the selected steered conversation', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    const renderTurn = (id: string) => {
      const assembler = assemble()
      assembler.replaceWindow(transcript(true, false, { steer: true }), false)
      assembler.activateTarget('chat')
      const { chat, progress } = read(assembler)
      const row = (index: number) => createElement(HarnessProgressRows, {
        node: progress[index]!,
        useChat: (select: (value: ChatSnapshot) => unknown) => select(chat),
        turnProcess: { foldable: true },
        t: (key: FederatedHarnessKey) => zh[key],
      } as unknown as Parameters<typeof HarnessProgressRows>[0])
      return createElement('div', { key: id }, row(0), 'Also check this.', row(1))
    }
    try {
      await act(async () => { root.render([renderTurn('a'), renderTurn('b')]) })
      const controls = host.querySelectorAll('button')
      expect(controls).toHaveLength(2)
      expect(host.textContent).not.toContain('Checking.')
      expect(host.textContent).not.toContain('Rechecking.')
      await act(async () => { controls[0]!.click() })
      expect(host.children[0]?.textContent).toContain('Checking.Also check this.Rechecking.')
      expect(host.children[1]?.textContent).not.toContain('Rechecking.')
      expect(controls[1]!.getAttribute('aria-expanded')).toBe('false')
      await act(async () => { controls[0]!.click() })
      expect(host.children[0]?.textContent).toContain('Also check this.')
      expect(host.textContent).not.toContain('Checking.')
    } finally {
      await act(async () => { root.unmount() })
      vi.unstubAllGlobals()
    }
  })

  it('shares one disclosure across a finished steered turn while keeping the inserted input in place', () => {
    const entries = transcript(true, false, { steer: true })
    const assembler = assemble()
    assembler.replaceWindow(entries.slice(0, -1), false)
    assembler.activateTarget('chat')
    const active = read(assembler)
    expect(active.progress).toHaveLength(2)
    for (const row of active.progress) expect(steeredProgressHead(active.chat, row.key)).toBeUndefined()
    assembler.append(entries.at(-1)!)
    const { chat, nodes, progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    const first = progress[0]!
    const last = progress[1]!
    const input = nodes.findIndex(node => node.kind === 'user' && nodes.indexOf(node) > nodes.indexOf(first))
    expect(input).toBeGreaterThan(nodes.indexOf(first))
    expect(input).toBeLessThan(nodes.indexOf(last))
    expect(chat.nodes.processSource(first.key).getSnapshot()?.hasInterleavedInput).toBe(true)
    expect(steeredProgressHead(chat, first.key)).toBe(first.data.rows)
    expect(steeredProgressHead(chat, last.key)).toBe(first.data.rows)
    const stopped = assemble()
    stopped.replaceWindow(transcript(true, true, { steer: true }), false)
    stopped.activateTarget('chat')
    const aborted = read(stopped)
    for (const row of aborted.progress) expect(steeredProgressHead(aborted.chat, row.key)).toBeUndefined()
  })

  it('leaves an older reply with a step-level phase and no progress metadata unchanged', () => {
    const entries = transcript(false)
    const legacy = entries.map(entry => {
      const event = entry.event
      if (event.type !== 'assistant/message') return entry
      const { message } = event.data
      const source = { ...message.source, replayState: {
        schema: 'dsh.federated.replay.v1', harness: 'codex', nativeMessageId: 'legacy', phase: 'commentary',
      } }
      return { ...entry, event: { ...event, data: { ...event.data, message: { ...message, source } } } }
    })
    const assembler = assemble()
    assembler.replaceWindow(legacy, false)
    assembler.activateTarget('chat')
    const { progress, copy } = read(assembler)
    expect(progress).toHaveLength(0)
    expect(copy).toBe('Answer.')
  })

  it('continues rendering legacy codexProgress records without migration', () => {
    const entries = transcript(true)
    const legacy = entries.map(entry => {
      const event = entry.event
      if (event.type !== 'assistant/message') return entry
      const { message } = event.data
      const replay = message.source?.replayState as Record<string, unknown> | undefined
      if (replay === undefined || !('progress' in replay)) return entry
      const { progress: rows, ...rest } = replay
      const source = { ...message.source, replayState: { ...rest, codexProgress: rows } }
      return { ...entry, event: { ...event, data: { ...event.data, message: { ...message, source } } } }
    })
    const assembler = assemble()
    assembler.replaceWindow(legacy, false)
    assembler.activateTarget('chat')
    const { progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toMatchObject([{ groupTree: 'process', data: { rows: [{ text: 'Checking.' }] } }])
  })

  it.each([true, false])('folds Codex progress independently of the reply preference and copies only the answer (tool: %s)', withTool => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(withTool), false)
    assembler.activateTarget('chat')
    const { chat, nodes, progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toMatchObject([{ groupTree: 'process', data: { rows: [{ text: 'Checking.' }] } }])
    const row = progress[0]!
    const process = chat.nodes.processSource(row.key).getSnapshot()!
    expect(process).toMatchObject({ turnClosed: true, hasExternalProcess: true, hasInterleavedInput: false })
    if ('hasNonReplyProcess' in process) {
      expect((process as { readonly hasNonReplyProcess?: boolean }).hasNonReplyProcess).toBe(true)
    }
    expect(row.anchorSeq).toBeGreaterThanOrEqual(process.spec.processStartSeq)
    expect(row.anchorSeq).toBeLessThan(process.spec.answerAnchorSeq!)
    const processIndex = nodes.findIndex(node => node.kind === 'turn-process')
    expect(processIndex).toBeGreaterThanOrEqual(0)
    expect(processIndex).toBeLessThan(nodes.indexOf(row))
    if (withTool) expect(nodes.indexOf(row)).toBeLessThan(nodes.findIndex(node => node.kind === 'tool-call'))
    expect(turnProcessAlwaysOpen(row)).toBe(false)
  })

  it.each(['antigravity', 'copilot'] as const)('folds %s commentary inside work steps after reasoning and before the tool call', harness => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(true, false, { harness, withReasoning: true }), false)
    assembler.activateTarget('chat')
    const { chat, nodes, progress, copy } = read(assembler)
    expect(copy).toBe('Answer.')
    expect(progress).toMatchObject([{ groupTree: 'process', data: { rows: [{ text: 'Checking.' }] } }])
    const row = progress[0]!
    const process = chat.nodes.processSource(row.key).getSnapshot()!
    expect(process).toMatchObject({ turnClosed: true, hasExternalProcess: true, hasInterleavedInput: false })
    if ('hasNonReplyProcess' in process) {
      expect((process as { readonly hasNonReplyProcess?: boolean }).hasNonReplyProcess).toBe(true)
    }
    expect(row.anchorSeq).toBeGreaterThanOrEqual(process.spec.processStartSeq)
    expect(row.anchorSeq).toBeLessThan(process.spec.answerAnchorSeq!)
    const processIndex = nodes.findIndex(node => node.kind === 'turn-process')
    const reasoningIndex = nodes.findIndex(node => node.kind === 'assistant-step')
    const progressIndex = nodes.indexOf(row)
    const toolIndex = nodes.findIndex(node => node.kind === 'tool-call')
    const answerIndex = nodes.findLastIndex(node => node.kind === 'assistant-step')
    expect(processIndex).toBeGreaterThanOrEqual(0)
    expect(processIndex).toBeLessThan(reasoningIndex)
    expect(reasoningIndex).toBeLessThan(progressIndex)
    expect(progressIndex).toBeLessThan(toolIndex)
    expect(toolIndex).toBeLessThan(answerIndex)
    expect(turnProcessAlwaysOpen(row)).toBe(false)
  })

  it('streams Antigravity reasoning and commentary, then settles reasoning -> progress -> tool in order', () => {
    const entries = transcript(true, false, { harness: 'antigravity', withReasoning: true })
    const first = entries.findIndex(entry => entry.event.type === 'assistant/message')
    const firstSeq = entries[first]!.event.seq
    const assembler = assemble()
    assembler.replaceWindow(entries.slice(0, first), false)
    assembler.activateTarget('chat')
    assembler.append({
      type: 'transient',
      event: { type: 'assistant/live-chunk', seq: firstSeq - 0.6, time: 1,
        data: { turn: 1, step: 1, attemptId: 'live' as never, chunk: { type: 'reasoning-delta', index: 0, text: 'Thinking.' } } },
    })
    assembler.append({
      type: 'transient',
      event: { type: 'assistant/live-chunk', seq: firstSeq - 0.5, time: 2,
        data: { turn: 1, step: 1, attemptId: 'live' as never, chunk: { type: 'text-delta', index: 1, text: 'Checking.' } } },
    })
    const live = read(assembler)
    expect(live.progress).toHaveLength(0)
    expect(live.nodes.find(node => node.kind === 'assistant-step')?.data.blocks).toMatchObject([
      { kind: 'reasoning', text: 'Thinking.' },
      { kind: 'text', text: 'Checking.' },
    ])
    for (const event of entries.slice(first)) assembler.append(event)
    const { nodes, progress, copy } = read(assembler)
    expect(progress).toHaveLength(1)
    expect(copy).toBe('Answer.')
    const reasoningIndex = nodes.findIndex(node => node.kind === 'assistant-step')
    const progressIndex = nodes.indexOf(progress[0]!)
    const toolIndex = nodes.findIndex(node => node.kind === 'tool-call')
    expect(reasoningIndex).toBeLessThan(progressIndex)
    expect(progressIndex).toBeLessThan(toolIndex)
  })

  it.each([
    ['codex', false],
    ['antigravity', true],
  ] as const)('keeps the progress of an interrupted %s tool step open', (harness, withReasoning) => {
    const assembler = assemble()
    assembler.replaceWindow(transcript(true, true, { harness, withReasoning }), false)
    assembler.activateTarget('chat')
    const { progress } = read(assembler)
    expect(progress).toHaveLength(1)
    expect(turnProcessAlwaysOpen(progress[0])).toBe(true)
  })

  it('streams the original text, then settles it once before the final answer', () => {
    const entries = transcript(false)
    const first = entries.findIndex(entry => entry.event.type === 'assistant/message')
    const assembler = assemble()
    assembler.replaceWindow(entries.slice(0, first), false)
    assembler.activateTarget('chat')
    assembler.append({
      type: 'transient',
      event: { type: 'assistant/live-chunk', seq: entries[first]!.event.seq - 0.5, time: 1,
        data: { turn: 1, step: 1, attemptId: 'live' as never, chunk: { type: 'text-delta', index: 0, text: 'Checking.' } } },
    })
    const live = read(assembler)
    expect(live.progress).toHaveLength(0)
    expect(live.nodes.find(node => node.kind === 'assistant-step')?.data.blocks).toMatchObject([{ text: 'Checking.' }])
    for (const event of entries.slice(first)) assembler.append(event)
    const { nodes, progress, copy } = read(assembler)
    expect(progress).toHaveLength(1)
    expect(copy).toBe('Answer.')
    expect(nodes.indexOf(progress[0]!)).toBeLessThan(nodes.findIndex(node => node.kind === 'assistant-step'))
  })
})
