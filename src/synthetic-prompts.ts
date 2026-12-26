/**
 * Public contracts for hidden synthetic prompts, turn prompt hooks (`before-turn`
 * user suffix and `after-turn` same-turn continuation), and the Harness-as-LLM
 * Responses API exposed via `TogetherHostApi`.
 * @module dsh-together/synthetic-prompts
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { HarnessEvent, HarnessId } from './contracts.ts'

/** Tool execution policy applied during a synthetic hidden turn. */
export type SyntheticToolPolicy =
  /** Forbid tool calls via both prompt guardrail and approval rejection. */
  | { readonly kind: 'none' }
  /** Allow only tools whose bare or wire names match the allowlist. */
  | { readonly kind: 'allowlist'; readonly tools: readonly string[] }
  /** Inherit the session's active tool permissions. */
  | { readonly kind: 'inherit' }

/** Presentation strategy for a hidden prompt's Harness output in DSH. */
export type SyntheticPromptPresentation =
  /**
   * Hide the user prompt; stream and project the Harness output normally in Chat.
   * When `markerTool` is supplied, immediately emit and settle a lightweight
   * marker tool card first, then stream all subsequent reasoning, tool calls,
   * and Markdown/UI blocks directly into the same turn.
   */
  | {
    readonly mode: 'visible'
    /** Optional lightweight marker tool card emitted before live streaming begins. */
    readonly markerTool?: {
      readonly toolName: string
      readonly arguments?: Readonly<Record<string, unknown>>
      readonly output?: string
      readonly meta?: Readonly<Record<string, unknown>>
    }
  }
  /** Hide both prompt and output from DSH Chat; deliver output solely to the caller. */
  | { readonly mode: 'silent' }
  /**
   * Fold the hidden prompt and its intermediate steps into ONE synthetic tool card,
   * optionally emitting the settled text as a visible assistant message in the same turn.
   */
  | {
    readonly mode: 'tool-card'
    /** Tool name shown on the synthetic card (plugins can register a custom toolview). */
    readonly toolName: string
    /** Structured arguments persisted on the synthetic `tool/call` row. */
    readonly arguments?: Readonly<Record<string, unknown>>
    /** Stream live assistant text deltas into `tool-call-delta` while running (default `true`). */
    readonly streamTextToArgs?: boolean
    /**
     * When `true`, emit the settled non-empty final text as an `assistant/message`
     * step immediately after the tool card settles (in the same turn), so DSH renders
     * rich Markdown / OpenUI / SVG fences directly in the visible response area.
     */
    readonly emitFinalAssistant?: boolean
    /**
     * Optional sentinel token (e.g. `"[NO_UI]"`). If the model returns this exact
     * sentinel (trimmed), the turn settles as `skipped: true` and does not emit a
     * visible assistant step.
     */
    readonly skipSentinel?: string
    /** Optional metadata builder persisted on the synthetic `tool/result` row. */
    readonly buildMeta?: (info: {
      readonly text: string
      readonly calledTools: readonly string[]
      readonly skipped: boolean
      readonly error?: string
    }) => Record<string, unknown>
  }

/** Request to inject a hidden system-authored user prompt into an active session. */
export interface SyntheticPromptOptions {
  /** Hidden user-role prompt text sent to the Harness. */
  readonly prompt: string
  /** How the Harness output should be surfaced (or suppressed) in DSH. */
  readonly presentation: SyntheticPromptPresentation
  /** Tool usage policy for this synthetic turn (defaults to `{ kind: 'inherit' }`). */
  readonly toolPolicy?: SyntheticToolPolicy
  /** Maximum wall-clock duration in milliseconds (defaults to `90_000`). */
  readonly timeoutMs?: number
  /** Optional caller abort signal. */
  readonly signal?: AbortSignal
  /** Optional streaming observer receiving raw Harness events as they arrive. */
  readonly onEvent?: (event: HarnessEvent) => void
  /** Short human-readable label for logs/diagnostics. */
  readonly summary?: string
}

/** Result returned when a hidden synthetic turn completes. */
export interface SyntheticTurnResult {
  /** Settled final assistant text produced by the synthetic turn. */
  readonly text: string
  /** Harness that executed the synthetic turn. */
  readonly harness: HarnessId
  /** Concrete model identifier when reported by the Harness. */
  readonly model?: string
  /** Number of DSH steps consumed in the active turn (always `0` for `silent`). */
  readonly stepsConsumed: number
  /** Tool names invoked during the synthetic turn, in call order. */
  readonly calledTools: readonly string[]
  /** True when the model responded with the configured `skipSentinel`. */
  readonly skipped?: boolean
  /** Token usage reported by the Harness, when available. */
  readonly usage?: TokenUsage
}

/** Context passed to `appendUserSuffix` hooks before a human turn executes. */
export interface TurnSuffixContext {
  readonly agent: Agent
  readonly session: Agent['session']
  readonly harness: HarnessId
  readonly turn: number
  readonly userText: string
  readonly signal: AbortSignal
}

/** Context passed to `afterTurn` hooks right after the main reply finishes, before `turn/end`. */
export interface AfterTurnContext {
  readonly agent: Agent
  readonly session: Agent['session']
  readonly harness: HarnessId
  readonly turn: number
  readonly lastAssistantText: string
  readonly calledTools: readonly string[]
  readonly signal: AbortSignal
}

/** Declarative turn-level prompt hook registered by companion plugins. */
export interface TurnPromptHook {
  /** Unique stable hook identifier (e.g. `'intelligent-ui:trigger'`). */
  readonly id: string
  /** Execution priority; lower runs earlier (defaults to `100`). */
  readonly order?: number
  /**
   * Optional per-turn suffix appended after the user's message before sending to
   * the model. Hidden from the visible DSH user bubble; preserves KV prefix cache.
   */
  readonly appendUserSuffix?: (context: TurnSuffixContext) => string | undefined | Promise<string | undefined>
  /**
   * Optional post-turn continuation triggered after the main Harness reply settles
   * and before `turn/end` commits. Returning `SyntheticPromptOptions` merges the
   * follow-up output into the exact same turn.
   */
  readonly afterTurn?: (context: AfterTurnContext) => SyntheticPromptOptions | undefined | Promise<SyntheticPromptOptions | undefined>
}

/** One-shot Harness-as-LLM request (stateless, isolated from user sessions). */
export interface HarnessResponseRequest {
  readonly harness: HarnessId
  /** DSH provider name (required when `harness === 'dsh'`). */
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  /** Optional system instructions for the isolated request. */
  readonly system?: string
  /** User input prompt. */
  readonly input: string
  /** Optional workspace directory; defaults to a private isolated temp folder under Together dataRoot. */
  readonly cwd?: string
  /** Optional custom tool schemas (for tool-calling Responses turns). */
  readonly tools?: readonly ToolSchema[]
  /** Tool executor required when `tools` is non-empty. */
  readonly execute?: (name: string, args: Readonly<Record<string, unknown>>) => Promise<{ result: object; isError?: boolean }>
  readonly signal?: AbortSignal
  /** Optional streaming text/reasoning callback. */
  readonly onStream?: (event: { readonly type: 'reasoning' | 'text'; readonly text: string }) => void
  /** Optional raw Harness event callback (external Harnesses). */
  readonly onEvent?: (event: HarnessEvent) => void
}

/** Result returned by `responses.create` or `HarnessResponseSession.send`. */
export interface HarnessResponseResult {
  readonly text: string
  readonly harness: HarnessId
  readonly model?: string
  readonly usage?: TokenUsage
}

/** Configuration for a warm, reusable Harness-as-LLM session (preserves KV cache). */
export interface HarnessResponseSessionConfig {
  readonly harness: HarnessId
  readonly provider?: string
  readonly model?: string
  readonly effort?: string
  readonly system?: string
  readonly cwd?: string
  readonly tools?: readonly ToolSchema[]
  readonly signal?: AbortSignal
}

/** Single request sent into an open `HarnessResponseSession`. */
export interface HarnessResponseSessionSendRequest {
  readonly input: string
  readonly images?: readonly { readonly mediaType: string; readonly data: string; readonly name?: string }[]
  readonly execute?: (name: string, args: Readonly<Record<string, unknown>>) => Promise<{ result: object; isError?: boolean }>
  readonly signal?: AbortSignal
  readonly onStream?: (event: { readonly type: 'reasoning' | 'text'; readonly text: string }) => void
  readonly onEvent?: (event: HarnessEvent) => void
}

/** Warm, reusable Harness-as-LLM session handle. */
export interface HarnessResponseSession {
  readonly harness: HarnessId
  send(request: HarnessResponseSessionSendRequest): Promise<HarnessResponseResult>
  dispose(): Promise<void>
}

/** Harness-as-LLM facade exposed on `TogetherHostApi.responses`. */
export interface TogetherResponsesApi {
  /** Execute one stateless isolated request against any available Harness + model. */
  create(request: HarnessResponseRequest): Promise<HarnessResponseResult>
  /** Open a warm isolated session that preserves native conversation history and KV cache. */
  openSession(config: HarnessResponseSessionConfig): Promise<HarnessResponseSession>
}

/**
 * Normalize a tool name for allowlist matching across native DSH names and
 * federated MCP wire names (`mcp__dsh__dt_<name>` or `dsh_<name>`).
 * @param name - Raw tool name reported by a Harness or allowlist entry.
 * @returns Normalized bare lowercase tool name.
 */
export function normalizeSyntheticToolName(name: string): string {
  let trimmed = name.trim().toLowerCase()
  const mcpPrefix = 'mcp__dsh__'
  if (trimmed.startsWith(mcpPrefix)) trimmed = trimmed.slice(mcpPrefix.length)
  if (trimmed.startsWith('dt_')) trimmed = trimmed.slice(3)
  if (trimmed.startsWith('dsh_')) trimmed = trimmed.slice(4)
  return trimmed
}

/**
 * Decide whether a tool invocation is permitted under a `SyntheticToolPolicy`.
 * @param policy - Policy attached to the synthetic prompt.
 * @param toolName - Native or wire tool name.
 * @returns True when the tool is permitted.
 */
export function isSyntheticToolAllowed(
  policy: SyntheticToolPolicy | undefined,
  toolName: string,
): boolean {
  if (!policy || policy.kind === 'inherit') return true
  if (policy.kind === 'none') return false
  const candidate = normalizeSyntheticToolName(toolName)
  return policy.tools.some(allowed => {
    const target = normalizeSyntheticToolName(allowed)
    return candidate === target || toolName.trim().toLowerCase() === allowed.trim().toLowerCase()
  })
}

/**
 * Build a concise prompt guardrail appended to the synthetic prompt when tool
 * usage is restricted (`none` or `allowlist`).
 * @param policy - Synthetic tool policy.
 * @returns Guardrail text, or empty string for `inherit`.
 */
export function syntheticToolPolicyGuardrail(policy: SyntheticToolPolicy | undefined): string {
  if (!policy || policy.kind === 'inherit') return ''
  if (policy.kind === 'none') {
    return '\n\n[System constraint: Do NOT call any tools, read files, or run commands. Reply directly with text only.]'
  }
  if (policy.tools.length === 0) {
    return '\n\n[System constraint: Do NOT call any tools. Reply directly with text only.]'
  }
  return `\n\n[System constraint: Only these tools are permitted if needed: ${policy.tools.join(', ')}. Do NOT run shell commands, edit files, or invoke any other tools.]`
}
