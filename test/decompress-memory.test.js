import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { decompressAll } from '../lib/formats/archive/decompress.js'
import { retainedArchiveBytes } from '../lib/formats/archive/zip.js'
import { list, entry } from '../lib/formats/archive/tasks.js'

const MiB = 1024 * 1024
// Inspect the private sink without expanding the production API.
const source = await readFile(new URL('../lib/formats/archive/decompress.js', import.meta.url), 'utf8')
const { ByteSink } = await import(`data:text/javascript;base64,${Buffer.from(`${source}\nexport { ByteSink }\n`).toString('base64')}`)

// Python tarfile (USTAR-compatible header), one 32 MiB member of b'x', then
// bz2.compress: tar length 33,556,480 bytes, crossing the 32 MiB growth boundary.
const TAR_BZ2 = Buffer.from('QlpoOTFBWSZTWflPFUoAADLbgNyAQAF1AAIAdCXeYAgIIABoJTUINDQ0aAAKlU9Rk0aA0GnlPUfUiOY8gww/nG2KuqrGECpg/NMQQxNxNE1Azxptmtq+fet62rhe97fUAQB+okAkAmPaSiAIA/i7kinChIfKeKpQ', 'base64')
// Python lzma.compress(b'x' * (1024 * 1024 + 1)).
const XZ = Buffer.from('/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj8AAAANldADxv+7/+o7Fe5fg/sqomVfhocEFwFQ+N/R5MG4pCtxn0aRhxrmYjiopNL6MN2X+m44wjEVPgWRjFdYrid/i2lH8MasDedElk4ulcU7IE2PdEDKtfDW1G6eXDdoi3llestk3haR1v+0uIEGxCy4g/XACP0E6vJiiUcR89jyThcJ6nI1/sKMuF0ZWYin4qkfIndfcZwAaYTZj92K/VkA/EJVP49ZE2MQWlsO5vwXBNRwzRkRGqrWAdus6xJxhcWYbpZlJYvul2rFnk5VsFCPnH2q38+1Iq+AWTZQAAAAAAzambhAVO1R8AAfUBgYBAABzww/+xxGf7AgAAAAAEWVo=', 'base64')

function filledSink(length, limit = 96 * MiB) {
  const sink = new ByteSink(limit)
  sink.pushRun(0x5a, length)
  return sink
}

test('sink compaction reclaims backing capacity without detaching views or losing bytes', () => {
  const length = 32 * MiB + 2048
  const sink = filledSink(length)
  const prior = sink.buffer.subarray(0, 16)
  assert.equal(sink.buffer.byteLength, 64 * MiB)
  const output = sink.result()
  assert.equal(output.byteLength, length)
  assert.equal(output.buffer.byteLength, length)
  assert.ok(output.every(byte => byte === 0x5a))
  assert.equal(prior.byteLength, 16)
  assert.ok(prior.every(byte => byte === 0x5a))
  assert.equal(sink.result().buffer, output.buffer, 'repeated results reuse the compact allocation')
  sink.pushBytes(Uint8Array.of(0x23))
  assert.equal(sink.result().at(-1), 0x23)
  assert.equal(output.at(-1), 0x5a, 'earlier returned views survive later growth')
})

test('sink skips tiny savings, nearly full buffers, and backing allocations over 64 MiB', () => {
  for (const length of [0, 7, MiB + 1, 3 * MiB + 1, 65 * MiB]) {
    const sink = filledSink(length, 128 * MiB)
    const backing = sink.buffer.buffer
    assert.equal(sink.result().buffer, backing, `length=${length}`)
  }
  const threshold = filledSink(3 * MiB)
  assert.equal(threshold.result().buffer.byteLength, 3 * MiB, 'one MiB / 25% savings qualifies')
})

test('sink compaction preserves exact and zero output limits', () => {
  const empty = new ByteSink(0)
  assert.equal(empty.result().length, 0)
  assert.throws(() => empty.pushRun(1, 1), { code: 'too-large' })
  const sink = filledSink(2 * MiB + 1, 3 * MiB + 1)
  const output = sink.result()
  assert.equal(output.buffer.byteLength, output.length)
  sink.pushRun(0x23, MiB)
  assert.equal(sink.length, 3 * MiB + 1)
  assert.throws(() => sink.pushBytes(Uint8Array.of(1)), { code: 'too-large' })
  assert.ok(output.every(byte => byte === 0x5a))
})

test('32 MiB TAR.bz2 fits the shared cache with an 8.4 MiB input backing allocation', () => {
  const backing = new Uint8Array(Math.ceil(8.4 * MiB))
  backing.set(TAR_BZ2, 17)
  const input = backing.subarray(17, 17 + TAR_BZ2.length)
  const args = { key: 'compacted-tar-bzip2', path: 'sample.tar.bz2', maxEntries: 10, maxOutputBytes: 96 * MiB }
  const listed = list(input, args)
  assert.equal(listed.listed?.entries[0].name, 'payload.bin')
  assert.equal(listed.listed.entries[0].size, 32 * MiB)
  assert.equal(retainedArchiveBytes(input), backing.byteLength + 33556480)
  assert.ok(retainedArchiveBytes(input) < 64 * MiB)
  const found = entry(undefined, { ...args, member: 'payload.bin', maxBytes: 32 * MiB })
  assert.equal(found.data?.length, 32 * MiB, 'cache hit without resupplying input')
  assert.ok(found.data.every(byte => byte === 0x78))
  assert.deepEqual(entry(undefined, { ...args, member: 'payload.bin', maxBytes: MiB }).failure?.code, 'too-large')
  assert.throws(() => decompressAll('bzip2', input, { maxOutputBytes: 33556479 }), { code: 'too-large' })
})

test('concatenated xz results compact after all streams and respect input views and output limits', () => {
  const packed = Buffer.concat([Buffer.from([0xff]), ...Array(5).fill(XZ), Buffer.from([0xff])])
  const input = new DataView(packed.buffer, packed.byteOffset + 1, packed.byteLength - 2)
  const length = 5 * (MiB + 1)
  const output = decompressAll('xz', input)
  assert.equal(output.length, length)
  assert.equal(output.buffer.byteLength, length)
  assert.ok(output.every(byte => byte === 0x78))
  assert.equal(decompressAll('xz', input, { maxOutputBytes: length }).length, length)
  assert.throws(() => decompressAll('xz', input, { maxOutputBytes: length - 1 }), { code: 'too-large' })
})
