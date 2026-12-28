import { useMemo, useSyncExternalStore } from 'react'
import { DisclosureRow, IconClockOutlineRegular, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ChatNode, ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { HarnessProgress } from '../harness-progress.ts'
import { HARNESS_PROGRESS_NODE, steeredProgressHead } from './harness-progress-node.ts'

function createDisclosure() {
  let open = false
  const listeners = new Set<() => void>()
  return {
    read: () => open,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    toggle() {
      open = !open
      for (const listener of listeners) listener()
    },
  }
}

const disclosures = new WeakMap<readonly HarnessProgress[], ReturnType<typeof createDisclosure>>()
const visible = () => true
const noSubscription = () => () => {}

/** Ordinary turns still use Chat's own process disclosure. */
export function HarnessProgressRows({ node, t, useChat, turnProcess }: PropsLocale<'federatedHarness'>
  & Pick<PropsRuntime<'conversation.chat.node'>, 'useChat' | 'turnProcess'>
  & { node: ChatNode<typeof HARNESS_PROGRESS_NODE> }) {
  const rows = node.data.rows
  const head = useChat((chat: ChatSnapshot) => turnProcess?.foldable ? steeredProgressHead(chat, node.key) : undefined)
  let disclosure = head && disclosures.get(head)
  if (head && !disclosure) {
    disclosure = createDisclosure()
    disclosures.set(head, disclosure)
  }
  const expanded = useSyncExternalStore(disclosure?.subscribe ?? noSubscription, disclosure?.read ?? visible, visible)
  const labels = useMemo(() => ({
    code: { copyLabel: t('card.progress.copy'), copiedLabel: t('card.progress.copied') },
    footnotes: t('card.progress.footnotes'),
  }), [t])
  if (!expanded && rows !== head) return null
  return <section aria-label={t('card.progress.title')}>
    {disclosure && rows === head && <DisclosureRow icon={<IconClockOutlineRegular size={14} />}
      title={t('card.progress.title')} open={expanded} expandable expandOnRowClick previewChevron
      onToggle={disclosure.toggle} />}
    {expanded && rows.map(row => <MarkdownText key={row.index} text={row.text} streaming={false} variant="compact" labels={labels} />)}
  </section>
}
