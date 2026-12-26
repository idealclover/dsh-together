/**
 * Generalized projector for hidden synthetic prompts (`tool-card` mode).
 *
 * Folds an entire hidden Harness run (including any intermediate tool calls)
 * into ONE synthetic DSH tool-call step, streaming text deltas into the card
 * while running, and optionally emitting a clean final `assistant/message`
 * step immediately afterward (in the exact same turn) so rich Markdown / OpenUI /
 * SVG output renders directly in the visible chat response area.
 *
 * V4 Session invariants:
 * - Never writes session rows directly; delegates 100% to `DshTurnProjector`.
 * - Drops late deltas after settlement so no trailing step can open.
 * - Reports exact `stepsConsumed()` directly from `DshTurnProjector`.
 * @module dsh-together/synthetic-projector
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { HarnessEvent } from './contracts.ts'
import type { DshTurnProjector } from './projector.ts'
import type { SyntheticPromptPresentation } from './synthetic-prompts.ts'

export type SyntheticToolCardPresentation = Extract<SyntheticPromptPresentation, { readonly mode: 'tool-card' }>

export interface SyntheticProjectorSummary {
  readonly text: string
  readonly calledTools: readonly string[]
  readonly skipped: boolean
  readonly model?: string
  readonly usage?: TokenUsage
}

/**
 * Event translator that projects one hidden synthetic turn into a single
 * synthetic tool card (plus an optional final visible assistant step).
 */
export class SyntheticToolProjector {
  private readonly nativeId: string
  private readonly streamTextToArgs: boolean
  private settled = false
  private currentStepText = ''
  private lastNonEmptyText = ''
  private finalModel: string | undefined
  private finalUsage: TokenUsage | undefined
  private readonly calledTools: string[] = []
  private skipped = false

  constructor(
    private readonly projector: DshTurnProjector | undefined,
    private readonly presentation: SyntheticToolCardPresentation,
  ) {
    this.nativeId = `synthetic-${presentation.toolName}-${crypto.randomUUID()}`
    this.streamTextToArgs = presentation.streamTextToArgs !== false
  }

  /** Open the synthetic tool card step and immediately show the preparing card (no user rows logged). */
  begin(): void {
    this.projector?.begin([])
    this.projector?.beginToolPreparation(this.nativeId, this.presentation.toolName)
  }

  /**
   * Consume one product event from the hidden Harness run.
   * Intermediate product tool calls are suppressed from the DSH transcript so
   * the user only sees the single synthetic tool card; any pre-tool assistant
   * narration is reset when a tool runs so it does not pollute the final output.
   */
  accept(event: HarnessEvent): void {
    if (this.settled) return
    switch (event.type) {
      case 'assistant-delta':
        if (event.channel === 'reasoning' || event.text.length === 0) return
        if (this.streamTextToArgs) {
          this.projector?.accept({
            type: 'tool-args-delta',
            id: this.nativeId,
            name: this.presentation.toolName,
            delta: event.text,
          })
        }
        return
      case 'assistant': {
        let chunk = ''
        for (const block of event.content) {
          if (block.type === 'text') chunk += block.text
        }
        if (chunk.length > 0) {
          this.currentStepText += chunk
          if (this.currentStepText.trim() !== '') {
            this.lastNonEmptyText = this.currentStepText
          }
        }
        if (event.model !== undefined) this.finalModel = event.model
        if (event.usage !== undefined) this.finalUsage = event.usage
        return
      }
      case 'tool-started':
        this.calledTools.push(event.name)
        // Reset pre-tool preamble so final assistant output only reflects post-tool synthesis.
        this.currentStepText = ''
        return
      default:
        return
    }
  }

  /**
   * Settle the synthetic tool card and, when `emitFinalAssistant` is enabled
   * and non-empty non-skipped text was produced, emit ONE clean assistant step
   * in the same turn so DSH renders the final reply visibly below the card.
   */
  finish(): SyntheticProjectorSummary {
    const resolvedText = (this.currentStepText.trim() !== '' ? this.currentStepText : this.lastNonEmptyText).trim()
    const sentinel = this.presentation.skipSentinel?.trim()
    this.skipped = sentinel !== undefined && sentinel.length > 0
      && (resolvedText === sentinel || resolvedText.startsWith(`${sentinel}\n`) || resolvedText.startsWith(`${sentinel} `))
    const finalText = this.skipped ? '' : resolvedText

    const cardOutput = this.skipped
      ? 'Skipped: no follow-up output required.'
      : finalText === ''
        ? 'Completed with empty output.'
        : this.presentation.emitFinalAssistant === true
          ? `Completed (${finalText.length} chars).`
          : finalText

    this.settle({
      output: cardOutput,
      isError: false,
      text: finalText,
    })

    // DshTurnProjector closes the tool step right when `tool-completed` settles,
    // advancing `step` by 1. Emitting one `assistant` event now cleanly opens the
    // next step in the same turn and closes it in `projector.finish()`.
    if (this.presentation.emitFinalAssistant === true && !this.skipped && finalText !== '') {
      this.projector?.accept({
        type: 'assistant',
        id: `${this.nativeId}-final`,
        phase: 'final',
        content: [{ type: 'text', text: finalText }],
        ...(this.finalModel === undefined ? {} : { model: this.finalModel }),
        ...(this.finalUsage === undefined ? {} : { usage: this.finalUsage }),
      })
    }

    this.projector?.finish()
    return this.summary(finalText)
  }

  /** Settle the synthetic tool card with an error without corrupting the turn. */
  fail(error: unknown): SyntheticProjectorSummary {
    const message = error instanceof Error ? error.message : String(error)
    this.settle({
      output: `Synthetic turn failed: ${message}`,
      isError: true,
      text: '',
      error: message,
    })
    this.projector?.fail(error)
    return this.summary('')
  }

  /** DSH call id for approval correlation during the synthetic turn. */
  callIdFor(nativeId: string): string | undefined {
    const id = this.projector?.callIdFor(nativeId)
    return id === undefined ? undefined : String(id)
  }

  /** Exact number of DSH steps consumed by this synthetic projection. */
  stepsConsumed(): number {
    return this.projector?.stepsConsumed() ?? 0
  }

  private settle(input: {
    readonly output: string
    readonly isError: boolean
    readonly text: string
    readonly error?: string
  }): void {
    if (this.settled) return
    this.settled = true
    const args = { ...(this.presentation.arguments ?? {}) }
    const meta = this.presentation.buildMeta
      ? this.presentation.buildMeta({
        text: input.text,
        calledTools: [...this.calledTools],
        skipped: this.skipped,
        ...(input.error === undefined ? {} : { error: input.error }),
      })
      : {
        toolName: this.presentation.toolName,
        skipped: this.skipped,
        calledTools: [...this.calledTools],
        outputChars: input.text.length,
        ...(input.error === undefined ? {} : { error: input.error }),
      }
    this.projector?.accept({
      type: 'tool-started',
      id: this.nativeId,
      name: this.presentation.toolName,
      arguments: args,
    })
    this.projector?.accept({
      type: 'tool-completed',
      id: this.nativeId,
      output: input.output,
      isError: input.isError,
      meta,
    })
  }

  private summary(text: string): SyntheticProjectorSummary {
    return {
      text,
      calledTools: [...this.calledTools],
      skipped: this.skipped,
      ...(this.finalModel === undefined ? {} : { model: this.finalModel }),
      ...(this.finalUsage === undefined ? {} : { usage: this.finalUsage }),
    }
  }
}
