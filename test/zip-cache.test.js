import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync, gzipSync } from 'node:zlib'
import { serveEntry } from '../lib/formats/archive/index.js'
import { readZipDirectoryRanged, buildZipDirectoryIndex, findZipDirectoryEntry } from '../lib/formats/archive/zip.js'
import { zipLookup, list, entry } from '../lib/formats/archive/tasks.js'

function makeZip(names, text = 'member body', deflated = false) {
  const body = Buffer.from(text), packed = deflated ? deflateRawSync(body) : body
  const locals = [], directories = []
  let offset = 0
  for (const name of names) {
    const encoded = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46)
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(deflated ? 8 : 0, 8)
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(encoded.length, 26)
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(deflated ? 8 : 0, 10)
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(body.length, 24)
    central.writeUInt16LE(encoded.length, 28); central.writeUInt32LE(offset, 42)
    locals.push(local, encoded, packed); directories.push(central, encoded)
    offset += local.length + encoded.length + packed.length
  }
  const directory = Buffer.concat(directories), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

function harness(initial, version = 'v1') {
  let bytes = initial
  const state = { version, reads: 0, stats: 0, targetKey: 'same-target', denied: false }
  const ctx = { fs: {
    resolve: async () => { if (state.denied) throw new Error('access revoked'); return { targetKey: state.targetKey } },
    stat: async () => { state.stats++; return { type: 'file', size: bytes.length, version: state.version } },
    readByteRange: async (_target, { offset, length }) => { state.reads += length; return new Uint8Array(bytes.subarray(offset, offset + length)) },
  } }
  return {
    state, ctx, replace(next) { bytes = next },
    async request(member) {
      const res = { writeHead(status, headers) { this.status = status; this.headers = headers }, end(data) { this.body = Buffer.from(data ?? []) } }
      await serveEntry({ ctx, req: { method: 'GET' }, res, path: '/same.zip', url: new URL('http://local/entry?entry=' + encodeURIComponent(member)) })
      return res
    },
  }
}

function makeDirectory(records) {
  const pieces = records.map((record, i) => {
    const options = typeof record === 'string' ? { name: record } : record
    const name = Buffer.from(options.name), header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50)
    header.writeUInt16LE(options.madeBy ?? 0, 4)
    header.writeUInt16LE(options.flags ?? 0x800, 8)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(i, 42)
    return Buffer.concat([header, name])
  })
  const bytes = new Uint8Array(Buffer.concat(pieces))
  return { bytes, where: { count: records.length, offset: 1234, end: 1234 + bytes.length } }
}

test('compact ZIP index compares full decoded names for hash collisions and duplicates', () => {
  // These distinct strings have the same 32-bit FNV-1a hash.
  const { bytes, where } = makeDirectory(['costarring', 'liquid', 'ordinary', 'same', 'same'])
  const index = buildZipDirectoryIndex(bytes, where, 10, 1024)
  assert.equal(index.hashes[0], index.hashes[1])
  assert.equal(index.heads.buffer, index.next.buffer)
  assert.equal(index.next.buffer, index.offsets.buffer)
  assert.equal(index.offsets.buffer, index.hashes.buffer)
  assert.equal(index.byteLength, index.heads.buffer.byteLength)
  for (const name of ['costarring', 'liquid', 'ordinary']) {
    assert.deepEqual(findZipDirectoryEntry(bytes, where, 10, name, index), findZipDirectoryEntry(bytes, where, 10, name))
  }
  assert.equal(findZipDirectoryEntry(bytes, where, 10, 'absent', index), undefined)
  assert.throws(() => findZipDirectoryEntry(bytes, where, 10, 'same', index), /duplicate archive member name/)
  const duplicateCollision = makeDirectory(['costarring', 'liquid', 'costarring'])
  const duplicateIndex = buildZipDirectoryIndex(duplicateCollision.bytes, duplicateCollision.where, 10, 1024)
  assert.equal(findZipDirectoryEntry(duplicateCollision.bytes, duplicateCollision.where, 10, 'liquid', duplicateIndex).offset, 1)
  assert.throws(() => findZipDirectoryEntry(duplicateCollision.bytes, duplicateCollision.where, 10, 'costarring', duplicateIndex), /duplicate archive member name/)
})

test('ZIP index hashes decoded names including legacy fallback and replacement characters', () => {
  const { bytes, where } = makeDirectory([
    { name: Buffer.from([0x80]), flags: 0x800 }, // Strict UTF-8 fails, latin1 decodes to euro.
    '€',
    { name: Buffer.from([0xff]), flags: 0 }, // Non-strict UTF-8 uses a replacement character.
    '\ufffd',
    { name: Buffer.from([0xe9]), flags: 0, madeBy: 3 << 8 }, // Unix forces strict UTF-8 then fallback.
    'emoji/😀', '', 'Case', 'case',
  ])
  const index = buildZipDirectoryIndex(bytes, where, 20, 2048)
  for (const name of ['€', '\ufffd']) {
    assert.throws(() => findZipDirectoryEntry(bytes, where, 20, name, index), /duplicate archive member name/)
  }
  for (const name of ['é', 'emoji/😀', '', 'Case', 'case']) {
    assert.deepEqual(findZipDirectoryEntry(bytes, where, 20, name, index), findZipDirectoryEntry(bytes, where, 20, name))
  }
})

test('ZIP index builds collision chains once and varied lookups avoid decoding the directory', t => {
  const originalDecode = TextDecoder.prototype.decode
  let decodes = 0
  t.mock.method(TextDecoder.prototype, 'decode', function (...args) { decodes++; return originalDecode.apply(this, args) })
  const colliding = makeDirectory(Array(20000).fill('same'))
  const index = buildZipDirectoryIndex(colliding.bytes, colliding.where, 20000, 1024 * 1024)
  assert.equal(decodes, 20000, 'construction visits every record once despite identical hashes')
  assert.throws(() => findZipDirectoryEntry(colliding.bytes, colliding.where, 20000, 'same', index), /duplicate archive member name/)
  assert.equal(decodes, 20002)
  const { bytes, where } = makeDirectory(Array.from({ length: 10000 }, (_, i) => `member-${i}`))
  const args = { key: 'varied-index', where, maxEntries: 10000 }
  decodes = 0
  assert.equal(zipLookup(bytes, { ...args, member: 'member-0' }).entry.offset, 0)
  assert.equal(decodes, 10002)
  decodes = 0
  for (let i = 1; i <= 300; i++) assert.equal(zipLookup(undefined, { ...args, member: `member-${i}` }).entry.offset, i)
  assert.equal(decodes, 600, 'only the selected names are decoded, beyond the 128-result cache')
  assert.deepEqual(zipLookup(undefined, { ...args, member: 'absent' }), { missing: true })
  assert.deepEqual(zipLookup(undefined, { ...args, maxEntries: 9999, member: 'member-1' }), { miss: true })
})

test('ZIP index budget includes backing allocation, arrays and reserved results', t => {
  const { bytes, where } = makeDirectory(['first', 'second', 'third'])
  const exact = (4 + 3 * 3) * 4
  assert.equal(buildZipDirectoryIndex(bytes, where, 10, exact - 1), undefined)
  assert.equal(buildZipDirectoryIndex(bytes, where, 10, exact).byteLength, exact)
  const originalDecode = TextDecoder.prototype.decode
  let decodes = 0
  t.mock.method(TextDecoder.prototype, 'decode', function (...args) { decodes++; return originalDecode.apply(this, args) })
  const budget = 64 * 1024 * 1024, results = 64 * 1024
  for (const [spare, indexed] of [[exact, true], [exact - 1, false], [0, false]]) {
    const view = new Uint8Array(new ArrayBuffer(budget - results - spare), 0, bytes.length)
    view.set(bytes)
    const args = { key: `budget-${spare}`, where, maxEntries: 10, member: 'first' }
    assert.equal(zipLookup(view, args).entry.name, 'first')
    decodes = 0
    assert.equal(zipLookup(undefined, { ...args, member: 'third' }).entry.name, 'third')
    assert.equal(decodes, indexed ? 2 : 3, 'index allocated only when the entire retained allocation fits')
  }
  const overBudget = new Uint8Array(new ArrayBuffer(budget - results + 1), 0, bytes.length)
  overBudget.set(bytes)
  const args = { key: 'no-cache-budget', where, maxEntries: 10, member: 'first' }
  assert.equal(zipLookup(overBudget, args).entry.name, 'first')
  assert.deepEqual(zipLookup(undefined, args), { miss: true })
})

const names = Array.from({ length: 1000 }, (_, i) => `${i}-${'long-name-'.repeat(20)}.txt`)

test('ZIP directory reuse reads only the requested member and still revalidates access', async () => {
  const h = harness(makeZip(names))
  assert.equal((await h.request(names[0])).body.toString(), 'member body')
  const initial = h.state.reads
  assert.ok(initial > 200000)
  assert.equal((await h.request(names[999])).body.toString(), 'member body')
  assert.ok(h.state.reads - initial < 1024, 'different member reuses the directory')
  const second = h.state.reads
  await h.request(names[0])
  assert.ok(h.state.reads - second < 1024, 'same member reuses its lookup')
  assert.equal(h.state.stats, 3)
  h.state.denied = true
  await assert.rejects(h.request(names[0]), /access revoked/)
})

test('ZIP cache changes with version, target, and filesystem scope; unknown versions never reuse', async () => {
  const h = harness(makeZip(names, 'old'))
  await h.request(names[0])
  h.replace(makeZip(names, 'new')); h.state.version = 'v2'; h.state.reads = 0
  assert.equal((await h.request(names[0])).body.toString(), 'new')
  assert.ok(h.state.reads > 200000)
  h.state.targetKey = 'other-target'; h.state.reads = 0
  await h.request(names[0]); assert.ok(h.state.reads > 200000)
  const other = harness(makeZip(names, 'alt'), 'v2')
  other.state.targetKey = h.state.targetKey
  assert.equal((await other.request(names[0])).body.toString(), 'alt')
  assert.ok(other.state.reads > 200000)
  const unknown = harness(makeZip(names)); unknown.state.version = undefined
  await unknown.request(names[0]); unknown.state.reads = 0
  await unknown.request(names[0]); assert.ok(unknown.state.reads > 200000)
})

test('ZIP member deflate runs through the worker and duplicates/missing stay rejected', async () => {
  const text = 'decoded member '.repeat(100000)
  assert.equal((await harness(makeZip(['large.txt'], text, true)).request('large.txt')).body.toString(), text)
  await assert.rejects(harness(makeZip(['same.txt', 'same.txt'])).request('same.txt'), { status: 415, message: 'duplicate archive member name' })
  await assert.rejects(harness(makeZip(['one.txt'])).request('missing.txt'), { status: 404 })
})

test('ZIP lookup refuses partial scans rather than overlooking duplicate names', async () => {
  const bytes = makeZip(['same.txt', 'other.txt', 'same.txt'])
  const read = async (at, length) => bytes.subarray(at, at + length)
  const { directory, where } = await readZipDirectoryRanged(read, bytes.length)
  assert.throws(() => findZipDirectoryEntry(directory, where, 2, 'same.txt'), { code: 'too-large' })
  assert.equal(buildZipDirectoryIndex(directory, where, 2, 1024), undefined)
  const args = { key: 'partial-index', where, member: 'same.txt', maxEntries: 10 }
  assert.equal(zipLookup(directory.subarray(0, directory.length - 1), args).failure.code, 'too-large')
  assert.equal(zipLookup(undefined, { ...args, member: 'other.txt' }).failure.code, 'too-large')
  assert.throws(() => findZipDirectoryEntry(directory.subarray(0, 60), where, 10, 'same.txt'), { code: 'too-large' })
  assert.throws(() => findZipDirectoryEntry(directory, where, 10, 'same.txt'), /duplicate archive member name/)
  assert.equal(findZipDirectoryEntry(directory, where, 10, 'other.txt').name, 'other.txt')
})

test('ZIP lookup rejects understated counts but permits directory trailers', async () => {
  const bytes = makeZip(['same.txt', 'same.txt'])
  bytes.writeUInt16LE(1, bytes.length - 12)
  const { directory, where } = await readZipDirectoryRanged(async (at, length) => bytes.subarray(at, at + length), bytes.length)
  assert.throws(() => findZipDirectoryEntry(directory, where, 10, 'same.txt'), /more entries than declared/)
  assert.throws(() => buildZipDirectoryIndex(directory, where, 10, 1024), /more entries than declared/)
  assert.throws(() => buildZipDirectoryIndex(directory.subarray(0, 54), where, 10, 1024), { code: 'too-large' })
  const args = { key: 'understated-index', where, member: 'same.txt', maxEntries: 10 }
  assert.match(zipLookup(directory, args).failure.message, /more entries than declared/)
  assert.equal(zipLookup(undefined, { ...args, member: 'missing.txt' }).failure.code, 'too-large')
  assert.throws(() => findZipDirectoryEntry(directory.subarray(0, 54), where, 10, 'same.txt'), { code: 'too-large' })
  await assert.rejects(harness(bytes).request('same.txt'), { status: 413 })
  const trailer = Buffer.alloc(6)
  trailer.writeUInt32LE(0x05054b50)
  const withTrailer = Buffer.concat([directory.subarray(0, 54), trailer])
  const trailerWhere = { ...where, end: where.offset + withTrailer.length }
  assert.equal(findZipDirectoryEntry(withTrailer, trailerWhere, 10, 'same.txt').name, 'same.txt')
  const index = buildZipDirectoryIndex(withTrailer, trailerWhere, 10, 1024)
  assert.equal(findZipDirectoryEntry(withTrailer, trailerWhere, 10, 'same.txt', index).name, 'same.txt')
})

test('worker ZIP and compressed caches share a slot and expire; backing capacity counts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const bytes = makeZip(['a.txt'])
  const { directory, where } = await readZipDirectoryRanged(async (at, length) => bytes.subarray(at, at + length), bytes.length)
  const args = { key: 'zip-key', where, member: 'a.txt', maxEntries: 10 }
  assert.equal(zipLookup(directory, args).entry.name, 'a.txt')
  assert.equal(zipLookup(undefined, args).entry.name, 'a.txt')
  t.mock.timers.tick(60001)
  assert.deepEqual(zipLookup(undefined, args), { miss: true })
  zipLookup(directory, args)
  const gzip = new Uint8Array(gzipSync('content'))
  assert.ok(list(gzip, { key: 'gzip', path: 'a.gz', maxEntries: 10, maxOutputBytes: 1024 }).listed)
  assert.deepEqual(zipLookup(undefined, args), { miss: true })
  zipLookup(directory, args)
  assert.deepEqual(entry(undefined, { key: 'gzip', path: 'a.gz', member: 'a', maxEntries: 10, maxBytes: 1024, maxOutputBytes: 1024 }), { miss: true })
  const oversizedBacking = new Uint8Array(new ArrayBuffer(64 * 1024 * 1024), 0, gzip.length)
  oversizedBacking.set(gzip)
  list(oversizedBacking, { key: 'large-backing', path: 'a.gz', maxEntries: 10, maxOutputBytes: 1024 })
  assert.deepEqual(entry(undefined, { key: 'large-backing', path: 'a.gz', member: 'a', maxEntries: 10, maxBytes: 1024, maxOutputBytes: 1024 }), { miss: true })
})
