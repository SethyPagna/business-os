'use strict'
// Stock moves while an import waits for its yes (exact shop, the real requests): a count stays the count that was confirmed, the
// step before applying says what will be written, an edited export is never passed over in silence, and written rows show at once.
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const held = (s, id) => [s.stock(id, SHOP), s.stock(id, STORE)]
const planOf = async (s, id) => { const answer = await s.call('GET', `/api/import-jobs/${id}/stock-plan`); assert.equal(answer.status, 200, JSON.stringify(answer.json)); return answer.json.plan }
const said = (plan, product) => plan.lines.filter((line) => line.productId === product).map((line) => [line.branch, line.from, line.to])
const sell = async (s, product, quantity) => { const items = [{ product, quantity }]; const answer = await s.sell({ items, payment: [{ method: 'Cash', amount_usd: s.saleTotal(items) + 1 }] }); assert.ok(answer.status < 300, JSON.stringify(answer.json)) }
const receive = async (s, productId, quantity) => {
  const answer = await s.adjust({ productId, branchId: SHOP, type: 'add', quantity, unitCostUsd: 2, supplierName: 'Supplier One' })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
}
/** Confirms whatever the step asks. */
const yes = async (s, id, body = {}) => {
  let answer = await s.imports.approve(id, body)
  if (answer.status === 409 && answer.json.confirm) answer = await s.imports.approve(id, { ...body, ...answer.json.confirm })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  return s.imports.jobRow(id)
}
const errors = (s, id, phase = 'apply') => s.imports.rowsOf(id, phase).filter((row) => row.action === 'error').map((row) => [row.line, row.message])
const count = (rows) => ({ type: 'inventory', policy: { inventory_action: 'set' }, csv: `sku,branch,quantity\n${rows.join('\n')}\n` })
const filler = Array.from({ length: 640 }, (_, at) => `NONE-${at},Shop,1`)

const cases = {}
cases['Set exact count: a sale or a delivery between the reading and the yes, and the count is still what is written'] = async (s, w) => {
  // 105 holds 12, 102 holds 40 (already at its count), 106 holds 80.
  for (const [move, now] of [[async () => { await sell(s, 105, 2); await sell(s, 102, 3) }, [10, 37]], [async () => { await receive(s, 105, 6); await receive(s, 102, 5) }, [18, 45]]]) {
    w.exec('SAVEPOINT road')
    const id = await s.imports.prepare(count(['SKU-105,Shop,9', 'SKU-102,Shop,40', 'SKU-106,Shop,80']))
    await move()
    const plan = await planOf(s, id)
    assert.deepEqual([said(plan, 105), said(plan, 102), said(plan, 106)], [[['Shop', now[0], 9]], [['Shop', now[1], 40]], []])
    const job = await yes(s, id)
    assert.deepEqual([job.status, job.last_error, errors(s, id)], ['completed', null, []])
    assert.deepEqual([held(s, 105), held(s, 102), held(s, 106)], [[9, 12], [40, 30], [80, 0]])
    s.assertLedgers('counted')
    s.imports.messages.length = 0
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}
cases['Set exact count, handed over a second time after a sale: the sale stays'] = async (s, w) => {
  const id = await s.imports.prepare(count(['SKU-105,Shop,9', 'SKU-102,Shop,40']))
  await sell(s, 102, 3)
  await yes(s, id)
  assert.deepEqual([held(s, 105), held(s, 102)], [[9, 12], [40, 30]])
  await sell(s, 105, 1); await sell(s, 102, 1)
  w.stockWrite(() => w.exec(`UPDATE import_jobs SET status='applying', phase=NULL WHERE id='${id}'`))
  s.imports.messages.push({ jobId: id, kind: 'apply' })
  await s.imports.drain()
  assert.deepEqual([held(s, 105), held(s, 102)], [[8, 12], [39, 30]], 'nothing is counted twice')
  s.assertLedgers('twice')
}
cases['Set exact count: a second count of one product far down the file is refused by its line, the first one is written'] = async (s) => {
  const id = await s.imports.prepare(count(['SKU-105,Shop,9', ...filler, 'SKU-105,Shop,7', 'SKU-105,Warehouse,8']))
  const twice = 'Row 2 already counts this product at Shop. Keep one count per product and branch.'
  assert.deepEqual(errors(s, id, 'analyze').filter(([, message]) => /already counts/.test(message)), [[643, twice]], 'said before anything is written')
  assert.deepEqual(said(await planOf(s, id), 105), [['Shop', 12, 9], ['Warehouse', 12, 8]])
  assert.equal((await yes(s, id)).status, 'completed_with_errors')
  assert.deepEqual(errors(s, id).filter(([, message]) => /already counts/.test(message)), [[643, twice]])
  assert.deepEqual(held(s, 105), [9, 8])
  s.assertLedgers('two counts')
}
cases['a removal refused when the file was read stays refused, and the other rows go on'] = async (s) => {
  const id = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'remove' }, csv: 'sku,branch,quantity\nSKU-105,Shop,15\nSKU-102,Shop,4\n' })
  assert.equal((await planOf(s, id)).refused.count, 1)
  await receive(s, 105, 6)
  const job = await yes(s, id)
  assert.deepEqual([job.status, errors(s, id).map(([line]) => line), held(s, 105), held(s, 102)], ['completed_with_errors', [2], [18, 12], [36, 30]])
  s.assertLedgers('removal')
}

// Counted today: the figure is the stock of now, whatever moves until the file is written (a past day: test-exact-import-sheet-past-day.cjs).
const [YEAR, MONTH, DATE] = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10).split('-')
const DAY = `${MONTH}/${DATE}/${YEAR}`
const sheet = (rows) => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'reconcile', auto_approve: true }, csv: `date,name,barcode,action,shop,warehouse,selling_price,cost_price,supplier\n${rows.join('\n')}\n` })
cases['a counted stock sheet: the step shows the count, also after stock moved, and a count of 0 still asks'] = async (s, w) => {
  for (const [counted, move, from] of [[0, () => receive(s, 105, 6), 18], [5, () => sell(s, 105, 2), 10], [12, () => sell(s, 105, 2), 10], [12, () => receive(s, 105, 6), 18]]) {
    w.exec('SAVEPOINT road')
    const id = await s.imports.prepare(sheet([`${DAY},Night Cream,8850000105,,${counted},,17.9,4,Supplier One`]))
    await move()
    const plan = await planOf(s, id)
    assert.deepEqual([said(plan, 105), plan.zero.count], [[['Shop', from, counted]], counted === 0 ? 1 : 0], `count ${counted}, ${from} there now`)
    if (counted === 0) assert.equal((await s.imports.approve(id, { confirm_stock_actions: true })).json.code, 'import_stock_to_zero')
    await yes(s, id, { confirm_stock_actions: true })
    assert.deepEqual([errors(s, id), held(s, 105)], [[], [counted, 12]], `count ${counted}, ${from} there before`)
    s.assertLedgers('sheet')
    s.imports.messages.length = 0
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}

const page = (file) => import(pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', file)).href)
const quoted = (value) => { const text = String(value ?? ''); return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text }
const csvOf = (rows) => { const headers = Object.keys(rows[0]); return `${[headers, ...rows.map((row) => headers.map((header) => row[header]))].map((line) => line.map(quoted).join(',')).join('\n')}\n` }
cases['an exported file in which a person changed the stock: written as the step says, or refused by its line, never passed over'] = async (s, w) => {
  const { buildProductExportRows } = await page('helpers/productExport.ts')
  const stock = w.rows('SELECT bs.product_id, bs.branch_id, b.name AS branch_name, bs.quantity FROM branch_stock bs JOIN branches b ON b.id=bs.branch_id ORDER BY bs.branch_id')
  const products = w.rows('SELECT * FROM products ORDER BY id').map((row) => ({ ...row, branch_stock: stock.filter((entry) => entry.product_id === row.id) }))
  // Night Cream (105) holds 12 and 12, Lip Tint (106) 80 at the Shop alone.
  for (const [options, product, value] of [[{}, 105, 0], [{}, 105, 12], [{}, 105, 30], [{ branchId: SHOP }, 105, 24], [{ branchId: SHOP }, 105, 5], [{ branchId: SHOP }, 105, 0], [{ branchId: STORE }, 105, 24],
    [{}, 106, 0], [{}, 106, 90], [{ branchId: SHOP }, 106, 0], [{ branchId: STORE }, 106, 80]]) {
    for (const policy of [{}, { import_mode: 'merge' }, { import_mode: 'replace_all' }]) {
      w.exec('SAVEPOINT road')
      const rows = buildProductExportRows(products.filter((entry) => policy.import_mode === 'replace_all' || entry.id === product), options)
      rows.find((row) => row.SKU === `SKU-${product}`).Stock_Quantity = value
      const label = `${JSON.stringify(options)} ${product} -> ${value} ${JSON.stringify(policy)}`
      const id = await s.imports.prepare({ type: 'products', policy, csv: csvOf(rows) })
      const plan = await planOf(s, id)
      const before = held(s, product)
      assert.equal(plan.lineCount + plan.refused.count, 1, `${label}: ${JSON.stringify(plan).slice(0, 700)}`)
      if (plan.refused.count) assert.ok(plan.refused.rows[0].message, label)
      await yes(s, id)
      const expected = [...before]
      for (const line of plan.lines) expected[line.branch === 'Shop' ? 0 : 1] = line.to
      assert.deepEqual(held(s, product), expected, label)
      if (options.branchId && plan.lines.length) assert.deepEqual(plan.lines.map((line) => [line.branch, line.to]), [[options.branchId === SHOP ? 'Shop' : 'Warehouse', value]], `${label} ${JSON.stringify(plan.refused)}`)
      s.assertLedgers(label)
      s.imports.messages.length = 0
      w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
    }
  }
}

const version = async (w) => { const kept = await w.live().env.CACHE.get('v2:products'); assert.ok(kept, 'the shop has a products version'); return kept }
cases['what a part of the file wrote shows at once, not only at the end, and also when the file stops half-way'] = async (s, w) => {
  const id = await s.imports.prepare({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,stock_quantity,branch\nLip Tint,8850000106,5,Shop\n${Array.from({ length: 640 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},,`).join('\n')}\n` })
  await receive(s, 105, 1)
  const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, {})
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  const before = await version(w)
  await s.imports.drain(1)
  assert.equal(s.stock(106, SHOP), 85, 'the first part is written')
  assert.equal(s.imports.jobRow(id).status, 'applying')
  const between = await version(w)
  assert.notEqual(between, before, 'and the lists know it')
  w.exec("CREATE TRIGGER broken BEFORE INSERT ON products WHEN NEW.name='Filler 639' BEGIN SELECT RAISE(ABORT, 'broken line'); END")
  await s.imports.drain(1).catch(() => {})
  assert.equal(s.imports.jobRow(id).status, 'failed')
  assert.notEqual(await version(w), between, 'a part that broke may have written rows as well')
}

runImportCases(cases).then(() => console.log('PASS exact import, stock moved meanwhile'), (error) => { console.error(error); process.exitCode = 1 })
