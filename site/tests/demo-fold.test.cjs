'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SITE = path.join(__dirname, '..')
const core = require(path.join(SITE, 'demo-core.js'))
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8')

let failed = 0
const check = (name, fn) => {
  try {
    fn()
    console.log('ok   ' + name)
  } catch (e) {
    failed += 1
    console.log('FAIL ' + name + ': ' + String(e.message).split('\n')[0])
  }
}

const { foldCount, foldPick } = core
// 4 items of 80 px with 4 px gaps need 332 px; the "..." button is 36 px.
check('foldCount: all fit', () => assert.strictEqual(foldCount(500, 80, 4, 36, 4, false), 4))
check('foldCount: exact fit by 0 px', () => assert.strictEqual(foldCount(332, 80, 4, 36, 4, false), 4))
check('foldCount: 1 px short folds', () => assert.strictEqual(foldCount(331, 80, 4, 36, 4, false), 3))
check('foldCount: one item', () => assert.strictEqual(foldCount(10, 80, 4, 36, 1, false), 1))
check('foldCount: at least one shows', () => assert.strictEqual(foldCount(40, 80, 4, 36, 4, false), 1))
check('foldCount: no items with extras', () => assert.strictEqual(foldCount(100, 0, 4, 36, 0, true), 0))
check('foldCount: extras keep the "..." room even when all fit', () => assert.strictEqual(foldCount(332, 80, 4, 36, 4, true), 3))
check('foldPick: all shown', () => assert.deepStrictEqual(foldPick(3, 3, 1), [0, 1, 2]))
check('foldPick: selected first', () => assert.deepStrictEqual(foldPick(5, 2, 0), [0, 1]))
check('foldPick: selected last takes the last place', () => assert.deepStrictEqual(foldPick(5, 2, 4), [0, 4]))
check('foldPick: selected folded takes the last place', () => assert.deepStrictEqual(foldPick(5, 3, 3), [0, 1, 3]))
check('foldPick: nothing selected', () => assert.deepStrictEqual(foldPick(5, 2, -1), [0, 1]))
check('the count is the same whichever item is selected', () => {
  for (let sel = -1; sel < 6; sel += 1) {
    assert.strictEqual(foldPick(6, foldCount(300, 80, 4, 36, 6, false), sel).length, 3)
  }
})

// demo-ui.js needs a DOM to run its functions, so the export is read from the source.
const ui = read('demo-ui.js')
check('foldRow is defined and exported on BOSUI', () => {
  assert.ok(/const foldRow = /.test(ui))
  assert.ok(/root\.BOSUI = \{[^}]*\bfoldRow\b[^}]*\}/.test(ui))
})

const strings = JSON.parse(read('demo-data.json')).strings
check('more_actions and fold_on exist in both languages', () => {
  for (const k of ['more_actions', 'fold_on']) assert.ok(strings[k] && strings[k].en && strings[k].km && strings[k].src, k)
  assert.ok(strings.fold_on.en.includes('{n}') && strings.fold_on.km.includes('{n}'))
})

const css = read('demo.css').replace(/\/\*[\s\S]*?\*\//g, '')
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }))
const naming = (cls) => rules.filter((r) => new RegExp('\\.' + cls + '(?![\\w-])').test(r.sel))
const scrolls = (r) => /(^|[;\s])overflow(-x)?:\s*(auto|scroll)/.test(r.body)

check('converted rows never scroll sideways', () => {
  for (const cls of ['ctabs', 'vchips', 'rchips', 'rs-tabs', 'fold', 'fold-row']) {
    assert.deepStrictEqual(naming(cls).filter(scrolls).map((r) => r.sel), [], cls)
  }
})
// The Invoices row (a later slice) still uses .cs-chips; the session filters must not.
check('the session filters are a fold row, not a scrolling chip row', () => {
  const sess = read('demo-manage.js').split('const sessionsRoot')[1].split('host.append(')[0]
  assert.ok(!/cs-chips?\b/.test(sess))
  assert.ok(/foldRow\(/.test(sess))
})
check('the converted rows are built with foldRow', () => {
  for (const [file, stem] of [['demo.js', 'area'], ['demo.js', 'play'], ['demo-sell.js', 'rs-tab'], ['demo-manage.js', 'ctab'], ['demo-manage.js', 'cs'], ['demo-manage.js', 'range'], ['demo-manage.js', 'view'], ['demo-views.js', 'dash']]) {
    assert.ok(new RegExp("act: '" + stem + "',").test(read(file)), file + ' ' + stem)
  }
})
check('.stage-acts does not wrap', () => assert.deepStrictEqual(naming('stage-acts').filter((r) => /flex-wrap:\s*wrap/.test(r.body)).map((r) => r.sel), []))
check('the old area picker grid and "Watch it" wrap rules are gone', () => {
  assert.ok(!/repeat\(6, 1fr\)/.test(css))
  assert.ok(!/\.stage-side \.stage-acts > \.opt/.test(css))
})

if (failed) {
  console.log(failed + ' fold check(s) failed')
  process.exit(1)
}
console.log('demo fold checks passed')
