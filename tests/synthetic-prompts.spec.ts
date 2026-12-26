import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { HarnessProvider, HarnessTurnRequest } from '../src/contracts.ts'
import { DshTurnProjector } from '../src/projector.ts'
import { createTogetherResponsesApi } from '../src/responses-api.ts'
import { FederatedHarnessRuntime } from '../src/runtime.ts'
import { SyntheticToolProjector } from '../src/synthetic-projector.ts'
import { isSyntheticToolAllowed, normalizeSyntheticToolName } from '../src/synthetic-prompts.ts'
import { testAgent, testSession } from './harness.ts'
import { testPreStep } from './tool-turn-fixture.ts'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-together-synth-'))
  roots.push(root)
  return root
}

function reopenStrictV4(session: Session): Session {
  const rows = [
    sessionFormatCatalog.encodeCurrentHeader(session.header, session.inheritedEventCount),
    ...session.snapshotEvents(),
  ]
  const restore = sessionFormatCatalog.createRestore(rows[0], { recovery: 'strict', validation: 'current' })
  for (const row of rows.slice(1)) restore.decodeRow(row)
  const artifact = restore.finish()
  return Session.fromRestore(
    SessionId(artifact.header.id),
    artifact.events,
    artifact.header,
    artifact.inheritedEventCount,
    'detached',
  )
}

async function mountRuntime(): Promise<{ ctx: Context; root: string }> {
  const root = await workspace()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin((pluginCtx) => {
    new FederatedHarnessRuntime(pluginCtx, {
      handoffRoot: join(root, 'sessions'),
      newConversationDefaults: { harness: 'dsh', mode: 'default' },
      maxHistoryMessages: 20,
      lightweightSessionReferences: true,
      remoteSettingsPath: join(root, 'settings.json'),
    })
  })
  return { ctx, root }
}

function userInput(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

async function runPreStep(
  ctx: Context,
  agent: ReturnType<typeof testAgent>,
  messages: ReturnType<typeof userInput>[],
  turn: number,
  step: number,
) {
  return testPreStep(
    ctx,
    ctx,
    'agent/pre-step',
    { agent, messages, turn, step, signal: new AbortController().signal },
    async () => ({ kind: 'enter' as const, messages }),
  )
}

function fakeCodexInfo(): HarnessProvider['info'] {
  return {
    id: 'codex',
    name: 'Fake Codex',
    transport: 'managed-cli',
    capabilities: [{ id: 'native-session-resume', availability: 'native', detail: 'test' }],
    models: [{ id: 'gpt-5.6-luna', name: 'GPT 5.6' }],
  }
}

describe('SyntheticToolPolicy helpers', () => {
  it('normalizes native and MCP wire tool names for allowlist matching', () => {
    expect(normalizeSyntheticToolName('mcp__dsh__dt_genui_validate')).toBe('genui_validate')
    expect(normalizeSyntheticToolName('mcp__dsh__dsh_skill_read')).toBe('skill_read')
    expect(normalizeSyntheticToolName('dsh_skill_read')).toBe('skill_read')
    expect(isSyntheticToolAllowed({ kind: 'none' }, 'bash')).toBe(false)
    expect(isSyntheticToolAllowed({ kind: 'inherit' }, 'bash')).toBe(true)
    expect(isSyntheticToolAllowed({ kind: 'allowlist', tools: ['dsh_skill_read', 'genui_validate'] }, 'mcp__dsh__dt_genui_validate')).toBe(true)
    expect(isSyntheticToolAllowed({ kind: 'allowlist', tools: ['dsh_skill_read'] }, 'bash')).toBe(false)
  })
})

describe('SyntheticToolProjector', () => {
  it('streams into a synthetic tool card, resets pre-tool preamble, emits final visible assistant step, and passes strict V4 restore', () => {
    const session = testSession('/tmp/synth-card', 'synth-emit-final')
    session.append('turn/start', { turn: 1 })
    const frames: AssistantStreamFrame[] = []
    let rev = 0
    const base = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna', {
      toolOnlyFinish: true,
      emitFrame: frame => frames.push(frame),
      nextRevision: () => ++rev,
    })
    const card = new SyntheticToolProjector(base, {
      mode: 'tool-card',
      toolName: 'intelligent_ui_summarize',
      arguments: { mode: 'after-turn' },
      streamTextToArgs: true,
      emitFinalAssistant: true,
    })

    card.begin()
    // Tool card must appear immediately on begin() before any model tokens arrive.
    expect(frames).toMatchObject([
      { type: 'start', turn: 1, step: 1 },
      { type: 'chunk', chunk: { type: 'tool-call-delta', name: 'intelligent_ui_summarize', argumentsDelta: '' } },
    ])
    card.accept({ type: 'assistant', id: 'pre', phase: 'commentary', content: [{ type: 'text', text: 'Let me load the skill.' }] })
    card.accept({ type: 'tool-started', id: 'skill-1', name: 'dsh_skill_read', arguments: { name: 'intelligent-ui' } })
    card.accept({ type: 'tool-completed', id: 'skill-1', output: 'loaded', isError: false })
    card.accept({ type: 'assistant-delta', id: 'fin', text: '```openui-lang\n' })
    card.accept({ type: 'assistant-delta', id: 'fin', text: 'root = Col([])\n```' })
    card.accept({
      type: 'assistant',
      id: 'fin',
      phase: 'final',
      content: [{ type: 'text', text: '```openui-lang\nroot = Col([])\n```' }],
      model: 'gpt-5.6-luna',
    })
    const summary = card.finish()
    // Late delta after settlement must be dropped cleanly.
    card.accept({ type: 'assistant-delta', id: 'late', text: 'stray' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(summary.text).toBe('```openui-lang\nroot = Col([])\n```')
    expect(summary.calledTools).toEqual(['dsh_skill_read'])
    expect(summary.skipped).toBe(false)
    expect(card.stepsConsumed()).toBe(2)

    const restored = reopenStrictV4(session)
    const events = restored.snapshotEvents()
    const stepStarts = events.filter(e => e.type === 'step/start').map(e => e.data.step)
    const stepEnds = events.filter(e => e.type === 'step/end').map(e => e.data.step)
    expect(stepStarts).toEqual([1, 2])
    expect(stepEnds).toEqual([1, 2])

    const calls = events.filter(e => e.type === 'tool/call')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.data.name).toBe('intelligent_ui_summarize')

    const assistantMsgs = events.filter(e => e.type === 'assistant/message')
    expect(assistantMsgs).toHaveLength(2)
    expect(assistantMsgs[1]!.data.message.content).toEqual([
      { type: 'text', text: '```openui-lang\nroot = Col([])\n```' },
    ])

    // Frame revisions strictly increase by 1.
    expect(frames.map(f => f.revision)).toEqual(frames.map((_, i) => i + 1))
  })

  it('respects skipSentinel and consumes only 1 step without emitting a visible assistant step', () => {
    const session = testSession('/tmp/synth-card', 'synth-skip')
    session.append('turn/start', { turn: 1 })
    const base = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna', { toolOnlyFinish: true })
    const card = new SyntheticToolProjector(base, {
      mode: 'tool-card',
      toolName: 'intelligent_ui_summarize',
      emitFinalAssistant: true,
      skipSentinel: '[NO_UI]',
    })
    card.begin()
    card.accept({ type: 'assistant', id: 'a1', phase: 'final', content: [{ type: 'text', text: '[NO_UI]' }] })
    const summary = card.finish()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(summary.skipped).toBe(true)
    expect(summary.text).toBe('')
    expect(card.stepsConsumed()).toBe(1)
    const restored = reopenStrictV4(session)
    expect(restored.snapshotEvents().filter(e => e.type === 'assistant/message')).toHaveLength(1)
  })

  it('settles failure cleanly and preserves V4 log validity', () => {
    const session = testSession('/tmp/synth-card', 'synth-fail')
    session.append('turn/start', { turn: 1 })
    const base = new DshTurnProjector(session, 1, 1, 'codex', 'gpt-5.6-luna', { toolOnlyFinish: true })
    const card = new SyntheticToolProjector(base, {
      mode: 'tool-card',
      toolName: 'intelligent_ui_summarize',
      emitFinalAssistant: true,
    })
    card.begin()
    card.fail(new Error('timeout'))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(card.stepsConsumed()).toBe(1)
    const restored = reopenStrictV4(session)
    const result = restored.snapshotEvents().find(e => e.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.data.message.isError).toBe(true)
  })
})

describe('FederatedHarnessRuntime turn hooks, dynamic prompts, sendHiddenPrompt, and responses API', () => {
  it('supports dynamic ExtensionPrompt text and appendUserSuffix without polluting DSH user rows', async () => {
    const { ctx, root } = await mountRuntime()
    const requests: HarnessTurnRequest[] = []
    ctx.federatedHarness.register({
      info: fakeCodexInfo(),
      async runTurn(request) {
        requests.push(request)
        request.emit({ type: 'assistant', id: 'a1', phase: 'final', content: [{ type: 'text', text: 'Main answer' }] })
        return { binding: { nativeSessionId: 'thread-1', cursor: 1, updatedAt: new Date().toISOString() }, status: 'completed' }
      },
    })

    let dynamicMode: 'standard' | 'brief' = 'standard'
    ctx.federatedHarness.registerExtensionPrompt({
      id: 'intelligent-ui:openui',
      label: 'Intelligent UI',
      alwaysShared: true,
      text: () => dynamicMode === 'standard' ? 'STANDARD_UI_PROMPT' : 'BRIEF_AFTER_TURN_PROMPT',
    })
    const unregisterHook = ctx.federatedHarness.registerTurnHook({
      id: 'test-suffix',
      order: 10,
      appendUserSuffix: ({ userText }) => `HIDDEN_SUFFIX_FOR:${userText}`,
    })

    const session = testSession(root, 'suffix-test')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    session.append('turn/start', { turn: 1 })
    const decision1 = await runPreStep(ctx, agent, [userInput('Explain TCP')], 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(decision1.kind).toBe('reject')

    expect(requests).toHaveLength(1)
    expect(requests[0]!.prompt).toContain('Explain TCP')
    expect(requests[0]!.prompt).toContain('HIDDEN_SUFFIX_FOR:Explain TCP')
    expect(requests[0]!.customSystemPrompt).toContain('STANDARD_UI_PROMPT')

    // DSH logged user bubble must NOT contain the hidden suffix!
    const userEvents = session.snapshotEvents().filter(e => e.type === 'user/message')
    expect(userEvents).toHaveLength(1)
    expect(JSON.stringify(userEvents[0]!.data.content)).toContain('Explain TCP')
    expect(JSON.stringify(userEvents[0]!.data.content)).not.toContain('HIDDEN_SUFFIX_FOR')

    // Switch dynamic prompt without re-registering and verify Turn 2 picks it up.
    dynamicMode = 'brief'
    unregisterHook()
    session.append('turn/start', { turn: 2 })
    await runPreStep(ctx, agent, [userInput('Next question')], 2, 1)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    expect(requests).toHaveLength(2)
    expect(requests[1]!.customSystemPrompt).toContain('BRIEF_AFTER_TURN_PROMPT')
    expect(requests[1]!.prompt).not.toContain('HIDDEN_SUFFIX_FOR')
    expect(() => reopenStrictV4(session)).not.toThrow()
  })

  it('runs afterTurn hook in the exact same turn with continuous steps, strict V4 validity, and failure isolation', async () => {
    const { ctx, root } = await mountRuntime()
    const requests: HarnessTurnRequest[] = []
    let failSecondHook = false
    let approvalOutcome: boolean | undefined

    ctx.federatedHarness.register({
      info: fakeCodexInfo(),
      async runTurn(request) {
        requests.push(request)
        if (requests.length === 1) {
          request.emit({ type: 'assistant', id: 'main-1', phase: 'final', content: [{ type: 'text', text: 'Done briefly.' }] })
          return { binding: { nativeSessionId: 'thread-after', cursor: 1, updatedAt: new Date().toISOString() }, status: 'completed' }
        }
        if (failSecondHook) {
          throw new Error('simulated hook failure')
        }
        // Verify toolPolicy blocks unauthorized tool approval!
        approvalOutcome = await request.interaction.approve({
          nativeCallId: 'blocked-call',
          toolName: 'bash',
          arguments: { cmd: 'rm -rf /' },
          signal: request.signal,
        })
        request.emit({ type: 'assistant-delta', id: 'ui-1', text: '```openui-lang\nroot = Col([])\n```' })
        request.emit({
          type: 'assistant',
          id: 'ui-1',
          phase: 'final',
          content: [{ type: 'text', text: '```openui-lang\nroot = Col([])\n```' }],
        })
        return { binding: { nativeSessionId: 'thread-after', cursor: 2, updatedAt: new Date().toISOString() }, status: 'completed' }
      },
    })

    ctx.federatedHarness.registerTurnHook({
      id: 'after-ui',
      order: 20,
      afterTurn: ({ lastAssistantText }) => ({
        prompt: `Summarize: ${lastAssistantText}`,
        presentation: {
          mode: 'tool-card',
          toolName: 'intelligent_ui_summarize',
          arguments: { mode: 'after-turn' },
          emitFinalAssistant: true,
        },
        toolPolicy: { kind: 'allowlist', tools: ['dsh_skill_read'] },
      }),
    })

    const session = testSession(root, 'after-turn-test')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    session.append('turn/start', { turn: 1 })
    const decision = await runPreStep(ctx, agent, [userInput('Build a chart')], 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(decision.kind).toBe('reject')

    // Exactly 2 native calls: main reply + 1 afterTurn (no recursion!).
    expect(requests).toHaveLength(2)
    expect(requests[1]!.prompt).toContain('Summarize: Done briefly.')
    expect(approvalOutcome).toBe(false)

    // Strict V4 session validation: step 1 (main reply), step 2 (tool card), step 3 (final UI assistant message).
    const restored = reopenStrictV4(session)
    const events = restored.snapshotEvents()
    expect(events.filter(e => e.type === 'step/start').map(e => e.data.step)).toEqual([1, 2, 3])
    expect(events.filter(e => e.type === 'step/end').map(e => e.data.step)).toEqual([1, 2, 3])
    const assistantRows = events.filter(e => e.type === 'assistant/message')
    expect(assistantRows).toHaveLength(3)
    expect(JSON.stringify(assistantRows[2]!.data.message.content)).toContain('openui-lang')

    // Now verify failure isolation: if afterTurn throws, the main turn still succeeds & stays V4-valid!
    failSecondHook = true
    requests.length = 0
    session.append('turn/start', { turn: 2 })
    const decision2 = await runPreStep(ctx, agent, [userInput('Second turn')], 2, 1)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    expect(decision2.kind).toBe('reject')
    expect(() => reopenStrictV4(session)).not.toThrow()
  })

  it('appends hidden federated-synthetic suffix for native DSH turns without mutating human user message', async () => {
    const { ctx, root } = await mountRuntime()
    ctx.federatedHarness.registerTurnHook({
      id: 'dsh-suffix',
      order: 5,
      appendUserSuffix: ({ harness, userText }) => `${harness.toUpperCase()}_HIDDEN:${userText}`,
    })

    const session = testSession(root, 'native-dsh-suffix')
    const agent = testAgent(ctx, session)
    const raw = userInput('Native question')
    session.append('turn/start', { turn: 1 })
    const decision = await runPreStep(ctx, agent, [raw], 1, 1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    expect(decision.kind).toBe('enter')
    if (decision.kind === 'enter') {
      expect(decision.messages).toHaveLength(2)
      expect(decision.messages[0]!.source.kind).toBe('user')
      expect(JSON.stringify(decision.messages[0]!.content)).not.toContain('DSH_HIDDEN')
      expect(decision.messages[1]!.source.kind).toBe('federated-synthetic')
      expect(JSON.stringify(decision.messages[1]!.content)).toContain('DSH_HIDDEN:Native question')
    }
  })

  it('supports sendHiddenPrompt in visible and silent modes without logging user bubbles', async () => {
    const { ctx, root } = await mountRuntime()
    ctx.federatedHarness.register({
      info: fakeCodexInfo(),
      async runTurn(request) {
        request.emit({ type: 'assistant', id: 's1', phase: 'final', content: [{ type: 'text', text: `Reply:${request.prompt.slice(0, 12)}` }] })
        return { binding: { nativeSessionId: 'thread-hidden', cursor: 1, updatedAt: new Date().toISOString() }, status: 'completed' }
      },
    })

    const session = testSession(root, 'hidden-prompt-test')
    const agent = testAgent(ctx, session)
    await ctx.federatedHarness.select(agent, 'codex', 'default')

    // Hook agent.followup to drive preStep sequentially like AgentLoop does.
    let turnNum = 0
    let turnChain = Promise.resolve()
    vi.spyOn(agent, 'followup').mockImplementation((msg) => {
      turnChain = turnChain.then(async () => {
        turnNum += 1
        const currentTurn = turnNum
        session.append('turn/start', { turn: currentTurn })
        await runPreStep(ctx, agent, [msg], currentTurn, 1)
        session.append('turn/end', { turn: currentTurn, reason: { kind: 'completed' } })
      })
    })

    const silentResult = await ctx.federatedHarness.sendHiddenPrompt(agent, {
      prompt: 'SILENT_CHECK',
      presentation: { mode: 'silent' },
      toolPolicy: { kind: 'none' },
    })
    await turnChain
    expect(silentResult.text).toBe('Reply:SILENT_CHECK')
    expect(silentResult.stepsConsumed).toBe(0)
    expect(session.snapshotEvents().filter(e => e.type === 'assistant/message')).toHaveLength(0)
    expect(session.snapshotEvents().filter(e => e.type === 'user/message')).toHaveLength(0)

    const visibleResult = await ctx.federatedHarness.sendHiddenPrompt(agent, {
      prompt: 'VISIBLE_TASK',
      presentation: { mode: 'visible' },
      toolPolicy: { kind: 'none' },
    })
    await turnChain
    expect(visibleResult.text).toBe('Reply:VISIBLE_TASK')
    expect(visibleResult.stepsConsumed).toBe(1)
    expect(session.snapshotEvents().filter(e => e.type === 'user/message')).toHaveLength(0)
    expect(session.snapshotEvents().filter(e => e.type === 'assistant/message')).toHaveLength(1)

    const markerResult = await ctx.federatedHarness.sendHiddenPrompt(agent, {
      prompt: 'MARKER_TASK1',
      presentation: {
        mode: 'visible',
        markerTool: {
          toolName: 'intelligent_ui_summarize',
          arguments: { mode: 'after-turn' },
          output: 'Triggered.',
          meta: { marker: true, harness: 'codex' },
        },
      },
      toolPolicy: { kind: 'allowlist', tools: ['dsh_skill_read'] },
    })
    await turnChain
    expect(markerResult.text).toBe('Reply:MARKER_TASK1')
    expect(markerResult.stepsConsumed).toBe(2)
    const calls = session.snapshotEvents().filter(e => e.type === 'tool/call')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.data.name).toBe('intelligent_ui_summarize')
    const results = session.snapshotEvents().filter(e => e.type === 'tool/result')
    expect(results).toHaveLength(1)
    expect(results[0]!.data.meta).toMatchObject({ marker: true, harness: 'codex' })
    expect(session.snapshotEvents().filter(e => e.type === 'user/message')).toHaveLength(0)
    expect(() => reopenStrictV4(session)).not.toThrow()
  })

  it('supports Harness-as-LLM responses.create and responses.openSession preserving binding across turns', async () => {
    const { ctx, root } = await mountRuntime()
    const seenBindings: Array<string | undefined> = []
    let counter = 0
    ctx.federatedHarness.register({
      info: fakeCodexInfo(),
      async runTurn(request) {
        counter += 1
        seenBindings.push(request.binding?.nativeSessionId)
        request.emit({ type: 'assistant-delta', id: `r-${counter}`, text: `echo:${request.prompt}` })
        request.emit({
          type: 'assistant',
          id: `r-${counter}`,
          phase: 'final',
          content: [{ type: 'text', text: `echo:${request.prompt}` }],
          model: 'gpt-5.6-luna',
        })
        return {
          binding: { nativeSessionId: request.binding?.nativeSessionId ?? `native-${counter}`, cursor: counter, updatedAt: new Date().toISOString() },
          status: 'completed',
        }
      },
    })

    const responses = createTogetherResponsesApi(ctx, ctx.federatedHarness, root)
    const chunks: string[] = []
    const oneShot = await responses.create({
      harness: 'codex',
      model: 'gpt-5.6-luna',
      input: 'hello',
      onStream: ev => { if (ev.type === 'text') chunks.push(ev.text) },
    })
    expect(oneShot.text).toBe('echo:hello')
    expect(chunks).toEqual(['echo:hello'])

    const warm = await responses.openSession({ harness: 'codex', model: 'gpt-5.6-luna' })
    const r1 = await warm.send({ input: 'turn-1' })
    const r2 = await warm.send({ input: 'turn-2' })
    await warm.dispose()

    expect(r1.text).toBe('echo:turn-1')
    expect(r2.text).toBe('echo:turn-2')
    expect(seenBindings).toEqual([undefined, undefined, 'native-2'])
  })
})
