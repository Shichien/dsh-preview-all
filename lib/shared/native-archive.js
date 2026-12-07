import { spawn } from 'node:child_process'
import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, isAbsolute } from 'node:path'

export const NATIVE_INPUT_LIMIT = 192 * 1024 * 1024
export const NATIVE_MISSING_NOTE = '7-Zip is unavailable; install 7-Zip or set DSH_PREVIEW_7ZIP to enable entry previews.'
export class NativeArchiveError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

/** Discover only an existing executable; never install software or invoke a shell. */
export async function find7Zip(env = process.env) {
  const candidates = env.DSH_PREVIEW_7ZIP ? [env.DSH_PREVIEW_7ZIP] : []
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const name of process.platform === 'win32' ? ['7zz.exe', '7z.exe'] : ['7zz', '7z']) candidates.push(join(directory, name))
  }
  if (process.platform === 'win32') {
    for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) candidates.push(join(root, '7-Zip', '7z.exe'))
  }
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    try { await access(candidate, constants.X_OK); return candidate } catch { /* optional dependency */ }
  }
}

/** Bounded stdout, bounded stderr, cancellation and deadline. Wait for close before cleanup. */
export function runNative(executable, args, { signal, maxBytes = 16 * 1024 * 1024, timeoutMs = 30000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new NativeArchiveError('aborted', 'archive preview aborted')); return }
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd })
    let failure, length = 0, stderrLength = 0
    const chunks = [], errors = []
    const stop = (error) => { failure ??= error; child.kill('SIGKILL') }
    const abort = () => stop(signal.reason ?? new NativeArchiveError('aborted', 'archive preview aborted'))
    const timer = setTimeout(() => stop(new NativeArchiveError('timeout', '7-Zip preview timed out')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk) => {
      length += chunk.length
      if (length > maxBytes) stop(new NativeArchiveError('too-large', '7-Zip output exceeds the preview limit'))
      else if (!failure) chunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderrLength += chunk.length
      if (stderrLength > 65536) stop(new NativeArchiveError('too-large', '7-Zip diagnostic output exceeds the preview limit'))
      else errors.push(chunk)
    })
    child.on('error', (error) => { failure ??= new NativeArchiveError('unavailable', `7-Zip could not start: ${error.code ?? 'unknown error'}`) })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code !== 0) {
        const encrypted = /password|encrypted/i.test(Buffer.concat(errors).toString('utf8'))
        reject(new NativeArchiveError(encrypted ? 'encrypted' : 'invalid', encrypted ? 'archive is encrypted; password-protected previews are unavailable' : `7-Zip could not read this archive (exit ${code})`))
      } else resolve(Buffer.concat(chunks, length))
    })
    if (signal?.aborted) abort()
  })
}

export function safeNativeMember(name) {
  return typeof name === 'string' && name !== '' && !/[\x00-\x1f\x7f*?]/.test(name) && !name.startsWith('@')
}

/** Parse technical listing records strictly: ambiguous metadata must never select a member. */
export function parseNativeListing(bytes, { maxEntries = 200000 } = {}) {
  const text = Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n')
  const marker = text.indexOf('\n----------\n')
  if (marker < 0) throw new NativeArchiveError('invalid', '7-Zip returned an unrecognized listing')
  const header = text.slice(0, marker)
  const entries = []
  for (const block of text.slice(marker + 12).split(/\n\n+/)) {
    if (!block.trim()) continue
    const fields = Object.create(null)
    for (const line of block.split('\n')) {
      if (line === '') continue
      const split = line.indexOf(' = ')
      if (split < 1 || Object.hasOwn(fields, line.slice(0, split))) throw new NativeArchiveError('invalid', 'ambiguous 7-Zip listing metadata')
      fields[line.slice(0, split)] = line.slice(split + 3)
    }
    if (typeof fields.Path !== 'string') throw new NativeArchiveError('invalid', 'missing archive member name')
    const size = /^\d+$/.test(fields.Size ?? '') ? Number(fields.Size) : undefined
    const dir = fields.Folder === '+' || /^D/.test(fields.Attributes ?? '')
    entries.push({ name: fields.Path, size: Number.isSafeInteger(size) ? size : undefined,
      packed: /^\d+$/.test(fields['Packed Size'] ?? '') ? Number(fields['Packed Size']) : undefined,
      dir, encrypted: fields.Encrypted === '+', modified: fields.Modified,
      unsafe: !safeNativeMember(fields.Path) || Object.hasOwn(fields, 'Symbolic Link') || Object.hasOwn(fields, 'Hard Link'),
      native: true })
    if (entries.length > maxEntries) throw new NativeArchiveError('too-large', '7-Zip listing exceeds the entry limit')
  }
  const counts = new Map()
  for (const entry of entries) { const key = entry.name.replaceAll('\\', '/'); counts.set(key, (counts.get(key) ?? 0) + 1) }
  for (const entry of entries) entry.unsafe ||= counts.get(entry.name.replaceAll('\\', '/')) !== 1
  return { format: /^Type = (.+)$/m.exec(header)?.[1]?.toLowerCase() ?? 'archive', entries }
}

/** Bytes must come from ctx.fs. The native process sees only this private copy. */
export async function nativeArchive(bytes, { executable, member, signal, maxBytes = 16 * 1024 * 1024,
  maxEntries = 200000, runner = runNative, timeoutMs = 30000 } = {}) {
  if (bytes.byteLength > NATIVE_INPUT_LIMIT) throw new NativeArchiveError('too-large', 'archive exceeds the 192 MiB native preview limit')
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  executable ??= await find7Zip()
  if (!executable) throw new NativeArchiveError('unavailable', NATIVE_MISSING_NOTE)
  if (member !== undefined && !safeNativeMember(member)) throw new NativeArchiveError('unsupported', 'archive member name cannot be selected safely')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-preview-archive-'))
  try {
    await chmod(directory, 0o700)
    const input = join(directory, 'input.archive')
    await writeFile(input, bytes, { mode: 0o600, flag: 'wx' })
    const options = { signal, timeoutMs, cwd: directory }
    const listing = await runner(executable, ['l', '-slt', '-sccUTF-8', '-p-', '--', input], { ...options, maxBytes: 64 * 1024 * 1024 })
    const listed = parseNativeListing(listing, { maxEntries })
    if (member === undefined) return listed
    const matches = listed.entries.filter((entry) => entry.name === member)
    if (matches.length === 0) throw new NativeArchiveError('missing', 'no such entry')
    const entry = matches[0]
    if (matches.length !== 1 || entry.unsafe) throw new NativeArchiveError('unsupported', 'duplicate or unsafe archive member name')
    if (entry.encrypted) throw new NativeArchiveError('encrypted', 'entry is encrypted; password-protected previews are unavailable')
    if (entry.dir) throw new NativeArchiveError('unsupported', 'entry is a directory')
    if (entry.size === undefined || entry.size > maxBytes) throw new NativeArchiveError('too-large', 'entry exceeds the preview limit or has unknown size')
    const data = await runner(executable, ['x', '-so', '-spd', '-ssc', '-r-', '-y', '-p-', '--', input, member], { ...options, maxBytes })
    if (data.byteLength > maxBytes || data.byteLength !== entry.size) throw new NativeArchiveError('invalid', 'extracted entry size does not match the archive listing')
    return data
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
