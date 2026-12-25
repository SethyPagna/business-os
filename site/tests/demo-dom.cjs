'use strict'
// The small DOM and the real screens on it, shared by the demo tests.

const fs = require('node:fs')
const path = require('node:path')

const SITE = path.join(__dirname, '..')
const core = require(path.join(SITE, 'demo-core.js'))
const read = (f) => fs.readFileSync(path.join(SITE, f), 'utf8')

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

// The real screens on the small DOM.
const data = JSON.parse(read('demo-data.json'))
const strings = data.strings
const demoSrc = read('demo.js')
// Which screens come in which pack, as the loader has it.
const PACKS = new Function('return ' + demoSrc.match(/const PACKS = (\{.*\})/)[1])()
const initial = (name) => new Function('core', 'data', 'return ' + demoSrc.split('const ' + name + ' = ')[1].split(/\r?\n {2}(const|let|\/\/)/)[0])(core, data)
const stage = (phone, lang) => {
  const doc = global.document
  for (const f of ['demo-sell.js', 'demo-manage.js', 'demo-views.js', ...Object.keys(PACKS).map((k) => 'demo-' + k + '.js')]) require(path.join(SITE, f))
  const host = doc.createElement('div')
  doc.body.replaceChildren(host)
  doc.activeElement = doc.body
  // A visitor has a pack's words only after opening one of its screens, so a first-load screen gets none.
  let words = strings
  const T = (k, v) => {
    if (!words[k]) throw new Error('demo string ' + k)
    return words[k][lang].replace(/\{(\w+)\}/g, (m, n) => (v && n in v ? v[n] : m))
  }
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
  env.draw = (name) => {
    const pack = Object.keys(PACKS).find((k) => PACKS[k].includes(name))
    words = pack ? Object.assign({}, strings, JSON.parse(read('demo-' + pack + '.json')).strings) : strings
    host.replaceChildren()
    env.screen = window.BOSScreens[name](env.ctx, host)
    env.fit()
  }
  env.T = T
  env.ctx = { S, data, core, T, raw: T, phone, lang, today, stock: (id) => data.products.find((p) => p.id === id).stock, toast: () => {}, go: () => Promise.resolve(), changed: () => { env.screen.refresh(); env.fit() }, record: () => {}, modal: (s) => { env.modal = s; host.append(s.raw || s.body) }, closeModal: () => {}, fly: () => {}, customers: () => data.customers, customer: (id) => data.customers.find((c) => c.id === id), sales: () => sales, snap: () => ({}), logEdit: () => {}, stamp: () => '', addCustomer: (name, phone) => ({ name, phone }) }
  env.q = (s) => host.querySelector(s)
  env.act = (a) => env.q('[data-act="' + a + '"]')
  return env
}

module.exports = { SITE, core, read, fakeDom, stage, data, demoSrc, initial }
