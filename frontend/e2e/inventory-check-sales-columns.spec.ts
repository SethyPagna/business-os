import { expect, test, type Browser, type Locator, type Page, type Route, type TestInfo } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADMIN_ORIGIN, seedDeviceSettings } from './support/harness'
import { ROLES, deriveRole, type RoleDef } from './support/roleMatrix'
import { openAsRole, type RoleSession } from './support/roleSession'
import { gotoAdminPage } from './support/session'

// The Inventory page (/inventory, reached by the sidebar): the optional sales columns of its products list. The /api/inventory-checks
// answers are page.route() handlers that follow the contract of GET /api/inventory-checks/sales-figures exactly; this proves what the screen
// shows and what it asks for, not the Worker's arithmetic.
test.use({ serviceWorkers: 'block' })

const SHOTS_DIR = process.env.E2E_SHOTS_DIR || ''
const pack = (language: 'en' | 'km') => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const EN = pack('en')
const KM = pack('km')

const TODAY = '2026-12-04'
const PAGE_SIZE = 20
const ROWS = Array.from({ length: 45 }, (_, index) => ({ id: 101 + index, name: `Sales column product ${101 + index}` }))
const page1Ids = ROWS.slice(0, PAGE_SIZE).map(row => row.id)
const page2Ids = ROWS.slice(PAGE_SIZE, PAGE_SIZE * 2).map(row => row.id)

const role = (id: string) => ROLES.find(entry => entry.id === id) as RoleDef
const ADMIN = role('admin')
const EMPLOYEE = role('employee')
const NO_SALES = deriveRole(EMPLOYEE, 'no-sales-field', 'Employee without the sales field', { inventory_check_show_sales: false })

const fromOf = (days: number) => {
  const end = new Date(`${TODAY}T00:00:00Z`)
  end.setUTCDate(end.getUTCDate() - (days - 1))
  return end.toISOString().slice(0, 10)
}

// What the Worker would answer for one product (deterministic from its id); cost keys only with the cost grant.
function figureOf(id: number, days: number, withCost: boolean) {
  const qty = (id % 7) + 1 + (days === 90 ? 100 : 0)
  const revenue = qty * 10.5
  const base = { id, qty_sold: qty, revenue_usd: revenue, revenue_khr: revenue * 4100 }
  return withCost ? { ...base, cogs_usd: qty * 4, cogs_khr: qty * 16400, cogs_unknown_lines: 0, profit_usd: revenue - qty * 4 } : base
}
const expectedQty = (id: number, days = 30) => String((id % 7) + 1 + (days === 90 ? 100 : 0))

/** The Worker's error shape (anything else is read as an edge block page). */
const refusal = (code: string) => ({ success: false, error: `Refused: ${code}`, code })

type Answer = { status?: number; json?: unknown; delayMs?: number }
class InventoryChecksApi {
  figureReads: URL[] = []
  listReads: URL[] = []
  unmocked: string[] = []
  /** Decides the answer to the Nth sales-figures read (1-based). Default: the real figures. */
  plan: ((read: URL, nth: number) => Answer | undefined) | null = null
  constructor(private readonly withCost: boolean) {}

  async attach(page: Page): Promise<void> {
    await page.route('**/api/branches**', route => route.request().method() === 'GET' ? route.fulfill({ json: [{ id: 1, name: 'Main shop', is_active: 1 }] }) : route.fallback())
    await page.route('**/api/inventory-checks/**', async (route: Route) => {
      const request = route.request()
      if (request.method() !== 'GET') return route.fallback()
      const url = new URL(request.url())
      const path = url.pathname
      if (path === '/api/inventory-checks/list') return route.fulfill({ status: 404, json: refusal('not_found') })
      if (path === '/api/inventory-checks/products') {
        this.listReads.push(url)
        const pageNumber = Number(url.searchParams.get('page') || 1)
        const size = Number(url.searchParams.get('pageSize') || PAGE_SIZE)
        const items = ROWS.slice((pageNumber - 1) * size, pageNumber * size).map(row => ({ ...row, quantity: 5, check_status: 'not_checked' }))
        return route.fulfill({ json: { items, total: ROWS.length, page: pageNumber, pageSize: size, totalPages: Math.ceil(ROWS.length / size), branches: [{ id: 1, name: 'Main shop' }], simple: true,
          summary: { ok: 0, issue: 0, not_checked: ROWS.length, total: ROWS.length }, facets: { brands: [], categories: [] } } })
      }
      if (path === '/api/inventory-checks/sales-figures') {
        this.figureReads.push(url)
        const days = Number(url.searchParams.get('days'))
        const ids = String(url.searchParams.get('ids') || '').split(',').map(Number)
        const answer = this.plan?.(url, this.figureReads.length)
        if (answer?.delayMs) await new Promise(resolve => setTimeout(resolve, answer.delayMs))
        if (answer?.status && answer.status >= 400) return route.fulfill({ status: answer.status, json: answer.json ?? refusal('x') }).catch(() => {})
        const json = answer?.json ?? { branchId: Number(url.searchParams.get('branchId')), days, from: fromOf(days), to: TODAY, items: ids.map(id => figureOf(id, days, this.withCost)) }
        return route.fulfill({ json }).catch(() => {})
      }
      if (path.endsWith('/sessions') || path.endsWith('/tasks')) return route.fulfill({ json: { items: [], total: 0, page: 1, pageSize: PAGE_SIZE, totalPages: 0 } })
      this.unmocked.push(path)
      return route.fallback()
    })
  }
  idsOf(read: URL): number[] { return String(read.searchParams.get('ids')).split(',').map(Number) }
}

const phoneNow = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768

async function openInventoryBySidebar(page: Page): Promise<void> {
  if (!phoneNow(page)) await page.locator('aside [data-bos-nav-id="inventory"]').click()
  else {
    await page.locator('button[aria-controls="mobile-nav-layer"]').click()
    await page.locator('#mobile-nav-layer [data-bos-nav-id="inventory"]').click()
    await page.locator('#mobile-nav-layer [data-bos-section^="inventory:"]').first().click()
  }
  await expect(page).toHaveURL(/\/inventory/)
  await expect(rowOf(page, ROWS[0].id)).toBeVisible({ timeout: 30_000 })
}

type Opened = { session: RoleSession; page: Page; api: InventoryChecksApi }
async function open(browser: Browser, testInfo: TestInfo, who: RoleDef, options: { cost: boolean; viewport?: { width: number; height: number }; language?: 'km' } ): Promise<Opened> {
  const session = await openAsRole(browser, testInfo.project.name, who)
  const page = session.page
  const api = new InventoryChecksApi(options.cost)
  await api.attach(page)
  await session.context.addInitScript(({ origin }) => {
    if (window.location.origin !== origin) return
    try { window.localStorage.setItem('bos_ios_install_hint_dismissed', String(Date.now())) } catch { /* blocked storage */ }
  }, { origin: ADMIN_ORIGIN })
  if (options.language) {
    await seedDeviceSettings(session.context, ADMIN_ORIGIN, { language: options.language })
    await gotoAdminPage(page, '/')
  }
  if (options.viewport) { await page.setViewportSize(options.viewport); await page.waitForTimeout(300) }
  await openInventoryBySidebar(page)
  return { session, page, api }
}

const rowOf = (page: Page, id: number): Locator => page.locator(`[data-inventory-check-row="${id}"]`)
const salesCell = (page: Page, id: number, key: string): Locator => rowOf(page, id).locator(`[data-sales-cell="${key}"]`)
const salesHeadings = (page: Page): Promise<string[]> => page.locator('[data-sales-heading]').evaluateAll(nodes => nodes.map(node => (node.textContent || '').trim()))
const controls = (page: Page): Locator => page.locator('[data-inventory-check-sales-controls]')
const chooserButton = (page: Page): Locator => controls(page).locator('button[aria-haspopup="menu"]')
const periodGroup = (page: Page): Locator => page.getByRole('group', { name: EN.period, exact: true }).or(page.getByRole('group', { name: KM.period, exact: true }))
const periodButton = (page: Page, days: 30 | 90 | 365, pack: typeof EN = EN): Locator => periodGroup(page).getByRole('button', { name: pack[`inventory_check_sales_period_${days}`], exact: true })
const menuItem = (page: Page, name: string): Locator => page.getByRole('menuitemcheckbox', { name, exact: true })
const textOf = async (locator: Locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()

async function toggleColumn(page: Page, label: string): Promise<void> {
  await chooserButton(page).click()
  await menuItem(page, label).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
}

async function shot(page: Page, name: string, testInfo: TestInfo): Promise<void> {
  if (!SHOTS_DIR) return
  mkdirSync(SHOTS_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOTS_DIR, `${name}-${testInfo.project.name}.png`) })
}
const settle = (page: Page) => page.waitForTimeout(900)

test.describe('Inventory page: optional sales columns', () => {
  test('default: no sales column, no figures request, the chooser offers four', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    await settle(page)
    expect(await salesHeadings(page)).toEqual([])
    await expect(page.locator('[data-sales-cell]')).toHaveCount(0)
    expect(api.figureReads, 'no sales column: no figures request').toHaveLength(0)
    expect(api.listReads.every(url => !url.searchParams.has('salesFigures')), 'the list request carries nothing about sales').toBe(true)
    await expect(page.locator('[data-inventory-check-sales-days]')).toHaveCount(0)
    await chooserButton(page).click()
    const items = await page.getByRole('menuitemcheckbox').allInnerTexts()
    expect(items.map(text => text.trim())).toEqual([EN.inventory_check_col_net_sold, EN.revenue, EN.cogs, EN.inventory_check_col_profit])
    for (const item of await page.getByRole('menuitemcheckbox').all()) await expect(item).toHaveAttribute('aria-checked', 'false')
    await shot(page, 'default-chooser', testInfo)
    expect(api.unmocked, 'every call the page made was mocked').toEqual([])
    await session.close()
  })

  test('a column on: one request with the page ids, values in the cells, the header names the period; a second column asks nothing', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    const lists = api.listReads.length
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await expect.poll(() => api.figureReads.length).toBe(1)
    const read = api.figureReads[0]
    expect([...read.searchParams.keys()].sort(), 'exactly these three keys').toEqual(['branchId', 'days', 'ids'])
    expect(read.searchParams.get('branchId')).toBe('1')
    expect(read.searchParams.get('days')).toBe('30')
    expect(api.idsOf(read)).toEqual(page1Ids)
    await expect(salesCell(page, 101, 'netSold')).toContainText(expectedQty(101))
    await expect(salesCell(page, 120, 'netSold')).toContainText(expectedQty(120))
    expect(await salesHeadings(page)).toEqual([`${EN.inventory_check_col_net_sold} · ${EN.inventory_check_sales_days_short.replace('{days}', '30')}`])
    await expect(periodButton(page, 30)).toHaveAttribute('aria-pressed', 'true')
    await expect(periodButton(page, 90)).toHaveAttribute('aria-pressed', 'false')
    expect(api.listReads.length, 'turning a column on does not read the list again').toBe(lists)
    await toggleColumn(page, EN.revenue)
    await settle(page)
    expect(api.figureReads, 'a second column on: no new request').toHaveLength(1)
    await expect(salesCell(page, 101, 'revenue')).toContainText('$42.00')
    expect(await salesHeadings(page)).toEqual([`${EN.inventory_check_col_net_sold} · 30d`, `${EN.revenue} · 30d`])
    await expect(page.locator('[data-sales-heading]').first()).toHaveAttribute('title', `${fromOf(30)} – ${TODAY}`)
    await shot(page, 'two-columns', testInfo)
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await settle(page)
    expect(api.figureReads, 'off and on again with figures held: no new request').toHaveLength(1)
    expect(api.unmocked).toEqual([])
    await session.close()
  })

  test('period change asks once; page 2 asks for page 2 ids and a column toggled there leaves the user on page 2', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await expect.poll(() => api.figureReads.length).toBe(1)
    await periodButton(page, 90).click()
    await expect.poll(() => api.figureReads.length).toBe(2)
    expect(api.figureReads[1].searchParams.get('days')).toBe('90')
    expect(api.idsOf(api.figureReads[1])).toEqual(page1Ids)
    await expect(salesCell(page, 101, 'netSold')).toContainText(expectedQty(101, 90))
    expect(await salesHeadings(page)).toEqual([`${EN.inventory_check_col_net_sold} · 90d`])
    await page.getByRole('button', { name: EN.next, exact: true }).first().click()
    await expect(rowOf(page, page2Ids[0])).toBeVisible()
    await expect.poll(() => api.figureReads.length).toBe(3)
    expect(api.idsOf(api.figureReads[2])).toEqual(page2Ids)
    expect(api.figureReads[2].searchParams.get('days')).toBe('90')
    await expect(salesCell(page, page2Ids[0], 'netSold')).toContainText(expectedQty(page2Ids[0], 90))
    const lists = api.listReads.length
    await toggleColumn(page, EN.revenue)
    await settle(page)
    await expect(rowOf(page, page2Ids[0])).toBeVisible()
    await expect(rowOf(page, page1Ids[0])).toHaveCount(0)
    expect(api.listReads.length, 'the list was not read again').toBe(lists)
    expect(api.figureReads, 'a column toggled with this page held: no request').toHaveLength(3)
    await shot(page, 'page-2', testInfo)
    await session.close()
  })

  test('the choice and the period are remembered on reload', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    await toggleColumn(page, EN.revenue)
    await expect.poll(() => api.figureReads.length).toBe(1)
    await periodButton(page, 365).click()
    await expect.poll(() => api.figureReads.length).toBe(2)
    await gotoAdminPage(page, '/inventory')
    await expect(rowOf(page, 101)).toBeVisible({ timeout: 30_000 })
    await expect(periodButton(page, 365)).toHaveAttribute('aria-pressed', 'true')
    expect(await salesHeadings(page)).toEqual([`${EN.revenue} · 365d`])
    await expect.poll(() => api.figureReads.length).toBe(3)
    expect(api.figureReads[2].searchParams.get('days')).toBe('365')
    await expect(salesCell(page, 101, 'revenue')).not.toContainText('—')
    await shot(page, 'reload-remembered', testInfo)
    await session.close()
  })

  test('cost grant: all four with it; without it no COGS or Profit is offered, drawn or asked about', async ({ browser }, testInfo) => {
    const withCost = await open(browser, testInfo, ADMIN, { cost: true, viewport: { width: 1536, height: 900 } })
    for (const label of [EN.inventory_check_col_net_sold, EN.revenue, EN.cogs, EN.inventory_check_col_profit]) await toggleColumn(withCost.page, label)
    await expect.poll(() => withCost.api.figureReads.length).toBe(1)
    expect(await salesHeadings(withCost.page)).toHaveLength(4)
    await expect(salesCell(withCost.page, 101, 'profit')).not.toContainText('—')
    await expect(salesCell(withCost.page, 101, 'cogs')).not.toContainText('—')
    await shot(withCost.page, 'four-columns-cost', testInfo)
    await withCost.session.close()

    const noCost = await open(browser, testInfo, EMPLOYEE, { cost: false })
    await chooserButton(noCost.page).click()
    expect((await noCost.page.getByRole('menuitemcheckbox').allInnerTexts()).map(text => text.trim())).toEqual([EN.inventory_check_col_net_sold, EN.revenue])
    await noCost.page.keyboard.press('Escape')
    await toggleColumn(noCost.page, EN.inventory_check_col_net_sold)
    await toggleColumn(noCost.page, EN.revenue)
    await expect.poll(() => noCost.api.figureReads.length).toBe(1)
    expect(await salesHeadings(noCost.page)).toEqual([`${EN.inventory_check_col_net_sold} · 30d`, `${EN.revenue} · 30d`])
    await expect(noCost.page.locator('[data-sales-cell="cogs"], [data-sales-cell="profit"]')).toHaveCount(0)
    await expect(salesCell(noCost.page, 101, 'revenue')).not.toContainText('—')
    await shot(noCost.page, 'no-cost-grant', testInfo)
    await noCost.session.close()
  })

  test('no sales field: no sales columns are offered and nothing is asked', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, NO_SALES, { cost: false })
    await settle(page)
    await expect(controls(page)).toHaveCount(0)
    expect(api.figureReads).toHaveLength(0)
    await shot(page, 'no-sales-field', testInfo)
    await session.close()
  })

  test('a failed request: dashes and one Retry; Retry brings the figures. An older Worker (404): the same. A refused field (403): dashes and no Retry', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    api.plan = (_read, nth) => nth === 1 ? { status: 500, json: refusal('boom') } : nth === 2 ? { status: 404, json: refusal('not_found') } : undefined
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await expect(page.locator('[data-inventory-check-sales-retry]')).toBeVisible()
    await expect(salesCell(page, 101, 'netSold')).toContainText('—')
    await expect(salesCell(page, 101, 'netSold')).not.toContainText(/\b0\b/)
    await shot(page, 'failed-dashes-retry', testInfo)
    await page.locator('[data-inventory-check-sales-retry]').click()
    await expect.poll(() => api.figureReads.length).toBe(2)
    await expect(page.locator('[data-inventory-check-sales-retry]'), 'a 404 is a failure too').toBeVisible()
    await expect(salesCell(page, 101, 'netSold')).toContainText('—')
    await page.locator('[data-inventory-check-sales-retry]').click()
    await expect.poll(() => api.figureReads.length).toBe(3)
    await expect(salesCell(page, 101, 'netSold')).toContainText(expectedQty(101))
    await expect(page.locator('[data-inventory-check-sales-retry]')).toHaveCount(0)
    await periodButton(page, 90).click()
    await expect.poll(() => api.figureReads.length).toBe(4)
    await expect(salesCell(page, 101, 'netSold')).toContainText(expectedQty(101, 90))
    api.plan = () => ({ status: 403, json: refusal('inventory_check_field_hidden') })
    await periodButton(page, 365).click()
    await expect.poll(() => api.figureReads.length).toBe(5)
    await settle(page)
    await expect(salesCell(page, 101, 'netSold')).toContainText('—')
    await expect(page.locator('[data-inventory-check-sales-retry]'), 'a refused field: no Retry loop').toHaveCount(0)
    expect(api.figureReads, 'and nothing was asked again').toHaveLength(5)
    await session.close()
  })

  test('a slow first answer is overtaken by the second: the older one never overwrites the newer', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true })
    api.plan = (read) => read.searchParams.get('days') === '30' ? { delayMs: 2500 } : undefined
    await toggleColumn(page, EN.inventory_check_col_net_sold)
    await expect.poll(() => api.figureReads.length).toBe(1)
    await periodButton(page, 90).click()
    await expect.poll(() => api.figureReads.length).toBe(2)
    await expect(salesCell(page, 101, 'netSold')).toContainText(expectedQty(101, 90))
    await page.waitForTimeout(3200)
    await expect(salesCell(page, 101, 'netSold'), 'the 30-day answer arrived later and was ignored').toContainText(expectedQty(101, 90))
    expect(await salesHeadings(page)).toEqual([`${EN.inventory_check_col_net_sold} · 90d`])
    await shot(page, 'slow-overtaken', testInfo)
    await session.close()
  })

  test('375 px: no horizontal page scroll with all four columns on, and the chooser is usable', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true, viewport: { width: 375, height: 812 } })
    for (const label of [EN.inventory_check_col_net_sold, EN.revenue, EN.cogs, EN.inventory_check_col_profit]) await toggleColumn(page, label)
    await expect.poll(() => api.figureReads.length).toBe(1)
    await expect(salesCell(page, 101, 'profit')).toBeVisible()
    const overflow = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }))
    expect(overflow.scrollWidth, 'no horizontal page scroll').toBeLessThanOrEqual(overflow.innerWidth)
    await chooserButton(page).click()
    const box = await page.getByRole('menu').boundingBox()
    expect(box && box.x >= 0 && box.x + box.width <= 375, 'the chooser menu is inside the screen').toBe(true)
    await shot(page, '375-four-columns', testInfo)
    await session.close()
  })

  for (const [width, folds] of [[1280, true], [1536, false]] as const) {
    test(`${width} px, four columns on: the product name keeps 12rem; sales cells ${folds ? 'fold under the name' : 'are fixed columns'}; no horizontal scroll`, async ({ browser }, testInfo) => {
      const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true, viewport: { width, height: 900 } })
      for (const label of [EN.inventory_check_col_net_sold, EN.revenue, EN.cogs, EN.inventory_check_col_profit]) await toggleColumn(page, label)
      await expect.poll(() => api.figureReads.length).toBe(1)
      await expect(salesCell(page, 101, 'profit')).toBeVisible()
      const nameBox = rowOf(page, 101).locator('[data-inventory-check-meta]').locator('xpath=preceding-sibling::span[1]')
      const nameWidth = (await nameBox.boundingBox())?.width ?? 0
      expect(nameWidth, 'the name keeps at least 12rem').toBeGreaterThanOrEqual(192)
      const overflow = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }))
      expect(overflow.scrollWidth, 'no horizontal page scroll').toBeLessThanOrEqual(overflow.innerWidth)
      await expect(rowOf(page, 101).locator('[data-inventory-check-sales-folded]')).toHaveCount(folds ? 1 : 0)
      await expect(page.locator('[data-inventory-check-sheet-header]')).toHaveCSS('display', 'flex')
      await expect(page.locator('[data-sales-heading]')).toHaveCount(folds ? 0 : 4)
      if (folds) await expect(rowOf(page, 101).locator('[data-inventory-check-sales-folded] [data-sales-cell]')).toHaveCount(4)
      await shot(page, `${width}-four-columns`, testInfo)
      await session.close()
    })
  }

  test('Khmer: the chooser, the period and the headings come from km.json', async ({ browser }, testInfo) => {
    const { session, page, api } = await open(browser, testInfo, ADMIN, { cost: true, language: 'km' })
    await chooserButton(page).click()
    expect((await page.getByRole('menuitemcheckbox').allInnerTexts()).map(text => text.trim())).toEqual([KM.inventory_check_col_net_sold, KM.revenue, KM.cogs, KM.inventory_check_col_profit])
    await page.keyboard.press('Escape')
    await toggleColumn(page, KM.inventory_check_col_net_sold)
    await toggleColumn(page, KM.inventory_check_col_profit)
    await expect.poll(() => api.figureReads.length).toBe(1)
    expect(await salesHeadings(page)).toEqual([`${KM.inventory_check_col_net_sold} · ${KM.inventory_check_sales_days_short.replace('{days}', '30')}`, `${KM.inventory_check_col_profit} · ${KM.inventory_check_sales_days_short.replace('{days}', '30')}`])
    await expect(periodButton(page, 30, KM)).toHaveAttribute('aria-pressed', 'true')
    await shot(page, 'khmer', testInfo)
    await session.close()
  })
})
