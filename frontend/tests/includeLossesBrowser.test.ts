// The Dashboard with the owner's losses, drawn in a real browser at phone and PC width in both languages: the switch, the Losses card and the graph fit, nothing scrolls sideways, and the switch
// changes the figures it names. With LOSSES_SCREENSHOT_DIR set the pages are saved as pictures.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchResolveFixture } from './resolveBrowserFixture.ts'

const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>]))
const fixture = String.raw`
  import React from 'react'
  import { createRoot } from 'react-dom/client'
  import { AppContext, FALLBACK_APP_CONTEXT } from '/src/app/AppContextCore.tsx'
  import en from '/src/lang/en.json'
  import km from '/src/lang/km.json'
  import '@fontsource/noto-sans-khmer/400.css'
  import '/src/styles/main.css'
  const query = new URLSearchParams(location.search), language = query.get('lang') || 'en'
  const t = (key) => (language === 'km' ? km : en)[key] || key
  document.body.className = language === 'km' ? 'lang-km' : ''
  const day = (offset) => new Date(Date.now() + 7 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10)
  const round = (value) => Math.round(value * 100) / 100
  const add = (rows, key) => round(rows.reduce((sum, row) => sum + row[key], 0))
  const periodData = Array.from({ length: 14 }, (_, index) => {
    const revenue = round(180 + 90 * Math.sin(index * 1.3) + index * 6), cost = round(revenue * 0.61)
    return { period: day(index - 13), date: day(index - 13), count: 6 + index % 5, tx_count: 6 + index % 5, revenue_usd: revenue, gross_sales_usd: round(revenue + 8), item_discount_usd: 0, discount_usd: 8,
      refund_usd: 0, tax_usd: 0, delivery_usd: 2, cost_usd: cost, profit_usd: round(revenue - cost), avg_order_usd: 25 }
  }).filter((_, index) => index !== 9)
  const loss = (offset, broken, lost, unsorted, returned) => ({ period: day(offset), removal_loss_usd: broken + lost + unsorted, removal_loss_qty: 3, removal_loss_unvalued_rows: 0,
    removal_loss_broken_usd: broken, removal_loss_lost_usd: lost, removal_loss_unsorted_usd: unsorted, removal_loss_broken_qty: broken ? 1 : 0, removal_loss_lost_qty: lost ? 2 : 0,
    removal_loss_unsorted_qty: unsorted ? 1 : 0, removal_loss_returned_usd: returned, removal_loss_returned_qty: returned ? 1 : 0, removal_loss_returned_unvalued_rows: 0 })
  const lossPeriods = [loss(-10, 24.5, 0, 0, 0), loss(-4, 38, 61.25, 0, 7.5), loss(-1, 0, 12, 9, 0)]
  const losses = Object.fromEntries(Object.keys(lossPeriods[0]).filter((key) => key !== 'period').map((key) => [key, add(lossPeriods, key)]))
  const SUMS = ['revenue_usd', 'gross_sales_usd', 'item_discount_usd', 'discount_usd', 'refund_usd', 'tax_usd', 'delivery_usd', 'cost_usd', 'profit_usd']
  const totals = { tx_count: add(periodData, 'count'), ...Object.fromEntries(SUMS.map((key) => [key, add(periodData, key)])), avg_order_usd: 25, collected_total_usd: add(periodData, 'revenue_usd') }
  const costless = (row) => Object.fromEntries(Object.entries(row).filter(([key]) => !/^(cost_|profit_|removal_loss)|after_losses/.test(key)))
  const sees = query.get('cost') !== '0'
  const withLosses = { ...totals, ...losses, revenue_after_losses_usd: round(totals.revenue_usd - losses.removal_loss_usd), profit_after_losses_usd: round(totals.profit_usd - losses.removal_loss_usd) }
  window.__figures = withLosses
  const analytics = { totals: sees ? withLosses : costless(totals), periodData: sees ? periodData : periodData.map(costless), ...(sees ? { lossPeriods } : {}), periodReturns: { count: 0 }, periodSupplierReturns: { count: 0 },
    byPayment: [{ payment_method: 'Cash', count: 9, total_usd: 900 }], byBranch: [], topProducts: [], topProductsQty: [], topCustomers: [], hourlyDist: [] }
  const summary = { product_count: 120, today_count: 0, expiring_count: 0, in_stock_count: 100, ...(sees ? { stock_value_usd: 5400 } : {}), low_stock_count: 0, out_of_stock_count: 0, low_stock: [], out_of_stock: [], recent_sales: [], expiring_products: [] }
  const ANSWERS = { '/api/dashboard/startup': { summary, analytics }, '/api/dashboard': summary, '/api/analytics': analytics, '/api/branches': [{ id: 1, name: 'Shop', is_active: 1 }] }
  window.fetch = async (input) => {
    const path = new URL(typeof input === 'string' ? input : input.url, location.origin).pathname
    return new Response(JSON.stringify(ANSWERS[path] ?? {}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const user = { id: 1, username: 'owner', name: 'Owner', role_code: sees ? 'admin' : 'staff', permissions: sees ? { all: true } : { dashboard: true } }
  const value = { ...FALLBACK_APP_CONTEXT, t, language, user, settings: {}, hasPermission: () => sees, can: () => sees, fmtUSD: (amount) => '$' + (Number(amount) || 0).toFixed(2), fmtKHR: String }
  if (query.get('page') === 'shift') {
    const { default: ShiftReportFigures } = await import('/src/components/shifts/ShiftReportFigures.tsx')
    const drawer = { usd: 0, khr: 0 }
    const figures = { opening: { usd: 50, khr: 0 }, closing: { usd: 1150, khr: 0 }, sales_usd: 1100, delivery_fee_usd: 0, credit_usd: 0, refunds_usd: 0, delivery_cost: drawer, other_expenses: drawer, cogs_usd: 700, profit_usd: 400, removal_loss_usd: 85.25, removal_loss_qty: 4, removal_loss_unvalued_rows: 3,
      removal_loss_broken_usd: 12, removal_loss_lost_usd: 73.25, removal_loss_unsorted_usd: 0, removal_loss_returned_usd: 1234.5, revenue_after_losses_usd: 1014.75, profit_after_losses_usd: 314.75 }
    // The width the shift window leaves on a phone: 360 less its own padding and border.
    createRoot(document.getElementById('root')).render(React.createElement(AppContext.Provider, { value }, React.createElement('div', { style: { padding: 34 } }, React.createElement(ShiftReportFigures, { shift: { id: 1, figures } }))))
  } else {
  const { default: Dashboard } = await import('/src/components/dashboard/Dashboard.tsx')
  createRoot(document.getElementById('root')).render(React.createElement(AppContext.Provider, { value }, React.createElement('div', { style: { height: '100vh', overflow: 'auto' } }, React.createElement(Dashboard))))
  }
`
const browser = await launchResolveFixture('include-losses', fixture)
const directory = process.env.LOSSES_SCREENSHOT_DIR
if (directory) mkdirSync(directory, { recursive: true })
const picture = async (name: string) => {
  if (!directory) return
  const { data } = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  writeFileSync(join(directory, `${name}.png`), Buffer.from(data, 'base64'))
}
const text = () => browser.evaluate<string>('document.body.innerText')
const usd = (value: number) => `$${value.toFixed(2)}`
const SWITCH = '[role="switch"]'

await browser.run('PASS Dashboard losses at 360/1280 EN/KM', async () => {
  for (const width of [360, 1280]) for (const language of ['en', 'km']) {
    const pack = packs[language], where = `${width} ${language}`
    await browser.open(width, `lang=${language}`, `document.querySelector('${SWITCH}')`, width === 360 ? 780 : 860)
    const figures = await browser.evaluate<Record<string, number>>('window.__figures')
    // The cards are folded behind the Stats chip.
    await browser.mouseClick('button[aria-expanded="false"]')
    await browser.waitFor('the cards are open', async () => ((await text()).includes(pack.rpt_removal_loss) ? true : null))
    await browser.pause(1_200)
    await picture(`dashboard-${width}-${language}-off`)
    const off = await text()
    for (const expected of [usd(figures.revenue_usd), usd(figures.removal_loss_usd), pack.rpt_removal_loss]) assert.ok(off.includes(expected), `${where}, off: ${expected}`)
    assert.ok(!off.includes(usd(figures.profit_after_losses_usd)), `${where}, off: figures as sold`)
    await browser.mouseClick(SWITCH)
    await browser.waitFor('the switch is on', async () => (await browser.evaluate(`document.querySelector('${SWITCH}').getAttribute('aria-checked')`)) === 'true' ? true : null)
    const on = await text()
    for (const expected of [pack.rpt_revenue_after_losses, pack.rpt_profit_after_losses, usd(figures.revenue_after_losses_usd), usd(figures.profit_after_losses_usd), usd(figures.revenue_usd)]) {
      assert.ok(on.includes(expected), `${where}, on: ${expected}`)
    }
    await picture(`dashboard-${width}-${language}-on`)
    await browser.evaluate(`[...document.querySelectorAll('${SWITCH}')].at(-1).scrollIntoView({ block: 'start' })`)
    await browser.pause(150)
    await picture(`dashboard-${width}-${language}-graph`)
    assert.equal(await browser.evaluate('document.scrollingElement.scrollWidth > innerWidth + 1'), false, `${where}: nothing scrolls sideways`)
    await browser.mouseClick(SWITCH)
  }
  // Without the cost right: no switch and no loss, nowhere.
  await browser.open(360, 'lang=en&cost=0', `document.body.innerText.includes('Revenue')`, 780)
  const plain = await text()
  assert.equal(await browser.evaluate(`document.querySelectorAll('${SWITCH}').length`), 0)
  for (const word of [packs.en.include_losses, packs.en.rpt_removal_loss, packs.en.loss_broken]) assert.ok(!plain.includes(word), word)
  // The shift report on a phone: every amount stands whole on one line beside its name, also beside the long one of returned goods.
  for (const width of [360, 412]) for (const language of ['en', 'km']) {
    await browser.open(width, `lang=${language}&page=shift`, `document.querySelector('dl dd')`, 780)
    await browser.pause(400)
    await picture(`shift-${width}-${language}`)
    const lines = await browser.evaluate<Array<{ name: string; amount: string; high: number; over: boolean; beside: boolean }>>(`[...document.querySelectorAll('dl > div')].map((line) => {
      const dt = line.querySelector('dt'), dd = line.querySelector('dd'), figure = dd.querySelector('span') || dd, box = figure.getBoundingClientRect()
      return { name: dt.textContent, amount: figure.textContent, high: Math.round(box.height / parseFloat(getComputedStyle(figure).fontSize) * 10) / 10, over: line.scrollWidth > line.clientWidth + 1, beside: dt.getBoundingClientRect().right <= box.left + 1 }
    })`)
    const returned = lines.find((line) => line.name.includes(packs[language].loss_returned))
    assert.equal(returned?.amount, '$1234.50', `${width} ${language}: ${JSON.stringify(lines)}`)
    for (const line of lines) assert.ok(!line.over && line.beside && line.high < 2, `${width} ${language}: ${JSON.stringify(line)}`)
  }
})
