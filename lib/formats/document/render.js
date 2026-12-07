/**
 * OpenDocument and RTF rendering.
 *
 * `.odt` / `.ods` / `.odp` are ZIP containers holding `content.xml`; DSH's
 * builtin preview has no renderer for them, so the Host converts them to the
 * same sanitized HTML the preview panel already shows for other text. The HTML
 * is rendered inside the Sidebar's own document area, so it must be static:
 * no scripts, no external resources, and every text node escaped.
 *
 * RTF is handled by a small parser that understands the subset Word and
 * LibreOffice actually emit: groups, destinations to skip, character sets,
 * `\uN` escapes, bold/italic/underline runs, and paragraph breaks.
 */
import { readZipMember } from '../archive/zip.js'
import { childElements, descendants, firstChild, parseXml } from './xml.js'
import { suffixOf } from '../../kinds.js'
import { OOXML_KINDS, ooxmlToHtml } from './ooxml.js'

const ESCAPES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})

/** Escape text for HTML. */
export function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ESCAPES[char])
}

// ---- OpenDocument ---------------------------------------------------------

/** Attributes are namespaced (`text:style-name`); match on the local name. */
function attr(node, local) {
  if (node === undefined) return undefined
  if (node.attrs[local] !== undefined) return node.attrs[local]
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key.slice(key.indexOf(':') + 1) === local) return value
  }
  return undefined
}

/** Reserve closing tags before rendering children, so budget cuts stay valid. */
function odfWrap(context, open, close, render) {
  if (context.truncated) return ''
  const cost = open.length + close.length
  if (cost > context.remaining) { context.truncated = true; return '' }
  context.remaining -= cost
  return open + render() + close
}

function odfRaw(context, html) {
  if (context.truncated) return ''
  if (html.length > context.remaining) { context.truncated = true; return '' }
  context.remaining -= html.length
  return html
}

/** Escape bounded chunks, including a useful prefix of a huge text node. */
function odfText(context, text) {
  if (context.truncated) return ''
  const out = []
  for (let at = 0; at < text.length;) {
    let end = Math.min(text.length, at + 2048)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--
    const chunk = text.slice(at, end)
    at = end
    const escaped = escapeHtml(chunk)
    if (escaped.length <= context.remaining) {
      context.remaining -= escaped.length
      out.push(escaped)
      continue
    }
    let prefix = ''
    for (const char of chunk) {
      const escapedChar = escapeHtml(char)
      if (escapedChar.length > context.remaining) break
      prefix += escapedChar
      context.remaining -= escapedChar.length
    }
    out.push(prefix)
    context.truncated = true
    break
  }
  return out.join('')
}

/** Titles and note labels are small UI metadata, not unbounded text runs. */
function metadataText(node, limit = 4096) {
  let out = ''
  const visit = (item) => {
    if (item === undefined || out.length >= limit) return
    if (item.name === '#text') { out += (item.text ?? '').slice(0, limit - out.length); return }
    for (const child of item.children) {
      visit(child)
      if (out.length >= limit) break
    }
  }
  visit(node)
  return out.trim()
}

/** Collect notes now; render their bodies after the document if budget remains. */
function noteReference(node, context) {
  const number = context.notes.length + 1
  const isComment = node.name === 'office:annotation'
  const label = isComment ? `Comment ${number}` : (metadataText(firstChild(node, 'text:note-citation')) || String(number))
  context.notes.push({ label, node, isComment })
  return odfWrap(context, '<sup class="doc-note-ref">', '</sup>', () => odfText(context, `[${label}]`))
}

function paragraphHtml(node, tag, context) {
  const empty = node.children.length === 0 ? ' class="doc-empty"' : ''
  return odfWrap(context, `<${tag}${empty}>`, `</${tag}>`, () => inlineHtml(node, context))
}

function inlineHtml(node, context) {
  let out = ''
  for (const child of node.children) {
    if (context.truncated) break
    const local = child.name.slice(child.name.indexOf(':') + 1)
    if (child.name === '#text') out += odfText(context, child.text ?? '')
    else if (local === 's') {
      const count = Number.parseInt(attr(child, 'c') ?? '1', 10)
      out += odfRaw(context, ' '.repeat(Number.isFinite(count) && count > 0 && count < 200 ? count : 1))
    } else if (local === 'tab') out += odfRaw(context, ' ')
    else if (local === 'line-break') out += odfRaw(context, '<br>')
    else if (child.name === 'text:note' || child.name === 'office:annotation') out += noteReference(child, context)
    else if (local === 'a') out += odfWrap(context, '<span class="doc-link">', '</span>', () => inlineHtml(child, context))
    else out += inlineHtml(child, context)
  }
  return out
}

/** `text:h` maps to `h1`–`h6` by its outline level. */
function headingTag(node) {
  const level = Number.parseInt(attr(node, 'outline-level') ?? '1', 10)
  const safe = Number.isFinite(level) ? Math.min(6, Math.max(1, level)) : 1
  return `h${safe}`
}

function odfBodyHtml(body, context) {
  const out = []
  for (const node of body?.children ?? []) {
    if (context.truncated) break
    const local = node.name.slice(node.name.indexOf(':') + 1)
    if (local === 'h') out.push(paragraphHtml(node, headingTag(node), context))
    else if (local === 'p') out.push(paragraphHtml(node, 'p', context))
    else if (local === 'list') out.push(listHtml(node, context))
    else if (local === 'section' || local === 'frame' || local === 'text-box' || local === 'index-body') out.push(odfBodyHtml(node, context))
    else if (local === 'table') out.push(tableHtml(node, context))
    else if (node.name === 'office:annotation' || node.name === 'text:note') out.push(odfWrap(context, '<p>', '</p>', () => noteReference(node, context)))
  }
  return out.join('')
}

function listHtml(node, context) {
  return odfWrap(context, '<ul>', '</ul>', () => {
    const items = []
    for (const item of node.children) {
      if (context.truncated) break
      if (item.name.slice(item.name.indexOf(':') + 1) !== 'list-item') continue
      items.push(odfWrap(context, '<li>', '</li>', () => odfBodyHtml(item, context)))
    }
    return items.join('')
  })
}

function* tableRows(node) {
  for (const child of node.children) {
    if (child.name === 'table:table-row') yield child
    else if (['table:table-header-rows', 'table:table-rows', 'table:table-row-group'].includes(child.name)) yield* tableRows(child)
  }
}

function repeatCount(node, attribute) {
  const value = Number(attr(node, attribute) ?? '1')
  return Number.isSafeInteger(value) && value > 0 ? value : 1
}

// The first copy was charged while rendering. Bound extra copies by both the
// shared HTML budget and the independent table expansion limits.
function expandTableHtml(html, count, context) {
  if (html === '') return ''
  const allowed = Math.max(0, Math.min(count, context.tableItems, Math.floor(context.tableChars / html.length), 1 + Math.floor(context.remaining / html.length)))
  context.tableItems -= allowed
  context.tableChars -= allowed * html.length
  context.remaining -= Math.max(0, allowed - 1) * html.length
  if (allowed < count) context.truncated = true
  return html.repeat(allowed)
}

function tableHtml(node, context) {
  return odfWrap(context, '<table class="doc-table">', '</table>', () => {
    const rows = []
    for (const row of tableRows(node)) {
      if (context.truncated) break
      const rowHtml = odfWrap(context, '<tr>', '</tr>', () => {
        const cells = []
        for (const cell of row.children) {
          if (context.truncated) break
          const local = cell.name.slice(cell.name.indexOf(':') + 1)
          if (local !== 'table-cell' && local !== 'covered-table-cell') continue
          const span = Number.parseInt(attr(cell, 'number-columns-spanned') ?? '1', 10)
          const attribute = Number.isFinite(span) && span > 1 ? ` colspan="${Math.min(span, 50)}"` : ''
          const html = odfWrap(context, `<td${attribute}>`, '</td>', () => odfBodyHtml(cell, context))
          cells.push(expandTableHtml(html, repeatCount(cell, 'number-columns-repeated'), context))
        }
        return cells.join('')
      })
      rows.push(expandTableHtml(rowHtml, repeatCount(row, 'number-rows-repeated'), context))
    }
    return rows.join('')
  })
}

/** Render a parsed ODF `content.xml` for the requested kind. */
function odfContentHtml(root, kind, context) {
  const body = descendants(root, 'office:body')[0]
  if (body === undefined) return odfRaw(context, '<p class="doc-empty"></p>')
  if (kind === 'ods' || kind === 'fods') {
    const spreadsheet = descendants(body, 'office:spreadsheet')[0]
    const sheets = childElements(spreadsheet, 'table:table')
    if (sheets.length === 0) return odfRaw(context, '<p class="doc-empty"></p>')
    const out = []
    for (const sheet of sheets) {
      if (context.truncated) break
      out.push(odfWrap(context, '<section class="doc-sheet">', '</section>', () => {
        const name = attr(sheet, 'name')
        const head = name === undefined ? '' : odfWrap(context, '<h2>', '</h2>', () => odfText(context, name))
        return head + tableHtml(sheet, context)
      }))
    }
    return out.join('')
  }
  if (kind === 'odp' || kind === 'fodp') {
    const pages = []
    for (const page of descendants(body, 'draw:page')) {
      if (context.truncated) break
      pages.push(odfWrap(context, '<section class="doc-slide">', '</section>', () => {
        const title = odfWrap(context, '<h2>', '</h2>', () => odfText(context, attr(page, 'name') ?? ''))
        return title + odfBodyHtml(page, context)
      }))
    }
    return pages.join('')
  }
  const text = descendants(body, 'office:text')[0]
  return odfBodyHtml(text ?? body, context)
}

function odfNotesHtml(context) {
  if (context.notes.length === 0 || context.truncated) return ''
  return odfWrap(context, '<section class="doc-notes">', '</section>', () => {
    const out = [odfRaw(context, '<h2>Notes and comments</h2>')]
    // Rendering a note can append nested notes to this queue.
    for (let i = 0; i < context.notes.length && !context.truncated; i++) {
      const { label, node, isComment } = context.notes[i]
      out.push(odfWrap(context, '<section class="doc-note">', '</section>', () => {
        const head = odfWrap(context, '<h3>', '</h3>', () => odfText(context, `[${label}]`))
        const metadata = isComment ? [metadataText(firstChild(node, 'dc:creator')), metadataText(firstChild(node, 'dc:date'))].filter(Boolean).join(' — ') : ''
        const meta = metadata ? odfWrap(context, '<p class="doc-note-meta">', '</p>', () => odfText(context, metadata)) : ''
        return head + meta + odfBodyHtml(isComment ? node : firstChild(node, 'text:note-body'), context)
      }))
    }
    return out.join('')
  })
}

/**
 * Convert an ODF document into preview HTML.
 * @param {Uint8Array} bytes the whole `.odt`/`.ods`/`.odp` file
 * @param {string} name filename, used for the kind and the title
 * @param {{ maxHtmlChars?: number }} [options] bound generated HTML while retaining closed containers
 * @returns {{ title: string, html: string, truncated?: boolean }}
 */
export function odfToHtml(bytes, name, options) {
  const kind = suffixOf(name)
  const flat = ['fodt', 'fods', 'fodp'].includes(kind)
  if (flat && bytes.length > 64 * 1024 * 1024) throw new Error('OpenDocument XML exceeds 64 MiB')
  const content = flat ? bytes : readZipMember(bytes, 'content.xml', { maxBytes: 64 * 1024 * 1024 })
  if (content === undefined) throw new Error('content.xml is missing; the file is not an OpenDocument package')
  const xml = new TextDecoder('utf-8').decode(content)
  const root = parseXml(xml, { truncateAtNodeLimit: true })
  const meta = descendants(root, 'office:meta')[0]
  const title = metadataText(firstChild(meta, 'dc:title'))
  const context = { notes: [], remaining: options?.maxHtmlChars ?? Infinity, tableItems: 100000, tableChars: 8 * 1024 * 1024, truncated: false }
  const bodyHtml = odfContentHtml(root, kind, context)
  const notesHtml = odfNotesHtml(context)
  return {
    title: title !== undefined && title !== '' ? title : name,
    html: bodyHtml + notesHtml,
    ...(context.truncated || root.truncated ? { truncated: true } : {}),
  }
}

// ---- RTF ------------------------------------------------------------------

/** Destinations whose groups are not document text. */
const SKIP = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl',
  'headerr', 'footerl', 'footerr', 'listtable', 'listoverridetable', 'rsidtbl', 'generator',
  'xmlnstbl', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'filetbl',
  'revtbl', 'pgptbl', 'pnseclvl', 'field', 'fldinst', 'bkmkstart', 'bkmkend', 'xe', 'tc',
])

/** Codepages used by the `\ansicpg` control word. */
const CODEPAGES = { 1252: 'windows-1252', 1251: 'windows-1251', 1250: 'windows-1250', 1253: 'windows-1253', 1254: 'windows-1254', 1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258', 874: 'windows-874', 437: 'ibm437', 850: 'ibm850', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' }

/**
 * Convert RTF into preview HTML.
 * @param {Uint8Array} bytes
 * @param {string} name
 * @param {{ maxHtmlChars?: number }} [options] stop converting once this much HTML exists
 * @returns {{ title: string, html: string, truncated?: boolean }}
 */
export function rtfToHtml(bytes, name, options) {
  const budget = options?.maxHtmlChars ?? Infinity
  // Buffer's latin1 is a byte-preserving view of the source alphabet. WHATWG
  // TextDecoder('latin1') aliases Windows-1252 and would change bytes 80–9F
  // before the document's declared codepage gets a chance to decode them.
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  let at = 0
  let produced = 7 // the outer <p></p>
  let truncated = budget < produced
  const out = []
  const stack = []
  let state = { bold: false, italic: false, underline: false, skip: false }
  let codepage = 'windows-1252'
  let unicodeSkip = 1
  let fallbackLeft = 0
  let pending = []
  let decoder

  const emit = (html) => {
    if (state.skip || truncated) return
    if (produced + html.length > budget) { truncated = true; return }
    out.push(html)
    produced += html.length
  }
  const push = (text) => {
    if (text === '' || state.skip || truncated) return
    const wrap = (value) => {
      if (state.bold) value = `<strong>${value}</strong>`
      if (state.italic) value = `<em>${value}</em>`
      if (state.underline) value = `<u>${value}</u>`
      return value
    }
    const html = wrap(escapeHtml(text))
    if (produced + html.length <= budget) { emit(html); return }
    // Keep a useful prefix even when one paragraph exceeds the entire budget.
    // Input chunks are bounded, so neither escaping nor this prefix walk can
    // materialise a huge intermediate string before the budget is checked.
    const room = budget - produced - wrap('').length
    let prefix = ''
    for (const char of text) {
      const escaped = escapeHtml(char)
      if (prefix.length + escaped.length > room) break
      prefix += escaped
    }
    if (prefix !== '') emit(wrap(prefix))
    truncated = true
  }
  const flushBytes = (final = true) => {
    if (pending.length > 0 || (final && decoder)) {
      if (!decoder) {
        try { decoder = new TextDecoder(codepage) } catch { decoder = new TextDecoder('windows-1252') }
      }
      push(decoder.decode(Uint8Array.from(pending), { stream: !final }))
      pending = []
    }
    if (final) decoder = undefined
  }
  const pushByte = (byte) => {
    if (fallbackLeft > 0) { fallbackLeft--; return }
    if (state.skip || truncated) return
    pending.push(byte)
    if (pending.length >= 2048) flushBytes(false)
  }

  while (at < source.length && !truncated) {
    const char = source[at]
    if (char === '{') {
      flushBytes()
      if (stack.length >= 4096) throw new Error('RTF group nesting exceeds preview limit')
      stack.push({ ...state, unicodeSkip, codepage })
      fallbackLeft = 0
      at++
      continue
    }
    if (char === '}') {
      flushBytes()
      fallbackLeft = 0
      const previous = stack.pop()
      if (previous !== undefined) {
        unicodeSkip = previous.unicodeSkip
        codepage = previous.codepage
        state = { ...previous }
      }
      at++
      continue
    }
    if (char === '\\') {
      const next = source[at + 1]
      if (next === undefined) break
      if (next === "'") {
        // `\'hh` — one byte in the current codepage.
        const byte = Number.parseInt(source.slice(at + 2, at + 4), 16)
        if (Number.isFinite(byte)) pushByte(byte)
        at += 4
        continue
      }
      if (next === '\\' || next === '{' || next === '}') {
        pushByte(next.charCodeAt(0))
        at += 2
        continue
      }
      flushBytes()
      if (next === '*') {
        // An ignorable destination starts in this group, not the next one.
        state.skip = true
        at += 2
        continue
      }
      if (next === '~') {
        if (fallbackLeft > 0) fallbackLeft--
        else push('\u00a0')
        at += 2
        continue
      }
      if (next === '-' || next === '_' || next === '|') {
        if (fallbackLeft > 0) fallbackLeft--
        at += 2
        continue
      }
      // Control word: letters, optional signed parameter, optional space.
      let cursor = at + 1
      const wordStart = cursor
      while (cursor < source.length && /[a-zA-Z]/.test(source[cursor])) cursor++
      const word = source.slice(wordStart, cursor)
      let parameter
      const numberStart = cursor
      if (source[cursor] === '-') cursor++
      while (cursor < source.length && /[0-9]/.test(source[cursor])) cursor++
      if (cursor > numberStart) parameter = Number.parseInt(source.slice(numberStart, cursor), 10)
      if (source[cursor] === ' ') cursor++
      at = cursor
      if (word === '') continue
      if (SKIP.has(word)) {
        state.skip = true
        continue
      }
      if (word === 'bin' && parameter > 0) {
        at = Math.min(source.length, at + parameter)
        if (fallbackLeft > 0) fallbackLeft--
        continue
      }
      if (fallbackLeft > 0) { fallbackLeft--; continue }
      switch (word) {
        case 'ansicpg':
          if (parameter !== undefined && CODEPAGES[parameter] !== undefined) codepage = CODEPAGES[parameter]
          break
        case 'uc':
          unicodeSkip = parameter !== undefined && parameter >= 0 ? Math.min(parameter, 4) : 1
          break
        case 'u': {
          if (parameter === undefined) break
          const code = parameter < 0 ? parameter + 65536 : parameter
          push(String.fromCharCode(code))
          // Fallback can be raw bytes, escaped delimiters, or \'hh bytes.
          fallbackLeft = unicodeSkip
          break
        }
        case 'b':
          state.bold = parameter === undefined || parameter !== 0
          break
        case 'i':
          state.italic = parameter === undefined || parameter !== 0
          break
        case 'ul':
          state.underline = parameter === undefined || parameter !== 0
          break
        case 'ulnone':
          state.underline = false
          break
        case 'plain':
          state.bold = false
          state.italic = false
          state.underline = false
          break
        case 'par':
        case 'line':
        case 'sect':
        case 'page':
          emit('</p>\n<p>')
          break
        case 'tab':
          push('\u00a0\u00a0\u00a0\u00a0')
          break
        case 'emdash':
          push('\u2014')
          break
        case 'endash':
          push('\u2013')
          break
        case 'lquote':
          push('\u2018')
          break
        case 'rquote':
          push('\u2019')
          break
        case 'ldblquote':
          push('\u201c')
          break
        case 'rdblquote':
          push('\u201d')
          break
        case 'bullet':
          push('\u2022')
          break
        case 'cell':
        case 'row':
          emit(' ')
          break
        default:
          break
      }
      continue
    }
    if (char === '\r' || char === '\n') {
      at++
      continue
    }
    if (char === '\t') {
      flushBytes()
      if (fallbackLeft > 0) fallbackLeft--
      else push('\u00a0\u00a0\u00a0\u00a0')
      at++
      continue
    }
    pushByte(source.charCodeAt(at))
    at++
  }
  flushBytes()

  const body = out.join('').replace(/(<p>\s*<\/p>\s*)+/g, '').trim()
  return { title: name, html: budget < 7 ? '' : `<p>${body}</p>`, ...(truncated ? { truncated: true } : {}) }
}

/** Closing tags a long document can be cut after without splitting an element. */
const CUT_AFTER = ['</p>', '</tr>', '</li>', '</section>']

/**
 * Shorten rendered HTML to about `limit` characters, cutting after a block.
 * Containers left open by the cut are closed by the HTML parser.
 * @returns {{ html: string, truncated: boolean }}
 */
export function clipHtml(html, limit) {
  if (html.length <= limit) return { html, truncated: false }
  let end = 0
  for (const tag of CUT_AFTER) {
    const at = html.lastIndexOf(tag, limit - tag.length)
    if (at !== -1) end = Math.max(end, at + tag.length)
  }
  // No block boundary at all: cut after the last complete tag instead.
  if (end === 0) end = html.lastIndexOf('>', limit - 1) + 1
  return { html: html.slice(0, end), truncated: true }
}

/**
 * Convert a document this plugin owns into preview HTML.
 * @param {Uint8Array} bytes
 * @param {string} name
 * @param {{ maxHtmlChars?: number }} [options] longer documents are cut after a block and flagged
 * @returns {{ title: string, html: string, truncated?: boolean }}
 */
export function documentToHtml(bytes, name, options) {
  const limit = options?.maxHtmlChars ?? Infinity
  const kind = suffixOf(name)
  const rendered = OOXML_KINDS[kind] ? ooxmlToHtml(bytes, name, OOXML_KINDS[kind], options)
    : kind === 'rtf' ? rtfToHtml(bytes, name, { maxHtmlChars: limit }) : odfToHtml(bytes, name, { maxHtmlChars: limit })
  const clipped = clipHtml(rendered.html, limit)
  const truncated = rendered.truncated === true || clipped.truncated
  return { title: rendered.title, html: clipped.html, ...(truncated ? { truncated: true } : {}) }
}
