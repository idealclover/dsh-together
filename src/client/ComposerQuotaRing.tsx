/** CPA-quota-style ring indicator beside the composer model selector with grouped HoverCard details. */
import { useEffect, useRef } from 'react'
import { HoverCard, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ExternalHarnessId } from '../contracts.ts'
import type { NativeQuota, NativeQuotaWindow } from '../native-quota.ts'
import { QUOTA_HOVER_DWELL_MS } from './HarnessQuota.tsx'
import { harnessIcon } from './icons.ts'
import { Mark } from './Mark.tsx'
import type { FederatedHarnessKey } from './locales.ts'
import css from './ComposerQuotaRing.module.css'

type Translate = (key: FederatedHarnessKey) => string

export type ComposerQuotaTone = 'normal' | 'low' | 'critical' | 'empty'

export interface ComposerQuotaRow {
  readonly label: string
  readonly percent?: number
  readonly unlimited?: true
  readonly tone: ComposerQuotaTone
  readonly valueText?: string
  readonly resetText?: string
  readonly resetTitle?: string
  readonly ariaLabel: string
}

export interface ComposerQuotaGroup {
  readonly key: string
  readonly title?: string
  readonly active: boolean
  readonly rows: readonly ComposerQuotaRow[]
}

export interface ComposerQuotaSummary {
  readonly headlinePercent: number
  readonly headlineTone: ComposerQuotaTone
  readonly hasPercentage: boolean
  readonly groups: readonly ComposerQuotaGroup[]
  readonly credits?: string
  readonly prepaid?: string
  readonly observedText: string
  readonly refreshing: boolean
}

const RING_R = 5.5
const RING_C = 2 * Math.PI * RING_R

const claudeGptPool = /^Claude\s+(?:and|&)\s+GPT(?:\s+models?)?$/iu
const geminiPool = /^Gemini(?:\s+(?:models?|pool))?$/iu
const geminiModelPattern = /\b(?:gemini|neon|helium|carbon|hydrogen|argon)\b/iu
const claudeGptModelPattern = /\b(?:claude|opus|sonnet|haiku|gpt|o1|o3|o4)\b/iu

const resetFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const resetDayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const usdFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', currencyDisplay: 'code' })

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value))
}

export function quotaTone(percent: number): ComposerQuotaTone {
  if (percent <= 0) return 'empty'
  if (percent <= 20) return 'critical'
  if (percent <= 50) return 'low'
  return 'normal'
}

function durationText(minutes: number, t: Translate): string {
  const days = minutes % 1440 === 0
  const hours = minutes % 60 === 0
  return t(days ? 'quota.days' : hours ? 'quota.hours' : 'quota.minutes')
    .replace('{count}', String(minutes / (days ? 1440 : hours ? 60 : 1)))
}

function resetsOnTimestamp(resetsOn: { readonly month: number; readonly day: number }, observedAt: number): number {
  const obs = new Date(observedAt)
  const obsUtcDay = Date.UTC(obs.getUTCFullYear(), obs.getUTCMonth(), obs.getUTCDate())
  let target = Date.UTC(obs.getUTCFullYear(), resetsOn.month - 1, resetsOn.day)
  if (target < obsUtcDay) target = Date.UTC(obs.getUTCFullYear() + 1, resetsOn.month - 1, resetsOn.day)
  return target
}

/** Format a CPA-style relative countdown like "1小时49分钟后刷新" or "Resets in 1h 49m". */
export function formatResetCountdown(resetsAt: number, now: number, t: Translate): string {
  const diffMs = resetsAt - now
  if (diffMs <= 0) return t('quota.resetDone')
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000))
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  const parts: string[] = []
  if (days > 0) {
    parts.push(t('quota.days').replace('{count}', String(days)))
    if (hours > 0) parts.push(t('quota.hours').replace('{count}', String(hours)))
  } else if (hours > 0) {
    parts.push(t('quota.hours').replace('{count}', String(hours)))
    if (minutes > 0) parts.push(t('quota.minutes').replace('{count}', String(minutes)))
  } else {
    parts.push(t('quota.minutes').replace('{count}', String(minutes)))
  }
  const joiner = /[\u4e00-\u9fff]/u.test(t('quota.resetsIn')) ? '' : ' '
  const compact = joiner === '' ? parts.map(part => part.replace(/\s+/gu, '')).join('') : parts.join(joiner)
  return t('quota.resetsIn').replace('{duration}', compact)
}

function matchRelevance(
  window: NativeQuotaWindow,
  harness: ExternalHarnessId,
  modelHint: string,
): 'match' | 'secondary' | 'other' | 'neutral' {
  if (harness === 'antigravity' && window.label !== undefined) {
    const isGeminiModel = geminiModelPattern.test(modelHint)
    const isClaudeGptModel = claudeGptModelPattern.test(modelHint)
    if (!isGeminiModel && !isClaudeGptModel) return 'neutral'
    if (geminiPool.test(window.label)) return isGeminiModel ? 'match' : 'other'
    if (claudeGptPool.test(window.label)) return isClaudeGptModel ? 'match' : 'other'
    return 'other'
  }
  if (harness === 'claude') {
    if (window.pool === 'extra' || window.pool === 'oauth') return 'secondary'
    if (window.pool === 'all') return 'match'
    if (window.pool === 'opus') {
      if (/\bopus\b/iu.test(modelHint)) return 'match'
      if (/\b(?:sonnet|haiku)\b/iu.test(modelHint)) return 'other'
      return 'neutral'
    }
    if (window.pool === 'sonnet') {
      if (/\bsonnet\b/iu.test(modelHint)) return 'match'
      if (/\b(?:opus|haiku)\b/iu.test(modelHint)) return 'other'
      return 'neutral'
    }
    if (window.label !== undefined && modelHint !== '') {
      return modelHint.includes(window.label.toLowerCase()) ? 'match' : 'other'
    }
    return 'neutral'
  }
  if (harness === 'codex') {
    if (window.label === undefined) return 'match'
    if (modelHint !== '' && modelHint.includes(window.label.toLowerCase())) return 'match'
    return 'secondary'
  }
  if (harness === 'zcode' && window.pool === 'tools') return 'secondary'
  return 'neutral'
}

function localizeGroupTitle(raw: string, t: Translate): string {
  const isZh = /[\u4e00-\u9fff]/u.test(t('quota.title'))
  if (!isZh) return raw
  if (geminiPool.test(raw)) return 'Gemini 模型'
  if (claudeGptPool.test(raw)) return 'Claude 和 GPT 模型'
  return raw
}

function groupKeyOf(window: NativeQuotaWindow, harness: ExternalHarnessId): string {
  if (harness === 'antigravity') return window.label ?? ''
  if (harness === 'codex' && window.label !== undefined) return window.label
  return ''
}

function rowLabelOf(window: NativeQuotaWindow, grouped: boolean, t: Translate): string {
  const period = window.period === 'month'
    ? t('quota.month')
    : window.minutes === undefined ? undefined : durationText(window.minutes, t)
  if (grouped && period !== undefined) return period
  const pool = window.label ?? (window.pool === undefined ? undefined : t(`quota.${window.pool}`))
  return [pool, period].filter(Boolean).join(' · ') || t('quota.pool')
}

/** Build the ring summary and grouped hover-card rows for the active external Harness and model. */
export function summarizeComposerQuota(
  quota: NativeQuota,
  harness: ExternalHarnessId,
  t: Translate,
  modelId?: string,
  modelName?: string,
  now = Date.now(),
): ComposerQuotaSummary | null {
  if (quota.status !== 'ready') return null
  const modelHint = `${modelId ?? ''} ${modelName ?? ''}`.trim().toLowerCase()
  const distinctKeys = new Set(quota.windows.map(window => groupKeyOf(window, harness)))
  const grouped = distinctKeys.size > 1

  type Bucket = {
    readonly key: string
    readonly title: string | undefined
    hasMatch: boolean
    readonly rows: ComposerQuotaRow[]
  }
  const buckets = new Map<string, Bucket>()
  const matchedPercents: number[] = []
  const primaryPercents: number[] = []
  const allPercents: number[] = []
  let hasUnlimited = false

  for (const window of quota.windows) {
    const key = grouped ? groupKeyOf(window, harness) : ''
    const relevance = matchRelevance(window, harness, modelHint)
    const percent = window.unlimited || window.usedPercent === undefined ? undefined : clampPercent(100 - window.usedPercent)
    if (window.unlimited) hasUnlimited = true
    if (percent !== undefined) {
      allPercents.push(percent)
      if (relevance === 'match') matchedPercents.push(percent)
      if (relevance === 'match' || relevance === 'neutral') primaryPercents.push(percent)
    }

    const expired = window.resetsAt !== undefined
      ? window.resetsAt <= now
      : window.resetsOn !== undefined && now >= resetsOnTimestamp(window.resetsOn, quota.observedAt)
    const exactReset = expired
      ? t('quota.resetDone')
      : window.resetsAt !== undefined ? resetFormat.format(window.resetsAt)
      : window.resetsOn === undefined ? undefined : resetDayFormat.format(Date.UTC(2000, window.resetsOn.month - 1, window.resetsOn.day))
    const resetText = expired
      ? t('quota.resetDone')
      : window.resetsAt !== undefined ? formatResetCountdown(window.resetsAt, now, t)
      : exactReset
    const resetTitle = exactReset === undefined ? undefined : expired ? exactReset : t('quota.resets').replace('{time}', exactReset)
    const valueText = window.unlimited
      ? t('quota.unlimitedWindow')
      : percent === undefined ? undefined : `${numberFormat.format(percent)}%`
    const label = rowLabelOf(window, grouped, t)
    const remainingAria = percent === undefined ? valueText : t('quota.remaining').replace('{percent}', numberFormat.format(percent))
    const ariaLabel = [label, remainingAria, resetTitle ?? resetText].filter(Boolean).join(' · ')

    let bucket = buckets.get(key)
    if (bucket === undefined) {
      const title = grouped
        ? key === '' ? t('quota.all') : localizeGroupTitle(key, t)
        : undefined
      bucket = { key, title, hasMatch: false, rows: [] }
      buckets.set(key, bucket)
    }
    if (relevance === 'match') bucket.hasMatch = true
    bucket.rows.push({
      label,
      ...(percent === undefined ? {} : { percent }),
      ...(window.unlimited ? { unlimited: true as const } : {}),
      tone: percent === undefined ? 'normal' : quotaTone(percent),
      ...(valueText === undefined ? {} : { valueText }),
      ...(resetText === undefined ? {} : { resetText }),
      ...(resetTitle === undefined ? {} : { resetTitle }),
      ariaLabel,
    })
  }

  const orderedBuckets = [...buckets.values()]
  if (grouped && orderedBuckets.some(bucket => bucket.hasMatch)) {
    orderedBuckets.sort((a, b) => Number(b.hasMatch) - Number(a.hasMatch))
  }
  const groups: ComposerQuotaGroup[] = orderedBuckets.map(bucket => ({
    key: bucket.key,
    ...(bucket.title === undefined ? {} : { title: bucket.title }),
    active: grouped && bucket.hasMatch,
    rows: bucket.rows,
  }))

  const candidates = matchedPercents.length > 0
    ? matchedPercents
    : primaryPercents.length > 0 ? primaryPercents : allPercents
  const hasPercentage = candidates.length > 0
  const headlinePercent = hasPercentage ? Math.min(...candidates) : hasUnlimited ? 100 : 100
  const headlineTone = hasPercentage ? quotaTone(headlinePercent) : 'normal'

  const credits = quota.credits?.unlimited
    ? t('quota.unlimited')
    : quota.credits?.balance === undefined ? undefined
    : t('quota.credits').replace('{balance}', numberFormat.format(quota.credits.balance))
  const prepaid = quota.prepaidUsd === undefined ? undefined : t('quota.prepaid').replace('{balance}', usdFormat.format(quota.prepaidUsd))

  return {
    headlinePercent,
    headlineTone,
    hasPercentage,
    groups,
    ...(credits === undefined ? {} : { credits }),
    ...(prepaid === undefined ? {} : { prepaid }),
    observedText: t('quota.observed').replace('{time}', resetFormat.format(quota.observedAt)),
    refreshing: quota.refreshing === true,
  }
}

function HoverRefreshEffect({ onOpen, dwellMs = QUOTA_HOVER_DWELL_MS }: {
  readonly onOpen?: (() => void) | undefined
  readonly dwellMs?: number | undefined
}) {
  const callbackRef = useRef(onOpen)
  callbackRef.current = onOpen
  useEffect(() => {
    if (callbackRef.current === undefined) return
    if (dwellMs <= 0) {
      callbackRef.current()
      return
    }
    const timer = window.setTimeout(() => { callbackRef.current?.() }, dwellMs)
    return () => { window.clearTimeout(timer) }
  }, [dwellMs])
  return null
}

/** Compact circular quota ring beside the composer model trigger with hover details. */
export function ComposerQuotaRing({
  harness,
  harnessLabel,
  modelId,
  modelName,
  quota,
  refreshing = false,
  onRefresh,
  onHoverRefresh,
  onHoverDwellMs,
  t,
}: {
  readonly harness: ExternalHarnessId
  readonly harnessLabel: string
  readonly modelId?: string | undefined
  readonly modelName?: string | undefined
  readonly quota: NativeQuota
  readonly refreshing?: boolean | undefined
  readonly onRefresh?: (() => void) | undefined
  readonly onHoverRefresh?: (() => void) | undefined
  readonly onHoverDwellMs?: number | undefined
  readonly t: Translate
}) {
  const summary = summarizeComposerQuota(quota, harness, t, modelId, modelName)
  if (summary === null) return null

  const isRefreshing = refreshing || summary.refreshing
  const arcPercent = summary.headlinePercent <= 0 ? 4 : Math.max(2, Math.min(100, summary.headlinePercent))
  const dashLength = (RING_C * arcPercent) / 100
  const dashOffset = -(RING_C * (100 - arcPercent)) / 100
  const ariaLabel = summary.hasPercentage
    ? t('quota.composerAria')
      .replace('{harness}', harnessLabel)
      .replace('{percent}', numberFormat.format(summary.headlinePercent))
    : t('quota.composerAriaGeneric').replace('{harness}', harnessLabel)

  return <div className={css.host} data-composer-quota-ring="">
    <HoverCard
      inline
      openDelayMs={150}
      anchor={
        <button
          type="button"
          className={css.ring}
          data-quota-tone={summary.headlineTone}
          data-refreshing={isRefreshing ? 'true' : undefined}
          aria-label={ariaLabel}
          disabled={isRefreshing && onRefresh === undefined}
          onClick={event => {
            event.stopPropagation()
            if (!isRefreshing) onRefresh?.()
          }}
        >
          <svg className={css.ringSvg} viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
            <circle className={css.ringTrack} cx="7" cy="7" r={RING_R} />
            <circle
              className={css.ringArc}
              cx="7"
              cy="7"
              r={RING_R}
              transform="rotate(-90 7 7)"
              strokeDasharray={`${dashLength} ${RING_C}`}
              strokeDashoffset={dashOffset}
            />
          </svg>
        </button>
      }
      content={
        <div className={css.card} data-together-composer-quota-details="" role="group" aria-label={t('quota.title')}>
          <HoverRefreshEffect onOpen={onHoverRefresh} dwellMs={onHoverDwellMs} />
          <div className={css.header}>
            <Mark svg={harnessIcon(harness)} className={css.harnessMark} />
            <span className={css.harnessName}>{harnessLabel}</span>
            {modelName === undefined || modelName === '' ? null : (
              <span className={css.modelPill} title={modelName}>{modelName}</span>
            )}
            {onRefresh === undefined ? null : (
              <button
                type="button"
                className={css.refreshBtn}
                data-spinning={isRefreshing ? 'true' : undefined}
                aria-label={t('quota.refresh')}
                title={t('quota.refresh')}
                disabled={isRefreshing}
                onClick={event => {
                  event.stopPropagation()
                  onRefresh()
                }}
              >
                <IconRefreshOutlineRegular size={13} />
              </button>
            )}
          </div>
          {summary.groups.map(group => (
            <div className={css.group} key={group.key} data-quota-group-active={group.active ? 'true' : undefined}>
              {group.title === undefined ? null : (
                <div className={css.groupHead}>
                  <span className={css.groupTitle}>{group.title}</span>
                  {group.active ? <span className={css.activeBadge}>{t('quota.currentPool')}</span> : null}
                </div>
              )}
              {group.rows.map((row, index) => (
                <div className={css.row} key={`${group.key}:${index}`} role="group" aria-label={row.ariaLabel}>
                  <div className={css.rowHead}>
                    <span className={css.rowLabel}>{row.label}</span>
                    {row.valueText === undefined && row.resetText === undefined ? null : (
                      <span className={css.rowValue}>
                        {row.valueText}
                        {row.resetText === undefined ? null : (
                          <span className={css.rowReset} title={row.resetTitle ?? row.resetText}>
                            {row.valueText === undefined ? row.resetText : ` · ${row.resetText}`}
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  {row.percent === undefined ? null : (
                    <div className={css.bar} aria-hidden="true">
                      <span
                        className={css.barFill}
                        data-quota-tone={row.tone}
                        style={{ width: `${row.percent}%` }}
                      />
                    </div>
                  )}
                </div>
              ))}
            </div>
          ))}
          <div className={css.footer}>
            {summary.credits === undefined ? null : <span className={css.balance}>{summary.credits}</span>}
            {summary.prepaid === undefined ? null : <span className={css.balance}>{summary.prepaid}</span>}
            <span>{summary.observedText}</span>
          </div>
        </div>
      }
    />
  </div>
}
