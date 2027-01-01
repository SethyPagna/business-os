import fs from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import {
  MONEY_ORIGIN, adminCall, assertLoopback, ensureSettings, loadReady, selectRows, signInAs, type Row, type Seed,
} from '../support/moneyFixture'
import { addToCart, completeSale, lotLabel, openPos, setLinePrice, tapExact } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- walks of release 47, clicked like a person, checked in the stored rows.
 *
 *   cd frontend && npm run build
 *   node ../cloudflare/scripts/e2e-money-fixture.cjs                (a fresh fixture per browser project)
 *   E2E_SYSTEM=1 npx playwright test e2e/system/release-47-walks.spec.ts --project=desktop-chromium --workers=1
 *   (and --project=android-chromium for the phone size)
 *
 * Conflicts fill and category names with Undo, Undo of a 120-product bulk change after a second person's edit, Undo and
 * Redo of a small one, the two delete windows, phone sign-in with Telegram off and the privacy page, and an exchange's money back in riel.
 * Every name is made up. E2E_WALK_SHOTS=<folder> keeps a picture of every step.
 */

test.describe.configure({ mode: 'default' })

let seed: Seed
const SHOTS = process.env.E2E_WALK_SHOTS

test.beforeEach(async ({ page, request, isMobile }) => {
  assertLoopback()
  seed = (await loadReady(request)).seed
  if (!isMobile) await page.setViewportSize({ width: 1280, height: 800 })
  test.setTimeout(600_000)
})

/** A picture of the step, and a note when the page scrolls sideways. */
async function shot(page: Page, name: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  if (overflow > 1) test.info().annotations.push({ type: 'sideways', description: `${name}: ${overflow}px` })
  if (!SHOTS) return
  const dir = path.join(SHOTS, test.info().project.name)
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

/** Beside open details the list marks the one open row, and its rows show the same columns as its heading, all inside the list's own part. */
const listBeside = (page: Page) => page.evaluate(() => {
  const main = document.querySelector('main')!, edge = main.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(main).paddingRight)
  const shown = (nodes: Iterable<Element>) => [...nodes].filter((node) => node.getClientRects().length > 0)
  const table = shown(main.querySelectorAll('table'))[0], heads = table ? shown(table.querySelectorAll('thead th')) : []
  const rows = table ? shown(table.querySelectorAll('tbody tr')).filter((row) => !row.querySelector('td[colspan]') && row.querySelectorAll('td').length > 2) : []
  return {
    open: shown(main.querySelectorAll('[aria-current="true"]')).length,
    uneven: rows.filter((row) => shown(row.querySelectorAll('td')).length !== heads.length).length,
    cut: shown(table?.querySelectorAll('th, td') ?? []).filter((cell) => cell.getBoundingClientRect().right > edge + 1).map((cell) => (cell.textContent || '').slice(0, 20)),
  }
})

type Request = Parameters<typeof adminCall>[0]

async function call(request: Request, url: string, method: 'POST' | 'PUT', body: unknown): Promise<any> {
  const result = await adminCall(request, url, method, body)
  expect(result.status, `${method} ${url} ${JSON.stringify(result.body)}`).toBeLessThan(300)
  return result.body
}

async function makeProduct(request: Request, fields: Record<string, unknown>): Promise<number> {
  const body = await call(request, '/api/products', 'POST', { unit: 'pcs', selling_price_usd: 3, ...fields })
  return Number(body.id ?? body.product?.id)
}

const productRows = (request: Request, ids: number[]): Promise<Row[]> => selectRows(request,
  `SELECT id,name,brand,category,unit,barcode,is_active FROM products WHERE id IN(${ids.map(Number).join(',')}) ORDER BY id`)

const bare = (rows: Row[]) => rows.map(({ id, brand, category, unit }) => ({ id, brand: brand || '', category: category || '', unit: unit || '' }))

async function openConflicts(page: Page): Promise<void> {
  // A phone has no row of section tabs on the page: it opens the section by its address.
  const phone = (page.viewportSize()?.width ?? 1280) < 768
  await page.goto(`${MONEY_ORIGIN}/products${phone ? '#hub:products:duplicates' : ''}`)
  if (!phone) await page.getByRole('button', { name: /^Conflicts/ }).first().click()
  await expect(page.locator('[data-product-data-gaps]')).toBeVisible({ timeout: 60_000 })
}

/** A chip that does not fit the phone's row is under "...". */
async function pickChip(page: Page, kind: string, label: string): Promise<void> {
  const chip = page.locator(`[data-product-data-gap-kind="${kind}"]`)
  await expect(page.locator('[data-product-data-gap-kind]').first()).toBeVisible()
  // The row draws its buttons before it knows which fit: wait for this one or for "More".
  const more = page.locator('[data-product-data-gaps]').getByRole('button', { name: /^(More|\.\.\.|…)/ }).first()
  await expect(async () => expect(await chip.isVisible() || await more.isVisible()).toBe(true)).toPass()
  if (await chip.isVisible()) return chip.click()
  await more.click()
  await shot(page, `chips-more-${kind}`)
  await page.getByRole('button', { name: new RegExp(`^${label}`) }).or(page.getByRole('menuitem', { name: new RegExp(`^${label}`) }))
    .or(page.getByRole('menuitemcheckbox', { name: new RegExp(`^${label}`) })).filter({ visible: true }).first().click()
}

async function loadProposals(page: Page, file: unknown[]): Promise<void> {
  await page.locator('[data-product-proposals-menu]').click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByText('Load proposals', { exact: true }).click()
  await (await chooser).setFiles({ name: 'walk-proposals.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(file)) })
  await expect(page.getByText(`${file.length} lines loaded`, { exact: true })).toBeVisible()
}

test('the details of a sale, a product and a customer stand beside the list', async ({ page, request }) => {
  test.setTimeout(600_000) // some thirty page loads
  // A busy machine: the page itself says that the answer took too long, and a person presses Retry.
  await page.addLocatorHandler(page.getByText(/took longer than \d+s/).first(), () => page.getByRole('button', { name: 'Retry', exact: true }).first().click())
  for (const name of ['Walk Customer One', 'Walk Customer Two']) await call(request, '/api/customers', 'POST', { name, phone: name.endsWith('One') ? '012555001' : '012555002' })
  const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
  for (const label of ['Walk Shop Rent', 'Walk Water Bill']) await call(request, '/api/fees', 'POST', { fee_type: 'other', label, amount_usd: 12.5, amount_khr: 0, fee_date: today, branch_id: seed.branches[0].id, client_request_id: `walk-${label.replace(/ /g, '-')}-${Date.now()}` })
  await signInAs(page, 'admin', seed)
  for (const made of [1, 2]) {
    const product = seed.products[made - 1]
    await openPos(page, seed)
    await addToCart(page, product, product.lots[0], 1)
    await tapExact(page, 'usd')
    await completeSale(page, 'completed')
    await expect.poll(async () => (await selectRows(request, 'SELECT COUNT(*) AS n FROM sales'))[0].n).toBe(made)
    await page.waitForTimeout(2500) // the till has the answer
  }
  const sales = await selectRows(request, 'SELECT receipt_number FROM sales ORDER BY id')
  const pages: Array<[string, string, string, string]> = [
    ['sales', '/#hub:sales:sales', String(sales[0].receipt_number), String(sales[1].receipt_number)],
    ['products', '/products', seed.products[0].name, seed.products[1].name],
    ['inventory', '/inventory', seed.products[0].name, seed.products[1].name],
    ['contacts', '/contacts', 'Walk Customer One', 'Walk Customer Two'],
    ['expenses', '/fees', 'Walk Shop Rent', 'Walk Water Bill'],
  ]
  const seen: unknown[] = []
  for (const [width, height] of [[1024, 768], [1133, 744], [1440, 900]] as const) {
    await page.setViewportSize({ width, height })
    for (const [name, path_, first, second] of pages) {
      await page.goto(`${MONEY_ORIGIN}${path_}`)
      const list = page.locator('main')
      const panel = page.locator('body > .window-beside > :not(.beside-divider)')
      for (const row of [first, second]) {
        await list.getByText(row).filter({ visible: true }).first().click()
        await expect(panel, `${width} ${name} ${row}`).toBeVisible({ timeout: 15_000 })
        await expect(panel.getByText(row).first(), `${width} ${name} shows ${row}`).toBeVisible({ timeout: 15_000 })
      }
      await page.waitForTimeout(500)
      const main = await list.evaluate((node) => node.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(node).paddingRight))
      const box = (await panel.boundingBox())!
      const inner = await panel.evaluate((node) => node.scrollWidth - node.clientWidth)
      seen.push([width, name, Math.round(main), Math.round(box.x), Math.round(box.y + box.height), inner])
      const cut = await list.evaluate((node) => {
        const edge = node.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(node).paddingRight)
        return [...node.querySelectorAll('button')].filter((button) => {
          const box = button.getBoundingClientRect()
          const rail = button.closest('.chip-rail, .overflow-x-auto, .scroll-x-clean, table')
          return box.width > 0 && box.right > edge + 1 && !rail
        }).map((button) => (button.getAttribute('aria-label') || button.textContent || '').trim().slice(0, 40))
      })
      expect(cut, `${width} ${name}: nothing of the page is under the window`).toEqual([])
      expect(await listBeside(page), `${width} ${name}: the list`).toEqual({ open: 1, uneven: 0, cut: [] })
      await page.screenshot({ path: `${process.env.E2E_WALK_SHOTS || test.info().outputDir}/beside-${width}-${name}.png` })
      expect(box.x, `${width} ${name}`).toBeGreaterThanOrEqual(main)
      expect(box.y + box.height).toBeLessThanOrEqual(height)
      await panel.getByRole('button', { name: 'Close', exact: true }).first().click()
      await expect(panel).toHaveCount(0)
    }
  }
  console.log('BESIDE', JSON.stringify(seen))

  // Leaving the page or its section closes the details; they never stand over the next page.
  const panel = page.locator('body > .window-beside > :not(.beside-divider)')
  const main = page.locator('main')
  const open = async (path_: string, row: string) => {
    await page.goto(`${MONEY_ORIGIN}${path_}`)
    await main.getByText(row).filter({ visible: true }).first().click()
    await expect(panel).toBeVisible({ timeout: 15_000 })
  }
  const receipt = String(sales[0].receipt_number)
  await open('/#hub:sales:sales', receipt) // the page remembers its last section
  await page.locator('aside, nav').getByRole('button', { name: 'Products', exact: true }).filter({ visible: true }).first().click()
  await expect(main.getByText(seed.products[0].name).filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 })
  await expect(panel, 'another page').toHaveCount(0)
  await open('/contacts', 'Walk Customer One')
  await main.getByRole('button', { name: 'Suppliers', exact: true }).filter({ visible: true }).first().click()
  await expect(panel, 'another section').toHaveCount(0)
  await main.getByRole('button', { name: 'Customers', exact: true }).filter({ visible: true }).first().click() // the page remembers its last section
  await main.getByText('Walk Customer One').filter({ visible: true }).first().click()
  await expect(panel).toBeVisible()
  await main.getByRole('button', { name: 'Invoices', exact: true }).filter({ visible: true }).first().click()
  await expect(panel, 'a tab inside the section').toHaveCount(0)

  // Another product never shows what was opened for the one before (its receipts, amounts and costs).
  const productSales = async () => {
    await panel.locator('[data-product-report-chip="sales"]').click()
    const day = page.getByRole('button', { name: /^\d\d\/\d\d\/\d{4}/ }).filter({ visible: true }).last()
    await expect(day).toBeVisible({ timeout: 15_000 })
    return day
  }
  const [firstReceipt, secondReceipt] = sales.map((sale: { receipt_number: string }) => String(sale.receipt_number))
  await open('/products', seed.products[0].name)
  await (await productSales()).click()
  await expect(page.getByText(firstReceipt).first()).toBeVisible({ timeout: 15_000 })
  await page.keyboard.press('Escape')
  if (await page.getByText(firstReceipt).count()) await page.getByRole('button', { name: 'Close', exact: true }).last().click()
  await main.getByText(seed.products[1].name).filter({ visible: true }).first().click()
  await expect(panel.getByText(seed.products[1].name).first()).toBeVisible()
  const day = await productSales()
  await expect(page.getByText(firstReceipt), 'nothing of the product before').toHaveCount(0)
  await page.waitForTimeout(800) // an open list of the product before would show itself now
  await expect(page.getByText(firstReceipt), 'still nothing of the product before').toHaveCount(0)
  await day.click()
  await expect(page.getByText(secondReceipt).first()).toBeVisible({ timeout: 15_000 })

  // A change of stock on the page's Stock changes opens beside the list too.
  await page.goto(`${MONEY_ORIGIN}/products`)
  await main.getByRole('button', { name: 'Stock Changes', exact: true }).filter({ visible: true }).first().click()
  await main.getByText(seed.products[0].name).filter({ visible: true }).first().click()
  await expect(panel, 'stock change').toBeVisible({ timeout: 15_000 })
  await page.screenshot({ path: `${process.env.E2E_WALK_SHOTS || test.info().outputDir}/beside-1440-stock-change.png` })

  // The bell lies above the window, a scan goes to the page's search, and the window stays.
  await open('/#hub:sales:sales', receipt)
  await page.locator('[data-notification-bell], button[aria-label*="otification"]').filter({ visible: true }).first().click()
  const bell = page.locator('[data-notification-status]').first()
  await expect(bell).toBeVisible()
  expect(await bell.evaluate((node) => { const box = node.getBoundingClientRect(); const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return node.contains(top) || Boolean(top?.contains(node)) }), 'the bell is not under the window').toBe(true)
  await page.keyboard.press('Escape')
  await open('/#hub:sales:sales', receipt)
  const filled = (scope: typeof main) => scope.locator('input').evaluateAll((nodes) => nodes.map((node) => (node as HTMLInputElement).value).filter((value) => value.includes('20269999001')).length)
  // A scanner's keys come within 35 ms of each other; a busy test machine sometimes needs a second try.
  const scan = (scope: typeof main, why: string) => expect(async () => {
    await page.keyboard.type('20269999001')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(400)
    expect(await filled(scope), why).toBe(1)
  }).toPass({ timeout: 60_000 })
  await scan(panel, 'a sale has its own field for adding items')
  await expect(panel, 'a scan does not close the window').toBeVisible()
  await open('/products', seed.products[0].name)
  await scan(main, 'a product window has none: the scan is a search of the page')

  // Typed work holds the page: the press asks, and nothing is lost.
  await open('/#hub:sales:sales', receipt)
  await panel.getByRole('button', { name: 'Add delivery', exact: true }).click()
  await expect(page.locator('body > .window-beside-held')).toHaveCount(1)
  await page.mouse.click(300, 650)
  await expect(page.getByText('Discard unsaved changes?').first()).toBeVisible()
  await expect(panel).toBeVisible()
})

test('the other pages open their details beside the list too, and under it where there is no room', async ({ page, request, isMobile }) => {
  test.skip(isMobile, 'the widths are set here')
  const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
  await call(request, '/api/suppliers', 'POST', { name: 'Beside Supplier', phone: '012777009' })
  // A busy machine: the page itself says that the answer took too long, and a person presses Retry.
  await page.addLocatorHandler(page.getByText(/took longer than \d+s/).first(), () => page.getByRole('button', { name: 'Retry', exact: true }).first().click())
  const supplier = (await selectRows(request, "SELECT id FROM suppliers WHERE name='Beside Supplier'"))[0]
  for (const [name, percent] of [['three', 3], ['five', 5]]) await call(request, '/api/promotions/rules', 'POST', { title: `Beside ${name} percent`, rule_type: 'percent_off', percent_off: percent, scope_type: 'products', product_ids: [seed.products[0].id], is_active: 1, client_request_id: `beside-${name}-percent` })
  await call(request, '/api/inventory/fast-stock-in/commit', 'POST', { lines: [{ key: 'b1', wire: 'receive', body: {
    product_id: seed.products[0].id, branch_id: 1, quantity: 5, unit_cost_usd: 2, received_at: today, supplier_id: supplier.id, supplier_name: 'Beside Supplier', payment_status: 'paid', reason: 'Beside stock in', client_request_id: 'beside-stock-in',
  } }] })
  expect((await selectRows(request, "SELECT COUNT(*) AS n FROM inventory_movements WHERE reason='Beside stock in'"))[0].n, 'the stock-in is there').toBe(1)
  await call(request, '/api/branches/transfer', 'POST', { transfer_provenance_version: 1, productId: seed.products[0].id, fromBranchId: 1, toBranchId: 2, quantity: 1, batchId: seed.products[0].lots[0].id, reason: 'Beside move', client_request_id: 'beside-move' })
  await signInAs(page, 'admin', seed)
  const main = page.locator('main')
  const row = (text: string) => main.getByText(text).filter({ visible: true }).first().click()
  const places: Array<[string, string, string, () => Promise<void>]> = [
    ['promotions', '/promotions', 'Edit promotion', () => row('Beside three percent')],
    ['users', '/settings#hub:settings:users', seed.actors.cashier.name, () => row(seed.actors.cashier.name)],
    ['audit', '/review#hub:review:audit', 'Client Time', () => main.locator('li button[aria-expanded]').first().click()],
    ['transfers', '/branches#hub:branches:transfers', 'Beside move', () => main.locator('tr.table-row').filter({ visible: true }).first().click({ position: { x: 20, y: 12 } })],
    ['stock-in sessions', '/products#hub:products:stock_in_sessions', 'Beside Supplier', async () => {
      await main.getByRole('button', { name: /^Stock-in sessions$/i }).filter({ visible: true }).first().click()
      await row('Beside Supplier')
    }],
  ]
  for (const width of [1024, 1440, 1920, 820]) {
    await page.setViewportSize({ width, height: width < 1100 ? 768 : 900 })
    for (const [name, url, shows, open] of places) {
      await page.goto('about:blank')
      await page.goto(`${MONEY_ORIGIN}${url}`)
      await main.waitFor()
      await open()
      const panel = page.locator('.window-beside > :not(.beside-divider)').filter({ visible: true })
      if (width < 1024 && name === 'audit') { // its details stay under the row
        await expect(main.getByText(shows).first(), `${width} ${name}`).toBeVisible({ timeout: 15_000 })
        await expect(panel).toHaveCount(0)
        continue
      }
      await expect(panel.getByText(shows).first(), `${width} ${name}`).toBeVisible({ timeout: 15_000 })
      if (width < 1024) continue
      await page.waitForTimeout(400)
      const seen = await page.evaluate(() => {
        const win = document.querySelector('.window-beside')!, box = win.firstElementChild!.getBoundingClientRect(), list = document.querySelector('main')!
        const edge = list.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(list).paddingRight)
        const searches = [...list.querySelectorAll('input')].filter((input) => /search/i.test(`${input.id} ${input.placeholder}`) && input.getClientRects().length).map((input) => Math.round(input.getBoundingClientRect().width))
        return { covered: box.left < edge, dimmed: getComputedStyle(win).backgroundColor, inside: win.firstElementChild!.scrollWidth - win.firstElementChild!.clientWidth, sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth, narrowSearch: searches.filter((size) => size < 110) }
      })
      expect(seen, `${width} ${name}`).toEqual({ covered: false, dimmed: 'rgba(0, 0, 0, 0)', inside: 0, sideways: 0, narrowSearch: [] })
      expect(await listBeside(page), `${width} ${name}: the list`).toEqual({ open: 1, uneven: 0, cut: [] })
      await shot(page, `beside-${width}-${name.replaceAll(' ', '-')}`)
    }
  }

  // Another row takes the window over; the product names that arrive later are not typed work; typed work holds the list and a press on it asks.
  const panel = page.locator('.window-beside > :not(.beside-divider)').filter({ visible: true }), held = page.locator('.window-beside-held')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${MONEY_ORIGIN}/promotions`)
  await row('Beside three percent')
  await expect(panel.getByText(seed.products[0].name).first()).toBeVisible({ timeout: 15_000 })
  await expect(held, 'nothing is typed').toHaveCount(0)
  await row('Beside five percent')
  const title = panel.locator('input').first()
  await expect(title).toHaveValue('Beside five percent')
  await title.fill('Beside five percent, typed')
  await expect(held).toHaveCount(1)
  await page.mouse.click(300, 650)
  await expect(page.getByText('Discard unsaved changes?').first()).toBeVisible()
  await expect(title).toHaveValue('Beside five percent, typed')

  // A line of a session that is being edited opens on top of it.
  await page.goto('about:blank')
  await page.goto(`${MONEY_ORIGIN}/products#hub:products:stock_in_sessions`)
  await main.getByRole('button', { name: /^Stock-in sessions$/i }).filter({ visible: true }).first().click()
  await row('Beside Supplier')
  await panel.getByRole('button', { name: 'Edit', exact: true }).first().click()
  await panel.getByText(seed.products[0].name).filter({ visible: true }).first().click()
  const line = page.getByRole('heading', { name: seed.products[0].name })
  await expect(line).toBeVisible()
  expect(await line.evaluate((node) => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + 20, box.y + box.height / 2)) }), 'the line stands on top').toBe(true)
})

test('the shift history keeps its list at the left from 1024 px on, and below the shift takes its place', async ({ page, browser, isMobile }) => {
  test.skip(isMobile, 'the widths are set here')
  test.setTimeout(600_000)
  const till = await browser.newContext(), cashier = await till.newPage()
  await signInAs(cashier, 'cashier', seed)
  await openPos(cashier, seed)
  const gate = cashier.getByText('Register opening cash').first()
  if (await gate.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
    await cashier.getByLabel('Opening cash (USD)').fill('50')
    await cashier.getByLabel('Opening cash (KHR)').fill('200000')
    await cashier.getByRole('button', { name: 'Start shift' }).click()
    await expect(gate).toBeHidden()
  }
  await till.close()
  // A busy machine: the page itself says that the answer took too long, and a person presses Retry.
  await page.addLocatorHandler(page.getByText(/took longer than \d+s/).first(), () => page.getByRole('button', { name: 'Retry', exact: true }).first().click())
  await signInAs(page, 'admin', seed)
  for (const width of [1920, 1440, 1024, 768, 360]) {
    await page.setViewportSize({ width, height: width < 800 ? 780 : 900 })
    await page.goto('about:blank')
    await page.goto(`${MONEY_ORIGIN}/#hub:sales:sales`)
    await page.locator('main').getByRole('button', { name: 'Shift', exact: true }).filter({ visible: true }).first().click({ timeout: 60_000 })
    const win = page.getByRole('dialog').last(), list = win.locator('#shift-history-search')
    await win.locator('li button').first().click({ timeout: 20_000 })
    await win.locator('button.rounded-xl').first().click({ timeout: 20_000 })
    const shift = win.getByRole('heading', { name: 'Amendment record', exact: true })
    await expect(shift, String(width)).toBeVisible({ timeout: 20_000 })
    if (width < 1024) await expect(list).toBeHidden()
    else {
      const at = [(await list.boundingBox())!, (await shift.boundingBox())!]
      expect(at[0].x + at[0].width, `${width}: the list is left of the shift`).toBeLessThan(at[1].x)
      await win.getByRole('button', { name: 'Edit', exact: true }).first().click()
      await win.locator('textarea').filter({ visible: true }).first().fill('walk')
      await expect(win.locator('[inert] #shift-history-search'), 'typed work holds the list').toHaveCount(1)
    }
    expect(await win.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0)
    const broken = await win.evaluate((node) => [...node.querySelectorAll('dd')].filter((cell) => { const range = document.createRange(), text = cell.firstChild; if (!text || text.nodeType !== 3) return false; const word = /^[\d,.]+/.exec(text.textContent || ''); if (!word) return false; range.setStart(text, 0); range.setEnd(text, word[0].length); return range.getClientRects().length > 1 }).map((cell) => cell.textContent))
    expect(broken, `${width}: no amount breaks inside the number`).toEqual([])
    await shot(page, `shift-${width}`)
  }
})
