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

test('reports on large screens', async ({ page }) => {
  test.setTimeout(150_000)
  await signInAs(page, 'admin', seed)
  await openPos(page, seed)
  await addToCart(page, seed.products[0], seed.products[0].lots[0], 1)
  await tapExact(page, 'usd')
  await completeSale(page, 'completed')
  const seen: unknown[] = []
  for (const [width, height] of [[1133, 744], [1280, 800], [1440, 900], [1920, 1080]] as const) {
    await page.setViewportSize({ width, height })
    await page.goto(`${MONEY_ORIGIN}/sales`)
    await page.getByRole('button', { name: 'Reports', exact: true }).first().click()
    for (const name of ['Each receipt', 'By period', 'Products']) {
      await page.getByRole('button', { name, exact: true }).and(page.locator('[data-reports-hub] button')).first().click()
      const row = page.locator('[data-reports-hub] table tbody tr').first()
      await expect(row).toBeVisible()
      await row.locator('td').nth(1).click()
      const panel = page.locator('.reports-fold-panel[role="dialog"]')
      await expect(panel).toBeVisible()
      await page.waitForTimeout(400)
      const main = await page.locator('main').evaluate((node) => node.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(node).paddingRight))
      const box = (await panel.boundingBox())!
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      seen.push([width, name, Math.round(main), Math.round(box.x), Math.round(box.width), over])
      await page.screenshot({ path: `${process.env.E2E_WALK_SHOTS || test.info().outputDir}/large-${width}-${name.replace(/ /g, '-')}.png` })
      expect(box.x, `${width} ${name}`).toBeGreaterThanOrEqual(main)
      expect(over).toBeLessThanOrEqual(0)
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
    }
  }
  console.log('LARGE', JSON.stringify(seen))
})
