'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SITE = path.join(__dirname, '..')
const core = require(path.join(SITE, 'demo-core.js'))
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8')

let failed = 0
const pending = []
const passed = (name) => console.log('ok   ' + name)
const failure = (name) => (e) => {
  failed += 1
  console.log('FAIL ' + name + ': ' + String(e.message).split('\n')[0])
}
const check = (name, fn) => {
  try {
    const out = fn()
    if (out) pending.push(out.then(() => passed(name), failure(name)))
    else passed(name)
  } catch (e) {
    failure(name)(e)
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
  for (const cls of ['ctabs', 'vchips', 'rchips', 'rs-tabs', 'fold', 'fold-row', 'order-strip', 'cart-head', 'rc-tool', 'top-tabs']) {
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
  for (const [file, stem] of [['demo.js', 'area'], ['demo.js', 'play'], ['demo-sell.js', 'rs-tab'], ['demo-manage.js', 'ctab'], ['demo-manage.js', 'cs'], ['demo-manage.js', 'range'], ['demo-manage.js', 'view'], ['demo-views.js', 'dash'], ['demo-sell.js', 'orders'], ['demo-sell.js', 'rc'], ['demo-ui.js', 'top']]) {
    assert.ok(new RegExp("act: '" + stem + "',").test(read(file)), file + ' ' + stem)
  }
})
check('.stage-acts does not wrap', () => assert.deepStrictEqual(naming('stage-acts').filter((r) => /flex-wrap:\s*wrap/.test(r.body)).map((r) => r.sel), []))
check('the old area picker grid and "Watch it" wrap rules are gone', () => {
  assert.ok(!/repeat\(6, 1fr\)/.test(css))
  assert.ok(!/\.stage-side \.stage-acts > \.opt/.test(css))
})
check('foldCount never exceeds the number of items', () => assert.strictEqual(foldCount(1000, 80, 4, 36, 4, true), 4))
check('lines beside a row neither scroll sideways nor wrap', () => {
  for (const cls of ['r-line', 'cs-fold']) assert.deepStrictEqual(naming(cls).filter(scrolls).map((r) => r.sel), [], cls)
  assert.deepStrictEqual(naming('stage-acts').filter((r) => /\.folds/.test(r.sel) && scrolls(r)).map((r) => r.sel), [])
  assert.deepStrictEqual(naming('rhead').filter((r) => /flex-wrap:\s*wrap/.test(r.body)).map((r) => r.sel), [])
})
check('foldRow measures without getBoundingClientRect', () => {
  const fit = ui.split('const fit = () => {')[1].split('const paint = (cur)')[0]
  assert.ok(!/getBoundingClientRect/.test(fit))
})
check('only foldRow makes an element with class fold', () => {
  const made = ['demo-ui.js', 'demo.js', 'demo-sell.js', 'demo-manage.js', 'demo-views.js'].flatMap((f) => (read(f).match(/class(Name)?: 'fold['\s]|classList\.add\('fold'\)/g) || []).map(() => f))
  assert.deepStrictEqual(made, ['demo-ui.js'])
})

// Fixes from the browser review of the phone view.
const bodyOf = (sel) => rules.filter((r) => r.sel.split(',').some((s) => s.trim() === sel)).map((r) => r.body).join(';')
check('no rule lets .cs-chips scroll sideways', () => assert.deepStrictEqual(naming('cs-chips').filter(scrolls).map((r) => r.sel), []))
check('the invoice state filters are a fold row', () => assert.ok(/act: 'iv-s',/.test(read('demo-manage.js'))))
check('on the phone the dashboard, products and sales screens have a fixed height, so they scroll', () => {
  for (const cls of ['dash', 'prod', 'sl']) assert.ok(/(^|[;\s])height:\s*100%/.test(bodyOf('.app-phone .' + cls)), cls)
})
check('the report select offers every report view', () => {
  const src = read('demo-manage.js')
  const views = ['overview', 'receipts'].concat(src.match(/const VIEWS = \[([^\]]*)\]/)[1].match(/[a-z]+/g))
  const offered = [...src.matchAll(/h\('option', \{ value: '([a-z]+)' \}/g)].map((m) => m[1])
  assert.deepStrictEqual(offered.sort(), views.sort())
})
check('the customer search text fits the box', () => assert.ok(strings.cu_search.en.length <= 22, strings.cu_search.en))
check('the points labels are Khmer where the system has Khmer', () => {
  for (const k of ['pts_earned', 'pts_redeemed', 'pts_reward']) assert.notStrictEqual(strings[k].km, strings[k].en, k)
})
check('the message bubble has no pill shape and takes its text width', () => {
  const body = bodyOf('.toast')
  assert.ok(!/border-radius:\s*var\(--app-r-pill\)/.test(body))
  assert.ok(/(^|[;\s])width:\s*max-content/.test(body))
})

// A small DOM: enough to run foldRow and its popover. Every item face is 80 px, a row button 100 px.
const fakeDom = () => {
  class El {
    constructor (tag) { this.tag = tag; this.childNodes = []; this.parentNode = null; this.attrs = {}; this.on = {}; this.style = {}; this.hidden = false; this.w = 0; this.nodeType = 1 }
    get children () { return this.childNodes.filter((c) => c instanceof El) }
    setAttribute (k, v) { this.attrs[k] = String(v) }
    getAttribute (k) { return k in this.attrs ? this.attrs[k] : null }
    removeAttribute (k) { delete this.attrs[k] }
    get className () { return this.attrs.class || '' }
    set className (v) { this.attrs.class = v }
    get dataset () { const o = {}; Object.keys(this.attrs).forEach((k) => { if (k.startsWith('data-')) o[k.slice(5)] = this.attrs[k] }); return o }
    get classList () {
      const list = () => this.className.split(' ').filter(Boolean)
      const toggle = (c, f) => { const want = f === undefined ? !list().includes(c) : f; this.className = list().filter((x) => x !== c).concat(want ? [c] : []).join(' ') }
      return { contains: (c) => list().includes(c), add: (c) => toggle(c, true), remove: (c) => toggle(c, false), toggle }
    }
    get textContent () { return this.childNodes.map((c) => c.textContent).join('') }
    set textContent (v) { this.childNodes = [{ textContent: v }] }
    append (...k) { k.forEach((c) => { if (c.parentNode) c.parentNode.childNodes.splice(c.parentNode.childNodes.indexOf(c), 1); c.parentNode = this; this.childNodes.push(c) }) }
    appendChild (c) { this.append(c) }
    replaceChildren (...k) { this.childNodes.forEach((c) => { c.parentNode = null; if (c.contains && c.contains(doc.activeElement)) doc.activeElement = doc.body }); this.childNodes = []; this.append(...k) }
    remove () { if (this.contains(doc.activeElement)) doc.activeElement = doc.body; const p = this.parentNode; if (p) { p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null } }
    contains (n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false }
    get isConnected () { return doc.body.contains(this) }
    matches (s) {
      return s.split(',').some((part) => {
        const cls = part.match(/\.[\w-]+/g) || []
        const attr = [...part.matchAll(/\[([\w-]+)(\^?=)"([^"]*)"\]/g)]
        return cls.every((c) => this.classList.contains(c.slice(1))) && attr.every(([, k, op, v]) => (op === '=' ? this.getAttribute(k) === v : String(this.getAttribute(k)).startsWith(v)))
      })
    }
    querySelectorAll (s) { const out = []; const walk = (n) => n.children.forEach((c) => { if (c.matches(s.replace(':not(:disabled)', ''))) out.push(c); walk(c) }); walk(this); return out }
    querySelector (s) { return this.querySelectorAll(s)[0] || null }
    closest () { return null }
    addEventListener (t, f) { (this.on[t] = this.on[t] || []).push(f) }
    removeEventListener (t, f) { this.on[t] = (this.on[t] || []).filter((x) => x !== f) }
    click () { (this.on.click || []).slice().forEach((f) => f({})) }
    focus () { doc.activeElement = this }
    getBoundingClientRect () { return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 } }
    get offsetWidth () { return this.parentNode && this.parentNode.classList.contains('fold-probe') ? doc.faceWidth(this) : 100 }
    get clientWidth () { return this.classList.contains('fold') ? this.w : 100 }
  }
  const doc = new El('document')
  doc.body = new El('body')
  doc.activeElement = doc.body
  doc.faceWidth = () => 80
  doc.documentElement = { clientWidth: 800 }
  doc.createElement = (t) => new El(t)
  doc.createElementNS = (ns, t) => new El(t)
  doc.createTextNode = (t) => ({ textContent: t, parentNode: null })
  doc.contains = (n) => doc.body.contains(n)
  global.document = doc
  global.window = { innerHeight: 600, setTimeout: (f) => f(), BOSCore: core }
  require(path.join(SITE, 'demo-ui.js'))
  return doc
}

const runRows = () => {
  const doc = fakeDom()
  const { foldRow } = window.BOSUI
  const press = (key) => (doc.on.keydown || []).slice().forEach((f) => f({ key, preventDefault () {}, stopPropagation () {}, stopImmediatePropagation () {} }))
  let cur = 'a'
  let mine = false
  const row = foldRow({ label: 'Status', more: 'More', onText: '{n} on', act: 't', current: cur, fill: true,
    onPick: (v) => { cur = v; row.paint(cur) },
    items: ['a', 'b', 'c', 'd'].map((v) => ({ v, text: v.toUpperCase(), act: 't-' + v })).concat({ v: 'mine', text: 'Mine', act: 't-mine', on: () => mine, run: () => { mine = !mine; row.paint(cur) } }) })
  doc.body.append(row)
  const shown = () => row.querySelector('.fold-row').children.map((b) => b.dataset.act)
  const more = row.querySelector('.fold-more')
  const item = (act) => row.querySelector('.fold-menu').querySelector('[data-act="' + act + '"]')

  row.w = 210
  row.paint(cur)
  assert.deepStrictEqual(shown(), ['t-a', 't-b'])
  assert.strictEqual(row.getAttribute('data-fold'), 't-c t-d t-mine')
  assert.strictEqual(more.getAttribute('aria-label'), 'More: Status')
  more.click()
  assert.strictEqual(item('t-c').getAttribute('role'), 'menuitemradio')
  assert.strictEqual(item('t-mine').getAttribute('role'), 'menuitemcheckbox')
  item('t-d').click()
  assert.deepStrictEqual(shown(), ['t-a', 't-d'])
  assert.strictEqual(doc.activeElement, row.button('d'))
  assert.strictEqual(row.querySelector('.fold-menu'), null)
  more.click()
  item('t-mine').click()
  assert.strictEqual(more.getAttribute('aria-label'), 'More: Status, 1 on')

  more.click()
  press('Escape')
  assert.strictEqual(row.querySelector('.fold-menu'), null, 'Escape closes')
  assert.strictEqual(doc.activeElement, more, 'Escape gives focus back')

  // A row button pressed without a pointer closes the open menu.
  more.click()
  row.button('d').click()
  assert.strictEqual(row.querySelector('.fold-menu'), null, 'a row press closes the menu')

  // Two menus opened by script: only the last one stays.
  const other = foldRow({ label: 'Play', more: 'More', onText: '{n} on', act: 'p', current: null, fill: true, items: ['x', 'y', 'z'].map((v) => ({ v, text: v, short: v + '.', act: 'p-' + v, run: () => {} })) })
  doc.body.append(other)
  other.w = 120
  other.paint()
  more.click()
  other.querySelector('.fold-more').click()
  assert.strictEqual(row.querySelector('.fold-menu'), null, 'one menu at a time')

  // The row grows until everything fits while its menu is open: focus goes to a row button, not the hidden "...".
  other.w = 600
  other.fit()
  assert.strictEqual(other.querySelector('.fold-more').parentNode.hidden, true)
  assert.strictEqual(doc.activeElement, other.button('x'), 'focus is not left on a hidden button')

  // Too narrow for one full label: the short text shows, the full one stays the name.
  other.w = 100
  other.fit()
  assert.strictEqual(other.button('x').textContent, 'x.')
  assert.strictEqual(other.button('x').getAttribute('aria-label'), 'x')
  other.w = 600
  other.fit()
  assert.strictEqual(other.button('x').getAttribute('aria-label'), null)
}
check('foldRow: fold, open, choose, Escape, focus, data-fold, one menu', runRows)

// Three items: full widest 160, short widest 80.
const FULL = [81, 81, 161]
const SHORTS = [81, 81, 81]
check('foldMode: all fit at full text', () => assert.deepStrictEqual(core.foldMode(600, FULL, SHORTS, 4, 36, false), { short: false, n: 3 }))
check('foldMode: all fit only when short', () => assert.deepStrictEqual(core.foldMode(300, FULL, SHORTS, 4, 36, false), { short: true, n: 3 }))
check('foldMode: not even short, so it folds with full texts', () => assert.deepStrictEqual(core.foldMode(220, FULL, SHORTS, 4, 36, false), { short: false, n: foldCount(220, 161, 4, 36, 3, false) }))
check('foldMode: no short texts behaves as before', () => {
  for (let room = 40; room < 600; room += 7) {
    const n = foldCount(room, 161, 4, 36, 3, false)
    const out = core.foldMode(room, FULL, null, 4, 36, false)
    assert.strictEqual(out.n, n, 'room ' + room)
    assert.strictEqual(out.short, n === 1 && 161 > room - 40, 'room ' + room)
  }
})
check('foldMode: extras keep the "..." room', () => assert.deepStrictEqual(core.foldMode(260, FULL, SHORTS, 4, 36, true), { short: false, n: 1 }))
check('foldMode: no items', () => assert.deepStrictEqual(core.foldMode(100, [], null, 4, 36, true), { short: false, n: 0 }))

check('foldRow: short texts are tried before anything folds, whatever is selected', () => {
  const doc = global.document
  doc.faceWidth = (el) => (el.textContent.length > 10 ? 160 : 80)
  const row = window.BOSUI.foldRow({ label: 'Status', more: 'More', onText: '{n} on', act: 's', current: 'all', onPick: () => {},
    items: [{ v: 'all', text: 'All', act: 's-all' }, { v: 'not', text: 'Not', act: 's-not' }, { v: 'wait', text: 'Waiting for approval', short: 'Waiting', act: 's-wait' }] })
  doc.body.append(row)
  const texts = () => row.querySelector('.fold-row').children.map((b) => b.textContent)
  row.w = 300
  for (const sel of ['all', 'not', 'wait']) {
    row.paint(sel)
    assert.deepStrictEqual(texts(), ['All', 'Not', 'Waiting'], sel)
    assert.ok(row.classList.contains('is-short'), sel)
    assert.strictEqual(row.querySelector('.fold-more').parentNode.hidden, true, sel)
  }
  assert.strictEqual(row.button('wait').getAttribute('aria-label'), 'Waiting for approval')
  assert.strictEqual(row.button('wait').getAttribute('title'), 'Waiting for approval')
  row.w = 600
  row.paint()
  assert.deepStrictEqual(texts(), ['All', 'Not', 'Waiting for approval'])
  assert.ok(!row.classList.contains('is-short'))
  assert.strictEqual(row.button('wait').getAttribute('title'), null)
  row.w = 220
  row.paint('all')
  assert.ok(!row.classList.contains('is-short'))
  assert.strictEqual(row.querySelector('.fold-more').parentNode.hidden, false)
  doc.faceWidth = () => 80
})

check('the order row, receipt row and section tabs do not wrap', () => {
  for (const cls of ['cart-head', 'order-strip', 'rc-tool', 'top-tabs']) assert.deepStrictEqual(naming(cls).filter((r) => /flex-wrap:\s*wrap/.test(r.body)).map((r) => r.sel), [], cls)
  assert.deepStrictEqual(naming('rc-langs').filter((r) => /flex:\s*1 0 100%/.test(r.body)).map((r) => r.sel), [])
})

check('the fixed Dashboard and Products tab keeps its own style', () => assert.ok(/border/.test(bodyOf('.top-tabs > button'))))

check('foldRow: a menu of extras only, with headings and a ticked choice that is not counted as "on"', () => {
  const doc = global.document
  let lang = 'en'
  const row = window.BOSUI.foldRow({ label: 'Receipt', more: 'More', onText: '{n} on', act: 'r', items: [], extras: ['en', 'km'].map((v, i) => ({ head: i ? null : 'Language', text: v, act: 'r-' + v, radio: () => lang === v, run: () => { lang = v } })) })
  doc.body.append(row)
  row.w = 36
  row.fit()
  assert.strictEqual(row.getAttribute('data-fold'), 'r-en r-km')
  const more = row.querySelector('.fold-more')
  assert.strictEqual(more.parentNode.hidden, false)
  more.click()
  const item = (act) => row.querySelector('.fold-menu').querySelector('[data-act="' + act + '"]')
  assert.strictEqual(row.querySelector('.fold-head').textContent, 'Language')
  assert.strictEqual(item('r-en').getAttribute('role'), 'menuitemradio')
  assert.strictEqual(item('r-en').getAttribute('aria-checked'), 'true')
  item('r-km').click()
  assert.strictEqual(lang, 'km')
  assert.strictEqual(doc.activeElement, more)
  assert.strictEqual(more.getAttribute('aria-label'), 'More: Receipt')
  more.click()
  assert.strictEqual(item('r-km').getAttribute('aria-checked'), 'true')
  more.click()
})

check('foldRow: a choice made in the menu also reaches listeners on the row button', () => {
  const doc = global.document
  const heard = []
  const row = window.BOSUI.foldRow({ label: 'Section', more: 'More', onText: '{n} on', act: 'q', current: 'a', onPick: () => {}, items: ['a', 'b', 'c'].map((v) => ({ v, text: v, act: 'q-' + v })) })
  doc.body.append(row)
  row.button('c').addEventListener('click', () => heard.push('c'))
  row.w = 150
  row.paint()
  row.querySelector('.fold-more').click()
  row.querySelector('.fold-menu').querySelector('[data-act="q-c"]').click()
  assert.deepStrictEqual(heard, ['c'])
})

check('topTabs folds through foldRow and keeps its signature', () => {
  const calls = []
  const doc = global.document
  const tabs = window.BOSUI.topTabs({ T: (k) => k, go: (a) => calls.push('go ' + a), toast: (k, v) => calls.push('toast ' + v) }, ['sales', 'returns', 'reports'], 'sales', { reports: 'reports' })
  doc.body.append(tabs)
  const row = tabs.querySelector('.fold')
  assert.ok(row && !row.classList.contains('fill'))
  row.w = 150
  row.fit()
  row.querySelector('.fold-more').click()
  row.querySelector('.fold-menu').querySelector('[data-act="top-reports"]').click()
  row.querySelector('.fold-more').click()
  row.querySelector('.fold-menu').querySelector('[data-act="top-returns"]').click()
  assert.deepStrictEqual(calls, ['go reports', 'toast returns'])
  assert.strictEqual(row.button('sales').getAttribute('aria-pressed'), 'true')
  assert.strictEqual(row.button('returns').getAttribute('tabindex'), '-1')
})

check('a cancelled guided play closes the open menu, a visitor using the menu keeps it', () => {
  const src = read('demo.js')
  const body = src.split('  const cancelPlay = ')[1].split(/\r?\n\r?\n {2}const ops/)[0]
  let closed = 0
  const make = (playing) => new Function('playing', 'playingKey', 'token', 'ringOff', 'unmarkPlaying', 'closeMenu', 'const cancelPlay = ' + body + '; return cancelPlay')(playing, 'k', 1, () => {}, () => {}, () => { closed += 1 })
  make(false)()
  assert.strictEqual(closed, 0, 'no play, nothing to close')
  make(true)()
  assert.strictEqual(closed, 1)
  make(true)({ target: { closest: (s) => (s === '.popw' ? {} : null) } })
  assert.strictEqual(closed, 1, 'a press inside the menu keeps it')
  make(true)({ target: { closest: () => null } })
  assert.strictEqual(closed, 2)

  const doc = global.document
  const row = window.BOSUI.foldRow({ label: 'L', more: 'More', onText: '{n} on', act: 'z', items: [], extras: [{ text: 'x', act: 'z-x', run: () => {} }] })
  doc.body.append(row)
  row.w = 36
  row.fit()
  row.querySelector('.fold-more').click()
  assert.ok(row.querySelector('.fold-menu'))
  window.BOSUI.closeMenu()
  assert.strictEqual(row.querySelector('.fold-menu'), null)
})

check('a guided play opens "..." before it presses a folded item', () => {
  const src = read('demo.js')
  const tap = 'async (sel) => {' + src.split('    tap: async (sel) => {')[1].split(/\r?\n {4}type: async/)[0].replace(/\}\s*,\s*$/, '}')
  const pressed = []
  const node = (name) => ({ click: () => pressed.push(name), contains: () => false, dataset: { act: name } })
  const more = node('range-more')
  const fold = { querySelector: () => more }
  let open = false
  const el = { screen: { querySelector: (s) => (s === '.fold[data-fold~="range-week"]' ? fold : s === '[data-act=range-more]' ? more : s === '[data-act=range-week]' && open ? node('range-week') : null) } }
  more.click = () => { open = true; pressed.push('range-more') }
  const ops = { find: async (s) => el.screen.querySelector(s) }
  const run = new Function('el', 'ops', 'reveal', 'sleep', 'ringTo', 'ringOff', 'return ' + tap)(el, ops, () => {}, () => Promise.resolve(), () => {}, () => {})
  ops.tap = run
  return run('[data-act=range-week]').then(() => assert.deepStrictEqual(pressed, ['range-more', 'range-week']))
})

Promise.all(pending).then(() => {
  if (failed) {
    console.log(failed + ' fold check(s) failed')
    process.exit(1)
  }
  console.log('demo fold checks passed')
})
