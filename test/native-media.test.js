import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { convertNativeMedia, serveConvertedMedia, mediaConversionArgs, MEDIA_INPUT_LIMIT } from '../lib/shared/native-media.js'

function source(bytes) {
  const reads = []
  return { reads, ctx: { fs: {
    resolve: async () => ({ displayPath: '/private/clip.avi', targetKey: 'opaque' }),
    stat: async () => ({ type: 'file', size: bytes.length }),
    readByteRange: async (target, { offset, length }) => {
      assert.equal(target.targetKey, 'opaque')
      reads.push([offset, length])
      return bytes.subarray(offset, offset + length)
    },
  } }, target: { targetKey: 'opaque' }, size: bytes.length, suffix: 'avi', signal: new AbortController().signal }
}

test('media conversion fixes demuxers, protocols and disables MOV external data references', () => {
  const mov = mediaConversionArgs('mp4')
  assert.equal(mov[mov.indexOf('-protocol_whitelist') + 1], 'fd,pipe')
  assert.equal(mov[mov.indexOf('-format_whitelist') + 1], 'mov')
  assert.equal(mov[mov.indexOf('-enable_drefs') + 1], '0')
  assert.equal(mov[mov.indexOf('-use_absolute_path') + 1], '0')
  assert.equal(mov[mov.indexOf('-i') + 1], 'fd:')
  assert.equal(mov[mov.indexOf('-fd') + 1], '3')
  assert.equal(mov[mov.indexOf('-max_pixels') + 1], '40000000')
  assert.ok(mov.indexOf('-max_pixels') < mov.indexOf('-i'))
  for (const suffix of ['m3u8', 'concat', 'sdp', 'mid']) assert.throws(() => mediaConversionArgs(suffix), { status: 415 })
})

test('media conversion rejects oversize, truncated and aborted inputs', async () => {
  const input = source(Buffer.from('abc'))
  await assert.rejects(convertNativeMedia({ ...input, size: MEDIA_INPUT_LIMIT + 1 }), { status: 413 })
  assert.deepEqual(input.reads, [])
  await assert.rejects(convertNativeMedia({ ...input, size: 4 }), { status: 409 })
  await assert.rejects(convertNativeMedia({ ...input, signal: AbortSignal.abort(new Error('cancelled')) }), /cancelled/)
})

test('missing FFmpeg reports an actionable service error', async () => {
  const previous = process.env.DSH_PREVIEW_FFMPEG
  process.env.DSH_PREVIEW_FFMPEG = 'missing-dsh-preview-ffmpeg-tool'
  try {
    await assert.rejects(convertNativeMedia(source(Buffer.from('abc'))), error => error.status === 503 && /FFmpeg is not installed/.test(error.message))
  } finally {
    if (previous === undefined) delete process.env.DSH_PREVIEW_FFMPEG
    else process.env.DSH_PREVIEW_FFMPEG = previous
  }
})

const ffmpeg = process.env.DSH_PREVIEW_FFMPEG || 'ffmpeg'
const available = spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status === 0

test('decoder rejects an AVI declaring more than 40 million pixels before scaling', { skip: !available }, async () => {
  const fixture = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=size=16x16:rate=1', '-t', '1', '-c:v', 'rawvideo', '-pix_fmt', 'bgr24', '-f', 'avi', 'pipe:1'], { windowsHide: true, maxBuffer: 1024 * 1024 })
  assert.equal(fixture.status, 0, fixture.stderr?.toString())
  const bytes = Buffer.from(fixture.stdout)
  const strf = bytes.indexOf(Buffer.from('strf'))
  assert.ok(strf > 0)
  bytes.writeInt32LE(10000, strf + 12)
  bytes.writeInt32LE(10000, strf + 16)
  await assert.rejects(convertNativeMedia(source(bytes)), error => error.status === 422 && /pixel|image size|dimensions/i.test(error.message))
})

test('real FFmpeg converts audio-only WAV with audio MP4 MIME', { skip: !available }, async () => {
  const fixture = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=0.2', '-f', 'wav', 'pipe:1'], { windowsHide: true, maxBuffer: 1024 * 1024 })
  assert.equal(fixture.status, 0, fixture.stderr?.toString())
  const input = source(fixture.stdout)
  const chunks = []
  const res = { writeHead(code, headers) { this.status = code; this.headers = headers }, write(chunk) { chunks.push(chunk); return true }, end() {} }
  await serveConvertedMedia({ ...input, path: '/song.wav', req: { method: 'GET', headers: {} }, res })
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'audio/mp4')
  const decode = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-map', '0:a:0', '-f', 'null', '-'], { input: Buffer.concat(chunks), windowsHide: true })
  assert.equal(decode.status, 0, decode.stderr?.toString())
})

test('real FFmpeg converts staged AVI to MP4 and route honors Range and HEAD', { skip: !available }, async () => {
  const fixture = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc=size=64x48:rate=3', '-t', '1', '-c:v', 'ffv1', '-f', 'avi', 'pipe:1'], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
  assert.equal(fixture.status, 0, fixture.stderr?.toString())
  const input = source(fixture.stdout)
  const output = await convertNativeMedia(input)
  assert.ok(input.reads.length > 0)
  assert.equal(output.toString('ascii', 4, 8), 'ftyp')
  const decode = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 'null', '-'], { input: output, windowsHide: true })
  assert.equal(decode.status, 0, decode.stderr?.toString())
  const movInput = { ...source(output), suffix: 'mp4' }
  const movOutput = await convertNativeMedia(movInput)
  assert.equal(movOutput.toString('ascii', 4, 8), 'ftyp')
  for (const [method, range, status] of [['GET', 'bytes=0-15', 206], ['HEAD', 'bytes=0-15', 206], ['GET', 'bytes=999999999-', 416]]) {
    const chunks = []
    const res = { writeHead(code, headers) { this.status = code; this.headers = headers }, write(chunk) { chunks.push(chunk); return true }, end() {} }
    await serveConvertedMedia({ ...input, path: '/clip.avi', req: { method, headers: { range } }, res })
    assert.equal(res.status, status)
    if (status === 206) {
      assert.equal(res.headers['content-length'], '16')
      assert.match(res.headers['content-range'], /^bytes 0-15\/\d+$/)
      if (method === 'GET') assert.deepEqual(Buffer.concat(chunks), output.subarray(0, 16))
      else assert.equal(chunks.length, 0)
    } else assert.match(res.headers['content-range'], /^bytes \*\/\d+$/)
  }
})
