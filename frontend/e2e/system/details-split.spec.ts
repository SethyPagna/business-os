import { expect, test, type Page } from '@playwright/test'
import { MONEY_ORIGIN, adminCall, assertLoopback, loadReady, selectRows, signInAs, type Seed } from '../support/moneyFixture'
import { addToCart, attachCustomer, completeSale, openPos, tapExact } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- the details of a row take the larger part of the page, and the border between them and the list can be moved.
 *
 *   cd frontend && npm run build
 *   node ../cloudflare/scripts/e2e-money-fixture.cjs                (a fresh fixture)
 *   E2E_SYSTEM=1 npx playwright test e2e/system/details-split.spec.ts --project=desktop-chromium --workers=1
 *
 * The list keeps its leading columns beside them, every row can be pressed, the scroll place stays, nothing is read again while the border
 * moves, and the place holds for every page on this device. A press anywhere on a sale opens it, also on a value that can be copied.
 * Every name is made up.
 */

test.describe.configure({ mode: 'default' })

const CUSTOMERS = 60
const STORE = 'bos_details_share'
let seed: Seed
let receipts: string[] = []

test.beforeEach(async ({ page, request, isMobile }) => {
  test.skip(isMobile, 'the widths are set here')
  test.setTimeout(600_000)
  assertLoopback()
  seed = (await loadReady(request)).seed
  await page.setViewportSize({ width: 1440, height: 900 })
  const count = async (sql: string) => Number((await selectRows(request, sql))[0].n)
  if (!await count("SELECT COUNT(*) AS n FROM customers WHERE name LIKE 'Split Customer%'")) {
    for (let made = 1; made <= CUSTOMERS; made += 1) {
      const answer = await adminCall(request, '/api/customers', 'POST', { name: `Split Customer ${String(made).padStart(2, '0')}`, phone: `09777700${String(made).padStart(2, '0')}` })
      expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300)
    }
  }
  await patient(page)
  await signInAs(page, 'admin', seed)
  const ofCustomer = `FROM sales WHERE customer_name='${seed.customer.name}'`
  for (let made = await count(`SELECT COUNT(*) AS n ${ofCustomer}`); made < 2; made += 1) {
    await openPos(page, seed)
    await addToCart(page, seed.products[made], seed.products[made].lots[0], 1)
    await attachCustomer(page, seed.customer.name)
    await tapExact(page, 'usd')
    await completeSale(page, 'completed')
    await expect.poll(() => count(`SELECT COUNT(*) AS n ${ofCustomer}`)).toBe(made + 1)
    await page.waitForTimeout(2500) // the till has the answer
  }
  receipts = (await selectRows(request, `SELECT receipt_number ${ofCustomer} ORDER BY id`)).map((sale) => String(sale.receipt_number))
})

/** A busy machine: the page itself says that the answer took too long, and a person presses Retry. */
const patient = (page: Page) => page.addLocatorHandler(page.getByText(/took longer than \d+s/).first(), () => page.getByRole('button', { name: 'Retry', exact: true }).first().click())

const panel = (page: Page) => page.locator('body > .window-beside > :not(.beside-divider)').filter({ visible: true })
const border = (page: Page) => page.locator('.beside-divider').filter({ visible: true })

async function go(page: Page, path: string): Promise<void> {
  await page.goto('about:blank')
  await page.goto(`${MONEY_ORIGIN}${path}`)
}

/** What stands where: the two parts in pixels, the columns a person sees and the rows marked as open. */
const look = (page: Page) => page.evaluate(() => {
  const main = document.querySelector('main')!, box = main.getBoundingClientRect(), details = document.querySelector('.window-beside > :not(.beside-divider)')
  const edge = box.right - Number.parseFloat(getComputedStyle(main).paddingRight)
  const shown = (nodes: Iterable<Element>) => [...nodes].filter((node) => node.getClientRects().length > 0)
  const row = shown(main.querySelectorAll('tbody tr')).find((node) => node.querySelectorAll('td').length > 2)
  return {
    mode: document.body.dataset.beside ?? 'whole',
    room: Math.round(window.innerWidth - box.left),
    list: Math.round(edge - box.left),
    details: details ? Math.round(details.getBoundingClientRect().width) : 0,
    covered: details ? details.getBoundingClientRect().left < edge : false,
    columns: shown(main.querySelectorAll('thead th')).length,
    cells: row ? shown(row.querySelectorAll('td')).length : 0,
    marked: shown(main.querySelectorAll('[aria-current="true"]')).map((node) => (node.textContent || '').slice(0, 60)),
    cut: shown(main.querySelectorAll('tbody td')).filter((node) => node.getBoundingClientRect().right > edge + 1).length,
    sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }
})

/** The requests to the shop while `act` runs, without the bell and the signal that the page listens to all the time. */
async function reads(page: Page, act: () => Promise<void>): Promise<string[]> {
  const seen: string[] = []
  const note = (request: { method: () => string; url: () => string }) => {
    const url = new URL(request.url())
    if (url.pathname.startsWith('/api/') && !/notif|signal|heartbeat|presence|bell|events|health|sync\/(status|version)/.test(url.pathname)) seen.push(`${request.method()} ${url.pathname}${url.searchParams.has('id') ? '?id' : ''}`)
  }
  page.on('request', note)
  await act()
  await page.waitForTimeout(1500)
  page.off('request', note)
  return seen
}

test('an open row splits the page; the border is dragged, moved by keys, remembered and put back', async ({ page }) => {
  await go(page, '/#hub:sales:sales')
  const main = page.locator('main')
  const row = (receipt: string) => main.getByText(receipt).filter({ visible: true }).first()
  const loading = await reads(page, () => row(receipts[0]).waitFor({ timeout: 60_000 }))
  const whole = await look(page)
  expect(whole.mode).toBe('whole')
  expect(whole.columns).toBeGreaterThan(8)

  const opening = await reads(page, async () => {
    await row(receipts[0]).click()
    await expect(panel(page).getByText(receipts[0]).first()).toBeVisible({ timeout: 15_000 })
  })
  console.log('SPLIT reads', JSON.stringify({ loading, opening }))
  expect(loading, 'the list is read by GET /api/sales').toContain('GET /api/sales')
  expect(opening, 'the press does not read the list again').not.toContain('GET /api/sales')
  const open = await look(page)
  expect(open.mode).toContain('short')
  expect(open.details / open.room).toBeGreaterThan(0.58)
  expect(open.details / open.room).toBeLessThan(0.62)
  expect(open.columns, 'number and time, customer, status, total and the narrow first one').toBeLessThanOrEqual(5)
  expect(open.cells).toBe(open.columns)
  expect({ covered: open.covered, cut: open.cut, sideways: open.sideways }).toEqual({ covered: false, cut: 0, sideways: 0 })
  expect(open.marked).toHaveLength(1)
  expect(open.marked[0]).toContain(receipts[0])

  // Another row takes the details over, in the same place.
  await row(receipts[1]).click()
  await expect(panel(page).getByText(receipts[1]).first()).toBeVisible({ timeout: 15_000 })
  await expect(panel(page)).toHaveCount(1)
  const second = await look(page)
  expect(second.marked).toHaveLength(1)
  expect(second.marked[0]).toContain(receipts[1])
  expect(second.details).toBe(open.details)

  // While the border is dragged only its line moves: the page is laid out once, when it is let go, and nothing is read.
  await page.evaluate(() => {
    const layouts: string[] = []
    Object.assign(window, { __layouts: layouts })
    new MutationObserver(() => layouts.push(document.body.style.getPropertyValue('--beside-width'))).observe(document.body, { attributes: true, attributeFilter: ['style'] })
  })
  const layouts = () => page.evaluate(() => (window as unknown as { __layouts: string[] }).__layouts.length)
  const line = (await border(page).boundingBox())!
  const moving = await reads(page, async () => {
    await page.mouse.move(line.x + line.width / 2, 400)
    await page.mouse.down()
    await page.mouse.move(line.x + line.width / 2 + 120, 420, { steps: 12 })
    expect(await layouts(), 'nothing is laid out while it moves').toBe(0)
    expect(Math.round((await border(page).boundingBox())!.x - line.x), 'the line follows the pointer').toBe(120)
    await page.mouse.up()
    await expect.poll(async () => (await look(page)).details).toBe(open.details - 120)
    expect(await layouts(), 'laid out once').toBe(1)

    // The keys move it in steps; both parts keep a smallest width.
    await border(page).focus()
    await page.keyboard.press('ArrowLeft')
    await expect.poll(async () => (await look(page)).details).toBe(open.details - 96)
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await expect.poll(async () => (await look(page)).details).toBe(open.details - 144)
    for (const [to, part] of [[2, 'list'], [1438, 'details']] as const) {
      const from = (await border(page).boundingBox())!
      await page.mouse.move(from.x + 8, 400)
      await page.mouse.down()
      await page.mouse.move(to, 400, { steps: 8 })
      await page.mouse.up()
      await page.waitForTimeout(100)
      const now = await look(page)
      expect(now[part], `the ${part} keeps its smallest width`).toBeGreaterThanOrEqual(part === 'list' ? 360 : 384)
      expect(now.covered).toBe(false)
      expect(now.sideways).toBe(0)
    }
  })
  expect(moving, 'moving the border reads nothing').toEqual([])
  await expect(panel(page), 'the details stay open').toHaveCount(1)
  const narrow = (await look(page)).details

  // One place for every page of this device, also after the page is loaded again.
  await go(page, '/contacts')
  await main.getByText(/^Split Customer \d\d$/).filter({ visible: true }).first().click({ timeout: 60_000 })
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  expect(Math.abs((await look(page)).details - narrow)).toBeLessThanOrEqual(1)
  expect(await page.evaluate((key) => localStorage.getItem(key), STORE)).toMatch(/^0\.\d+$/)

  // A double click puts it back.
  const back = await reads(page, async () => {
    const at = (await border(page).boundingBox())!
    await page.mouse.dblclick(at.x + 8, 400)
    await expect.poll(async () => { const now = await look(page); return Math.round(now.details / now.room * 100) }).toBe(60)
    await panel(page).getByRole('button', { name: 'Close', exact: true }).first().click()
    await expect(panel(page)).toHaveCount(0)
  })
  expect(back, 'closing reads nothing').toEqual([])
  expect(await page.evaluate((key) => localStorage.getItem(key), STORE)).toBeNull()

  // Closed: every column is back.
  await go(page, '/#hub:sales:sales')
  await row(receipts[0]).click({ timeout: 60_000 })
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  await panel(page).getByRole('button', { name: 'Close', exact: true }).first().click()
  await expect(panel(page)).toHaveCount(0)
  const closed = await look(page)
  expect({ mode: closed.mode, columns: closed.columns, cells: closed.cells, marked: closed.marked }).toEqual({ mode: 'whole', columns: whole.columns, cells: whole.cells, marked: [] })
})

test('the pressed row stays where it is when the columns step back and when they return', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 }) // a page of the list is longer than this, so it can scroll either way
  await go(page, '/contacts')
  const main = page.locator('main')
  const row = main.locator('tbody tr').filter({ hasText: /Split Customer \d\d/, visible: true }).nth(7)
  await row.waitFor({ timeout: 60_000 })
  await row.evaluate((node) => node.scrollIntoView({ block: 'start' }))
  await page.mouse.move(700, 400)
  await page.mouse.wheel(0, -150)
  await page.waitForTimeout(400)
  const name = (await row.innerText()).match(/Split Customer \d\d/)![0]
  const top = async () => Math.round((await main.locator('tbody tr').filter({ hasText: name, visible: true }).first().boundingBox())!.y)
  const before = await top()
  await main.getByText(name).filter({ visible: true }).first().click()
  await expect(panel(page).getByText(name).first()).toBeVisible({ timeout: 15_000 })
  await page.waitForTimeout(400)
  const opened = await top()
  await panel(page).getByRole('button', { name: 'Close', exact: true }).first().click()
  await expect(panel(page)).toHaveCount(0)
  await page.waitForTimeout(400)
  const after = await top()
  console.log('SPLIT place', JSON.stringify({ name, before, opened, after }))
  expect(Math.abs(opened - before)).toBeLessThanOrEqual(2)
  expect(Math.abs(after - before)).toBeLessThanOrEqual(2)
})

test('a finger and a pen move the border too, and typed work is still asked about', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true }), page = await context.newPage()
  await patient(page)
  await signInAs(page, 'admin', seed)
  await go(page, '/#hub:sales:sales')
  const main = page.locator('main')
  await main.getByText(receipts[0]).filter({ visible: true }).first().tap({ timeout: 60_000 })
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  const wide = (await look(page)).details, devtools = await context.newCDPSession(page)
  const finger = (type: string, x?: number) => devtools.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: x === undefined ? [] : [{ x, y: 400 }] })
  let at = (await border(page).boundingBox())!
  await finger('touchStart', at.x + 8)
  for (let step = 1; step <= 6; step += 1) await finger('touchMove', at.x + 8 + step * 10)
  await finger('touchEnd')
  await expect.poll(async () => (await look(page)).details, 'finger').toBe(wide - 60)
  at = (await border(page).boundingBox())!
  const pen = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number) => devtools.send('Input.dispatchMouseEvent', { type, x, y: 400, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'pen' })
  await pen('mousePressed', at.x + 8)
  for (let step = 1; step <= 4; step += 1) await pen('mouseMoved', at.x + 8 + step * 10)
  await pen('mouseReleased', at.x + 48)
  await expect.poll(async () => (await look(page)).details, 'pen').toBe(wide - 100)

  await panel(page).getByRole('button', { name: 'Add delivery', exact: true }).click()
  await expect(page.locator('body > .window-beside-held')).toHaveCount(1)
  await page.mouse.click(300, 650)
  await expect(page.getByText('Discard unsaved changes?').first()).toBeVisible()
  await expect(panel(page)).toHaveCount(1)
  await context.close()
})

test('a press on a value that can be copied opens its row; a double click copies and opens nothing', async ({ page }) => {
  const main = page.locator('main')
  const open = page.locator('.modal-viewport-safe').filter({ visible: true })
  for (const [width, path, values] of [
    [360, '/#hub:sales:sales', [receipts[0], seed.customer.name, 'Cash']],
    [1440, '/#hub:sales:sales', [seed.customer.name]],
    [1440, '/inventory', [seed.products[0].name, String(seed.products[0].barcode)]],
  ] as const) {
    await page.setViewportSize({ width, height: 800 })
    await go(page, path)
    for (const value of values) {
      const field = main.locator('[data-copy-value]').filter({ hasText: value, visible: true }).first()
      await field.click({ timeout: 60_000 })
      await expect(open, `${width} ${path} ${value}`).toHaveCount(1, { timeout: 15_000 })
      await open.getByRole('button', { name: 'Close', exact: true }).first().click()
      await expect(open).toHaveCount(0)
      await field.dblclick()
      await page.waitForTimeout(700)
      await expect(open, `${width} ${path} ${value}, double click`).toHaveCount(0)
      await page.keyboard.press('Escape')
    }
  }
})

test('beside open details a product still shows that a change of it waits for approval', async ({ page }) => {
  await page.route(/\/api\/review\?/, (route) => route.fulfill({ json: { success: true, data: [{ id: 1, status: 'open', section: 'products', entity_type: 'product', entity_id: String(seed.products[1].id) }] } }))
  await go(page, '/products')
  const main = page.locator('main')
  const row = main.locator('tbody tr').filter({ hasText: seed.products[1].name, visible: true }).first(), mark = row.locator('[role="img"]').first()
  // A cell of the row may lie over it, so look at what is on top at its place. The mark itself takes no presses; for this look it does.
  const seen = () => mark.evaluate((node: HTMLElement) => { node.style.pointerEvents = 'auto'; const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) })
  await expect(mark).toBeVisible({ timeout: 60_000 })
  expect(await seen(), 'alone').toBe(true)
  await main.getByText(seed.products[0].name).filter({ visible: true }).first().click()
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  await expect(mark).toBeVisible()
  expect(await seen(), 'beside open details').toBe(true)
})
