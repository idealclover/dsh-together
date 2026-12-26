import { useMemo } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { HarnessProgress } from '../harness-progress.ts'

/** The surrounding Chat seat handles running, expanded, interrupted and folded turns. */
export function HarnessProgressRows({ rows, t }: PropsLocale<'federatedHarness'> & { rows: readonly HarnessProgress[] }) {
  const labels = useMemo(() => ({
    code: { copyLabel: t('card.progress.copy'), copiedLabel: t('card.progress.copied') },
    footnotes: t('card.progress.footnotes'),
  }), [t])
  return <section aria-label={t('card.progress.title')}>
    {rows.map(row => <MarkdownText key={row.index} text={row.text} streaming={false} variant="compact" labels={labels} />)}
  </section>
}
