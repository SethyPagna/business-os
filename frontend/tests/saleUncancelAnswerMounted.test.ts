// Un-cancel asks a question. "No", and a change that was not saved, used to close the sale window as if it had been done (review of 28 Dec 2026).
import assert from 'node:assert/strict'
import { createHarness, MemoryNode } from './mountedComponentHarness.ts'

MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness({ observe: ['api/methods.ts', 'api/productSearchIndex.ts'] })
;(globalThis as unknown as { fetch: unknown }).fetch = async (input: unknown) => new Response(
  JSON.stringify(String(input).includes('/api/sales/money-precision-capability') ? { money_precision_version: 1, schema_ready: true, historical_edit_ready: true } : {}),
  { status: 200, headers: { 'content-type': 'application/json' } },
)
const sale = {
  id: 5, receipt_number: 'R-5', sale_status: 'cancelled', status_before_cancel: 'completed', cancelled_at: '2026-10-20 04:00:00', cancel_reason: 'mistake', branch_id: 1, money_precision_version: 0, exchange_rate: 4100,
  subtotal_usd: 2, total_usd: 2, total_khr: 8200, discount_usd: 0, amount_paid_usd: 2, amount_paid_khr: 0, created_at: '2026-10-20 03:00:00',
  items: [{ id: 11, sale_id: 5, product_id: 7, product_name: 'Soap', quantity: 1, applied_price_usd: 2, applied_price_khr: 8200, total_usd: 2, total_khr: 8200 }],
}

async function uncancel(answer: unknown): Promise<{ asked: unknown[]; closed: number }> {
  const asked: unknown[] = []
  let closed = 0
  const surface = await harness.mount({
    component: 'components/sales/SaleDetailModal.tsx',
    props: {
      sale, settings: {}, onClose: () => { closed += 1 }, t: (key: string) => key, fmtUSD: (value: number) => `$${value}`, fmtKHR: (value: number) => String(value),
      onStatusChange: async (...call: unknown[]) => { asked.push(call.slice(0, 2)); return answer },
    },
    app: { user: { id: 3, role_code: 'admin', permissions: { all: true } }, authReady: true, t: (key: string) => key, can: () => true, notify() {}, navigateTo() {}, language: 'en', settings: {}, hasPermission: () => true, getPermissionTier: () => 'full' },
    doubles: {
      'api/batchesTransport.ts': { getTrackedBatchProductIds: async () => ({ productIds: [] }), getProductBatches: async () => ({ batches: [] }) },
      'api/methods.ts': { searchProducts: async () => ({ items: [], total: 0 }) },
      'api/productSearchIndex.ts': { useProductSearchIndex: () => 0 },
    },
  })
  try {
    await surface.click(surface.find((node) => node.tagName === 'BUTTON' && node.textContent.includes('uncancel_sale'), 'Un-cancel'))
    await surface.settle()
  } finally { await surface.unmount() }
  return { asked, closed }
}

try {
  assert.deepEqual(await uncancel(false), { asked: [[5, 'completed']], closed: 0 }, '"No", or not saved: the sale stays open')
  assert.deepEqual(await uncancel({ statusUpdatedAt: '2026-12-28 03:00:00' }), { asked: [[5, 'completed']], closed: 1 }, 'done: the window closes')
  console.log('PASS Un-cancel closes the sale only when it was done')
} finally { await harness.close() }
