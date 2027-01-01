// "Return to Supplier" is offered under Stock changes too (owner, 1 Jan 2027): the same window as on the Returns page, to
// the same people, whom POST /api/returns/supplier also admits (returns:add and the cost rights).
// Run: node tests/stockLedgerSupplierReturn.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, MemoryNode } from './mountedComponentHarness.ts'

const en = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => en[key] || key
const rects = MemoryNode.prototype.getClientRects
MemoryNode.prototype.getClientRects = function (): unknown[] { return this.isConnected ? [{}] : [] }
const harness = await createHarness()

const open = (user: Record<string, unknown>, can: (section: string, action: string) => boolean) => harness.mount({
  component: 'components/products/StockChangeSection.tsx', props: { t },
  app: { t, page: 'products', user, can, notify() {}, fmtUSD: String, fmtKHR: String, settings: {}, usdSymbol: '$' },
  doubles: {
    'api/productReadTransport.ts': { getStockLedger: async () => ({ items: [], total: 0, totalPages: 1 }) },
    'api/branchTransport.ts': { getBranches: async () => [] },
  },
})
type Surface = Awaited<ReturnType<typeof open>>
const offered = (surface: Surface) => surface.findAll((node) => node.getAttribute('data-ledger-supplier-return') !== null)
const windows = (surface: Surface) => surface.findAll((node) => node.getAttribute('role') === 'dialog').map((node) => node.textContent)
const admin = { id: 1, username: 'fixture', role_code: 'admin' }

try {
  {
    const surface = await open(admin, () => true)
    assert.equal(offered(surface).length, 1)
    assert.equal(offered(surface)[0].textContent, 'Return to Supplier')
    assert.equal(windows(surface).length, 0, 'nothing of the window is loaded before it is asked for')
    await surface.click(offered(surface)[0])
    await surface.waitFor(() => windows(surface).some((text) => text.includes('Return to Supplier')), 'the supplier return window')
    await surface.unmount()
  }
  {
    const surface = await open(admin, (section, action) => !(section === 'returns' && action === 'add'))
    assert.equal(offered(surface).length, 0, 'no button without the right to add a return')
    await surface.unmount()
  }
  {
    const surface = await open({ id: 2, username: 'seller', role_code: 'staff', permissions: { products: true, returns: true } }, () => true)
    assert.equal(offered(surface).length, 0, 'no button without the cost rights the server asks for')
    await surface.unmount()
  }
  console.log('PASS Stock changes offers Return to Supplier, the Returns window, to those the server admits')
} finally {
  MemoryNode.prototype.getClientRects = rects
  await harness.close()
}
