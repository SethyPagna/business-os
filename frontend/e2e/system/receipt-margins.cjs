'use strict'
/**
 * Receipt margins on every on-screen surface, at 320 and 1280 px: the window
 * after a sale, the window opened from Sales, the Receipt Settings preview and
 * the print window. Asserts that no row is clipped, no toolbar button is cut,
 * and each sheet has the same margin left and right, inside and outside.
 *
 * Self-contained: it starts the money fixture and the browser and closes both.
 *   cd frontend && npm run build && node e2e/system/receipt-margins.cjs
 * E2E_MONEY_PORT (4351), E2E_MONEY_DIST, E2E_MONEY_ALLOW_DIRTY=1 as for the
 * fixture. PLAYWRIGHT_FROM points at a package.json that can require playwright.
 */
const path = require('node:path')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM || path.join(__dirname, '../../package.json'))('playwright')
const { startMoneyFixture } = require('../../../cloudflare/scripts/e2e-money-fixture.cjs')

const WIDTHS = [320, 1280]
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }

// Runs in the page: one object per sheet.
function sheetReport(selector) {
  return [...document.querySelectorAll(selector)].filter((sheet) => sheet.getBoundingClientRect().width).map((sheet) => {
    const box = sheet.getBoundingClientRect()
    let left = Infinity
    let right = -Infinity
    const walker = document.createTreeWalker(sheet, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(node)
      for (const rect of range.getClientRects()) {
        if (!rect.width) continue
        left = Math.min(left, rect.left)
        right = Math.max(right, rect.right)
      }
    }
    const clipped = [...sheet.querySelectorAll('[data-receipt-line="true"], [data-receipt-line="true"] *')].filter((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width && ((el.clientWidth && el.scrollWidth > el.clientWidth + 1) || rect.right > box.right + 0.5 || rect.left < box.left - 0.5)
    }).map((el) => el.textContent.slice(0, 40))
    // The first ancestor with its own background or scroll is what frames the sheet.
    let frame = sheet.parentElement
    while (frame.parentElement && !/auto|scroll/.test(getComputedStyle(frame).overflowX)) frame = frame.parentElement
    const outer = frame.getBoundingClientRect()
    return {
      inkLeft: left - box.left,
      inkRight: box.right - right,
      outerLeft: box.left - outer.left,
      outerRight: outer.left + frame.clientWidth - box.right,
      clipped,
    }
  })
}

async function checkSheets(page, selector, where) {
  const sheets = await page.evaluate(sheetReport, selector)
  check(sheets.length > 0, `${where}: no sheet`)
  sheets.forEach((s, i) => {
    const name = `${where} sheet ${i + 1}`
    check(!s.clipped.length, `${name}: clipped ${JSON.stringify(s.clipped)}`)
    check(Math.abs(s.inkLeft - s.inkRight) <= 1, `${name}: inner margins ${s.inkLeft.toFixed(1)} / ${s.inkRight.toFixed(1)}`)
    check(Math.abs(s.outerLeft - s.outerRight) <= 1.5, `${name}: off centre ${s.outerLeft.toFixed(1)} / ${s.outerRight.toFixed(1)}`)
    check(s.inkLeft >= 3 && s.inkRight >= 3, `${name}: text touches the edge`)
  })
}

async function checkToolbar(page, where) {
  const bad = await page.evaluate(() => {
    const toolbar = document.querySelector('[data-receipt-export-root="true"]').closest('.flex.min-h-0.flex-1.flex-col').firstElementChild
    const bar = toolbar.getBoundingClientRect()
    const out = [...toolbar.querySelectorAll('button')].filter((b) => {
      const r = b.getBoundingClientRect()
      return r.width && (r.right > bar.right + 0.5 || r.left < bar.left - 0.5 || b.scrollWidth > b.clientWidth + 1
        || [...b.querySelectorAll('span')].some((s) => s.clientWidth && s.scrollWidth > s.clientWidth + 1))
    }).map((b) => b.getAttribute('aria-label'))
    const print = toolbar.querySelector('.btn-primary')
    if (!print.innerText.trim()) out.push('Print has no word')
    if (toolbar.scrollWidth > toolbar.clientWidth + 1) out.push('toolbar scrolls')
    return out
  })
  check(!bad.length, `${where}: toolbar cut ${JSON.stringify(bad)}`)
}

async function main() {
  const fx = await startMoneyFixture({})
  const browser = await chromium.launch()
  try {
    const set = async (body) => {
      const response = await fetch(`${fx.origin}/__fixture/admin-call`, { method: 'POST', body: JSON.stringify({ path: '/api/settings', method: 'POST', body }) })
      assert.equal((await response.json()).status, 200)
    }
    await set({ business_name: 'Leang Demo Cosmetics', business_address: '#123, Street 2004, Sangkat Teuk Thla, Phnom Penh', business_phone: '+855 12 345 678' })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
    await context.addInitScript(() => { window.print = () => {} })
    const page = await context.newPage()
    await page.goto(fx.origin)
    await page.getByText(fx.seed.organizationName, { exact: true }).first().waitFor({ timeout: 30000 })
    await page.locator('#login-username').fill(fx.seed.actors.admin.username)
    await page.locator('#login-password').fill(fx.seed.password)
    const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'))
    await page.getByRole('button', { name: 'Login', exact: true }).click()
    await login
    await page.locator('#app-root').waitFor({ timeout: 60000 })

    // One cash sale at the till.
    const product = fx.seed.products[0]
    const [year, month, day] = product.lots[0].receivedAt.slice(0, 10).split('-')
    await page.goto(`${fx.origin}/pos`)
    const chooser = page.getByRole('button', { name: /^Choose a received date/, disabled: false })
    const tile = page.getByText(product.name, { exact: true }).first()
    await tile.waitFor({ timeout: 60000 })
    for (let attempt = 0; attempt < 6 && !(await chooser.isVisible()); attempt += 1) {
      if (!(await page.locator('div.fixed.inset-0').filter({ hasText: product.name }).first().isVisible())) await tile.click()
      await chooser.waitFor({ timeout: 8000 }).catch(() => {})
    }
    await chooser.click()
    await page.getByRole('button', { name: new RegExp(`^${day}/${month}/${year}`), disabled: false }).click()
    await page.getByRole('button', { name: /^Selling price/ }).click()
    await page.getByRole('button', { name: 'Exact $', exact: true }).click()
    await page.getByRole('button', { name: 'Complete Sale' }).click()
    await page.locator('[data-pos-status-option="completed"]').click()
    const sheets = '[data-receipt-export-root="true"]'
    await page.locator(sheets).first().waitFor({ timeout: 60000 })
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 })
      await page.waitForTimeout(300)
      await checkSheets(page, sheets, `after sale ${width}`)
      await checkToolbar(page, `after sale ${width}`)
    }
    await fx.db.prepare("UPDATE sales SET receipt_number='20260101-000001'").run()

    for (const card of [false, true]) {
      const label = card ? 'card on' : 'card off'
      await set({ receipt_template: JSON.stringify({ sales_receipt_enabled: card }) })
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.goto(`${fx.origin}/sales`)
      await page.getByText('20260101-000001').first().waitFor({ timeout: 45000 })
      await page.getByRole('button', { name: 'Print', exact: true }).first().click()
      await page.locator(sheets).first().waitFor()
      await page.waitForTimeout(700)
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 })
        await page.waitForTimeout(300)
        await checkSheets(page, sheets, `from Sales ${width} ${label}`)
        await checkToolbar(page, `from Sales ${width} ${label}`)
      }
      for (const which of card ? ['80 × 50 mm', /^Default ·/] : [null]) {
        await page.setViewportSize({ width: 1280, height: 800 })
        const popupPromise = page.waitForEvent('popup')
        await page.getByRole('button', { name: 'Print', exact: true }).first().click()
        if (which) await page.getByText(which).last().click()
        const popup = await popupPromise
        await popup.locator('.receipt-frame > *').waitFor({ timeout: 60000 })
        for (const width of WIDTHS) {
          await popup.setViewportSize({ width, height: 900 })
          await popup.waitForTimeout(300)
          const where = `print window ${width} ${label} ${which || ''}`
          await checkSheets(popup, '.receipt-frame > *', where)
          const paper = await popup.evaluate(() => {
            const frame = document.querySelector('.receipt-frame')
            const rect = frame.getBoundingClientRect()
            // The top margin is the band; the side margins are `auto`.
            const band = parseFloat(getComputedStyle(frame).marginTop)
            return { band, left: rect.left - band, right: document.documentElement.clientWidth - rect.right - band }
          })
          // 80 mm roll, 72 mm form: the printer's own 4 mm each side is on screen.
          check(Math.abs(paper.band - 4 * 96 / 25.4) < 0.5, `${where}: paper band ${paper.band}px`)
          check(paper.left >= -0.5 && paper.right >= -0.5, `${where}: paper past the window ${paper.left} / ${paper.right}`)
        }
        await popup.close()
      }
      // 640 to 1023 px offers no preview, so these are the two it has.
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.goto(`${fx.origin}/receipt-settings`)
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 })
        await page.waitForTimeout(400)
        if (width < 640) await page.getByRole('button', { name: 'Preview', exact: true }).click()
        await page.locator(sheets).filter({ visible: true }).first().waitFor({ timeout: 30000 })
        await checkSheets(page, sheets, `settings preview ${width} ${label}`)
        if (width < 640) await page.getByRole('button', { name: 'Close preview' }).click()
      }
    }
  } finally {
    await browser.close()
    await fx.close()
  }
  if (failures.length) {
    console.error(failures.map((f) => `FAIL ${f}`).join('\n'))
    process.exitCode = 1
  } else console.log('PASS receipt margins on every surface')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
