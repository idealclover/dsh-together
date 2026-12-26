/**
 * Harness-as-LLM Responses API (`togetherHost.responses`), enabling any plugin
 * to treat any `(harness, model)` combination as a standard stateless or warm
 * multi-turn LLM provider without polluting user chat sessions.
 * @module dsh-together/responses-api
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  createAssistantMessage,
  ReasoningEffortId,
  type RequestMessage,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { HarnessBinding, HarnessTurnImage } from './contracts.ts'
import {
  openPersistentRouterSession,
  runIsolatedTurn,
  type IsolatedUsageObserver,
} from './isolated-session.ts'
import { openOrbitMcp } from './providers/acp-mcp-http.ts'
import type { FederatedHarnessRuntime } from './runtime.ts'
import type {
  HarnessResponseRequest,
  HarnessResponseResult,
  HarnessResponseSession,
  HarnessResponseSessionConfig,
  HarnessResponseSessionSendRequest,
  TogetherResponsesApi,
} from './synthetic-prompts.ts'

function resolveCwd(dataRoot: string, cwd: string | undefined): string {
  const dir = cwd && cwd.trim() !== '' ? cwd : join(dataRoot, 'responses', randomUUID())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

async function runDshStatelessStream(
  ctx: Context,
  request: HarnessResponseRequest,
  messages: readonly RequestMessage[],
): Promise<HarnessResponseResult> {
  const llm = ctx.get('llm')
  if (!llm) throw new Error('responses.create: DSH llm service unavailable')
  const provider = request.provider?.trim()
  const model = request.model?.trim()
  if (!provider || !model) {
    throw new Error('responses.create: harness "dsh" requires both provider and model')
  }
  const signal = request.signal
  signal?.throwIfAborted()
  let text = ''
  let usage: TokenUsage | undefined
  for await (const chunk of llm.stream({
    provider,
    model,
    ...(request.effort ? { reasoningEffort: ReasoningEffortId(request.effort) } : {}),
    ...(request.system ? { system: request.system } : {}),
    messages: [...messages],
    ...(signal ? { signal } : {}),
  })) {
    signal?.throwIfAborted()
    if (chunk.type === 'text-delta') {
      text += chunk.text
      request.onStream?.({ type: 'text', text: chunk.text })
    } else if (chunk.type === 'reasoning-delta') {
      request.onStream?.({ type: 'reasoning', text: chunk.text })
    } else if (chunk.type === 'usage') {
      usage = chunk.usage
    } else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
      const msg = chunk.reason.failure.message || chunk.reason.kind
      throw new Error(`responses.create: DSH stream failed: ${msg}`)
    }
  }
  return {
    text,
    harness: 'dsh',
    model,
    ...(usage === undefined ? {} : { usage }),
  }
}

async function runExternalResponse(
  runtime: FederatedHarnessRuntime,
  dataRoot: string,
  request: HarnessResponseRequest,
  observer?: IsolatedUsageObserver,
): Promise<HarnessResponseResult> {
  if (request.harness === 'dsh') throw new Error('Internal: expected external harness')
  const adapter = runtime.provider(request.harness)
  if (!adapter) throw new Error(`responses.create: harness "${request.harness}" is unavailable`)
  const signal = request.signal ?? new AbortController().signal
  signal.throwIfAborted()
  const cwd = resolveCwd(dataRoot, request.cwd)
  const dshSessionId = SessionId(randomUUID())
  observer?.onSessionCreated?.(dshSessionId)
  const tools = request.tools ?? []
  const execute = request.execute ?? (async () => ({ isError: true, result: { error: 'No tool executor configured' } }))
  const bridge = request.harness !== 'codex' && tools.length > 0
    ? await openOrbitMcp({ tools, execute }, signal)
    : undefined
  let finalText = ''
  let streamedText = ''
  let reportedModel: string | undefined = request.model
  let reportedUsage: TokenUsage | undefined
  let usageSeq = 0
  try {
    const outcome = await adapter.runTurn({
      dshSessionId,
      cwd,
      mode: 'default',
      allowSubagents: false,
      permission: { sandbox: 'read-only', approval: 'never', network: false, autoApprove: false },
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.system ? { unifiedPrompt: request.system } : {}),
      prompt: request.input,
      ...(tools.length > 0 ? { orbit: { tools, execute, ...(bridge ? { endpoint: bridge.entry } : {}) } } : {}),
      images: [],
      currentMessages: [],
      signal,
      steering: () => {},
      interaction: { approve: async () => false, ask: async () => ({ selected: [] }) },
      emit: event => {
        request.onEvent?.(event)
        if (event.type === 'assistant-delta') {
          const type = event.channel === 'reasoning' ? 'reasoning' : 'text'
          if (type === 'text') streamedText += event.text
          request.onStream?.({ type, text: event.text })
        } else if (event.type === 'assistant') {
          const blockText = event.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('')
          if (blockText !== '') finalText = blockText
          streamedText = ''
          if (event.model) reportedModel = event.model
          if (event.usage) {
            reportedUsage = event.usage
            usageSeq += 1
            observer?.onExternalUsage?.({
              id: `${dshSessionId}:resp:${usageSeq}`,
              sessionId: dshSessionId,
              harness: request.harness,
              provider: request.provider || `federated/${request.harness}`,
              model: event.model || request.model || 'default',
              usage: event.usage,
            })
          }
        }
      },
    })
    signal.throwIfAborted()
    if (outcome.status === 'interrupted') {
      throw new Error(`responses.create: ${request.harness} interrupted`)
    }
    return {
      text: streamedText || finalText,
      harness: request.harness,
      ...(reportedModel === undefined ? {} : { model: reportedModel }),
      ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
    }
  } finally {
    try { await bridge?.close() } finally { await adapter.closeSession?.(dshSessionId) }
  }
}

async function openDshResponseSession(
  ctx: Context,
  runtime: FederatedHarnessRuntime,
  dataRoot: string,
  config: HarnessResponseSessionConfig,
  observer?: IsolatedUsageObserver,
): Promise<HarnessResponseSession> {
  const provider = config.provider?.trim()
  const model = config.model?.trim()
  if (!provider || !model) {
    throw new Error('responses.openSession: harness "dsh" requires both provider and model')
  }
  if (config.tools && config.tools.length > 0) {
    const cwd = resolveCwd(dataRoot, config.cwd)
    const handle = await openPersistentRouterSession(
      ctx,
      runtime,
      cwd,
      {
        harness: 'dsh',
        provider,
        model,
        ...(config.effort ? { effort: config.effort } : {}),
        system: config.system ?? '',
        tools: config.tools,
      },
      config.signal,
      observer,
    )
    return {
      harness: 'dsh',
      async send(req: HarnessResponseSessionSendRequest): Promise<HarnessResponseResult> {
        const signal = req.signal ?? new AbortController().signal
        const text = await handle.runTurn({
          input: req.input,
          ...(req.images ? { images: req.images } : {}),
          execute: req.execute ?? (async () => ({ isError: true, result: { error: 'No tool executor configured' } })),
          signal,
          ...(req.onStream ? { onStream: req.onStream } : {}),
        })
        return { text, harness: 'dsh', model }
      },
      dispose: () => handle.dispose(),
    }
  }

  let disposed = false
  const history: RequestMessage[] = []
  return {
    harness: 'dsh',
    async send(req: HarnessResponseSessionSendRequest): Promise<HarnessResponseResult> {
      if (disposed) throw new Error('responses.openSession: session disposed')
      const userMsg: RequestMessage = {
        role: 'user',
        content: [{ type: 'text', text: req.input }],
      }
      const result = await runDshStatelessStream(
        ctx,
        {
          harness: 'dsh',
          provider,
          model,
          ...(config.effort ? { effort: config.effort } : {}),
          ...(config.system ? { system: config.system } : {}),
          input: req.input,
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.onStream ? { onStream: req.onStream } : {}),
        },
        [...history, userMsg],
      )
      history.push(userMsg)
      history.push(createAssistantMessage({
        content: [{ type: 'text', text: result.text }],
        source: { provider, model },
      }))
      return result
    },
    async dispose(): Promise<void> {
      disposed = true
      history.length = 0
    },
  }
}

async function openExternalResponseSession(
  runtime: FederatedHarnessRuntime,
  dataRoot: string,
  config: HarnessResponseSessionConfig,
  observer?: IsolatedUsageObserver,
): Promise<HarnessResponseSession> {
  if (config.harness === 'dsh') throw new Error('Internal: expected external harness')
  const adapter = runtime.provider(config.harness)
  if (!adapter) throw new Error(`responses.openSession: harness "${config.harness}" is unavailable`)
  config.signal?.throwIfAborted()
  const cwd = resolveCwd(dataRoot, config.cwd)
  const dshSessionId = SessionId(randomUUID())
  observer?.onSessionCreated?.(dshSessionId)
  const lifetime = new AbortController()
  const tools = config.tools ?? []
  let activeExec: HarnessResponseSessionSendRequest['execute'] | undefined
  const bridge = config.harness !== 'codex' && tools.length > 0
    ? await openOrbitMcp({
      tools,
      execute: async (name, args) => {
        if (!activeExec) return { isError: true, result: { error: 'No active response request' } }
        return activeExec(name, args)
      },
    }, lifetime.signal)
    : undefined
  let binding: HarnessBinding | undefined
  let disposed = false
  let usageSeq = 0

  return {
    harness: config.harness,
    async send(req: HarnessResponseSessionSendRequest): Promise<HarnessResponseResult> {
      if (disposed) throw new Error('responses.openSession: session disposed')
      const reqSignal = req.signal ?? new AbortController().signal
      reqSignal.throwIfAborted()
      const turnSignal = AbortSignal.any([lifetime.signal, reqSignal])
      activeExec = req.execute
      let finalText = ''
      let streamedText = ''
      let reportedModel: string | undefined = config.model
      let reportedUsage: TokenUsage | undefined
      const images: HarnessTurnImage[] = (req.images ?? []).map(img => ({
        mediaType: img.mediaType,
        data: Buffer.from(img.data, 'base64'),
        ...(img.name ? { name: img.name } : {}),
      }))
      try {
        const outcome = await adapter.runTurn({
          dshSessionId,
          cwd,
          mode: 'default',
          allowSubagents: false,
          permission: { sandbox: 'read-only', approval: 'never', network: false, autoApprove: false },
          ...(config.model ? { model: config.model } : {}),
          ...(config.effort ? { effort: config.effort } : {}),
          ...(binding ? { binding } : {}),
          ...(config.system ? { unifiedPrompt: config.system } : {}),
          prompt: req.input,
          ...(tools.length > 0 ? {
            orbit: {
              tools,
              execute: (name, args) => activeExec
                ? activeExec(name, args)
                : Promise.resolve({ isError: true, result: { error: 'No tool executor configured' } }),
              ...(bridge ? { endpoint: bridge.entry } : {}),
            },
          } : {}),
          images,
          currentMessages: [],
          signal: turnSignal,
          steering: () => {},
          interaction: { approve: async () => false, ask: async () => ({ selected: [] }) },
          emit: event => {
            req.onEvent?.(event)
            if (event.type === 'assistant-delta') {
              const type = event.channel === 'reasoning' ? 'reasoning' : 'text'
              if (type === 'text') streamedText += event.text
              req.onStream?.({ type, text: event.text })
            } else if (event.type === 'assistant') {
              const blockText = event.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('')
              if (blockText !== '') finalText = blockText
              streamedText = ''
              if (event.model) reportedModel = event.model
              if (event.usage) {
                reportedUsage = event.usage
                usageSeq += 1
                observer?.onExternalUsage?.({
                  id: `${dshSessionId}:resp:${usageSeq}`,
                  sessionId: dshSessionId,
                  harness: config.harness,
                  provider: config.provider || `federated/${config.harness}`,
                  model: event.model || config.model || 'default',
                  usage: event.usage,
                })
              }
            }
          },
        })
        reqSignal.throwIfAborted()
        if (outcome.status === 'interrupted') {
          throw new Error(`responses.openSession: ${config.harness} interrupted`)
        }
        binding = outcome.binding
        return {
          text: streamedText || finalText,
          harness: config.harness,
          ...(reportedModel === undefined ? {} : { model: reportedModel }),
          ...(reportedUsage === undefined ? {} : { usage: reportedUsage }),
        }
      } finally {
        activeExec = undefined
      }
    },
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      activeExec = undefined
      lifetime.abort()
      try { await bridge?.close() } finally { await adapter.closeSession?.(dshSessionId) }
    },
  }
}

/**
 * Create the Harness-as-LLM Responses facade exposed at `togetherHost.responses`.
 */
export function createTogetherResponsesApi(
  ctx: Context,
  runtime: FederatedHarnessRuntime,
  dataRoot: string,
  observer?: IsolatedUsageObserver,
): TogetherResponsesApi {
  return Object.freeze({
    async create(request: HarnessResponseRequest): Promise<HarnessResponseResult> {
      if (request.harness === 'dsh') {
        if (request.tools && request.tools.length > 0) {
          const provider = request.provider?.trim()
          const model = request.model?.trim()
          if (!provider || !model) {
            throw new Error('responses.create: harness "dsh" requires both provider and model')
          }
          const cwd = resolveCwd(dataRoot, request.cwd)
          const text = await runIsolatedTurn(
            ctx,
            runtime,
            cwd,
            {
              harness: 'dsh',
              provider,
              model,
              ...(request.effort ? { effort: request.effort } : {}),
              system: request.system ?? '',
              input: request.input,
              tools: request.tools,
              execute: request.execute ?? (async () => ({ isError: true, result: { error: 'No tool executor configured' } })),
              signal: request.signal ?? new AbortController().signal,
              ...(request.onStream ? { onStream: request.onStream } : {}),
            },
            observer,
          )
          return { text, harness: 'dsh', model }
        }
        return runDshStatelessStream(ctx, request, [
          { role: 'user', content: [{ type: 'text', text: request.input }] },
        ])
      }
      return runExternalResponse(runtime, dataRoot, request, observer)
    },
    openSession(config: HarnessResponseSessionConfig): Promise<HarnessResponseSession> {
      if (config.harness === 'dsh') {
        return openDshResponseSession(ctx, runtime, dataRoot, config, observer)
      }
      return openExternalResponseSession(runtime, dataRoot, config, observer)
    },
  })
}
