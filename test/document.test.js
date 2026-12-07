import test from 'node:test'
import assert from 'node:assert/strict'
import { documentToHtml, rtfToHtml } from '../lib/formats/document/render.js'
import { parseXml } from '../lib/formats/document/xml.js'
import { execFileSync } from 'node:child_process'

// A stored ZIP package exercises the public renderer's extraction path.
function packageXml(xml) {
  const name = Buffer.from('content.xml')
  const data = Buffer.from(xml)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + data.length, 16)
  return Buffer.concat([local, name, data, central, name, end])
}
function xml(body, meta = '') {
  return `<?xml version="1.0"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/">${meta}<office:body>${body}</office:body></office:document>`
}
const cell = (body) => `<table:table-row><table:table-cell>${body}</table:table-cell></table:table-row>`
const sheet = (name, body) => `<table:table table:name="${name}">${body}</table:table>`
const note = '<text:note text:note-class="footnote"><text:note-citation>*</text:note-citation><text:note-body><text:p>Foot &lt;script&gt;</text:p><text:p>Second paragraph</text:p></text:note-body></text:note>'
const comment = '<office:annotation office:name="comment1"><dc:creator>A &amp; B</dc:creator><dc:date>2026-12-04</dc:date><text:p>Review &lt;img&gt;</text:p></office:annotation>'

for (const extension of ['ods', 'fods']) {
  test(`${extension} includes all sheets in order, with no nested-table duplication`, () => {
    const nested = sheet('Nested', cell(`<text:p>Nested cell</text:p>${comment}`))
    const source = xml(`<office:spreadsheet>${sheet('First &amp; &lt;x&gt;', cell(`<text:p>First cell</text:p>${nested}`))}${sheet('Second', `<table:table-row-group>${cell('<text:p>Second cell</text:p>')}</table:table-row-group>`)}${sheet('Empty', '')}</office:spreadsheet>`)
    const { html } = documentToHtml(extension === 'ods' ? packageXml(source) : Buffer.from(source), `book.${extension}`)
    assert.equal((html.match(/class="doc-sheet"/g) ?? []).length, 3)
    assert.match(html, /First &amp; &lt;x&gt;/)
    assert.ok(html.indexOf('First cell') < html.indexOf('Second cell'))
    assert.match(html, /<h2>Empty<\/h2><table/)
    assert.equal((html.match(/Nested cell/g) ?? []).length, 1)
    assert.equal((html.match(/Review &lt;img&gt;/g) ?? []).length, 1)
    assert.match(html, /A &amp; B — 2026-12-04/)
  })
}

for (const extension of ['odt', 'fodt']) {
  test(`${extension} preserves notes and comments from spans, links and block positions`, () => {
    const source = xml(`<office:text><text:p>Before<text:span>${note}</text:span><text:a>${comment}</text:a>After<office:annotation-end office:name="comment1"/></text:p><text:note text:note-class="endnote"><text:note-body><text:p>Endnote</text:p></text:note-body></text:note></office:text>`, '<office:meta><dc:title>My title</dc:title></office:meta>')
    const rendered = documentToHtml(extension === 'odt' ? packageXml(source) : Buffer.from(source), `notes.${extension}`)
    assert.equal(rendered.title, 'My title')
    assert.match(rendered.html, /Before<sup class="doc-note-ref">\[\*\]<\/sup>/)
    assert.equal((rendered.html.match(/Foot &lt;script&gt;/g) ?? []).length, 1)
    assert.equal((rendered.html.match(/Review &lt;img&gt;/g) ?? []).length, 1)
    assert.match(rendered.html, /<p>Second paragraph<\/p>/)
    assert.match(rendered.html, /<p>Endnote<\/p>/)
    assert.doesNotMatch(rendered.html, /<script>|<img>|href=/)
    assert.ok(rendered.html.indexOf('After') < rendered.html.indexOf('Foot &lt;script&gt;'))
  })
}

for (const extension of ['odp', 'fodp']) {
  test(`${extension} renders slide text boxes and their comments`, () => {
    const source = xml(`<office:presentation><draw:page draw:name="Slide 1"><draw:frame><draw:text-box><text:p>Slide body${note}</text:p></draw:text-box></draw:frame>${comment}</draw:page><draw:page draw:name="Slide 2"><draw:frame><draw:text-box><text:p>Other slide</text:p></draw:text-box></draw:frame></draw:page></office:presentation>`)
    const { html } = documentToHtml(extension === 'odp' ? packageXml(source) : Buffer.from(source), `slides.${extension}`)
    assert.equal((html.match(/class="doc-slide"/g) ?? []).length, 2)
    assert.match(html, /Slide body/)
    assert.match(html, /Other slide/)
    assert.match(html, /Foot &lt;script&gt;/)
    assert.match(html, /Review &lt;img&gt;/)
  })
}

test('large multi-sheet previews still report clipping explicitly', () => {
  const source = xml(`<office:spreadsheet>${sheet('One', cell('<text:p>First</text:p>'))}${sheet('Two', cell(`<text:p>${'Long'.repeat(200)}</text:p>`))}</office:spreadsheet>`)
  const rendered = documentToHtml(packageXml(source), 'large.ods', { maxHtmlChars: 200 })
  assert.equal(rendered.truncated, true)
  assert.ok(rendered.html.length <= 200)
  assert.match(rendered.html, /First/)
})

test('empty ODS spreadsheet is a valid empty preview', () => {
  assert.equal(documentToHtml(packageXml(xml('<office:spreadsheet/>')), 'empty.ods').html, '<p class="doc-empty"></p>')
})

test('ODS expands repeated rows and columns within a finite budget', () => {
  const repeated = (rows, columns) => xml(`<office:spreadsheet>${sheet('Repeat', `<table:table-row table:number-rows-repeated="${rows}"><table:table-cell table:number-columns-repeated="${columns}"><text:p>Repeated</text:p></table:table-cell></table:table-row>`)}</office:spreadsheet>`)
  const small = documentToHtml(packageXml(repeated(3, 2)), 'repeat.ods')
  assert.equal((small.html.match(/<tr>/g) ?? []).length, 3)
  assert.equal((small.html.match(/Repeated/g) ?? []).length, 6)
  assert.equal(small.truncated, undefined)
  const huge = documentToHtml(packageXml(repeated(1000000000, 1000000000)), 'huge.ods', { maxHtmlChars: 1000 })
  assert.equal(huge.truncated, true)
  assert.ok(huge.html.length <= 1000)
})

test('ODF keeps a closed, escaped prefix of one large paragraph', () => {
  const source = xml('<office:text><text:p><text:a>' + '&amp;'.repeat(128 * 1024) + '</text:a></text:p><text:p>LATER_PARAGRAPH</text:p></office:text>')
  for (const extension of ['odt', 'fodt']) {
    const rendered = documentToHtml(extension === 'odt' ? packageXml(source) : Buffer.from(source), `long.${extension}`, { maxHtmlChars: 1024 })
    assert.equal(rendered.truncated, true)
    assert.ok(rendered.html.length <= 1024)
    assert.match(rendered.html, /^<p><span class="doc-link">(?:&amp;)+<\/span><\/p>$/)
    assert.doesNotMatch(rendered.html, /LATER_PARAGRAPH/)
  }
})

test('ODF budget never splits a surrogate pair at a text chunk boundary', () => {
  const source = xml('<office:text><text:p>' + 'a'.repeat(2047) + '😀Z</text:p></office:text>')
  const rendered = documentToHtml(Buffer.from(source), 'unicode.fodt', { maxHtmlChars: 2055 })
  assert.equal(rendered.truncated, true)
  assert.equal(rendered.html, '<p>' + 'a'.repeat(2047) + '</p>')
})

test('ODF stops later sheets and slides and closes the containers at the budget', () => {
  const long = '&amp;'.repeat(8192)
  const book = xml(`<office:spreadsheet>${sheet('First', cell(`<text:p>${long}</text:p>`))}${sheet('LATER_SHEET', cell('<text:p>Later</text:p>'))}</office:spreadsheet>`)
  const slides = xml(`<office:presentation><draw:page draw:name="First"><draw:frame><draw:text-box><text:p>${long}</text:p></draw:text-box></draw:frame></draw:page><draw:page draw:name="LATER_SLIDE"><text:p>Later</text:p></draw:page></office:presentation>`)
  for (const [source, extension, ending] of [[book, 'fods', '</p></td></tr></table></section>'], [slides, 'fodp', '</p></section>']]) {
    const rendered = documentToHtml(Buffer.from(source), `large.${extension}`, { maxHtmlChars: 512 })
    assert.equal(rendered.truncated, true)
    assert.ok(rendered.html.length <= 512)
    assert.match(rendered.html, /&amp;/)
    assert.ok(rendered.html.endsWith(ending), rendered.html)
    assert.doesNotMatch(rendered.html, /LATER_SHEET|LATER_SLIDE/)
  }
})

test('ODF renders note bodies after the main text and stops later notes at the shared budget', () => {
  const longNote = `<text:note><text:note-body><text:p>${'&amp;'.repeat(8192)}</text:p></text:note-body></text:note>`
  const laterNote = '<text:note><text:note-body><text:p>LATER_NOTE_BODY</text:p></text:note-body></text:note>'
  const source = xml(`<office:text><text:p>Before${longNote}After${laterNote}MainEnd</text:p></office:text>`)
  const rendered = documentToHtml(Buffer.from(source), 'notes.fodt', { maxHtmlChars: 512 })
  assert.equal(rendered.truncated, true)
  assert.ok(rendered.html.length <= 512)
  assert.match(rendered.html, /After.*MainEnd/)
  assert.match(rendered.html, /&amp;/)
  assert.ok(rendered.html.endsWith('</p></section></section>'))
  assert.doesNotMatch(rendered.html, /LATER_NOTE_BODY/)
})

test('ODF collects nested notes once while rendering the deferred note queue', () => {
  const nested = `<text:note><text:note-body><text:p>Outer${note}</text:p></text:note-body></text:note>`
  const rendered = documentToHtml(Buffer.from(xml(`<office:text><text:p>${nested}</text:p></office:text>`)), 'nested.fodt')
  assert.equal((rendered.html.match(/Foot &lt;script&gt;/g) ?? []).length, 1)
  assert.equal((rendered.html.match(/class="doc-note"/g) ?? []).length, 2)
  assert.equal(rendered.truncated, undefined)
})

test('ODF preserves a readable prefix when XML reaches its node limit', () => {
  const source = xml('<office:text>' + '<text:p>Readable prefix</text:p>'.repeat(125001) + '</office:text>')
  const rendered = documentToHtml(Buffer.from(source), 'many.fodt', { maxHtmlChars: 128 })
  assert.equal(rendered.truncated, true)
  assert.match(rendered.html, /Readable prefix/)
  assert.ok(rendered.html.length <= 128)
  const root = parseXml('<p>x<![CDATA[y]]></p>'.repeat(83334), { truncateAtNodeLimit: true })
  assert.equal(root.truncated, true)
  assert.equal(root.children[0].children[0].text, 'x')
  assert.throws(() => parseXml('<a>'.repeat(257), { truncateAtNodeLimit: true }), /XML nesting exceeds/)
})

const rtf = (source, maxHtmlChars) => rtfToHtml(Buffer.isBuffer(source) ? source : Buffer.from(source, 'latin1'), 'sample.rtf', { maxHtmlChars })

test('RTF retains a useful escaped prefix of a huge paragraph within its render budget', () => {
  const source = '{\\rtf1 ' + '&'.repeat(1024 * 1024) + '}'
  const rendered = rtf(source, 1024)
  assert.equal(rendered.truncated, true)
  assert.match(rendered.html, /^<p>(?:&amp;)+<\/p>$/)
  assert.ok(rendered.html.length <= 1024)
  const styled = rtf('{\\rtf1\\b ' + '<'.repeat(8192) + '}', 128)
  assert.equal(styled.truncated, true)
  assert.match(styled.html, /^<p><strong>(?:&lt;)+<\/strong><\/p>$/)
  assert.ok(styled.html.length <= 128)
  assert.deepEqual(rtf('{\\rtf1 abc}', 3), { title: 'sample.rtf', html: '', truncated: true })
})

test('RTF accounts for paragraph and table separators even without text', () => {
  for (const control of ['\\par ', '\\line ', '\\cell ', '\\row ']) {
    const rendered = rtf('{\\rtf1 ' + control.repeat(100000) + '}', 128)
    assert.equal(rendered.truncated, true, control)
    assert.ok(rendered.html.length <= 128, control)
  }
})

test('RTF decodes consecutive hex and raw bytes under the declared multibyte codepage', () => {
  assert.equal(rtf(String.raw`{\rtf1\ansicpg936 \'d6\'d0\'ce\'c4}`).html, '<p>中文</p>')
  assert.equal(rtf(String.raw`{\rtf1\ansicpg932 \'82\'a0}`).html, '<p>あ</p>')
  assert.equal(rtf(Buffer.concat([Buffer.from('{\\rtf1\\ansicpg932 '), Buffer.from([0x82, 0xa0]), Buffer.from('}')])).html, '<p>あ</p>')
  assert.equal(rtf(Buffer.concat([Buffer.from("{\\rtf1\\ansicpg936 "), Buffer.from([0xd6]), Buffer.from("\\'d0}")])).html, '<p>中</p>')
  const split = Buffer.concat([Buffer.from('{\\rtf1\\ansicpg936 ' + 'a'.repeat(2047)), Buffer.from([0xd6, 0xd0]), Buffer.from('}')])
  assert.equal(rtf(split).html, '<p>' + 'a'.repeat(2047) + '中</p>')
})

test('RTF flushes bytes before formatting, Unicode, and group/codepage boundaries', () => {
  assert.equal(rtf(String.raw`{\rtf1\ansicpg936 \'d6\'d0{\b \'ce\'c4}Z}`).html, '<p>中<strong>文</strong>Z</p>')
  assert.equal(rtf(String.raw`{\rtf1\ansicpg936 \'d6\'d0{\ansicpg1252 \'e9}\'ce\'c4}`).html, '<p>中é文</p>')
  assert.equal(rtf(String.raw`{\rtf1\ansicpg936\uc2 \u20013\'d6\'d0\'ce\'c4}`).html, '<p>中文</p>')
  assert.equal(rtf(String.raw`{\rtf1\uc1 \u65\{B}`).html, '<p>AB</p>')
  assert.equal(rtf(String.raw`{\rtf1\uc1 \u65\~B}`).html, '<p>AB</p>')
  assert.equal(rtf(String.raw`{\rtf1\uc1 \u65\tab B}`).html, '<p>AB</p>')
  assert.equal(rtf(String.raw`{\rtf1\uc0 \u65B}`).html, '<p>AB</p>')
  assert.equal(rtf(String.raw`{\rtf1\uc1 \u-10179?\u-8704?}`).html, '<p>😀</p>')
  assert.equal(rtf(String.raw`{\rtf1 A{\*\unknown hidden}{\b B}{\pict\bin3 {}x}C}`).html, '<p>A<strong>B</strong>C</p>')
})

test('RTF rejects excessive group nesting before allocating an unbounded stack', () => {
  assert.throws(() => rtf('{'.repeat(4097)), /RTF group nesting exceeds preview limit/)
})

test('XML malformed bare slash never traps the parser at one offset', () => {
  // Isolate the regression: an old parser loops forever and must not hang the
  // whole test runner. No pipe capture is needed for this assertion-only child.
  const url = new URL('../lib/formats/document/xml.js', import.meta.url).href
  execFileSync(process.execPath, ['--input-type=module', '-e', `import { parseXml } from ${JSON.stringify(url)}; for (const source of ['<a /bad>', '<a x /bad>', '<a =bad>']) parseXml(source)`], { timeout: 3000, stdio: 'ignore' })
})

test('XML limits nesting while retaining valid documents at the boundary', () => {
  assert.doesNotThrow(() => parseXml('<a>'.repeat(256) + 'x' + '</a>'.repeat(256)))
  assert.throws(() => parseXml('<a>'.repeat(257)), /XML nesting exceeds preview limit \(256\)/)
})

test('XML node budget includes element, text, and CDATA nodes', () => {
  assert.throws(() => parseXml('<p>x<![CDATA[y]]></p>'.repeat(83334)), /XML node count exceeds preview limit \(250000\)/)
})
