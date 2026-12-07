import { spawn } from 'node:child_process'
import { open } from 'node:fs/promises'
import { openFile } from './fs.js'
import { withNativeInput } from './native-input.js'
import { HttpError, BASE_HEADERS, writeChunk } from './http.js'
import { createGate } from './gate.js'
import { extensionOf, mediaKindOf, parseRange } from '../formats/media/format.js'

export const MEDIA_INPUT_LIMIT = 256 * 1024 * 1024
export const MEDIA_OUTPUT_LIMIT = 128 * 1024 * 1024
const TIMEOUT = 60_000
const gate = createGate(1)
// Force a single-file demuxer. Never allow playlist, concat, image2, or auto-probing.
const DEMUXERS = Object.freeze(Object.fromEntries([
  ['mov', 'mp4 m4v mov f4v m4a m4b 3gp 3g2'], ['matroska', 'mkv mka webm weba'],
  ['avi', 'avi divx'], ['asf', 'asf wmv wma'], ['flv', 'flv'], ['ogg', 'ogg oga ogv opus'],
  ['mpeg', 'mpg mpeg m2v vob'], ['mpegts', 'ts mts m2ts'], ['rm', 'rm rmvb'],
  ['wav', 'wav'], ['mp3', 'mp3'], ['flac', 'flac'], ['aac', 'aac'], ['ac3', 'ac3'],
  ['dts', 'dts'], ['aiff', 'aif aiff'], ['ape', 'ape'], ['wv', 'wv'], ['amr', 'amr'],
].flatMap(([demuxer, suffixes]) => suffixes.split(' ').map(suffix => [suffix, demuxer]))))

export function mediaConversionArgs(suffix) {
  const demuxer = DEMUXERS[suffix]
  if (!demuxer) throw new HttpError(415, 'This media container has no safe conversion backend')
  return ['-hide_banner', '-loglevel', 'error', '-nostdin', '-max_alloc', '67108864',
    '-protocol_whitelist', 'fd,pipe', '-format_whitelist', demuxer, '-f', demuxer,
    ...(demuxer === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-threads', '2', '-max_pixels', '40000000', '-fd', '3', '-i', 'fd:', '-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '2', '-filter_threads', '1',
    '-vf', "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1']
}

function execute(executable, args, cwd, signal, inputFd) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    // Inherit only the staged input descriptor; file/network protocols stay disabled.
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', inputFd] })
    const chunks = []
    let length = 0, failure, errors = ''
    const stop = cause => { failure ??= cause; child.kill('SIGKILL') }
    const abort = () => stop(signal.reason ?? new Error('aborted'))
    const timer = setTimeout(() => stop(new HttpError(413, 'Media conversion exceeded the 60 second preview limit')), TIMEOUT)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.on('error', error => { failure ??= new HttpError(503, error.code === 'ENOENT'
      ? 'FFmpeg is not installed; install ffmpeg on PATH or set DSH_PREVIEW_FFMPEG to its executable'
      : 'FFmpeg could not start') })
    child.stdout.on('data', data => {
      length += data.length
      if (length > MEDIA_OUTPUT_LIMIT) stop(new HttpError(413, 'Converted media exceeds the 128 MiB preview limit'))
      else if (!failure) chunks.push(data)
    })
    child.stderr.on('data', data => { if (errors.length < 2048) errors += data.toString().slice(0, 2048 - errors.length) })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code !== 0) reject(new HttpError(422, `FFmpeg cannot convert this file: ${errors.trim() || `exit ${code}`}`))
      else if (length < 12) reject(new HttpError(422, 'FFmpeg returned no playable media'))
      else resolve(Buffer.concat(chunks, length))
    })
  })
}

export async function convertNativeMedia({ ctx, target, size, suffix, signal }) {
  const args = mediaConversionArgs(suffix)
  const executable = process.env.DSH_PREVIEW_FFMPEG || 'ffmpeg'
  if (executable === 'off') throw new HttpError(503, 'FFmpeg media conversion is disabled (DSH_PREVIEW_FFMPEG=off)')
  return gate(signal, () => withNativeInput({ ctx, target, size, limit: MEDIA_INPUT_LIMIT, signal,
    label: 'media', prefix: 'dsh-preview-media-' }, async (directory, path) => {
    const input = await open(path, 'r')
    try {
      return await execute(executable, args, directory, signal, input.fd)
    } finally {
      await input.close()
    }
  }))
}

export async function serveConvertedMedia({ ctx, req, res, sessionId, path, signal }) {
  const { target, size } = await openFile(ctx, sessionId, path, signal)
  const bytes = await convertNativeMedia({ ctx, target, size, suffix: extensionOf(path), signal })
  const range = parseRange(req.headers.range, bytes.length)
  const headers = { ...BASE_HEADERS, 'content-type': mediaKindOf(path) === 'audio' ? 'audio/mp4' : 'video/mp4', 'accept-ranges': 'bytes' }
  if (range.kind === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${bytes.length}` })
    res.end()
    return
  }
  const start = range.kind === 'partial' ? range.start : 0
  const end = range.kind === 'partial' ? range.end : bytes.length - 1
  if (range.kind === 'partial') headers['content-range'] = `bytes ${start}-${end}/${bytes.length}`
  headers['content-length'] = String(end - start + 1)
  res.writeHead(range.kind === 'partial' ? 206 : 200, headers)
  if (req.method !== 'HEAD') await writeChunk(res, bytes.subarray(start, end + 1))
  res.end()
}
