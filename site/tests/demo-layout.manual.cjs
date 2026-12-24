'use strict'
// Manual check, not part of the automatic tests: it needs Playwright with Chromium already installed.
// node site/tests/demo-layout.manual.cjs [widths] [languages] [views]   e.g. 320,375 en,km phone,computer
// PW_PKG may name a package.json whose node_modules holds playwright.
// Fails on sideways scroll (of the page or inside the demo), header tools outside the card, cut button text,
// unequal or wrapped buttons of one row, a wrapped number, a screen taller than a box that cannot scroll,
// or a console error. Every press is the real pointer at the control's centre; a hidden or covered control fails.
// After the walk it opens one "..." menu in each row that folds and presses one item.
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
  ['customers-window', ['cu-c1']],
  ['customers-purchases', ['cd-purchases']],
  ['customers-invoices', [['esc'], 'cu-invoices']],
  ['invoices-customer', ['iv-cust', '.popm [data-act^="iv-c-c"]']],
  ['dashboard', [['nav', 'dashboard']]],
  ['products', [['nav', 'products']]],
  ['sales', [['nav', 'sales']]]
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
  ['iv-s', [['area', 'customers'], 'cu-invoices']]
]

// A real pointer press at the centre. A script click would also "work" on a hidden or covered control.
const press = async (page, target, what) => {
  await target.waitFor({ state: 'visible' })
  await target.scrollIntoViewIfNeeded()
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
  const shown = page.locator('[data-area="' + id + '"]:visible').first()
  if (!(await shown.count())) await press(page, page.locator('.area-tabs .fold-more'), 'the area menu')
  await press(page, shown, 'area ' + id)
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
  if (verb === 'view') {
    if (await page.evaluate(() => !!document.querySelector('.stage .screen select[data-act="view-select"]'))) await act(page, dev, ['fill', 'view-select', x])
    else await click(page, 'view-' + x)
  }
  await page.waitForTimeout(250)
  return null
}

const problems = () => {
  const out = []
  const name = (e) => e.tagName.toLowerCase() + (typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : '')
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) out.push('the page scrolls sideways')
  const head = document.querySelector('.stage-head')
  for (const e of head.querySelectorAll('.stage-tools button')) if (e.getBoundingClientRect().right > head.getBoundingClientRect().right + 1) out.push('header tool outside the card: ' + name(e))
  // The Computer frame (.dev-box) pans on purpose under 600 px of room.
  for (const e of document.querySelectorAll('.stage .screen *, .stage-acts, .area-tabs')) {
    if (/(auto|scroll)/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1) out.push('scrolls sideways: ' + name(e))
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
  for (const e of document.querySelectorAll('.stage .screen button, .stage .screen strong, .stage .screen .mono, .stage-acts button, .area-tabs button')) {
    // "..." has no text; its press area sticks out on purpose.
    if (!e.offsetParent || !e.clientWidth || e.classList.contains('fold-more')) continue
    if (e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).textOverflow !== 'ellipsis') out.push('cut text: ' + name(e) + ' ' + e.textContent.slice(0, 30))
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

const main = async () => {
  const load = process.env.PW_PKG ? createRequire(process.env.PW_PKG) : require
  const { chromium } = load('playwright')
  const srv = await serve()
  const browser = await chromium.launch()
  const found = new Map()
  try {
    for (const w of widths) for (const lang of langs) for (const dev of views) {
      const where = w + ' ' + lang + ' ' + dev
      const ctx = await browser.newContext({ viewport: { width: w, height: w < 600 ? 760 : 900 }, reducedMotion: 'reduce' })
      await ctx.addInitScript(([l, d]) => { try { localStorage.setItem('bos-site-lang', l); sessionStorage.setItem('bos-demo-device', d) } catch (e) { /* none */ } }, [lang, dev])
      const page = await ctx.newPage()
      page.on('pageerror', (e) => found.set('page error: ' + e.message, where))
      page.on('console', (m) => { if (m.type() === 'error') found.set('console error: ' + m.text(), where) })
      page.setDefaultTimeout(5000)
      const fresh = async () => {
        await page.goto(new URL('http:' + '//127.0.0.1:' + srv.address().port + '/').href)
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
          found.set('could not reach ' + state + ': ' + e.message.split('\n')[0], where)
          continue
        }
        for (const p of await page.evaluate(problems)) if (!found.has(p)) found.set(p, where + ' ' + state)
      }
      for (const [stem, actions, item, only] of FOLDS) {
        // From 1100 px up the "Watch it" buttons are not a fold row.
        if ((stem === 'play' && w >= 1100) || (only && only !== dev)) continue
        try {
          await fresh()
          for (const a of actions) await act(page, dev, a)
          const more = page.locator('[data-act="' + stem + '-more"]').first()
          if (!(await more.count())) throw new Error('no menu button')
          if (!(await more.isVisible())) { console.log('  all fits, no menu: ' + stem + ' ' + where); continue }
          await press(page, more, stem + ' menu')
          await press(page, page.locator('.fold-menu ' + (item || '[role^="menuitem"]')).first(), stem + ' menu item')
          await page.waitForTimeout(250)
          if (await page.locator('.fold-menu').count()) found.set('menu stays open after a choice: ' + stem, where)
          for (const p of await page.evaluate(problems)) if (!found.has(p)) found.set(p, where + ' menu ' + stem)
        } catch (e) {
          found.set('could not use the menu of ' + stem + ': ' + e.message.split('\n')[0], where)
        }
      }
      console.log('checked ' + where)
      await ctx.close()
    }
  } finally {
    await browser.close()
    srv.closeAllConnections()
    srv.close()
  }
  for (const [p, where] of found) console.log(p + '  [' + where + ']')
  console.log(found.size ? found.size + ' problem(s)' : 'no problems')
  process.exitCode = found.size ? 1 : 0
}

main().catch((e) => { console.error(e); process.exitCode = 2 })
