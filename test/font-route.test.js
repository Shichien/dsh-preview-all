import { test } from 'node:test'
import assert from 'node:assert/strict'
import { serve, LIMIT } from '../lib/formats/font/index.js'

async function request({ method = 'GET', size = 3 * 1024 * 1024 + 17, actual = size, abort = false } = {}) {
  const reads = [], chunks = [], controller = new AbortController()
  const ctx = { fs: {
    resolve: async () => ({ displayPath: '/font.woff' }),
    stat: async () => ({ type: 'file', size }),
    readByteRange: async (_target, { offset, length }) => {
      reads.push({ offset, length })
      if (abort) controller.abort()
      return Buffer.alloc(Math.max(0, Math.min(length, actual - offset, 700001)), 0x5a)
    },
  } }
  const res = {
    ended: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    write(bytes) { chunks.push(bytes); return true },
    end() { this.ended = true }, destroy() { this.destroyed = true },
  }
  await serve({ ctx, req: { method }, res, path: '/font.woff', signal: controller.signal })
  return { ...res, reads, body: Buffer.concat(chunks) }
}

test('font serves bounded windows across short reads without buffering the whole input', async () => {
  const res = await request()
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'font/woff')
  assert.equal(res.body.length, 3 * 1024 * 1024 + 17)
  assert.ok(res.body.every(value => value === 0x5a))
  assert.ok(res.reads.length > 3)
  assert.ok(res.reads.every(read => read.length <= 1024 * 1024))
  assert.equal(res.ended, true)
})

test('font HEAD needs no file bytes and oversized files fail before a read', async () => {
  const res = await request({ method: 'HEAD' })
  assert.equal(res.headers['content-length'], String(3 * 1024 * 1024 + 17))
  assert.deepEqual(res.reads, [])
  assert.equal(res.body.length, 0)
  await assert.rejects(request({ size: LIMIT + 1 }), { status: 413 })
})

test('font stops on cancellation and destroys a truncated response', async () => {
  const short = await request({ size: 10, actual: 3 })
  assert.equal(short.destroyed, true)
  assert.equal(short.ended, false)
  assert.equal(short.body.length, 3)
  const cancelled = await request({ abort: true })
  assert.equal(cancelled.reads.length, 1)
  assert.equal(cancelled.body.length, 0)
})
