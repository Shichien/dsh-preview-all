import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import createFontPanel from '../lib/formats/font/client.js'

test('explicit preview accepts extensionless files and TS media without changing automatic patterns', () => {
  let definition
  const context = vm.createContext({
    ID: 'dsh-preview-all', KIND: 'preview-all', NS: 'preview-all', PATTERNS: ['*.mp4'],
    migrateLegacyTabs() {}, fileOf: address => address.startsWith('file:') ? { path: address.slice(5) } : undefined,
    basenameOf: x => x,
  })
  vm.runInContext(readFileSync(new URL('../lib/client/60-apply.js', import.meta.url), 'utf8'), context)
  context.apply({ locale: { bind: () => () => '' },
    effect: (fn, name) => { if (name.endsWith(': tab type')) fn() },
    sidebarRightTabs: { register: value => { definition = value } },
  })
  assert.equal(definition.canOpen('file:clip.ts'), true)
  assert.equal(definition.canOpen('file:unknown'), true)
  assert.equal(definition.canOpen('https://example.com'), false)
  assert.equal(definition.patterns[0], '*.mp4')
})

test('font preview never labels a fallback system font as the target specimen', () => {
  for (const [format, loaded, expectSpecimen] of [['pfb', true, false], ['eot', true, false], ['ttf', false, false], ['ttf', undefined, false], ['ttf', true, true]]) {
    const Panel = createFontPanel({
      React: { createElement: (tag, props, ...children) => ({ tag, props, children }),
        useMemo: fn => fn(), useState: () => [loaded], useEffect() {} },
      previewUrl: () => 'https://example.test/font', detailList: () => null,
    })
    const tree = JSON.stringify(Panel({ file: {}, base: '', info: { font: { format } }, t: k => k }))
    assert.equal(tree.includes('dpa-specimen'), expectSpecimen, `${format} / ${loaded}`)
  }
})
