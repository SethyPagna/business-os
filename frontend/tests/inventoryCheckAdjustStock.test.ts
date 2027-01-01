// Owner, 1 Jan 2027: on the Inventory page a product's window has "Adjust stock", for people who may adjust stock. It opens the
// stock window for that product and branch on Set, with Add and Remove one tap away, whatever the Fix stock switch says.
// Run: node tests/inventoryCheckAdjustStock.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MountedSurface } from './mountedComponentHarness.ts'

const harness = await createHarness({ observe: ['api/actorReadScope.ts'] })
const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>()
window.addEventListener = (type: string, listener: unknown) => { if (listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(listener as EventListenerOrEventListenerObject) } }
window.removeEventListener = (type: string, listener: unknown) => { if (listener) listeners.get(type)?.delete(listener as EventListenerOrEventListenerObject) }
window.dispatchEvent = event => { for (const listener of [...listeners.get(event.type) ?? []]) { if (typeof listener === 'function') listener.call(window, event); else listener.handleEvent(event) }; return true }
const entries: string[] = ['https://admin.example.test/inventory#hub:inventory:products']
let entryIndex = 0
const applyLocation = (url: string) => {
  const next = new URL(url, window.location.href)
  Object.assign(window.location, { href: next.href, pathname: next.pathname, search: next.search, hash: next.hash })
}
window.history.pushState = (_state, _unused, url) => { entries.splice(entryIndex + 1); entries.push(new URL(String(url), window.location.href).href); entryIndex += 1; applyLocation(entries[entryIndex]) }
window.history.replaceState = (_state, _unused, url) => { entries[entryIndex] = new URL(String(url), window.location.href).href; applyLocation(entries[entryIndex]) }
applyLocation(entries[0])

const row = { id: 12, name: 'Test variant', quantity: 14, unit: 'pcs', damaged_quantity: 2, barcode: '885000111' }
const stored = { ...row, stock_quantity: 14, selling_price_usd: 5, branch_stock: [{ branch_id: 1, branch_name: 'Test branch', quantity: 12 }] }
const read: unknown[][] = []
let listReads = 0
let lots: number[] = []
const permissions = { inventory: true, inventory_checks: true, inventory_check_show_barcode: true, inventory_check_show_stock: true }
const app = {
  user: {} as Record<string, unknown>, page: 'inventory', authReady: true, canWriteToServer: true, t: (key: string) => key, getPermissionTier: () => 'none', can: () => false,
  fmtUSD: (value: unknown) => '$' + Number(value).toFixed(2), fmtKHR: (value: unknown) => Number(value).toFixed(0), settings: { navigation_mode: 'sections' }, language: 'en', AccessDenied: () => 'Access denied',
  usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, notify() {}, navigateTo() {},
}
const doubles = {
  'api/actorReadScope.ts': {
    captureActorReadScope: () => ({ authority: 'test', channel: 'inventoryChecks', revision: '1' }), captureActorWriteIdentity: () => ({ owner: 'test', epoch: 1 }),
    isActorReadScopeCurrent: () => true, isActorWriteIdentityCurrent: () => true,
  },
  'api/inventoryChecksTransport.ts': {
    captureInventoryCheckWriteScope: (context: unknown, isCurrent: unknown) => ({ context, readScope: {}, writeIdentity: {}, isCurrent }),
    readInventoryCheckList: async () => { throw Object.assign(new Error('Not found'), { status: 404, code: 'not_found' }) },
    readInventoryCheckProducts: async () => { listReads += 1; return { items: [row], total: 1, page: 1, pageSize: 20, simple: true, branches: [{ id: 1, name: 'Test branch' }], summary: { not_checked: 1, in_check: 0, ok: 0, issue: 0, total: 1 }, facets: { brands: [], categories: [] }, facetsLimited: { brands: false, categories: false }, capabilities: { fixStock: false } } },
    readInventoryCheckSessions: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
  },
  'api/productReadTransport.ts': { getProductsByIds: async (...args: unknown[]) => { read.push(args); return { items: [stored] } } },
  'api/batchesTransport.ts': { getProductBatches: async () => ({ batches: lots.map((quantity, index) => ({ id: 20 + index, quantity, received_at: `2026-09-1${index}T03:00:00.000Z` })) }) },
  'api/methods.ts': { getProductFilters: async () => ({ brands: [] }), searchProducts: async () => ({ items: [stored], total: 1 }) },
  'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
  'api/inventoryWriteTransport.ts': { getInventoryReasons: async () => ({}) },
}
const buttons = (surface: MountedSurface, attribute: string) => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute(attribute) !== null)
const open = async (user: Record<string, unknown>) => {
  localStorage.clear()
  app.user = user
  const surface = await harness.mount({ component: 'components/inventory/InventoryChecksPage.tsx', app, doubles, props: {} })
  const product = () => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Test variant')
  await surface.waitFor(() => product().length > 0, 'the product')
  await surface.click(product()[0])
  await surface.settle()
  return surface
}

try {
  const admin = await open({ id: 1, username: 'owner', role_code: 'admin', permissions })
  await admin.waitFor(() => buttons(admin, 'data-check-adjust-stock').length > 0, 'Adjust stock')
  const [adjust] = buttons(admin, 'data-check-adjust-stock')
  assert.ok(adjust, 'an administrator sees Adjust stock with the Fix stock switch off')
  assert.equal(adjust.textContent.trim(), 'Adjust stock')
  assert.equal(buttons(admin, 'data-check-fix-stock').length, 0)
  await admin.click(adjust)
  await admin.waitFor(() => admin.findAll((node) => node.getAttribute('role') === 'radio').length >= 3, 'Add, Remove and Set')
  const chosen = admin.findAll((node) => node.getAttribute('role') === 'radio' && node.getAttribute('aria-checked') === 'true').map((node) => node.textContent.trim())
  assert.deepEqual([...new Set(chosen)], ['Set'], 'it opens on Set')
  assert.deepEqual(read, [[[12], { include: 'branch_stock' }]], 'the product is read as it is now, once')
  await admin.waitFor(() => admin.findAll((node) => node.hasAttribute('data-stock-session-line')).length === 1, 'the window of that product')
  assert.ok(admin.text().includes('Test variant'))
  // One window for the one product: the session's page is not drawn behind it, so one close button shows.
  const drawn = admin.findAll((node) => node.tagName === 'BUTTON' && /\bwindow-close\b/.test(String(propsOf(node).className))).filter((node) => { for (let at: any = node; at; at = at.parentNode) if (at.nodeType === 1 && /(^| )hidden( |$)/.test(String(propsOf(at)?.className || ''))) return false; return true })
  assert.equal(drawn.length, 1, 'one close button')
  const add = admin.find((node) => node.getAttribute('role') === 'radio' && node.textContent.trim() === 'Add', 'Add')
  assert.notEqual(add.getAttribute('aria-disabled'), 'true', 'Add is one tap away')
  await admin.unmount()

  const staff = await open({ id: 7, username: 'staff', role_code: 'employee', permissions })
  assert.equal(buttons(staff, 'data-check-adjust-stock').length, 1, 'the right itself is what counts, not the role')
  await staff.unmount()
  const cashier = await open({ id: 8, username: 'cashier', role_code: 'employee', permissions: { ...permissions, inventory: false, 'inventory:view': true } })
  assert.equal(buttons(cashier, 'data-check-adjust-stock').length, 0, 'without the right there is no button')
  await cashier.unmount()
  // A Set writes one received date: while typing, the window says what that date and the branch will hold.
  for (const language of ['en', 'km']) {
    const words = JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>
    Object.assign(app, { language, t: (key: string) => words[key] || key })
    for (const [dates, said] of [
      [[3, 9], `${words.stock_set_this_date} 9 → 66 · ${words.stock} 12 → 69`],
      [[12], `${words.stock} 12 → 66`],
    ] as Array<[number[], string]>) {
      lots = dates
      const surface = await open({ id: 1, username: 'owner', role_code: 'admin', permissions })
      await surface.waitFor(() => buttons(surface, 'data-check-adjust-stock').length > 0, 'Adjust stock')
      await surface.click(buttons(surface, 'data-check-adjust-stock')[0])
      const figures = () => surface.findAll((node) => node.getAttribute('data-set-figures') !== null)
      await surface.waitFor(() => surface.findAll((node) => node.getAttribute('id') === 'stock-session-qty').length === 1, 'the quantity box')
      await surface.settle()
      assert.equal(figures().length, 0, 'nothing is typed yet')
      await surface.type(surface.find((node) => node.getAttribute('id') === 'stock-session-qty', 'Set to'), '66')
      await surface.settle()
      assert.deepEqual(figures().map((node) => node.textContent), [said], `${language}, ${dates.length} date(s)`)
      await surface.unmount()
    }
  }
  console.log('PASS inventoryCheckAdjustStock')
} finally {
  await harness.close()
}
