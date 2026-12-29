// Field history on a product and on a contact: where the affordance is, what
// it reads, and who may see it.
//
// The owner, Sep 22 2026: "having records in sales, returns, stock changes,
// products, invoices, etc... make sure these records are having them there as
// well as in the actual audit log".
//
// The rendered contract (rows, who, before/after, press-to-open, both packs)
// is pinned in recordsFloatRendered.test.ts against the real component, and
// the per-entity before/after fixtures in auditLogEntityLabels.test.ts. What
// is pinned HERE is the wiring no rendered test can see: the endpoint, the
// cache key, the permission tier, and the sibling surfaces that must carry the
// same affordance -- a product has TWO detail panes and contacts have THREE
// tabs, and a capability on one of them only is a capability nobody finds.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

let failed = 0
const test = (name: string, fn: () => void): void => {
  try { fn(); console.log(`PASS ${name}`) }
  catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

test('one record\'s trail is read from the audit endpoint, scoped and per record', () => {
  const transport = read('../src/api/auditLogTransport.ts')
  assert.match(transport, /export function getEntityAuditRecords\(entity: string, entityId: string \| number/)
  assert.match(transport, /entityId: String\(entityId\)/, 'without the id filter this is the whole audit log')
  assert.match(transport, /`audit_log:entity:\$\{entity\}:\$\{entityId\}`/, 'a shared cache key would show product A history on product B')
  // There is no honest offline version of "who edited this product": the
  // generic fallback answers with the newest rows the device holds, whatever
  // record they belong to.
  const entityRead = transport.slice(transport.indexOf('export function getEntityAuditRecords'))
  assert.match(entityRead, /raceLocalFallback: false/)
  assert.match(entityRead, /\n {4}null,\n/, 'the entity-scoped read must pass NO local fallback at all')
  // POSITIVE CONTROL: the page-level read in the same file DOES keep its local
  // mirror fallback, so the assertion above is capable of failing.
  const pageRead = transport.slice(transport.indexOf('export function getAuditLogs'), transport.indexOf('export function getEntityAuditRecords'))
  assert.match(pageRead, /getLocalDbModule\(\)/)
})

test('the float is the shared one, keyed on the record it shows', () => {
  const float = read('../src/components/shared/EntityRecordsFloat.tsx')
  assert.match(float, /import RecordsFloat from '\.\/RecordsFloat\.tsx'/)
  assert.match(float, /recordKey=\{`\$\{entity\}:\$\{entityId\}`\}/)
  assert.match(float, /adapter=\{ENTITY_RECORDS_ADAPTER\}/)
  assert.match(float, /getEntityAuditRecords\(entity, entityId\)\.then\(auditPayloadToRecords\)/)
  // A second copy of the chrome or of the change table is the thing this
  // wrapper exists to prevent.
  assert.doesNotMatch(float, /<Modal |<FilterMenu |<thead/)
})

test('BOTH product detail panes carry the product\'s edits, on the same terms', () => {
  // Since 27 Dec 2026 the Products pane holds them in Stock records (also on Inventory's live window); the older
  // Inventory pane, which no route mounts, keeps its Records button.
  const inventory = read('../src/components/inventory/ProductDetailModal.tsx')
  const products = read('../src/components/products/surfaces/ProductDetailModal.tsx')
  for (const pane of [inventory, products]) assert.match(pane, /getPermissionTier\('audit_log'\) === 'full'/)
  assert.match(inventory, /data-product-field-history=""/)
  assert.match(inventory, /entity="product"/)
  assert.match(inventory, /leading-relaxed[^]{0,80}field_history/)
  assert.doesNotMatch(products, /data-product-field-history/, 'no separate Records button')
  assert.match(products, /audit=\{canReadFieldHistory\}/)
  assert.match(products, /data-product-stock-records=""/)
  const records = read('../src/components/products/surfaces/ProductDetailStockRecords.tsx')
  assert.match(records, /getEntityAuditRecords\('product', productId/)
  assert.match(records, /getPermissionTier\('audit_log'\) === 'full'/)
})

test('the phone gets it too: the product pane renders it in the one links row at every width', () => {
  // UI-DETAIL 2.3: the pane used to place its links in a desktop column and a
  // phone block (one hidden by CSS). Now there is ONE links row, shown at every
  // width; Received dates leads it, and Stock records follows for a reader with either right.
  const pane = read('../src/components/products/surfaces/ProductDetailModal.tsx').replace(/\r\n/g, '\n')
  assert.match(pane, /report && \(showHistory \|\| \(canReadFieldHistory && productId > 0\)\) \?/)
  const row = pane.slice(pane.lastIndexOf('<div', pane.indexOf('data-detail-links-row')), pane.indexOf('data-detail-links-row'))
  assert.doesNotMatch(row, /\bhidden\b|sm:hidden/, 'the links row is not hidden at any width')
  assert.match(pane, /<Suspense fallback=\{<div className="flex flex-wrap gap-1\.5">\{leadingPills\}<\/div>\}>/, 'the chip shows while the report chunk loads')
})

// The float is opened by a minority of readers (it needs the audit_log 'full'
// tier) from six different pages, so it must not be on any page's startup
// path. Two halves have to hold at once, and one without the other is a silent
// no-op: the consumer imports it lazily, AND vite gives it a chunk of its own.
// Left to the '/src/components/shared/' catch-all it lands in 'app-shared',
// which every one of these pages already loads statically -- the lazy import
// then buys nothing and EntityRecordsFloat's audit transport rides along into
// every page (measured on a real build: catalog-products 31 -> 32 chunks, past
// the tests/performanceBudgets.test.ts budget).
test('the float is never on a page\'s startup path: lazy at the consumer AND its own chunk', () => {
  const products = read('../src/components/products/surfaces/ProductDetailModal.tsx')
  assert.match(products, /const StockRecordsFloat = lazyRetry\(\(\) => import\('[^']*ProductDetailStockRecords\.tsx'\)/)
  assert.doesNotMatch(products, /^import StockRecordsFloat from/m)
  const consumers = [
    '../src/components/inventory/ProductDetailModal.tsx',
    '../src/components/contacts/CustomersTab.tsx',
    '../src/components/contacts/SuppliersTab.tsx',
    '../src/components/contacts/DeliveryTab.tsx',
  ]
  for (const path of consumers) {
    const source = read(path)
    assert.match(source, /const EntityRecordsFloat = lazyRetry\(\(\) => import\('[^']*EntityRecordsFloat\.tsx'\)/, `${path} does not load the float on open`)
    assert.doesNotMatch(source, /^import EntityRecordsFloat from/m, `${path} still imports the float statically`)
    assert.match(source, /<Suspense fallback=\{null\}>\s*\n\s*<EntityRecordsFloat/, `${path} renders a lazy component with no boundary`)
  }
  const config = read('../vite.config.ts')
  const ownChunk = config.indexOf("normalized.includes('/src/components/shared/RecordsFloat.tsx')")
  const catchAll = config.indexOf("if (normalized.includes('/src/components/shared/')) return 'app-shared'")
  assert.ok(ownChunk > 0, 'RecordsFloat has no chunk rule, so it falls into app-shared')
  const rule = config.slice(ownChunk, config.indexOf("return 'records-float'", ownChunk))
  assert.match(rule, /EntityRecordsFloat\.tsx'\)/)
  // The view-only details float is imported only by RecordsFloat; it must ride
  // the same chunk or it lands in app-shared and grows the public catalog
  // closure past tests/performanceBudgets.test.ts.
  assert.match(rule, /RecordDetailFloat\.tsx'\)\s*\) \{\s*$/)
  // POSITIVE CONTROL: rule order is the whole point -- the same rule written
  // below the catch-all is dead code, and this comparison is what catches it.
  assert.ok(catchAll > 0, 'the app-shared catch-all moved; this ordering check is measuring nothing')
  assert.ok(ownChunk < catchAll, 'the records-float rule sits after the app-shared catch-all and never runs')
})

test('all THREE contact tabs carry it, each under its own audit entity', () => {
  const tabs: Array<[string, string]> = [
    ['../src/components/contacts/CustomersTab.tsx', 'customer'],
    ['../src/components/contacts/SuppliersTab.tsx', 'supplier'],
    ['../src/components/contacts/DeliveryTab.tsx', 'delivery_contact'],
  ]
  for (const [path, entity] of tabs) {
    const tab = read(path)
    assert.match(tab, new RegExp(`entity="${entity}"`), `${path} does not read the ${entity} trail`)
    assert.match(tab, /'field_history', 'Records'/, `${path} has no Records button (owner, 30 Sep: "Records" instead of "Field history")`)
    assert.match(tab, /getPermissionTier\('audit_log'\) === 'full'/, `${path} does not gate on the tier that sees the whole trail`)
    // Closing the float returns to the detail it was opened from, rather than
    // dropping the reader back to the list.
    assert.match(tab, /onClose=\{\(\) => setModal\('detail'\)\}/, `${path} closes the float to the wrong place`)
    // Loaded on open, like every other modal in these tabs.
    assert.match(tab, /const EntityRecordsFloat = lazyRetry\(/, `${path} pulls the float into the tab's own chunk`)
  }
})

test('Field history is named in BOTH packs', () => {
  const en = JSON.parse(read('../src/lang/en.json')) as Record<string, string>
  const km = JSON.parse(read('../src/lang/km.json')) as Record<string, string>
  assert.equal(typeof en.field_history, 'string')
  assert.equal(typeof km.field_history, 'string')
  assert.notEqual(km.field_history, en.field_history, 'the Khmer pack still holds the English words')
})

if (failed) { console.error(`${failed} entity records surface case(s) failed`); process.exit(1) }
console.log('entity records surface: all cases pass')
