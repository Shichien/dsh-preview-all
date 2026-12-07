/**
 * Fonts: a specimen sheet over a `@font-face` rule.
 *
 * The browser renders the specimen, so the Host only has to hand back the font
 * file with a content type the font loader accepts, plus the name table
 * metadata shown beside it.
 */
import { HttpError, BASE_HEADERS, writeChunk } from '../../shared/http.js'
import { openFile, readCapped, readRange, formatBytes } from '../../shared/fs.js'
import { sniffFontFormat } from './parse.js'
import { suffixOf } from '../../kinds.js'
import { runTask } from '../../shared/offload.js'

/** Cap for a font parsed on the Host. */
export const LIMIT = 64 * 1024 * 1024

/** Content types the `@font-face` loader accepts. */
const FONT_TYPES = Object.freeze({
  ttf: 'font/ttf', otf: 'font/otf', ttc: 'font/collection', woff: 'font/woff', woff2: 'font/woff2',
  eot: 'application/vnd.ms-fontobject', pfb: 'application/x-font-type1',
})

function fontTypeOf(path) {
  return FONT_TYPES[suffixOf(path)]
}

/** `GET /preview/info` payload: the name table, as far as it could be read. */
export async function describe({ ctx, target, size, path, signal }) {
  if (size > LIMIT) throw new HttpError(413, `font is ${formatBytes(size)}; the preview limit is ${formatBytes(LIMIT)}`)
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  // WOFF2 metadata is only its format; PFB has no supported metadata parser.
  // Check the bytes, not merely the suffix, so mislabeled sfnt fonts still parse.
  const head = await readRange(ctx, target, 0, Math.min(size, 38), signal)
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  const detected = sniffFontFormat(head)
  const headerOnly = detected === 'woff2'
    || (detected === undefined && suffixOf(path) === 'pfb' && head.length >= 6 && head[0] === 0x80 && head[1] === 0x01)
  const { info, format } = headerOnly
    ? { info: {}, format: detected ?? 'pfb' }
    : await runTask('font', 'metadata', await readCapped(ctx, target, size, LIMIT, signal, 'font'), { path }, signal)
  return {
    font: {
      format,
      family: info.family,
      subfamily: info.subfamily,
      fullName: info.fullName,
      version: info.version,
      designer: info.designer,
      license: info.license,
      copyright: info.copyright,
      unitsPerEm: info.unitsPerEm,
      glyphCount: info.glyphCount,
      weight: info.weight,
      italic: info.italic,
      ascent: info.ascent,
      descent: info.descent,
      lineGap: info.lineGap,
      outline: info.outline,
      collection: info.collection,
    },
  }
}

/** `GET /preview/font`: the font file itself, for the `@font-face` rule. */
export async function serve({ ctx, req, res, sessionId, path, signal }) {
  const { target, size } = await openFile(ctx, sessionId, path, signal)
  const type = fontTypeOf(path) ?? 'application/octet-stream'
  if (size > LIMIT) throw new HttpError(413, `font is ${formatBytes(size)}; the preview limit is ${formatBytes(LIMIT)}`)
  res.writeHead(200, { ...BASE_HEADERS, 'content-type': type, 'content-length': String(size) })
  if (req.method === 'HEAD') { res.end(); return }
  // The browser consumes the file; serving it needs no whole-font allocation.
  for (let offset = 0; offset < size;) {
    if (signal?.aborted) return
    const data = await ctx.fs.readByteRange(target, { offset, length: Math.min(1024 * 1024, size - offset) }, signal)
    if (signal?.aborted) return
    if (data.byteLength === 0 || data.byteLength > Math.min(1024 * 1024, size - offset)) {
      res.destroy()
      return
    }
    await writeChunk(res, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    offset += data.byteLength
  }
  res.end()
}

/** A font this plugin cannot parse still downloads under its own type. */
export function downloadTypeOf(path) {
  return fontTypeOf(path)
}
