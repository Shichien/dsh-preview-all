import { test } from 'node:test'
import assert from 'node:assert/strict'
import createImageBody from '../lib/client/image.js'

function harness() {
  let value = {}, effect, cleanup, dependencies
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: () => [value, next => { value = typeof next === 'function' ? next(value) : next }],
    useEffect: (next, deps) => {
      if (!dependencies || deps.some((d, i) => d !== dependencies[i])) { cleanup?.(); effect = next; dependencies = deps }
    },
  }
  const Image = createImageBody({ React, previewUrl: (base, route, file, extra) => `${base}/${route}?path=${file.path}${extra ? '&converted=1' : ''}`, detailList: x => x })
  const props = { file: { path: 'a.heic' }, base: 'https://host', info: {}, t: key => key, route: 'picture', failureKey: 'failed', detailsKey: 'raster' }
  return { render: () => { const result = Image(props); if (effect) { const run = effect; effect = undefined; cleanup = run() } return result }, props, cleanup: () => cleanup?.() }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('image retries converted route once, surfaces missing-tool feedback and resets on file change', async () => {
  const original = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, options) => { requests.push({ url, options }); return { ok: false, text: async () => 'ImageMagick is not installed' } }
  const h = harness()
  try {
    const first = h.render(); assert.equal(first.children[0].tag, 'img')
    first.children[0].props.onError()
    assert.equal(h.render().children[0].children[0], 'loading')
    await tick()
    assert.match(h.render().children[0].children[0], /ImageMagick is not installed/)
    assert.equal(requests.length, 1); assert.match(requests[0].url, /converted=1/)
    h.props.file = { path: 'b.jxl' }
    assert.equal(h.render().children[0].tag, 'img')
    assert.equal(requests[0].options.signal.aborted, true)
  } finally { h.cleanup(); globalThis.fetch = original }
})

test('converted image uses a blob URL and revokes it on cleanup', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true,
    headers: new Headers({ 'x-image-width': '2560', 'x-image-height': '1280', 'x-image-source-width': '4096', 'x-image-source-height': '2048' }),
    blob: async () => new Blob(['png'], { type: 'image/png' }) })
  const h = harness()
  try {
    h.render().children[0].props.onError(); h.render(); await tick()
    const url = h.render().children[0].props.src
    assert.match(url, /^blob:/)
    assert.equal(h.render().children[1].children[0], 'imageScaled')
    h.cleanup()
    await assert.rejects(original(url))
  } finally { h.cleanup(); globalThis.fetch = original }
})
