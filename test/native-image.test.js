import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convertNativeImage, nativeImagePolicy, NATIVE_IMAGE_LIMIT, runImageProcess } from '../lib/shared/native-image.js'

const magick = process.env.DSH_PREVIEW_MAGICK || 'magick'
const available = magick !== 'off' && spawnSync(magick, ['-version']).status === 0
const mockSource = bytes => {
  const target = { displayPath: 'https://remote.invalid/never-pass-this-to-native' }
  let reads = 0
  return { target, size: bytes.length, ctx: { fs: { readByteRange: async (actual, { offset, length }) => {
    assert.equal(actual, target); reads++; return bytes.subarray(offset, offset + length)
  } } }, reads: () => reads }
}
const tempImages = async () => (await readdir(tmpdir())).filter(name => name.startsWith('dsh-preview-image-')).sort()

test('native image rejects unlisted extensions, input size and pre-abort before filesystem access', async () => {
  const ctx = { fs: { readByteRange() { assert.fail('must not read') } } }
  await assert.rejects(convertNativeImage({ ctx, suffix: 'svg', size: 0 }), { status: 415 })
  await assert.rejects(convertNativeImage({ ctx, suffix: 'tif', size: NATIVE_IMAGE_LIMIT + 1 }), { status: 413 })
  const controller = new AbortController(); controller.abort(new Error('cancelled'))
  await assert.rejects(convertNativeImage({ ctx, suffix: 'tif', size: 1, signal: controller.signal }), /cancelled/)
  assert.throws(() => nativeImagePolicy('SVG'), { status: 415 })
})

test('child process output cap, timeout, cancellation and missing-tool feedback', async () => {
  await assert.rejects(runImageProcess('definitely-missing-image-magick-binary', [], {}), error => error.status === 503 && /DSH_PREVIEW_MAGICK/.test(error.message))
  await assert.rejects(runImageProcess(process.execPath, ['-e', 'process.stdout.write(Buffer.alloc(4096))'], {}, undefined, 128), { status: 413 })
  await assert.rejects(runImageProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {}, undefined, 1024, 50), /time limit/)
  const controller = new AbortController()
  const pending = runImageProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {}, controller.signal)
  controller.abort(new Error('cancel child'))
  await assert.rejects(pending, /cancel child/)
})

test('real restricted TIFF conversion reads ctx.fs and cleans private staging', { skip: !available }, async () => {
  const before = await tempImages()
  const input = execFileSync(magick, ['-size', '2x3', 'xc:red', 'TIFF:-'])
  const source = mockSource(input)
  const output = await convertNativeImage({ ...source, suffix: 'tiff' })
  assert.equal(source.reads(), 1)
  assert.equal(output.width, 2); assert.equal(output.height, 3)
  assert.deepEqual([...output.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  assert.deepEqual(await tempImages(), before)
  await assert.rejects(convertNativeImage({ ...mockSource(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), suffix: 'tiff' }), { status: 422 })
  assert.deepEqual(await tempImages(), before)
})

test('real first-frame selection and dimension guard', { skip: !available }, async () => {
  const input = execFileSync(magick, ['-size', '2x3', 'xc:red', '-size', '4x5', 'xc:blue', 'TIFF:-'])
  const output = await convertNativeImage({ ...mockSource(input), suffix: 'tif' })
  assert.equal(output.width, 2); assert.equal(output.height, 3)
  const wide = execFileSync(magick, ['-size', '10001x1', 'xc:red', 'TIFF:-'])
  await assert.rejects(convertNativeImage({ ...mockSource(wide), suffix: 'tif' }), error => [413, 422].includes(error.status))
})

test('restricted native policy blocks external paths, pseudo-coders and delegates', { skip: !available }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-image-policy-test-'))
  try {
    await writeFile(join(directory, 'policy.xml'), nativeImagePolicy('TIFF', directory))
    await writeFile(join(directory, 'input'), execFileSync(magick, ['-size', '1x1', 'xc:red', 'TIFF:-']))
    await writeFile(join(directory, 'secret.tif'), execFileSync(magick, ['-size', '1x1', 'xc:blue', 'TIFF:-']))
    const options = { cwd: directory, env: { ...process.env, MAGICK_CONFIGURE_PATH: directory, HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory } }
    for (const input of ['TIFF:secret.tif', `TIFF:${join(directory, 'secret.tif')}`, 'https://127.0.0.1:9/secret.tif', 'MVG:input', 'SVG:input', '@input']) {
      const result = spawnSync(magick, [input, 'PNG:-'], { ...options, timeout: 5000 })
      assert.notEqual(result.status, 0, input)
      assert.match(result.stderr.toString(), /security policy|not authorized|no decode delegate/, input)
    }
    const policy = execFileSync(magick, ['-list', 'policy'], options).toString()
    assert.match(policy, /Policy: Delegate\s+rights: None\s+pattern: \*/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('native preview downscales large images without upscaling small images', { skip: !available }, async () => {
  const input = execFileSync(magick, ['-size', '3072x1536', 'xc:red', '-depth', '8', '-compress', 'Zip', 'TIFF:-'])
  const output = await convertNativeImage({ ...mockSource(input), suffix: 'tif' })
  assert.equal(output.sourceWidth, 3072); assert.equal(output.sourceHeight, 1536)
  assert.equal(output.width, 2560); assert.equal(output.height, 1280)
})

for (const format of ['AVIF', 'JXL']) {
  test(`real ${format} conversion when the installed build supplies its encoder`, { skip: !available }, async t => {
    const generated = spawnSync(magick, ['-size', '2x3', 'xc:red', `${format}:-`])
    if (generated.status !== 0) return t.skip(`${format} encoder unavailable`)
    const output = await convertNativeImage({ ...mockSource(generated.stdout), suffix: format.toLowerCase() })
    assert.equal(output.width, 2); assert.equal(output.height, 3)
  })
}
