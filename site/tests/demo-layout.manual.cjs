'use strict'
// Manual check, not part of the automatic tests: it needs Playwright with Chromium already installed.
// node site/tests/demo-layout.manual.cjs [widths] [languages] [views]   e.g. 320,375 en,km phone,computer
// PW_PKG may name a package.json whose node_modules holds playwright.
// Fails on sideways scroll (of the page or inside the demo), header tools outside the card, cut button text,
// unequal or wrapped buttons of one row, a wrapped number, a screen taller than a box that cannot scroll,
// or a console error. Every press is the real pointer at the control's centre; a hidden or covered control fails.
// It also fails on text cut in the rider, search and discount fields, a discount box under 44 px, a word broken on
// the receipt and a table wider than its box.
// A button with a press area around it is measured by its text, not by its scroll width.
// After the walk it opens one "..." menu in each row that folds and presses one item, then plays the guided plays
// that scroll first and checks that the ring sits on each control the play presses. After a play in Computer view
// it presses Phone view and checks that the screen did not grow past its box.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const SITE = path.join(__dirname, '..')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }
const widths = (process.argv[2] || '320,375,600,820,1024,1366,1920').split(',').map(Number)
const langs = (process.argv[3] || 'en,km').split(',')
const views = (process.argv[4] || 'phone,computer').split(',')

const serve = () => new Promise((resolve) => {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0])
    if (p.endsWith('/')) p += 'index.html'
    const f = path.resolve(SITE, '.' + p)
    if (!f.startsWith(SITE)) { res.writeHead(403); return res.end() }
    fs.readFile(f, (err, buf) => {
      if (err) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' })
      res.end(buf)
    })
  })
  srv.listen(0, '127.0.0.1', () => resolve(srv))
})

// Each state is a name and a list of actions: a data-act or selector to click, or [verb, value].
const STATES = [
  ['till', [['area', 'till'], ['phone', 'tab-products']]],
  ['till-filter', ['filter']],
  ['till-scan', [['esc'], 'scan']],
  ['till-shift', [['esc'], ['phone', 'tab-cart'], 'shift']],
  ['till-sheet', [['esc'], ['phone', 'tab-products'], 'tile-rose-serum']],
  ['till-cart', ['sheet-lot-open', 'sheet-lot', 'sheet-add', ['phone', 'tab-cart']]],
  ['till-fields', ['ld-pct-rose-serum', ['fill', 'ldisc-rose-serum', '12.5'], 'dv-switch', ['fill', 'dv-rider', 'Sample Rider A']]],
  ['till-fields-off', ['dv-switch', ['fill', 'ldisc-rose-serum', '']]],
  ['till-record', [['fill', 'disc-input', '1'], 'pay-exact-usd', 'complete']],
  ['receipt', ['rec-completed']],
  ['receipt-both', ['rc-both']],
  ['receipt-settings', [['esc'], 'acct-top', 'acct-receipt', 'rs-tab-0']],
  ['receipt-style', ['rs-tab-3']],
  ['count', [['esc'], ['area', 'count']]],
  ['count-review', [['fill', 'cnt-clay-mask', '498'], 'submit']],
  ['count-sessions', ['review-submit', ['computer', 'top-count_sessions'], ['phone', 'csessions']]],
  ['reports', [['esc'], ['area', 'reports']]],
  ['reports-receipts', [['view', 'receipts']]],
  ['reports-methods', [['view', 'methods']]],
  ['customers', [['area', 'customers']]],
  // A made-up customer with an email gives the Computer table its widest form (8 columns).
  ['customers-8col', ['add-customer', ['fill', 'add-name', 'Sample Person With A Longer Name'], ['fill', 'add-email', 'sample.person@example.test'], 'add-save']],
  ['customers-window', ['cu-c1']],
  ['customers-purchases', ['cd-purchases']],
  ['customers-invoices', [['esc'], 'cu-invoices']],
  ['invoices-customer', ['iv-cust', '.popm [data-act^="iv-c-c"]']],
  ['dashboard', [['nav', 'dashboard']]],
  ['products', [['nav', 'products']]],
  ['sales', [['nav', 'sales']]],
  ['backup', [['area', 'backup']]],
  ['backup-done', ['bk-create']],
  ['backup-doctor', ['bk-doctor', 'bk-run']],
  ['backup-drive', ['bk-drive', 'bk-connect', 'bk-sync']],
  ['backup-restore', ['bk-restore', 'bk-restore-go']],
  ['backup-overview', ['bk-overview']]
]

// Rows that fold, and how to reach each from a fresh page.
const FOLDS = [
  ['area', []],
  ['play', []],
  ['ctab', [['area', 'count']]],
  ['cs', [['area', 'count'], ['computer', 'top-count_sessions'], ['phone', 'csessions']]],
  // Optional third and fourth entries: the menu item to press, and the only view that has the row.
  ['orders', [['area', 'till'], ['phone', 'tab-cart'], 'order-add', 'order-add', 'order-add'], '[role="menuitemradio"]'],
  ['rc', [['area', 'receipts']], '[data-act="rc-km"]', 'phone'],
  // The Computer layout is 1000 wide at every stage width, so the section tabs may all fit.
  ['top', [['area', 'count']], null, 'computer'],
  ['range', [['area', 'reports']]],
  ['view', [['area', 'reports']]],
  ['rs-tab', ['acct-top', 'acct-receipt']],
  ['dash', [['nav', 'dashboard']]],
  ['iv-s', [['area', 'customers'], 'cu-invoices']],
  ['bk', [['area', 'backup']]]
]

// Guided plays whose list has to scroll first: the area and the play.
// ALL_PLAYS=1 checks every guided play in demo.js.
const RINGS = process.env.ALL_PLAYS === '1'
  ? [...fs.readFileSync(path.join(SITE, 'demo.js'), 'utf8').matchAll(/\{ id: '([a-z]+)', icon: '[a-z]+',(?: (?:pro|loy): true,| tag: '[a-z_]+',)? acts: \[([^\]]+)\]/g)]
      .flatMap((m) => m[2].split(',').map((s) => [m[1], s.replace(/['\s]/g, '')]))
  : [['till', 'find'], ['till', 'discount'], ['receipts', 'size'], ['count', 'match'], ['customers', 'open']]
if (process.env.ALL_PLAYS === '1') {
  // Counted a second way, so an area the pattern above cannot read does not drop its plays in silence.
  const plays = fs.readFileSync(path.join(SITE, 'demo.js'), 'utf8').split('const PLAYS = {')[1].split('const ensureStageVisible')[0].match(/^ {4}[a-z]+_[a-z]+: async/gm).length
  if (plays !== RINGS.length) throw new Error('ALL_PLAYS read ' + RINGS.length + ' plays, demo.js has ' + plays)
}

// A real pointer press at the centre. A script click would also "work" on a hidden or covered control.
// The control goes to the middle of each box of the demo that scrolls. From 1100 px the demo is pinned and the
// page stays still, because scrolling it changes the area; below that the page also brings the control to the
// middle of the window, where no sticky bar covers it.
const press = async (page, target, what) => {
  await target.waitFor({ state: 'visible' })
  await target.evaluate((n) => {
    const middle = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
    for (let a = n.parentElement; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a)
      const x = /(auto|scroll)/.test(cs.overflowX) && a.scrollWidth > a.clientWidth + 1
      const y = /(auto|scroll)/.test(cs.overflowY) && a.scrollHeight > a.clientHeight + 1
      if (!x && !y) continue
      const box = a.getBoundingClientRect()
      // The demo's screen is drawn scaled in Computer view.
      const k = box.width / a.offsetWidth || 1
      if (y) a.scrollTop += (middle(n.getBoundingClientRect()).y - middle(box).y) / k
      if (x) a.scrollLeft += (middle(n.getBoundingClientRect()).x - middle(box).x) / k
    }
    if (!window.matchMedia('(min-width: 1100px) and (min-height: 640px)').matches) {
      window.scrollBy({ top: middle(n.getBoundingClientRect()).y - window.innerHeight / 2, behavior: 'instant' })
    }
  })
  if (!(await target.isEnabled())) throw new Error('disabled: ' + what)
  let at = null
  for (let i = 0; i < 30 && !at; i += 1) {
    if (i) await page.waitForTimeout(100)
    at = await target.evaluate((n) => {
      const r = n.getBoundingClientRect()
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      const hit = document.elementFromPoint(x, y)
      return hit && (n === hit || n.contains(hit)) ? { x, y } : null
    })
  }
  if (!at) throw new Error('not visible or covered: ' + what)
  await page.mouse.click(at.x, at.y)
}

const click = async (page, sel) => {
  const isAct = /^[\w-]+$/.test(sel)
  const target = page.locator('.stage .screen ' + (isAct ? '[data-act="' + sel + '"]' : sel)).first()
  if (!(await target.count()) && isAct) {
    const more = page.locator('.stage .screen .fold[data-fold~="' + sel + '"] .fold-more').first()
    if (await more.count()) await press(page, more, 'the menu that holds ' + sel)
  }
  if (!(await target.count())) throw new Error('no control ' + sel)
  await press(page, target, sel)
  await page.waitForTimeout(150)
}

const openArea = async (page, id) => {
  await page.locator('#try').scrollIntoViewIfNeeded()
  // With motion on the page glides there; a press aimed while it moves lands beside the button.
  let y = -1
  for (let same = 0, i = 0; same < 4 && i < 75; i += 1) {
    const now = await page.evaluate(() => window.scrollY)
    same = now === y ? same + 1 : 0
    y = now
    await page.waitForTimeout(40)
  }
  const shown = page.locator('[data-area="' + id + '"]:visible').first()
  if (!(await shown.count())) await press(page, page.locator('.area-tabs .fold-more'), 'the area menu')
  await press(page, shown, 'area ' + id)
  // An area may download on first opening; without this the old screen could be measured under its name.
  await page.waitForFunction((a) => { const p = document.querySelector('.stage [data-play]'); return p && p.dataset.play.startsWith(a + '_') }, id)
}

const act = async (page, dev, a) => {
  if (typeof a === 'string') return click(page, a)
  const [verb, x, y] = a
  if (verb === 'phone') return dev === 'phone' ? click(page, x) : null
  if (verb === 'computer') return dev === 'computer' ? click(page, x) : null
  if (verb === 'esc') await page.keyboard.press('Escape')
  if (verb === 'area') await openArea(page, x)
  if (verb === 'nav') { if (dev === 'phone') await click(page, 'ph-pages'); await click(page, '.side-item[data-go="' + x + '"]') }
  if (verb === 'fill') await page.evaluate(([id, v]) => { const i = document.querySelector('.stage .screen [data-act="' + id + '"]'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })) }, [x, y])
  if (verb === 'view') await click(page, 'view-' + x)
  await page.waitForTimeout(250)
  return null
}

const problems = () => {
  const out = []
  const name = (e) => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '')
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) out.push('the page scrolls sideways')
  const head = document.querySelector('.stage-head')
  for (const e of head.querySelectorAll('.stage-tools button')) if (e.getBoundingClientRect().right > head.getBoundingClientRect().right + 1) out.push('header tool outside the card: ' + name(e))
  const sideways = (e) => /(auto|scroll)/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1
  // A wide table is one fault: its line also names the box that scrolls because of it.
  const told = new Set()
  for (const t of document.querySelectorAll('.stage .screen table')) {
    const box = t.parentElement
    if (!t.offsetParent || t.offsetWidth <= box.clientWidth + 1) continue
    let e = box
    while (e && !e.classList.contains('screen') && !sideways(e)) e = e.parentElement
    const scroller = e && sideways(e) ? e : null
    if (scroller) told.add(scroller)
    out.push('table wider than its box: ' + name(t) + ' (' + (t.rows[0] ? t.rows[0].cells.length : 0) + ' columns, ' + t.offsetWidth + ' in ' + box.clientWidth + ' px)' + (scroller ? ', scrolls sideways: ' + name(scroller) : ''))
  }
  // The Computer frame (.dev-box) pans on purpose under 600 px of room.
  for (const e of document.querySelectorAll('.stage .screen *, .stage-acts, .area-tabs')) {
    if (told.has(e)) continue
    if (!sideways(e)) continue
    const table = e.querySelector('table')
    out.push('scrolls sideways: ' + name(e) + (table ? ' holding ' + name(table) : '') + ' (' + e.scrollWidth + ' in ' + e.clientWidth + ' px)')
  }
  for (const i of document.querySelectorAll('.stage .screen [data-act^="ldisc-"], .stage .screen [data-act="dv-rider"], .stage .screen [data-act="cu-search"]')) {
    if (!i.offsetParent) continue
    const cs = getComputedStyle(i)
    const g = document.createElement('canvas').getContext('2d')
    const text = i.value || i.placeholder
    // The placeholder is drawn at 12 px.
    g.font = cs.fontWeight + ' ' + (i.value ? cs.fontSize : '12px') + ' ' + cs.fontFamily
    const room = i.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
    const needs = Math.ceil(g.measureText(text).width)
    if (needs > room + 1) out.push('text is cut in the field: ' + i.dataset.act + ' "' + text + '" needs ' + needs + ' of ' + Math.floor(room) + ' px')
  }
  for (const b of document.querySelectorAll('.stage .screen .line-disc .mbox')) {
    if (b.offsetParent && b.offsetWidth < 44) out.push('discount number box under 44 px: ' + b.offsetWidth + ' px')
  }
  for (const paper of document.querySelectorAll('.stage .screen .rp-paper')) {
    const walker = document.createTreeWalker(paper, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement.closest('.rp-eq, .rp-rule')) continue
      for (const m of n.textContent.matchAll(/\S+/g)) {
        const range = document.createRange()
        range.setStart(n, m.index)
        range.setEnd(n, m.index + m[0].length)
        if (new Set([...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.top))).size > 1) out.push('word broken on the receipt: ' + m[0])
      }
    }
  }
  for (const e of document.querySelectorAll('.stage .screen .app-main, .stage .screen .ph-body, .stage .screen .dash, .stage .screen .prod, .stage .screen .sl, .stage .screen .cnt-screen, .stage .screen .cu-inv')) {
    if (e.offsetParent && e.scrollHeight > e.clientHeight + 1 && !/(auto|scroll)/.test(getComputedStyle(e).overflowY)) out.push('taller than its box, which cannot scroll: ' + name(e))
  }
  for (const set of document.querySelectorAll('.fold-row, .rs-two')) {
    const boxes = [...set.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width)
    const differs = (k) => boxes.some((r) => Math.abs(r[k] - boxes[0][k]) > 1)
    const label = (set.getAttribute('aria-label') || name(set))
    if (differs('width') || differs('height')) out.push('unequal buttons: ' + label)
    if (differs('top')) out.push('row on a second line: ' + label)
  }
  // No text under 12 px and no column name under 13 px. The drawn receipt has its own sizes.
  for (const e of document.querySelectorAll('.stage .screen *')) {
    if (e.closest('.rp-paper') || !e.getClientRects().length) continue
    const head = e.matches('th, .chead span')
    if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && !head) continue
    const size = parseFloat(getComputedStyle(e).fontSize)
    if (size < (head ? 13 : 12) && e.textContent.trim()) out.push((head ? 'column name under 13 px: ' : 'text under 12 px: ') + name(e) + ' ' + size)
  }
  // From 360 px a row with several choices must show more than one. At 320 it may not fit.
  if (window.innerWidth >= 360) {
    for (const f of document.querySelectorAll('.stage .screen .fold[data-n]')) {
      const set = f.querySelector('.fold-row')
      if (f.offsetParent && Number(f.dataset.n) > 1 && set.querySelectorAll('button').length === 1) out.push('one choice only: ' + set.getAttribute('aria-label'))
    }
  }
  for (const e of document.querySelectorAll('.stage .screen button, .stage .screen strong, .stage .screen .mono, .stage-acts button, .area-tabs button')) {
    // Nothing to cut without text.
    if (!e.offsetParent || !e.clientWidth || !e.textContent.trim()) continue
    // A press area sticks out of its button on purpose and counts in the scroll width, so measure the text.
    const after = getComputedStyle(e, '::after')
    let cut = e.scrollWidth > e.clientWidth + 1
    if (after.content !== 'none' && after.position === 'absolute') {
      const box = e.getBoundingClientRect()
      const texts = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
      cut = false
      for (let n = texts.nextNode(); n; n = texts.nextNode()) {
        const range = document.createRange()
        range.selectNodeContents(n)
        if ([...range.getClientRects()].some((r) => r.width > 1 && (r.left < box.left - 1 || r.right > box.right + 1))) cut = true
      }
    }
    if (cut && getComputedStyle(e).textOverflow !== 'ellipsis') out.push('cut text: ' + name(e) + ' ' + e.textContent.slice(0, 30))
    if (!/^[\d\s\-/:.$]+$/.test(e.textContent.trim())) continue
    const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(n)
      if (n.textContent.trim() && new Set([...range.getClientRects()].filter((r) => r.width > 1).map((r) => Math.round(r.top))).size > 1) out.push('wrapped number: ' + e.textContent.trim())
    }
  }
  return out
}

// Not a problem, but to be seen: text in a card list that ends in "...".
const cutTexts = () => [...document.querySelectorAll('.stage .screen .rlist *')]
  .filter((e) => e.offsetParent && getComputedStyle(e).textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth + 1)
  .map((e) => e.textContent)

// With motion on, as a visitor has it: at each press the play makes, the ring's centre must be on the control's,
// and at each press or typed step the ring must be in the part of the sideways frame that is in sight.
const rings = async (browser, url, w, lang, dev, add) => {
  for (const [area, play] of RINGS) {
    const where = w + ' ' + lang + ' ' + dev + ' play ' + area + '_' + play
    const ctx = await browser.newContext({ viewport: { width: w, height: w < 600 ? 760 : 900 }, reducedMotion: 'no-preference' })
    try {
      await ctx.addInitScript(([l, d]) => {
        try { localStorage.setItem('bos-site-lang', l); sessionStorage.setItem('bos-demo-device', d) } catch (e) { /* none */ }
        window.ringLog = []
        window.ringOut = []
        window.ringNone = []
        window.ringTyped = false
        for (const type of ['click', 'input', 'change']) {
          document.addEventListener(type, (e) => {
            const t = !e.isTrusted && e.target.closest && e.target.closest('.stage .screen button, .stage .screen input, .stage .screen select')
            if (!t) return
            const ring = document.querySelector('.stage .ring.on')
            if (!ring) { window.ringNone.push(t.dataset.act); return }
            if (type !== 'click') window.ringTyped = true
            const b = ring.getBoundingClientRect()
            const frame = document.querySelector('.stage .dev-box')
            if (frame && frame.clientWidth && frame.scrollWidth > frame.clientWidth + 1) {
              const f = frame.getBoundingClientRect()
              // A ring wider than the frame only has to have its middle in sight.
              const mid = b.left + b.width / 2
              const inside = b.width > f.width ? mid >= f.left && mid <= f.right : b.left >= f.left - 1 && b.right <= f.right + 1
              // While there is more to the right, the last 34 px of the frame are under a fade.
              const wrap = frame.closest('.dev-wrap')
              const a = t.getBoundingClientRect()
              const faded = wrap && wrap.dataset.more === '1' && a.left + a.width / 2 > f.right - 34
              if (!inside || faded) window.ringOut.push(t.dataset.act)
            }
            if (type !== 'click' || t.tagName !== 'BUTTON') return
            const a = t.getBoundingClientRect()
            window.ringLog.push({ act: t.dataset.act, dx: Math.round(b.left + b.width / 2 - a.left - a.width / 2), dy: Math.round(b.top + b.height / 2 - a.top - a.height / 2) })
          }, true)
        }
      }, [lang, dev])
      const page = await ctx.newPage()
      page.setDefaultTimeout(5000)
      await page.goto(url)
      await page.waitForSelector('.stage .app')
      const devBtn = page.locator('[data-act="dev-' + dev + '"]')
      if (await devBtn.getAttribute('aria-pressed') !== 'true') await press(page, devBtn, 'view ' + dev)
      await openArea(page, area)
      await page.waitForTimeout(400)
      const button = page.locator('.stage [data-play="' + area + '_' + play + '"]')
      if (!(await button.count())) await press(page, page.locator('.stage-acts .fold-more'), 'the play menu')
      await press(page, button.first(), 'play ' + play)
      await page.waitForTimeout(500)
      await page.waitForFunction(() => !document.querySelector('.stage .playing'), null, { timeout: 60000 })
      const log = await page.evaluate(() => window.ringLog)
      // Some plays only type or pick.
      if (!log.length && !(await page.evaluate(() => window.ringTyped))) add('the play pressed nothing with the ring on', where)
      for (const act of await page.evaluate(() => window.ringNone)) add('press with no ring: ' + act, where)
      for (const act of await page.evaluate(() => window.ringOut)) add('ring is outside the visible part of the frame: ' + act, where)
      for (const r of log) if (Math.abs(r.dx) > 8 || Math.abs(r.dy) > 8) add('ring is not on the pressed control: ' + r.act + ' off by ' + r.dx + ', ' + r.dy + ' px', where)
      if (dev === 'computer') {
        // The ring keeps its box after a play; it must not make the narrower screen scroll.
        await press(page, page.locator('[data-act="dev-phone"]'), 'view phone')
        await page.waitForTimeout(600)
        const over = await page.locator('.stage .screen').evaluate((s) => (s.scrollWidth > s.clientWidth + 1 || s.scrollHeight > s.clientHeight + 1 ? s.scrollWidth + ' x ' + s.scrollHeight + ' in ' + s.clientWidth + ' x ' + s.clientHeight + ' px' : ''))
        if (over) add('the phone screen can scroll after a play in Computer view: ' + over, where)
      }
    } catch (e) {
      add('could not run the play: ' + e.message.split('\n')[0], where)
    } finally {
      await ctx.close()
    }
  }
}

const main = async () => {
  const load = process.env.PW_PKG ? createRequire(process.env.PW_PKG) : require
  const { chromium } = load('playwright')
  const srv = await serve()
  const browser = await chromium.launch()
  // One line for every fault and every place it shows.
  const found = new Set()
  const add = (fault, where) => found.add(fault + '  [' + where + ']')
  const url = () => new URL('http:' + '//127.0.0.1:' + srv.address().port + '/').href
  const notes = new Set()
  const look = async (page, where) => {
    for (const p of await page.evaluate(problems)) add(p, where)
    for (const t of await page.evaluate(cutTexts)) notes.add('cut: ' + t + '  [' + where + ']')
  }
  try {
    for (const w of widths) for (const lang of langs) for (const dev of views) {
      const where = w + ' ' + lang + ' ' + dev
      const ctx = await browser.newContext({ viewport: { width: w, height: w < 600 ? 760 : 900 }, reducedMotion: 'reduce' })
      await ctx.addInitScript(([l, d]) => { try { localStorage.setItem('bos-site-lang', l); sessionStorage.setItem('bos-demo-device', d) } catch (e) { /* none */ } }, [lang, dev])
      const page = await ctx.newPage()
      page.on('pageerror', (e) => add('page error: ' + e.message, where))
      page.on('console', (m) => { if (m.type() === 'error') add('console error: ' + m.text(), where) })
      page.setDefaultTimeout(5000)
      const fresh = async () => {
        await page.goto(url())
        await page.waitForSelector('.stage .app')
        await page.evaluate(() => { window.print = () => {} })
        const devBtn = page.locator('[data-act="dev-' + dev + '"]')
        if (await devBtn.getAttribute('aria-pressed') !== 'true') await press(page, devBtn, 'view ' + dev)
        await page.evaluate(() => document.fonts.ready.then(() => 1))
      }
      await fresh()
      for (const [state, actions] of STATES) {
        try {
          for (const a of actions) await act(page, dev, a)
        } catch (e) {
          add('could not reach ' + state + ': ' + e.message.split('\n')[0], where)
          continue
        }
        await look(page, where + ' ' + state)
      }
      for (const [stem, actions, item, only] of FOLDS) {
        // From 1100 px up the "Watch it" buttons are not a fold row.
        if ((stem === 'play' && w >= 1100) || (only && only !== dev)) continue
        try {
          await fresh()
          // As openArea does: a walk that opens no area has to bring the demo into view itself.
          await page.locator('#try').scrollIntoViewIfNeeded()
          await page.waitForTimeout(250) // From 1100 px this scroll can change the area; let it finish.
          for (const a of actions) await act(page, dev, a)
          // Inside the demo: the picture at the top of the page draws the same rows.
          const more = page.locator('.stage [data-act="' + stem + '-more"], .area-tabs [data-act="' + stem + '-more"]').first()
          if (!(await more.count())) throw new Error('no menu button')
          // The walk adds three orders to the first one; an order lost before this would go unseen below.
          if (stem === 'orders' && (await more.evaluate((b) => b.closest('.fold').getAttribute('data-n'))) !== '4') throw new Error('the orders row was not given 4 orders')
          if (!(await more.isVisible())) { console.log('  all fits, no menu: ' + stem + ' ' + where); continue }
          await press(page, more, stem + ' menu')
          // A menu that did not open is a fault for every row.
          await page.locator('.fold-menu').first().waitFor({ state: 'visible' })
          // On the Computer "Close order" is a button beside the row, not a menu item.
          if (stem === 'orders' && dev === 'phone' && !(await page.locator('.fold-menu [data-act="order-close"]').count())) throw new Error('the menu does not hold Close order')
          // Where every order fits as a chip, the menu of the orders row holds "Close order" and "Shift" only.
          // That takes a full row and a menu that holds something: an empty menu would pass for it.
          if (stem === 'orders' && !(await page.locator('.fold-menu ' + item).count())) {
            const full = await more.evaluate((b) => { const f = b.closest('.fold'); return f.querySelectorAll('.fold-row > button').length === Number(f.getAttribute('data-n')) })
            if (!full || !(await page.locator('.fold-menu [role^="menuitem"]').count())) throw new Error('an order is neither in the row nor in the menu')
            console.log('  all orders fit, the menu holds actions only: orders ' + where)
            await page.keyboard.press('Escape')
          } else await press(page, page.locator('.fold-menu ' + (item || '[role^="menuitem"]')).first(), stem + ' menu item')
          await page.waitForTimeout(250)
          if (await page.locator('.fold-menu').count()) add('menu stays open after a choice: ' + stem, where)
          await look(page, where + ' menu ' + stem)
        } catch (e) {
          add('could not use the menu of ' + stem + ': ' + e.message.split('\n')[0], where)
        }
      }
      await ctx.close()
      await rings(browser, url(), w, lang, dev, add)
      console.log('checked ' + where)
    }
  } finally {
    await browser.close()
    srv.closeAllConnections()
    srv.close()
  }
  for (const line of found) console.log(line)
  console.log(found.size ? found.size + ' problem(s)' : 'no problems')
  if (notes.size) console.log(['notes:', ...notes].join('\n'))
  process.exitCode = found.size ? 1 : 0
}

main().catch((e) => { console.error(e); process.exitCode = 2 })
