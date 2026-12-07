/**
 * Media: video and audio, played by a native `<video>` / `<audio>` element over
 * the byte-range route.
 *
 * Browser and installed codec support determine whether playback succeeds;
 * the panel reports actual playback errors and keeps a download link available.
 */
import { basename } from 'node:path'
import { attachment, BASE_HEADERS, HttpError, writeChunk } from '../../shared/http.js'
import { openFile } from '../../shared/fs.js'
import { mediaKindOf, mediaTypeOf, parseRange } from './format.js'
export { serveConvertedMedia } from '../../shared/native-media.js'

/** Bytes read from the filesystem per window while streaming. */
const WINDOW_BYTES = 1024 * 1024

/** `GET /preview/info` payload: container metadata cannot predict codec support. */
export function describe({ path }) {
  return { media: { kind: mediaKindOf(path), type: mediaTypeOf(path) } }
}

/**
 * `GET /preview/stream`: the file itself, with Range support so the player can
 * seek without downloading everything first.
 */
export async function serve({ ctx, req, res, url, sessionId, path, signal }) {
  const type = mediaTypeOf(path)
  if (type === undefined) throw new HttpError(415, 'not a supported media file')
  const { target, size, displayPath } = await openFile(ctx, sessionId, path, signal)
  const headers = { ...BASE_HEADERS, 'content-type': type, 'accept-ranges': 'bytes' }
  if (url.searchParams.get('download') === '1') headers['content-disposition'] = attachment(basename(displayPath))

  const range = parseRange(req.headers.range, size)
  if (range.kind === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` })
    res.end()
    return
  }
  const start = range.kind === 'partial' ? range.start : 0
  const end = range.kind === 'partial' ? range.end : size - 1
  const length = size === 0 ? 0 : end - start + 1
  if (range.kind === 'partial') headers['content-range'] = `bytes ${start}-${end}/${size}`
  headers['content-length'] = String(length)
  res.writeHead(range.kind === 'partial' ? 206 : 200, headers)
  if (req.method === 'HEAD' || length === 0) {
    res.end()
    return
  }

  for (let offset = start; offset <= end;) {
    if (signal.aborted) return
    const want = Math.min(WINDOW_BYTES, end - offset + 1)
    const data = await ctx.fs.readByteRange(target, { offset, length: want }, signal)
    if (data.byteLength === 0) {
      // The file shrank under us; the promised length can no longer be met.
      res.destroy()
      return
    }
    await writeChunk(res, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    offset += data.byteLength
  }
  res.end()
}
