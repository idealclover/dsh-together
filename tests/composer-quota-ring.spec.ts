// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeQuota } from '../src/native-quota.ts'
import { en, zh } from '../src/client/locales.ts'

let hoverCardOpen = false
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  HoverCard: ({ anchor, content }: { anchor: ReactNode; content: ReactNode }) =>
    createElement('div', { 'data-mock-hovercard': 'true' }, anchor, hoverCardOpen ? content : null),
  IconRefreshOutlineRegular: ({ size }: { size?: number }) =>
    createElement('span', { 'data-mock-refresh-icon': String(size ?? 14) }),
  Tooltip: ({ children }: { children: ReactNode }) => createElement('span', null, children),
}))

import {
  ComposerQuotaRing,
  formatResetCountdown,
  summarizeComposerQuota,
} from '../src/client/ComposerQuotaRing.tsx'
import { HarnessSelector, type HarnessSelectorProps } from '../src/client/HarnessSelector.tsx'
import { HARNESS_SETTINGS_CHANGED } from '../src/client/settingsState.ts'

const tZh = (key: keyof typeof zh) => zh[key]
const tEn = (key: keyof typeof en) => en[key]

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  hoverCardOpen = false
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

describe('formatResetCountdown', () => {
  it('formats Chinese and English CPA-style relative countdowns', () => {
    const now = Date.UTC(2026, 11, 27, 4, 0, 0)
    expect(formatResetCountdown(now - 1_000, now, tZh)).toBe('已重置')
    expect(formatResetCountdown(now + 109 * 60_000, now, tZh)).toBe('1小时49分钟后刷新')
    expect(formatResetCountdown(now + (4 * 24 + 4) * 3_600_000, now, tZh)).toBe('4天4小时后刷新')
    expect(formatResetCountdown(now + 109 * 60_000, now, tEn)).toBe('Resets in 1 h 49 min')
    expect(formatResetCountdown(now + (4 * 24 + 4) * 3_600_000, now, tEn)).toBe('Resets in 4 d 4 h')
  })
})

describe('summarizeComposerQuota', () => {
  it('prioritizes the active Antigravity model pool and computes bottleneck percentage', () => {
    const now = Date.UTC(2026, 11, 27, 4, 0, 0)
    const quota: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [
        { label: 'Gemini', minutes: 300, usedPercent: 10, resetsAt: now + 3_600_000 },
        { label: 'Gemini', minutes: 10_080, usedPercent: 20, resetsAt: now + 86_400_000 },
        { label: 'Claude and GPT models', minutes: 300, usedPercent: 25, resetsAt: now + 109 * 60_000 },
        { label: 'Claude and GPT models', minutes: 10_080, usedPercent: 43, resetsAt: now + (4 * 24 + 4) * 3_600_000 },
      ],
    }

    const claudeSummary = summarizeComposerQuota(quota, 'antigravity', tZh, 'claude-opus-4.6-thinking', 'Claude Opus 4.6', now)!
    expect(claudeSummary.headlinePercent).toBe(57)
    expect(claudeSummary.headlineTone).toBe('normal')
    expect(claudeSummary.groups.map(group => [group.title, group.active])).toEqual([
      ['Claude 和 GPT 模型', true],
      ['Gemini 模型', false],
    ])
    expect(claudeSummary.groups[0]?.rows.map(row => [row.valueText, row.resetText])).toEqual([
      ['75%', '1小时49分钟后刷新'],
      ['57%', '4天4小时后刷新'],
    ])

    const geminiSummary = summarizeComposerQuota(quota, 'antigravity', tZh, 'gemini-4-neon', 'Gemini Neon (XHigh)', now)!
    expect(geminiSummary.headlinePercent).toBe(80)
    expect(geminiSummary.groups[0]?.title).toBe('Gemini 模型')
    expect(geminiSummary.groups[0]?.active).toBe(true)
  })

  it('filters Claude opus vs sonnet pools for headline percentage and classifies warning/critical tones', () => {
    const now = Date.UTC(2026, 11, 27, 4, 0, 0)
    const quota: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [
        { pool: 'all', minutes: 300, usedPercent: 30, resetsAt: now + 3_600_000 },
        { pool: 'opus', minutes: 10_080, usedPercent: 85, resetsAt: now + 86_400_000 },
        { pool: 'sonnet', minutes: 10_080, usedPercent: 10, resetsAt: now + 86_400_000 },
      ],
    }
    const opus = summarizeComposerQuota(quota, 'claude', tZh, 'claude-opus-4.6', 'Claude Opus 4.6', now)!
    expect(opus.headlinePercent).toBe(15)
    expect(opus.headlineTone).toBe('critical')

    const sonnet = summarizeComposerQuota(quota, 'claude', tZh, 'claude-sonnet-4.6', 'Claude Sonnet 4.6', now)!
    expect(sonnet.headlinePercent).toBe(70)
    expect(sonnet.headlineTone).toBe('normal')
  })
})

describe('ComposerQuotaRing UI', () => {
  it('renders the ring and grouped CPA-style hover card and invokes onRefresh on click', async () => {
    const now = Date.UTC(2026, 11, 27, 4, 0, 0)
    const onRefresh = vi.fn()
    const quota: NativeQuota = {
      status: 'ready',
      observedAt: now,
      windows: [
        { label: 'Gemini', minutes: 300, usedPercent: 20, resetsAt: now + 7_200_000 },
        { label: 'Claude and GPT models', minutes: 300, usedPercent: 60, resetsAt: now + 3_600_000 },
      ],
    }
    hoverCardOpen = true
    await act(async () => {
      root.render(createElement(ComposerQuotaRing, {
        harness: 'antigravity',
        harnessLabel: 'Antigravity',
        modelId: 'claude-opus-4.6',
        modelName: 'Claude Opus 4.6',
        quota,
        onRefresh,
        t: tZh,
      }))
    })
    const ringBtn = container.querySelector<HTMLButtonElement>('[data-composer-quota-ring] button')!
    expect(ringBtn).not.toBeNull()
    expect(ringBtn.dataset.quotaTone).toBe('low')
    const card = container.querySelector('[data-together-composer-quota-details]')!
    expect(card).not.toBeNull()
    expect(card.textContent).toContain('Antigravity')
    expect(card.textContent).toContain('Claude 和 GPT 模型')
    expect(card.textContent).toContain('当前')
    expect(card.textContent).toContain('40%')

    await act(async () => { ringBtn.click() })
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows the composer quota ring beside the trigger without opening the menu and hides it on native DSH', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      settings: { appearance: { showQuota: true } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))

    const directoryState = { status: 'ready' as const, current: { provider: 'deepseek', model: 'deepseek-chat' }, groups: [] }
    const loadQuota = vi.fn(async (): Promise<NativeQuota> => ({
      status: 'ready',
      observedAt: Date.now(),
      windows: [{ minutes: 300, usedPercent: 25, resetsAt: Date.now() + 3_600_000 }],
    }))
    const baseProps = {
      locked: false,
      sessionId: 'session-quota-composer',
      directory: { store: { getSnapshot: () => directoryState, subscribe: () => () => {} }, load: async () => directoryState },
      command: async () => true,
      loadModels: async () => ({ ok: true as const, models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }] }),
      loadQuota,
      modelEfforts: {},
      t: tZh,
    }

    await act(async () => {
      root.render(createElement(HarnessSelector, {
        ...baseProps,
        useProjection: () => ({
          selected: { harness: 'codex', mode: 'default', model: 'gpt-6.3-astra' },
          providers: [{ id: 'codex', name: 'Codex', transport: 'managed-cli', models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }] }],
        }),
      } as unknown as HarnessSelectorProps))
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const ring = container.querySelector('[data-composer-quota-ring]')
    const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${zh['trigger.aria']}"]`)
    expect(ring).not.toBeNull()
    expect(trigger).not.toBeNull()
    // Ring appears immediately BEFORE the model trigger button.
    expect(ring!.compareDocumentPosition(trigger!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(loadQuota).toHaveBeenCalledWith('codex')

    // Switching to native DSH hides the ring so CPA-quota owns native DSH routes cleanly.
    await act(async () => {
      root.render(createElement(HarnessSelector, {
        ...baseProps,
        useProjection: () => ({
          selected: { harness: 'dsh', mode: 'default' },
          providers: [{ id: 'codex', name: 'Codex', transport: 'managed-cli', models: [] }],
        }),
      } as unknown as HarnessSelectorProps))
    })
    expect(container.querySelector('[data-composer-quota-ring]')).toBeNull()
  })

  it('auto-probes once when committed quota is not-loaded and hides the ring when showQuota is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      settings: { appearance: { showQuota: true } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })))

    const directoryState = { status: 'ready' as const, current: undefined, groups: [] }
    let probed = false
    const loadModels = vi.fn(async () => {
      probed = true
      return { ok: true as const, models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }] }
    })
    const loadQuota = vi.fn(async (): Promise<NativeQuota> => probed
      ? { status: 'ready', observedAt: Date.now(), windows: [{ label: 'Gemini', minutes: 300, usedPercent: 15 }] }
      : { status: 'not-loaded' })

    vi.useFakeTimers()
    try {
      await act(async () => {
        root.render(createElement(HarnessSelector, {
          locked: false,
          sessionId: 'session-cold-probe',
          directory: { store: { getSnapshot: () => directoryState, subscribe: () => () => {} }, load: async () => directoryState },
          command: async () => true,
          loadModels,
          loadQuota,
          modelEfforts: {},
          useProjection: () => ({
            selected: { harness: 'antigravity', mode: 'default', model: 'gemini-4-neon' },
            providers: [{ id: 'antigravity', name: 'Antigravity', transport: 'managed-cli', models: [{ id: 'gemini-4-neon', name: 'Gemini Neon' }] }],
          }),
          t: tZh,
        } as unknown as HarnessSelectorProps))
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(1_600) })
      expect(loadModels).toHaveBeenCalledWith('antigravity', false)
      expect(container.querySelector('[data-composer-quota-ring]')).not.toBeNull()

      // Respects appearance.showQuota = false immediately on settings update.
      await act(async () => {
        window.dispatchEvent(new CustomEvent(HARNESS_SETTINGS_CHANGED, {
          detail: { appearance: { showQuota: false } },
        }))
      })
      expect(container.querySelector('[data-composer-quota-ring]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
