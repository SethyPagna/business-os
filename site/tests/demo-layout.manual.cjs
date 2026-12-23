'use strict'
// Manual check, not part of the automatic tests: it needs Playwright with Chromium already installed.
// node site/tests/demo-layout.manual.cjs [widths] [languages] [views]   e.g. 320,375 en,km phone,computer
// PW_PKG may name a package.json whose node_modules holds playwright.
// Fails on sideways scroll (of the page or inside the demo), header tools outside the card, cut button text,
// unequal or wrapped buttons of one row, a wrapped number or a console error. Presses are real pointer presses.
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
  ['till-shift', [['esc'], 'shift']],
  ['till-sheet', [['esc'], ['phone', 'tab-products'], 'tile-rose-serum']],
  ['till-cart', ['sheet-lot-open', 'sheet-lot', 'sheet-add', ['phone', 'tab-cart']]],
  ['till-record', [['fill', 'disc-input', '1'], 'pay-exact-usd', 'complete']],
  ['receipt', ['rec-completed']],
  ['receipt-both', ['rc-both']],
  ['receipt-settings', [['esc'], 'acct-top', 'acct-receipt', 'rs-tab-0']],
  ['receipt-style', ['rs-tab-3']],
  ['count', [['esc'], ['area', 'count']]],
  ['count-review', [['fill', 'cnt-clay-mask', '498'], 'submit']],
  ['reports', [['esc'], ['area', 'reports']]],
  ['reports-receipts', [['view', 'receipts']]],
  ['reports-methods', [['view', 'methods']]],
  ['customers', [['area', 'customers']]],
  ['customers-window', ['cu-c1']],
  ['customers-purchases', ['cd-purchases']],
  ['customers-invoices', [['esc'], 'cu-invoices']],
  ['dashboard', [['nav', 'dashboard']]],
  ['products', [['nav', 'products']]],
  ['sales', [['nav', 'sales']]]
]

const click = async (page, sel) => {
  const isAct = /^[\w-]+$/.test(sel)
  const target = page.locator('.stage .screen ' + (isAct ? '[data-act="' + sel + '"]' : sel)).first()
  if (!(await target.count()) && isAct) {
    const more = page.locator('.stage .screen .fold[data-fold~="' + sel + '"] .fold-more').first()
    if (await more.count()) await more.click()
  }
  if (!(await target.count())) throw new Error('no control ' + sel)
  await target.click()
  await page.waitForTimeout(150)
}

const openArea = async (page, id) => {
  await page.locator('#try').scrollIntoViewIfNeeded()
  const shown = page.locator('[data-area="' + id + '"]:visible').first()
  if (!(await shown.count())) await page.locator('.area-tabs .fold-more').click()
  await shown.click()
}

const act = async (page, dev, a) => {
  if (typeof a === 'string') return click(page, a)
  const [verb, x, y] = a
  if (verb === 'phone') return dev === 'phone' ? click(page, x) : null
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
  for (const set of document.querySelectorAll('.fold-row, .rs-two')) {
    const boxes = [...set.children].map((c) => c.getBoundingClientRect()).filter((r) => r.width)
    const differs = (k) => boxes.some((r) => Math.abs(r[k] - boxes[0][k]) > 1)
    const label = (set.getAttribute('aria-label') || name(set))
    if (differs('width') || differs('height')) out.push('unequal buttons: ' + label)
    if (differs('top')) out.push('row on a second line: ' + label)
  }
  for (const e of document.querySelectorAll('.stage .screen button, .stage .screen strong, .stage .screen .mono, .stage-acts button, .area-tabs button')) {
    if (!e.offsetParent || !e.clientWidth) continue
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
      await page.goto(new URL('http:' + '//127.0.0.1:' + srv.address().port + '/').href)
      await page.waitForSelector('.stage .app')
      page.setDefaultTimeout(5000)
      await page.evaluate(() => { window.print = () => {} })
      const devBtn = page.locator('[data-act="dev-' + dev + '"]')
      if (await devBtn.getAttribute('aria-pressed') !== 'true') await devBtn.click()
      await page.evaluate(() => document.fonts.ready.then(() => 1))
      for (const [state, actions] of STATES) {
        try {
          for (const a of actions) await act(page, dev, a)
        } catch (e) {
          found.set('could not reach ' + state + ': ' + e.message.split('\n')[0], where)
          continue
        }
        for (const p of await page.evaluate(problems)) if (!found.has(p)) found.set(p, where + ' ' + state)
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
