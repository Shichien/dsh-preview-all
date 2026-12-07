import test from 'node:test'
import assert from 'node:assert/strict'
import { documentToHtml } from '../lib/formats/document/render.js'
import { OOXML_KINDS } from '../lib/formats/document/ooxml.js'
import archive from '../lib/formats/archive/manifest.js'
import document from '../lib/formats/document/manifest.js'
import { html as renderTask } from '../lib/formats/document/tasks.js'

function zip(files) {
  const locals = [], central = []
  let offset = 0
  for (const [filename, source] of Object.entries(files)) {
    const name = Buffer.from(filename), data = Buffer.from(source)
    const local = Buffer.alloc(30), directory = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50)
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    directory.writeUInt32LE(0x02014b50)
    directory.writeUInt32LE(data.length, 20); directory.writeUInt32LE(data.length, 24); directory.writeUInt16LE(name.length, 28); directory.writeUInt32LE(offset, 42)
    locals.push(local, name, data); central.push(directory, name)
    offset += local.length + name.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(Buffer.concat(central).length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...central, end])
}
const rels = (...items) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target, mode]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`
const paragraph = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const word = {
  '_rels/.rels': rels(['main', 'officeDocument', 'custom/main.xml']),
  'custom/main.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraph('Hello &lt;script&gt;')}<w:tbl><w:tr><w:tc>${paragraph('Table cell')}</w:tc></w:tr></w:tbl><w:p><w:r><w:t>Marked</w:t><w:footnoteReference w:id="2"/></w:r><w:hyperlink r:id="outside"><w:r><w:t>Safe link text</w:t></w:r></w:hyperlink></w:p><w:del>${paragraph('Deleted text')}</w:del></w:body></w:document>`,
  'custom/_rels/main.xml.rels': rels(['notes', 'footnotes', '../notes/foot.xml'], ['comments', 'comments', '../notes/comments.xml'], ['outside', 'hyperlink', 'https://example.invalid/private', 'External'], ['macro', 'vbaProject', '../vbaProject.bin']),
  'notes/foot.xml': `<w:footnotes><w:footnote w:type="separator" w:id="-1">${paragraph('separator')}</w:footnote><w:footnote w:id="2">${paragraph('Footnote body')}</w:footnote></w:footnotes>`,
  'notes/comments.xml': `<w:comments><w:comment w:id="3" w:author="A &amp; B" w:date="2026-12-04">${paragraph('Review body')}</w:comment></w:comments>`,
  'vbaProject.bin': 'macro content must never appear',
}
const sheets = {
  '_rels/.rels': rels(['main', 'officeDocument', 'book/main.xml']),
  'book/main.xml': '<workbook><sheets><sheet name="Second &amp; &lt;x&gt;" sheetId="2" r:id="rB"/><sheet name="First" sheetId="1" r:id="rA"/></sheets></workbook>',
  'book/_rels/main.xml.rels': rels(['rA', 'worksheet', 'sheets/a.xml'], ['rB', 'worksheet', 'sheets/b.xml'], ['strings', 'sharedStrings', '../strings.xml']),
  'strings.xml': '<sst><si><r><t>Rich </t></r><r><t>&lt;shared&gt;</t></r><rPh><t>phonetic omitted</t></rPh></si></sst>',
  'book/sheets/b.xml': '<worksheet><sheetData><row r="5"><c r="A5" t="s"><v>0</v></c><c r="C5" t="b"><v>1</v></c><c r="D5"><f>1+2</f><v>3</v></c><c r="E5"><f>SUM(A1:A4)</f></c></row></sheetData></worksheet>',
  'book/sheets/a.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Inline &amp; safe</t></is></c><c r="B1" t="e"><v>#DIV/0!</v></c></row></sheetData></worksheet>',
}
const slide = (text) => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp><p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Table ${text}</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>`
const slides = {
  '_rels/.rels': rels(['main', 'officeDocument', 'presentation/main.xml']),
  'presentation/main.xml': '<p:presentation><p:sldIdLst><p:sldId id="500" r:id="rB"/><p:sldId id="400" r:id="rA"/></p:sldIdLst></p:presentation>',
  'presentation/_rels/main.xml.rels': rels(['rA', 'slide', 'slides/a.xml'], ['rB', 'slide', 'slides/b.xml']),
  'presentation/slides/a.xml': slide('Alpha'),
  'presentation/slides/b.xml': slide('Beta'),
  'presentation/slides/_rels/b.xml.rels': rels(['notes', 'notesSlide', '../../notes.xml']),
  'notes.xml': '<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Speaker &lt;notes&gt;</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
}

test('Word follows custom package relationships, retains tables/notes and ignores macros/external links', () => {
  const { html } = documentToHtml(zip(word), 'sample.docm')
  assert.match(html, /Hello &lt;script&gt;/)
  assert.match(html, /<table class="doc-table"><tr><td><p>Table cell/)
  assert.match(html, /\[footnote 2\]/)
  assert.match(html, /Footnote body/)
  assert.match(html, /A &amp; B — 2026-12-04/)
  assert.match(html, /Safe link text/)
  assert.doesNotMatch(html, /macro content|https:|Deleted text|separator|<script>/)
})
test('Excel preserves workbook order, sparse columns, shared/inline strings and cached formula values', () => {
  const { html } = documentToHtml(zip(sheets), 'sample.xlsm')
  assert.ok(html.indexOf('Second &amp; &lt;x&gt;') < html.indexOf('<h2>First</h2>'))
  assert.match(html, /Rich &lt;shared&gt;<\/td><td><\/td><td title="C5">TRUE/)
  assert.match(html, /<td title="D5">3<\/td>/)
  assert.match(html, /=SUM\(A1:A4\) \(cached value unavailable\)/)
  assert.match(html, /Inline &amp; safe/)
  assert.match(html, /#DIV\/0!/)
  assert.doesNotMatch(html, /phonetic omitted/)
})
test('PowerPoint follows sldId order and retains text, tables and speaker notes', () => {
  const { html } = documentToHtml(zip(slides), 'sample.pptm')
  assert.ok(html.indexOf('<p>Beta</p>') < html.indexOf('<p>Alpha</p>'))
  assert.match(html, /<table class="doc-table"><tr><td><p>Table Beta/)
  assert.match(html, /Speaker &lt;notes&gt;/)
  assert.equal((html.match(/class="doc-slide"/g) ?? []).length, 2)
})
for (const [extension, kind] of Object.entries(OOXML_KINDS)) {
  test(`${extension} is migrated and has a working renderer`, () => {
    assert.ok(document.extensions.includes(extension))
    assert.ok(!archive.extensions.includes(extension))
    const html = documentToHtml(zip(kind === 'word' ? word : kind === 'sheet' ? sheets : slides), `sample.${extension}`).html
    assert.ok(html.length > 100)
  })
}
test('external main parts and traversal are rejected without loading external resources', () => {
  for (const [target, mode] of [['https://example.invalid/main.xml', 'External'], ['../../outside.xml'], ['%2e%2e/outside.xml'], ['https://example.invalid/main.xml']]) {
    assert.throws(() => documentToHtml(zip({ '_rels/.rels': rels(['main', 'officeDocument', target, mode]) }), 'bad.docm'), /relationship|escapes/)
  }
})
test('broken required parts and invalid shared strings fail explicitly', () => {
  assert.throws(() => documentToHtml(zip({ ...word, 'custom/main.xml': '<wrong/>' }), 'bad.docm'), /body is missing/)
  assert.throws(() => documentToHtml(zip({ ...sheets, 'strings.xml': '<sst/>' }), 'bad.xlsm'), /shared string index/)
  assert.throws(() => documentToHtml(zip({ ...slides, 'presentation/_rels/main.xml.rels': rels(['rB', 'slide', 'https://example.invalid/x', 'External']) }), 'bad.pptm'), /missing or external/)
})
test('OOXML retains all-space text runs and task failures remain actionable', () => {
  const source = '<w:document><w:body><w:p><w:r><w:t>A</w:t></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r><w:r><w:t>B</w:t></w:r></w:p></w:body></w:document>'
  assert.match(documentToHtml(zip({ ...word, 'custom/main.xml': source }), 'space.docm').html, /<p>A B<\/p>/)
  const result = renderTask(zip({ '_rels/.rels': rels(['main', 'officeDocument', 'missing.xml']) }), { path: 'broken.docm', maxHtmlChars: 1000 })
  assert.match(result.failure.message, /part is missing/)
})

test('OOXML output budget marks truncation and stops before loading later sheets', () => {
  const files = { ...sheets }
  delete files['book/sheets/a.xml']
  const result = documentToHtml(zip(files), 'limited.xlsm', { maxHtmlChars: 100 })
  assert.equal(result.truncated, true)
  assert.ok(result.html.length <= 100)
})
