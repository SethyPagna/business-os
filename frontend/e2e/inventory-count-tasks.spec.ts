import { expect, test, type Browser, type Locator, type Page, type Route, type TestInfo } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ADMIN_ORIGIN, seedDeviceSettings } from './support/harness'
import { ROLES, deriveRole, type RoleDef } from './support/roleMatrix'
import { openAsRole, type RoleSession } from './support/roleSession'
import { gotoAdminPage } from './support/session'
import { answerReasons, sayCauses } from './support/countCauses'
import { shown } from './support/shown'

// Count tasks through the sidebar: pick up, count half, Back, reopen, submit, waiting for approval with its T-number, details, approve, the second
// review that sets stock (one guarded Set per differing product, none for a moved line), declining, a refused Set on its own line, a view-only
// board, one list of tasks and counts, 375 px, Khmer, and a newer screen on an older Worker. The /api answers are page.route() handlers that
// follow CONTRACT-count-tasks exactly: this proves what the screen shows and sends, not the Worker.
test.use({ serviceWorkers: 'block' })

const SHOTS_DIR = process.env.E2E_SHOTS_DIR || ''
const pack = (language: 'en' | 'km') => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
const EN = pack('en')
const KM = pack('km')

const role = (id: string) => ROLES.find(entry => entry.id === id) as RoleDef
const ADMIN = role('admin')
const EMPLOYEE = role('employee')
const VIEW_ONLY = deriveRole(EMPLOYEE, 'inventory-view-only', 'Employee that may only view Inventory', { 'inventory_checks:check': false, 'inventory_checks:tasks': false })

const NO_INVENTORY_VIEW = deriveRole(EMPLOYEE, 'inventory-check-no-inventory-view', 'Employee with Inventory Check and no Inventory view', { 'inventory:view': false })
type Viewer ='employee' | 'admin' | 'viewonly'
const PRODUCTS = [11, 12, 13, 14]
const TYPED: Record<number, string> = { 11: '5', 12: '3', 13: '8', 14: '2' }
const NOW = '2026-12-04T03:00:00.000Z'
const refusal = (code: string, error = code) => ({ success: false, error, code })

/** The Worker, as far as the screen can tell: one task, T-7, and a closed one, T-6. Shared by every session of a test. */
class World {
  open = true
  approval: null | 'waiting' | 'approved' = null
  pickedUpBy: string | null = null
  counts = new Map<number, string>()
  version = 1
  submissions: Array<Record<string, any>> = []
  sets: Array<Record<string, any>> = []
  approves = 0
  closeRefused = false
  /** Approve finds a product left to count (reactivated while the task waited): 409 incomplete, and the task is open again. */
  approveIncomplete = false
  /** What a submission that completes the task answers: the new Worker's waiting, an older Worker's closed, or no task key at all. */
  submitTask: 'waiting' | 'closed' | 'none' = 'waiting'
  /** Decides the answer to a Set of one product: undefined = go through. */
  setPlan: ((body: Record<string, any>) => { status: number; json: unknown } | undefined) | null = null
  calls: string[] = []
  title = 'Shelf A'
  issuedBy = 'boss'
  closedRemoved = 0
  /** Replaces the differences the details answer carries. */
  diffs: Array<Record<string, any>> | null = null

  task(viewer: Viewer) {
    const waiting = this.open && this.approval === 'waiting'
    const mine = viewer === 'employee' && this.pickedUpBy === 'sok'
    return {
      id: 't-7', task_no: 7, branch_id: 1, title: this.title, status: this.open ? 'open' : 'closed', revision: this.version, issued_at: '2026-12-01T01:00:00.000Z', issued_by: this.issuedBy,
      closed_at: this.open ? null : NOW, total: 4, done: this.counts.size, removed: 0, selection: { kind: 'ids' }, picked_up_by: this.pickedUpBy, picked_up_at: this.pickedUpBy ? '2026-12-02T02:00:00.000Z' : null,
      mine, ...(mine ? { pickup_session_id: 'pk-1' } : {}),
      approval_state: this.open ? this.approval : 'approved', waiting_at: waiting ? NOW : null, approved_by: this.open ? null : 'boss', approved_at: this.open ? null : NOW,
      can_pickup: viewer === 'employee' && this.open && !this.pickedUpBy, can_release: mine && this.open, can_close: viewer === 'admin' && this.open && !waiting ? true : viewer === 'admin' && waiting,
      can_approve: viewer === 'admin' && waiting,
    }
  }
  closedTask() {
    return { id: 't-6', task_no: 6, branch_id: 1, title: 'Back shelf', status: 'closed', revision: 1, issued_at: '2026-11-28T01:00:00.000Z', issued_by: 'boss', closed_at: '2026-11-29T01:00:00.000Z', total: 3, done: 3, removed: this.closedRemoved, at_close: true,
      selection: { kind: 'ids' }, picked_up_by: 'sok', picked_up_at: '2026-11-28T02:00:00.000Z', mine: false, approval_state: null, waiting_at: null, approved_by: null, approved_at: null,
      can_pickup: false, can_release: false, can_close: false, can_approve: false }
  }
  /** Times the details answer carried the differences (a read of the dialog, then one per press of Set). */
  stockReads = 0
  /** What every read after the first answers, when set (the stock or a count changed while the dialog was open). */
  diffsLater: Array<Record<string, any>> | null = null
  differences() {
    const unit = { scope: 'branch', received_at: '2026-11-01', counted_at: NOW }
    // Each of these is below stock, so the counter gave a reason and a note: the Set sends them on.
    const said = { stock_reason: 'Correction', note: 'Counted again' }
    const rows = [{ ...unit, ...said, product_id: 11, name: 'Task product 11', batch_id: 911, counted: 5, stock_now: 8, seen: 8, moved_since_count: false },
      { ...unit, ...said, product_id: 12, name: 'Task product 12', batch_id: 912, counted: 3, stock_now: 6, seen: 8, moved_since_count: true },
      { ...unit, ...said, product_id: 14, name: 'Task product 14', batch_id: 914, counted: 2, stock_now: 8, seen: 8, moved_since_count: false }]
    this.stockReads += 1
    return this.stockReads > 1 && this.diffsLater ? this.diffsLater : this.diffs ?? rows
  }
}

type Opened = { session: RoleSession; page: Page }
const phoneNow = (page: Page) => (page.viewportSize()?.width ?? 1440) < 768

async function attach(page: Page, world: World, viewer: Viewer): Promise<void> {
  await answerReasons(page)
  await page.route('**/api/branches**', route => route.request().method() === 'GET' ? route.fulfill({ json: [{ id: 1, name: 'Main shop', is_active: 1 }] }) : route.fallback())
  await page.route('**/api/inventory/adjust', async (route: Route) => {
    const body = route.request().postDataJSON() as Record<string, any>
    world.sets.push(body)
    const planned = world.setPlan?.(body)
    return route.fulfill(planned ?? { json: { success: true } })
  })
  await page.route('**/api/inventory-checks/**', async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/inventory-checks', '')
    const method = request.method()
    world.calls.push(`${method} ${path}`)
    const session = (id: string, membership: string, extra: object = {}) => ({ id, branch_id: 1, created_by: 7, title: '', status: 'open', revision: 0, started_at: NOW, updated_at: NOW, scope: { membership, task: 't-7' }, branch_name: 'Main shop', ...extra })
    if (method === 'GET' && path === '/tasks') {
      // As the Worker does: several branches asked for (the page opens on All) are all named in the answer.
      const asked = (url.searchParams.get('branchId') ?? '1').split(',').map(Number).sort((a, b) => a - b)
      return route.fulfill({ json: { branchId: asked[0], ...(asked.length > 1 ? { branchIds: asked } : {}), version: `v${world.version}`, items: [world.task(viewer), ...(viewer === 'admin' ? [world.closedTask()] : [])], closed: { page: 1, pageSize: 5, more: false },
        capabilities: { issue: viewer === 'admin', work: viewer !== 'viewonly', approve: viewer === 'admin', maxProducts: 500, maxOpenTasks: 30 } } })
    }
    if (method === 'GET' && path === '/tasks/t-7') {
      const waiting = world.open && world.approval === 'waiting'
      return route.fulfill({ json: { task: world.task(viewer), issued: { by: 'boss', at: '2026-12-01T01:00:00.000Z' }, picked_up: world.pickedUpBy ? { by: world.pickedUpBy, at: '2026-12-02T02:00:00.000Z' } : null,
        approval: { state: world.open ? world.approval : 'approved', waiting_at: waiting ? NOW : null, approved_by: world.open ? null : 'boss', approved_at: world.open ? null : NOW },
        closed: world.open ? null : { at: NOW, how: 'approval', by: 'boss' },
        events: [...(world.open ? [] : [{ at: NOW, code: 'approved', by: 'boss' }]), ...(waiting || !world.open ? [{ at: NOW, code: 'waiting_for_approval', by: null }] : []), ...(world.pickedUpBy ? [{ at: '2026-12-02T02:00:00.000Z', code: 'picked_up', by: world.pickedUpBy }] : []), { at: '2026-12-01T01:00:00.000Z', code: 'issued', by: 'boss' }],
        stock_differences: viewer === 'admin' ? world.differences() : null, can_approve: viewer === 'admin' && waiting } })
    }
    if (method === 'GET' && path === '/tasks/t-6') {
      return route.fulfill({ json: { task: world.closedTask(), issued: { by: 'boss', at: '2026-11-28T01:00:00.000Z' }, picked_up: { by: 'sok', at: '2026-11-28T02:00:00.000Z' }, approval: { state: null, waiting_at: null, approved_by: null, approved_at: null },
        closed: { at: '2026-11-29T01:00:00.000Z', how: 'unapproved', by: 'dara' }, events: [{ at: '2026-11-29T01:00:00.000Z', code: 'closed_without_approval', by: 'dara' }, { at: '2026-11-28T01:00:00.000Z', code: 'issued', by: 'boss' }], stock_differences: null, can_approve: false } })
    }
    if (method === 'POST' && path === '/tasks/t-7/pickup') { world.pickedUpBy = 'sok'; world.version += 1; return route.fulfill({ json: { item: session('pk-1', 'pickup', { task_no: 7 }), receipt: { id: 'r-pk' }, created: true } }) }
    if (method === 'POST' && path === '/tasks/t-7/approve') {
      world.approves += 1
      if (world.approveIncomplete) { world.approval = null; world.counts.delete(14); world.version += 1; return route.fulfill({ status: 409, json: refusal('inventory_check_task_incomplete') }) }
      if (!(world.open && world.approval === 'waiting')) return route.fulfill({ status: 409, json: refusal('inventory_check_task_not_waiting') })
      world.open = false; world.version += 1
      return route.fulfill({ json: { item: world.task(viewer), receipt: { id: 'r-ap' }, approved: true } })
    }
    if (method === 'PATCH' && path.startsWith('/sessions/')) return world.closeRefused ? route.fulfill({ status: 409, json: refusal('inventory_check_task_waiting') }) : route.fulfill({ json: { item: session('pk-1', 'pickup', { status: 'closed' }), receipt: {} } })
    if (method === 'POST' && path === '/submissions') {
      const body = request.postDataJSON() as Record<string, any>
      world.submissions.push(body)
      for (const line of body.lines as Array<{ productId: number; countedQuantity: number }>) world.counts.set(line.productId, String(line.countedQuantity))
      world.version += 1
      const completes = body.taskId && world.counts.size >= PRODUCTS.length && world.approval === null
      if (completes && world.submitTask === 'waiting') world.approval = 'waiting'
      if (completes && world.submitTask === 'closed') world.open = false
      const task = world.submitTask === 'none' || !body.taskId ? {} : { task: world.submitTask === 'closed' ? { id: 't-7', closed: !!completes } : { id: 't-7', closed: false, waiting: !!completes } }
      return route.fulfill({ json: { item: session(`sub-${world.submissions.length}`, 'submission', { status: 'closed', task_no: 7 }), receipt: { id: 'r-sub' }, created: true, ...task } })
    }
    // The counts made outside a task, listed with the tasks. The task's own pickup and submissions are never among them.
    if (method === 'GET' && path === '/sessions' && url.searchParams.get('view') === 'outside') {
      const items = [{ ...session('plain', 'x'), scope: {}, status: 'closed', closed_at: NOW, creator_name: 'dara', title: 'Own count', progress: { total: 2, done: 2, issue: 0, unstarted: 0 } }]
      return route.fulfill({ json: { view: 'outside', active: [], items, total: items.length, page: 1, pageSize: 20 } })
    }
    if (method === 'GET' && (path === '/list' || path === '/products')) {
      if (path === '/products') return route.fulfill({ status: 404, json: refusal('not_found') })
      const taskId = url.searchParams.get('taskId')
      const items = PRODUCTS.map(id => ({ id, name: `Task product ${id}`, unit: 'pcs', barcode: `BC${id}`, stock_quantity: 8, branch_stock: [{ branch_id: 1, branch_name: 'Main shop', quantity: 8 }] }))
      return route.fulfill({ json: { wired: true, projected: false, items, total: items.length, page: 1, pageSize: 20, totalPages: 1, overlay_ids: 150, capabilities: { productsPerSubmission: 500 },
        summary: { ok: 0, issue: 0, not_checked: items.length, total: items.length, days: [] }, ...(taskId ? { task: { id: taskId, status: world.open ? 'open' : 'closed', total: items.length } } : {}) } })
    }
    if (method === 'GET' && path === '/overlay') {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number)
      return route.fulfill({ json: { items: ids.map(id => ({ product_id: id, last_change_at: null, ...(world.counts.has(id) ? { check: { state: 'done', counted_quantity: Number(world.counts.get(id)), seen_quantity: 8, note: null, at: NOW, session_id: 'sub-1', by: 'sok' } } : {}) })),
        summary: { ok: 0, issue: 0, not_checked: 1, total: 1, days: [] } } })
    }
    return route.fallback()
  })
}

async function openAs(browser: Browser, testInfo: TestInfo, who: RoleDef, world: World, viewer: Viewer, options: { language?: 'km'; viewport?: { width: number; height: number } } = {}): Promise<Opened> {
  const session = await openAsRole(browser, testInfo.project.name, who)
  const page = session.page
  await attach(page, world, viewer)
  await session.context.addInitScript(({ origin }) => {
    if (window.location.origin !== origin) return
    try { window.localStorage.setItem('bos_ios_install_hint_dismissed', String(Date.now())) } catch { /* blocked storage */ }
  }, { origin: ADMIN_ORIGIN })
  if (options.language) { await seedDeviceSettings(session.context, ADMIN_ORIGIN, { language: options.language }); await gotoAdminPage(page, '/') }
  if (options.viewport) { await page.setViewportSize(options.viewport); await page.waitForTimeout(300) }
  return { session, page }
}

/** Through the sidebar (the mobile menu on a phone) to the Tasks section of the Inventory page. */
async function openSection(page: Page): Promise<void> {
  if (phoneNow(page)) {
    await page.locator('button[aria-controls="mobile-nav-layer"]').click()
    const entry = page.locator('#mobile-nav-layer [data-bos-section="inventory:tasks"]')
    // Already on Inventory the menu shows its sections at once; clicking the page entry again would fold them.
    if (!await entry.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) await page.locator('#mobile-nav-layer [data-bos-nav-id="inventory"]').click()
    await entry.click()
  } else {
    if (!/\/inventory/.test(page.url())) await page.locator('aside [data-bos-nav-id="inventory"]').click()
    // The desktop sidebar lists pages only; the page's own Sections group (a hub nav) carries Tasks.
    await page.getByRole('main').getByRole('button', { name: new RegExp(`^(${EN.inventory_check_tasks}|${KM.inventory_check_tasks})$`) }).first().click()
  }
  await expect(page).toHaveURL(/\/inventory/)
}

const taskRow = (page: Page, id = 't-7'): Locator => page.locator(`[data-inventory-check-task="${id}"]`)
/** The row's "..." opens the task's sheet: its facts and every action. */
async function openSheet(page: Page, id = 't-7'): Promise<Locator> {
  await taskRow(page, id).locator('[data-task-action="more"]').click()
  const sheet = page.locator(`[data-task-details="${id}"]`)
  await expect(sheet).toBeVisible()
  return sheet
}
/** The sheet, then Details: the task's own products. */
const openTask = async (page: Page, id = 't-7') => { await (await openSheet(page, id)).locator('[data-task-action="details"]').click() }
const productRow = (page: Page, id: number): Locator => page.locator(`[data-inventory-check-row="${id}"]`)
const countInput = (page: Page, id: number): Locator => productRow(page, id).locator('[data-check-count]')
const dialog = (page: Page): Locator => page.getByRole('dialog')
const textOf = async (locator: Locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim()
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)

async function shot(page: Page, name: string, testInfo: TestInfo): Promise<void> {
  if (!SHOTS_DIR) return
  mkdirSync(SHOTS_DIR, { recursive: true })
  await page.screenshot({ path: join(SHOTS_DIR, `${name}-${testInfo.project.name}.png`) })
}

async function confirm(page: Page, name: string): Promise<void> { await dialog(page).getByRole('button', { name, exact: true }).click() }

/** An employee picks up the task, counts two products, goes Back, opens it again and finishes. */
async function employeeCounts(browser: Browser, testInfo: TestInfo, world: World, options: { shots?: boolean; toast?: string } = {}): Promise<void> {
  const { session, page } = await openAs(browser, testInfo, EMPLOYEE, world, 'employee')
  await openSection(page)
  await expect(taskRow(page)).toBeVisible({ timeout: 30_000 })
  await expect(taskRow(page).locator('[data-task-no]')).toHaveText('T-7')
  if (options.shots) await shot(page, 'employee-board-free-task', testInfo)
  await taskRow(page).locator('[data-task-action="pickup"]').click()
  await confirm(page, EN.inventory_check_task_pickup)
  await expect(countInput(page, 11)).toBeVisible({ timeout: 30_000 })
  await countInput(page, 11).fill(TYPED[11]); await countInput(page, 12).fill(TYPED[12])
  if (options.shots) await shot(page, 'employee-counting-half', testInfo)
  await page.locator('[data-inventory-check-task-bar]').getByRole('button', { name: EN.back, exact: true }).click()
  await expect(page.getByText(EN.inventory_check_counts_saved_device).first()).toBeVisible()
  await expect(taskRow(page)).toContainText(EN.inventory_check_task_device_counts.replace('{count}', '2'))
  if (options.shots) await shot(page, 'employee-back-saved-message', testInfo)
  await openTask(page)
  await expect(countInput(page, 11)).toHaveValue(TYPED[11]); await expect(countInput(page, 12)).toHaveValue(TYPED[12])
  if (options.shots) await shot(page, 'employee-reopened-counts-there', testInfo)
  await countInput(page, 13).fill(TYPED[13]); await countInput(page, 14).fill(TYPED[14])
  await sayCauses(page)
  await page.locator('[data-selection-action="submit"]').click()
  await confirm(page, EN.inventory_check_submit)
  await expect.poll(() => world.submissions.length).toBe(1)
  if (options.toast) await expect(page.getByText(options.toast).first()).toBeVisible()
  await session.close()
}

test.describe('Count tasks', () => {
  test('employee: pick up, count half, Back saves, reopen has the counts, submit; the task waits for approval with its T-number', async ({ browser }, testInfo) => {
    const world = new World()
    const { session, page } = await openAs(browser, testInfo, EMPLOYEE, world, 'employee')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="pickup"]').click()
    await confirm(page, EN.inventory_check_task_pickup)
    await expect(countInput(page, 11)).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('[data-inventory-check-task-bar] [data-task-no]')).toHaveText('T-7')
    await countInput(page, 11).fill(TYPED[11]); await countInput(page, 12).fill(TYPED[12])
    await shot(page, 'employee-counting-half', testInfo)
    await page.locator('[data-inventory-check-task-bar]').getByRole('button', { name: EN.back, exact: true }).click()
    await expect(page.getByText(EN.inventory_check_counts_saved_device).first()).toBeVisible()
    await expect(taskRow(page)).toContainText(EN.inventory_check_task_device_counts.replace('{count}', '2'))
    await shot(page, 'employee-back-saved-message', testInfo)
    expect(world.submissions, 'Back sends no count').toHaveLength(0)
    await openTask(page)
    await expect(countInput(page, 11)).toHaveValue(TYPED[11]); await expect(countInput(page, 12)).toHaveValue(TYPED[12])
    await shot(page, 'employee-reopened-counts-there', testInfo)
    await countInput(page, 13).fill(TYPED[13]); await countInput(page, 14).fill(TYPED[14])
    await sayCauses(page)
    await page.locator('[data-selection-action="submit"]').click()
    await confirm(page, EN.inventory_check_submit)
    await expect.poll(() => world.submissions.length).toBe(1)
    expect(world.submissions[0].taskId).toBe('t-7')
    expect((world.submissions[0].lines as Array<{ productId: number }>).map(line => line.productId).sort()).toEqual(PRODUCTS)
    await expect(page.getByText(shown(EN.inventory_check_task_done_waiting)).first()).toBeVisible()
    await expect(taskRow(page).locator('[data-task-waiting]')).toBeVisible()
    await expect(taskRow(page).locator('[data-task-no]')).toHaveText('T-7')
    await expect(taskRow(page).locator('[data-task-action="approve"]')).toHaveCount(0)
    await shot(page, 'employee-waiting-for-approval', testInfo)
    await expect((await openSheet(page)).locator('[data-task-action="close"]'), 'a counter has no Close on a waiting task').toHaveCount(0)
    await session.close()
  })

  test('a counter without Inventory view opens the page and counts with no request to /api/inventory/', async ({ browser }, testInfo) => {
    const world = new World()
    const { session, page } = await openAs(browser, testInfo, NO_INVENTORY_VIEW, world, 'employee')
    const refused: string[] = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (/^\/api\/inventory\//.test(pathname)) refused.push(`${request.method()} ${pathname}`)
    })
    await openSection(page)
    await taskRow(page).locator('[data-task-action="pickup"]').click()
    await confirm(page, EN.inventory_check_task_pickup)
    await expect(countInput(page, 11)).toBeVisible({ timeout: 30_000 })
    await page.waitForTimeout(500)
    expect(refused, 'the Worker answers every /api/inventory/ read with 403 here').toEqual([])
    await session.close()
  })

  test('admin: details sheet, Approve, asked again to set stock, confirm: one guarded Set per differing product, none for a moved line', async ({ browser }, testInfo) => {
    const world = new World()
    await employeeCounts(browser, testInfo, world)
    expect(world.approval).toBe('waiting')
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await expect(taskRow(page).locator('[data-task-waiting]')).toBeVisible({ timeout: 30_000 })
    const sheet = await openSheet(page)
    await expect(sheet.locator('[data-task-detail-row="created_by"]')).toContainText('boss')
    await expect(sheet.locator('[data-task-detail-row="picked_up"]')).toContainText('sok')
    await expect(sheet.locator('[data-task-detail-row]').filter({ hasText: '@' })).toHaveCount(0)
    await expect(dialog(page).locator('[data-task-waiting]')).toHaveText(EN.inventory_check_task_waiting)
    await sheet.locator('[data-task-action="history"]').click()
    await expect(sheet.locator('[data-task-event="issued"]')).toBeVisible()
    await shot(page, 'admin-details-waiting', testInfo)
    await sheet.locator('[data-task-action="approve"]').click()
    await expect(dialog(page)).toContainText(EN.inventory_check_task_approve_review_title)
    await confirm(page, EN.inventory_check_task_approve)
    await expect(dialog(page)).toContainText(EN.inventory_check_task_set_title)
    await expect(dialog(page)).toContainText('Task product 11'); await expect(dialog(page)).toContainText('Task product 12')
    await expect(dialog(page)).toContainText(EN.inventory_check_task_recount_group)
    await shot(page, 'admin-second-review-set-stock', testInfo)
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(2)
    expect(world.sets.map(body => body.productId).sort(), 'one Set per settable product; NO request for the line that moved').toEqual([11, 14])
    for (const body of world.sets) {
      expect(body.type).toBe('set'); expect(body.setScope).toBe('branch'); expect(body.branchId).toBe(1); expect(body.batchId).toBe(900 + body.productId)
      expect(body.expectedBranchQuantity, 'guarded by the stock the read showed').toBe(8)
      expect(body.quantity).toBe(body.productId === 11 ? 5 : 2)
    }
    expect(world.approves).toBe(1)
    await shot(page, 'admin-after-set', testInfo)
    await session.close()
  })

  test('admin declines the second review: the task stays approved and no stock request is sent', async ({ browser }, testInfo) => {
    const world = new World()
    await employeeCounts(browser, testInfo, world)
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="approve"]').click()
    await confirm(page, EN.inventory_check_task_approve)
    await expect(dialog(page)).toContainText(EN.inventory_check_task_set_title)
    await dialog(page).getByRole('button', { name: EN.cancel, exact: true }).click()
    await page.waitForTimeout(600)
    expect(world.sets, 'declined: no stock request').toHaveLength(0)
    expect(world.open, 'the task is approved').toBe(false)
    await shot(page, 'admin-declined-set', testInfo)
    await session.close()
  })

  test('a Set refused with 409 is shown on its own line and the others go through', async ({ browser }, testInfo) => {
    const world = new World()
    world.setPlan = body => body.productId === 14 ? { status: 409, json: { success: false, error: 'stock changed', code: 'stock_conflict', current: { lotQuantity: 7, branchQuantity: 7 } } } : undefined
    await employeeCounts(browser, testInfo, world)
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="approve"]').click()
    await confirm(page, EN.inventory_check_task_approve)
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(2)
    expect(world.sets.map(body => body.productId).sort()).toEqual([11, 14])
    const result = dialog(page)
    await expect(result).toContainText(EN.inventory_check_task_line_moved)
    await expect(result.getByText('Task product 14')).toBeVisible()
    await shot(page, 'admin-set-refused-on-its-line', testInfo)
    await session.close()
  })

  test('a Set refused as selected_lot_unavailable: a dated line says the date no longer has that stock, a one-total line says the newest date is too small, and the other is set', async ({ browser }, testInfo) => {
    const world = new World()
    // Product 13 is counted on two received dates (one request); 14 is counted as one total. Both are refused the same way.
    const date = { scope: 'lot', counted_at: NOW, product_id: 13, name: 'Task product 13', seen: 0, branch_now: 10, moved_since_count: false, stock_reason: 'Correction', note: 'Counted again' }
    world.diffs = [...new World().differences(), { ...date, batch_id: 131, received_at: '2026-10-01', counted: 4, stock_now: 6 }, { ...date, batch_id: 132, received_at: '2026-11-05', counted: 1, stock_now: 4 }]
    world.setPlan = body => body.productId === 13 || body.productId === 14 ? { status: 409, json: { success: false, error: 'selected lot unavailable', code: 'selected_lot_unavailable' } } : undefined
    await employeeCounts(browser, testInfo, world)
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="approve"]').click()
    await confirm(page, EN.inventory_check_task_approve)
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(3)
    const result = dialog(page)
    const line = (text: string) => result.locator('dl > *').filter({ hasText: text })
    for (const dated of ['Task product 13 · 01/10/2026', 'Task product 13 · 05/11/2026']) {
      await expect(line(dated)).toContainText(EN.inventory_check_error_lot_unavailable)
      await expect(line(dated)).not.toContainText(EN.inventory_check_error_newest_date_small)
    }
    await expect(line('Task product 14')).toContainText(EN.inventory_check_error_newest_date_small)
    await expect(line('Task product 14')).not.toContainText(EN.inventory_check_error_lot_unavailable)
    await expect(line('Task product 12'), 'its stock moved before the Set, so it was never sent').toContainText(EN.inventory_check_task_line_moved)
    await expect(result.getByText('Task product 14')).toBeVisible()
    await expect(result.getByText('Task product 11')).toHaveCount(0)
    await session.close()
  })

  test('details: a task closed by hand while it waited says "Closed without approval" with who and when; a view-only account sees the board and no action', async ({ browser }, testInfo) => {
    const world = new World()
    world.approval = 'waiting'; for (const id of PRODUCTS) world.counts.set(id, TYPED[id]); world.pickedUpBy = 'sok'
    const admin = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(admin.page, 'tasks')
    const sheet = await openSheet(admin.page, 't-6')
    await expect(sheet.locator('[data-task-detail-row="closed"]')).toContainText(EN.inventory_check_task_closed_unapproved)
    await expect(sheet.locator('[data-task-detail-row="closed"]')).toContainText('· dara ·')
    await sheet.locator('[data-task-action="history"]').click()
    await expect(sheet.locator('[data-task-event="closed_without_approval"]')).toBeVisible()
    await expect(sheet).not.toContainText(EN.inventory_check_task_approved_by.replace('{name}', ''))
    await shot(admin.page, 'details-closed-without-approval', testInfo)
    await admin.session.close()
    const viewer = await openAs(browser, testInfo, VIEW_ONLY, world, 'viewonly')
    await openSection(viewer.page, 'tasks')
    await expect(taskRow(viewer.page)).toBeVisible({ timeout: 30_000 })
    await expect(taskRow(viewer.page).locator('[data-task-no]')).toHaveText('T-7')
    await expect(taskRow(viewer.page).locator('[data-task-waiting]')).toBeVisible()
    await expect(viewer.page.locator('[data-task-action]:not([data-task-action="more"])'), 'no action is offered').toHaveCount(0)
    await expect(viewer.page.locator('[data-task-issue]')).toHaveCount(0)
    const viewed = await openSheet(viewer.page)
    await expect(viewed.locator('[data-task-action="approve"]')).toHaveCount(0)
    await shot(viewer.page, 'view-only-details', testInfo)
    await viewer.session.close()
  })

  test('Approve answered 409 "something is left to count": a plain sentence, no stock request, and the board shows the task open again', async ({ browser }, testInfo) => {
    const world = new World()
    await employeeCounts(browser, testInfo, world)
    world.approveIncomplete = true
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await expect(taskRow(page).locator('[data-task-waiting]')).toBeVisible({ timeout: 30_000 })
    await taskRow(page).locator('[data-task-action="approve"]').click()
    await confirm(page, EN.inventory_check_task_approve)
    await expect(page.getByText(shown(EN.inventory_check_error_task_incomplete)).first()).toBeVisible()
    await expect(taskRow(page).locator('[data-task-waiting]'), 'the board was read again: the task is open, not waiting').toHaveCount(0)
    expect(world.sets, 'no stock request').toHaveLength(0)
    await shot(page, 'approve-incomplete-409', testInfo)
    await session.close()
  })

  test('Close by hand refused on a waiting task says why in plain words', async ({ browser }, testInfo) => {
    const world = new World()
    world.closeRefused = true; world.pickedUpBy = 'sok'
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await (await openSheet(page)).locator('[data-task-action="close"]').click()
    await confirm(page, EN.inventory_check_task_close)
    await expect(page.getByText(shown(EN.inventory_check_error_task_waiting)).first()).toBeVisible()
    await shot(page, 'close-refused-waiting', testInfo)
    await session.close()
  })

  test('one list: the task has one row and a count made outside a task has its own, with "Count" where the number is', async ({ browser }, testInfo) => {
    const world = new World(); world.pickedUpBy = 'sok'
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await expect(taskRow(page)).toBeVisible({ timeout: 30_000 })
    const count = page.locator('[data-inventory-check-count="plain"]')
    await expect(count.locator('[data-count-word]')).toHaveText(EN.inventory_check_count)
    await expect(page.locator('[data-inventory-check-count]'), 'the task\'s own pickup and submissions are its one row').toHaveCount(1)
    await shot(page, 'one-list', testInfo)
    await count.locator('[data-task-action="more"]').click()
    await expect(page.locator('[data-count-details="plain"] [data-task-action="history"]')).toBeVisible()
    await shot(page, 'one-list-count-sheet', testInfo)
    await session.close()
  })


  for (const [width, language] of [[1280, 'en'], [1024, 'en'], [375, 'en'], [375, 'km']] as const) {
    test(`waiting task, approver, ${width} px ${language}: one state chip, Approve and "..." on one line inside the page, no side scroll`, async ({ browser }, testInfo) => {
      const world = new World(); world.pickedUpBy = 'sokvannak1'; world.issuedBy = 'bossleader'; world.approval = 'waiting'; world.title = 'Shelf A upper left'; for (const id of PRODUCTS) world.counts.set(id, TYPED[id])
      const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin', { ...(language === 'km' ? { language: 'km' as const } : {}), viewport: { width, height: 900 } })
      await openSection(page)
      const row = taskRow(page)
      await expect(row).toBeVisible({ timeout: 30_000 })
      expect(await row.locator('[data-task-waiting], [data-session-status]').count(), 'one state chip').toBe(1)
      await expect(row.locator('[data-task-waiting]')).toBeVisible()
      // The row may also name its branch (several branches shown); the task's name is the other span.
      const name = row.locator('[data-task-name] span:not([data-row-branch])')
      // A phone row has no name: number, state, the action and "..." on line 1.
      if (width < 768) await expect(name).toBeHidden()
      else expect(await name.evaluate(node => { const text = node.firstChild as Text; const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, Math.min(12, text.length)); return range.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1 }), 'the first 12 characters of the title show').toBe(true)
      if (width >= 1280 && language === 'en') {
        const cell = row.locator('[data-task-picker]')
        await expect(cell).toContainText('sokvannak1')
        await expect(cell).not.toContainText('@')
        expect(await cell.evaluate(node => node.scrollWidth <= node.clientWidth), 'a 10-character name is not cut').toBe(true)
      }
      const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
      for (const action of ['approve', 'more']) {
        const box = await row.locator(`[data-task-action="${action}"]`).boundingBox()
        expect(box, action).not.toBeNull(); expect(box!.x + box!.width, `${action} inside the viewport`).toBeLessThanOrEqual(width)
        boxes.push(box!)
      }
      const chip = (await row.locator('[data-task-waiting]').boundingBox())!
      const middle = (box: { y: number; height: number }) => box.y + box.height / 2
      for (const box of boxes) expect(Math.abs(middle(box) - middle(chip)), 'the buttons never go to a second row').toBeLessThanOrEqual(6)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      if (width >= 1024) expect((await row.boundingBox())!.height, 'dense: one line when there is room').toBeLessThanOrEqual(width >= 1280 ? 64 : 200)
      await shot(page, `p2-waiting-${width}-${language}`, testInfo)
      await session.close()
    })
  }

  test('1280 px: the "counts on this device" chip takes its room from the title and moves no column', async ({ browser }, testInfo) => {
    const world = new World(); world.title = 'Shelf A upper left'
    const { session, page } = await openAs(browser, testInfo, EMPLOYEE, world, 'employee', { viewport: { width: 1280, height: 900 } })
    await openSection(page)
    await taskRow(page).locator('[data-task-action="pickup"]').click()
    await confirm(page, EN.inventory_check_task_pickup)
    await expect(countInput(page, 11)).toBeVisible({ timeout: 30_000 })
    const back = () => page.locator('[data-inventory-check-task-bar]').getByRole('button', { name: EN.back, exact: true }).click()
    const columns = () => taskRow(page).evaluate(row => Object.fromEntries(['[data-task-progress]', '[data-task-picker]', '[data-task-issued]'].map(selector => [selector, row.querySelector(selector)?.getBoundingClientRect().left ?? null])))
    await back()
    await expect(taskRow(page)).toBeVisible()
    await expect(taskRow(page).locator('[data-task-device-counts]'), 'no chip before anything is typed').toHaveCount(0)
    const without = await columns()
    await openTask(page)
    await countInput(page, 11).fill(TYPED[11]); await countInput(page, 12).fill(TYPED[12])
    await back()
    const chip = taskRow(page).locator('[data-task-device-counts]')
    await expect(chip).toBeVisible()
    const withChip = await columns()
    for (const [selector, left] of Object.entries(without)) expect(Math.abs((withChip[selector] ?? -1000) - (left ?? 1000)), `${selector} keeps its x with the chip`).toBeLessThanOrEqual(1)
    const title = taskRow(page).locator('[data-task-name] span').first()
    const fits = await title.evaluate(node => { const text = node.firstChild as Text; const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, Math.min(12, text.length)); return range.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1 })
    expect(fits, 'the first 12 characters of the title show beside the chip').toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await session.close()
  })

  test('1280 px: the closed row shows the compact figure on one line and keeps the full sentence as its name', async ({ browser }, testInfo) => {
    const world = new World(); world.pickedUpBy = 'sok'
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin', { viewport: { width: 1280, height: 900 } })
    await openSection(page)
    const cell = taskRow(page, 't-6').locator('[data-task-progress]')
    await expect(cell).toBeVisible({ timeout: 30_000 })
    const full = EN.inventory_check_task_progress_closed.replace('{done}', '3').replace('{total}', '3')
    await expect(cell).toHaveAttribute('aria-label', full)
    await expect(cell).toHaveAttribute('title', full)
    expect((await cell.innerText()).trim(), 'only the compact figure is shown').toBe('3/3')
    expect((await cell.boundingBox())!.height, 'one line').toBeLessThanOrEqual(24)
    expect(await cell.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'nothing clipped').toBe(true)
    await session.close()
  })

  test('1280 px: a closed row keeps its Closed chip and shows -N for removed products, on one line, columns in line with the waiting row', async ({ browser }, testInfo) => {
    const world = new World(); world.pickedUpBy = 'sokvannak1'; world.issuedBy = 'bossleader'; world.approval = 'waiting'; world.title = 'Shelf A upper left'; world.closedRemoved = 2
    for (const id of PRODUCTS) world.counts.set(id, TYPED[id])
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin', { viewport: { width: 1280, height: 900 } })
    await openSection(page)
    const closed = taskRow(page, 't-6')
    const waiting = taskRow(page)
    await expect(closed).toBeVisible({ timeout: 30_000 })
    await expect(closed.locator('[data-session-status="closed"]'), 'the Closed chip stays on a closed row at xl').toBeVisible()
    const cell = closed.locator('[data-task-progress]')
    const removedWords = EN.inventory_check_task_removed.replace('{count}', '2')
    const removed = closed.locator('[data-task-removed]')
    await expect(removed).toBeVisible()
    await expect(removed).toHaveText('−2')
    await expect(cell).toHaveAttribute('aria-label', `${EN.inventory_check_task_progress_closed.replace('{done}', '3').replace('{total}', '3')} · ${removedWords}`)
    expect((await cell.innerText()).replace(/\s+/g, ''), 'the figure and the minus figure').toBe('3/3−2')
    expect(await cell.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'nothing clipped').toBe(true)
    expect((await closed.boundingBox())!.height, 'one line').toBeLessThanOrEqual(64)
    expect((await waiting.boundingBox())!.height, 'the waiting row stays one line').toBeLessThanOrEqual(64)
    for (const selector of ['[data-task-progress]', '[data-task-picker]']) {
      const [a, b] = await Promise.all([closed.locator(selector).boundingBox(), waiting.locator(selector).boundingBox()])
      expect(Math.abs(a!.x - b!.x), `${selector} lines up across rows`).toBeLessThanOrEqual(1)
    }
    const name = waiting.locator('[data-task-name] span:not([data-row-branch])')
    expect(await name.evaluate(node => { const text = node.firstChild as Text; const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, Math.min(12, text.length)); return range.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1 }), 'the first 12 characters of the widest title show').toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await shot(page, 'p2-closed-and-removed-1280', testInfo)
    await session.close()
  })

  // Two halves, each with its own employee count and approval: as one it needed 52 of its 60 seconds on GitHub.
  test('second review: set lines carry an arrow, skipped lines say counted N with no arrow', async ({ browser }, testInfo) => {
    const world = new World()
    await employeeCounts(browser, testInfo, world)
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="approve"]').click()
    await confirm(page, EN.inventory_check_task_approve)
    const review = dialog(page)
    await expect(review).toContainText(/2 products will be set\.\s*2\.\s*Cancel changes no stock\./)
    await expect(review).toContainText(EN.inventory_check_task_recount_group)
    await expect(review).toContainText('counted 3')
    const text = await textOf(review)
    expect(text).toContain('8 → 5'); expect(text, 'the skipped line has no arrow').not.toContain('6 → 3'); expect(text).not.toContain('→ 3')
    await shot(page, 'p3-second-review', testInfo)
    await review.getByRole('button', { name: EN.cancel, exact: true }).click()
    await session.close()
  })

  test('second review: when every count moved there is no Set button', async ({ browser }, testInfo) => {
    const moved = new World(); moved.diffs = new World().differences().map(row => ({ ...row, moved_since_count: true }))
    await employeeCounts(browser, testInfo, moved)
    const again = await openAs(browser, testInfo, ADMIN, moved, 'admin')
    await openSection(again.page, 'tasks')
    await taskRow(again.page).locator('[data-task-action="approve"]').click()
    await confirm(again.page, EN.inventory_check_task_approve)
    await expect(dialog(again.page)).toContainText(EN.inventory_check_task_none_title)
    await expect(dialog(again.page).getByRole('button', { name: EN.inventory_check_set, exact: true })).toHaveCount(0)
    await expect(dialog(again.page).getByRole('button', { name: EN.close, exact: true }).last()).toBeVisible()
    await shot(again.page, 'p3-all-moved', testInfo)
    expect(moved.sets).toHaveLength(0)
    await again.session.close()
  })

  const SENT = ['type', 'setScope', 'productId', 'branchId', 'batchId', 'quantity', 'expectedLotQuantity', 'expectedBranchQuantity', 'lots', 'stock_reason', 'reason']
  const sentFigures = (world: World) => world.sets.map(body => Object.fromEntries(Object.entries(body).filter(([key]) => SENT.includes(key))))
    .sort((a, b) => a.productId - b.productId || a.batchId - b.batchId)
  const approveAndAsk = async (browser: Browser, testInfo: TestInfo, world: World) => {
    await employeeCounts(browser, testInfo, world)
    const opened = await openAs(browser, testInfo, ADMIN, world, 'admin')
    await openSection(opened.page, 'tasks')
    await taskRow(opened.page).locator('[data-task-action="approve"]').click()
    await confirm(opened.page, EN.inventory_check_task_approve)
    return opened
  }
  const unitRow = { counted_at: NOW, seen: 0 }

  test('set units: one product on two received dates is one Set naming both lots, a branch total is one; a moved unit and a unit with no received date are not sent', async ({ browser }, testInfo) => {
    const world = new World()
    world.diffs = [
      { ...unitRow, product_id: 11, name: 'Task product 11', scope: 'lot', batch_id: 31, received_at: '2026-10-01', counted: 4, stock_now: 6, branch_now: 9, moved_since_count: false },
      { ...unitRow, product_id: 11, name: 'Task product 11', scope: 'lot', batch_id: 32, received_at: '2026-11-05', counted: 9, stock_now: 3, branch_now: 9, moved_since_count: false },
      { ...unitRow, product_id: 12, name: 'Task product 12', scope: 'lot', batch_id: 41, received_at: '2026-09-09', counted: 1, stock_now: 5, moved_since_count: true },
      { ...unitRow, product_id: 13, name: 'Task product 13', scope: 'branch', batch_id: null, received_at: null, counted: 2, stock_now: 7, moved_since_count: false },
      { ...unitRow, product_id: 14, name: 'Task product 14', scope: 'branch', batch_id: 914, received_at: '2026-11-01', counted: 2, stock_now: 8, moved_since_count: false, stock_reason: 'Broken', note: 'Box crushed' }]
    const { session, page } = await approveAndAsk(browser, testInfo, world)
    const review = dialog(page)
    await expect(review).toContainText(/2 products will be set\.\s*2\.\s*Cancel changes no stock\./)
    const text = await textOf(review)
    for (const line of ['Task product 11 · 01/10/2026', 'Task product 11 · 05/11/2026', 'Task product 14 · Branch total', '6 → 4', '3 → 9', '8 → 2', EN.inventory_check_task_recount_group, 'Task product 12 · 09/09/2026', EN.inventory_check_task_nolot_group, 'Task product 13 · Branch total']) expect(text, line).toContain(line)
    expect(text.indexOf(EN.inventory_check_task_recount_group), 'groups in order').toBeLessThan(text.indexOf(EN.inventory_check_task_nolot_group))
    await shot(page, 'p4-set-units-review', testInfo)
    await confirm(page, EN.inventory_check_set)
    // Product 14 has its reason and is set at once. Product 11 goes up in all and its count says nothing about why: Set asks, and sends it only with the note.
    await expect(dialog(page)).toContainText(EN.inventory_check_reason_required)
    expect(world.sets.map(body => body.productId), 'product 11 waits for its note').toEqual([14])
    await dialog(page).getByRole('textbox').fill('Found on the top shelf')
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(2)
    expect(sentFigures(world)).toEqual([
      { type: 'set', setScope: 'lot', productId: 11, branchId: 1, lots: [{ batchId: 31, quantity: 4, expectedLotQuantity: 6 }, { batchId: 32, quantity: 9, expectedLotQuantity: 3 }], expectedBranchQuantity: 9, reason: `${EN.inventory_check_fix_stock_reason}: Found on the top shelf` },
      { type: 'set', setScope: 'branch', productId: 14, branchId: 1, batchId: 914, quantity: 2, expectedBranchQuantity: 8, stock_reason: 'Broken', reason: `${EN.inventory_check_fix_stock_reason}: Box crushed` }])
    const ids = world.sets.map(body => body.client_request_id)
    expect(ids.every(id => typeof id === 'string' && id.length >= 8), 'each request has its id').toBe(true)
    expect(new Set(ids).size, 'a request id per product').toBe(2)
    expect(world.stockReads, 'the dialog read plus one read when Set was pressed').toBe(2)
    await expect(dialog(page), 'the result names only the unit whose stock moved').toContainText('Task product 12 · 09/09/2026')
    await expect(dialog(page)).not.toContainText('Task product 13')
    await shot(page, 'p4-set-units-after', testInfo)
    await session.close()
  })

  test('set units: the figures are read again when Set is pressed; a changed answer shows the dialog again and sends nothing', async ({ browser }, testInfo) => {
    const world = new World()
    world.diffsLater = world.differences().map(row => row.product_id === 11 ? { ...row, counted: 6 } : row)
    world.stockReads = 0
    const { session, page } = await approveAndAsk(browser, testInfo, world)
    await expect(dialog(page)).toContainText('8 → 5')
    await confirm(page, EN.inventory_check_set)
    await expect(dialog(page)).toContainText('8 → 6')
    await page.waitForTimeout(500)
    expect(world.sets, 'nothing sent on a changed answer').toHaveLength(0)
    expect(world.stockReads).toBe(2)
    await shot(page, 'p4-fresh-lines-shown-again', testInfo)
    await confirm(page, EN.inventory_check_set)
    await expect.poll(() => world.sets.length).toBe(2)
    expect(world.stockReads, 'one more read for the second press').toBe(3)
    expect(world.sets.find(body => body.productId === 11)?.quantity, 'the fresh figure').toBe(6)
    await session.close()
  })

  test('set units: an older Worker (items with no scope) offers no Set and says stock is set from the Inventory list', async ({ browser }, testInfo) => {
    const world = new World()
    world.diffs = [{ product_id: 11, name: 'Task product 11', counted: 5, stock_now: 8, seen: 8, counted_at: NOW, moved_since_count: false }]
    const { session, page } = await approveAndAsk(browser, testInfo, world)
    const review = dialog(page)
    await expect(review).toContainText(EN.inventory_check_task_oldshape_message)
    await expect(review).toContainText('Task product 11')
    await expect(review.getByRole('button', { name: EN.inventory_check_set, exact: true })).toHaveCount(0)
    await shot(page, 'p4-old-shape', testInfo)
    await review.getByRole('button', { name: EN.close, exact: true }).last().click()
    await page.waitForTimeout(400)
    expect(world.sets, 'no stock request at all').toHaveLength(0)
    await session.close()
  })

  test('375 px: the list, the task sheet and a count\'s sheet have no horizontal page scroll', async ({ browser }, testInfo) => {
    const world = new World(); world.pickedUpBy = 'sok'; world.approval = 'waiting'; for (const id of PRODUCTS) world.counts.set(id, TYPED[id])
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin', { viewport: { width: 375, height: 812 } })
    await openSection(page)
    await expect(taskRow(page)).toBeVisible({ timeout: 30_000 })
    const count = page.locator('[data-inventory-check-count="plain"]')
    await expect(count).toBeVisible()
    await noSideScroll(page); await shot(page, 'w375-board', testInfo)
    await openSheet(page)
    await noSideScroll(page); await shot(page, 'w375-details', testInfo)
    await page.keyboard.press('Escape')
    await count.locator('[data-task-action="more"]').click()
    await noSideScroll(page); await shot(page, 'w375-count-details', testInfo)
    await session.close()
  })

  test('Khmer: the board, the waiting chip and the details sheet read in Khmer', async ({ browser }, testInfo) => {
    const world = new World(); world.pickedUpBy = 'sok'; world.approval = 'waiting'; for (const id of PRODUCTS) world.counts.set(id, TYPED[id])
    const { session, page } = await openAs(browser, testInfo, ADMIN, world, 'admin', { language: 'km' })
    await openSection(page)
    await expect(taskRow(page).locator('[data-task-waiting]')).toHaveText(KM.inventory_check_task_waiting, { timeout: 30_000 })
    const sheet = await openSheet(page)
    await expect(sheet).toContainText(KM.inventory_check_created_by)
    await expect(sheet.locator('[data-task-action="history"]')).toHaveText(KM.history)
    await shot(page, 'khmer-details', testInfo)
    await session.close()
  })

  test('a newer screen on an older Worker: a submission that answers task.closed (no waiting key) says the task is closed; no task key says only that counts were submitted', async ({ browser }, testInfo) => {
    const old = new World(); old.submitTask = 'closed'
    await employeeCounts(browser, testInfo, old, { toast: shown(EN.inventory_check_task_done_closed) })
    expect(old.open, 'the older Worker closed the task itself').toBe(false)
    const quiet = new World(); quiet.submitTask = 'none'
    const { session, page } = await openAs(browser, testInfo, EMPLOYEE, quiet, 'employee')
    await openSection(page)
    await taskRow(page).locator('[data-task-action="pickup"]').click(); await confirm(page, EN.inventory_check_task_pickup)
    for (const id of PRODUCTS) await countInput(page, id).fill(TYPED[id])
    await sayCauses(page)
    await page.locator('[data-selection-action="submit"]').click(); await confirm(page, EN.inventory_check_submit)
    await expect(page.getByText(EN.inventory_check_submitted).first()).toBeVisible()
    await expect(page.getByText(shown(EN.inventory_check_task_done_waiting))).toHaveCount(0)
    await shot(page, 'old-worker-no-task-key', testInfo)
    await session.close()
  })
})
