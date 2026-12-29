'use strict'
// Stock that arrives between midnight and seven in the morning in Cambodia (exact shop, the real requests): its received date is
// that day, by hand and by file alike. In UTC it is still the day before.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const RealDate = Date
// The next half past one in the night in Cambodia (18:30 UTC).
const NIGHT = Math.floor(RealDate.now() / 86_400_000) * 86_400_000 + 18.5 * 3600_000
const day = new RealDate(NIGHT + 7 * 3600_000).toISOString().slice(0, 10)
const atNight = async (work) => {
  globalThis.Date = class extends RealDate {
    constructor(...parts) { if (parts.length) super(...parts); else super(NIGHT) }
    static now() { return NIGHT }
  }
  try { return await work() } finally { globalThis.Date = RealDate }
}
const received = (w, product) => w.rows('SELECT substr(pb.received_at,1,10) AS day, b.quantity FROM product_batches pb JOIN branch_batch_stock b ON b.batch_id=pb.id WHERE pb.variant_product_id=? AND b.branch_id=1 ORDER BY pb.id DESC LIMIT 1', product).map((row) => [row.day, row.quantity])[0]
const inventory = (action, rows) => ({ type: 'inventory', policy: { source: 'inventory_modal', inventory_action: action }, csv: `sku,branch,quantity,unit_cost_usd,supplier\n${rows}\n` })

runImportCases({
  async 'received at half past one in the night: the day is the one in Cambodia'(s, w) {
    assert.notEqual(day, new RealDate(NIGHT).toISOString().slice(0, 10))
    await atNight(async () => {
      const byHand = await s.call('POST', '/api/inventory/adjust', { productId: 105, branchId: SHOP, type: 'add', quantity: 2, unitCostUsd: 9, supplierName: 'Supplier One', reason: 'by hand', client_request_id: 'night-by-hand' })
      assert.ok(byHand.status < 300, JSON.stringify(byHand.json))
      assert.deepEqual(received(w, 105), [day, 2], 'by hand')
      for (const [name, file, product, quantity] of [
        ['Add', inventory('add', 'SKU-102,Shop,3,1.95,Supplier One'), 102, 3],
        ['Set above the stock', inventory('set', 'SKU-104,Shop,64,,'), 104, 4],
        ['a products file', { type: 'products', policy: { import_mode: 'merge' }, csv: 'name,sku,barcode,stock_quantity,cost_price_usd,supplier,branch\nNight Balm,SKU-901,8850000901,6,2,Supplier One,Shop\n' }, null, 6],
      ]) {
        const done = await s.imports.run(file)
        assert.equal(done.job.status, 'completed', `${name}: ${JSON.stringify(done.applied.map((row) => row.message))}`)
        assert.deepEqual(received(w, product ?? w.row("SELECT id FROM products WHERE sku='SKU-901'").id), [day, quantity], name)
        s.assertLedgers(name)
      }
    })
  },
  async 'a date in the file stays the day of the file'(s, w) {
    await atNight(async () => {
      const done = await s.imports.run({ ...inventory('add', ''), csv: 'sku,branch,quantity,unit_cost_usd,supplier,date\nSKU-102,Shop,3,1.95,Supplier One,2026-11-05\n' })
      assert.equal(done.job.status, 'completed', JSON.stringify(done.applied.map((row) => row.message)))
      assert.equal(received(w, 102)[0], '2026-11-05')
    })
  },
}).then(() => console.log('PASS exact import, the received day'), (error) => { console.error(error); process.exitCode = 1 })
