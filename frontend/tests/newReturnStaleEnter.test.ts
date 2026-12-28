// New return: Enter pressed before the list has caught up with the typed number never opens a receipt from the older list.
import assert from 'node:assert/strict'
import { createHarness, propsOf } from './mountedComponentHarness.ts'

const harness = await createHarness()
const row = (id: number) => ({ id, receipt_number: `R-000${id}`, total_usd: 5, created_at: '2026-09-20 10:00:00', customer_name: 'Sokha' })
const opened: string[] = []
let later = 0

const page = await harness.mount({
  component: 'components/returns/NewReturnModal.tsx',
  props: { notify: () => {}, fmtUSD: (value: unknown) => String(value), onClose: () => {}, onSuccess: () => {} },
  app: { t: (key: string) => key, page: 'returns', settings: {}, user: { id: 1 }, hasPermission: () => true, notify: () => {}, fmtUSD: String, fmtKHR: String },
  doubles: {
    'api/returnsReadTransport.ts': {
      // The first lookup of the second number is the debounced one, still on its way when Enter is pressed.
      lookupReturnReceipts: async ({ query }: { query: string }) => {
        if (query === 'R-000') return [row(7), row(8)]
        later += 1
        return later === 1 ? new Promise(() => {}) : [row(9)]
      },
      getReturns: async () => [],
      getReturnReasonPresets: async () => ({}),
    },
    'api/salesTransport.ts': { getSales: async ({ id }: { id: number }) => { opened.push(String(id)); return [] } },
  },
})
try {
  const box = () => page.find((node) => node.getAttribute('id') === 'return-receipt-search', 'the receipt search')
  await page.type(box(), 'R-000')
  await page.waitFor(() => page.findAll((node) => node.getAttribute('role') === 'option').length === 2, 'the two receipts')
  await page.type(box(), 'R-0009')
  assert.deepEqual(opened, [])
  const press = propsOf(box()).onKeyDown as (event: { key: string; preventDefault: () => void }) => void
  press({ key: 'Enter', preventDefault: () => {} })
  await page.waitFor(() => opened.length > 0, 'a receipt opened')
  assert.deepEqual(opened, ['9'])
  console.log('PASS Enter on a number the list has not caught up with opens that receipt, not an earlier one')
} finally {
  await page.unmount()
  await harness.close()
}
