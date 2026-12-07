/**
 * Archive work that runs off the Host thread (see `lib/shared/offload.js`).
 *
 * Only for archives that have to be read whole: TAR, the compressed streams,
 * 7z and RAR. Expanding a `.tar.bz2` or `.tar.xz` takes seconds in pure
 * JavaScript. ZIP directory lookup and member inflation also run here; only
 * the directory and the requested member's byte ranges cross from the Host.
 * Directory and compressed-stream caches share a single bounded slot.
 *
 * Expected failures are returned as `{ failure: { code, message } }`.
 */
import { ArchiveError, retainedArchiveBytes, listArchive, readArchiveEntry, buildZipDirectoryIndex, findZipDirectoryEntry, expandZipData } from './zip.js'

/** A compressed archive is kept, with its expanded form, when the two fit in this. */
const KEEP_LIMIT = 64 * 1024 * 1024
/** ...and dropped once nothing has asked for it for this long. */
const KEEP_MS = 60_000

/**
 * The last compressed archive opened: `{ key, bytes }`.
 *
 * Opening one member after listing would otherwise read the file and expand
 * the stream again, seconds each time for bzip2 or xz. Only small archives are
 * kept, only one, and only for a while; a plain TAR is cheap to read again and
 * is never kept.
 */
let kept
let keptZip
let keptTimer
const ZIP_RESULTS_LIMIT = 64 * 1024

function forget() {
  clearTimeout(keptTimer)
  kept = undefined
  keptZip = undefined
}

function keepAlive() {
  clearTimeout(keptTimer)
  keptTimer = setTimeout(forget, KEEP_MS)
  keptTimer.unref()
}

/** Keep `bytes` under `key` if it was expanded and is small enough; otherwise keep nothing. */
function remember(key, bytes) {
  if (kept?.bytes === bytes) {
    keepAlive()
    return
  }
  forget()
  const retained = retainedArchiveBytes(bytes)
  if (typeof key !== 'string' || retained === undefined || retained > KEEP_LIMIT) return
  kept = { key, bytes }
  keepAlive()
}

function failureOf(error) {
  if (error instanceof ArchiveError) return { code: error.code, message: error.message }
  throw error
}

/** Only what the listing panel shows crosses the thread boundary. */
function slim(entry) {
  return {
    name: entry.name,
    size: entry.size,
    packed: entry.packed,
    dir: entry.dir === true,
    encrypted: entry.encrypted === true,
    modified: entry.modified,
    method: entry.method,
  }
}

/**
 * List an archive.
 * @param {Uint8Array} bytes the whole file
 * @param {{ path: string, key?: string, maxEntries: number, maxOutputBytes: number }} args
 *   `key` names this exact version of the file, for `entry` to find it again
 */
export function list(bytes, { path, key, maxEntries, maxOutputBytes }) {
  try {
    const listed = listArchive(bytes, path, { maxEntries, maxOutputBytes })
    remember(key, bytes)
    return { listed: { format: listed.format, note: listed.note, entries: listed.entries.map(slim) } }
  } catch (error) {
    return { failure: failureOf(error), stage: 'list' }
  }
}

/**
 * Find one member and extract it; the stream is expanded once for both steps.
 *
 * Called without bytes it answers from the kept archive, or `{ miss: true }`
 * when that is not the file `key` names; the caller then sends the bytes.
 * @param {Uint8Array | undefined} bytes
 * @param {{ path: string, key?: string, member: string, maxEntries: number, maxBytes: number, maxOutputBytes: number }} args
 */
export function entry(bytes, { path, key, member, maxEntries, maxBytes, maxOutputBytes }) {
  if (bytes === undefined) {
    if (kept === undefined || kept.key !== key) return { miss: true }
    bytes = kept.bytes
  }
  let listed
  try {
    listed = listArchive(bytes, path, { maxEntries, maxOutputBytes })
  } catch (error) {
    return { failure: failureOf(error), stage: 'list' }
  }
  remember(key, bytes)
  const found = listed.entries.find((candidate) => candidate.name === member)
  if (found === undefined) return { missing: true }
  try {
    const data = readArchiveEntry(bytes, path, found, { maxBytes, maxOutputBytes })
    // A member is usually a slice of the archive or of its expanded form. Send
    // a copy unless the member is a whole buffer nothing here still needs:
    // moving a buffer the kept archive rests on would empty it.
    const movable = kept?.bytes !== bytes && data.byteLength === data.buffer.byteLength
    return { data: movable ? data : data.slice() }
  } catch (error) {
    return { failure: failureOf(error), stage: 'read' }
  }
}

/**
 * Look up one ZIP member. Cache bounded directory bytes and a compact index,
 * plus at most 128 recently requested results, all within the shared budget.
 * Oversized indexes fall back to scans without allocating per-entry objects.
 * The Host reopens/stats the file before supplying a scoped, versioned key.
 */
export function zipLookup(bytes, { key, where, member, maxEntries }) {
  let cache
  if (bytes === undefined) {
    if (typeof key !== 'string' || keptZip?.key !== key || keptZip.maxEntries !== maxEntries) return { miss: true }
    cache = keptZip
    bytes = cache.bytes
    where = cache.where
    keepAlive()
    if (cache.results.has(member)) return cache.results.get(member)
  } else {
    forget()
    // Account for the backing allocation, including any tail view.
    if (typeof key === 'string' && bytes.buffer.byteLength + ZIP_RESULTS_LIMIT <= KEEP_LIMIT) {
      cache = keptZip = { key, bytes, where, maxEntries, results: new Map(), resultBytes: 0 }
      keepAlive()
    }
  }
  let result
  try {
    if (cache && !cache.indexAttempted) {
      cache.indexAttempted = true
      try {
        cache.index = buildZipDirectoryIndex(bytes, where, maxEntries, KEEP_LIMIT - bytes.buffer.byteLength - ZIP_RESULTS_LIMIT)
      } catch (error) {
        cache.invalid = { failure: failureOf(error), stage: 'list' }
      }
    }
    if (cache?.invalid) result = cache.invalid
    else {
      const found = findZipDirectoryEntry(bytes, where, maxEntries, member, cache?.index)
      result = found === undefined ? { missing: true } : { entry: found }
    }
  } catch (error) {
    result = { failure: failureOf(error), stage: 'list' }
  }
  const cost = member.length * 4 + 512 + (result.failure?.message.length ?? 0) * 2
  if (cache && cost <= ZIP_RESULTS_LIMIT) {
    while (cache.results.size >= 128 || cache.resultBytes + cost > ZIP_RESULTS_LIMIT) {
      const oldest = cache.results.keys().next().value
      const prior = cache.results.get(oldest)
      cache.resultBytes -= oldest.length * 4 + 512 + (prior.failure?.message.length ?? 0) * 2
      cache.results.delete(oldest)
    }
    cache.results.set(member, result)
    cache.resultBytes += cost
  }
  return result
}

/** Deflate can take tens of ms even for a permitted 16 MiB member. */
export function zipExpand(bytes, { entry, maxBytes }) {
  try { return { data: expandZipData(bytes, entry, maxBytes) } }
  catch (error) { return { failure: failureOf(error), stage: 'read' } }
}
