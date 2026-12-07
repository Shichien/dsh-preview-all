import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describe } from '../lib/formats/media/index.js'
import createPanel from '../lib/formats/media/client.js'
import createRuntime from '../lib/formats/media/client-runtime.js'

function player(media) {
  const slots = []
  let cursor = 0
  let tree
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) {
      const index = cursor++
      return slots[index] ??= { current: initial }
    },
    useCallback: fn => fn, useEffect() {}, useLayoutEffect() {},
  }
  const Panel = createPanel({ React, runtime: createRuntime(),
    previewUrl: (_base, route) => `http://localhost/${route}`, messageForStatus: status => `HTTP ${status}`,
    basenameOfPath: path => path, stemOf: name => name })
  const find = (node, type) => {
    if (!node || typeof node !== 'object') return undefined
    if (node.type === type) return node
    return node.children.map(child => find(child, type)).find(Boolean)
  }
  return {
    render() {
      cursor = 0
      tree = Panel({ tab: {}, file: { path: '/clip.mkv' }, base: '', info: { media }, t: key => key })
      return find(tree, media.kind === 'audio' ? 'audio' : 'video')
    },
    text: () => JSON.stringify(tree),
    button(label) {
      const visit = node => {
        if (!node || typeof node !== 'object') return undefined
        if (node.type === 'button' && node.children.includes(label)) return node
        return node.children.map(visit).find(Boolean)
      }
      return visit(tree)
    },
  }
}

test('media metadata does not guess browser codec support from a container suffix', () => {
  for (const path of ['clip.mp4', 'clip.mkv', 'clip.avi', 'song.mka']) {
    const info = describe({ path }).media
    assert.equal(Object.hasOwn(info, 'playable'), false)
    assert.equal(typeof info.type, 'string')
  }
})

test('successful native playback never shows an extension-based unsupported warning', () => {
  for (const kind of ['video', 'audio']) {
    // Older host metadata must not override actual browser playback either.
    const panel = player({ kind, playable: false })
    const element = panel.render()
    const native = { volume: 1, muted: false }
    element.props.ref(native)
    element.props.onPlay({ currentTarget: native })
    assert.ok(panel.render())
    assert.equal(panel.button('mediaConvert'), undefined)
    assert.doesNotMatch(panel.text(), /unsupported|dvp-notice/)
  }
})

test('conversion is explicit, runs once, and plays a blob URL only after success', async t => {
  let finish
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    requests.push([url, options])
    return new Promise(resolve => { finish = resolve })
  })
  t.mock.method(URL, 'createObjectURL', () => 'blob:converted')
  const revoked = []
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url))
  const panel = player({ kind: 'video' })
  const element = panel.render()
  const native = { volume: 1, muted: false, error: { code: 3 } }
  element.props.ref(native)
  await element.props.onError({ currentTarget: native })
  panel.render()
  assert.equal(requests.length, 0)
  const action = panel.button('mediaConvert').props.onClick
  const pending = action()
  await action()
  panel.render()
  assert.equal(requests.length, 1)
  assert.equal(requests[0][0], 'http://localhost/media-convert')
  assert.equal(panel.button('mediaConverting').props.disabled, true)
  finish({ ok: true, blob: async () => new Blob(['mp4']) })
  await pending
  assert.equal(panel.render().props.src, 'blob:converted')
  panel.button('reload').props.onClick()
  assert.equal(panel.render().props.src, 'http://localhost/stream')
  assert.deepEqual(revoked, ['blob:converted'])
})

test('conversion errors remain visible and do not automatically retry', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503, text: async () => 'FFmpeg is not installed' }))
  const panel = player({ kind: 'video' })
  const element = panel.render()
  const native = { volume: 1, muted: false, error: { code: 3 } }
  element.props.ref(native)
  await element.props.onError({ currentTarget: native })
  panel.render()
  await panel.button('mediaConvert').props.onClick()
  assert.equal(panel.render(), undefined)
  assert.match(panel.text(), /FFmpeg is not installed/)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(panel.button('mediaConvert').props.disabled, false)
})

test('actual media failure still distinguishes unsupported codecs and HTTP failures', async t => {
  for (const [status, expected] of [[200, 'unsupported'], [404, 'HTTP 404']]) {
    t.mock.method(globalThis, 'fetch', async () => ({ ok: status === 200, status }))
    const panel = player({ kind: 'video' })
    const element = panel.render()
    const native = { volume: 1, muted: false, error: { code: 4 } }
    element.props.ref(native)
    await element.props.onError({ currentTarget: native })
    assert.equal(panel.render(), undefined)
    assert.ok(panel.text().includes(expected))
    t.mock.restoreAll()
  }
})
