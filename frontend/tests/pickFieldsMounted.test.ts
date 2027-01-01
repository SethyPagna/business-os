// Owner, 1 January: "some options when input doesn't show the options ... in android i see arrow, but in ios there is no
// arrow. make it user friendly, show like search functions". One field behaves that way everywhere: an arrow of our own, the
// choices on a tap with nothing typed, typing narrows, a pick lands on mousedown (before the blur), a new word stays.
//
// Run: node tests/pickFieldsMounted.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, propsOf, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const harness = await createHarness()
const mounted: MountedSurface[] = []
let failed = 0
async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) } finally {
    for (const page of mounted.splice(0)) await page.unmount()
  }
}
const app = { t: (key: string) => key, language: 'en', notify: () => {}, can: () => true, settings: {}, user: { id: 1, role_code: 'admin' }, page: 'test', syncChannel: null }

const byId = (page: MountedSurface, id: string): MemoryNode => page.find((node) => node.getAttribute('id') === id, `#${id}`)
const rows = (page: MountedSurface): MemoryNode[] => page.findAll((node) => node.getAttribute('role') === 'option')
const names = (page: MountedSurface): string[] => rows(page).map((node) => node.textContent.replace('✓', ''))
const arrows = (page: MountedSurface): MemoryNode[] => page.findAll((node) => node.getAttribute('data-field-arrow') !== null)
const focus = (page: MountedSurface, node: MemoryNode) => page.call(node, 'onFocus', [{ target: node }])
const key = async (page: MountedSurface, node: MemoryNode, name: string) => page.call(node, 'onKeyDown', [{ key: name, preventDefault() {}, stopPropagation() {}, nativeEvent: {} }])
async function press(page: MountedSurface, node: MemoryNode): Promise<boolean> {
  let held = false
  await page.call(node, 'onMouseDown', [{ preventDefault() { held = true } }])
  return held
}
const row = (page: MountedSurface, name: string): MemoryNode => {
  const found = rows(page).find((node) => node.textContent.replace('✓', '') === name)
  assert.ok(found, `no row ${name} in ${JSON.stringify(names(page))}`)
  return found
}

const FIELD = 'components/shared/SuggestionTextInput.tsx'
async function field(over: Record<string, unknown> = {}) {
  const changes: string[] = []
  const props: Record<string, unknown> = { id: 'brand', value: '', options: ['Cendre', 'Belle Roux', 'Lumi Care'], ariaLabel: 'Brand', ...over }
  props.onChange = (value: string) => { changes.push(value); props.value = value }
  const page = await harness.mount({ component: FIELD, props, app, doubles: {} })
  mounted.push(page)
  const input = byId(page, 'brand')
  const type = async (text: string) => { await page.type(input, text); await page.render({ ...props }) }
  return { page, input, props, changes, type }
}

await check('the arrow is there when there are choices, and not when there are none', async () => {
  const some = await field()
  assert.equal(arrows(some.page).length, 1)
  assert.equal(arrows(some.page)[0].getAttribute('aria-label'), 'Show choices')
  await some.page.unmount()
  const none = await field({ options: [] })
  assert.equal(arrows(none.page).length, 0)
})

await check('a tap on a filled field shows every choice, the chosen one marked', async () => {
  const { page, input } = await field({ value: 'Belle Roux' })
  await focus(page, input)
  assert.deepEqual(names(page), ['Cendre', 'Belle Roux', 'Lumi Care'])
  assert.equal(row(page, 'Belle Roux').getAttribute('aria-current'), 'true')
  assert.equal(row(page, 'Cendre').getAttribute('aria-current'), null)
})

await check('the arrow opens and closes the list, keeps the focus in the field, and opens it again after a pick', async () => {
  const { page, input, changes, props } = await field()
  assert.equal(await press(page, arrows(page)[0]), true, 'mousedown on the arrow is held, so the field keeps the focus')
  await page.click(arrows(page)[0])
  assert.equal(rows(page).length, 3)
  assert.equal(document.activeElement as unknown, input)
  await page.click(arrows(page)[0])
  assert.equal(rows(page).length, 0)
  await page.click(arrows(page)[0])
  assert.equal(await press(page, row(page, 'Lumi Care')), true, 'a pick is held on mousedown, which comes before the blur')
  assert.deepEqual(changes, ['Lumi Care'])
  assert.equal(rows(page).length, 0, 'the list closes on a pick')
  await page.render({ ...props })
  await page.click(input)
  assert.equal(rows(page).length, 3, 'a tap on the field that kept the focus opens it again')
})

await check('typing narrows, and a new word stays as typed', async () => {
  const { page, input, type, changes } = await field()
  await focus(page, input)
  await type('lu')
  assert.deepEqual(names(page), ['Lumi Care'])
  await type('Nova')
  assert.equal(rows(page).length, 0)
  assert.equal(changes.at(-1), 'Nova')
})

await check('keyboard: arrows move, Enter takes the row and does not reach the form, Escape closes', async () => {
  let enters = 0
  const { page, input, changes } = await field({ inputProps: { onKeyDown: (event: { key: string }) => { if (event.key === 'Enter') enters += 1 } } })
  await focus(page, input)
  await key(page, input, 'ArrowDown')
  await key(page, input, 'ArrowDown')
  await key(page, input, 'Enter')
  assert.deepEqual(changes, ['Belle Roux'])
  assert.equal(enters, 0, 'the host does not save on the Enter that took a row')
  await key(page, input, 'Enter')
  assert.equal(enters, 1, 'with the list closed Enter is the form\'s again')
  await key(page, input, 'ArrowDown')
  assert.ok(rows(page).length)
  await key(page, input, 'Escape')
  assert.equal(rows(page).length, 0)
})

await check('a fetched list is asked for only when the field is first opened', async () => {
  let asked = 0
  const { page, input } = await field({ options: [], onRequestOptions: () => { asked += 1 } })
  assert.equal(asked, 0)
  assert.equal(arrows(page).length, 1, 'not yet known, so the arrow offers to look')
  await focus(page, input)
  assert.ok(asked > 0)
  assert.equal(arrows(page).length, 0, 'the list came back empty: no arrow')
})

await check('the saved stock reasons are read when the field is opened, never on load', async () => {
  let reads = 0
  const page = await harness.mount({
    component: 'components/inventory/SavedReasonInput.tsx',
    props: { type: 'transfer', id: 'reason', value: '', ariaLabel: 'Reason', onChange: () => {} },
    app,
    doubles: { 'api/inventoryTransport.ts': { getInventoryReasons: async () => { reads += 1; return { items: [{ id: 'a', type: 'transfer', label: 'Restock' }, { id: 'b', type: 'adjust', label: 'Broken' }] } } } },
  })
  mounted.push(page)
  assert.equal(reads, 0)
  await focus(page, byId(page, 'reason'))
  assert.equal(reads, 1)
  assert.deepEqual(names(page), ['Restock'])
})

await check('the supplier search of a supplier return has the arrow and marks the chosen supplier', async () => {
  const picked: string[] = []
  const props: Record<string, unknown> = { id: 'supplier', contacts: [{ id: 4, name: 'Glow Co' }, { id: 5, name: 'Lumi' }], value: '4', onChange: (id: string) => picked.push(id) }
  const page = await harness.mount({ component: 'components/contacts/ContactPicker.tsx', props, app, doubles: {} })
  mounted.push(page)
  assert.equal(arrows(page).length, 1)
  await page.click(arrows(page)[0])
  assert.equal(rows(page).length, 2)
  assert.match(row(page, 'Glow Co').textContent, /✓/)
})

await check('expense label: our list; a picked saved label still brings its type, and the saved body is the same', async () => {
  const saved: Array<Record<string, unknown>> = []
  const fee = { id: 4, fee_type: 'expense', label: '', amount_usd: 2, amount_khr: 0, fee_date: '2026-09-11', sale_id: null, branch_id: 1, delivery_contact_id: null, notes: null, created_by: 1, created_by_name: 'Sok', created_at: '2026-09-11T01:00:00Z', updated_at: '2026-09-11T01:00:00Z' }
  const page = await harness.mount({
    component: 'components/fees/FeeForm.tsx',
    props: { fee, onSave: async (payload: Record<string, unknown>) => { saved.push(payload) }, onClose: () => {}, labelSuggestions: [] },
    app,
    doubles: {
      'api/feesTransport.ts': { getFeeLabels: async () => ({ labels: [{ label: 'Grab', fee_type: 'delivery' }, { label: 'Lunch', fee_type: 'expense' }] }), getFeeTypes: async () => ({ types: [] }), getPendingFeeCreate: () => null },
      'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Main', is_active: true }] },
    },
  })
  mounted.push(page)
  await page.click(arrows(page)[0])
  assert.deepEqual(names(page), ['Grab', 'Lunch'])
  await press(page, row(page, 'Grab'))
  await page.call(page.find((node) => node.tagName === 'FORM', 'the form'), 'onSubmit', [{ preventDefault() {} }])
  assert.equal(saved.length, 1)
  assert.deepEqual([saved[0].label, saved[0].fee_type], ['Grab', 'delivery'])
})

await check('supplier return reason: our list of the saved reasons', async () => {
  const page = await harness.mount({
    component: 'components/returns/NewSupplierReturnModal.tsx',
    props: { notify: () => {}, fmtUSD: String, fmtKHR: String, onClose: () => {}, onSuccess: () => {} },
    app,
    doubles: {
      'api/branchTransport.ts': { getBranches: async () => [{ id: 1, name: 'Store', is_active: true, is_default: true }] },
      'api/contactReadTransport.ts': { getSuppliers: async () => [] },
      'api/inventoryTransport.ts': { getInventorySummary: async () => [] },
      'api/returnsReadTransport.ts': { getReturnReasonPresets: async () => ({ supplier: ['Expired', 'Leaking'] }) },
    },
  })
  mounted.push(page)
  const input = byId(page, 'supplier-return-reason')
  assert.equal(input.getAttribute('list'), null, 'no native list')
  await focus(page, input)
  assert.ok(names(page).includes('Expired stock'), `the saved reasons show with nothing typed: ${JSON.stringify(names(page))}`)
  await press(page, row(page, 'Expired stock'))
  assert.equal(propsOf(byId(page, 'supplier-return-reason')).value, 'Expired stock')
})

// Screens too large to mount for one field: the wiring is read from the source, the behaviour is the shared field's above.
await check('no native list is left, and every changed field goes through the shared one', () => {
  for (const file of ['components/fees/FeeForm.tsx', 'components/pos/POS.tsx', 'components/returns/NewSupplierReturnModal.tsx']) {
    assert.doesNotMatch(read(file), /<datalist|\slist="/, file)
  }
  const pos = read('components/pos/POS.tsx')
  assert.match(pos, /<SuggestionTextInput id="pos-delivery-search"[\s\S]{0,700}selectDelivery\(option\.payload/)
  assert.match(pos, /options=\{posPaymentMethods\}[\s\S]{0,200}updatePaymentDetail\(detail\.id, \{ method \}\)/)
  const products = read('components/products/Products.tsx')
  assert.match(products, /id="bulk-product-supplier"[^\n]*options=\{suppliers\}[^\n]*setBulkEditForm\(f=>\(\{\.\.\.f,supplier\}\)\)/)
  assert.match(products, /id="bulk-product-brand"[^\n]*options=\{brandOptions\}[^\n]*setBulkEditForm\(f=>\(\{\.\.\.f,brand\}\)\)/)
  assert.equal(read('components/branches/TransferModal.tsx').match(/<SavedReasonInput\s+type="transfer"[\s\S]{0,500}onChange=\{setReason\}/g)?.length, 2)
  assert.match(read('components/products/StockChangeSection.tsx'), /<SavedReasonInput[\s\S]{0,200}onChange=\{setEditingReason\}/)
  assert.match(read('components/products/StockInSessionsSection.tsx'), /<SavedReasonInput type="adjust"[^\n]*patchLineDraft\(\{ reason \}\)/)
})

await harness.close()
if (failed) process.exitCode = 1
