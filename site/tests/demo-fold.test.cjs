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
check('the customer search text is short enough for 320', () => assert.strictEqual(strings.cu_search.en, 'Name or phone'))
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
    setAttribute (k, v) { this.attrs[k] = String(v); if (k === 'hidden') this.hidden = true }
    getAttribute (k) { return k in this.attrs ? this.attrs[k] : null }
    removeAttribute (k) { delete this.attrs[k]; if (k === 'hidden') this.hidden = false }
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
    get parentElement () { return this.parentNode }
    get firstChild () { return this.childNodes[0] || null }
    get lastChild () { return this.childNodes[this.childNodes.length - 1] || null }
    insertBefore (c, ref) { if (c.parentNode) c.parentNode.childNodes.splice(c.parentNode.childNodes.indexOf(c), 1); this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, c); c.parentNode = this }
    append (...k) { k.map((c) => (typeof c === 'string' ? { textContent: c, parentNode: null } : c)).forEach((c) => { if (c.parentNode)c.parentNode.childNodes.splice(c.parentNode.childNodes.indexOf(c), 1); c.parentNode = this; this.childNodes.push(c) }) }
    appendChild (c) { this.append(c) }
    replaceChildren (...k) { this.childNodes.forEach((c) => { c.parentNode = null; if (c.contains && c.contains(doc.activeElement)) doc.activeElement = doc.body }); this.childNodes = []; this.append(...k) }
    remove () { if (this.contains(doc.activeElement)) doc.activeElement = doc.body; const p = this.parentNode; if (p) { p.childNodes.splice(p.childNodes.indexOf(this), 1); this.parentNode = null } }
    contains (n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false }
    get isConnected () { return doc.body.contains(this) }
    matches (s) {
      return s.split(',').some((part) => {
        const cls = part.match(/\.[\w-]+/g) || []
        const attr = [...part.matchAll(/\[([\w-]+)(\^?=)"([^"]*)"\]/g)]
        const tag = part.trim().match(/^[a-z]+/)
        return (!tag || this.tag === tag[0]) && cls.every((c) => this.classList.contains(c.slice(1))) && attr.every(([, k, op, v]) => (op === '=' ? this.getAttribute(k) === v : String(this.getAttribute(k)).startsWith(v)))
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
  doc.querySelector = (s) => doc.body.querySelector(s)
  global.document = doc
  global.window = { innerHeight: 600, setTimeout: (f) => f(), BOSCore: core, matchMedia: () => ({ matches: true }), requestAnimationFrame: (f) => f(1e9) }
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
check('foldMode: a folded row uses the short texts when that shows more', () => assert.deepStrictEqual(core.foldMode(220, FULL, SHORTS, 4, 36, false), { short: true, n: 2 }))
check('foldMode: a folded row keeps the full texts when short shows no more', () => assert.deepStrictEqual(core.foldMode(130, [81, 81, 85], SHORTS, 4, 36, false), { short: false, n: 1 }))
check('foldMode: no short texts behaves as before', () => {
  for (let room = 40; room < 600; room += 7) {
    const n = foldCount(room, 161, 4, 36, 3, false)
    const out = core.foldMode(room, FULL, null, 4, 36, false)
    assert.strictEqual(out.n, n, 'room ' + room)
    assert.strictEqual(out.short, n === 1 && 161 > room - 40, 'room ' + room)
  }
})
check('foldMode: extras keep the "..." room', () => assert.deepStrictEqual(core.foldMode(260, FULL, SHORTS, 4, 36, true), { short: true, n: 2 }))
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
  assert.ok(row.classList.contains('is-short'))
  assert.deepStrictEqual(texts(), ['All', 'Not'])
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
  const run = new Function('el', 'ops', 'reveal', 'settle', 'sleep', 'ringTo', 'ringOff', 'return ' + tap)(el, ops, () => {}, () => Promise.resolve(), () => Promise.resolve(), () => {}, () => {})
  ops.tap = run
  return run('[data-act=range-week]').then(() => assert.deepStrictEqual(pressed, ['range-more', 'range-week']))
})

// The real screens on the small DOM.
const data = JSON.parse(read('demo-data.json'))
const demoSrc = read('demo.js')
const initial = (name) => new Function('core', 'data', 'return ' + demoSrc.split('const ' + name + ' = ')[1].split(/\r?\n {2}(const|let|\/\/)/)[0])(core, data)
const stage = (phone, lang) => {
  const doc = global.document
  for (const f of ['demo-sell.js', 'demo-manage.js', 'demo-views.js']) require(path.join(SITE, f))
  const host = doc.createElement('div')
  doc.body.replaceChildren(host)
  doc.activeElement = doc.body
  const T = (k, v) => String(strings[k] ? strings[k][lang] : k).replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? v[n] : m))
  const { today } = core.shopDay(Date.now())
  const S = {
    till: { cart: [], customer: null, discount: { type: 'usd', value: '' }, phoneTab: 'cart', search: '', custQ: '', custShow: true, loyalty: true, pays: [{ method: 'cash', usd: null, khr: '' }], chg: { usd: '', khr: '' } },
    receipt: { id: null, lang: 'en', show: initial('DEFAULT_SHOW'), tpl: initial('defaultTpl')() },
    count: { tab: 'all', entries: {}, waiting: {}, q: '', pop: null, cat: 'all', view: 'inv', sf: 'all', sw: false, sm: false, cols: { barcode: true, category: true, price: true } },
    customers: { q: '', open: null, sort: 'desc', group: 'date', year: 'all', month: 'all', gender: 'all', hist: core.histNew(), recs: [], tab: 'inv', ic: 'all', ist: 'all' },
    dash: { range: 'week' }, shown: {}, added: [], gone: []
  }
  const sales = core.buildSales(data, today)
  const env = { doc, host, S, T, width: 400, screen: null, modal: null }
  env.fit = () => doc.body.querySelectorAll('.fold').forEach((f) => { f.w = env.width; f.fit() })
  env.draw = (name) => { host.replaceChildren(); env.screen = window.BOSScreens[name](env.ctx, host); env.fit() }
  env.ctx = { S, data, core, T, raw: T, phone, lang, today, stock: (id) => data.products.find((p) => p.id === id).stock, toast: () => {}, go: () => Promise.resolve(), changed: () => { env.screen.refresh(); env.fit() }, record: () => {}, modal: (s) => { env.modal = s; host.append(s.raw || s.body) }, closeModal: () => {}, fly: () => {}, customers: () => data.customers, customer: (id) => data.customers.find((c) => c.id === id), sales: () => sales, snap: () => ({}), logEdit: () => {}, stamp: () => '', addCustomer: (name, phone) => ({ name, phone }) }
  env.q = (s) => host.querySelector(s)
  env.act = (a) => env.q('[data-act="' + a + '"]')
  return env
}

const tillRun = (phone) => {
  const env = stage(phone, 'en')
  env.draw('till')
  for (let i = 0; i < 5; i += 1) { env.act('order-add').click(); env.fit() }
  assert.strictEqual(env.S.till.orders.length, 6)
  env.width = 200
  env.fit()
  const row = () => env.q('.order-strip').querySelector('.fold')
  const shown = () => row().querySelector('.fold-row').children.map((b) => b.dataset.act)
  const menu = (a) => { row().querySelector('.fold-more').click(); return row().querySelector('.fold-menu').querySelector('[data-act="' + a + '"]') }
  const pick = (n) => {
    const inRow = row().querySelector('.fold-row').querySelector('[data-act="order-' + n + '"]')
    const b = inRow || menu('order-' + n)
    assert.ok(b, 'order ' + n + ' cannot be reached')
    b.click()
    assert.strictEqual(env.S.till.cur, n - 1)
    assert.ok(shown().includes('order-' + n), 'order ' + n + ' is current but not in the row: ' + shown())
  }
  assert.ok(shown().includes('order-6'), 'the current order when the row is built: ' + shown())
  for (const n of [1, 2, 3, 4, 5, 6, 3]) pick(n)
  env.screen.refresh()
  env.fit()
  assert.ok(shown().includes('order-3'))
  if (phone) {
    const x = menu('order-close')
    assert.ok(x, 'no Close Order in the menu')
    assert.strictEqual(x.textContent, 'Close Order 3')
    x.click()
    const shift = menu('shift')
    assert.ok(shift, 'no Shift in the menu')
    shift.click()
  } else {
    assert.strictEqual(env.act('order-close-3').getAttribute('aria-label'), 'Close Order 3')
    env.act('order-close-3').click()
    env.act('shift').click()
  }
  assert.strictEqual(env.S.till.orders.length, 5)
  assert.ok(env.modal && env.modal.cls === 'win-back', 'Shift did not open')
  assert.ok(shown().includes('order-' + (env.S.till.cur + 1)))
}
check('till, computer: six orders reachable, the current one in the row, close, Shift', () => tillRun(false))
check('till, phone: six orders reachable, the current one in the row, close, Shift', () => tillRun(true))

check('phone receipt: the menu holds PDF, the three languages and Return', () => {
  for (const compact of [true, false]) {
    const env = stage(true, 'en')
    env.S.receipt.tpl.compact = compact
    env.draw('receipts')
    const fold = env.q('.rc-tool').querySelector('.fold')
    assert.strictEqual(fold.getAttribute('data-fold'), (compact ? 'rc-pdf-full rc-pdf-compact rc-pdf-all' : 'rc-pdf') + ' rc-en rc-km rc-both rc-return')
    fold.querySelector('.fold-more').click()
    fold.querySelector('.fold-menu').querySelector('[data-act="rc-km"]').click()
    assert.strictEqual(env.S.receipt.lang, 'km')
  }
})

check('receipt lines: the name column can shrink', () => {
  const env = stage(true, 'en')
  env.draw('receipts')
  const grids = []
  const walk = (n) => n.children.forEach((c) => { if (c.style.gridTemplateColumns && !c.classList.contains('fold-row')) grids.push(c.style.gridTemplateColumns); walk(c) })
  walk(env.q('.rc-stage'))
  assert.ok(grids.length)
  for (const g of grids) assert.ok(g.startsWith('minmax(0, 1fr)'), g)
})

check('invoices: the customer picker is named in both states and both languages', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.draw('customers')
    const pick = env.act('iv-cust')
    const named = (who) => {
      assert.strictEqual(pick.getAttribute('aria-label'), strings.iv_customer[lang] + ': ' + who)
      assert.strictEqual(pick.getAttribute('title'), strings.iv_customer[lang] + ': ' + who)
    }
    named(strings.iv_all_customers[lang])
    assert.ok(!pick.classList.contains('on'))
    assert.strictEqual(env.q('.iv-who').textContent, '')
    pick.click()
    const option = env.q('.popm').querySelectorAll('[data-act^="iv-c-"]')[1]
    const id = option.dataset.act.slice('iv-c-'.length)
    option.click()
    const who = data.customers.find((c) => c.id === id).name
    named(who)
    assert.ok(pick.classList.contains('on'))
    assert.strictEqual(env.q('.iv-who').textContent, who)
  }
})

check('customers: the search keeps its short text and is named in full', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.S.customers.tab = 'dir'
    env.draw('customers')
    const search = env.act('cu-search')
    assert.strictEqual(search.getAttribute('placeholder'), strings.cu_search[lang])
    assert.strictEqual(search.getAttribute('aria-label'), strings.h_csearch[lang])
  }
})

check('dashboard: the periods use the short texts before folding', () => {
  const env = stage(true, 'en')
  env.doc.faceWidth = (el) => (el.textContent.length > 10 ? 160 : 80)
  env.width = 300
  env.draw('dashboard')
  const texts = env.q('.fold-row').children.map((b) => b.textContent)
  env.doc.faceWidth = () => 80
  assert.deepStrictEqual(texts, ['Today', '7 days', '30 days'])
})

check('add customer: the name error stands by the name field and clears on typing', () => {
  const env = stage(true, 'en')
  window.BOSUI.customerDialog(env.ctx, null, () => {})
  const name = env.act('add-name')
  env.act('add-save').click()
  const err = env.q('.err')
  const label = name.parentNode
  assert.strictEqual(err.parentNode, label.parentNode, 'the message is not beside the name field')
  assert.strictEqual(label.parentNode.children.indexOf(err), label.parentNode.children.indexOf(label) + 1)
  assert.strictEqual(err.hidden, false)
  assert.ok(name.classList.contains('bad'))
  assert.ok(err.getAttribute('id'))
  assert.strictEqual(name.getAttribute('aria-describedby'), err.getAttribute('id'))
  name.value = 'D'
  ;(name.on.input || []).forEach((f) => f({ target: name }))
  assert.strictEqual(err.hidden, true)
  assert.ok(!name.classList.contains('bad'))
  assert.strictEqual(name.getAttribute('aria-invalid'), null)
  assert.strictEqual(name.getAttribute('aria-describedby'), null)
})

const zIndex = (body) => Number((body.match(/z-index:\s*(\d+)/) || [])[1])
check('the ring layer is above an open menu', () => assert.ok(zIndex(bodyOf('.layer:has(.ring.on)')) > zIndex(bodyOf('.popm'))))
check('the session filter row is not squashed', () => assert.ok(/(^|[;\s])flex:\s*none/.test(bodyOf('.cs-fold'))))
check('on the phone the line discount wraps', () => assert.ok(/flex-wrap:\s*wrap/.test(bodyOf('.app-phone .line-disc'))))
check('on the phone the last height given to the dashboard is 100%', () => {
  const heights = rules.filter((r) => r.sel.split(',').some((s) => s.trim() === '.app-phone .dash')).map((r) => (r.body.match(/(?:^|[;\s])height:\s*([^;]+)/) || [])[1]).filter(Boolean)
  assert.strictEqual(heights[heights.length - 1].trim(), '100%')
})
check('"?" marks are hidden while the ring is on', () => assert.ok(/display:\s*none/.test(bodyOf('.layer:has(.ring.on) .marks'))))
check('the ring layer clips, so a ring left from the wide view cannot make the screen scroll', () => assert.ok(/overflow:\s*hidden;\s*overflow:\s*clip;/.test(bodyOf('.layer'))))
check('the name error text is dark', () => assert.ok(/color:\s*var\(--app-ink\)/.test(bodyOf('.err'))))

check('lists keep the wheel only where the demo is pinned', () => {
  const pin = demoSrc.match(/const PIN_QUERY = '([^']+)'/)[1]
  const open = []
  const found = []
  let from = 0
  for (const m of css.matchAll(/[{}]/g)) {
    const text = css.slice(from, m.index).trim()
    from = m.index + 1
    if (m[0] === '{') { open.push(text); continue }
    const sel = open.pop()
    if (/overscroll-behavior:\s*contain/.test(text)) found.push({ sel, within: open.slice() })
  }
  assert.ok(found.length)
  for (const f of found) assert.deepStrictEqual(f.within, ['@media ' + pin], f.sel.slice(0, 40))
})

check('the press area of "..." reaches 40 px', () => {
  assert.ok(/position:\s*relative/.test(bodyOf('.fold-more')))
  assert.ok(/inset:\s*-3px\s*(;|$)/.test(bodyOf('.fold-more::after').trim()))
  // 32 px buttons with a 1 px border: -5 on every side makes 40 by 40.
  for (const sel of ['.order-strip .fold-more::after', '.rc-tool .fold-more::after']) assert.ok(/inset:\s*-5px\s*(;|$)/.test(bodyOf(sel).split(';').filter((d) => d.includes('inset')).pop().trim()), sel)
})

check('a cancelled guided play forgets which play ran', () => {
  const body = demoSrc.split('  const cancelPlay = ')[1].split(/\r?\n\r?\n {2}const ops/)[0]
  const run = new Function('ringOff', 'unmarkPlaying', 'closeMenu', 'let playing = true; let playingKey = "k"; let token = 1; const cancelPlay = ' + body + '; cancelPlay(); return { playing, playingKey, token }')
  assert.deepStrictEqual(run(() => {}, () => {}, () => {}), { playing: false, playingKey: null, token: 2 })
})

check('no stray space before a call in the receipt settings', () => assert.ok(!/\},(textIn|mg)\(/.test(read('demo-sell.js'))))

check('guided plays scroll at once and place the ring on the next frame', () => {
  const reveal = demoSrc.split('const reveal = (target) => {')[1].split('// A folded')[0]
  assert.ok(!/smooth/.test(reveal))
  assert.strictEqual((reveal.match(/behavior: 'auto'/g) || []).length, 2)
  const ops = demoSrc.split('const ops = {')[1].split('inCart:')[0]
  assert.strictEqual((ops.match(/reveal\(n\)\r?\n\s+await settle\(\)/g) || []).length, 3)
})

check('a guided play moves the sideways frame to the control before the ring', () => {
  const body = demoSrc.split('const reveal = (target) => {')[1].split('// The next frame')[0]
  // A frame 300 px wide at x 10 over a 1000 px screen.
  const run = (scrollLeft, x, width, scrollWidth = 1000) => {
    let painted = 0
    const screen = {}
    const box = { scrollLeft, clientWidth: 300, scrollWidth, getBoundingClientRect: () => ({ left: 10, right: 310, width: 300 }) }
    const target = { parentElement: screen, getBoundingClientRect: () => ({ left: 10 + x - box.scrollLeft, right: 10 + x - box.scrollLeft + width, width, top: 0, bottom: 20 }) }
    const glide = (b, to) => { b.scrollLeft = to; painted += 1 }
    new Function('el', 'getComputedStyle', 'glide', 'const reveal = (target) => {' + body + '; return reveal')({ screen, devBox: box, scale: 0.5 }, () => ({}), glide)(target)
    const r = target.getBoundingClientRect()
    return { at: box.scrollLeft, left: r.left - 10, right: 310 - r.right, painted }
  }
  const past = run(0, 600, 80)
  assert.ok(past.left >= 12 && past.right >= 12 && past.painted === 1, 'past the right edge: ' + JSON.stringify(past))
  const behind = run(500, 100, 80)
  assert.ok(behind.left === 12 && behind.painted === 1, 'behind the left edge: ' + JSON.stringify(behind))
  const wide = run(0, 400, 500)
  assert.strictEqual(wide.left, wide.right, 'a wide control is centred')
  assert.deepStrictEqual([run(100, 200, 80).at, run(100, 200, 80).painted], [100, 0], 'in sight: nothing moves')
  assert.deepStrictEqual([run(0, 600, 80, 300).at, run(0, 600, 80, 300).painted], [0, 0], 'a frame that does not scroll')
})

const glideRig = ({ still = false, hidden = false } = {}) => {
  const body = demoSrc.split('const GLIDE_MS = ')[1].split('const reveal = ')[0]
  let clock = 0
  let frames = []
  let timers = []
  let painted = 0
  const window = { requestAnimationFrame: (f) => { frames.push(f) }, setTimeout: (f) => { timers.push(f) } }
  const make = new Function('reduced', 'document', 'window', 'performance', 'paintFade', 'let token = 1; const GLIDE_MS = ' + body + '; return { glide, cancel: () => { token += 1 } }')
  const api = make(() => still, { hidden }, window, { now: () => clock }, () => { painted += 1 })
  return Object.assign(api, {
    box: { scrollLeft: 0, scrollWidth: 1000, clientWidth: 300 },
    frame: (t) => { clock = t; const due = frames; frames = []; due.forEach((f) => f(t)) },
    late: () => { const due = timers; timers = []; due.forEach((f) => f()) },
    waiting: () => frames.length,
    painted: () => painted
  })
}
// How a glide ended: done, or the error it was stopped with.
const watch = (p) => {
  const state = { done: false, error: null }
  p.then(() => { state.done = true }, (e) => { state.error = e.message })
  return state
}
const turn = () => new Promise((resolve) => setImmediate(resolve))

check('the sideways frame glides, and is exactly in place at the end', async () => {
  const rig = glideRig
  const a = rig()
  const first = watch(a.glide(a.box, 400))
  a.frame(130)
  assert.ok(a.box.scrollLeft > 0 && a.box.scrollLeft < 400, 'half way: ' + a.box.scrollLeft)
  a.frame(260)
  await turn()
  assert.deepStrictEqual([a.box.scrollLeft, a.painted() > 0, first.done], [400, true, true])

  for (const opts of [{ still: true }, { hidden: true }]) {
    const b = rig(opts)
    const one = watch(b.glide(b.box, 400))
    assert.deepStrictEqual([b.box.scrollLeft, b.waiting()], [400, 0], JSON.stringify(opts))
    await turn()
    assert.ok(one.done)
  }

  const c = rig()
  const moved = watch(c.glide(c.box, 400))
  c.frame(130)
  c.box.scrollLeft += 40
  const held = c.box.scrollLeft
  c.frame(200)
  c.late()
  await turn()
  assert.deepStrictEqual([c.box.scrollLeft, moved.done], [held, true], 'moved by hand')

  const d = rig()
  const old = watch(d.glide(d.box, 400))
  d.frame(130)
  d.glide(d.box, 100)
  d.frame(200)
  await turn()
  assert.ok(old.done, 'the first move did not stop')
  d.frame(600)
  d.late()
  assert.strictEqual(d.box.scrollLeft, 100)

  const e = rig()
  const cancelled = watch(e.glide(e.box, 400))
  e.frame(130)
  const at = e.box.scrollLeft
  e.cancel()
  e.frame(260)
  e.late()
  await turn()
  assert.deepStrictEqual([e.box.scrollLeft, cancelled.done, cancelled.error], [at, false, 'cancel'], 'cancelled')

  for (const [to, end] of [[5000, 700], [-50, 0]]) {
    const f = rig({ still: true })
    f.box.scrollLeft = 300
    f.glide(f.box, to)
    assert.strictEqual(f.box.scrollLeft, end, String(to))
  }

  // No frames at all: the timer puts it in place.
  const g = rig()
  const idle = watch(g.glide(g.box, 400))
  g.late()
  await turn()
  assert.deepStrictEqual([g.box.scrollLeft, idle.done], [400, true])
})

// The real sleep, glide, reveal, settle and ops, on real timers, over a frame that has to pan.
const playRig = (value) => {
  const part = (from, to) => from + demoSrc.split(from)[1].split(to)[0]
  const src = 'let token = 0\n' +
    part('const sleep = ', 'const allSales') + '\n' +
    part('const GLIDE_MS = ', 'const reveal = ') + '\n' +
    part('const reveal = ', '// The next frame') + '\n' +
    part('const settle = ', '// A folded') + '\n' +
    part('const ops = {', 'inCart:') + '}\nreturn { ops, cancel: () => { token += 1 } }'
  const log = { rings: 0, presses: 0, inputs: 0, order: [] }
  const box = { scrollLeft: 0, scrollWidth: 1000, clientWidth: 300, getBoundingClientRect: () => ({ left: 10, right: 310, width: 300 }) }
  const screen = {}
  const node = {
    value,
    parentElement: screen,
    getBoundingClientRect: () => ({ left: 610 - box.scrollLeft, right: 690 - box.scrollLeft, width: 80, top: 0, bottom: 20 }),
    closest: () => null,
    click: () => { log.presses += 1 },
    dispatchEvent: () => { log.inputs += 1 },
    focus: () => {}
  }
  screen.querySelector = (s) => (s === '.modal-back' ? null : node)
  screen.contains = () => true
  const window = { setTimeout, requestAnimationFrame: (f) => setTimeout(() => f(performance.now()), 16) }
  const make = new Function('el', 'window', 'document', 'reduced', 'performance', 'paintFade', 'getComputedStyle', 'ringTo', 'ringOff', 'Event', src)
  const api = make({ screen, devBox: box, scale: 1 }, window, { hidden: false }, () => false, performance, () => {}, () => ({}), () => { log.rings += 1; log.order.push('ring ' + node.value) }, () => {}, class {})
  return Object.assign(api, { log, node })
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

check('a play cancelled while the frame glides places no ring and presses nothing', async () => {
  const tried = [['tap', (rig) => rig.ops.tap('[data-act=x]'), ''], ['clear', (rig) => rig.ops.clear('[data-act=x]'), 'rose']]
  await Promise.all(tried.map(async ([name, step, value]) => {
    const rig = playRig(value)
    const end = watch(step(rig))
    await wait(100)
    rig.cancel()
    await wait(1100)
    assert.deepStrictEqual({ rings: rig.log.rings, presses: rig.log.presses, inputs: rig.log.inputs, value: rig.node.value, error: end.error }, { rings: 0, presses: 0, inputs: 0, value, error: 'cancel' }, name)
  }))
})

check('ops.clear rings the field before it empties it', async () => {
  const rig = playRig('rose')
  await rig.ops.clear('[data-act=x]')
  assert.deepStrictEqual([rig.log.order, rig.node.value], [['ring rose'], ''])
})

check('centring a window is not stopped by a cancelled play', async () => {
  const rig = glideRig()
  const end = watch(rig.glide(rig.box, 400, true))
  rig.frame(130)
  rig.cancel()
  rig.frame(260)
  await turn()
  assert.deepStrictEqual([rig.box.scrollLeft, end.done, end.error], [400, true, null])

  const hand = glideRig()
  hand.glide(hand.box, 400, true)
  hand.frame(130)
  hand.box.scrollLeft += 40
  const held = hand.box.scrollLeft
  hand.frame(260)
  hand.late()
  assert.strictEqual(hand.box.scrollLeft, held, 'moved by hand')
})

check('centerFrame glides to the middle and keeps going through a cancel', () => {
  const body = demoSrc.split('const centerFrame = () => {')[1].split('const render = ')[0]
  const calls = []
  const box = { scrollWidth: 1000, clientWidth: 300 }
  new Function('el', 'state', 'glide', 'const centerFrame = () => {' + body + '; return centerFrame')({ devBox: box, devWrap: { dataset: { pan: '1' } } }, { device: 'computer' }, (...a) => { calls.push(a); return Promise.resolve() })()
  assert.deepStrictEqual(calls, [[box, 350, true]])
})

check('a first frame dated before the start does not move the frame backwards', () => {
  const rig = glideRig()
  rig.box.scrollLeft = 100
  rig.glide(rig.box, 400)
  rig.frame(-8)
  assert.ok(rig.box.scrollLeft >= 100, 'moved back to ' + rig.box.scrollLeft)
})

// The real go and ops.go: go waits 110 ms for the screen to change.
const goRig = () => {
  const cut = (from, to) => from + demoSrc.split(from)[1].split(to)[0]
  const src = 'let token = 0; let toastTimer = 0; const cancelPlay = () => { token += 1 }\n' +
    cut('const sleep = ', 'const allSales') + '\n' +
    cut('const go = (area, opts) => {', 'const bubbleFor') + '\n' +
    cut('const ops = {', 'wait: (ms)') + '}\nreturn { ops, go, cancel: cancelPlay, token: () => token }'
  const list = { add () {}, remove () {} }
  const window = { setTimeout, clearTimeout, dispatchEvent () {} }
  const state = { screen: 'receipts', area: 'receipts' }
  const make = new Function('el', 'window', 'state', 'reduced', 'EXTRA', 'AREA_OF', 'paintAreas', 'render', 'CustomEvent', src)
  return Object.assign(make({ toast: { classList: list }, holder: { classList: list } }, window, state, () => false, [], {}, () => {}, () => {}, class {}), { state })
}

check('a play cancelled while the screen changes does not go on', async () => {
  await Promise.all([40, 80].map(async (at) => {
    const rig = goRig()
    let pressed = 0
    const end = watch((async () => { await rig.ops.go('receiptsettings'); pressed += 1 })())
    await wait(at)
    rig.cancel()
    await wait(500)
    assert.deepStrictEqual([end.done, end.error, pressed], [false, 'cancel', 0], 'cancelled at ' + at)
  }))
  const own = goRig()
  const end = watch(own.ops.go('receiptsettings'))
  await wait(500)
  assert.deepStrictEqual([end.done, own.state.screen], [true, 'receiptsettings'], 'not cancelled')
  // A visitor's own press cancels and still changes the screen.
  const visitor = goRig()
  const press = watch(visitor.go('till'))
  await wait(300)
  assert.deepStrictEqual([press.done, visitor.state.screen, visitor.token()], [true, 'till', 1])
})

check('a play cancelled during its first screen change never takes its first step', async () => {
  const rig = goRig()
  rig.state.screen = 'till'
  const body = demoSrc.split('const play = async (area, act, button) => {')[1].split('const areaById')[0]
  let ran = 0
  let scrolled = 0
  const play = new Function('cancelPlay', 'token', 'state', 'go', 'ensureStageVisible', 'PLAYS', 'el', 'ringOff', 'unmarkPlaying', 'changed',
    'let playing = false; let playingKey = null; let playUndo = null; const play = async (area, act, button) => {' +
    body.replace(/\btoken\b/g, 'token()') + '; return play')(
    () => {}, rig.token, rig.state, rig.go, () => { scrolled += 1; return Promise.resolve() }, { receipts_lang: async () => { ran += 1 } }, {}, () => {}, () => {}, () => {})
  const end = play('receipts', 'lang', { classList: { add () {} } })
  await wait(40)
  rig.cancel()
  await end
  assert.deepStrictEqual([ran, scrolled], [0, 0])
})

check('every step that moves the frame waits for it', () => {
  const ops = demoSrc.split('const ops = {')[1].split('inCart:')[0]
  assert.strictEqual((ops.match(/await reveal\(n\)\r?\n\s+await settle\(\)/g) || []).length, 3, 'tap, type and clear')
  assert.strictEqual((ops.match(/reveal\(n\)/g) || []).length, 3)
})

check('cart: the line discount and the rider are cleared by a named x button', () => {
  for (const lang of ['en', 'km']) {
    for (const phone of [true, false]) {
      const env = stage(phone, lang)
      env.S.till.cart = [{ pid: 'rose-serum', qty: 1 }]
      env.draw('till')
      for (const act of ['ld-clear-rose-serum', 'dv-clear']) {
        const b = env.act(act)
        assert.strictEqual(b.getAttribute('aria-label'), strings.clear[lang], act)
        assert.strictEqual(b.getAttribute('title'), strings.clear[lang], act)
        assert.strictEqual(b.textContent, '', act)
        for (const c of ['ibtn', 'flat', 'sm']) assert.ok(b.classList.contains(c), act + ' ' + c)
        assert.ok(b.querySelector('svg'), act)
      }
    }
  }
})
check('the discount number box keeps 44 px and the rider field gets its own line when narrow', () => {
  assert.ok(/min-width:\s*44px/.test(bodyOf('.app-phone .line-disc .mbox')))
  assert.ok(/flex-wrap:\s*wrap/.test(bodyOf('.app-phone .dv-who')))
  assert.ok(/flex:\s*1 1 150px/.test(bodyOf('.app-phone .dv-who > .cust-search')))
})

check('phone: when the fee wraps under the rider, its label stands on the fee line', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.S.till.cart = [{ pid: 'rose-serum', qty: 1 }]
    env.draw('till')
    const kids = env.q('.dv-who').children
    assert.deepStrictEqual(kids.map((c) => c.className.split(' ')[0]), ['cust-search', 'dv-fee-lab', 'mbox'])
    assert.strictEqual(kids[1].textContent, strings.delivery_fee[lang])
    assert.ok(env.q('.dv-lab').children[1].classList.contains('dv-lab-fee'))
  }
  assert.strictEqual(bodyOf('.dv-fee-lab').trim(), 'display: none;')
  assert.ok(/container-type:\s*inline-size/.test(bodyOf('.app-phone .dv-panel')))
  // 150 px rider + 8 px gap + 80 px fee need 238 px: under that the fee has its own line.
  const narrow = css.split('@container (max-width: 237px)')[1]
  assert.ok(narrow, 'no container rule')
  assert.ok(/\.app-phone \.dv-lab-fee \{ display: none; \}/.test(narrow))
  assert.ok(/\.app-phone \.dv-fee-lab \{ display: block;/.test(narrow))
  assert.ok(/\.app-phone \.dv-who > \.cust-search \{ flex-basis: 100%; \}/.test(narrow))
})
check('the small x buttons and the sessions back button can be pressed on 40 px', () => {
  // 32 px buttons with a 1 px border: -5 on every side makes 40 by 40; 36 px needs -3.
  for (const sel of ['.app-phone .line-disc .ibtn::after', '.cust-x::after']) {
    assert.ok(/position:\s*absolute/.test(bodyOf(sel)) && /inset:\s*-5px/.test(bodyOf(sel)) && /content:\s*""/.test(bodyOf(sel)), sel)
  }
  assert.ok(/position:\s*relative/.test(bodyOf('.app-phone .line-disc .ibtn')))
  assert.ok(/position:\s*absolute/.test(bodyOf('.cust-x')) && !/position:\s*relative/.test(bodyOf('.cust-x')))
  assert.ok(/position:\s*relative/.test(bodyOf('.app-phone .ctools2:has(.daterange) .ibtn')))
  assert.ok(/inset:\s*-3px/.test(bodyOf('.app-phone .ctools2:has(.daterange) .ibtn::after')))
})
check('till: the customer search is cleared by a named x button, other Clear commands stay words', () => {
  for (const lang of ['en', 'km']) {
    for (const phone of [true, false]) {
      const env = stage(phone, lang)
      env.S.till.custQ = 'da'
      env.draw('till')
      const b = env.act('cust-clear')
      assert.strictEqual(b.textContent, '')
      assert.strictEqual(b.getAttribute('aria-label'), strings.clear[lang])
      assert.strictEqual(b.getAttribute('title'), strings.clear[lang])
      for (const c of ['ibtn', 'flat', 'sm', 'cust-x']) assert.ok(b.classList.contains(c), c)
      assert.ok(b.querySelector('svg') && !b.hidden)
      b.click()
      assert.strictEqual(env.S.till.custQ, '')

      const who = data.customers[0]
      const search = env.act('cust-search')
      ;(search.on.input || []).forEach((f) => f({ target: { value: who.name } }))
      env.act('cust-' + who.id).click()
      assert.strictEqual(env.S.till.customer, who.id)
      assert.strictEqual(env.q('.cust-pick').textContent, who.name)
      b.click()
      assert.strictEqual(env.S.till.customer, null)
      assert.strictEqual(env.q('.cust-pick'), null)
      assert.strictEqual(search.value, '')
    }
  }
  assert.strictEqual(rules.filter((r) => r.sel === '.cust-clear').length, 0, 'the old word style is gone')
  assert.ok(/padding-inline-end:\s*var\(--app-field\)/.test(bodyOf('.cust-search .inp:not(:placeholder-shown)')))
})
check('receipt: a narrow paper puts the exchange rate on its own line without the dot', () => {
  const env = stage(true, 'en')
  env.draw('receipts')
  const who = env.q('.rp-dot')
  assert.ok(who, 'the dot is its own element')
  assert.strictEqual(who.textContent, ' \u00B7 ')
  assert.strictEqual(who.parentNode.textContent, data.cashier + ' \u00B7 1 USD = 4,000\u17DB')
  const narrow = css.split('@container (max-width: 230px)')[1].split('@container')[0]
  assert.ok(/\.rp-row\.rp-wrap \.rp-dot \{ display: none; \}/.test(narrow))
  assert.ok(/\.rp-row\.rp-wrap \.rp-v small \{ display: block; \}/.test(narrow))
})

check('customers table: the name and email cells shorten and keep the full text in title', () => {
  const env = stage(false, 'en')
  data.customers[0].email = 'sample.person@example.test'
  env.draw('customers')
  delete data.customers[0].email
  const cells = env.q('.cu-table').querySelectorAll('.cu-short')
  assert.strictEqual(cells.length, data.customers.length * 2)
  for (const c of cells) assert.strictEqual(c.getAttribute('title'), c.textContent)
  assert.ok(cells.some((c) => c.textContent === 'sample.person@example.test'))
  const body = bodyOf('.cu-short')
  for (const rule of [/max-width:\s*112px/, /text-overflow:\s*ellipsis/, /overflow:\s*hidden/, /white-space:\s*nowrap/]) assert.ok(rule.test(body), String(rule))
  assert.ok(/white-space:\s*normal/.test(bodyOf('.cu-table thead th.cu-points')))
  assert.ok(/padding-inline:\s*var\(--s-4\)/.test(bodyOf('.cu-desk .cu-table td')))
})

check('the long filter and report labels have short texts in both languages', () => {
  const words = { approval_pending_short: ['Waiting', 'រង់ចាំ'], iv_balance_short: ['Balance', 'សមតុល្យ'], rpt_payments_short: ['Methods', 'វិធីទូទាត់'], by_reason_short: ['Reasons', 'មូលហេតុ'] }
  for (const k of Object.keys(words)) {
    assert.deepStrictEqual([strings[k].en, strings[k].km], words[k], k)
    assert.ok(strings[k].src, k)
  }
})
check('folded session filters, invoice states and report views show the short texts', () => {
  const env = stage(true, 'en')
  env.doc.faceWidth = (el) => Math.min(el.textContent.length, 30) * 8
  env.S.count.view = 'sess'
  env.draw('count')
  const rowOf = (more) => env.act(more).parentNode.parentNode
  const texts = (row) => row.querySelector('.fold-row').children.map((b) => b.textContent)
  const sess = rowOf('cs-more')
  sess.w = 260
  sess.paint()
  assert.deepStrictEqual(texts(sess), ['All', 'Open', 'Closed'])
  env.draw('customers')
  const iv = rowOf('iv-s-more')
  // Narrow enough that one choice still folds with the short word (four of them need 236 px here).
  iv.w = 230
  iv.paint()
  assert.deepStrictEqual(texts(iv), ['All', 'Owed', 'Balance'])
  env.S.reports = { range: 'today', view: 'overview' }
  env.draw('reports')
  const views = rowOf('view-more')
  // Five buttons of the widest short word (65 px) and four 4 px gaps need 341 px.
  views.w = 345
  views.paint()
  env.doc.faceWidth = () => 80
  assert.deepStrictEqual(texts(views), ['Overview', 'Receipts', 'Methods3', 'Reasons', 'Expenses'])
})

check('a narrow receipt puts the product name on its own line, and the exchange rate stays whole', () => {
  assert.ok(/container-type:\s*inline-size/.test(bodyOf('.rp-paper')))
  const narrow = css.split('@container (max-width: 230px)')[1]
  assert.ok(narrow, 'no container rule')
  assert.ok(/\.rp-head > span:first-child, \.rp-item > span:first-child \{ grid-column: 1 \/ -1; \}/.test(narrow))
  assert.ok(/\.rp-head > span:nth-child\(2\), \.rp-item > span:nth-child\(2\) \{ grid-column-start: 2; \}/.test(narrow))
  assert.ok(/white-space:\s*nowrap/.test(bodyOf('.rp-row.rp-wrap .rp-v small')))
})

check('count sessions: room above the first row, and on the phone a back button on the date line', () => {
  assert.ok(/padding-top:\s*var\(--s-12\)/.test(bodyOf('.ctools2:has(.daterange)')))
  assert.deepStrictEqual(rules.filter((r) => r.sel.includes(':has(.daterange)') && /flex-wrap:\s*wrap/.test(r.body)).map((r) => r.sel), [])
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.S.count.view = 'sess'
    env.draw('count')
    const b = env.act('csessions')
    // The name of the Count area, not the column heading for a counted quantity.
    const area = { en: 'Count', km: 'រាប់ស្តុក' }[lang]
    assert.strictEqual(strings.t_count[lang], area)
    assert.strictEqual(b.textContent, area)
    assert.strictEqual(b.querySelector('.back-word').textContent, area)
    const name = strings.back[lang] + ': ' + area
    assert.strictEqual(b.getAttribute('aria-label'), name)
    assert.strictEqual(b.getAttribute('title'), name)
    assert.strictEqual(b.getAttribute('aria-pressed'), null)
    assert.ok(b.classList.contains('ibtn') && b.classList.contains('cs-back'))
    // The arrow the receipt screen uses to go back.
    assert.strictEqual(b.querySelector('svg').children[0].getAttribute('d'), window.BOSUI.ic('arrowL').children[0].getAttribute('d'))
    const look = bodyOf('.ctools2:has(.daterange) .cs-back')
    for (const rule of [/display:\s*inline-flex/, /border-color:\s*var\(--app-blue\)/, /(^|[;\s])color:\s*var\(--app-blue\)/]) assert.ok(rule.test(look), String(rule))
    assert.ok(/@media \(max-width: 359px\) \{ \.cs-back \.back-word \{ display: none; \} \}/.test(css))
    assert.ok(env.q('.cs-list'))
    env.ctx.go = () => env.draw('count')
    b.click()
    assert.strictEqual(env.q('.cs-list'), null)
    assert.ok(env.q('.ctabs'), 'the count list is not shown again')
    env.q('.ctools2').querySelector('.fold-more').click()
    const open = env.q('.fold-menu').querySelector('[data-act="csessions"]')
    assert.strictEqual(open.textContent, strings.count_sessions[lang])
    assert.strictEqual(open.getAttribute('aria-label'), null)
    assert.strictEqual(open.getAttribute('aria-pressed'), null)
    assert.strictEqual(open.getAttribute('role'), 'menuitem')
    window.BOSUI.closeMenu()
  }
})
check('a play cancelled by a key closes its menu and gives Escape or Tab the "..." back', () => {
  const body = demoSrc.split('  const cancelPlay = ')[1].split(/\r?\n\r?\n {2}const ops/)[0]
  const run = (e) => {
    let closed = 0
    let focused = 0
    const trigger = { focus: () => { focused += 1 } }
    const wrap = { querySelector: () => trigger }
    const cancel = new Function('playing', 'playingKey', 'token', 'ringOff', 'unmarkPlaying', 'closeMenu', 'const cancelPlay = ' + body + '; return cancelPlay')(true, 'k', 1, () => {}, () => {}, () => { closed += 1 })
    cancel(e(wrap))
    return [closed, focused]
  }
  const inMenu = (type, key) => (wrap) => ({ type, key, target: { closest: (s) => (s === '.popw' ? wrap : null) } })
  assert.deepStrictEqual(run(inMenu('keydown', 'Escape')), [1, 1])
  assert.deepStrictEqual(run(inMenu('keydown', 'Tab')), [1, 1])
  assert.deepStrictEqual(run(inMenu('keydown', 'Enter')), [1, 0])
  assert.deepStrictEqual(run(inMenu('pointerdown')), [0, 0])
})
check('the "..." dots are thick, wherever the icon is drawn', () => {
  const doc = global.document
  const svg = window.BOSUI.ic('dots')
  assert.ok(svg.getAttribute('class').split(' ').includes('ic-dots'))
  assert.ok(!window.BOSUI.ic('x').getAttribute('class').includes('ic-dots'))
  assert.ok(doc)
  assert.ok(/stroke-width:\s*3/.test(bodyOf('.ic.ic-dots')))
  assert.ok(css.indexOf('.ic.ic-dots') > css.indexOf('.fold .ic {'))
})
check('the till page control is tightened on the phone', () => {
  assert.ok(/gap:\s*var\(--s-4\)/.test(bodyOf('.tl-phone .pager')))
  assert.ok(/padding:\s*0 var\(--s-4\)/.test(bodyOf('.tl-phone .pager button')))
})
check('add payment method: the phone shows "+ Add" and keeps the full name', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.draw('till')
    const b = env.act('pay-add')
    assert.strictEqual(b.textContent, '+ ' + strings.add[lang])
    assert.strictEqual(b.getAttribute('aria-label'), strings.add_payment_method[lang])
    const wide = stage(false, lang)
    wide.draw('till')
    assert.strictEqual(wide.act('pay-add').textContent, '+ ' + strings.add_payment_method[lang])
  }
})

check('a screen that waits for ctx.go also works when it returns nothing', () => {
  for (const f of ['demo-sell.js', 'demo-manage.js', 'demo-views.js', 'demo-ui.js']) assert.ok(!/ctx\.go\([^()]*\)\.then\(/.test(read(f)), f)
  const env = stage(false, 'en')
  env.ctx.go = () => {}
  env.draw('count')
  env.width = 800
  env.fit()
  env.act('top-count_sessions').click()
  env.draw('receipts')
  env.act('rc-back').click()
})

check('manual script: presses from the middle, opens menus inside the demo, prints every fault and checks by hand findings', () => {
  const src = read(path.join('tests', 'demo-layout.manual.cjs'))
  // A press moves the boxes inside the demo; the page only moves when the demo is not pinned.
  const press = src.split('const press = async')[1].split('const click = async')[0]
  assert.ok(!/scrollIntoView/.test(press))
  assert.ok(/a\.scrollTop \+= /.test(press) && /a\.scrollLeft \+= /.test(press))
  const pin = demoSrc.match(/const PIN_QUERY = '([^']+)'/)[1]
  assert.ok(press.includes("if (!window.matchMedia('" + pin + "').matches) {"))
  assert.strictEqual((press.match(/window\.scroll/g) || []).length, 1)
  assert.ok(press.indexOf('window.scrollBy') > press.indexOf('window.matchMedia'))
  // One line for a wide table, holding both facts, and the ring must be in sight in the sideways frame.
  assert.ok(src.includes('if (told.has(e)) continue'))
  assert.ok(src.includes('ring is outside the visible part of the frame'))
  assert.ok(/for \(const type of \['click', 'input', 'change'\]\)/.test(src))
  assert.ok(src.includes(`page.locator('.stage [data-act="' + stem + '-more"], .area-tabs [data-act="' + stem + '-more"]')`))
  assert.ok(!src.includes('found.has('), 'a fault is printed for every place')
  for (const word of ["'customers-8col'", "'add-email'", "'till-fields'", 'RINGS', 'ring is not on the pressed control', 'word broken on the receipt', 'discount number box under 44 px', 'text is cut in the field', 'table wider than its box']) assert.ok(src.includes(word), word)
  const folds = src.split('for (const [stem, actions, item, only] of FOLDS)')[1]
  assert.ok(/locator\('#try'\)\.scrollIntoViewIfNeeded\(\)\r?\n\s+await page\.waitForTimeout\(250\)/.test(folds), 'no wait after the #try scroll of the fold loop')
  for (const word of ['press with no ring', 'ALL_PLAYS', 'ALL_PLAYS read ', "'.stage .screen .rlist *'"]) assert.ok(src.includes(word), word)
  // A row that folds to a single choice is a problem, from 360 px up; a report is chosen by pressing its button.
  const problemsBody = src.split('const problems = () => {')[1].split('// Not a problem')[0]
  assert.ok(problemsBody.includes("'one choice only: '") && problemsBody.includes('window.innerWidth >= 360') && problemsBody.includes('.fold[data-n]'), 'no detector for a row with one choice')
  assert.ok(src.includes("if (verb === 'view') await click(page, 'view-' + x)") && !src.includes('view-select'))
  // Notes come after the problems and are not problems.
  const report = src.split('for (const line of found) console.log(line)')[1]
  assert.ok(report.indexOf("'notes:'") > report.indexOf("'no problems'"), 'no notes after the problems')
  // All 19 plays are read; an area the reader would skip stops the run.
  const rings = src.split('const RINGS = ')[1].split('// A real pointer press')[0]
  const plays = (text) => new Function('fs', 'path', 'SITE', 'process', 'const RINGS = ' + rings + '; return RINGS')({ readFileSync: () => text }, path, SITE, { env: { ALL_PLAYS: '1' } })
  assert.strictEqual(plays(demoSrc).length, 19)
  assert.throws(() => plays(demoSrc.replace("icon: 'cash', acts", "icon: 'cash', tag: 'x', acts")), /ALL_PLAYS read 15 plays, demo\.js has 19/)
})

const listScreen = (phone, lang, which, prepare) => {
  const env = stage(phone, lang)
  if (prepare) prepare(env)
  env.S.products = { q: '' }
  env.S.reports = { range: 'week', view: which === 'receipts' ? 'receipts' : 'methods' }
  env.draw(which === 'invoices' ? 'customers' : which === 'methods' || which === 'receipts' ? 'reports' : which)
  return env
}
const methodName = (env, m) => (m.key === 'notpaid' ? env.T('not_paid') : m.parts.map((x) => env.T('m_' + x)).join(' + '))
// What each list must hold: one [key, amount] for every row, from the same figures the tables use.
const expected = (env, which) => {
  const sales = env.ctx.sales()
  if (which === 'sales') return sales.filter((s) => s.ago === 0).map((s) => [s.receipt, core.usd(s.total)])
  if (which === 'invoices') return sales.filter((s) => s.cust).map((s) => [s.receipt, core.usd(s.total)])
  if (which === 'products') return data.products.map((p) => [p.id, core.usd(core.cents(p.price))])
  const r = core.report(sales, 'week', env.ctx.today)
  if (which === 'receipts') return r.rows.map((s) => [s.receipt, core.usd(core.saleMoney(s).net)])
  return r.methods.filter((m) => m.count).map((m) => [m.key, core.usd(m.cents)]).concat([['total', core.usd(r.revenue)]])
}
const keyAttr = { sales: 'data-receipt', invoices: 'data-receipt', receipts: 'data-receipt', products: 'data-pid', methods: 'data-row', purchases: 'data-receipt' }
const cardsOf = (root, which) => {
  assert.strictEqual(root.querySelectorAll('table').length, 0, which + ' still draws a table')
  const lists = root.querySelectorAll('ul.rlist')
  assert.strictEqual(lists.length, 1, which + ': lists ' + lists.length)
  return lists[0].querySelectorAll('li')
}
const amounts = (rows, which) => rows.map((li) => [li.getAttribute(keyAttr[which]), (li.querySelector('.r-amt') || {}).textContent])
const sorted = (a) => a.map((x) => x.join(' ')).sort()
const LISTS = ['sales', 'invoices', 'receipts', 'products', 'methods']

check('phone: sales, invoices, receipts, products and payment methods are lists, not tables', () => {
  for (const lang of ['en', 'km']) {
    for (const which of LISTS) {
      const env = listScreen(true, lang, which)
      const rows = cardsOf(env.host, which)
      assert.strictEqual(rows.length, expected(env, which).length, which)
      assert.ok(rows.length > 1, which)
      for (const li of rows) assert.ok(!li.textContent.includes('\u00B7'), which + ' has a dot separator')
    }
  }
})
check('phone: every card holds the right money', () => {
  for (const lang of ['en', 'km']) {
    for (const which of LISTS) {
      const env = listScreen(true, lang, which)
      const rows = env.host.querySelectorAll('ul.rlist').flatMap((u) => u.querySelectorAll('li'))
      assert.deepStrictEqual(sorted(amounts(rows, which)), sorted(expected(env, which)), which)
    }
    const env = listScreen(true, lang, 'methods')
    const r = core.report(env.ctx.sales(), 'week', env.ctx.today)
    const rows = env.host.querySelectorAll('li')
    const total = rows[rows.length - 1]
    assert.ok(total && total.classList.contains('strong') && total.getAttribute('data-row') === 'total')
    assert.strictEqual(total.querySelector('.r-amt').textContent, core.usd(r.revenue))
    for (const m of r.methods.filter((x) => x.count)) assert.ok(rows.some((li) => li.textContent.includes(methodName(env, m))), m.key)
  }
})
check('phone: the Purchases window is a list with the right money', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.S.customers.tab = 'dir'
    env.draw('customers')
    const who = data.customers.find((c) => env.ctx.sales().filter((s) => s.cust === c.id).length > 1)
    env.act('cu-' + who.id).click()
    env.act('cd-purchases').click()
    const rows = cardsOf(env.modal.raw, 'purchases')
    const mine = env.ctx.sales().filter((s) => s.cust === who.id)
    assert.deepStrictEqual(sorted(amounts(rows, 'purchases')), sorted(mine.map((s) => [s.receipt, core.usd(s.total)])))
    for (const li of rows) {
      assert.strictEqual(li.querySelectorAll('button').length, 1, 'the card is a button, for the keyboard')
      assert.ok(!li.textContent.includes('\u00B7') && !li.textContent.includes(strings.shop[lang]), li.textContent)
    }
  }
})
check('computer: the tables keep their heads, and every row has a cell for every head', () => {
  const heads = {
    receipts: ['table.rt-wide', ['rpt_receipt', 'rpt_date', 'rpt_customer', 'cashier', 'rpt_payment', 'rpt_status', 'rpt_refunds', 'rpt_revenue']],
    sales: ['table.rt-wide', ['rpt_receipt', 'rpt_date', 'rpt_customer', 'rpt_payment', 'rpt_status', 'rpt_revenue']],
    invoices: ['table.iv-table', ['iv_date', 'iv_customer', 'iv_no', 'total', 'iv_paid', 'iv_owed', 'iv_status']],
    products: ['table.pr-table', ['product', 'price', 'stock']],
    methods: ['table.rt', ['rpt_payment', 'sales', 'rpt_revenue', 'collected_total']]
  }
  for (const lang of ['en', 'km']) {
    for (const which of Object.keys(heads)) {
      const env = listScreen(false, lang, which)
      const table = env.q(heads[which][0])
      assert.ok(table, which)
      assert.deepStrictEqual(table.querySelectorAll('th').filter((c) => c.getAttribute('scope') === 'col').map((c) => c.textContent), heads[which][1].map((k) => strings[k][lang]), which)
      assert.strictEqual(env.q('ul.rlist'), null, which)
      const rows = table.querySelectorAll('tr').slice(1)
      assert.ok(rows.length, which)
      for (const tr of rows) {
        const cells = tr.children.filter((c) => c.tag === 'td' || c.tag === 'th').reduce((n, c) => n + Number(c.getAttribute('colspan') || 1), 0)
        assert.strictEqual(cells, heads[which][1].length, which + ': ' + tr.textContent)
      }
    }
  }
})
check('the press names still open the same things', () => {
  for (const phone of [true, false]) {
    for (const [which, stem] of [['sales', 'open-'], ['invoices', 'iv-open-']]) {
      const env = listScreen(phone, 'en', which)
      const [receipt] = expected(env, which)[0]
      env.act(stem + receipt).click()
      assert.strictEqual(env.S.receipt.id, receipt, which)
    }
    const env = listScreen(phone, 'en', 'products')
    const said = []
    env.ctx.toast = (k) => said.push(k)
    env.act('pr-' + data.products[0].id).click()
    assert.deepStrictEqual(said, ['msg_product_open'])
  }
})
check('the unit word comes from the strings', () => assert.ok(!read('demo-views.js').includes("' pcs'")))

// The sample sales have no delivery fee and only one unpaid sale with nothing paid, so two more are added.
const moreSales = (env) => {
  const sale = (receipt, fee, extra) => {
    const base = { ago: 0, ymd: env.ctx.today, time: '23:59:00', receipt, cust: 'c1', lines: [['rose-serum', 1]], disc: null, method: 'cash', status: 'completed', own: false }
    return Object.assign(base, core.saleTotals({ lines: base.lines, disc: null, fee }, data.products), extra)
  }
  env.ctx.sales().push(sale('T-FEE', 150), sale('T-PART', 0, { status: 'notpaid', pay: { usd: 100, khr: '' } }))
}
const purchaseCards = (lang, prepare) => {
  const env = stage(true, lang)
  if (prepare) prepare(env)
  env.S.customers.tab = 'dir'
  env.draw('customers')
  env.act('cu-c1').click()
  env.act('cd-purchases').click()
  return { env, rows: cardsOf(env.modal.raw, 'purchases') }
}
const RECEIPT_LISTS = ['sales', 'invoices', 'receipts', 'purchases']
const cardList = (lang, which, prepare) => {
  if (which === 'purchases') return purchaseCards(lang, prepare)
  const env = listScreen(true, lang, which, prepare)
  return { env, rows: cardsOf(env.host, which) }
}

check('phone: with a delivery fee each card shows its own figure', () => {
  for (const which of ['sales', 'invoices', 'receipts', 'methods', 'purchases']) {
    const { env, rows } = cardList('en', which, moreSales)
    const fee = env.ctx.sales().find((s) => s.receipt === 'T-FEE')
    assert.ok(core.saleMoney(fee).net !== fee.total, 'the test sale does not tell net from total')
    const want = which === 'purchases' ? env.ctx.sales().filter((s) => s.cust === 'c1').map((s) => [s.receipt, core.usd(s.total)]) : expected(env, which)
    assert.deepStrictEqual(sorted(amounts(rows, which)), sorted(want), which)
  }
})

check('phone: the second and third lines of every card match the data', () => {
  for (const lang of ['en', 'km']) {
    for (const which of RECEIPT_LISTS.concat('products', 'methods')) {
      const { env, rows } = cardList(lang, which, (e) => {
        moreSales(e)
        e.ctx.stock = (id) => (id === data.products[0].id ? 10 : 90)
      })
      const T = env.T
      const who = (s) => (s.cust ? data.customers.find((c) => c.id === s.cust).name : T('walk_in'))
      const how = (s) => (s.status === 'notpaid' && core.paidOf(s) === 0 ? '\u2013' : core.methodsOf(s).map((m) => T('m_' + m)).join(' + '))
      const state = (s) => T(s.status === 'notpaid' ? 'not_paid' : s.status === 'delivery' ? 'awaiting_delivery' : 'completed')
      const when = (s) => core.fmtDate(s.ymd) + ' ' + s.time.slice(0, 5)
      const report = core.report(env.ctx.sales(), 'week', env.ctx.today)
      const want = (li) => {
        const key = li.getAttribute(keyAttr[which])
        if (which === 'products') {
          const p = data.products.find((x) => x.id === key)
          return [p.category, env.ctx.stock(key) + ' ' + T('pcs')]
        }
        if (which === 'methods') {
          const m = key === 'total' ? report : report.methods.find((x) => x.key === key)
          return [m.count + ' ' + T('sales'), T('collected_total') + ' ' + core.usd(m.collected)]
        }
        const s = env.ctx.sales().find((x) => x.receipt === key)
        if (which === 'sales') return [who(s) + how(s), s.time.slice(0, 5) + state(s)]
        if (which === 'receipts') return [who(s) + how(s), when(s) + state(s)]
        if (which === 'purchases') return ['', when(s) + state(s)]
        const inv = core.invoiceOf(s)
        return [who(s) + (inv.owed > 0 ? T('iv_owed') + ' ' + core.usd(inv.owed) : ''), core.fmtDate(s.ymd) + T({ owed: 'iv_owed', balance: 'iv_balance_short', paid: 'iv_paid' }[inv.state])]
      }
      const text = (li, cls) => (li.querySelector(cls) || { textContent: '' }).textContent
      for (const li of rows) {
        assert.deepStrictEqual([text(li, '.r-l2'), text(li, '.r-l3')], want(li), which + ' ' + li.getAttribute(keyAttr[which]))
        if (which === 'products') assert.strictEqual(li.querySelector('.pill').classList.contains('low'), env.ctx.stock(li.getAttribute('data-pid')) < 50)
      }
    }
  }
})

check('phone: every card opens its own receipt', () => {
  for (const which of RECEIPT_LISTS) {
    const { env, rows } = cardList('en', which)
    for (const li of rows) {
      env.S.receipt.id = null
      const b = li.querySelector('button')
      assert.ok(b, which + ' has a card without a button')
      b.click()
      assert.strictEqual(env.S.receipt.id, li.getAttribute('data-receipt'), which)
    }
  }
})

// The screen's own click and Enter rules for receipt rows, on the given screen.
const screenRules = (env) => {
  const code = 'const openReceipt = (row) => {' + demoSrc.split('const openReceipt = (row) => {')[1].split("el.screen.addEventListener('pointerover'")[0]
  const opened = []
  env.ctx.go = () => { opened.push(env.S.receipt.id) }
  const heard = {}
  new Function('el', 'state', 'go', code)({ screen: { addEventListener: (t, f) => { heard[t] = f } } }, { receipt: env.S.receipt }, () => env.ctx.go())
  const from = (node) => ({
    matches: () => node.getAttribute('data-receipt') != null,
    closest: (sel) => {
      for (let x = node; x; x = x.parentNode) {
        const hit = sel === '[data-receipt]' ? x.getAttribute && x.getAttribute('data-receipt') != null : sel.split(', ').some((s) => (s[0] === '.' ? x.classList && x.classList.contains(s.slice(1)) : x.tag === s))
        if (hit) return x
      }
      return null
    }
  })
  return { heard, opened, from }
}

check('phone: one press on a Purchases card opens its receipt once', () => {
  const { env, rows } = purchaseCards('en')
  const { heard, opened, from } = screenRules(env)
  const li = rows[0]
  const receipt = li.getAttribute('data-receipt')
  const b = li.querySelector('button')
  assert.ok(b, 'no button')
  // Enter or Space on a button arrives as a click; the Enter keydown reaches the screen too.
  heard.keydown({ key: 'Enter', target: from(b) })
  b.click()
  heard.click({ target: from(b.querySelector('.r-amt')) })
  assert.deepStrictEqual(opened, [receipt], 'the button')
  opened.length = 0
  heard.click({ target: from(li) })
  assert.deepStrictEqual(opened, [receipt], 'the edge of the card')
})

check('phone: a card is one Tab stop', () => {
  const paint = new Function('el', 'T', "el.screen.querySelectorAll('[data-receipt]')" + demoSrc.split("el.screen.querySelectorAll('[data-receipt]')")[1].split('\n')[0])
  for (const which of RECEIPT_LISTS) {
    const { env, rows } = cardList('en', which)
    paint({ screen: { querySelectorAll: () => rows } }, env.T)
    for (const li of rows) assert.strictEqual(li.querySelectorAll('button').length + (li.getAttribute('tabindex') === '0' ? 1 : 0), 1, which)
  }
  // A row without a card button still takes the keyboard.
  const plain = stage(false, 'en').doc.createElement('tr')
  paint({ screen: { querySelectorAll: () => [plain] } }, (k) => k)
  assert.strictEqual(plain.getAttribute('tabindex'), '0')
})

check('computer: every row of the Sales and Each receipt tables is a Tab stop', () => {
  const paint = new Function('el', 'T', "el.screen.querySelectorAll('[data-receipt]')" + demoSrc.split("el.screen.querySelectorAll('[data-receipt]')")[1].split('\n')[0])
  for (const which of ['sales', 'receipts']) {
    const env = listScreen(false, 'en', which)
    const rows = env.q('table.rt-wide').querySelectorAll('tr').filter((r) => r.getAttribute('data-receipt') != null)
    assert.ok(rows.length > 1, which)
    paint({ screen: { querySelectorAll: () => rows } }, env.T)
    for (const tr of rows) assert.strictEqual(tr.getAttribute('tabindex'), '0', which)
  }
})

check('computer: the Purchases receipt numbers are buttons, and one press opens once', () => {
  const env = stage(false, 'en')
  env.S.customers.tab = 'dir'
  env.draw('customers')
  env.act('cu-c1').click()
  env.act('cd-purchases').click()
  const rows = env.modal.raw.querySelector('table.cd-sales').querySelectorAll('tr').slice(1)
  assert.ok(rows.length > 1)
  const { heard, opened, from } = screenRules(env)
  for (const tr of rows) {
    const receipt = tr.getAttribute('data-receipt')
    const b = tr.children[0].querySelector('button')
    assert.ok(b && b.classList.contains('linkbtn') && b.getAttribute('data-act') === 'open-' + receipt, 'no receipt button')
    assert.strictEqual(b.textContent, receipt)
    assert.strictEqual(tr.children.length, 5)
    opened.length = 0
    heard.keydown({ key: 'Enter', target: from(b) })
    b.click()
    heard.click({ target: from(b) })
    assert.deepStrictEqual(opened, [receipt], 'the button')
    opened.length = 0
    heard.click({ target: from(tr.children[1]) })
    assert.deepStrictEqual(opened, [receipt], 'the row')
  }
})

check('phone: no name hides the text of a receipt card', () => {
  for (const which of RECEIPT_LISTS) {
    for (const li of cardList('en', which).rows) {
      const b = li.querySelector('button')
      assert.ok(b && b.getAttribute('aria-label') === null, which)
    }
  }
})

check('rows that do nothing do not show a pointer', () => assert.ok(/(^|[;\s])cursor:\s*default/.test(bodyOf('.rlist [data-row] .rowbtn'))))
check('the rules left dead by the lists are gone', () => {
  assert.strictEqual(naming('r-end').length, 0)
  assert.ok(!rules.some((r) => r.sel.includes('.rlist .rowbtn strong')))
})
check('the old phone table rules stay removed', () => {
  for (const gone of ['.r-phone .ovt', '.app-phone .pr-table', '.app-phone .pr-name', '.app-phone .pr-art', '.rlist li > .rowbtn > div', '.rlist li > .rowbtn > .r-end', '.r-phone .rbody .rt']) assert.ok(!rules.some((r) => r.sel.includes(gone)), gone)
})

const REPORTS = ['overview', 'receipts', 'methods', 'reason', 'expenses']
const reportTitle = (lang, view) => ({
  overview: strings.rpt_overview[lang],
  receipts: strings.rpt_sales_list[lang],
  methods: strings.rpt_payments[lang],
  reason: strings.by_reason[lang],
  expenses: strings.expenses[lang] + ' ' + strings.by_type[lang].toLowerCase()
})[view]
const reportScreen = (phone, lang, view) => {
  const env = stage(phone, lang)
  env.width = 1000
  env.S.reports = { range: 'today', view }
  env.draw('reports')
  return env
}
const reportRow = (env) => env.act('view-overview').parentNode
check('reports: one list of reports, and the title names the chosen one', () => {
  const src = read('demo-manage.js')
  assert.ok(!/h\('select'/.test(src) && !src.includes('view-select'), 'the report picker is still a select')
  for (const lang of ['en', 'km']) {
    for (const phone of [true, false]) {
      for (const view of REPORTS) {
        const env = reportScreen(phone, lang, view)
        assert.deepStrictEqual(reportRow(env).children.map((b) => b.dataset.act), REPORTS.map((v) => 'view-' + v))
        assert.strictEqual(env.q('.vtitle').textContent, reportTitle(lang, view), view)
        assert.deepStrictEqual(reportRow(env).children.map((b) => b.querySelector('.fold-t').textContent), REPORTS.map((v) => reportTitle(lang, v)))
        assert.strictEqual(env.act('view-' + view).getAttribute('aria-pressed'), 'true', view)
      }
    }
  }
})
check('reports: pressing the chosen report again keeps it', () => {
  const env = reportScreen(false, 'en', 'methods')
  env.act('view-methods').click()
  assert.strictEqual(env.S.reports.view, 'methods')
  env.act('view-receipts').click()
  env.act('view-receipts').click()
  assert.strictEqual(env.S.reports.view, 'receipts')
  assert.strictEqual(env.q('.vtitle').textContent, strings.rpt_sales_list.en)
})
check('a fold row says how many choices it has', () => {
  const doc = stage(false, 'en').doc
  for (const n of [0, 1, 3]) {
    const row = window.BOSUI.foldRow({ label: 'L', more: 'More', onText: '{n} on', act: 'n', items: ['a', 'b', 'c'].slice(0, n).map((v) => ({ v, text: v, act: 'n-' + v })) })
    doc.body.append(row)
    assert.strictEqual(row.getAttribute('data-n'), String(n))
  }
})
check('reports, phone: Show stands by the title, the filter by the date, and the periods have their own line', () => {
  for (const lang of ['en', 'km']) {
    const env = reportScreen(true, lang, 'overview')
    assert.ok(env.q('.rhead').querySelector('[data-act="show"]'), 'Show is not in the report head')
    const lines = env.host.querySelectorAll('.r-line')
    assert.strictEqual(lines.length, 2)
    assert.ok(lines[0].querySelector('.daterange') && lines[0].querySelector('[data-act="rfilter"]'), 'no filter beside the date')
    assert.strictEqual(lines[1].children.length, 1)
    assert.ok(lines[1].children[0].classList.contains('fold') && lines[1].querySelector('[data-act="range-today"]'))
    const wide = reportScreen(false, lang, 'overview')
    assert.ok(wide.q('.rhead').querySelector('[data-act="rfilter"]') && wide.q('.rhead').querySelector('[data-act="show"]'))
  }
})
check('the period chips are small: 12 px, weight 500, lower than the date box', () => {
  const size = (sel, prop) => ((bodyOf(sel).match(new RegExp('(?:^|[;\\s])' + prop + ':\\s*([^;]+)')) || [])[1] || '').trim()
  assert.strictEqual(size('.rrange .fold .fold-b', 'font-size'), '12px')
  assert.strictEqual(size('.rrange .fold .fold-b', 'font-weight'), '500')
  assert.strictEqual(size('.rrange .fold .fold-b', 'min-height'), '28px')
  assert.strictEqual(size('.app-phone .rrange .fold .fold-b', 'min-height'), 'var(--app-field-sm)')
  assert.ok(/--app-field-sm:\s*32px/.test(css))
  // The date box: 8 px padding, a 1 px border and one line of 12 px text at 1.45, so 35 px.
  assert.ok(32 < 2 * 8 + 2 + 12 * 1.45)
  for (const sel of ['.rrange .fold .fold-more', '.app-phone .rrange .fold .fold-more']) assert.ok(size(sel, 'height'), sel)
  assert.ok(/inset:\s*-5px/.test(bodyOf('.rrange .fold .fold-more::after')))
  // On the phone the chips keep a press area of 40 px: 32 px with a 1 px border and 5 px above and below.
  assert.ok(/position:\s*relative/.test(bodyOf('.app-phone .rrange .fold-row .fold-b')))
  assert.ok(/inset:\s*-5px 0/.test(bodyOf('.app-phone .rrange .fold-row .fold-b::after')))
})

// A phone tool row: each control named by its own data-act, a popover by its button, a fold row as "fold".
const actsIn = (row) => row.children.map((c) => (c.classList.contains('fold') ? 'fold' : c.classList.contains('grow') && c.tag === 'span' ? 'grow' : c.dataset.act || c.querySelector('button').dataset.act))
const named = (b, name) => {
  assert.strictEqual(b.getAttribute('aria-label'), name)
  assert.strictEqual(b.getAttribute('title'), name)
}
const custScreen = (phone, lang, tab) => {
  const env = stage(phone, lang)
  env.S.customers.tab = tab
  env.draw('customers')
  return env
}

check('phone, Count: the search has its own line, and one row holds scan, filter, "..." and Submit', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.draw('count')
    assert.deepStrictEqual(env.q('.ctools').children.map((c) => c.className), ['inp-wrap'])
    const row = env.q('.ctools2')
    assert.deepStrictEqual(actsIn(row), ['cscan', 'cfilter', 'fold', 'grow', 'submit'])
    const fold = row.querySelector('.fold')
    assert.strictEqual(fold.getAttribute('data-fold'), 'ccols csessions cissue')
    const choose = (act) => {
      fold.querySelector('.fold-more').click()
      fold.querySelector('.fold-menu').querySelector('[data-act="' + act + '"]').click()
    }
    choose('ccols')
    assert.ok(env.modal && env.modal.raw, 'no columns window')
    const boxes = ['barcode', 'category', 'price'].map((k) => env.modal.raw.querySelector('[data-act="ccol-' + k + '"]'))
    assert.ok(boxes.every(Boolean), 'three check boxes')
    const prices = env.q('.clist').querySelectorAll('.price')
    assert.ok(prices.length && prices.every((p) => !p.hidden))
    ;(boxes[2].on.change || []).forEach((f) => f({ target: { checked: false } }))
    assert.ok(prices.every((p) => p.hidden), 'the price stays in the rows')
    env.modal.raw.remove()
    env.ctx.go = () => env.draw('count')
    choose('csessions')
    assert.ok(env.q('.cs-list'), 'the sessions did not open')
  }
})

check('phone, Customers: History is an icon, Manage has its word, and Add says Add', () => {
  for (const lang of ['en', 'km']) {
    const env = custScreen(true, lang, 'dir')
    const acts = env.q('.cu-acts')
    assert.deepStrictEqual(actsIn(acts), ['cu-history', 'cu-manage', 'add-customer'])
    assert.strictEqual(env.act('cu-history').textContent, '')
    named(env.act('cu-history'), strings.history[lang])
    assert.strictEqual(env.act('cu-manage').textContent.trim(), strings.manage[lang])
    assert.ok(env.act('cu-manage').querySelector('svg'))
    const add = env.act('add-customer')
    assert.strictEqual(add.textContent.trim(), strings.add[lang])
    assert.ok(add.querySelector('svg'))
    assert.strictEqual(add.getAttribute('aria-label'), strings.add_customer[lang])
    const filter = env.act('cu-filter')
    assert.deepStrictEqual(filter.children.map((c) => c.tag), ['svg', 'span'])
    named(filter, strings.filters[lang])
    filter.click()
    env.q('.popm').querySelector('[data-act="cf-sort-asc"]').click()
    assert.strictEqual(filter.querySelector('.fbadge').textContent, '1')
    named(filter, strings.filters[lang] + ' (1)')
    window.BOSUI.closeMenu()
    const wide = custScreen(false, lang, 'dir')
    assert.strictEqual(wide.act('cu-history').textContent.trim(), strings.history[lang])
    assert.strictEqual(wide.act('cu-filter').textContent.trim(), strings.filters[lang] + '0')
    assert.strictEqual(wide.act('add-customer').textContent.trim(), strings.add_customer[lang])
  }
})

check('phone: Directory and Invoices are two equal halves', () => {
  assert.ok(/grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/.test(bodyOf('.cu-phone .sub-tabs2')))
  assert.ok(/display:\s*grid/.test(bodyOf('.cu-phone .sub-tabs2')))
  for (const phone of [true, false]) {
    const tabs = custScreen(phone, 'km', 'dir').q('.sub-tabs2').children
    assert.deepStrictEqual(tabs.map((b) => !!b.querySelector('svg')), [!phone, !phone])
  }
})

check('phone: every pager has Back and Next as named icons; the computer keeps the words', () => {
  for (const lang of ['en', 'km']) {
    for (const phone of [true, false]) {
      for (const screen of ['count', 'customers', 'till']) {
        const env = stage(phone, lang)
        env.S.customers.tab = 'dir'
        env.S.till.phoneTab = 'products'
        env.draw(screen)
        const pagers = env.host.querySelectorAll('.pager')
        assert.ok(pagers.length, screen)
        for (const p of pagers) {
          const buttons = p.querySelectorAll('button')
          for (const [b, word] of [[buttons[0], 'back'], [buttons[buttons.length - 1], 'next']]) {
            if (phone) {
              assert.strictEqual(b.textContent, '', screen + ' ' + word)
              named(b, strings[word][lang])
            } else assert.strictEqual(b.textContent, strings[word][lang], screen + ' ' + word)
          }
        }
      }
    }
  }
})

check('phone, Invoices: the customer picker is in the date line, the chosen name above the list', () => {
  const env = custScreen(true, 'en', 'inv')
  assert.ok(env.q('.iv-dates').querySelector('[data-act="iv-cust"]'), 'the picker is not beside the date')
  assert.strictEqual(env.q('.iv-bar').querySelector('[data-act="iv-cust"]'), null)
  env.act('iv-cust').click()
  env.q('.popm').querySelectorAll('[data-act^="iv-c-"]')[1].click()
  const first = env.q('.iv-body').children[0]
  assert.ok(first.classList.contains('iv-who') && first.textContent.length > 0, 'the name is not above the list')
  const wide = custScreen(false, 'en', 'inv')
  assert.ok(wide.q('.iv-bar').querySelector('[data-act="iv-cust"]') && wide.q('.iv-dates').querySelector('.iv-who'))
})

check('cart: the customer line is one line with named icon buttons', () => {
  assert.deepStrictEqual(naming('cust-head').filter((r) => /flex-wrap:\s*wrap|flex-basis:\s*100%/.test(r.body)).map((r) => r.sel), [])
  assert.strictEqual(strings.optional, undefined)
  assert.ok(/text-overflow:\s*ellipsis/.test(bodyOf('.cust-pick')) && /min-width:\s*0/.test(bodyOf('.cust-pick')))
  for (const lang of ['en', 'km']) {
    for (const phone of [true, false]) {
      const env = stage(phone, lang)
      env.draw('till')
      const head = () => env.q('.cust-head')
      const buttons = () => head().querySelectorAll('button')
      const text = () => head().children.filter((c) => c.tag !== 'button').map((c) => c.textContent).join('')
      assert.strictEqual(text(), strings.customer[lang])
      assert.deepStrictEqual(buttons().map((b) => b.dataset.act), ['cust-show', 'cust-new'])
      named(env.act('cust-new'), strings.add_new[lang].replace(/^\+ /, ''))
      env.S.till.customer = 'c1'
      env.screen.refresh()
      const who = data.customers.find((c) => c.id === 'c1').name
      assert.strictEqual(text(), who)
      assert.strictEqual(env.q('.cust-pick').getAttribute('title'), who)
      assert.deepStrictEqual(buttons().map((b) => b.dataset.act), ['cust-show', 'cust-edit', 'cust-new'])
      named(env.act('cust-edit'), strings.edit_customer[lang])
      for (const b of buttons()) assert.ok(b.textContent === '' && b.querySelector('svg') && ['ibtn', 'flat', 'sm'].every((c) => b.classList.contains(c)), b.dataset.act)
      named(env.act('cust-show'), strings.hide[lang])
      env.act('cust-show').click()
      env.screen.refresh()
      named(env.act('cust-show'), strings.show[lang])
      assert.strictEqual(env.q('.cust-form').hidden, true)
    }
  }
})

check('Count tabs have a short word for "Not checked"', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    env.doc.faceWidth = (el) => (el.textContent.startsWith(strings.not_checked[lang]) ? 300 : 80)
    env.width = 400
    env.draw('count')
    const texts = env.act('ctab-all').parentNode.children.map((b) => b.querySelector('.fold-t').textContent)
    env.doc.faceWidth = () => 80
    assert.ok(strings.not_checked_short, 'no short word')
    assert.strictEqual(texts[1], strings.not_checked_short[lang], lang)
  }
})

check('phone: the new icon buttons take a press of 40 px, and the rules made dead are gone', () => {
  // 36 px with a 1 px border needs 3 px on every side, 32 px needs 5.
  for (const [sels, inset] of [[['.c-phone .ctools2 .ibtn', '.cu-phone .cu-acts .ibtn', '.cu-phone .cu-bar .ibtn', '.cu-phone .iv-dates .ibtn'], '-3px'], [['.app-phone .cust-head .ibtn', '.cu-phone .sub-tabs2 button', '.app-phone .pager button'], '-5px']]) {
    for (const sel of sels) {
      assert.ok(/position:\s*relative/.test(bodyOf(sel)), sel)
      assert.ok(new RegExp('inset:\\s*' + inset).test(bodyOf(sel + '::after')), sel)
    }
  }
  assert.ok(/min-height:\s*40px/.test(bodyOf('.cols-win .popm-item')))
  for (const gone of ['.opt-note', '.cust-head > .grow', '.ctools2 .btn-line.sm']) assert.ok(!rules.some((r) => r.sel.includes(gone)), gone)
  assert.ok(!/flex-wrap/.test(bodyOf('.c-phone .ctools')))
})

check('phone: the guided plays still find their controls in the page', () => {
  const till = stage(true, 'en')
  till.draw('till')
  const count = stage(true, 'en')
  count.draw('count')
  const customers = custScreen(true, 'en', 'dir')
  for (const [env, act] of [[till, 'cust-search'], [customers, 'add-customer'], [count, 'submit']]) assert.ok(env.act(act), act)
  ;(till.act('cust-search').on.input || []).forEach((f) => f({ target: { value: 'sre' } }))
  assert.ok(till.act('cust-c1'), 'cust-c1')
})

// The two rows the layout check found with one choice. A full button is made 200 px wide here and a short one 80,
// so one full button fits a 300 px row and three short ones do. Real letter widths are measured in a browser.
const shortRow = (which, lang) => {
  const env = stage(true, lang)
  env.width = 2000
  if (which === 'rs-tab') {
    env.S.rsOpen = {}
    env.draw('receiptsettings')
  } else {
    env.draw('till')
    for (let i = 0; i < 3; i += 1) { env.act('order-add').click(); env.fit() }
  }
  const first = which === 'rs-tab' ? 'rs-tab-0' : 'order-1'
  const row = () => env.act(first).parentNode
  const box = () => row().parentNode
  const fit = (w) => {
    const b = box()
    b.w = w
    b.fit()
  }
  return { env, row, box, fit }
}
for (const which of ['rs-tab', 'orders']) {
  check(which + ': every choice has a short word, and a short one keeps its full name', () => {
    for (const lang of ['en', 'km']) {
      const { env, row, box, fit } = shortRow(which, lang)
      const n = Number(box().getAttribute('data-n'))
      assert.ok(n >= 4, 'choices: ' + n)
      const probe = box().querySelector('.fold-probe').children
      assert.strictEqual(probe.length, 2 * n, 'no short words')
      const full = probe.slice(0, n).map((c) => c.querySelector('.fold-t').textContent)
      const short = probe.slice(n).map((c) => c.querySelector('.fold-t').textContent)
      assert.deepStrictEqual(short, which === 'rs-tab' ? full : full.map((x, i) => String(i + 1)))
      env.doc.faceWidth = (el) => (which === 'rs-tab' ? (el.querySelector('svg') ? 200 : 80) : (el.textContent.startsWith(full[0].slice(0, 3)) ? 200 : 80))
      fit(2000)
      for (const b of row().children) {
        assert.strictEqual(b.getAttribute('aria-label'), null)
        assert.strictEqual(b.getAttribute('title'), null)
      }
      fit(300)
      assert.ok(box().classList.contains('is-short') && row().children.length >= 2, 'one choice only: ' + row().children.length)
      for (const b of row().children) {
        const i = Number(b.dataset.act.split('-').pop()) - (which === 'orders' ? 1 : 0)
        assert.strictEqual(b.querySelector('.fold-t').textContent, short[i])
        assert.strictEqual(b.getAttribute('aria-label'), full[i], b.dataset.act)
        assert.strictEqual(b.getAttribute('title'), full[i], b.dataset.act)
      }
      env.doc.faceWidth = () => 80
    }
  })
}

check('no string says optional or required, in either language', () => {
  const said = Object.keys(strings).filter((k) => /\b(optional|required|needed)\b/i.test(strings[k].en) || /ស្រេចចិត្ត|មិនបង្ខំ|តម្រូវ|ចាំបាច់/.test(strings[k].km))
  assert.deepStrictEqual(said, [])
})
check('customer window: a star marks the one needed field', () => {
  for (const lang of ['en', 'km']) {
    const env = stage(true, lang)
    window.BOSUI.customerDialog(env.ctx, null, () => {})
    const name = env.act('add-name')
    const stars = env.q('.form').querySelectorAll('.req')
    assert.strictEqual(stars.length, 1, 'stars: ' + stars.length)
    assert.ok(name.parentNode.contains(stars[0]))
    assert.strictEqual(stars[0].textContent, '*')
    assert.strictEqual(stars[0].getAttribute('aria-hidden'), 'true')
    assert.strictEqual(name.getAttribute('aria-required'), 'true')
    assert.strictEqual(env.q('.form').querySelectorAll('label').filter((l) => l.textContent.includes('*')).length, 1)
    env.S.till.cart = [{ pid: 'rose-serum', qty: 1 }]
    env.draw('till')
    assert.ok(env.q('.line-shop').querySelector('.req'), 'the shop of a line')
  }
  assert.ok(/(^|[;\s])color:\s*var\(--app-red\)/.test(bodyOf('.req')))
})
check('error messages have dark text on a soft red box', () => {
  for (const sel of ['.err', '.pay-err']) {
    const body = bodyOf(sel)
    assert.ok(/(^|[;\s])color:\s*var\(--app-ink\)/.test(body) && /background:\s*var\(--app-red-soft\)/.test(body), sel)
    assert.ok(!/(^|[;\s])color:\s*var\(--app-red\)/.test(body), sel)
  }
  assert.ok(/(^|[;\s])color:\s*var\(--app-ink\)/.test(bodyOf('.tn-short')) && !/var\(--app-red\)/.test(bodyOf('.tn-short')))
  assert.ok(/outline:\s*2px solid var\(--app-ring-bad\)/.test(bodyOf('.mbox.bad')))
})
const oneLine = () => {
  const env = stage(true, 'en')
  env.S.till.cart = [{ pid: 'rose-serum', qty: 1 }]
  return env
}
const fire = (el, type) => (el.on[type] || []).slice().forEach((f) => f({ target: el, preventDefault () {} }))
check('a riel amount that is not whole 100s marks its box and names the message', () => {
  const env = oneLine()
  env.S.till.pays = [{ method: 'cash', usd: '', khr: '14720' }]
  env.draw('till')
  // The row names its boxes through dataset, which the small DOM does not keep: method, dollars, riel.
  const khr = env.q('.pay-line').querySelectorAll('input')[2]
  assert.strictEqual(khr.getAttribute('aria-invalid'), 'true')
  const msg = env.q('.pay-err')
  assert.strictEqual(msg.hidden, false)
  assert.ok(msg.getAttribute('id') && khr.getAttribute('aria-describedby') === msg.getAttribute('id'))
  khr.value = '14700'
  fire(khr, 'input')
  env.screen.refresh()
  assert.strictEqual(khr.getAttribute('aria-invalid'), null)
  assert.strictEqual(khr.getAttribute('aria-describedby'), null)
})
check('a price that is not a number stays in its box, marked, until it is typed again', () => {
  for (const act of ['price-rose-serum', 'riel-rose-serum']) {
    const env = oneLine()
    env.draw('till')
    const said = []
    env.ctx.toast = (k) => said.push(k)
    const input = env.act(act)
    const sum = () => env.q('.line-sum').textContent
    const before = sum()
    input.value = 'abc'
    fire(input, 'blur')
    env.screen.refresh()
    assert.strictEqual(input.value, 'abc', 'the typed text is gone')
    assert.ok(input.parentNode.classList.contains('bad'))
    assert.strictEqual(input.getAttribute('aria-invalid'), 'true')
    const msg = env.q('.price-err')
    assert.strictEqual(msg.hidden, false)
    assert.strictEqual(msg.textContent, strings.price_wrong.en)
    assert.strictEqual(input.getAttribute('aria-describedby'), msg.getAttribute('id'))
    assert.strictEqual(sum(), before)
    assert.strictEqual(env.S.till.cart[0].price, undefined)
    assert.deepStrictEqual(said, [])
    input.value = '4'
    fire(input, 'input')
    assert.ok(!input.parentNode.classList.contains('bad') && msg.hidden)
    assert.strictEqual(input.getAttribute('aria-invalid'), null)
    assert.strictEqual(input.getAttribute('aria-describedby'), null)
  }
})
const siteCss = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '')
const siteRules = [...siteCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }))
const radiusOf = (list, sel) => list.filter((r) => r.sel.split(',').some((s) => s.trim() === sel)).map((r) => (r.body.match(/border-radius:\s*([^;]+)/) || [])[1]).filter(Boolean).map((v) => v.trim())
check('chips are rectangles; avatars, switches, marks and number bubbles stay round', () => {
  for (const sel of ['.app .pill', '.tag-wait', '.chip', '.dv-chip', '.hist-tag', '.sh-pill', '.st-pill']) assert.deepStrictEqual(radiusOf(rules, sel), ['var(--app-r-chip)'], sel)
  for (const sel of ['.pill', '.pill-tag', '.tag', '.cell-tag']) assert.deepStrictEqual(radiusOf(siteRules, sel), ['var(--r-chip)'], sel)
  for (const sel of ['.order-chip', '.order-add', '.popm-opt']) assert.deepStrictEqual(radiusOf(rules, sel), ['var(--app-r)'], sel)
  for (const sel of ['.avatar', '.sw-track', '.sw-lite', '.hmark', '.stbtn', '.badge', '.fbadge', '.order-strip .n', '.rm', '.sh-x', '.frame-bar i']) assert.deepStrictEqual(radiusOf(rules, sel), ['var(--app-r-pill)'], sel)
  assert.ok(/--app-r-chip:\s*4px/.test(css) && /--r-chip:\s*4px/.test(siteCss))
})
check('the short error texts have at most 24 letters', () => {
  for (const k of ['disc_line_big', 'disc_too_big', 'riel_cash_error', 'price_wrong']) assert.ok(strings[k] && strings[k].en.length <= 24, k + ' ' + (strings[k] && strings[k].en.length))
})
check('round 5 leaves no dead key or rule, and the order close button takes a press of 32 px', () => {
  for (const k of ['sale_discount_exceeds_price', 'money_precision_unavailable']) assert.strictEqual(strings[k], undefined, k)
  assert.ok(!rules.some((r) => r.sel.includes('.form .err')))
  assert.ok(!/cursor/.test(bodyOf('.line-shop')))
  assert.ok(/position:\s*relative/.test(bodyOf('.otab-x')) && /inset:\s*-6px/.test(bodyOf('.otab-x::after')) && /content:\s*""/.test(bodyOf('.otab-x::after')))
})

check('column names are 13 px or more', () => {
  const sizesIn = (body) => [...body.matchAll(/(?:font-size:\s*|(?:^|;)\s*font:[^;]*?)([0-9.]+)px/g)].map((m) => Number(m[1]))
  assert.deepStrictEqual(sizesIn('font-size: 13px; font: 600 10px/1 var(--font)'), [13, 10], 'the shorthand is not read')
  for (const sel of ['.rt thead th', '.chead', '.cu-table thead th']) {
    const sizes = sizesIn(bodyOf(sel))
    assert.ok(sizes.length && sizes[sizes.length - 1] >= 13, sel + ' ' + sizes.join(','))
  }
})
// A class is used only where it is set as one: a class value, a class list call, a class="..." in a page or
// in a piece of markup, or the class argument of one of the helpers below. Comments are read over.
const jsTokens = (src) => {
  const out = []
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|([A-Za-z_$][\w$]*|\d[\w.]*)|(===|!==|==|!=|=>|<=|>=|&&|\|\||[^\s])|(\s+)/g
  let nl = false
  let m
  while ((m = re.exec(src))) {
    const [, note, str, word, punct, space] = m
    if (note || space) { nl = nl || /\n/.test(note || space); continue }
    const last = out[out.length - 1]
    // A slash after an operator or an opening bracket starts a pattern, whose quotes are not strings.
    if (punct === '/' && (!last || (last.t === 'p' && !/^[)\]}]$/.test(last.v)) || last.v === 'return')) {
      const lit = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/y
      lit.lastIndex = m.index
      if (lit.exec(src)) { re.lastIndex = lit.lastIndex; out.push({ t: 'r', v: '', nl }); nl = false; continue }
    }
    out.push(str ? { t: 's', v: str.slice(1, -1), nl } : { t: word ? 'w' : 'p', v: word || punct, nl })
    nl = false
  }
  return out
}
// The argument that is a class, counted from 0.
const CLASS_ARG = { popover: 2, ic: 1, seg: 3, row: 2, field: 2, detail: 2, tool: 4, cards: 4, line: 0 }
const classWords = (f, text) => {
  const words = new Set()
  const add = (s) => s.split(/[^\w-]+/).forEach((w) => { if (w) words.add(w) })
  for (const m of text.matchAll(f.endsWith('.js') ? /(?:'|`)[^'`\n]*?class="([^"]*)"/g : /class="([^"]*)"/g)) add(m[1])
  if (!f.endsWith('.js')) return words
  const t = jsTokens(text)
  const is = (i, v) => t[i] && t[i].t !== 's' && t[i].v === v
  // The strings of the expression that starts at i, up to its comma or closing bracket. Compared strings are not classes.
  const read = (i) => {
    let depth = 0
    for (; t[i]; i += 1) {
      const x = t[i]
      if (x.t === 'p' && /^[([{]$/.test(x.v)) depth += 1
      else if (x.t === 'p' && /^[)\]}]$/.test(x.v)) { if (!depth) return i; depth -= 1 } else if (!depth && (is(i, ',') || is(i, ';'))) return i
      else if (x.t === 's' && !['===', '!=='].some((op) => is(i - 1, op) || is(i + 1, op))) add(x.v)
      if (!depth && t[i + 1] && t[i + 1].nl && x.t !== 'p' && t[i + 1].t !== 'p') return i + 1
    }
    return i
  }
  const args = (i, take) => {
    for (let n = 0; t[i]; n += 1) {
      let end = i
      let depth = 0
      while (t[end] && (depth || !(is(end, ',') || is(end, ')')))) {
        if (t[end].t === 'p' && /^[([{]$/.test(t[end].v)) depth += 1
        if (t[end].t === 'p' && /^[)\]}]$/.test(t[end].v)) depth -= 1
        end += 1
      }
      if (take(n)) read(i)
      if (!is(end, ',')) return
      i = end + 1
    }
  }
  t.forEach((x, i) => {
    if (x.t !== 'w') return
    if (/^(class|cls|btn)$/.test(x.v) && is(i + 1, ':')) read(i + 2)
    else if (x.v === 'className' && is(i + 1, '=')) read(i + 2)
    else if (x.v === 'classList' && /^(add|remove|toggle)$/.test(t[i + 2].v)) args(i + 4, (n) => n === 0 || t[i + 2].v !== 'toggle')
    else if (x.v === 'setAttribute' && t[i + 2] && t[i + 2].v === 'class') read(i + 4)
    else if (x.v in CLASS_ARG && (x.v !== 'line' || f === 'demo-ui.js') && is(i + 1, '(')) args(i + 2, (n) => n === CLASS_ARG[x.v])
  })
  return words
}
const usedWords = () => {
  const words = new Set()
  for (const f of fs.readdirSync(SITE).filter((n) => /^demo.*\.js$|^site\.js$|\.html$/.test(n))) classWords(f, read(f)).forEach((w) => words.add(w))
  return words
}
check('a class counts as used only where it is set as a class', () => {
  const words = classWords('demo-x.js', "// the 'old-card' look\n/* an 'older-card' */\nconst p = { method: 'cash' }\nif (p.method === 'card') x()\nh('p', { class: 'one-a ' + (p.kind === 'khqr' ? 'two-b' : '') })\nn.classList.add('three-c')\n")
  assert.deepStrictEqual([...words].filter(Boolean).sort(), ['one-a', 'three-c', 'two-b'])
  // Two helpers are named line: in demo-ui.js the first argument is a class, in the report it names an amount.
  assert.ok(classWords('demo-ui.js', "line('r-l9', a)\n").has('r-l9'))
  assert.ok(!classWords('demo-manage.js', "line('refunds', r.refunds)\n").has('refunds'))
})
check('no class in demo.css is unused', () => {
  // Set from something the scan cannot read: two parts ('rs-' + tone, 'tone-' + tone, 'rp-' + rule), a
  // variable ('hist-tag ' + kind, where kind is "redo"), and a fallback (const btn = o.btn || 'fold-b').
  const built = ['rs-blue', 'rs-orange', 'rs-amber', 'tone-return', 'rp-sep', 'redo', 'fold-b']
  const words = usedWords()
  const classes = new Set()
  for (const r of rules) for (const m of r.sel.replace(/"[^"]*"/g, '').matchAll(/\.([A-Za-z_][\w-]*)/g)) classes.add(m[1])
  const unused = [...classes].filter((c) => !words.has(c) && !built.includes(c)).sort()
  assert.deepStrictEqual(unused, [], 'unused: ' + unused.join(' '))
  // "pts" is also the word after a number of points; no element has it as a class.
  assert.ok(!classes.has('pts'))
})
check('no rule is wholly written over by the same selector later, and none says a thing twice', () => {
  const stack = ['']
  const seen = new Map()
  const all = []
  const lost = []
  for (const m of css.matchAll(/([^{};]*)\{([^{}]*)\}|([^{};]+)\{|\}/g)) {
    if (m[3] !== undefined) stack.push(m[3].trim())
    else if (m[1] === undefined) stack.pop()
    else {
      const sel = m[1].trim()
      // Two values of one property inside one rule are a fallback; the same value twice is not.
      const lines = m[2].split(';').map((d) => d.replace(/\s+/g, ' ').trim()).filter((d) => d.includes(':'))
      if (new Set(lines).size !== lines.length) lost.push(sel + ' (twice)')
      const rule = { sel, props: new Map(lines.map((d) => [d.slice(0, d.indexOf(':')).trim(), d])), over: new Set() }
      all.push(rule)
      for (const p of rule.props.keys()) {
        const key = stack.join('>') + '|' + sel + '|' + p
        const old = seen.get(key)
        if (old && !/!important/.test(old.props.get(p))) old.over.add(p)
        seen.set(key, rule)
      }
    }
  }
  for (const r of all) if (r.props.size && r.over.size === r.props.size) lost.push(r.sel)
  assert.deepStrictEqual(lost, [], 'written over: ' + lost.join(' | '))
})
check('Purchases window: the date line leaves the times out on the phone, as the other date lines do', () => {
  for (const phone of [true, false]) {
    const env = stage(phone, 'en')
    env.S.customers.tab = 'dir'
    env.draw('customers')
    env.act('cu-c1').click()
    env.act('cd-purchases').click()
    const line = env.modal.raw.querySelector('.daterange').textContent
    assert.strictEqual(/00:00/.test(line) || /23:59/.test(line), !phone, line)
    assert.ok(line.includes('\u2192'), line)
  }
})

check('chart days: a phone names every second bar when there are six or more, a computer every one', () => {
  for (const phone of [true, false]) {
    const env = stage(phone, 'en')
    env.S.dash.range = 'week'
    env.draw('dashboard')
    const labels = env.host.querySelectorAll('.cbar').map((c) => c.querySelector('b').textContent !== '')
    assert.strictEqual(labels.length, 7)
    assert.deepStrictEqual(labels, labels.map((x, i) => !phone || i % 2 === 0))
  }
})

check('no icon drawing and no receipt string is left without a user', () => {
  const ui = read('demo-ui.js')
  const block = ui.slice(ui.indexOf('const PATHS = {'), ui.indexOf('\n  }', ui.indexOf('const PATHS = {')))
  const names = [...block.matchAll(/^\s+'?([\w-]+)'?:/gm)].map((m) => m[1])
  assert.ok(names.length > 20)
  const scripts = fs.readdirSync(SITE).filter((f) => /^demo.*\.js$/.test(f)).map(read).join('\n').replace(block, '')
  const lost = names.filter((n) => !new RegExp('[\'"]' + n + '[\'"]').test(scripts))
  assert.deepStrictEqual(lost, [], 'icons never named: ' + lost.join(' '))
  for (const k of ['rc_default_footer_placeholder', 'rc_receipt_image_short']) assert.strictEqual(strings[k], undefined, k)
})

// Two orders hold the same product at two prices; the cart keeps one drawn row for both.
const twoOrders = () => {
  const env = oneLine()
  env.draw('till')
  env.act('order-add').click()
  env.fit()
  env.S.till.cart.push({ pid: 'rose-serum', qty: 1, price: 400 })
  env.ctx.changed()
  const go = (n) => { env.act('order-' + n).click(); env.fit() }
  const look = () => {
    const usd = env.act('price-rose-serum')
    const khr = env.act('riel-rose-serum')
    return [usd.value, khr.value, usd.parentNode.classList.contains('bad'), khr.parentNode.classList.contains('bad'), usd.getAttribute('aria-invalid'), env.q('.price-err').hidden, env.S.till.cart[0].price]
  }
  return { env, go, look }
}
check('a wrong price typed in one order stays out of another order with the same product', () => {
  const { env, go, look } = twoOrders()
  go(1)
  env.act('price-rose-serum').value = 'abc'
  fire(env.act('price-rose-serum'), 'blur')
  go(2)
  assert.deepStrictEqual(look(), ['4.00', '16000', false, false, null, true, 400])
  fire(env.act('riel-rose-serum'), 'blur')
  assert.deepStrictEqual(look(), ['4.00', '16000', false, false, null, true, 400], 'after the riel box')
  go(1)
  assert.deepStrictEqual(look(), ['12.50', '50000', false, false, null, true, undefined], 'back in order 1')
})
check('a wrong riel price typed in one order stays out of another order with the same product', () => {
  const { env, go, look } = twoOrders()
  go(1)
  env.act('riel-rose-serum').value = 'abc'
  fire(env.act('riel-rose-serum'), 'blur')
  go(2)
  assert.deepStrictEqual(look(), ['4.00', '16000', false, false, null, true, 400])
  go(1)
  assert.deepStrictEqual(look(), ['12.50', '50000', false, false, null, true, undefined], 'back in order 1')
})
check('leaving a price box nobody changed keeps the wrong text of the other box', () => {
  for (const [bad, other] of [['price-rose-serum', 'riel-rose-serum'], ['riel-rose-serum', 'price-rose-serum']]) {
    const env = oneLine()
    env.draw('till')
    env.act(bad).value = 'abc'
    fire(env.act(bad), 'blur')
    fire(env.act(other), 'blur')
    assert.strictEqual(env.act(bad).value, 'abc', bad)
    assert.strictEqual(env.act(bad).getAttribute('aria-invalid'), 'true', bad)
    assert.strictEqual(env.q('.price-err').hidden, false, bad)
    assert.strictEqual(env.S.till.cart[0].price, undefined)
  }
})
check('the two discount messages are tied to their boxes', () => {
  const env = oneLine()
  env.S.till.cart[0].ld = { type: 'usd', value: '20' }
  env.S.till.discount = { type: 'usd', value: '' }
  env.draw('till')
  const total = env.act('disc-input')
  total.value = '500'
  fire(total, 'input')
  env.ctx.changed()
  const msgs = env.host.querySelectorAll('.disc-err')
  assert.strictEqual(msgs.length, 2)
  for (const [box, text] of [[env.act('ldisc-rose-serum'), strings.disc_line_big.en], [total, strings.disc_too_big.en]]) {
    const msg = msgs.find((m) => m.textContent === text)
    assert.ok(msg.getAttribute('id') && box.getAttribute('aria-describedby') === msg.getAttribute('id'), text)
    assert.strictEqual(msg.hidden, false)
  }
  total.value = ''
  fire(total, 'input')
  env.S.till.cart[0].ld = null
  env.ctx.changed()
  assert.strictEqual(total.getAttribute('aria-describedby'), null)
  assert.strictEqual(env.act('ldisc-rose-serum').getAttribute('aria-describedby'), null)
})
check('two tills in one page use no id twice', () => {
  // A page that has drawn no till yet: the first till takes no number, as on the home page.
  delete require.cache[require.resolve(path.join(SITE, 'demo-sell.js'))]
  const env = oneLine()
  env.S.till.pays = [{ method: 'cash', usd: '', khr: '14720' }, { method: 'cash', usd: '', khr: '14720' }]
  env.draw('till')
  for (let i = 0; i < 2; i += 1) {
    const more = env.doc.createElement('div')
    env.doc.body.append(more)
    window.BOSScreens.till(env.ctx, more)
  }
  const ids = env.doc.body.querySelectorAll('div, p, datalist, ul, li, span, h2, h3, section, input').map((e) => e.getAttribute('id')).filter(Boolean)
  assert.strictEqual(ids.filter((i) => /^pay-err/.test(i)).length, 6, ids.join(' '))
  assert.ok(ids.filter((i) => /^price-err/.test(i)).length >= 3, ids.join(' '))
  assert.deepStrictEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [])
})
check('a price under a fixed line discount is refused and the old price stays', () => {
  const env = oneLine()
  env.S.till.cart[0].ld = { type: 'usd', value: '5' }
  env.draw('till')
  const said = []
  env.ctx.toast = (k) => said.push(k)
  env.act('price-rose-serum').value = '4'
  fire(env.act('price-rose-serum'), 'blur')
  assert.deepStrictEqual(said, ['disc_line_big'])
  assert.strictEqual(env.S.till.cart[0].price, undefined)
  assert.strictEqual(env.act('price-rose-serum').value, '12.50')
})
check('icon buttons without words have a tooltip equal to their name', () => {
  for (const phone of [true, false]) {
    for (const [screen, acts] of [['till', ['scan', 'filter', 'order-add']], ['reports', ['rfilter', 'rmore']], ['receipts', ['rc-back', 'rc-print', 'rc-img']], ['count', ['cfilter', 'cscan']]]) {
      const env = stage(phone, 'en')
      env.S.reports = { range: 'today', view: 'overview' }
      env.draw(screen)
      for (const act of acts) {
        const b = env.act(act)
        assert.ok(b.getAttribute('aria-label') && b.getAttribute('title') === b.getAttribute('aria-label'), act + ' ' + (phone ? 'phone' : 'computer') + ': ' + b.getAttribute('title'))
      }
    }
    // The till with a line in the cart and two payments, and a report with its notes.
    const env = stage(phone, 'en')
    env.S.till.cart = [{ pid: 'rose-serum', qty: 1 }]
    env.S.till.pays = [{ method: 'cash', usd: '', khr: '' }, { method: 'cash', usd: '', khr: '' }]
    env.draw('till')
    const icons = ['.rm', '.pay-x', '[data-act="stock-effect"]'].flatMap((s) => env.host.querySelectorAll(s))
    env.S.reports = { range: 'today', view: 'overview' }
    env.draw('reports')
    const notes = env.host.querySelectorAll('.rinfo')
    assert.strictEqual(icons.length, 4)
    assert.ok(notes.length >= 5, 'report notes: ' + notes.length)
    for (const b of icons.concat(notes)) {
      assert.ok(b.getAttribute('aria-label') && b.getAttribute('title') === b.getAttribute('aria-label'), (b.getAttribute('aria-label') || b.className) + ' ' + (phone ? 'phone' : 'computer') + ': ' + b.getAttribute('title'))
    }
  }
})
check('the Count filter says in its name that a filter is on', () => {
  for (const phone of [true, false]) {
    const env = stage(phone, 'en')
    env.S.count.cat = 'x'
    env.draw('count')
    const b = env.act('cfilter')
    assert.strictEqual(b.getAttribute('aria-label'), strings.filters.en + ' (1)')
    assert.strictEqual(b.getAttribute('title'), strings.filters.en + ' (1)')
    b.click()
    env.act('ccat-all').click()
    assert.strictEqual(b.getAttribute('aria-label'), strings.filters.en)
    assert.strictEqual(b.getAttribute('title'), strings.filters.en)
  }
})

// Last: it looks at focus after the screen's own promise.
check('a Count tab chosen from the menu keeps keyboard focus', () => {
  const env = stage(false, 'en')
  env.ctx.go = () => { env.draw('count'); return Promise.resolve() }
  env.draw('count')
  env.width = 150
  env.fit()
  const fold = env.q('.top-tabs').querySelector('.fold')
  fold.querySelector('.fold-more').click()
  fold.querySelector('.fold-menu').querySelector('[data-act="top-count_sessions"]').click()
  return Promise.resolve().then(() => Promise.resolve()).then(() => assert.strictEqual(env.doc.activeElement.dataset && env.doc.activeElement.dataset.act, 'top-count_sessions'))
})

// The next checks draw new screens, and the screens read the newest document, so each waits for those before it.
const later = (name, fn) => check(name, () => Promise.all(pending.slice()).then(fn))
later('phone: Count sessions keep keyboard focus on the way in and on the way back', () => {
  const env = stage(true, 'en')
  env.ctx.go = () => { env.draw('count'); return Promise.resolve() }
  env.draw('count')
  const settled = () => Promise.resolve().then(() => Promise.resolve())
  const focused = () => env.doc.activeElement.dataset && env.doc.activeElement.dataset.act
  env.act('ctool-more').click()
  env.act('csessions').click()
  return settled().then(() => {
    assert.strictEqual(focused(), 'csessions')
    env.act('csessions').click()
    return settled()
  }).then(() => assert.strictEqual(focused(), 'ctool-more'))
})

// Every guided play is run against the screens: a press must find its control, in the row or behind "...".
const runPlays = async (phone) => {
  const src = read('demo.js')
  const from = src.indexOf('  const addProduct = ')
  const code = src.slice(from, src.indexOf('  const ensureStageVisible', from))
  assert.ok(from > 0 && /const PLAYS = \{/.test(code))
  // The sale status window is drawn by demo.js itself, not by a screen.
  assert.ok(src.includes("card('rec-completed'"))
  const missing = []
  const names = Object.keys(new Function(code + '\nreturn PLAYS')())
  assert.ok(names.length > 15)
  for (const name of names) {
    const env = stage(phone, 'en')
    const state = Object.assign(env.S, { device: phone ? 'phone' : 'desk', screen: null, rsOpen: {}, reports: { range: 'today', view: 'overview' } })
    const windows = []
    const open = (node) => { const box = env.doc.createElement('div'); box.append(node); windows.push(box); env.host.append(box) }
    const button = (act, run) => { const b = env.doc.createElement('button'); b.setAttribute('data-act', act); b.addEventListener('click', run); return b }
    env.ctx.modal = (s) => { env.modal = s; open(s.raw || s.body); for (const a of s.actions || []) windows[windows.length - 1].append(button(a.act, () => { env.ctx.closeModal(); if (a.run) a.run() })) }
    env.ctx.closeModal = () => { const box = windows.pop(); if (box) box.remove() }
    env.ctx.record = () => open(button('rec-completed', () => env.ctx.closeModal()))
    env.ctx.go = (area) => { state.screen = area; env.draw(area); return Promise.resolve() }
    const get = (act) => env.doc.body.querySelector('[data-act="' + act + '"]')
    const find = (sel) => {
      const act = sel.match(/^\[data-act=([\w-]+)\]$/)[1]
      if (!get(act)) {
        const fold = env.doc.body.querySelectorAll('.fold').find((f) => (f.getAttribute('data-fold') || '').split(' ').includes(act))
        if (fold) fold.querySelector('.fold-more').click()
      }
      const n = get(act)
      if (!n) throw new Error('nothing to press for ' + act)
      return n
    }
    const write = (n, text) => { n.value = text; fire(n, 'input') }
    const ops = {
      go: async (area) => { await env.ctx.go(area) },
      tap: async (sel) => { const n = find(sel); n.focus(); n.click() },
      type: async (sel, text) => { const n = find(sel); n.focus(); write(n, text) },
      clear: async (sel) => { write(find(sel), '') },
      tab: async (tab) => { if (phone && state.screen === 'till' && state.till.phoneTab !== tab) await ops.tap('[data-act=tab-' + tab + ']') },
      inCart: (pid) => state.till.cart.some((l) => l.pid === pid),
      counted: () => Object.keys(state.count.entries).length
    }
    const plays = new Function('ops', 'state', 'sleep', 'changed', 'let playUndo = null\n' + code + '\nreturn PLAYS')(ops, state, () => Promise.resolve(), () => env.ctx.changed())
    try {
      await plays[name]()
    } catch (e) {
      missing.push(name + ': ' + e.message)
    }
  }
  assert.deepStrictEqual(missing, [], (phone ? 'phone ' : 'computer ') + missing.join(' | '))
}
later('every control a guided play presses is on its screen', () => runPlays(true).then(() => runPlays(false)))

Promise.all(pending).then(() => {
  if (failed) {
    console.log(failed + ' fold check(s) failed')
    process.exit(1)
  }
  console.log('demo fold checks passed')
})
