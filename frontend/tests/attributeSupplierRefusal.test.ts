// "Attribute supplier" of one product: when a date already counts for another supplier, the window says so in the language of the page and stays open.
// Run: node tests/attributeSupplierRefusal.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { after } from 'node:test'
import { createHarness } from './mountedComponentHarness.ts'

const km = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
const harness = await createHarness()
after(() => harness.close())

test('the ticked dates are always sent; after a refusal the list is read again and what was taken out stays out', async () => {
  const notices: string[] = [], sent: unknown[] = []
  let closed = 0, read = 0, answer: () => unknown = () => { throw Object.assign(new Error('gone'), { status: 409, code: 'received_date_gone' }) }
  const lot = (id: number) => ({ id, lot_code: null, batch_number: id, received_at: `2026-10-${id}`, supplier_name: null })
  const props = {
    productId: 50, lots: [lot(11), lot(12), lot(13)], tr: (key: string, fallback?: string) => km[key] ?? fallback ?? key,
    notify: (message: unknown) => { notices.push(String(message)) }, onClose: () => { closed += 1 }, onDone: () => { read += 1 },
  }
  const surface = await harness.mount({
    component: 'components/products/surfaces/AttributeSupplierModal.tsx',
    app: { t: (key: string) => km[key] ?? key, language: 'km', user: { id: 1 }, settings: {}, can: () => true, hasPermission: () => true, notify() {} },
    props,
    doubles: {
      'api/contactsTransport.ts': { getSuppliers: async () => [{ id: 5, name: 'Kim Heng' }] },
      'api/productWriteTransport.ts': { backfillProductSupplier: async (_product: number, _supplier: number, ids: unknown) => { sent.push(ids); return answer() } },
    },
  })
  const field = surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') !== 'checkbox', 'the supplier field')
  await surface.call(field, 'onFocus', [{ target: field, currentTarget: field }])
  await surface.settle()
  await surface.type(field, 'Kim Heng')
  const save = async () => { await surface.click(surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('role') !== 'option').at(-1)!); await surface.settle() }
  await save()
  assert.deepEqual([sent, notices, closed, read], [[[11, 12, 13]], [km.supplier_line_gone], 0, 1], 'all ticked: the dates of this list by their ids, never "all of the product"')
  const boxes = () => surface.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'checkbox')
  await surface.call(boxes()[0], 'onChange', [{ target: boxes()[0], currentTarget: boxes()[0] }])
  // The report is read again: its list is empty for a moment, then 12 is gone and 14, received meanwhile, is new.
  const sentBefore = sent.length
  await surface.render({ ...props, lots: [] })
  await surface.render({ ...props, lots: [lot(11), lot(13), lot(14)] })
  assert.equal(boxes().length, 3)
  answer = () => { throw new Error('Network connection lost') }
  await save()
  assert.equal(sent.length, sentBefore + 1)
  const again = sent.at(-1) as number[]
  assert.ok(again.length > 0 && again.every((id) => id === 11 || id === 13), `only dates of the list that the person left ticked: ${again}`)
  assert.deepEqual([closed, read], [0, 1], 'after a lost answer the list stays, so the same save can be sent again')
  answer = () => ({ success: true, updated: 0, already: true })
  await save()
  assert.deepEqual(sent.at(-1), again)
  assert.equal(notices.at(-1), km.supplier_attributed_n.replace('{n}', String(again.length)).replace('{name}', 'Kim Heng'), 'a repeat of a saved save says how many dates have it')
  assert.deepEqual([closed, read], [1, 2])
  await surface.unmount()
})

test('the refusal is read in Khmer, and nothing closes', async () => {
  const notices: string[] = []
  let closed = 0
  const surface = await harness.mount({
    component: 'components/products/surfaces/AttributeSupplierModal.tsx',
    app: { t: (key: string) => km[key] ?? key, language: 'km', user: { id: 1 }, settings: {}, can: () => true, hasPermission: () => true, notify() {} },
    props: {
      productId: 50, lots: [{ id: 11, lot_code: null, batch_number: 1, received_at: '2026-10-01', supplier_name: 'Beta' }],
      tr: (key: string, fallback?: string) => km[key] ?? fallback ?? key, notify: (message: unknown) => { notices.push(String(message)) }, onClose: () => { closed += 1 }, onDone() {},
    },
    doubles: {
      'api/contactsTransport.ts': { getSuppliers: async () => [{ id: 5, name: 'Kim Heng' }] },
      'api/productWriteTransport.ts': {
        backfillProductSupplier: async () => { throw Object.assign(new Error('Some of these received dates already count for Beta.'), { status: 409, code: 'supplier_already_set' }) },
      },
    },
  })
  const field = surface.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') !== 'checkbox', 'the supplier field')
  await surface.call(field, 'onFocus', [{ target: field, currentTarget: field }])
  await surface.settle()
  await surface.type(field, 'Kim Heng')
  await surface.click(surface.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('role') !== 'option').at(-1)!)
  await surface.settle()
  assert.deepEqual(notices, [km.supplier_already_set])
  assert.equal(closed, 0)
  await surface.unmount()
})
