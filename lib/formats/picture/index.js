/**
 * Pictures: AVIF, HEIC, HEIF and JXL — containers the browser may decode itself.
 *
 * They are handed to `<img>` untouched, with the right content type. When the
 * browser cannot decode one, the panel falls back to the binary info card.
 */
import { basename } from 'node:path'
import { attachment, BASE_HEADERS, writeChunk } from '../../shared/http.js'
import { openFile, readHead } from '../../shared/fs.js'
import { suffixOf } from '../../kinds.js'
import { inspectBinary } from '../binary/inspect.js'
import { parseRange } from '../media/format.js'
import { serveConvertedImage } from '../../shared/native-image.js'

/** Content types for images handed to `<img>` untouched. */
const PICTURE_TYPES = Object.freeze({
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', jxl: 'image/jxl',
})

function pictureTypeOf(path) {
  return PICTURE_TYPES[suffixOf(path)]
}

/** `GET /preview/info` payload: the picture needs no parsing, only a card. */
export async function describe({ ctx, target, suffix, signal }) {
  const head = await readHeadSafe(ctx, target, signal)
  const info = inspectBinary(head, suffix)
  return { picture: true, raster: { format: info.summary, details: info.details } }
}

/** Only the summary matters here; a failed header read must not fail the panel. */
async function readHeadSafe(ctx, target, signal) {
  try {
    return await readHead(ctx, target, 256 * 1024, signal)
  } catch {
    return new Uint8Array(0)
  }
}

/** `GET /preview/picture`: the original container bytes. */
export async function serve({ ctx, req, res, url, sessionId, path, signal }) {
  if (url?.searchParams.get('converted') === '1') return serveConvertedImage({ ctx, req, res, sessionId, path, signal })
  const type = pictureTypeOf(path) ?? 'application/octet-stream'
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
    const data = await ctx.fs.readByteRange(target, { offset, length: Math.min(1024 * 1024, end - offset + 1) }, signal)
    if (data.byteLength === 0) {
      // The file shrank after stat; do not end a body shorter than promised.
      res.destroy()
      return
    }
    await writeChunk(res, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    offset += data.byteLength
  }
  res.end()
}

export function downloadTypeOf(path) {
  return pictureTypeOf(path)
}
