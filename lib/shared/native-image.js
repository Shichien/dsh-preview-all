import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openFile } from './fs.js'
import { withNativeInput } from './native-input.js'
import { HttpError, sendBytes } from './http.js'
import { createGate } from './gate.js'
import { suffixOf } from '../kinds.js'

export const NATIVE_IMAGE_LIMIT = 96 * 1024 * 1024
export const NATIVE_IMAGE_EDGE = 2560
const OUTPUT_LIMIT = 64 * 1024 * 1024
const PIXELS = 40_000_000
const TIMEOUT = 30_000
const gate = createGate(1)
const RAW = ['3fr', 'arw', 'cr2', 'cr3', 'crw', 'dcr', 'dng', 'erf', 'fff', 'iiq', 'k25', 'kdc', 'mef', 'mos', 'mrw', 'nef', 'nrw', 'orf', 'pef', 'raf', 'raw', 'rw2', 'rwl', 'sr2', 'srf', 'srw', 'x3f']
const CODERS = Object.freeze({ tiff: 'TIFF', tif: 'TIFF', psd: 'PSD', psb: 'PSB', avif: 'AVIF', heic: 'HEIC', heif: 'HEIF', hif: 'HEIF', jxl: 'JXL', ...Object.fromEntries(RAW.map(ext => [ext, ext.toUpperCase()])) })

/** Only fixed basenames enter native commands; user paths never do. */
export function nativeImagePolicy(coder, directory) {
  const xml = value => value.replaceAll('\\', '\\\\').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  // Refuse glob metacharacters instead of accidentally widening the path grant.
  if (directory && /[\[\]*?{}]/.test(directory)) throw new HttpError(503, 'temporary directory cannot be safely expressed in ImageMagick policy')
  const paths = directory ? `\n<policy domain="path" rights="read" pattern="${xml(join(directory, 'input'))}"/>\n<policy domain="path" rights="write" pattern="${xml(join(directory, '-'))}"/>` : ''
  if (!Object.values(CODERS).includes(coder)) throw new HttpError(415, 'unsupported native image format')
  return `<?xml version="1.0"?><policymap>
<policy domain="delegate" rights="none" pattern="*"/>
<policy domain="filter" rights="none" pattern="*"/>
<policy domain="coder" rights="none" pattern="*"/>
<policy domain="coder" rights="read" pattern="${coder}"/>
<policy domain="coder" rights="write" pattern="PNG"/>
<policy domain="path" rights="none" pattern="*"/>
<policy domain="path" rights="read" pattern="input"/>
<policy domain="path" rights="write" pattern="-"/>${paths}
<policy domain="resource" name="memory" value="256MiB"/>
<policy domain="resource" name="map" value="0"/>
<policy domain="resource" name="disk" value="0"/>
<policy domain="resource" name="width" value="10000"/>
<policy domain="resource" name="height" value="10000"/>
<policy domain="resource" name="area" value="40MP"/>
<policy domain="resource" name="list-length" value="4"/>
<policy domain="resource" name="thread" value="2"/>
<policy domain="resource" name="time" value="30"/>
<policy domain="system" name="max-memory-request" value="256MiB"/>
</policymap>`
}

/** Bounded child lifetime and output; wait for close before deleting its cwd. */
export function runImageProcess(executable, args, options, signal, limit = OUTPUT_LIMIT, timeoutMs = TIMEOUT) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { ...options, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let failure, length = 0, errors = ''
    const chunks = []
    const stop = error => { failure ??= error; child.kill('SIGKILL') }
    const abort = () => stop(signal.reason ?? new Error('aborted'))
    const timer = setTimeout(() => stop(new HttpError(413, 'ImageMagick conversion exceeded its time limit')), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.on('error', error => { failure ??= new HttpError(503, error.code === 'ENOENT'
      ? 'ImageMagick is not installed; install magick on PATH or set DSH_PREVIEW_MAGICK to its executable'
      : 'ImageMagick could not start') })
    child.stdout.on('data', chunk => {
      length += chunk.length
      if (length > limit) stop(new HttpError(413, 'ImageMagick output exceeds the preview limit'))
      else if (!failure) chunks.push(chunk)
    })
    child.stderr.on('data', chunk => { if (errors.length < 4096) errors += chunk.toString('utf8').slice(0, 4096 - errors.length) })
    child.on('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure) reject(failure)
      else if (code !== 0) reject(new HttpError(422, `ImageMagick cannot safely decode this image with its installed codecs: ${errors.trim().slice(0, 1000) || `exit ${code}`}`))
      else resolve(Buffer.concat(chunks, length))
    })
  })
}

/** Source MUST be read through ctx.fs first; never pass a user path to native code.
 * ImageMagick limits its pixel cache, not all allocations in third-party codecs.
 * Delegates are forbidden: builds requiring dcraw/heif-convert fail explicitly.
 */
export async function convertNativeImage({ ctx, target, size, suffix, signal }) {
  const coder = CODERS[String(suffix).toLowerCase()]
  if (!coder) throw new HttpError(415, 'unsupported native image format')
  const executable = process.env.DSH_PREVIEW_MAGICK || 'magick'
  if (executable === 'off') throw new HttpError(503, 'ImageMagick image conversion is disabled (DSH_PREVIEW_MAGICK=off)')
  return gate(signal, () => withNativeInput({ ctx, target, size, limit: NATIVE_IMAGE_LIMIT, signal,
    label: 'image', prefix: 'dsh-preview-image-' }, async directory => {
      await writeFile(join(directory, 'policy.xml'), nativeImagePolicy(coder, directory), { mode: 0o600, flag: 'wx' })
      // Remove inherited ImageMagick overrides; only this private config may add policy.
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^MAGICK_/i.test(key)))
      Object.assign(env, { MAGICK_CONFIGURE_PATH: directory, MAGICK_TEMPORARY_PATH: directory, HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory, OMP_NUM_THREADS: '2' })
      const options = { cwd: directory, env }
      // Fail closed if a binary ignores our configuration (or is an older incompatible version).
      const policies = (await runImageProcess(executable, ['-list', 'policy'], options, signal, 64 * 1024)).toString()
      const policyBlocks = policies.split(/\r?\nPath: /).slice(1)
      const ownPath = join(directory, 'policy.xml')
      const conflictingPolicy = policyBlocks.some(block => !block.startsWith(`${ownPath}\n`) && !block.startsWith(`${ownPath}\r\n`) && /Policy: (?!Undefined)\w+/.test(block))
      if (!policies.includes(ownPath) || conflictingPolicy || !/Policy: Delegate[\s\S]*?rights: None/.test(policies)) {
        throw new HttpError(503, 'ImageMagick did not load the required restricted conversion policy')
      }
      const input = `${coder}:input[0]`
      const dimensions = (await runImageProcess(executable, ['identify', '-ping', '-format', '%w %h', input], options, signal, 128)).toString().trim()
      const match = /^(\d+) (\d+)$/.exec(dimensions)
      if (!match) throw new HttpError(422, 'ImageMagick returned invalid image dimensions')
      const width = Number(match[1]), height = Number(match[2])
      if (width < 1 || height < 1 || width > 10000 || height > 10000 || width * height > PIXELS) throw new HttpError(413, 'image exceeds the 40 megapixel / 10000 pixel dimension preview limit')
      // The sidebar needs a bounded preview, not a full-resolution decoded bitmap.
      const png = await runImageProcess(executable, [input, '-auto-orient', '-resize', `${NATIVE_IMAGE_EDGE}x${NATIVE_IMAGE_EDGE}>`, '-strip', '-depth', '8', 'PNG:-'], options, signal)
      if (png.length < 24 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new HttpError(422, 'ImageMagick did not return a PNG')
      const outputWidth = png.readUInt32BE(16), outputHeight = png.readUInt32BE(20)
      if (!outputWidth || !outputHeight || outputWidth > NATIVE_IMAGE_EDGE || outputHeight > NATIVE_IMAGE_EDGE) throw new HttpError(413, 'converted image exceeds the preview dimension limit')
      return { png, width: outputWidth, height: outputHeight, sourceWidth: width, sourceHeight: height }
  }))
}

/** Shared picture route entry point for ?converted=1. */
export async function serveConvertedImage({ ctx, req, res, sessionId, path, signal }) {
  const { target, size } = await openFile(ctx, sessionId, path, signal)
  const decoded = await convertNativeImage({ ctx, target, size, suffix: suffixOf(path), signal })
  sendBytes(req, res, decoded.png, 'image/png', {
    'x-image-width': String(decoded.width), 'x-image-height': String(decoded.height),
    'x-image-source-width': String(decoded.sourceWidth), 'x-image-source-height': String(decoded.sourceHeight),
  })
}
