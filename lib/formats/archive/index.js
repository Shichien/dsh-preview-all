/**
 * Archives: a member listing, with in-place preview of text and image entries.
 *
 * ZIP containers — which is most of what this group claims — are read through
 * byte ranges: the central directory for a listing, one member's packed bytes
 * for a preview. Their size is irrelevant and nothing but the requested piece
 * is ever in memory.
 *
 * TAR, the compressed streams, 7z and RAR have no such index, so they are read
 * whole, capped at 192 MiB, and parsed on a worker thread (`./tasks.js`): a
 * `.tar.bz2` can take seconds to expand. A compressed stream may expand to at
 * most the same 192 MiB, and an extracted member is capped at 16 MiB. The
 * worker keeps the last small compressed archive for a minute, so opening its
 * members does not read and expand it again each time.
 */
import { HttpError, sendBytes } from '../../shared/http.js'
import { openFile, readCapped, readRange } from '../../shared/fs.js'
import { runTask } from '../../shared/offload.js'
import { find7Zip, nativeArchive, NativeArchiveError, NATIVE_MISSING_NOTE, safeNativeMember } from '../../shared/native-archive.js'
import { entryTypeOf, isTextish } from './entry-types.js'
import { ArchiveError, isZipByRanges, listZipRanged, readZipDirectoryRanged, readZipEntryRanged } from './zip.js'

/** Size cap for an archive that has to be read whole; larger requests are rejected. */
export const LIMIT = 192 * 1024 * 1024
/** Cap for the expanded form of a compressed stream: what a plain TAR may be. */
const OUTPUT_LIMIT = LIMIT
/** Cap for one member served to the in-place preview. */
const ENTRY_LIMIT = 16 * 1024 * 1024

/** Bytes sniffed to tell the container apart; a TAR header is one 512-byte block. */
const HEAD_BYTES = 512
/** What the listing panel receives. */
const LISTING = Object.freeze({ maxEntries: 5000, maxDirectoryBytes: 8 * 1024 * 1024 })
/** What a member lookup may scan to find an entry the listing truncated. */
const LOOKUP = Object.freeze({ maxEntries: 200000, maxDirectoryBytes: 64 * 1024 * 1024 })

/**
 * A name for this exact version of a file, so the worker can tell whether the
 * archive it kept is still the one on disk. `undefined` when the filesystem
 * service gives no version: then nothing is reused.
 */
const filesystemScopes = new WeakMap()
let nextFilesystemScope = 0
function keyOf(ctx, target, version, size) {
  const known = typeof version === 'string' || (typeof version === 'number' && Number.isFinite(version))
  if (!known || typeof target?.targetKey !== 'string') return undefined
  let scope = filesystemScopes.get(ctx.fs)
  if (scope === undefined) filesystemScopes.set(ctx.fs, scope = ++nextFilesystemScope)
  return JSON.stringify([scope, target.targetKey, version, size])
}

/** A byte-range reader over one opened file, and whether that file is a ZIP it can serve. */
async function probe(ctx, target, size, path, signal) {
  const read = (offset, length) => readRange(ctx, target, offset, length, signal)
  const head = await read(0, Math.min(size, HEAD_BYTES))
  const magic = Buffer.from(head.subarray(0, 8)).toString('hex')
  const nativeFormat = magic.startsWith('377abcaf271c') ? '7z'
    : magic.startsWith('526172211a07') ? 'rar'
      : magic.startsWith('4d534346') ? 'cab' : undefined
  return { read, ranged: nativeFormat === undefined && isZipByRanges(head, path), nativeFormat }
}

/**
 * `GET /preview/info` payload: the member listing.
 *
 * A file that fails to parse falls back to the binary panel instead of an
 * error, because the suffix promised an archive the bytes do not deliver.
 */
export async function describe({ ctx, target, size, version, path, signal }) {
  const { read, ranged, nativeFormat } = await probe(ctx, target, size, path, signal)
  let listed
  let nativeNote
  if (nativeFormat) {
    const executable = await find7Zip()
    if (executable && size <= LIMIT) {
      const bytes = await readCapped(ctx, target, size, LIMIT, signal, 'archive')
      try { listed = await nativeArchive(bytes, { executable, signal }) }
      catch (error) {
        if (!(error instanceof NativeArchiveError)) throw error
        nativeNote = error.message
      }
    } else nativeNote = size > LIMIT ? 'Native archive previews are limited to 192 MiB.' : NATIVE_MISSING_NOTE
    if (!listed && nativeFormat === 'cab') listed = { format: 'cab', entries: [] }
  }
  if (!listed && ranged) {
    try {
      listed = await listZipRanged(read, size, LISTING)
    } catch (error) {
      if (error instanceof ArchiveError) return { kind: 'binary', notice: error.message }
      throw error
    }
  } else if (!listed) {
    const bytes = await readCapped(ctx, target, size, LIMIT, signal, 'archive')
    const result = await runTask('archive', 'list', bytes, {
      path, key: keyOf(ctx, target, version, size), maxEntries: LISTING.maxEntries, maxOutputBytes: OUTPUT_LIMIT,
    }, signal)
    if (result.failure !== undefined) return { kind: 'binary', notice: [result.failure.message, nativeNote].filter(Boolean).join('; ') }
    listed = result.listed
  }
  let zipNative = false
  if (listed.format === 'zip' && listed.entries.some((entry) => entry.method !== 0 && entry.method !== 8)) {
    zipNative = size <= LIMIT && Boolean(await find7Zip())
    if (!zipNative) nativeNote = size > LIMIT ? 'ZIP methods requiring 7-Zip are limited to 192 MiB.' : NATIVE_MISSING_NOTE
  }
  const counts = new Map()
  for (const entry of listed.entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)
  const truncated = listed.entries.length > LISTING.maxEntries
  return {
    archive: {
      format: listed.format,
      note: [listed.note, nativeNote, truncated ? `listing truncated at ${LISTING.maxEntries} entries` : undefined].filter(Boolean).join('; ') || undefined,
      entries: listed.entries.slice(0, LISTING.maxEntries).map((entry) => {
        const type = entry.dir ? undefined : entryTypeOf(entry.name)
        return {
          name: entry.name,
          size: entry.size,
          packed: entry.packed,
          dir: entry.dir === true,
          encrypted: entry.encrypted === true,
          modified: entry.modified,
          previewable: !entry.dir && !entry.encrypted && !entry.unsafe && counts.get(entry.name) === 1
            && entry.size <= ENTRY_LIMIT
            && (!['7z', 'rar', 'rar4', 'rar5', 'cab'].includes(listed.format) || entry.native === true)
            && (listed.format !== 'zip' || entry.native || entry.method === 0 || entry.method === 8
              || (zipNative && safeNativeMember(entry.name)))
            && (type !== undefined || isTextish(entry.name)),
          image: type?.startsWith('image/') === true,
        }
      }),
    },
  }
}

/** The status for a member that could not be extracted. */
const statusOf = (code) => (code === 'too-large' ? 413 : code === 'missing' ? 404 : 415)

async function readNativeEntry(ctx, target, size, member, signal) {
  const bytes = await readCapped(ctx, target, size, LIMIT, signal, 'archive')
  try { return await nativeArchive(bytes, { member, signal, maxBytes: ENTRY_LIMIT }) }
  catch (error) {
    if (error instanceof NativeArchiveError) throw new HttpError(statusOf(error.code), error.message)
    throw error
  }
}

/** `GET /preview/entry`: one member, for the in-place preview. */
export async function serveEntry({ ctx, req, res, url, sessionId, path, signal }) {
  const member = url.searchParams.get('entry')
  if (member === null || member === '') throw new HttpError(400, 'entry is required')
  const { target, size, version } = await openFile(ctx, sessionId, path, signal)
  const { read, ranged, nativeFormat } = await probe(ctx, target, size, path, signal)
  let data
  if (nativeFormat) {
    data = await readNativeEntry(ctx, target, size, member, signal)
  } else if (ranged) {
    const key = keyOf(ctx, target, version, size)
    const args = { key, member, maxEntries: LOOKUP.maxEntries }
    let result = key === undefined ? { miss: true } : await runTask('archive', 'zipLookup', undefined, args, signal)
    if (result.miss === true) {
      try {
        const { directory, where } = await readZipDirectoryRanged(read, size, LOOKUP)
        result = await runTask('archive', 'zipLookup', directory, { ...args, where }, signal)
      } catch (error) {
        if (error instanceof ArchiveError) throw new HttpError(415, error.message)
        throw error
      }
    }
    if (result.failure !== undefined) throw new HttpError(statusOf(result.failure.code), result.failure.message)
    if (result.missing === true) throw new HttpError(404, 'no such entry')
    const entry = result.entry
    try {
      if (!entry.encrypted && !entry.dir && entry.method !== 0 && entry.method !== 8) {
        data = await readNativeEntry(ctx, target, size, member, signal)
      } else data = await readZipEntryRanged(read, entry, {
        maxBytes: ENTRY_LIMIT,
        expand: async (packed, metadata, maxBytes) => {
          if (metadata.method === 0) return packed
          const expanded = await runTask('archive', 'zipExpand', packed, { entry: metadata, maxBytes }, signal)
          if (expanded.failure) throw new HttpError(statusOf(expanded.failure.code), expanded.failure.message)
          return expanded.data
        },
      })
    } catch (error) {
      if (error instanceof ArchiveError) throw new HttpError(statusOf(error.code), error.message)
      throw error
    }
  } else {
    const key = keyOf(ctx, target, version, size)
    const args = { path, key, member, maxEntries: LOOKUP.maxEntries, maxBytes: ENTRY_LIMIT, maxOutputBytes: OUTPUT_LIMIT }
    // First ask the worker whether it still holds this version of the archive.
    let result = key === undefined ? { miss: true } : await runTask('archive', 'entry', undefined, args, signal)
    if (result.miss === true) {
      const bytes = await readCapped(ctx, target, size, LIMIT, signal, 'archive')
      result = await runTask('archive', 'entry', bytes, args, signal)
    }
    if (result.missing === true) throw new HttpError(404, 'no such entry')
    if (result.failure !== undefined) {
      throw new HttpError(result.stage === 'list' ? 415 : statusOf(result.failure.code), result.failure.message)
    }
    data = result.data
  }
  sendBytes(req, res, data, entryTypeOf(member) ?? 'application/octet-stream')
}
