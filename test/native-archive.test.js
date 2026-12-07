import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativeArchive, parseNativeListing, safeNativeMember, runNative, find7Zip, NATIVE_INPUT_LIMIT } from '../lib/shared/native-archive.js'
import { describe } from '../lib/formats/archive/index.js'

const listing = (records, format = '7z') => Buffer.from(`7-Zip\n\nPath = input.archive\nType = ${format}\n\n----------\n${records.map(record => Object.entries(record).map(([key, value]) => `${key} = ${value}`).join('\n')).join('\n\n')}\n`)
test('real optional 7-Zip lists and extracts Unicode and switch-like names, rejects encryption', {
  skip: !process.env.DSH_PREVIEW_TEST_7ZIP,
}, async () => {
  const executable = process.env.DSH_PREVIEW_TEST_7ZIP
  const directory = await mkdtemp(join(tmpdir(), 'dsh-native-fixture-'))
  try {
    const files = [['hello.txt', 'plain text'], ['-switch.txt', 'dash text'], ['中文.txt', 'unicode text']]
    for (const [name, text] of files) await writeFile(join(directory, name), text)
    for (const [archive, options] of [['sample.7z', []], ['encrypted.7z', ['-psecret']]]) {
      await runNative(executable, ['a', ...options, '--', archive, ...files.map(([name]) => name)], { cwd: directory, maxBytes: 65536 })
    }
    const bytes = await readFile(join(directory, 'sample.7z'))
    const listed = await nativeArchive(bytes, { executable })
    assert.equal(listed.format, '7z')
    assert.equal(listed.entries.length, files.length)
    for (const [member, text] of files) assert.equal((await nativeArchive(bytes, { executable, member })).toString(), text)
    const encrypted = await readFile(join(directory, 'encrypted.7z'))
    await assert.rejects(nativeArchive(encrypted, { executable, member: 'hello.txt' }), { code: 'encrypted' })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const record = (extra = {}) => ({ Path: 'nested/hello.txt', Size: '5', 'Packed Size': '3', Folder: '-', Encrypted: '-', ...extra })

test('native uses only a private input copy and stdout exact-member extraction; always removes it', async () => {
  let directory
  const calls = []
  const data = await nativeArchive(Buffer.from('input'), { executable: process.execPath, member: 'nested/hello.txt', runner: async (exe, args, options) => {
    calls.push(args)
    const input = args[args.indexOf('--') + 1]
    directory = dirname(input)
    assert.equal(options.cwd, directory)
    assert.equal((await readFile(input)).toString(), 'input')
    return args[0] === 'l' ? listing([record()]) : Buffer.from('hello')
  } })
  assert.equal(data.toString(), 'hello')
  assert.deepEqual(calls[1].slice(0, 8), ['x', '-so', '-spd', '-ssc', '-r-', '-y', '-p-', '--'])
  assert.equal(calls[1].at(-1), 'nested/hello.txt')
  await assert.rejects(access(directory), { code: 'ENOENT' })
})

for (const [title, records, code] of [
  ['duplicates', [record(), record()], 'unsupported'],
  ['separator aliases', [record(), record({ Path: 'nested\\hello.txt' })], 'unsupported'],
  ['encrypted', [record({ Encrypted: '+' })], 'encrypted'],
  ['oversized', [record({ Size: '99999999' })], 'too-large'],
  ['unknown size', [record({ Size: '' })], 'too-large'],
  ['directory', [record({ Folder: '+' })], 'unsupported'],
  ['symlink', [record({ 'Symbolic Link': '/secret' })], 'unsupported'],
  ['missing', [record({ Path: 'other.txt' })], 'missing'],
]) test(`native rejects ${title} before extraction and cleans up`, async () => {
  let directory, calls = 0
  await assert.rejects(nativeArchive(Buffer.from('x'), { executable: process.execPath, member: 'nested/hello.txt', runner: async (_exe, args, options) => {
    directory = options.cwd; calls++
    return listing(records)
  } }), { code })
  assert.equal(calls, 1)
  await assert.rejects(access(directory), { code: 'ENOENT' })
})

test('native rejects wildcard, listfile and control character selectors', async () => {
  for (const member of ['*.txt', 'a?.txt', '@list', 'a\nb', 'a\0b', '']) {
    assert.equal(safeNativeMember(member), false)
    await assert.rejects(nativeArchive(Buffer.from('x'), { executable: process.execPath, member, runner: () => assert.fail('runner must not run') }), { code: 'unsupported' })
  }
})

test('native rejects input cap before executable discovery or temp creation', async () => {
  await assert.rejects(nativeArchive({ byteLength: NATIVE_INPUT_LIMIT + 1 }), { code: 'too-large' })
})

test('listing enforces record limits and ambiguous fields', () => {
  assert.throws(() => parseNativeListing(listing([record(), record()]), { maxEntries: 1 }), { code: 'too-large' })
  assert.throws(() => parseNativeListing(Buffer.from('----------\nPath = a\n')), { code: 'invalid' })
  assert.throws(() => parseNativeListing(Buffer.from('Type = 7z\n----------\nPath = a\nSize = 1\nPath = b\n')), { code: 'invalid' })
  assert.equal(parseNativeListing(listing([record()], 'Cab')).format, 'cab')
})

test('native cleanup also runs on runner failure and inconsistent output', async () => {
  for (const fail of [true, false]) {
    let directory
    await assert.rejects(nativeArchive(Buffer.from('x'), { executable: process.execPath, member: 'nested/hello.txt', runner: async (_exe, args, options) => {
      directory = options.cwd
      if (fail) throw new Error('runner failed')
      return args[0] === 'l' ? listing([record()]) : Buffer.from('wrong length')
    } }), fail ? /runner failed/ : { code: 'invalid' })
    await assert.rejects(access(directory), { code: 'ENOENT' })
  }
})

test('native subprocess bounds stdout and stderr and handles failures', async () => {
  await assert.rejects(runNative(process.execPath, ['-e', 'process.stdout.write("x".repeat(10000))'], { maxBytes: 10 }), { code: 'too-large' })
  await assert.rejects(runNative(process.execPath, ['-e', 'process.stderr.write("x".repeat(100000))'], { maxBytes: 10 }), { code: 'too-large' })
  await assert.rejects(runNative(process.execPath, ['-e', 'process.stderr.write("Wrong password");process.exitCode=2'], { maxBytes: 10 }), { code: 'encrypted' })
  await assert.rejects(runNative(process.execPath, ['-e', 'process.exitCode=2'], { maxBytes: 10 }), { code: 'invalid' })
  await assert.rejects(runNative('definitely-no-such-7zip-executable', [], { maxBytes: 10 }), { code: 'unavailable' })
})

test('native subprocess supports deadline and abort', async () => {
  await assert.rejects(runNative(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { maxBytes: 10, timeoutMs: 50 }), { code: 'timeout' })
  const controller = new AbortController()
  const promise = runNative(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { maxBytes: 10, signal: controller.signal })
  controller.abort(new Error('cancel preview'))
  await assert.rejects(promise, /cancel preview/)
  await assert.rejects(runNative(process.execPath, [], { maxBytes: 10, signal: controller.signal }), /cancel preview/)
})

test('discovery accepts an explicit installed executable and missing dependency is optional', async () => {
  assert.equal(await find7Zip({ DSH_PREVIEW_7ZIP: process.execPath }), process.execPath)
  assert.equal(await find7Zip({ PATH: '' }), undefined)
})

test('CAB unavailable listing retains archive format with an explicit note', async (t) => {
  if (await find7Zip()) return t.skip('7-Zip installed')
  const bytes = Buffer.from('MSCFfake')
  const ctx = { fs: { readByteRange: async (_target, { offset, length }) => bytes.subarray(offset, offset + length) } }
  const result = await describe({ ctx, target: {}, size: bytes.length, path: 'test.cab' })
  assert.equal(result.archive.format, 'cab')
  assert.match(result.archive.note, /7-Zip is unavailable/)
  assert.deepEqual(result.archive.entries, [])
})
