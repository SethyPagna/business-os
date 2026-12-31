import { expect, test, type Browser, type Locator, type Page, type Route, type TestInfo } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { ADMIN_ORIGIN, seedDeviceSettings } from './support/harness'
import { answerReasons, sayCauses } from './support/countCauses'
import { shown } from './support/shown'
import { ROLES, type RoleDef } from './support/roleMatrix'
import { openAsRole, type RoleSession } from './support/roleSession'

// Every submitted count waits for approval (a124): an employee submits a plain count (no task), is told it waits; an approver finds it on the Tasks page,
// opens it, sees every counted figure (the differing line first) in the Approve dialog, approves, is asked AGAIN to set stock for the differing line, and sets it.
// A count whose lines all match ends with one toast and no second dialog. The /api answers are page.route() handlers that follow the Worker's contract
// (docs in HANDOVER-a124): this proves what the screen shows and sends, not the Worker.
test.use({ serviceWorkers: 'block' })

const EN = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const role = (id: string) => ROLES.find(entry => entry.id === id) as RoleDef
const ADMIN = role('admin')
const EMPLOYEE = role('employee')

const NOW = '2026-12-10T03:00:00.000Z'
const PRODUCTS = [11, 12]
const STOCK = 8
const refusal = (code: string) => ({ success: false, error: code, code })

class World {
  submissions: Array<Record<string, any>> = []
  approves: string[] = []
  sets: Array<Record<string, any>> = []
  state: 'waiting' | 'approved' = 'waiting'
  /** What the count of product 12 says: 3 differs from the stock of 8, 8 matches it. */
  counted12 = 3
  /** The count's revision as the detail read sends it; the approve body must carry it (expectedRevision). */
  revision = 1
  /** One approval is answered "the count changed": the count moves to revision 2 with product 12 counted 5. */
  changeOnFirstApprove = false
  approveBodies: Array<Record<string, any>> = []
  /** The stock of product 12: a Set after the approval moves it to the counted figure. */
  stock12 = STOCK

  /** The latest count of each product as the overlay sends it: waiting until the approve, approved after; Before is the stock the count was made against. */
  overlayCheck(id: number) {
    if (this.submissions.length === 0) return {}
    const counted = id === 12 ? this.counted12 : STOCK
    return { check: { state: counted === STOCK ? 'ok' : 'issue', counted_quantity: counted, seen_quantity: STOCK, approval: this.state, before_quantity: STOCK, note: null, by: 'sok', at: NOW, session_id: 'sub-1', revision: 1 } }
  }

  summary() {
    const counted = this.submissions.length > 0
    return { ok: 0, issue: 0, waiting: counted && this.state === 'waiting' ? PRODUCTS.length : 0, not_checked: counted ? 0 : PRODUCTS.length, total: PRODUCTS.length, days: [] }
  }
  review() { return { state: this.state, waiting_at: NOW, approved_at: this.state === 'approved' ? NOW : null, can_approve: this.state === 'waiting' } }
  session(id = 'sub-1') {
    return { id, branch_id: 1, created_by: 7, title: '', status: 'closed', revision: this.revision, started_at: NOW, updated_at: NOW, closed_at: NOW, scope: { membership: 'submission' }, branch_name: 'Main shop', creator_name: 'sok',
      progress: { total: 2, done: this.counted12 === STOCK ? 2 : 1, issue: this.counted12 === STOCK ? 0 : 1, unstarted: 0 }, review: this.review(), can_edit: false }
  }
  items() {
    return PRODUCTS.map(id => {
      const counted = id === 12 ? this.counted12 : STOCK
      return { product_id: id, state: counted === STOCK ? 'done' : 'issue', counted_quantity: counted, baseline_quantity: STOCK, current_quantity: STOCK, reason: null, revision: 1, superseded: false, product_snapshot: { id, name: `Count product ${id}` } }
    })
  }
  units(all = false) {
    // What the counter said of a line travels with its unit, as the server sends it.
    const said = (id: number) => { const line = (this.submissions.at(-1)?.lines as Array<{ productId: number; stock_reason?: string; note?: string }> | undefined)?.find(row => row.productId === id); return line?.stock_reason ? { stock_reason: line.stock_reason, note: line.note } : {} }
    const unit = (id: number) => { const counted = id === 12 ? this.counted12 : STOCK; const lands = counted !== STOCK; return { product_id: id, name: `Count product ${id}`, scope: 'branch', batch_id: lands ? 900 + id : null, received_at: lands ? '2026-11-01' : null, counted, stock_now: STOCK, seen: STOCK, counted_at: NOW, moved_since_count: false, differs: counted !== STOCK, ...said(id) } }
    return PRODUCTS.map(unit).filter(row => all || row.differs)
  }
}

async function attach(page: Page, world: World, approver: boolean): Promise<void> {
  await answerReasons(page)
  await page.route('**/api/branches**', route => route.request().method() === 'GET' ? route.fulfill({ json: [{ id: 1, name: 'Main shop', is_active: 1 }] }) : route.fallback())
  await page.route('**/api/inventory/adjust', async (route: Route) => { world.sets.push(route.request().postDataJSON() as Record<string, any>); world.stock12 = Number((route.request().postDataJSON() as Record<string, any>).quantity); return route.fulfill({ json: { success: true } }) })
  await page.route('**/api/inventory-checks/**', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/inventory-checks', '')
    const method = request.method()
    if (method === 'POST' && path === '/submissions') {
      world.submissions.push(request.postDataJSON() as Record<string, any>)
      return route.fulfill({ json: { item: world.session(), receipt: { id: 'r-sub' }, created: true } })
    }
    if (method === 'POST' && path === '/sessions/sub-1/approve') {
      const body = request.postDataJSON() as Record<string, any>
      world.approveBodies.push(body)
      if (world.changeOnFirstApprove && body.expectedRevision === 1) {
        world.changeOnFirstApprove = false; world.revision = 2; world.counted12 = 5
        return route.fulfill({ status: 409, json: refusal('inventory_check_count_changed') })
      }
      world.approves.push(path); world.state = 'approved'
      return route.fulfill({ json: { item: { id: 'sub-1', branch_id: 1 }, receipt: { id: 'r-ap' }, approved: true } })
    }
    if (method === 'GET' && path === '/sessions/sub-1/units') return route.fulfill({ json: { units: world.units(url.searchParams.get('all') === '1') } })
    if (method === 'GET' && path === '/sessions/sub-1') return route.fulfill({ json: { item: world.session(), items: world.items() } })
    if (method === 'GET' && path === '/sessions' && url.searchParams.get('view') === 'outside') {
      const count = world.submissions.length ? [world.session()] : []
      const waiting = world.state === 'waiting'
      return route.fulfill({ json: { view: 'outside', active: waiting ? count : [], items: waiting ? [] : count, total: waiting ? 0 : count.length, page: 1, pageSize: 20 } })
    }
    if (method === 'GET' && path === '/sessions') {
      const items = [world.session()]
      return route.fulfill({ json: { items, total: items.length, page: 1, pageSize: 20, totalPages: 1, ...(approver ? { count_approval: true } : {}) } })
    }
    // Like the Worker: several branches asked, several named in the answer. The page asks for all of them when it is opened before the list has chosen one.
    const asked = (url.searchParams.get('branchId') || '1').split(',').map(Number)
    if (method === 'GET' && path === '/tasks') return route.fulfill({ json: { branchId: asked[0], ...(asked.length > 1 ? { branchIds: asked } : {}), version: 'v1', items: [], closed: { page: 1, pageSize: 5, more: false }, capabilities: { issue: false, work: true, approve: false, maxProducts: 500, maxOpenTasks: 30 } } })
    if (method === 'GET' && (path === '/list' || path === '/products')) {
      if (path === '/products' && url.searchParams.get('sessionId')) {
        const items = PRODUCTS.map(id => ({ id, name: `Count product ${id}`, quantity: STOCK, check_status: 'checked' }))
        return route.fulfill({ json: { items, total: items.length, page: 1, pageSize: 20, totalPages: 1, branches: [{ id: 1, name: 'Main shop' }], simple: true, summary: { ok: items.length, issue: 0, not_checked: 0, total: items.length }, facets: { brands: [], categories: [] } } })
      }
      if (path === '/products') return route.fulfill({ status: 404, json: refusal('not_found') })
      const items = PRODUCTS.map(id => ({ id, name: `Count product ${id}`, unit: 'pcs', barcode: `BC${id}`, stock_quantity: id === 12 ? world.stock12 : STOCK, branch_stock: [{ branch_id: 1, branch_name: 'Main shop', quantity: id === 12 ? world.stock12 : STOCK }] }))
      return route.fulfill({ json: { wired: true, projected: false, items, total: items.length, page: 1, pageSize: 20, totalPages: 1, overlay_ids: 150, capabilities: { productsPerSubmission: 500 },
        summary: world.summary() } })
    }
    if (method === 'GET' && path === '/overlay') {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number)
      return route.fulfill({ json: { items: ids.map(id => ({ product_id: id, last_change_at: null, ...world.overlayCheck(id) })), summary: world.summary() } })
    }
    return route.fallback()
  })
}

type Opened = { session: RoleSession; page: Page }
const phoneNow = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768
async function openAs(browser: Browser, testInfo: TestInfo, who: RoleDef, world: World, approver: boolean, language: 'en' | 'km' = 'en'): Promise<Opened> {
  const session = await openAsRole(browser, testInfo.project.name, who)
  const page = session.page
  if (language === 'km') await seedDeviceSettings(session.context, ADMIN_ORIGIN, { language })
  await attach(page, world, approver)
  await session.context.addInitScript(({ origin }) => {
    if (window.location.origin !== origin) return
    try { window.localStorage.setItem('bos_ios_install_hint_dismissed', String(Date.now())) } catch { /* blocked storage */ }
  }, { origin: ADMIN_ORIGIN })
  return { session, page }
}

async function openInventory(page: Page): Promise<void> {
  if (!phoneNow(page)) await page.locator('aside [data-bos-nav-id="inventory"]').click()
  else {
    await page.locator('button[aria-controls="mobile-nav-layer"]').click()
    await page.locator('#mobile-nav-layer [data-bos-nav-id="inventory"]').click()
    await page.locator('#mobile-nav-layer [data-bos-section^="inventory:"]').first().click()
  }
  await expect(page).toHaveURL(/\/inventory/)
}
/** The Tasks page lists the counts too. */
async function openCounts(page: Page, tasksLabel: string = EN.inventory_check_tasks, alreadyInInventory = false): Promise<void> {
  if (!alreadyInInventory) await openInventory(page)
  if (phoneNow(page)) {
    await page.locator('button[aria-controls="mobile-nav-layer"]').click()
    await page.locator('#mobile-nav-layer [data-bos-section="inventory:tasks"]').click()
  } else {
    await page.getByRole('main').getByRole('button', { name: new RegExp(`^${tasksLabel}$`) }).first().click()
  }
  const branchChip = page.getByRole('button', { name: 'Shop', exact: true })
  if (await branchChip.first().waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await branchChip.first().click()
}

const row = (page: Page, id: number): Locator => page.locator(`[data-inventory-check-row="${id}"]`)
const dialog = (page: Page): Locator => page.getByRole('dialog')
const confirm = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).click()

async function employeeSubmits(browser: Browser, testInfo: TestInfo, world: World): Promise<void> {
  const { session, page } = await openAs(browser, testInfo, EMPLOYEE, world, false)
  await openInventory(page)
  await expect(row(page, 11)).toBeVisible({ timeout: 30_000 })
  await row(page, 11).locator('[data-check-count]').fill(String(STOCK))
  await row(page, 12).locator('[data-check-count]').fill(String(world.counted12))
  await sayCauses(page)
  await page.locator('[data-selection-action="submit"]').click()
  await confirm(page, EN.inventory_check_submit)
  await expect.poll(() => world.submissions.length).toBe(1)
  expect(world.submissions[0].taskId, 'an ordinary count names no task').toBeUndefined()
  await expect(page.getByText(shown(EN.inventory_check_submitted_waiting)).first()).toBeVisible()
  await session.close()
}

/** The count's row opens its sheet; Details opens the count itself. */
async function openCount(page: Page): Promise<void> {
  await page.locator('[data-inventory-check-count="sub-1"] [data-task-action="more"]').click()
  await page.locator('[data-count-details="sub-1"] [data-task-action="details"]').click()
}

async function approverOpensCount(browser: Browser, testInfo: TestInfo, world: World): Promise<Opened> {
  const opened = await openAs(browser, testInfo, ADMIN, world, true)
  await openCounts(opened.page)
  const item = opened.page.locator('[data-inventory-check-count="sub-1"]')
  await expect(item.locator('[data-task-waiting]'), 'the waiting count wears the waiting chip').toBeVisible({ timeout: 30_000 })
  await openCount(opened.page)
  await expect(opened.page.locator('[data-count-approval="waiting"]')).toBeVisible()
  return opened
}

test.describe('Count approval', () => {
  test('a differing count: submit waits, the approver sees every figure, approves, is asked again to set, sets', async ({ browser }, testInfo) => {
    const world = new World()
    await employeeSubmits(browser, testInfo, world)
    const { session, page } = await approverOpensCount(browser, testInfo, world)
    await page.locator('[data-count-approval="waiting"]').getByRole('button', { name: EN.inventory_check_task_approve, exact: true }).click()
    await expect(dialog(page).getByText(EN.inventory_check_count_approve_review_title)).toBeVisible()
    await expect(dialog(page)).toContainText('2 counted · 1 differ')
    const lines = await dialog(page).locator('dd').allInnerTexts()
    expect(lines.map(text => text.replace(/\s+/g, ' ').trim()).filter(Boolean)).toEqual(['Main shop', 'Counted 3 · Now 8', 'Counted 8 · Now 8'])
    await confirm(page, EN.inventory_check_task_approve)
    await expect.poll(() => world.approves.length).toBe(1)
    await expect(dialog(page).getByText(EN.inventory_check_task_set_title)).toBeVisible()
    expect(world.sets, 'approving alone sets no stock').toHaveLength(0)
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(1)
    expect(world.sets[0]).toMatchObject({ type: 'set', productId: 12, branchId: 1, batchId: 912, quantity: 3, expectedBranchQuantity: STOCK, stock_reason: 'Correction', reason: `${EN.inventory_check_fix_stock_reason}: Counted again` })
    await session.close()
  })

  test('a count that changed while the dialog was open: refused with the revision it opened on, the dialog opens again with the new figures', async ({ browser }, testInfo) => {
    const world = new World()
    world.changeOnFirstApprove = true
    await employeeSubmits(browser, testInfo, world)
    const { session, page } = await approverOpensCount(browser, testInfo, world)
    await page.locator('[data-count-approval="waiting"]').getByRole('button', { name: EN.inventory_check_task_approve, exact: true }).click()
    await expect(dialog(page)).toContainText('Counted 3')
    await confirm(page, EN.inventory_check_task_approve)
    await expect.poll(() => world.approveBodies.length).toBe(1)
    expect(world.approveBodies[0]).toMatchObject({ expectedRevision: 1 })
    await expect(dialog(page).getByText(EN.inventory_check_count_approve_review_title)).toBeVisible()
    await expect(dialog(page)).toContainText('Counted 5')
    expect(world.approves, 'the refused approval wrote nothing').toHaveLength(0)
    await confirm(page, EN.inventory_check_task_approve)
    await expect.poll(() => world.approves.length).toBe(1)
    expect(world.approveBodies[1]).toMatchObject({ expectedRevision: 2 })
    await session.close()
  })

  for (const language of ['en', 'km'] as const) {
    test(`the list row before and after approval (${language}): waiting with its pill and Counted, then Before and Now with no pill and no status word`, async ({ browser }, testInfo) => {
      const L = JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
      const world = new World()
      await employeeSubmits(browser, testInfo, world)
      const { session, page } = await openAs(browser, testInfo, ADMIN, world, true, language)
      if (language === 'km') await page.reload()
      await openInventory(page)
      const differing = row(page, 12)
      await expect(differing).toHaveAttribute('data-check-list-status', 'waiting', { timeout: 30_000 })
      await expect(differing.locator('[data-check-waiting]')).toHaveText(L.inventory_check_approval_pending)
      await expect(differing.locator('[data-cell="counted"]')).toContainText('3')
      await expect(differing.locator('[data-cell="before"]')).toHaveText('')
      await expect(row(page, 11)).toHaveAttribute('data-check-list-status', 'waiting')
      for (const id of [11, 12]) {
        const text = (await row(page, id).innerText()).replace(/\s+/g, ' ')
        for (const word of [L.inventory_check_status_ok, L.inventory_check_status_differs, 'Count differs from stock']) expect(text, `row ${id} shows no status word "${word}"`).not.toContain(word)
        expect(await row(page, id).getAttribute('aria-label')).not.toContain(L.inventory_check_status_ok)
      }
      await expect(page.locator('[data-inventory-check-sheet-header]')).not.toContainText(L.inventory_check_status_ok)
      // The approver approves the count from the Tasks page and sets the differing line.
      await openCounts(page, L.inventory_check_tasks, true)
      await openCount(page)
      await page.locator('[data-count-approval="waiting"]').getByRole('button', { name: L.inventory_check_task_approve, exact: true }).click()
      await confirm(page, L.inventory_check_task_approve)
      await expect.poll(() => world.approves.length).toBe(1)
      await confirm(page, L.inventory_check_set)
      await expect.poll(() => world.sets.length).toBe(1)
      await page.reload()
      await expect(page).toHaveURL(/\/inventory/)
      await expect(differing).toHaveAttribute('data-check-list-status', 'checked', { timeout: 30_000 })
      await expect(differing.locator('[data-cell="before"]')).toContainText('8')
      await expect(differing.locator('[data-cell="now"]')).toContainText('3')
      await expect(differing.locator('[data-cell="counted"]')).toHaveText('')
      await expect(differing.locator('[data-check-waiting]')).toHaveCount(0)
      for (const id of [11, 12]) {
        const text = (await row(page, id).innerText()).replace(/\s+/g, ' ')
        for (const word of [L.inventory_check_approval_pending, L.inventory_check_status_ok, L.inventory_check_status_differs]) expect(text, `row ${id} shows no status word "${word}"`).not.toContain(word)
      }
      await session.close()
    })
  }

  test('a matching count: approve ends with one toast and no second dialog', async ({ browser }, testInfo) => {
    const world = new World()
    world.counted12 = STOCK
    await employeeSubmits(browser, testInfo, world)
    const { session, page } = await approverOpensCount(browser, testInfo, world)
    await page.locator('[data-count-approval="waiting"]').getByRole('button', { name: EN.inventory_check_task_approve, exact: true }).click()
    await expect(dialog(page)).toContainText('2 counted · 0 differ')
    await confirm(page, EN.inventory_check_task_approve)
    await expect(page.getByText(shown(EN.inventory_check_approved_nothing_to_set)).first()).toBeVisible()
    await expect(dialog(page)).toHaveCount(0)
    expect(world.sets).toHaveLength(0)
    await session.close()
  })
})
