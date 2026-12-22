import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

// The Worker refuses every GET /api/inventory/* to a user without Inventory
// view (routes/inventory.ts gate). An employee with Inventory Check but no
// Inventory view used to send GET /api/inventory/reasons on every open of the
// Inventory Check page, and GET /api/inventory/tagged-lots from Products, and
// got a 403 each time. Both reads now wait for the view.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')

type Effect = { run: () => unknown; deps: unknown[] }
function mountHook(enabled: boolean | undefined): { requests: number; reasons: unknown[] } {
  const effects: Effect[] = []
  const state: unknown[] = []
  let requests = 0
  let slot = 0
  const fakeReact = {
    useState: (initial: unknown) => { const i = slot++; if (!(i in state)) state[i] = initial; return [state[i], (v: unknown) => { state[i] = v }] },
    useEffect: (run: () => unknown, deps: unknown[]) => { effects.push({ run, deps }) },
    useCallback: (fn: unknown) => fn,
  }
  const code = transformSync(read('src/utils/useSavedStockReasons.ts'), { loader: 'ts', format: 'cjs' }).code
  const mod = { exports: {} as Record<string, unknown> }
  const fakeRequire = (id: string): unknown => {
    if (id === 'react') return fakeReact
    return { getInventoryReasons: () => { requests += 1; return new Promise(() => {}) } }
  }
  new Function('require', 'module', 'exports', code)(fakeRequire, mod, mod.exports)
  const hook = mod.exports.useSavedStockReasons as (type?: string, enabled?: boolean) => unknown[]
  const reasons = enabled === undefined ? hook('adjust') : hook('adjust', enabled)
  for (const effect of effects) effect.run()
  return { requests, reasons }
}

assert.equal(mountHook(false).requests, 0, 'no Inventory view: zero requests to /api/inventory/reasons')
assert.deepEqual(mountHook(false).reasons, [], 'no Inventory view: the free-text box is all that is offered')
assert.equal(mountHook(true).requests, 1, 'Inventory view: exactly one request')
assert.equal(mountHook(undefined).requests, 1, 'other callers pass no flag and still read once')

const page = read('src/components/inventory/InventoryChecksPage.tsx')
assert.match(page, /effectivePermissions\(user\)\.can\('inventory', 'view'\)/, 'the page reads the real Inventory view right')
assert.match(page, /useSavedStockReasons\('adjust', canViewInventory\)/, 'the page passes the guard to the reasons hook')

const products = read('src/components/products/Products.tsx')
assert.match(products, /const canViewInventory = can\('inventory', 'view'\)/, 'Products reads the Inventory view right')
assert.match(
  products,
  /if \(!uncovered\.length \|\| !canViewInventory\) \{ setTaggedLots\(foldedRows\); return \}\n\s+let cancelled = false\n\s+getTaggedLots\(/,
  'Products reads tagged lots only with Inventory view, and shows the folded rows otherwise',
)
assert.match(products, /\[canViewInventory, foldedTagged, notify, tr, visibleIdsSignature\]/, 'the effect re-runs when the right changes')

const supplierModal = read('src/components/returns/NewSupplierReturnModal.tsx')
const loaderSource = /async function loadSupplierReturnInventory[\s\S]*?\n\}\n/.exec(supplierModal)?.[0] ?? ''
assert.ok(loaderSource, 'the supplier return inventory loader is found')
async function supplierInventoryRequests(canViewInventory: boolean): Promise<number> {
  let requests = 0
  const code = transformSync(`${loaderSource}\nexport { loadSupplierReturnInventory }`, { loader: 'ts', format: 'cjs' }).code
  const mod = { exports: {} as Record<string, unknown> }
  const loadInventoryTransport = async () => ({ getInventorySummary: async () => { requests += 1; return [{ product_id: 1 }] } })
  new Function('module', 'exports', 'loadInventoryTransport', code)(mod, mod.exports, loadInventoryTransport)
  const load = mod.exports.loadSupplierReturnInventory as (branchId: string, canView: boolean) => Promise<unknown[]>
  const rows = await load('1', canViewInventory)
  assert.equal(rows.length, canViewInventory ? 1 : 0)
  return requests
}
assert.equal(await supplierInventoryRequests(false), 0, 'no Inventory view: the supplier return picker sends no /api/inventory/summary request')
assert.equal(await supplierInventoryRequests(true), 1, 'Inventory view: exactly one /api/inventory/summary request')
assert.match(supplierModal, /const canViewInventory = effectivePermissions\(user\)\.can\('inventory', 'view'\)/, 'the supplier return modal reads the real Inventory view right')
assert.match(supplierModal, /loadSupplierReturnInventory\(branchId, canViewInventory\)/, 'the modal passes the right to the loader')
assert.match(supplierModal, /\}, \[branchId, canViewInventory\]\)/, 'the load re-runs when the right changes')

const emptyListLine = /filteredProducts\.length === 0 \? \(\n\s+<div [^>]*>\{(.*?)\}<\/div>\n\s+\) : \(/.exec(supplierModal)?.[1] ?? ''
assert.ok(emptyListLine, 'the empty product list line is found')
function emptyListText(canViewInventory: boolean): string {
  const tr = (key: string, fallback: string) => `${key}|${fallback}`
  return new Function('canViewInventory', 'tr', `return (${emptyListLine})`)(canViewInventory, tr) as string
}
assert.equal(emptyListText(false), 'supplier_return_needs_inventory_view|You need Inventory view to pick products.', 'no Inventory view: the list says why it is empty')
assert.ok(!emptyListText(false).includes('no_data'), 'no Inventory view: "No data" is not shown')
assert.equal(emptyListText(true), 'no_data|No data', 'Inventory view: the empty list still says No data')
assert.ok(!emptyListText(true).includes('needs_inventory_view'), 'Inventory view: the permission line is not shown')

console.log('inventoryReadsNeedInventoryView.test.ts passed')
