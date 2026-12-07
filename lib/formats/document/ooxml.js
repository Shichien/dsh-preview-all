/** Static OOXML text preview. Relationships resolve only to ZIP members; VBA is never read. */
import { posix } from 'node:path'
import { listArchive, readArchiveEntry } from '../archive/zip.js'
import { childElements, parseXml, textOf } from './xml.js'

export const OOXML_KINDS = Object.freeze({
  docm: 'word', dotm: 'word', dotx: 'word',
  xlsm: 'sheet', xltm: 'sheet', xltx: 'sheet',
  pptm: 'slide', potm: 'slide', potx: 'slide', ppsm: 'slide', ppsx: 'slide',
})
const local = (node) => node.name.slice(node.name.indexOf(':') + 1)
const children = (node, name) => childElements(node).filter((child) => local(child) === name)
const first = (node, name) => children(node, name)[0]
const attr = (node, name) => Object.entries(node?.attrs ?? {}).find(([key]) => key.split(':').at(-1) === name)?.[1]
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
function* all(node, name) {
  for (const child of childElements(node)) {
    if (local(child) === name) yield child
    yield* all(child, name)
  }
}

function targetPath(source, target) {
  if (!target || /[\\?#\u0000-\u001f]/.test(target) || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) throw new Error('Invalid OOXML relationship target')
  let decoded
  try { decoded = decodeURIComponent(target) } catch { throw new Error('Invalid OOXML relationship target encoding') }
  if (/[\\?#\u0000-\u001f]/.test(decoded) || /^[a-z][a-z0-9+.-]*:/i.test(decoded) || decoded.startsWith('//')) throw new Error('Invalid OOXML relationship target')
  const resolved = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(source), decoded))
  if (resolved === '..' || resolved.startsWith('../')) throw new Error('OOXML relationship escapes package')
  return resolved
}

function packageReader(bytes) {
  const listed = listArchive(bytes, 'package.zip')
  if (listed.format !== 'zip' || listed.note) throw new Error('Incomplete OOXML ZIP package')
  const entries = new Map()
  for (const entry of listed.entries) {
    if (entries.has(entry.name)) throw new Error('Duplicate OOXML package member')
    entries.set(entry.name, entry)
  }
  let total = 0
  const cache = new Map()
  const read = (path, optional = false) => {
    if (cache.has(path)) return cache.get(path)
    const entry = entries.get(path)
    if (!entry) {
      if (optional) return undefined
      throw new Error(`OOXML part is missing: ${path}`)
    }
    const data = readArchiveEntry(bytes, 'package.zip', entry, { maxBytes: Math.min(16 * 1024 * 1024, 64 * 1024 * 1024 - total) })
    total += data.length
    if (total > 64 * 1024 * 1024) throw new Error('OOXML expanded XML exceeds 64 MiB')
    const source = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('OOXML XML declarations are unsupported')
    const root = parseXml(source)
    cache.set(path, root)
    return root
  }
  const relationships = (source) => {
    const path = source === '' ? '_rels/.rels' : posix.join(posix.dirname(source), '_rels', `${posix.basename(source)}.rels`)
    const root = read(path, true)
    const result = new Map()
    for (const relation of all(root, 'Relationship')) {
      const id = attr(relation, 'Id')
      if (!id || result.has(id)) throw new Error('Invalid OOXML relationship id')
      result.set(id, {
        type: attr(relation, 'Type')?.split('/').at(-1),
        // External URLs are never resolved, fetched, or emitted into HTML.
        path: attr(relation, 'TargetMode')?.toLowerCase() === 'external' ? undefined : targetPath(source, attr(relation, 'Target')),
      })
    }
    return result
  }
  return { read, relationships }
}

function writer(limit) {
  const chunks = []
  let count = 0
  return {
    truncated: false,
    add(value) {
      if (this.truncated) return
      if (count + value.length > limit) { this.truncated = true; return }
      chunks.push(value)
      count += value.length
    },
    html: () => chunks.join(''),
  }
}

function wordInline(node) {
  let html = ''
  for (const child of childElements(node)) {
    const name = local(child)
    if (name === 't') html += escape(textOf(child))
    else if (name === 'tab') html += '    '
    else if (name === 'br' || name === 'cr') html += '<br>'
    else if (['footnoteReference', 'endnoteReference', 'commentReference'].includes(name)) html += `<sup>[${escape(name.replace('Reference', ''))} ${escape(attr(child, 'id') ?? '')}]</sup>`
    else if (!['del', 'moveFrom', 'instrText', 'pPr', 'rPr'].includes(name)) html += wordInline(child)
  }
  return html
}
function wordBlocks(node, out) {
  for (const child of childElements(node)) {
    if (out.truncated) break
    const name = local(child)
    if (name === 'p') out.add(`<p>${wordInline(child)}</p>`)
    else if (name === 'tbl') {
      out.add('<table class="doc-table">')
      for (const row of children(child, 'tr')) {
        if (out.truncated) break
        out.add('<tr>')
        for (const cell of children(row, 'tc')) {
          if (out.truncated) break
          out.add('<td>')
          wordBlocks(cell, out)
          out.add('</td>')
        }
        out.add('</tr>')
      }
      out.add('</table>')
    } else if (!['del', 'moveFrom', 'sectPr', 'tblPr', 'tcPr'].includes(name)) wordBlocks(child, out)
  }
}
function renderWord(pkg, main, root, out) {
  const document = first(root, 'document')
  const body = first(document, 'body')
  if (!body) throw new Error('OOXML Word body is missing')
  wordBlocks(body, out)
  for (const relation of pkg.relationships(main).values()) {
    if (out.truncated) break
    if (!['footnotes', 'endnotes', 'comments'].includes(relation.type) || !relation.path) continue
    const part = pkg.read(relation.path)
    out.add(`<section><h2>${escape(relation.type)}</h2>`)
    const element = relation.type === 'comments' ? 'comment' : relation.type.slice(0, -1)
    for (const note of all(part, element)) {
      if (out.truncated) break
      if (attr(note, 'type') === 'separator' || attr(note, 'type') === 'continuationSeparator') continue
      out.add(`<section><h3>[${element} ${escape(attr(note, 'id') ?? '')}]</h3>`)
      const metadata = [attr(note, 'author'), attr(note, 'date')].filter(Boolean)
      if (metadata.length) out.add(`<p>${escape(metadata.join(' — '))}</p>`)
      wordBlocks(note, out)
      out.add('</section>')
    }
    out.add('</section>')
  }
}

function stringRuns(node) {
  let result = ''
  for (const child of childElements(node)) {
    if (local(child) === 't') result += textOf(child)
    else if (local(child) === 'r') result += stringRuns(child)
  }
  return result
}
function columnIndex(reference) {
  const match = /^([A-Z]+)[1-9]\d*$/.exec(reference ?? '')
  if (!match) return undefined
  let index = 0
  for (const char of match[1]) index = index * 26 + char.charCodeAt(0) - 64
  if (index > 16384) throw new Error('OOXML cell column exceeds worksheet bounds')
  return index
}
function renderSheets(pkg, main, root, out) {
  const workbook = first(root, 'workbook')
  if (!workbook) throw new Error('OOXML workbook is missing')
  const relations = pkg.relationships(main)
  const stringsRelation = [...relations.values()].find((relation) => relation.type === 'sharedStrings' && relation.path)
  const strings = stringsRelation ? [...all(pkg.read(stringsRelation.path), 'si')].map(stringRuns) : []
  let cellsLeft = 100000
  for (const sheet of children(first(workbook, 'sheets'), 'sheet')) {
    if (out.truncated) break
    const relation = relations.get(attr(sheet, 'id'))
    if (!relation?.path) throw new Error('OOXML worksheet relationship is missing or external')
    out.add(`<section class="doc-sheet"><h2>${escape(attr(sheet, 'name') ?? '')}</h2>`)
    if (relation.type !== 'worksheet') {
      out.add('<p>Non-worksheet sheet content is not supported.</p></section>')
      continue
    }
    const worksheet = first(pkg.read(relation.path), 'worksheet')
    if (!worksheet) throw new Error('OOXML worksheet is missing')
    out.add('<table class="doc-table">')
    for (const row of children(first(worksheet, 'sheetData'), 'row')) {
      if (out.truncated) break
      out.add(`<tr><th>${escape(attr(row, 'r') ?? '')}</th>`)
      let previous = 0
      for (const cell of children(row, 'c')) {
        if (out.truncated) break
        const reference = attr(cell, 'r')
        const column = columnIndex(reference) ?? previous + 1
        if (column <= previous) throw new Error('OOXML cells are not in column order')
        while (previous + 1 < column && !out.truncated) {
          if (--cellsLeft < 0) { out.truncated = true; break }
          out.add('<td></td>')
          previous++
        }
        if (--cellsLeft < 0) { out.truncated = true; break }
        const type = attr(cell, 't')
        const value = textOf(first(cell, 'v'))
        const formula = textOf(first(cell, 'f'))
        let text = value
        if (type === 's') {
          if (!/^\d+$/.test(value) || strings[Number(value)] === undefined) throw new Error('OOXML shared string index is invalid')
          text = strings[Number(value)]
        } else if (type === 'inlineStr') text = stringRuns(first(cell, 'is'))
        else if (type === 'b') text = value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : value
        if (!value && formula && type !== 'inlineStr') text = `=${formula} (cached value unavailable)`
        out.add(`<td${reference ? ` title="${escape(reference)}"` : ''}>${escape(text)}</td>`)
        previous = column
      }
      out.add('</tr>')
    }
    out.add('</table></section>')
  }
}

function drawingBlocks(node, out) {
  for (const child of childElements(node)) {
    if (out.truncated) break
    const name = local(child)
    if (name === 'p') out.add(`<p>${wordInline(child)}</p>`)
    else if (name === 'tbl') {
      out.add('<table class="doc-table">')
      for (const row of children(child, 'tr')) {
        if (out.truncated) break
        out.add('<tr>')
        for (const cell of children(row, 'tc')) {
          if (out.truncated) break
          out.add('<td>')
          drawingBlocks(cell, out)
          out.add('</td>')
        }
        out.add('</tr>')
      }
      out.add('</table>')
    } else drawingBlocks(child, out)
  }
}
function renderSlides(pkg, main, root, out) {
  const presentation = first(root, 'presentation')
  if (!presentation) throw new Error('OOXML presentation is missing')
  const relations = pkg.relationships(main)
  let index = 0
  for (const slide of children(first(presentation, 'sldIdLst'), 'sldId')) {
    if (out.truncated) break
    // sldId has both an unqualified numeric id and a relationship r:id.
    const id = Object.entries(slide.attrs).find(([key]) => key.endsWith(':id'))?.[1]
    const relation = relations.get(id)
    if (!relation?.path || relation.type !== 'slide') throw new Error('OOXML slide relationship is missing or external')
    const slideRoot = first(pkg.read(relation.path), 'sld')
    if (!slideRoot) throw new Error('OOXML slide is missing')
    out.add(`<section class="doc-slide"><h2>Slide ${++index}</h2>`)
    drawingBlocks(slideRoot, out)
    for (const notes of pkg.relationships(relation.path).values()) {
      if (out.truncated) break
      if (notes.type !== 'notesSlide' || !notes.path) continue
      out.add('<section><h3>Speaker notes</h3>')
      drawingBlocks(pkg.read(notes.path), out)
      out.add('</section>')
    }
    out.add('</section>')
  }
}

export function ooxmlToHtml(bytes, name, kind, options) {
  const pkg = packageReader(bytes)
  const main = [...pkg.relationships('').values()].find((relation) => relation.type === 'officeDocument')
  if (!main?.path) throw new Error('OOXML officeDocument relationship is missing or external')
  const out = writer(Math.min(options?.maxHtmlChars ?? 1024 * 1024, 8 * 1024 * 1024))
  const root = pkg.read(main.path)
  if (kind === 'word') renderWord(pkg, main.path, root, out)
  else if (kind === 'sheet') renderSheets(pkg, main.path, root, out)
  else if (kind === 'slide') renderSlides(pkg, main.path, root, out)
  else throw new Error('Unsupported OOXML document kind')
  return { title: name, html: out.html(), ...(out.truncated ? { truncated: true } : {}) }
}
