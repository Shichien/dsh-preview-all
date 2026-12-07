import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const tick = () => new Promise(resolve => setImmediate(resolve))
function harness() {
  let cursor = 0, effects = [], commands
  const slots = [], requests = []
  const tab = { contentId: 'a.tif', actions: { bindCommands(value) { commands = value } } }
  const memo = (fn, deps) => {
    const index = cursor++
    if (!slots[index] || deps.some((value, i) => value !== slots[index].deps[i])) slots[index] = { deps, value: fn() }
    return slots[index].value
  }
  function Panel() {}
  const context = vm.createContext({
    useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useRef: value => memo(() => ({ current: value }), []),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useEffect(fn, deps) {
      const index = cursor++
      if (!slots[index] || deps.some((value, i) => value !== slots[index].deps[i])) {
        const previous = slots[index]
        slots[index] = { deps }
        effects.push(() => { previous?.cleanup?.(); slots[index].cleanup = fn() })
      }
    },
    fileOf: path => ({ path }), pageBase: () => '/preview', kindHint: () => undefined,
    loadPanel: async () => Panel,
    previewUrl: (base, route, file) => `${base}/${route}?path=${file.path}`,
    fetch: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })),
    AbortController, AbortSignal,
    h: (tag, props, ...children) => ({ tag, props, children }), OWN_CHROME: new Set(['media']),
    headerBar: () => 'header', statusPanel: message => message, messageForStatus: status => `HTTP ${status}`,
  })
  vm.runInContext(readFileSync(new URL('../lib/client/50-body.js', import.meta.url), 'utf8'), context)
  return {
    tab, requests,
    render() { cursor = 0; return context.PreviewBody({ useTabInfo: () => ({ tab }), t: key => key }) },
    flush() { const pending = effects; effects = []; pending.forEach(run => run()) },
    refresh() { commands.refresh() },
    close() { slots.forEach(slot => slot?.cleanup?.()) },
    async ready(index, kind = 'raster') {
      requests[index].resolve({ ok: true, json: async () => ({ kind, name: requests[index].url }) })
      await tick()
    },
    panel(tree) { return tree.tag === Panel ? tree : tree.children.find(child => child?.tag === Panel) },
  }
}

for (const next of ['b.tif', 'b.mp4', 'b.woff2']) {
  test(`file switch to ${next} cannot commit an old panel with a new path`, async () => {
    const h = harness()
    try {
      h.render(); h.flush(); await h.ready(0)
      assert.equal(h.panel(h.render()).props.file.path, 'a.tif')
      h.tab.contentId = next
      const beforeEffects = h.render()
      assert.equal(h.panel(beforeEffects), undefined)
      assert.deepEqual(beforeEffects.children, ['loading'])
      h.flush()
      assert.equal(h.requests[0].options.signal.aborted, true)
      await h.ready(1, next.endsWith('mp4') ? 'media' : 'font')
      assert.equal(h.panel(h.render()).props.file.path, next)
      assert.equal(h.requests.length, 2)
    } finally { h.close() }
  })
}

test('refresh replaces request identity before effects and stale replies cannot overwrite it', async () => {
  const h = harness()
  try {
    h.render(); h.flush(); await h.ready(0)
    assert.ok(h.panel(h.render()))
    h.refresh()
    assert.equal(h.panel(h.render()), undefined)
    h.flush()
    h.tab.contentId = 'c.mp4'
    h.render(); h.flush()
    await h.ready(1)
    assert.equal(h.panel(h.render()), undefined)
    await h.ready(2, 'media')
    assert.equal(h.panel(h.render()).props.file.path, 'c.mp4')
  } finally { h.close() }
})

test('visibility changes preserve the current media panel and do not refetch', async () => {
  const h = harness()
  try {
    h.tab.contentId = 'a.mp4'
    h.render(); h.flush(); await h.ready(0, 'media')
    const active = h.panel(h.render())
    h.tab.visible = false
    const hidden = h.panel(h.render()); h.flush()
    assert.equal(hidden.tag, active.tag)
    assert.equal(hidden.props.info, active.props.info)
    assert.equal(h.requests.length, 1)
  } finally { h.close() }
})
