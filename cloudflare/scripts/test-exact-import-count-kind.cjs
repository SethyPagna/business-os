'use strict'
// A file is a count: units that a file lowers are written as "count" (inventory_movements.removal_kind), units it raises carry no
// word, and the losses stay as they were. No column of the file can say something else.
const path = require('node:path')
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const loaded = { exports: {} }
new Function('module', 'exports', require('esbuild').buildSync({
  entryPoints: [path.join(__dirname, '..', 'src', 'lib', 'removalLosses.ts')], bundle: true, write: false, format: 'cjs', platform: 'node',
}).outputFiles[0].text)(loaded, loaded.exports)
const losses = (w) => w.row(`SELECT COUNT(*) AS n FROM inventory_movements m WHERE ${loaded.exports.removalLossMovementWhere('m')}`).n

const CREAM = 105, SOAP = 104 // Night Cream goes down by 3, Oat Soap goes up by 3
const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const inventory = (action, rows) => ({ type: 'inventory', policy: { source: 'inventory_modal', inventory_action: action }, csv: `sku,name,quantity,branch_name,unit_cost_usd,removal_kind\n${rows.join('\n')}\n` })
const written = async (s, file, answer = { confirm_stock_actions: true }) => {
  const id = await s.imports.prepare(file)
  for (let ask = 0; ask < 3; ask += 1) {
    const said = await s.imports.approve(id, answer)
    if (said.status === 200) break
    assert.ok(said.status === 409 && said.json.confirm, JSON.stringify(said.json))
    answer = { ...answer, ...said.json.confirm }
  }
  assert.equal(s.imports.jobRow(id).status, 'completed', JSON.stringify(s.imports.jobRow(id)))
}

const FILES = {
  'stock file, Set': [true, (s, down, up) => written(s, inventory('set', [`SKU-105,Night Cream,${down},Shop,,lost`, `SKU-104,Oat Soap,${up},Shop,0.12,lost`]))],
  'stock file, Remove': [false, (s) => written(s, inventory('remove', ['SKU-105,Night Cream,3,Shop,,lost']))],
  'stock sheet, counted': [true, (s, down, up) => written(s, { type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'reconcile' },
    csv: `date,name,barcode,action,shop,cost_price,supplier,removal_kind\n${today},Night Cream,8850000105,,${down},,,lost\n${today},Oat Soap,8850000104,,${up},0.12,Supplier One,lost\n` })],
  'products file that replaces the figure': [true, (s, down, up, w) => written(s, { type: 'products', policy: { import_mode: 'replace_all' },
    csv: `name,barcode,selling_price_usd,stock_quantity,branch,removal_kind\n${w.rows('SELECT id, name, barcode, selling_price_usd AS price FROM products WHERE is_active=1 ORDER BY id')
      .map(({ id, name, barcode, price }) => `"${name}",${barcode},${price},${id === CREAM ? `${down},Shop` : id === SOAP ? `${up},Shop` : ','},lost`).join('\n')}\n` })],
  'dated count': [true, async (s, down, up) => {
    const entries = [[CREAM, down], [SOAP, up]].map(([productId, count]) => ({ date: today, productId, branchId: SHOP, count, removal_kind: 'lost' }))
    const seen = await s.call('POST', '/api/inventory/dated-stock-count/preview', { entries })
    const done = await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries, confirm_zero_key: seen.json.stock?.zero?.key })
    assert.equal(done.status, 200, JSON.stringify(done.json))
  }],
}
const cases = {}
for (const [name, [raises, write]] of Object.entries(FILES)) {
  cases[`${name}: what goes down is a count and no loss, what goes up carries no word`] = async (s, w) => {
    const [last, lost, cream, soap] = [w.row('SELECT MAX(id) AS id FROM inventory_movements').id ?? 0, losses(w), s.stock(CREAM, SHOP), s.stock(SOAP, SHOP)]
    await write(s, cream - 3, soap + 3, w)
    assert.deepEqual([s.stock(CREAM, SHOP), s.stock(SOAP, SHOP)], [cream - 3, raises ? soap + 3 : soap])
    const kinds = w.rows('SELECT product_id AS product, quantity, removal_kind AS kind FROM inventory_movements WHERE id > ? ORDER BY product_id', last)
    assert.deepEqual(kinds.map((row) => [row.product, Math.abs(row.quantity), row.kind]), [...(raises ? [[SOAP, 3, null]] : []), [CREAM, 3, 'count']])
    assert.equal(losses(w), lost, 'the losses are as before')
    s.assertLedgers(name)
  }
}
runImportCases(cases).then(() => console.log('PASS exact import, a file is a count'), (error) => { console.error(error); process.exitCode = 1 })
