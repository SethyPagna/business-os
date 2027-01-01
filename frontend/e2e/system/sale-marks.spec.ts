import { expect, test } from '@playwright/test'
import { MONEY_ORIGIN, adminCall, assertLoopback, loadReady, selectRows, signInAs, type Seed } from '../support/moneyFixture'
import { addToCart, attachCustomer, completeSale, openPos } from '../support/posDriver'

/**
 * TIER "SYSTEM" -- the small marks of a sale, clicked like a person and checked in the stored rows.
 *
 *   cd frontend && npm run build && node ../cloudflare/scripts/e2e-money-fixture.cjs
 *   E2E_SYSTEM=1 npx playwright test e2e/system/sale-marks.spec.ts --project=desktop-chromium --workers=1
 *
 * Two Not Paid sales at the till by an administrator without a shift; one piece of the first comes back, everything of the second. The list and the
 * sale say "debt lowered by", the amount is worked out again from the rows, and the full return is confirmed. English and Khmer, 360 to 1920 px.
 * Every name is made up. E2E_WALK_SHOTS=<folder> keeps the pictures.
 */

let seed: Seed
const WORDS = {
  en: { part: 'Partial Return, debt lowered by', whole: 'Returned, debt lowered by', confirm: 'To confirm', shift: 'No shift' },
  km: { part: 'ប្រគល់ខ្លះ ប្រាក់ជំពាក់ថយចុះ', whole: 'បានប្រគល់ ប្រាក់ជំពាក់ថយចុះ', confirm: 'ត្រូវបញ្ជាក់', shift: 'គ្មានវេន' },
}

test('a return on a Not Paid sale, a full return to confirm, and a sale without a shift are marked', async ({ page, request, isMobile }) => {
  test.skip(isMobile, 'the widths are set here')
  test.setTimeout(420_000)
  assertLoopback()
  seed = (await loadReady(request)).seed
  const before = Number((await selectRows(request, 'SELECT COALESCE(MAX(id),0) AS n FROM sales'))[0].n)
  await page.setViewportSize({ width: 1280, height: 800 })
  await signInAs(page, 'admin', seed)
  const product = seed.products[1]
  for (const made of [1, 2]) {
    await openPos(page, seed)
    await addToCart(page, product, product.lots[0], 2)
    await attachCustomer(page, seed.customer.name)
    await completeSale(page, 'awaiting_payment')
    await expect.poll(async () => Number((await selectRows(request, `SELECT COUNT(*) AS n FROM sales WHERE id>${before}`))[0].n)).toBe(made)
    await page.waitForTimeout(2500) // the till has the answer
  }
  const sales = await selectRows(request, `SELECT id,receipt_number,total_usd FROM sales WHERE id>${before} ORDER BY id`)
  for (const [index, quantity] of [1, 2].entries()) {
    const sale = sales[index], item = (await selectRows(request, `SELECT id,product_id FROM sale_items WHERE sale_id=${Number(sale.id)}`))[0]
    const quote = await adminCall(request, '/api/returns/quote', 'POST', { sale_id: sale.id, items: [{ sale_item_id: item.id, quantity }] })
    expect(quote.status, JSON.stringify(quote.body)).toBe(200)
    const { customer_return_create_version: _c, customer_return_edit_version: _e, ...expected } = quote.body as Record<string, unknown>
    const made = await adminCall(request, '/api/returns', 'POST', { client_request_id: `marks-walk-${sale.id}`, money_precision_version: 1, sale_id: sale.id, reason: 'Marks walk', expected_quote: expected,
      items: [{ sale_item_id: item.id, product_id: item.product_id, quantity, stock_action: 'restock', branch_id: 1 }] })
    expect(made.status, JSON.stringify(made.body)).toBe(200)
  }
  // What left the debt, from the rows: the price of the pieces that came back.
  const moved = (await selectRows(request, `SELECT si.sale_id AS id, SUM(si.total_usd * ri.quantity / si.quantity) AS usd FROM return_items ri
    JOIN sale_items si ON si.id=ri.sale_item_id WHERE si.sale_id>${before} GROUP BY si.sale_id ORDER BY si.sale_id`)).map((row) => `$${Number(row.usd).toFixed(2)}`)
  const [part, whole] = sales.map((sale) => String(sale.receipt_number))

  const main = page.locator('main'), panel = page.locator('.window-beside > *')
  const open = async () => { await page.goto('about:blank'); await page.goto(`${MONEY_ORIGIN}/#hub:sales:sales`); await expect(main.getByText(part).filter({ visible: true }).first()).toBeVisible({ timeout: 60_000 }) }
  const switchLanguage = async () => { await page.setViewportSize({ width: 1440, height: 900 }); await page.locator('button').filter({ hasText: /^(EN|KM)$/ }).filter({ visible: true }).first().click(); await page.waitForTimeout(1500) }
  const shot = async (name: string) => { if (process.env.E2E_WALK_SHOTS) await page.screenshot({ path: `${process.env.E2E_WALK_SHOTS}/marks-${name}.png` }) }
  for (const lang of ['en', 'km'] as const) {
    if (lang === 'km') await switchLanguage()
    for (const width of [1920, 1440, 1024, 768, 360]) {
      await page.setViewportSize({ width, height: width < 800 ? 780 : 900 })
      await open()
      const marks = (mark: string) => main.locator(`[data-sale-mark="${mark}"]`).filter({ visible: true })
      await expect(marks('debt'), `${lang} ${width}`).toHaveText([new RegExp(`^${WORDS[lang].whole} \\${moved[1]}`), new RegExp(`^${WORDS[lang].part} \\${moved[0]}`)])
      await expect(marks('confirm')).toHaveText([WORDS[lang].confirm])
      await expect(marks('shift').first()).toHaveText(WORDS[lang].shift)
      const cut = await main.evaluate((node) => [...node.querySelectorAll('[data-sale-mark]')].filter((mark) => mark.getClientRects().length && mark.getBoundingClientRect().right > innerWidth).length)
      expect(cut, `${lang} ${width}: no mark is cut off`).toBe(0)
      const tall = await main.evaluate((node) => Math.max(...[...node.querySelectorAll('[data-sale-mark]')].map((mark) => mark.getBoundingClientRect().height)))
      expect(tall, `${lang} ${width}: a mark is two lines at most`).toBeLessThan(52)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
      await shot(`${lang}-${width}-list`)
    }
  }

  await switchLanguage()
  await page.setViewportSize({ width: 1440, height: 900 })
  await open()
  const stock = () => selectRows(request, 'SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id')
  const money = () => selectRows(request, `SELECT sale_status,total_usd,amount_paid_usd,amount_paid_khr FROM sales WHERE id=${Number(sales[1].id)}`)
  const was = { stock: await stock(), money: await money() }
  await main.locator('tr', { hasText: whole }).filter({ visible: true }).first().click({ position: { x: 300, y: 12 } })
  const button = panel.getByRole('button', { name: 'Confirm Return', exact: true })
  await expect(button).toBeVisible({ timeout: 20_000 })
  await shot('en-1440-open')
  await button.click()
  await expect(button).toHaveCount(0)
  await expect(main.locator('[data-sale-mark="confirm"]').filter({ visible: true })).toHaveCount(0)
  expect((await selectRows(request, `SELECT return_review_state AS state FROM sales WHERE id=${Number(sales[1].id)}`))[0].state).toBe('confirmed')
  expect({ stock: await stock(), money: await money() }, 'confirming changes no stock and no money').toEqual(was)
  await shot('en-1440-confirmed')

  // Shift history: from 1024 px the list stays and the shift stands at its right; below, the shift takes its place as before.
  const opened = await adminCall(request, '/api/shifts/open', 'POST', { branch_id: 1, opening_float_usd: 20, opening_float_khr: 0 })
  expect(opened.status, JSON.stringify(opened.body)).toBeLessThan(300)
  for (const width of [1920, 1440, 1024, 768, 360]) {
    await page.setViewportSize({ width, height: width < 800 ? 780 : 900 })
    await open()
    await main.getByRole('button', { name: 'Shift', exact: true }).filter({ visible: true }).first().click()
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
    await shot(`shift-${width}`)
  }
})
