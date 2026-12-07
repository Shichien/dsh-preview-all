import { chmod, mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpError } from './http.js'
import { formatBytes } from './fs.js'

/** Only this fixed window is held in JS while a native decoder's input is staged. */
export const STAGING_WINDOW = 4 * 1024 * 1024

/** Read through ctx.fs permissions, stage a private copy, and remove it after use.
 * The callback must settle only after all children using the copy have closed.
 */
export async function withNativeInput({ ctx, target, size, limit, signal, label, prefix }, run) {
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  if (!Number.isSafeInteger(size) || size < 0) throw new HttpError(422, `${label} has an invalid file size`)
  if (size > limit) throw new HttpError(413, `${label} is ${formatBytes(size)}; the preview limit is ${formatBytes(limit)}`)
  const directory = await mkdtemp(join(tmpdir(), prefix))
  try {
    await chmod(directory, 0o700)
    const path = join(directory, 'input')
    const file = await open(path, 'wx', 0o600)
    try {
      let offset = 0
      while (offset < size) {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted')
        const length = Math.min(STAGING_WINDOW, size - offset)
        const piece = await ctx.fs.readByteRange(target, { offset, length }, signal)
        if (signal?.aborted) throw signal.reason ?? new Error('aborted')
        if (!piece.byteLength) throw new HttpError(409, `${label} changed while it was being read; reload and retry`)
        if (piece.byteLength > length) throw new HttpError(422, 'File service returned more bytes than requested')
        let written = 0
        while (written < piece.byteLength) {
          if (signal?.aborted) throw signal.reason ?? new Error('aborted')
          const result = await file.write(piece, written, piece.byteLength - written, offset + written)
          if (!result.bytesWritten) throw new HttpError(500, 'Could not stage preview input')
          written += result.bytesWritten
        }
        offset += piece.byteLength
      }
    } finally {
      await file.close()
    }
    if (signal?.aborted) throw signal.reason ?? new Error('aborted')
    return await run(directory, path)
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
