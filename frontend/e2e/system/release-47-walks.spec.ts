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
  test.setTimeout(420_000)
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

test('1 conflicts: proposals, change one, untick one, save, undo', async ({ page, request }) => {
  const ids: number[] = []
  for (const name of ['Walk Gap Amber Oil', 'Walk Gap Birch Gel', 'Walk Gap Cedar Wash']) ids.push(await makeProduct(request, { name }))
  await makeProduct(request, { name: 'Walk Brand Holder', brand: 'Walk Fern', category: 'Walk Care' })
  await makeProduct(request, { name: 'Walk Brand Holder Two', brand: 'Walk Moss', category: 'Walk Bath' })
  const before = bare(await productRows(request, ids))

  await signInAs(page, 'admin', seed)
  await openConflicts(page)
  await loadProposals(page, ids.map(id => ({ id, brand: 'Walk Fern', brand_sure: true, category: 'Walk Care', category_sure: true })))
  await pickChip(page, 'no_brand', 'No brand')
  await pickChip(page, 'no_category', 'No category')
  const row = (i: number) => page.locator(`[data-product-fill-row="${ids[i]}"]`)
  await expect(row(2)).toBeVisible()
  await shot(page, '1a-proposals')
  const brand = row(1).getByRole('combobox', { name: /^Brand/ }).or(row(1).getByLabel(/^Brand:/)).first()
  await brand.fill('Walk Moss')
  await brand.blur()
  await row(2).getByRole('checkbox').uncheck()
  await shot(page, '1b-changed-unticked')
  await page.locator('[data-product-fill-button]').click()
  await shot(page, '1c-confirm')
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page.locator('[data-product-fill-done]')).toBeVisible()
  await shot(page, '1d-saved')
  const saved = bare(await productRows(request, ids))
  expect(saved.map(r => [r.brand, r.category])).toEqual([['Walk Fern', 'Walk Care'], ['Walk Moss', 'Walk Care'], ['', '']])
  await page.locator('[data-product-fill-undo]').click()
  await expect(page.getByText('Undone', { exact: true })).toBeVisible()
  await shot(page, '1e-undone')
  expect(bare(await productRows(request, ids))).toEqual(before)
})

test('2 category names: move two old names, promotion named, undo', async ({ page, request }) => {
  const old = [{ name: 'Walk Old Creams', color: '#e11d48' }, { name: 'Walk Old Soaps', color: '#059669' }]
  for (const c of [...old, { name: 'Walk New Creams', color: '#2563eb' }, { name: 'Walk New Soaps', color: '#7c3aed' }]) await call(request, '/api/categories', 'POST', c)
  const ids: number[] = []
  for (const [name, category] of [['Walk Name Cream A', old[0].name], ['Walk Name Cream B', old[0].name], ['Walk Name Soap A', old[1].name]]) {
    ids.push(await makeProduct(request, { name, category, brand: 'Walk Fern' }))
  }
  await call(request, '/api/promotions/rules', 'POST', {
    client_request_id: 'walk-cream-week-1', title: 'Walk Cream Week', rule_type: 'percent', percent_off: 10, min_quantity: 1, scope_type: 'category', category: old[0].name, is_active: true,
  })
  const categoryRows = () => selectRows(request, `SELECT name,color FROM categories WHERE name LIKE 'Walk %' ORDER BY name`)
  const before = await categoryRows()
  const productsBefore = bare(await productRows(request, ids))

  await signInAs(page, 'admin', seed)
  await openConflicts(page)
  await loadProposals(page, [
    [ids[0], old[0].name, 'Walk New Creams', 'sure', ''], [ids[1], old[0].name, 'Walk New Creams', 'sure', ''],
    [ids[2], old[1].name, 'Walk New Soaps', 'sure', ''],
  ])
  await pickChip(page, 'names', 'Category names')
  await expect(page.locator('[data-product-name-group]')).toHaveCount(2)
  await shot(page, '2a-names')
  await page.locator('[data-product-names-button]').click()
  await expect(page.locator('[data-product-fill-promo]')).toContainText('Walk Cream Week')
  await shot(page, '2b-confirm-promotion')
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(page.locator('[data-product-fill-done]')).toBeVisible()
  await shot(page, '2c-saved')
  expect(bare(await productRows(request, ids)).map(r => r.category)).toEqual(['Walk New Creams', 'Walk New Creams', 'Walk New Soaps'])
  expect((await categoryRows()).map(r => r.name)).toEqual(['Walk New Creams', 'Walk New Soaps'])
  await page.locator('[data-product-fill-undo]').click()
  await expect(page.getByText('Undone', { exact: true })).toBeVisible()
  await shot(page, '2d-undone')
  expect(bare(await productRows(request, ids))).toEqual(productsBefore)
  expect(await categoryRows()).toEqual(before)
})

/** Rows with one brand, under shared names: the list pages by name, so one page holds them all. */
async function makeBulk(request: Request, word: string, names: number): Promise<number[]> {
  const ids: number[] = []
  for (let n = 0; n < names; n += 1) {
    const name = `${word} ${String(n).padStart(2, '0')}`
    for (let row = 1; row <= 6; row += 1) ids.push(await makeProduct(request, { name, brand: 'Walk Before', barcode: `${word.length}${names}${String(n).padStart(4, '0')}${row}`, allow_duplicate_name: true }))
  }
  return ids
}

async function brandCounts(request: Request, ids: number[]): Promise<Record<string, number>> {
  const count: Record<string, number> = {}
  for (const row of await productRows(request, ids)) count[row.brand] = (count[row.brand] || 0) + 1
  return count
}

/** Search, long press, select all, Info, a new brand, Apply, Save. */
async function bulkBrand(page: Page, request: Request, word: string, ids: number[]): Promise<void> {
  await page.goto(`${MONEY_ORIGIN}/products`)
  await page.getByPlaceholder(/search/i).first().fill(word)
  const first = page.getByText(`${word} 00`).filter({ visible: true }).first()
  await expect(first).toBeVisible({ timeout: 60_000 })
  // A list that still moves under the finger takes no long press: press again, as a person does.
  const all = page.getByRole('checkbox').filter({ visible: true }).first()
  await expect(async () => {
    if (!(await all.isVisible())) await first.click({ delay: 900 })
    await expect(all).toBeVisible({ timeout: 2000 })
  }).toPass({ timeout: 60_000 })
  await all.check()
  await page.getByRole('button', { name: /^Info$|^Basic info$/i }).first().click()
  await page.getByPlaceholder('Leave blank to keep').last().fill('Walk After')
  await page.getByRole('button', { name: `Apply to ${ids.length} products` }).click()
  await shot(page, `3-${ids.length}-confirm`)
  await page.getByRole('button', { name: 'Save', exact: true }).last().click()
  await expect.poll(async () => (await brandCounts(request, ids))['Walk After'], { timeout: 240_000, intervals: [3000] }).toBe(ids.length)
  await expect(page.getByText(`Updated ${ids.length} products`).first()).toBeVisible({ timeout: 120_000 })
}

/** The line of one action in the History menu: its name ends with what a press does. */
async function pressHistory(page: Page, count: number, press: 'Undo' | 'Redo'): Promise<void> {
  await page.getByRole('button', { name: 'History', exact: true }).first().click()
  const line = page.getByRole('button', { name: new RegExp(`Update ${count} products\\s*${press}$`) })
  await expect(line, `${press} is offered for the ${count}-product change`).toBeVisible({ timeout: 30_000 })
  await expect(line).toBeEnabled()
  await shot(page, `3-${count}-history-${press}`)
  await line.click()
}

test('3 undo of a 120-product bulk change keeps a second person\'s edit', async ({ page, request }) => {
  const ids = await makeBulk(request, 'Quartzjar', 20)
  await call(request, '/api/users', 'POST', { username: 'walk_second', name: 'Walk Second Person', password: seed.password, role_id: seed.actors.admin.id, currentPassword: seed.password })
  await signInAs(page, 'admin', seed)
  await bulkBrand(page, request, 'Quartzjar', ids)

  const second = await request.post(`${MONEY_ORIGIN}/api/auth/login`, {
    headers: { 'sec-fetch-site': 'same-origin' }, data: { username: 'walk_second', password: seed.password, organizationId: (await loadReady(request)).organizationId },
  })
  expect(second.status(), await second.text()).toBe(200)
  const [row] = await selectRows(request, 'SELECT * FROM products WHERE id=?', [ids[43]])
  const edit = await request.put(`${MONEY_ORIGIN}/api/products/${ids[43]}`, {
    headers: { 'sec-fetch-site': 'same-origin' }, data: { name: row.name, brand: 'Walk Third', expected_updated_at: row.updated_at, updated_at: row.updated_at },
  })
  expect(edit.status(), await edit.text()).toBe(200)

  await pressHistory(page, ids.length, 'Undo')
  const named = page.getByText(new RegExp(`Changed by someone else and kept:.*${row.name}`)).first()
  await expect(named, 'the product left alone is named').toBeVisible({ timeout: 240_000 })
  await shot(page, '3-120-kept-named')
  await expect.poll(() => brandCounts(request, ids), { timeout: 240_000, intervals: [3000] }).toEqual({ 'Walk Before': 119, 'Walk Third': 1 })
})

test('3b undo and redo of a 6-product bulk change', async ({ page, request }) => {
  const ids = await makeBulk(request, 'Onyxpot', 1)
  await signInAs(page, 'admin', seed)
  await bulkBrand(page, request, 'Onyxpot', ids)
  await pressHistory(page, ids.length, 'Undo')
  await expect.poll(() => brandCounts(request, ids), { timeout: 60_000 }).toEqual({ 'Walk Before': 6 })
  await shot(page, '3-6-undone')
  await page.keyboard.press('Escape')
  await pressHistory(page, ids.length, 'Redo')
  await expect.poll(() => brandCounts(request, ids), { timeout: 60_000 }).toEqual({ 'Walk After': 6 })
  await shot(page, '3-6-redone')
})

test('4 delete window: with stock it cannot be undone, without stock Undo works', async ({ page, request }) => {
  const stocked = seed.products[3]
  const empty = await makeProduct(request, { name: 'Walk Empty Jar' })
  await signInAs(page, 'admin', seed)
  const openDelete = async (name: string) => {
    await page.goto(`${MONEY_ORIGIN}/products`)
    await page.getByPlaceholder(/search/i).first().fill(name)
    await page.getByRole('button', { name: `Copy: ${name}` }).or(page.getByText(name, { exact: true })).filter({ visible: true }).first().click()
    await shot(page, `4-detail-${name.replace(/\W+/g, '-')}`)
    await page.getByRole('button', { name: /^Edit/ }).first().click()
    await page.getByRole('button', { name: /^Delete/ }).last().click()
    await expect(page.locator('#delete-confirm-reason')).toBeVisible()
  }
  await openDelete(stocked.name)
  await expect(page.getByText('This cannot be undone.')).toBeVisible()
  await shot(page, '4a-with-stock')
  await page.keyboard.press('Escape')

  await openDelete('Walk Empty Jar')
  await expect(page.getByText(/you can undo this/i)).toBeVisible()
  await expect(page.getByText('This cannot be undone.')).toHaveCount(0)
  await page.locator('#delete-confirm-reason').fill('Walk reason')
  await page.locator('#delete-confirm-reason').blur()
  await shot(page, '4b-without-stock')
  await page.getByRole('button', { name: 'Delete', exact: true }).last().click()
  const active = async () => Number((await productRows(request, [empty]))[0]?.is_active ?? 0)
  await expect.poll(active).toBe(0)
  await shot(page, '4c-deleted')
  await page.getByRole('button', { name: 'History', exact: true }).first().click()
  await shot(page, '4c-history')
  await page.getByRole('button', { name: /Walk Empty Jar\s*Undo$/ }).click()
  await shot(page, '4d-undo-pressed')
  if (await page.getByRole('dialog').count()) await page.getByRole('button', { name: /^(Confirm|Undo)$/ }).last().click()
  await expect.poll(async () => (await selectRows(request, "SELECT COUNT(*) AS n FROM products WHERE name='Walk Empty Jar' AND is_active=1"))[0].n, { timeout: 60_000 }).toBe(1)
  await expect(page.getByText('Walk Empty Jar').filter({ visible: true }).first(), 'the searched list shows it again without a reload').toBeVisible({ timeout: 30_000 })
  await shot(page, '4e-restored')
})

test('5 website: Telegram off, phone and password, privacy in two languages', async ({ page, request }) => {
  await ensureSettings(request, { exchange_rate: '4000' })
  await call(request, '/api/settings', 'POST', { customer_portal_telegram_signin_enabled: 'false', customer_portal_signup_enabled: 'true' })
  await page.route('**/*', route => new URL(route.request().url()).origin === MONEY_ORIGIN ? route.continue() : route.abort())
  const openAccount = async () => {
    await page.goto(`${MONEY_ORIGIN}/shop`)
    await page.getByRole('button', { name: /^(Account|គណនី)$/ }).click({ timeout: 60_000 })
  }
  await openAccount()
  await expect(page.getByRole('dialog').locator('input[type="password"]').first()).toBeVisible()
  await shot(page, '5b-account')
  await expect(page.getByRole('button', { name: /Telegram/i })).toHaveCount(0)

  const phone = '012999321'
  const password = 'walk-customer-pass-1'
  const signup = await request.post(`${MONEY_ORIGIN}/api/portal/auth/signup`, {
    headers: { 'sec-fetch-site': 'same-origin', origin: MONEY_ORIGIN }, data: { name: 'Walk Shopper', phone, password, consent: true, consentLocale: 'en', ageConfirmed: true },
  })
  expect(signup.status(), await signup.text()).toBe(200)
  await openAccount()
  const boxes = page.getByRole('dialog').locator('input:not([type="password"]):not([type="checkbox"])')
  await boxes.nth(0).fill('Walk Shopper')
  await boxes.nth(1).fill(phone)
  await page.getByRole('dialog').getByRole('checkbox').check()
  await page.getByRole('dialog').locator('input[type="password"]').first().fill(password)
  await shot(page, '5c-filled')
  const answered = page.waitForResponse(r => r.url().includes('/api/portal/auth/signin'))
  await page.getByRole('dialog').locator('input[type="password"]').first().press('Enter')
  expect((await answered).status()).toBe(200)
  await expect(page.getByText('Walk Shopper').first()).toBeVisible()
  await shot(page, '5d-signed-in')

  await page.goto(`${MONEY_ORIGIN}/shop?legal=privacy`)
  await expect(page.getByText(/ឯកជនភាព/).first()).toBeVisible({ timeout: 60_000 })
  await shot(page, '5e-privacy-km')
  await page.getByRole('button', { name: /^(Close|បិទ)$/ }).first().click()
  const more = page.getByRole('button', { name: /^(More|ច្រើនទៀត)$/ })
  if (await more.isVisible()) await more.click()
  await page.getByRole('button', { name: /^(Language|ភាសា)/ }).or(page.getByRole('menuitem', { name: /^(Language|ភាសា)/ })).first().click()
  await shot(page, '5f-language-menu')
  const english = page.getByRole('button', { name: /English/ }).or(page.getByRole('menuitem', { name: /English/ })).or(page.getByRole('option', { name: /English/ })).first()
  if (await english.isVisible()) await english.click()
  await page.goto(`${MONEY_ORIGIN}/shop?legal=privacy`)
  await expect(page.getByText(/Privacy Policy/i).first()).toBeVisible()
  await shot(page, '5g-privacy-en')
})

test('6 exchange: $20.00 back at a sale rate of 4,080 is 81,600 riel', async ({ page, request }) => {
  await ensureSettings(request, { exchange_rate: '4080' })
  const rose = seed.products[0]
  const soap = seed.products[3]
  await signInAs(page, 'admin', seed)
  await openPos(page, seed)
  await addToCart(page, rose, rose.lots[0], 1)
  await setLinePrice(page, rose.name, '22.20')
  await tapExact(page, 'usd')
  await completeSale(page, 'completed')
  await expect.poll(async () => (await selectRows(request, 'SELECT COUNT(*) AS n FROM sales'))[0].n).toBe(1)
  const [sale] = await selectRows(request, 'SELECT * FROM sales')
  expect(Number(sale.exchange_rate)).toBe(4080)
  // Today's shop rate differs from the sale's, so the figure shows which one was used.
  await ensureSettings(request, { exchange_rate: '4100' })

  await page.goto(`${MONEY_ORIGIN}/returns`)
  await page.getByRole('button', { name: 'Add Return', exact: true }).first().click()
  await shot(page, '6a-new-return')
  const search = page.getByPlaceholder('Search by receipt number or sale ID')
  await search.fill(String(sale.receipt_number))
  await search.press('Enter')
  await expect(page.getByText(rose.name).first()).toBeVisible()
  await shot(page, '6b-found')
  await page.getByRole('button', { name: 'Select all', exact: true }).click()
  const product = page.getByRole('textbox', { name: /Search another product/ })
  await product.fill(soap.name)
  await product.press('Enter')
  await page.getByRole('button', { name: new RegExp(soap.name) }).first().click()
  await shot(page, '6c-replacement')
  await page.getByRole('button', { name: /^Choose a received date/ }).last().click()
  await shot(page, '6c2-lots')
  await page.getByRole('button', { name: new RegExp(`^${lotLabel(soap.lots[0])}`), disabled: false }).click()
  await page.getByRole('button', { name: /^(Add|Selling price)/ }).last().click()
  await shot(page, '6d-added')
  await page.getByRole('button', { name: /^Review( ·|$)/ }).click()
  await expect(page.locator('[data-section="exchange-net"]')).toContainText('$20.00', { timeout: 60_000 })
  await page.getByRole('radio', { name: /៛|81/ }).click()
  await expect(page.getByRole('radio', { name: /81,?600/ })).toHaveAttribute('aria-checked', 'true')
  await page.locator('[data-section="exchange-net"]').scrollIntoViewIfNeeded()
  await shot(page, '6e-review-riel')
  await page.getByRole('button', { name: 'Confirm', exact: true }).last().click()
  await expect.poll(async () => (await selectRows(request, 'SELECT COUNT(*) AS n FROM returns'))[0].n, { timeout: 60_000 }).toBe(1)
  await expect(page.getByText(String(sale.receipt_number)).filter({ visible: true }).first(), 'the new return is on the list without a reload').toBeVisible({ timeout: 30_000 })
  await shot(page, '6f-done')
  const rows = [...await selectRows(request, 'SELECT * FROM returns'), ...await selectRows(request, 'SELECT * FROM sales ORDER BY id')]
  const stored = rows.flatMap((r, i) => Object.entries(r).filter(([, v]) => Number(v) === 81600 || String(v).includes('81600')).map(([k]) => `${i === 0 ? 'returns' : 'sales#' + i}.${k}`))
  console.log('81600 is stored in', stored)
  expect(stored.length, JSON.stringify(rows)).toBeGreaterThan(0)
})
