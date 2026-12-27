// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Simulate } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useQueuedWrite, type QueuedWrite } from '../src/client/useQueuedWrite.ts'
import { SystemPromptsPanel } from '../src/client/SystemPromptsPanel.tsx'
import { useHarnessSettings, type HarnessSettingsModel } from '../src/client/settingsState.ts'
import { DESKTOP_RUNTIME_PATH_HEADER } from '../src/invocations.ts'
import type { RemoteBridgeSettings } from '../src/remote-bridge.ts'
import { zh } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({ Switch: () => null }))

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.unstubAllGlobals()
})

type Patch = Readonly<Record<string, boolean>>

describe('queued settings writes', () => {
  it('folds every failed value into the retry and lets newer edits win', async () => {
    const sent: Patch[] = []
    let online = false
    const send = vi.fn(async (value: Patch) => {
      sent.push(value)
      if (!online) throw new Error('offline')
      return value
    })
    let queue: QueuedWrite<Patch> | undefined
    function Probe() {
      const current = useQueuedWrite<Patch>(send, () => {}, (pending, next) => ({ ...pending, ...next }))
      useEffect(() => { queue = current })
      return null
    }
    await act(async () => { root.render(createElement(Probe)) })
    await act(async () => { queue!.push({ a: false }) })
    await act(async () => { queue!.push({ b: false }) })
    expect(queue!.failed).toBe(true)
    online = true
    await act(async () => { queue!.push({ c: true }) })
    // A later success does not hide the earlier failures.
    expect(queue!.failed).toBe(true)
    await act(async () => { queue!.push({ a: true }, 10_000) })
    await act(async () => { queue!.retry() })
    expect(sent.at(-1)).toEqual({ a: true, b: false })
    expect(queue!.failed).toBe(false)
  })
})

describe('system prompt editor', () => {
  it('keeps text typed while an earlier version is being confirmed', async () => {
    const saveSoon = vi.fn()
    const model = (text?: string): HarnessSettingsModel => ({
      settings: { systemPromptAppend: text === undefined ? {} : { text } } as RemoteBridgeSettings,
      loading: false, saving: false, saved: false, error: undefined,
      refreshDiscovery: async () => {}, reload: () => {}, save: () => {}, saveSoon, flush: () => {}, retry: () => {},
    })
    const t = (key: keyof typeof zh) => zh[key]
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('') })) })
    const textarea = container.querySelector('textarea')!
    await act(async () => { Simulate.change(textarea, { target: { value: 'abc' } as HTMLTextAreaElement }) })
    await act(async () => { Simulate.change(textarea, { target: { value: 'abcd' } as HTMLTextAreaElement }) })
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('abc') })) })
    expect(textarea.value).toBe('abcd')
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('abcd') })) })
    expect(textarea.value).toBe('abcd')
    await act(async () => { root.render(createElement(SystemPromptsPanel, { t, model: model('from another window') })) })
    expect(textarea.value).toBe('from another window')
  })
})

describe('harness settings desktop header', () => {
  it('sends the desktop marker header when saving expEnabled from the Desktop renderer', async () => {
    const originalLocation = window.location
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => JSON.parse(String(init.body)) }
      }
      return { ok: true, status: 200, json: async () => ({ settings: { dshRemoteMode: 'native' }, teamRevision: 'r1' }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol: 'dsh-app:', hostname: 'app' },
    })
    try {
      let model: HarnessSettingsModel | undefined
      function Probe() {
        const current = useHarnessSettings()
        useEffect(() => { model = current })
        return null
      }
      await act(async () => { root.render(createElement(Probe)) })
      await act(async () => { model!.save({ expEnabled: true }) })
      const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
      expect(postCall).toBeDefined()
      expect((postCall?.[1]?.headers as Record<string, string>)?.[DESKTOP_RUNTIME_PATH_HEADER]).toBe('1')
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
    }
  })

  it('omits the desktop marker header on non-Desktop origins', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => JSON.parse(String(init.body)) }
      }
      return { ok: true, status: 200, json: async () => ({ settings: { dshRemoteMode: 'native' }, teamRevision: 'r1' }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    let model: HarnessSettingsModel | undefined
    function Probe() {
      const current = useHarnessSettings()
      useEffect(() => { model = current })
      return null
    }
    await act(async () => { root.render(createElement(Probe)) })
    await act(async () => { model!.save({ expEnabled: true }) })
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(postCall).toBeDefined()
    expect((postCall?.[1]?.headers as Record<string, string>)?.[DESKTOP_RUNTIME_PATH_HEADER]).toBeUndefined()
  })
})
