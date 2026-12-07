import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { decompressAll } from '../lib/formats/archive/decompress.js'

// Exercise the private reader without adding a production export or a timing
// assertion. The independent oracle consumes a literal string of binary digits.
const source = await readFile(new URL('../lib/formats/archive/decompress.js', import.meta.url), 'utf8')
const { BitReader } = await import(`data:text/javascript;base64,${Buffer.from(`${source}\nexport { BitReader }\n`).toString('base64')}`)
const input = Uint8Array.from({ length: 24 }, (_, i) => (i * 73 + 181) & 255)
const bits = [...input].map(byte => byte.toString(2).padStart(8, '0')).join('')
const expected = (start, count) => count === 0 ? 0 : Number.parseInt(bits.slice(start, start + count), 2)

test('bzip2 bit reader preserves every width up to 48 across every byte alignment', () => {
  for (const offset of [0, 1, 3]) {
    for (let alignment = 0; alignment < 8; alignment += 1) {
      for (let width = 0; width <= 48; width += 1) {
        const reader = new BitReader(input, offset)
        assert.equal(reader.read(alignment), expected(offset * 8, alignment))
        assert.equal(reader.read(width), expected(offset * 8 + alignment, width), `offset=${offset}, alignment=${alignment}, width=${width}`)
        // Check leftover register bits as well as the value just returned.
        assert.equal(reader.read(17), expected(offset * 8 + alignment + width, 17))
      }
    }
  }
})

test('bzip2 bit reader preserves 48-bit block and end markers', () => {
  const reader = new BitReader(Uint8Array.from([0x31, 0x41, 0x59, 0x26, 0x53, 0x59, 0x17, 0x72, 0x45, 0x38, 0x50, 0x90]), 0)
  assert.equal(reader.read(48), 0x314159265359)
  assert.equal(reader.read(48), 0x177245385090)
  assert.throws(() => reader.bit(), { code: 'invalid', message: 'truncated bitstream' })
})

test('bzip2 bit reader rejects overruns after each residual bit count', () => {
  for (let consumed = 0; consumed < 8; consumed += 1) {
    const reader = new BitReader(Uint8Array.of(0xad), 0)
    reader.read(consumed)
    assert.throws(() => reader.read(9 - consumed), { code: 'invalid', message: 'truncated bitstream' })
  }
})

// Python bz2.compress(b'0123456789abcdef' * 13125, compresslevel=1):
// 210,000 decoded bytes require three 100,000-byte blocks.
const MULTIBLOCK = Buffer.from('QlpoMTFBWSZTWdfKB5kADDQJAH/gPwAwALgKYACaFMABNApVAAB8JQXmMSgsolBZxKC0iUFrEoLaJQW8SguIlBcxKC6iUF3EoLyJQXYlBeiUF8JQX5igrJMprON+/cqAT1SEgD/wH4AYAFwFMABNCmAAmgUqgAA+iUFhEoLGJQWUSgs4lBaRKC1iUFtEoLeJQXESguRKC6EoLsSgsfBKC9iUF9EoL8xQVkmU1lL3NxGAAw/CQB/4D8AIACQKYACaCaqgAA+KFYFCsShWRQrMoVoUK1KFbFCtyhXBQrjkoV1SFd0hXlIV7SFfUhX4u5IpwoSEyHmoUA==', 'base64')

test('bzip2 decodes multiple unaligned blocks and rejects truncation and changed checksums', () => {
  const expected = Buffer.from('0123456789abcdef'.repeat(13125))
  assert.deepEqual(Buffer.from(decompressAll('bzip2', MULTIBLOCK)), expected)
  for (const end of [4, 10, 83, 165, MULTIBLOCK.length - 1]) {
    assert.throws(() => decompressAll('bzip2', MULTIBLOCK.subarray(0, end)), { code: 'invalid' })
  }
  const corrupt = Buffer.from(MULTIBLOCK)
  corrupt[10] ^= 1 // first block's CRC, after the BZh1 header and 48-bit magic
  assert.throws(() => decompressAll('bzip2', corrupt), { code: 'invalid', message: 'bzip2 block CRC mismatch' })
  assert.throws(() => decompressAll('bzip2', MULTIBLOCK, { maxOutputBytes: expected.length - 1 }), { code: 'too-large' })
})
