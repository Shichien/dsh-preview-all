/**
 * Rasters: TIFF, PSD and camera raw, which no browser decodes.
 *
 * A complete embedded JPEG is reused when available; otherwise pixels become
 * a PNG. Only the header is read for the info payload;
 * the pixels are fetched lazily when the image element asks for them, and
 * decoded on a worker thread (`./tasks.js`): a large image takes seconds.
 */
import { HttpError, sendBytes } from '../../shared/http.js'
import { openFile, readCapped, readHead } from '../../shared/fs.js'
import { runTask } from '../../shared/offload.js'
import { serveConvertedImage } from '../../shared/native-image.js'
import { suffixOf } from '../../kinds.js'
import { inspectBinary } from '../binary/inspect.js'

/** Cap for a raster decoded on the Host. */
export const LIMIT = 96 * 1024 * 1024
/** Bytes read to describe a raster without decoding it. */
export const INFO_LIMIT = 256 * 1024

/** `GET /preview/info` payload: format and dimensions from the header only. */
export async function describe({ ctx, target, suffix, signal }) {
  const head = await readHead(ctx, target, INFO_LIMIT, signal)
  const info = inspectBinary(head, suffix)
  return { raster: { format: info.summary, details: info.details } }
}

/** `GET /preview/raster`: a complete JPEG preview or decoded PNG. */
export async function serve({ ctx, req, res, url, sessionId, path, signal }) {
  if (url?.searchParams.get('converted') === '1') return serveConvertedImage({ ctx, req, res, sessionId, path, signal })
  const { target, size } = await openFile(ctx, sessionId, path, signal)
  const bytes = await readCapped(ctx, target, size, LIMIT, signal, 'image')
  if (bytes.length !== size) throw new HttpError(409, 'Image changed while it was being read; reload and retry')
  const decoded = await runTask('raster', 'preview', bytes, {}, signal)
  if (decoded.failure !== undefined) throw new HttpError(decoded.failure.code === 'too-large' ? 413 : 422, decoded.failure.message)
  if (decoded.unknown === true) throw new HttpError(415, 'not a raster image this server can decode')
  sendBytes(req, res, decoded.bytes, decoded.type, {
    'x-image-width': String(decoded.width),
    'x-image-height': String(decoded.height),
    'x-image-source-width': String(decoded.sourceWidth ?? decoded.width),
    'x-image-source-height': String(decoded.sourceHeight ?? decoded.height),
  })
}
