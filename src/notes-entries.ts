/** Pure `## `-section parsing shared by the Host notes tools and the notes panel. */

/** One `## `-headed notes entry; the text before the first heading has heading ''. */
export interface NotesEntry {
  readonly heading: string
  readonly body: string
}

/**
 * Split notes text into entries at line-start `## ` headings. The text before
 * the first heading is one entry whose heading is '' (omitted when blank).
 * @param content - Full notes text.
 * @returns Entries in file order.
 */
export function notesEntries(content: string): NotesEntry[] {
  const starts: number[] = []
  const pattern = /^## /gm
  for (let match = pattern.exec(content); match !== null; match = pattern.exec(content)) starts.push(match.index)
  const entries: NotesEntry[] = []
  const preamble = content.slice(0, starts.at(0) ?? content.length).trim()
  if (preamble !== '') entries.push({ heading: '', body: preamble })
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i] ?? 0
    const lineEnd = content.indexOf('\n', start)
    const headEnd = lineEnd === -1 ? content.length : lineEnd
    entries.push({
      heading: content.slice(start + 3, headEnd).trim(),
      body: content.slice(headEnd, starts[i + 1] ?? content.length).trim(),
    })
  }
  return entries
}

/**
 * @param entries - Entries from {@link notesEntries}, possibly edited.
 * @returns `## heading` plus body blocks, `\n\n`-joined with a trailing newline; the
 * heading-less preamble is written as plain text.
 */
export function serializeNotes(entries: readonly NotesEntry[]): string {
  if (entries.length === 0) return ''
  const blocks = entries.map(entry => (entry.heading === '' ? entry.body : `## ${entry.heading}\n\n${entry.body}`.trimEnd()))
  return `${blocks.join('\n\n')}\n`
}

/** UTC minute stamp written by every notes appender, `YYYY-MM-DD HH:mm`. */
export function notesStamp(now = new Date()): string {
  return now.toISOString().replace('T', ' ').slice(0, 16)
}

const HEADING_STAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:$|[\s·\-—:])/u

/**
 * Parse the leading UTC timestamp (`YYYY-MM-DD HH:mm` or `YYYY-MM-DD HH:mm:ss`)
 * written by `notesStamp()` on a `## ` notes heading.
 * @param heading - Heading text without the leading `## `.
 * @returns Epoch milliseconds in UTC, or undefined for undated headings.
 */
export function parseNotesHeadingTimeMs(heading: string): number | undefined {
  const match = HEADING_STAMP.exec(heading.trim())
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined
  const ms = Date.UTC(year, month - 1, day, hour, minute, second)
  const check = new Date(ms)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return undefined
  }
  return ms
}

/**
 * Retain only notes entries that existed at or before `cutTimeMs`.
 *
 * Undated sections (for example a preamble or compact sections written by
 * `dsh_notes_write`) are preserved; timestamped `## YYYY-MM-DD HH:mm` entries
 * strictly newer than `cutTimeMs` are dropped so a mid-history fork never
 * leaks decisions recorded in later turns of the parent branch.
 *
 * @param content - Full parent session notes text.
 * @param cutTimeMs - Fork cut timestamp in epoch ms; undefined keeps all entries.
 * @returns Filtered notes text (empty string when nothing remains).
 */
export function sliceNotesAtTime(content: string, cutTimeMs: number | undefined): string {
  if (content.trim() === '') return ''
  if (cutTimeMs === undefined || !Number.isFinite(cutTimeMs) || cutTimeMs <= 86_400_000) return content
  const entries = notesEntries(content)
  const kept = entries.filter(entry => {
    if (entry.heading === '') return true
    const entryTime = parseNotesHeadingTimeMs(entry.heading)
    return entryTime === undefined || entryTime <= cutTimeMs
  })
  return serializeNotes(kept)
}
