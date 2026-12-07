// Isolated before/after probe (run each mode in a fresh process):
// node --expose-gc test/decompress-memory.bench.mjs before path/to/archive.tar.bz2
// node --expose-gc test/decompress-memory.bench.mjs after path/to/archive.tar.bz2
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const [mode, path] = process.argv.slice(2)
assert.ok(mode === 'before' || mode === 'after', 'mode must be before or after')
assert.ok(path, 'provide a bzip2 or xz archive fixture')
assert.ok(global.gc, 'run with --expose-gc')
let source = await readFile(new URL('../lib/formats/archive/decompress.js', import.meta.url), 'utf8')
if (mode === 'before') {
  const branch = 'if (this.buffer.length <= COMPACT_MAX_CAPACITY &&'
  assert.ok(source.includes(branch), 'compaction branch must exist')
  source = source.replace(branch, 'if (false && this.buffer.length <= COMPACT_MAX_CAPACITY &&')
}
const { decompressAll, sniffCompression } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
const input = new Uint8Array(await readFile(path))
const format = sniffCompression(input)
const samples = []
for (let i = 0; i < 3; i += 1) {
  global.gc()
  const rssBefore = process.memoryUsage().rss
  const start = performance.now()
  let output = decompressAll(format, input)
  const elapsedMs = performance.now() - start
  const rssAfter = process.memoryUsage().rss
  const logical = output.byteLength
  const backing = output.buffer.byteLength
  const sha256 = createHash('sha256').update(output).digest('hex')
  global.gc()
  samples.push({ elapsedMs, rssBefore, rssAfter, retainedRss: process.memoryUsage().rss, logical, backing, retainedArchiveBytes: input.buffer.byteLength + backing, sha256 })
  output = undefined
}
console.log(JSON.stringify({ mode, inputBytes: input.byteLength, peakRssBytes: process.resourceUsage().maxRSS * 1024, samples }, null, 2))
