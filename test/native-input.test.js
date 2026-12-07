import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { withNativeInput, STAGING_WINDOW } from '../lib/shared/native-input.js'

const prefix = `dsh-staging-test-${process.pid}-`
const leftovers = async () => (await readdir(tmpdir())).filter(name => name.startsWith(prefix)).sort()
const input = (size, read) => ({ size, limit: 256 * 1024 * 1024, label: 'test', prefix,
  target: { displayPath: 'remote://not-a-local-file' }, ctx: { fs: { readByteRange: read } } })

test('native staging reads bounded windows, handles short reads and removes the private copy', async () => {
  const size = STAGING_WINDOW * 3 + 17
  const before = await leftovers()
  let offset = 0, reads = 0, copiedPath
  const options = input(size, async (target, range) => {
    assert.equal(target, options.target)
    assert.equal(range.offset, offset)
    assert.ok(range.length <= STAGING_WINDOW)
    // A remote service is allowed to return less than requested.
    const length = Math.min(range.length, reads++ === 0 ? 37 : STAGING_WINDOW)
    const piece = Buffer.alloc(length, 0x5a)
    offset += length
    return piece
  })
  const result = await withNativeInput(options, async (directory, path) => {
    copiedPath = path
    assert.equal((await stat(path)).size, size)
    const bytes = await readFile(path)
    assert.equal(bytes.every(value => value === 0x5a), true)
    return 'done'
  })
  assert.equal(result, 'done')
  assert.equal(offset, size)
  assert.equal(reads, 1 + Math.ceil((size - 37) / STAGING_WINDOW))
  await assert.rejects(stat(copiedPath), { code: 'ENOENT' })
  assert.deepEqual(await leftovers(), before)
})

test('native staging rejects truncation, overread, cancellation and decoder failures with cleanup', async () => {
  const before = await leftovers()
  for (const kind of ['truncated', 'overread', 'cancelled', 'decoder']) {
    const controller = new AbortController()
    let reads = 0
    const options = input(10, async (target, { length }) => {
      reads++
      if (kind === 'truncated') return Buffer.alloc(reads === 1 ? 3 : 0)
      if (kind === 'overread') return Buffer.alloc(length + 1)
      if (kind === 'cancelled') controller.abort(new Error('cancel staging'))
      return Buffer.alloc(length)
    })
    options.signal = controller.signal
    const error = kind === 'truncated' ? { status: 409 } : kind === 'overread' ? { status: 422 } : /cancel staging|decoder failed/
    await assert.rejects(withNativeInput(options, async () => {
      assert.equal(kind, 'decoder')
      throw new Error('decoder failed')
    }), error)
    assert.deepEqual(await leftovers(), before)
  }
})

test('native staging validates sizes and pre-abort before reads', async () => {
  for (const size of [-1, NaN, 1.5, 256 * 1024 * 1024 + 1]) {
    await assert.rejects(withNativeInput(input(size, () => assert.fail('must not read')), () => assert.fail('must not run')))
  }
  const controller = new AbortController(); controller.abort(new Error('already aborted'))
  await assert.rejects(withNativeInput({ ...input(1, () => assert.fail('must not read')), signal: controller.signal }, () => assert.fail('must not run')), /already aborted/)
})
