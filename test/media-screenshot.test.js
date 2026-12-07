import { test } from 'node:test'
import assert from 'node:assert/strict'
import createPanel from '../lib/formats/media/client.js'
import createRuntime from '../lib/formats/media/client-runtime.js'

const tick = () => new Promise(resolve => setImmediate(resolve))
function setup(t) {
  const encodes = [], downloads = [], clips = [], cleanups = []
  t.after(() => cleanups.forEach(cleanup => cleanup()))
  let fail = false, clipboardPending
  const replace = (key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key])
  }
  replace('window', { addEventListener() {}, removeEventListener() {} })
  replace('document', { addEventListener() {}, removeEventListener() {}, createElement: () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage() { if (fail) throw new Error('capture failed') } }),
    toBlob(callback) { encodes.push({ callback, width: this.width, height: this.height }) },
  }) })
  replace('navigator', { clipboard: { write: value => { clips.push(value); return clipboardPending ?? Promise.resolve() } } })
  replace('ClipboardItem', class { constructor(value) { this.value = value } })
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: value => ({ current: value }), useCallback: fn => fn,
    useEffect: fn => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup) }, useLayoutEffect() {},
  }
  const runtime = { ...createRuntime(), readJson: (_key, fallback) => fallback, downloadBlob: (blob, name) => downloads.push({ blob, name }) }
  const Panel = createPanel({ React, runtime, previewUrl: () => '/stream', messageForStatus: x => x, basenameOfPath: x => x, stemOf: x => x })
  const tree = Panel({ tab: {}, file: { path: 'clip.mp4' }, base: '', info: { media: { kind: 'video' } }, t: key => key })
  const video = { readyState: 2, videoWidth: 3840, videoHeight: 2160, currentTime: 30, duration: 120 }
  tree.children[0].children[0].props.ref(video)
  return {
    encodes, downloads, clips, video,
    fail(value) { fail = value },
    holdClipboard() { let release; clipboardPending = new Promise(resolve => { release = resolve }); return release },
    key(key, repeat = false, ctrlKey = true) {
      const event = { key, repeat, ctrlKey, prevented: false, preventDefault() { this.prevented = true }, stopPropagation() {} }
      tree.props.onKeyDownCapture(event)
      return event
    },
    clickCopy() { tree.children[1].children[1].props.onClick() },
    finish(index = encodes.length - 1) { encodes[index].callback(new Blob(['png'], { type: 'image/png' })) },
  }
}

test('copy/save and button clicks share one full-resolution frame encode', async t => {
  const h = setup(t)
  h.key('c')
  for (let i = 0; i < 19; i++) h.key('c', true)
  h.key('s'); h.clickCopy()
  assert.equal(h.encodes.length, 1)
  assert.equal(h.encodes[0].width * h.encodes[0].height * 4, 33177600)
  h.finish(); await tick()
  assert.equal(h.clips.length, 1)
  for (const key of ['c', 's']) assert.equal(h.key(key, true).prevented, true)
  assert.equal(h.encodes.length, 1)
  h.key('s'); h.clickCopy()
  assert.equal(h.encodes.length, 2)
  h.finish(); await tick()
  assert.equal(h.downloads.length, 1)
  h.key('ArrowRight', true, false)
  assert.equal(h.video.currentTime, 35)
})

test('screenshot gate covers clipboard work and recovers after capture errors', async t => {
  const h = setup(t)
  const release = await h.holdClipboard()
  h.key('c'); h.finish(); await tick()
  h.key('s')
  assert.equal(h.encodes.length, 1)
  release(); await tick()
  h.fail(true)
  h.key('s'); await tick()
  h.fail(false)
  h.key('s')
  assert.equal(h.encodes.length, 2)
  h.finish(); await tick()
  assert.equal(h.downloads.length, 1)
})
