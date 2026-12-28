// The needed fields of the sales windows carry the red asterisk and frame, and each window has one close: the X.
// Run: node tests/salesFieldMarks.test.ts
import assert from 'node:assert/strict'
import { createHarness, propsOf, type Harness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const app = { t: (key: string) => key, notify() {}, settings: {}, user: { id: 1 } }
const harness: Harness = await createHarness()
let failed = 0
async function runTest(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const buttonsSaying = (surface: MountedSurface, word: string) => surface.findAll((node) => node.tagName === 'BUTTON' && node.textContent.trim() === word).length
const closeControls = (surface: MountedSurface) => surface.findAll((node) => node.tagName === 'BUTTON' && node.getAttribute('aria-label') === 'Close').length
const marks = (surface: MountedSurface) => surface.findAll((node) => node.hasAttribute('data-required-mark')).length
const red = (node: MemoryNode) => node.className.includes('!border-red-600')
const note = (surface: MountedSurface) => surface.find((node) => node.tagName === 'TEXTAREA', 'the note box')
const radio = (surface: MountedSurface, word: string) => surface.find((node) => node.getAttribute('role') === 'radio' && node.textContent.trim() === word, `the ${word} choice`)
const confirmButton = (surface: MountedSurface) => surface.find((node) => node.tagName === 'BUTTON' && node.textContent.trim() === 'Confirm', 'Confirm')

await runTest('customer name: asterisk, aria, red frame after a save with no name, no second Cancel', async () => {
  const saved: unknown[] = []
  const surface = await harness.mount({
    component: 'components/sales/SaleCustomerNameModal.tsx', app, doubles: {},
    props: { currentName: 'Dara', currentPhone: '012', translate: (_key: string, fallback: string) => fallback, onSave: async (edit: unknown) => { saved.push(edit); return true }, onClose() {} },
  })
  const input = surface.field('sale_customer_name')
  assert.equal(marks(surface), 1)
  assert.equal(input.getAttribute('aria-required'), 'true')
  assert.equal(red(input), false)
  assert.equal(buttonsSaying(surface, 'Cancel'), 0)
  assert.equal(closeControls(surface), 1)
  await surface.type(input, ' ')
  await surface.click(surface.button('Save'))
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.equal(red(input), true)
  assert.equal(saved.length, 0)
  await surface.type(input, 'Sok')
  assert.equal(red(input), false)
  await surface.unmount()
})

await runTest('cancel one sale: the note of Other has a label with the asterisk, and turns red after a try', async () => {
  const sent: unknown[] = []
  const surface = await harness.mount({ component: 'components/sales/CancelSaleModal.tsx', app, doubles: {}, props: { label: 'S-1', t: () => undefined, onClose() {}, onConfirm: (payload: unknown) => sent.push(payload) } })
  await surface.click(radio(surface, 'Mistake'))
  assert.equal(note(surface).getAttribute('aria-label'), 'Details')
  assert.equal(marks(surface), 1)
  await surface.click(radio(surface, 'Other'))
  assert.equal(note(surface).getAttribute('aria-label'), 'What happened?')
  assert.equal(note(surface).getAttribute('placeholder') || '', '')
  const label = surface.find((node) => node.tagName === 'LABEL' && node.textContent.startsWith('What happened?'), 'a visible label over the box')
  assert.equal(label.getAttribute('for'), note(surface).getAttribute('id'))
  assert.equal(marks(surface), 2)
  assert.equal(red(note(surface)), false)
  await surface.click(confirmButton(surface))
  assert.equal(sent.length, 0)
  assert.equal(red(note(surface)), true)
  assert.equal(note(surface).getAttribute('aria-invalid'), 'true')
  assert.equal(note(surface).ownerDocument.activeElement === note(surface), true)
  await surface.type(note(surface), 'No answer')
  assert.equal(red(note(surface)), false)
  await surface.click(confirmButton(surface))
  assert.equal(sent.length, 1)
  await surface.unmount()
})

await runTest('cancel several sales: the same box, and a try opens the sale that misses its note', async () => {
  const sent: unknown[] = []
  const surface = await harness.mount({ component: 'components/sales/BulkSaleCancelModal.tsx', app, doubles: {}, props: { sales: [{ id: 1, receipt: 'A-1' }, { id: 2, receipt: 'A-2' }], translate: (_key: string, english: string) => english, onClose() {}, onConfirm: (drafts: unknown) => sent.push(drafts) } })
  const header = (receipt: string) => surface.find((node) => node.tagName === 'BUTTON' && node.textContent.includes(receipt), receipt)
  await surface.click(radio(surface, 'Mistake'))
  await surface.click(header('A-2'))
  await surface.click(radio(surface, 'Other'))
  await surface.click(header('A-1'))
  await surface.click(confirmButton(surface))
  assert.equal(sent.length, 0)
  assert.equal(String(propsOf(header('A-2'))['aria-expanded']), 'true')
  assert.equal(note(surface).getAttribute('aria-label'), 'What happened?')
  assert.equal(red(note(surface)), true)
  await surface.unmount()
})

await runTest('import window: no second Close, and Import takes the row', async () => {
  const surface = await harness.mount({ component: 'components/sales/SalesImportModal.tsx', app, doubles: {}, props: { onClose() {}, onDone: async () => {}, t: (key: string) => key } })
  assert.equal(buttonsSaying(surface, 'close') + buttonsSaying(surface, 'Close'), 0)
  assert.equal(closeControls(surface), 1)
  const run = surface.find((node) => node.tagName === 'BUTTON' && node.textContent.trim() === 'Import sales', 'Import sales')
  assert.equal(run.className.split(/\s+/).includes('w-full'), true)
  await surface.unmount()
})

await harness.close()
if (failed) { console.error(`${failed} test(s) failed`); process.exit(1) }
