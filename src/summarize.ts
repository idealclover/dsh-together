/**
 * Source-side handoff summarization: the harness that owns the context
 * writes the brief the next harness starts from.
 *
 * The summarization turn sends a short prompt only — never a copy of the
 * context. The source harness already holds the conversation in its own
 * native session, so the prompt asks it to distill what it knows. Style
 * follows Codex's own compaction prompt (goal / progress / decisions /
 * next steps), in English, with an explicit size budget.
 * @module dsh-federated-harness/summarize
 */

import type { HandoffLimits } from './handoff-v2.ts'

/**
 * System-level instruction for handoff summarization turns (both external
 * harnesses and the DSH LLM path). Kept free of tool/notes/Git directives so
 * the source harness summarizes directly from memory without invoking tools.
 */
export const SUMMARIZE_SYSTEM_PROMPT =
  'You are writing a handoff summary so another coding assistant can resume this conversation. Do not call any tools, read files, inspect Git, or run commands; summarize directly from your existing conversation context and output only the summary.'

/**
 * Prompt for the source harness's summarization turn.
 * @param budgetTokens - Token budget the summary must respect.
 * @param target - Name of the harness that takes over next.
 * @returns The short English prompt.
 */
export function summarizeHandoffPrompt(budgetTokens: number, target: string): string {
  const words = Math.max(120, Math.floor(budgetTokens * 0.6))
  return [
    'You are performing a HANDOFF SUMMARIZATION for another coding assistant that is about to resume this task.',
    `Target assistant: ${target}. Your summary is the main context it starts with, so it must stand alone.`,
    'Do NOT call any tools, read files, run commands, inspect Git, or invoke MCP tools — summarize directly from your existing conversation context only.',
    'Include:',
    '- The user\'s original goal, plus any corrections or constraints they gave',
    '- Current progress: work completed, files changed, commands run, test results',
    '- Key decisions and their rationale',
    '- Open problems and the immediate next steps',
    '- Any critical paths, identifiers, or references needed to continue',
    `Keep it under ${String(words)} words. Be specific, structured, and concise. Output only the summary — no preamble.`,
  ].join('\n')
}

/** Outcome of one summarization attempt. */
export type SummarizeOutcome =
  | { readonly kind: 'summary'; readonly text: string }
  | { readonly kind: 'unavailable'; readonly reason: string }

/**
 * Extract the summary text from the text the source harness produced.
 * Strips fenced blocks and trims to the configured budget.
 * @param raw - Full final text of the summarization turn.
 * @param limits - Handoff limits owning the brief budget.
 * @returns The bounded summary text.
 */
export function boundSummary(raw: string, limits: HandoffLimits): string {
  const stripped = raw.replace(/```[a-z]*\n?/giu, '').trim()
  const cap = limits.summaryBudgetTokens * 4
  return stripped.length <= cap ? stripped : `${stripped.slice(0, cap)}… [truncated at the summary budget]`
}
