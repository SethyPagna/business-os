import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { ADMIN_ORIGIN, collectPageHealth, seedDeviceSettings } from './support/harness'
import { E2E_ACCOUNTS, signIn } from './support/session'
import en from '../src/lang/en.json' with { type: 'json' }
import km from '../src/lang/km.json' with { type: 'json' }

// A122: Shift history opens on the people who have shifts, then that person's shifts, then the shift. Built-browser UI contract
// against invented accounts; the Worker's answers are synthetic (the Worker's own rules are pinned by test-shift-people-pure.cjs),
// and no write reaches the fixture server.
test.use({ serviceWorkers: 'block' })

type Row = ReturnType<typeof shift>
const shift = (id: number, code: string, userId: number, userName: string, open: boolean, date: string) => ({
  id, shift_code: code, scope_mode: 'per_account', user_id: userId, user_name: userName, branch_id: 1, branch_name: 'Synthetic branch',
  business_date: date, opened_at: `${date}T01:00:00Z`, closed_at: open ? null : `${date}T10:00:00Z`, opening_float_usd: 20, opening_float_khr: 0,
  closing_counted_usd: open ? null : 25, closing_counted_khr: open ? null : 0, revision: 1, cancelled_at: null, parent_shift_id: null,
  capabilities: { can_edit: false, can_close: false, can_reopen: false, can_cancel: false }, figures: null, reconciliation: null,
})
const ROWS: Row[] = [
  shift(1, 'S-OPEN-B', 12, 'Cashier B', true, '2026-12-07'),
  shift(2, 'S-OPEN-A', 11, 'Cashier A', true, '2026-12-09'),
  shift(3, 'S-DONE-A2', 11, 'Cashier A', false, '2026-12-08'),
  shift(4, 'S-DONE-A1', 11, 'Cashier A', false, '2026-12-05'),
  shift(5, 'S-DONE-C', 13, 'Cashier C', false, '2026-12-06'),
]
const person = (userId: number, name: string, status: string, count: number, last: Row) => ({
  user_id: userId, user_name: name, status, shift_count: count,
  last: { id: last.id, business_date: last.business_date, opened_at: last.opened_at, closed_at: last.closed_at, cancelled_at: null, branch_id: 1, branch_name: 'Synthetic branch', branch_active: true },
})
const PEOPLE = [
  person(12, 'Cashier B', 'left_open', 1, ROWS[0]),
  person(11, 'Cashier A', 'open', 3, ROWS[1]),
  person(13, 'Cashier C', 'closed', 1, ROWS[4]),
]

async function fixture(context: BrowserContext) {
  const state = { scope: 'all' as 'all' | 'own', hasMore: false, reads: [] as URL[] }
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== ADMIN_ORIGIN) return route.abort('blockedbyclient')
    if (request.method() !== 'GET') {
      if (!url.pathname.startsWith('/api/auth/')) throw new Error(`Unexpected mutation ${url.pathname}`)
      return route.continue()
    }
    if (url.pathname === '/api/shifts/people') {
      state.reads.push(url)
      return route.fulfill({ json: { people: state.scope === 'own' ? [] : PEOPLE, scope: state.scope, has_more: state.hasMore } })
    }
    if (url.pathname === '/api/shifts') {
      state.reads.push(url)
      const userId = url.searchParams.get('user_id'), q = (url.searchParams.get('q') || '').toLowerCase()
      const matched = ROWS.filter(row => (!userId || String(row.user_id) === userId)
        && (!q || row.user_name.toLowerCase().includes(q) || row.shift_code.toLowerCase().includes(q)))
      return route.fulfill({ json: { shifts: matched, scope: state.scope, page: 1, page_size: 20, total: matched.length, has_more: false } })
    }
    const detail = /^\/api\/shifts\/(\d+)\/history$/.exec(url.pathname)
    if (detail) return route.fulfill({ json: { shift: ROWS.find(row => row.id === Number(detail[1])), amendments: [] } })
    return route.continue()
  })
  return state
}

async function enter(page: Page, context: BrowserContext, language = 'en') {
  await signIn(page, E2E_ACCOUNTS.cashierA)
  await seedDeviceSettings(context, ADMIN_ORIGIN, { language })
  await page.evaluate(() => localStorage.setItem('bos:reports:view', JSON.stringify('shift')))
  await page.goto(`${ADMIN_ORIGIN}/sales#hub:sales:reports`)
  await expect(page.locator('.report-shift-plain')).toContainText('S-')
}
// Below 1280 px the report is itself a window, so the history window is named by what it is.
const historyDialog = (page: Page) => page.locator('.modal-viewport-safe[role="dialog"]')
async function openHistory(page: Page, label: string) {
  await page.locator('button[aria-haspopup="dialog"]').filter({ hasText: label }).first().click()
  const dialog = historyDialog(page)
  await expect(dialog).toBeVisible()
  return dialog
}
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)

for (const language of ['en', 'km'] as const) {
  test(`Shift history opens on the people, in order, with status, last shift and count ${language}`, async ({ page, context }) => {
    const t = language === 'en' ? en : km
    const health = collectPageHealth(page), state = await fixture(context)
    await enter(page, context, language)
    const dialog = await openHistory(page, t.shift_history)
    const rows = dialog.getByRole('listitem').getByRole('button')
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(0)).toContainText('Cashier B')
    await expect(rows.nth(1)).toContainText('Cashier A')
    await expect(rows.nth(2)).toContainText('Cashier C')
    await expect(rows.nth(0)).toContainText(t.shift_people_left_open)
    await expect(rows.nth(1)).toContainText(t.shift_status_open)
    await expect(rows.nth(2)).toContainText(t.shift_status_closed)
    await expect(rows.nth(1)).toContainText(t.shift_people_count.replace('{count}', '3'))
    await expect(rows.nth(0)).toContainText(t.shift_people_count_one)
    await expect(rows.nth(1)).toContainText(t.shift_people_last)
    await expect(rows.nth(1)).toContainText('Synthetic branch')
    await expect(dialog.getByRole('button', { name: /^Cashier A/ })).toHaveCount(1)
    await expect(dialog.getByText(t.shift_people_more.replace('{count}', '3'))).toHaveCount(0)
    expect(state.reads.some(url => url.pathname === '/api/shifts/people')).toBe(true)
    expect(health.pageErrors).toEqual([]); expect(health.consoleErrors).toEqual([])
  })
}

test('Clicking a name shows only that person\'s shifts, and Back returns to the people', async ({ page, context }) => {
  const health = collectPageHealth(page), state = await fixture(context)
  await enter(page, context)
  const dialog = await openHistory(page, en.shift_history)
  await dialog.getByRole('button', { name: /^Cashier A/ }).click()
  await expect(dialog.getByRole('heading', { name: 'Cashier A' })).toBeVisible()
  await expect(dialog).toContainText('S-OPEN-A')
  await expect(dialog).toContainText('S-DONE-A2')
  await expect(dialog).toContainText('S-DONE-A1')
  await expect(dialog).not.toContainText('S-OPEN-B')
  await expect(dialog).not.toContainText('S-DONE-C')
  expect(state.reads.some(url => url.pathname === '/api/shifts' && url.searchParams.get('user_id') === '11' && !url.searchParams.has('q'))).toBe(true)
  await dialog.getByRole('button', { name: en.back, exact: true }).first().click()
  await expect(dialog.getByRole('heading', { name: en.shift_history })).toBeVisible()
  await expect(dialog.getByRole('listitem').getByRole('button')).toHaveCount(3)
  await dialog.getByRole('button', { name: /^Cashier C/ }).click()
  await expect(dialog).toContainText('S-DONE-C')
  await expect(dialog).not.toContainText('S-OPEN-A')
  await dialog.getByRole('button').filter({ hasText: 'S-DONE-C' }).first().click()
  if ((page.viewportSize()?.width ?? 0) >= 1024) {
    // On a large screen the shift stands beside that person's list, which never left; the title names the shift.
    await expect(dialog.getByRole('heading', { name: en.shift_amendments })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: /S-DONE-C/ })).toBeVisible()
    await expect(dialog.getByPlaceholder(en.shift_person_search_placeholder)).toBeVisible()
    await dialog.getByRole('button', { name: en.back, exact: true }).first().click()
    await expect(dialog.getByRole('button', { name: /^Cashier A/ })).toBeVisible()
  } else {
    await expect(dialog.getByRole('button', { name: en.back, exact: true }).first()).toBeVisible()
    await dialog.getByRole('button', { name: en.back, exact: true }).first().click()
    await expect(dialog.getByRole('heading', { name: 'Cashier C' })).toBeVisible()
    await expect(dialog).toContainText('S-DONE-C')
  }
  expect(health.pageErrors).toEqual([]); expect(health.consoleErrors).toEqual([])
})

test('On a person\'s page the search box looks only at that person, and clearing it stays on that person', async ({ page, context }) => {
  const health = collectPageHealth(page)
  await fixture(context)
  await enter(page, context)
  const dialog = await openHistory(page, en.shift_history)
  await dialog.getByRole('button', { name: /^Cashier A/ }).click()
  const box = dialog.getByPlaceholder(en.shift_person_search_placeholder)
  await expect(box).toBeVisible()
  await box.fill('S-DONE-C')
  await expect(dialog.getByText(en.shift_search_no_match)).toBeVisible()
  await expect(dialog.getByRole('heading', { name: 'Cashier A' })).toBeVisible()
  await box.fill('S-DONE-A2')
  await expect(dialog).toContainText('S-DONE-A2')
  await expect(dialog).not.toContainText('S-OPEN-A')
  await expect(dialog).not.toContainText('S-DONE-C')
  await box.fill('')
  await expect(dialog).toContainText('S-OPEN-A')
  await expect(dialog).toContainText('S-DONE-A1')
  await expect(dialog.getByRole('heading', { name: 'Cashier A' })).toBeVisible()
  await expect(dialog.getByRole('listitem')).toHaveCount(0)
  expect(health.pageErrors).toEqual([]); expect(health.consoleErrors).toEqual([])
})

test('Search text shows the flat results across every person, and clearing returns to the people', async ({ page, context }) => {
  const health = collectPageHealth(page), state = await fixture(context)
  await enter(page, context)
  const dialog = await openHistory(page, en.shift_history)
  await expect(dialog.getByRole('listitem').getByRole('button')).toHaveCount(3)
  const box = dialog.getByRole('searchbox').or(dialog.getByPlaceholder(en.shift_search_placeholder)).first()
  await box.fill('S-DONE')
  await expect(dialog).toContainText('S-DONE-A2')
  await expect(dialog).toContainText('S-DONE-C')
  await expect(dialog).not.toContainText('S-OPEN-B')
  await expect(dialog.getByRole('listitem')).toHaveCount(0)
  expect(state.reads.some(url => url.pathname === '/api/shifts' && url.searchParams.get('q') === 'S-DONE' && !url.searchParams.has('user_id'))).toBe(true)
  await box.fill('')
  await expect(dialog.getByRole('listitem').getByRole('button')).toHaveCount(3)
  await expect(dialog).not.toContainText('S-DONE-A2')
  expect(health.pageErrors).toEqual([]); expect(health.consoleErrors).toEqual([])
})

test('A viewer who may see only their own shifts opens straight on the list', async ({ page, context }) => {
  const state = await fixture(context)
  state.scope = 'own'
  await enter(page, context)
  const dialog = await openHistory(page, en.shift_history)
  await expect(dialog).toContainText('S-OPEN-A')
  await expect(dialog.getByRole('listitem')).toHaveCount(0)
  await expect(dialog.getByRole('heading', { name: en.shift_history })).toBeVisible()
})

test('A longer list says so in one line', async ({ page, context }) => {
  const state = await fixture(context)
  state.hasMore = true
  await enter(page, context)
  const dialog = await openHistory(page, en.shift_history)
  await expect(dialog.getByText(en.shift_people_more.replace('{count}', '3'))).toBeVisible()
})

test('A launcher given a user skips the people level', async ({ page, context }) => {
  const health = collectPageHealth(page), state = await fixture(context)
  // cashier_a carries the fixture admin's role; the 'admin' account's fixture username does not match signIn's identity check.
  await signIn(page, E2E_ACCOUNTS.cashierA)
  await seedDeviceSettings(context, ADMIN_ORIGIN, { language: 'en' })
  await page.goto(`${ADMIN_ORIGIN}/settings#hub:settings:users`)
  // The table on a wide screen, the cards on a phone: whichever is on screen.
  const row = page.locator('tr, div.card.items-center').filter({ visible: true }).filter({ hasText: E2E_ACCOUNTS.cashierB.name })
    .filter({ has: page.getByRole('button', { name: en.shift_code, exact: true }) }).first()
  await expect(row).toBeVisible()
  state.reads.length = 0
  await row.getByRole('button', { name: en.shift_code, exact: true }).click()
  const dialog = historyDialog(page)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('heading', { name: en.shift_history })).toBeVisible()
  await expect(dialog).toContainText('S-OPEN-B')
  await expect(dialog).not.toContainText('S-OPEN-A')
  expect(state.reads.some(url => url.pathname === '/api/shifts/people')).toBe(false)
  expect(state.reads.some(url => url.pathname === '/api/shifts' && url.searchParams.get('user_id') === String(E2E_ACCOUNTS.cashierB.id))).toBe(true)
  expect(health.pageErrors).toEqual([]); expect(health.consoleErrors).toEqual([])
})

test('At 360 px the people and a person\'s shifts have no sideways scroll and tall touch targets', async ({ page, context }, info) => {
  await fixture(context)
  await enter(page, context)
  await page.setViewportSize({ width: 360, height: 800 })
  const dialog = await openHistory(page, en.shift_history)
  const rows = dialog.getByRole('listitem').getByRole('button')
  await expect(rows).toHaveCount(3)
  await page.screenshot({ path: info.outputPath('shift-people-360.png') })
  expect(await noSideways(page)).toBe(true)
  const row = rows.nth(1), rowBox = (await row.boundingBox())!
  const nameBox = (await row.getByText('Cashier A', { exact: true }).boundingBox())!
  const countBox = (await row.getByText(en.shift_people_count.replace('{count}', '3'), { exact: true }).boundingBox())!
  const lastBox = (await row.getByText(en.shift_people_last, { exact: false }).boundingBox())!
  expect(Math.abs(nameBox.y - countBox.y), 'the count is on the name\'s line').toBeLessThan(8)
  expect(countBox.x + countBox.width, 'at the right edge').toBeGreaterThan(rowBox.x + rowBox.width - 24)
  expect(lastBox.y, 'the last shift is on its own line below').toBeGreaterThan(nameBox.y + nameBox.height - 2)
  for (let i = 0; i < 3; i += 1) {
    const box = (await rows.nth(i).boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(361)
  }
  await dialog.getByRole('button', { name: /^Cashier A/ }).click()
  await expect(dialog).toContainText('S-OPEN-A')
  expect(await noSideways(page)).toBe(true)
  const back = (await dialog.getByRole('button', { name: en.back, exact: true }).first().boundingBox())!
  expect(back.height).toBeGreaterThanOrEqual(44)
  const search = (await dialog.getByPlaceholder(en.shift_person_search_placeholder).boundingBox())!
  expect(Math.abs((back.y + back.height / 2) - (search.y + search.height / 2)), 'Back and the search box share one row').toBeLessThan(6)
  expect(back.x + back.width).toBeLessThanOrEqual(search.x)
  await page.screenshot({ path: info.outputPath('shift-person-360.png') })
})
