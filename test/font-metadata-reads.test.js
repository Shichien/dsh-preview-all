import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { describe, LIMIT } from '../lib/formats/font/index.js'
import { metadata } from '../lib/formats/font/tasks.js'
import { stopWorker } from '../lib/shared/offload.js'

after(stopWorker)

function source(header, size, short = Infinity) {
  const reads = []
  return { reads, ctx: { fs: { readByteRange: async (_target, { offset, length }) => {
    const count = Math.min(length, size - offset, short)
    reads.push({ offset, length, count })
    const bytes = new Uint8Array(count)
    if (offset < header.length) bytes.set(header.subarray(offset, offset + count))
    return bytes
  } } } }
}
const payload = value => JSON.parse(JSON.stringify(value))

for (const [path, magic, format] of [
  ['large.woff2', [119, 79, 70, 50], 'woff2'],
  ['large.pfb', [128, 1, 10, 0, 0, 0], 'pfb'],
  ['mislabeled.ttf', [119, 79, 70, 50], 'woff2'],
]) {
  test(`${path}: metadata reads only 38 bytes, including short reads`, async () => {
    const input = source(Uint8Array.from(magic), 32 * 1024 * 1024, 7)
    const result = await describe({ ...input, target: {}, size: 32 * 1024 * 1024, path })
    assert.deepEqual(payload(result), { font: { format } })
    assert.equal(input.reads.reduce((sum, read) => sum + read.count, 0), 38)
    assert.ok(input.reads.every(read => read.offset + read.length <= 38))
  })
}

test('header shortcuts enforce the font limit and cancellation before reading', async () => {
  for (const path of ['large.woff2', 'large.pfb']) {
    const input = source(Uint8Array.from([119, 79, 70, 50]), LIMIT + 1)
    await assert.rejects(describe({ ...input, size: LIMIT + 1, path }), { status: 413 })
    assert.equal(input.reads.length, 0)
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await assert.rejects(describe({ ...input, size: LIMIT, path, signal: controller.signal }), /cancelled/)
    assert.equal(input.reads.length, 0)
  }
})

test('font suffixes cannot bypass real sfnt metadata parsing', async () => {
  const bytes = new Uint8Array(64)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, 0x00010000)
  view.setUint16(4, 1)
  bytes.set(Buffer.from('head'), 12)
  view.setUint32(20, 28)
  view.setUint32(24, 20)
  view.setUint16(46, 1000)
  for (const path of ['misnamed.woff2', 'misnamed.pfb', 'actual.ttf']) {
    const input = source(bytes, bytes.length)
    const result = await describe({ ...input, size: bytes.length, path })
    const expected = metadata(bytes, { path })
    assert.equal(result.font.format, expected.format)
    assert.equal(result.font.unitsPerEm, 1000)
    assert.equal(input.reads.reduce((sum, read) => sum + read.count, 0), 38 + bytes.length)
  }
})

test('invalid PFB magic retains the existing metadata path', async () => {
  const bytes = Uint8Array.from([128, 2, 0, 0, 0, 0, 1, 2])
  const input = source(bytes, bytes.length)
  const result = await describe({ ...input, size: bytes.length, path: 'broken.pfb' })
  assert.deepEqual(payload(result), { font: { format: 'pfb' } })
  assert.equal(input.reads.reduce((sum, read) => sum + read.count, 0), bytes.length * 2)
})
