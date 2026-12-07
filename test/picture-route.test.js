import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serve } from '../lib/formats/picture/index.js'

async function request({ range, method = 'GET', bytes = Buffer.from('0123456789'), size = bytes.length, chunk = Infinity } = {}) {
  const reads = []
  const chunks = []
  const ctx = { fs: {
    resolve: async () => ({ displayPath: '/photo.jxl' }),
    stat: async () => ({ type: 'file', size }),
    readByteRange: async (_target, { offset, length }) => {
      reads.push({ offset, length })
      return bytes.subarray(offset, offset + Math.min(length, chunk))
    },
  } }
  const res = {
    ended: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    write(data) { chunks.push(data); return true },
    end() { this.ended = true },
    destroy() { this.destroyed = true },
  }
  await serve({ ctx, req: { method, headers: { range } }, res,
    url: new URL('http://localhost/picture?download=1'), path: '/photo.jxl', signal: new AbortController().signal })
  return { ...res, body: Buffer.concat(chunks), reads }
}

test('picture serves full bytes, MIME and download headers across short reads', async () => {
  const res = await request({ chunk: 3 })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'image/jxl')
  assert.equal(res.headers['accept-ranges'], 'bytes')
  assert.equal(res.headers['content-length'], '10')
  assert.match(res.headers['content-disposition'], /photo\.jxl$/)
  assert.equal(res.body.toString(), '0123456789')
  assert.equal(res.ended, true)
  assert.equal(res.destroyed, false)
})

for (const [range, contentRange, expected] of [
  ['bytes=2-5', 'bytes 2-5/10', '2345'],
  ['bytes=7-', 'bytes 7-9/10', '789'],
  ['bytes=-3', 'bytes 7-9/10', '789'],
  ['bytes=8-999', 'bytes 8-9/10', '89'],
]) {
  test(`picture honors ${range} with exact bytes`, async () => {
    const res = await request({ range, chunk: 2 })
    assert.equal(res.status, 206)
    assert.equal(res.headers['content-range'], contentRange)
    assert.equal(res.headers['content-length'], String(expected.length))
    assert.equal(res.body.toString(), expected)
    assert.equal(res.ended, true)
  })
}

test('picture ignores malformed Range and rejects unsatisfiable Range without reading', async () => {
  const full = await request({ range: 'items=1-3' })
  assert.equal(full.status, 200)
  assert.equal(full.body.toString(), '0123456789')
  for (const range of ['bytes=10-', 'bytes=-0']) {
    const res = await request({ range })
    assert.equal(res.status, 416)
    assert.equal(res.headers['content-range'], 'bytes */10')
    assert.deepEqual(res.reads, [])
    assert.equal(res.ended, true)
  }
})

test('picture HEAD preserves status and headers without reading bytes', async () => {
  for (const range of [undefined, 'bytes=2-5', 'bytes=10-']) {
    const get = await request({ range })
    const head = await request({ range, method: 'HEAD' })
    assert.equal(head.status, get.status)
    assert.deepEqual(head.headers, get.headers)
    assert.deepEqual(head.reads, [])
    assert.equal(head.body.length, 0)
  }
})

test('empty picture has an empty full body and unsatisfiable range', async () => {
  const full = await request({ bytes: Buffer.alloc(0) })
  assert.equal(full.status, 200)
  assert.equal(full.headers['content-length'], '0')
  assert.deepEqual(full.reads, [])
  const partial = await request({ bytes: Buffer.alloc(0), range: 'bytes=0-' })
  assert.equal(partial.status, 416)
  assert.equal(partial.headers['content-range'], 'bytes */0')
})

test('picture destroys a truncated full or partial response rather than ending it', async () => {
  for (const range of [undefined, 'bytes=2-8']) {
    const res = await request({ range, bytes: Buffer.from('01234'), size: 10, chunk: 2 })
    assert.equal(res.destroyed, true)
    assert.equal(res.ended, false)
    assert.equal(res.body.toString(), range ? '234' : '01234')
  }
})
