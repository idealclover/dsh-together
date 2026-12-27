/**
 * Zero-dependency, XSS-safe Markdown-to-DOM renderer for release notes inside
 * the standalone self-update overlay. Constructs DOM nodes directly (never uses
 * `innerHTML`) and restricts links to `http:` / `https:` URLs.
 */

const SAFE_URL_RE = /^https?:\/\/[^\s<>"]+$/iu
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/u
const FENCE_RE = /^(`{3,}|~{3,})([^\n]*)$/u
const HR_RE = /^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/u
const UL_ITEM_RE = /^(\s*)[-*+]\s+(.*)$/u
const OL_ITEM_RE = /^(\s*)(\d+)[.)]\s+(.*)$/u
const BLOCKQUOTE_RE = /^>\s?(.*)$/u
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/u

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!SAFE_URL_RE.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function createLink(doc: Document, label: string, href: string): HTMLAnchorElement {
  const anchor = doc.createElement('a')
  anchor.className = 'together-su-md-link'
  anchor.href = href.trim()
  anchor.target = '_blank'
  anchor.rel = 'noopener noreferrer'
  appendInlineNodes(doc, anchor, label, true)
  return anchor
}

function findMatchingClosing(text: string, from: number, marker: string): number {
  let i = from
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '`') {
      const endTick = text.indexOf('`', i + 1)
      if (endTick === -1) break
      i = endTick + 1
      continue
    }
    if (text.startsWith(marker, i)) {
      return i
    }
    i += 1
  }
  return -1
}

function appendInlineNodes(
  doc: Document,
  parent: HTMLElement | DocumentFragment,
  text: string,
  insideLink = false,
): void {
  let cursor = 0
  let plainBuffer = ''

  const flushPlain = () => {
    if (plainBuffer.length > 0) {
      parent.appendChild(doc.createTextNode(plainBuffer))
      plainBuffer = ''
    }
  }

  while (cursor < text.length) {
    const ch = text[cursor]!

    // Escaped markdown punctuation
    if (ch === '\\' && cursor + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/u.test(text[cursor + 1]!)) {
      plainBuffer += text[cursor + 1]
      cursor += 2
      continue
    }

    // Inline code span: `...` or ``...``
    if (ch === '`') {
      let tickCount = 1
      while (text[cursor + tickCount] === '`') tickCount += 1
      const delimiter = '`'.repeat(tickCount)
      const end = text.indexOf(delimiter, cursor + tickCount)
      if (end !== -1) {
        flushPlain()
        const code = doc.createElement('code')
        code.className = 'together-su-md-code'
        code.textContent = text.slice(cursor + tickCount, end).trim()
        parent.appendChild(code)
        cursor = end + tickCount
        continue
      }
    }

    // Markdown link: [label](url)
    if (!insideLink && ch === '[') {
      const closeBracket = findMatchingClosing(text, cursor + 1, ']')
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen !== -1) {
          const label = text.slice(cursor + 1, closeBracket)
          const rawUrl = text.slice(closeBracket + 2, closeParen).trim()
          const href = rawUrl.startsWith('<') && rawUrl.endsWith('>') ? rawUrl.slice(1, -1).trim() : rawUrl.split(/\s+/u)[0] ?? ''
          flushPlain()
          if (isSafeHttpUrl(href)) {
            parent.appendChild(createLink(doc, label || href, href))
          } else {
            appendInlineNodes(doc, parent, label, true)
          }
          cursor = closeParen + 1
          continue
        }
      }
    }

    // Bare https:// / http:// auto-link
    if (!insideLink && (text.startsWith('https://', cursor) || text.startsWith('http://', cursor))) {
      const match = /^https?:\/\/[^\s<>()]+/iu.exec(text.slice(cursor))
      if (match) {
        let candidate = match[0]
        // Trim trailing sentence punctuation that is unlikely to be part of the URL
        while (/[.,;:!?。，；：！？]$/.test(candidate)) {
          candidate = candidate.slice(0, -1)
        }
        if (isSafeHttpUrl(candidate)) {
          flushPlain()
          const anchor = doc.createElement('a')
          anchor.className = 'together-su-md-link'
          anchor.href = candidate
          anchor.target = '_blank'
          anchor.rel = 'noopener noreferrer'
          anchor.textContent = candidate
          parent.appendChild(anchor)
          cursor += candidate.length
          continue
        }
      }
    }

    // Bold: **text** or __text__
    if ((ch === '*' && text[cursor + 1] === '*') || (ch === '_' && text[cursor + 1] === '_')) {
      const marker = ch + ch
      const end = findMatchingClosing(text, cursor + 2, marker)
      if (end > cursor + 2) {
        flushPlain()
        const strong = doc.createElement('strong')
        appendInlineNodes(doc, strong, text.slice(cursor + 2, end), insideLink)
        parent.appendChild(strong)
        cursor = end + 2
        continue
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && text[cursor + 1] === '~') {
      const end = findMatchingClosing(text, cursor + 2, '~~')
      if (end > cursor + 2) {
        flushPlain()
        const del = doc.createElement('del')
        appendInlineNodes(doc, del, text.slice(cursor + 2, end), insideLink)
        parent.appendChild(del)
        cursor = end + 2
        continue
      }
    }

    // Italic: *text* (require non-whitespace right after opening *)
    if (ch === '*' && text[cursor + 1] !== '*' && text[cursor + 1] !== undefined && !/\s/u.test(text[cursor + 1]!)) {
      const end = findMatchingClosing(text, cursor + 1, '*')
      if (end > cursor + 1 && !/\s/u.test(text[end - 1]!)) {
        flushPlain()
        const em = doc.createElement('em')
        appendInlineNodes(doc, em, text.slice(cursor + 1, end), insideLink)
        parent.appendChild(em)
        cursor = end + 1
        continue
      }
    }

    plainBuffer += ch
    cursor += 1
  }

  flushPlain()
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isBlockStart(lines: readonly string[], idx: number): boolean {
  const line = lines[idx] ?? ''
  const trimmed = line.trim()
  if (!trimmed) return true
  if (FENCE_RE.test(trimmed)) return true
  if (HEADING_RE.test(trimmed)) return true
  if (HR_RE.test(trimmed)) return true
  if (BLOCKQUOTE_RE.test(trimmed)) return true
  if (UL_ITEM_RE.test(line)) return true
  if (OL_ITEM_RE.test(line)) return true
  if (trimmed.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1] ?? '')) return true
  return false
}

function parseList(
  doc: Document,
  lines: readonly string[],
  startIdx: number,
  ordered: boolean,
  baseIndent: number,
): { readonly element: HTMLUListElement | HTMLOListElement; readonly nextIdx: number } {
  const listEl = doc.createElement(ordered ? 'ol' : 'ul')
  listEl.className = ordered ? 'together-su-md-ol' : 'together-su-md-ul'
  let idx = startIdx
  let firstOrderStart: number | undefined

  while (idx < lines.length) {
    const line = lines[idx] ?? ''
    if (line.trim() === '') {
      // Allow a single blank line between list items of the same list level
      const next = lines[idx + 1]
      if (next !== undefined) {
        const nextMatch = ordered ? OL_ITEM_RE.exec(next) : UL_ITEM_RE.exec(next)
        if (nextMatch && (nextMatch[1]?.length ?? 0) === baseIndent) {
          idx += 1
          continue
        }
      }
      break
    }

    const match = ordered ? OL_ITEM_RE.exec(line) : UL_ITEM_RE.exec(line)
    if (!match) break
    const indent = (match[1] ?? '').replace(/\t/gu, '  ').length
    if (indent < baseIndent) break
    if (indent > baseIndent) {
      // Attach nested list to the previous item if present
      const lastLi = listEl.lastElementChild as HTMLLIElement | null
      const nestedOrdered = OL_ITEM_RE.test(line)
      const nested = parseList(doc, lines, idx, nestedOrdered, indent)
      if (lastLi) lastLi.appendChild(nested.element)
      else listEl.appendChild(nested.element)
      idx = nested.nextIdx
      continue
    }

    if (ordered && firstOrderStart === undefined) {
      const startNum = Number(match[2])
      if (Number.isSafeInteger(startNum) && startNum > 1) {
        firstOrderStart = startNum
        listEl.setAttribute('start', String(startNum))
      }
    }

    const itemText = ordered ? (match[3] ?? '') : (match[2] ?? '')
    const li = doc.createElement('li')
    li.className = 'together-su-md-li'
    appendInlineNodes(doc, li, itemText.trim())
    idx += 1

    // Collect nested sub-lists or indented continuation lines
    while (idx < lines.length) {
      const peek = lines[idx] ?? ''
      if (peek.trim() === '') break
      const subUl = UL_ITEM_RE.exec(peek)
      const subOl = OL_ITEM_RE.exec(peek)
      if (subUl || subOl) {
        const subIndent = ((subUl?.[1] ?? subOl?.[1]) ?? '').replace(/\t/gu, '  ').length
        if (subIndent > baseIndent) {
          const nested = parseList(doc, lines, idx, Boolean(subOl), subIndent)
          li.appendChild(nested.element)
          idx = nested.nextIdx
          continue
        }
        break
      }
      const leadingSpaces = (/^(\s*)/u.exec(peek)?.[1] ?? '').replace(/\t/gu, '  ').length
      if (leadingSpaces >= baseIndent + 2 && !FENCE_RE.test(peek.trim()) && !HEADING_RE.test(peek.trim())) {
        li.appendChild(doc.createElement('br'))
        appendInlineNodes(doc, li, peek.trim())
        idx += 1
        continue
      }
      break
    }

    listEl.appendChild(li)
  }

  return { element: listEl, nextIdx: idx }
}

function renderBlocks(doc: Document, container: HTMLElement | DocumentFragment, lines: readonly string[]): void {
  let idx = 0

  while (idx < lines.length) {
    const rawLine = lines[idx] ?? ''
    const trimmed = rawLine.trim()

    if (!trimmed) {
      idx += 1
      continue
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(trimmed)
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!
      const fenceLen = fenceMatch[1]!.length
      const codeLines: string[] = []
      idx += 1
      while (idx < lines.length) {
        const current = lines[idx] ?? ''
        const closeMatch = FENCE_RE.exec(current.trim())
        if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen && closeMatch[2]!.trim() === '') {
          idx += 1
          break
        }
        codeLines.push(current)
        idx += 1
      }
      const pre = doc.createElement('pre')
      pre.className = 'together-su-md-pre'
      const code = doc.createElement('code')
      code.textContent = codeLines.join('\n')
      pre.appendChild(code)
      container.appendChild(pre)
      continue
    }

    // Heading
    const headingMatch = HEADING_RE.exec(trimmed)
    if (headingMatch) {
      const level = headingMatch[1]!.length
      const tag = level <= 2 ? 'h4' : level === 3 ? 'h5' : 'h6'
      const heading = doc.createElement(tag)
      heading.className = `together-su-md-h together-su-md-h${Math.min(level, 4)}`
      appendInlineNodes(doc, heading, headingMatch[2]!.trim())
      container.appendChild(heading)
      idx += 1
      continue
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      const hr = doc.createElement('hr')
      hr.className = 'together-su-md-hr'
      container.appendChild(hr)
      idx += 1
      continue
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(trimmed)) {
      const quoteLines: string[] = []
      while (idx < lines.length) {
        const line = (lines[idx] ?? '').trim()
        const match = BLOCKQUOTE_RE.exec(line)
        if (!match) break
        quoteLines.push(match[1] ?? '')
        idx += 1
      }
      const quote = doc.createElement('blockquote')
      quote.className = 'together-su-md-quote'
      renderBlocks(doc, quote, quoteLines)
      container.appendChild(quote)
      continue
    }

    // Pipe table
    if (trimmed.includes('|') && idx + 1 < lines.length && TABLE_SEP_RE.test(lines[idx + 1] ?? '')) {
      const headers = splitTableCells(rawLine)
      idx += 2
      const rows: string[][] = []
      while (idx < lines.length) {
        const rowLine = (lines[idx] ?? '').trim()
        if (!rowLine || !rowLine.includes('|')) break
        rows.push(splitTableCells(rowLine))
        idx += 1
      }
      const tableWrap = doc.createElement('div')
      tableWrap.className = 'together-su-md-table-wrap'
      const table = doc.createElement('table')
      table.className = 'together-su-md-table'
      const thead = doc.createElement('thead')
      const headRow = doc.createElement('tr')
      for (const cell of headers) {
        const th = doc.createElement('th')
        appendInlineNodes(doc, th, cell)
        headRow.appendChild(th)
      }
      thead.appendChild(headRow)
      table.appendChild(thead)
      if (rows.length > 0) {
        const tbody = doc.createElement('tbody')
        for (const row of rows) {
          const tr = doc.createElement('tr')
          for (let col = 0; col < headers.length; col += 1) {
            const td = doc.createElement('td')
            appendInlineNodes(doc, td, row[col] ?? '')
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        }
        table.appendChild(tbody)
      }
      tableWrap.appendChild(table)
      container.appendChild(tableWrap)
      continue
    }

    // Unordered or ordered list
    const ulMatch = UL_ITEM_RE.exec(rawLine)
    const olMatch = OL_ITEM_RE.exec(rawLine)
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch)
      const indent = ((ulMatch?.[1] ?? olMatch?.[1]) ?? '').replace(/\t/gu, '  ').length
      const parsed = parseList(doc, lines, idx, ordered, indent)
      container.appendChild(parsed.element)
      idx = parsed.nextIdx
      continue
    }

    // Paragraph (preserve intentional single line breaks inside release notes)
    const paraLines: string[] = [trimmed]
    idx += 1
    while (idx < lines.length && !isBlockStart(lines, idx)) {
      paraLines.push((lines[idx] ?? '').trim())
      idx += 1
    }
    const p = doc.createElement('p')
    p.className = 'together-su-md-p'
    paraLines.forEach((line, lineIdx) => {
      if (lineIdx > 0) p.appendChild(doc.createElement('br'))
      appendInlineNodes(doc, p, line)
    })
    container.appendChild(p)
  }
}

/**
 * Render Markdown release notes into a detached container element using safe DOM APIs.
 * @param markdown - Release note text in Markdown format.
 * @param doc - Target DOM document (defaults to global `document`).
 * @returns Container `<div class="together-su-md">` containing rendered blocks.
 */
export function renderReleaseMarkdown(markdown: string, doc: Document = document): HTMLDivElement {
  const root = doc.createElement('div')
  root.className = 'together-su-md'
  const normalized = markdown.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n').trim()
  if (!normalized) return root
  renderBlocks(doc, root, normalized.split('\n'))
  return root
}
