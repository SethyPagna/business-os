'use strict'
// One product on two or more rows of a products file (exact shop, the real requests). Rows that say nothing about stock leave
// it alone, whoever sends them; rows that state it end as their sum, once, also when the last step of the import runs again.
// The step before applying says the same figures that are there afterwards.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const NIGHT = 'Night Cream,8850000105'
const FRESH = 'Brand New,8850000999'
const products = (csv, policy = { import_mode: 'merge' }) => ({ type: 'products', policy, csv })
// Replacing the catalog has to name every product that holds stock; these rows say nothing else.
const others = (w, columns) => w.rows('SELECT name, barcode FROM products WHERE id<>105 ORDER BY id').map((row) => [row.name, row.barcode, ...Array(columns - 2).fill('')].join(',') + '\n').join('')
const held = (s, w, name = 'Night Cream') => {
  const { id } = w.row('SELECT id FROM products WHERE name=?', name)
  return [s.stock(id, SHOP), s.stock(id, STORE)]
}
const predicted = async (s, id) => {
  const { json } = await s.call('GET', `/api/import-jobs/${id}/stock-plan`)
  return Object.fromEntries(json.plan.lines.map((line) => [line.branch, [line.from, line.to]]))
}
const approve = async (s, id, as) => {
  const answer = await s.imports.approve(id, {}, as)
  return answer.json?.confirm ? s.imports.approve(id, answer.json.confirm, as) : answer
}

const cases = {}
const MODES = [['add', { import_mode: 'merge' }], ['fill missing details', { import_mode: 'fill_blank' }], ['replace columns', { import_mode: 'replace_columns', replace_columns: ['selling_price_usd'] }], ['replace the catalog', { import_mode: 'replace_all' }], ['no mode', {}]]
for (const [label, policy] of MODES) {
  cases[`${label}: a price list with a product on two rows leaves the stock alone`] = async (s, w) => {
    for (const [road, head, first, second] of [
      ['with a branch column', 'name,barcode,selling_price_usd,branch', `${NIGHT},23,Shop`, `${NIGHT},24,Shop`],
      ['without a branch column', 'name,barcode,selling_price_usd', `${NIGHT},23`, `${NIGHT},24`],
      ['with empty stock cells', 'name,barcode,selling_price_usd,stock_quantity,branch', `${NIGHT},23,,Shop`, `${NIGHT},24,,Shop`],
      ['one row for each branch', 'name,barcode,selling_price_usd,branch', `${NIGHT},23,Shop`, `${NIGHT},23,Warehouse`],
    ]) {
      const stock = s.stockPicture()
      const id = await s.imports.prepare(products(`${head}\n${first}\n${second}\n${others(w, head.split(',').length)}`, policy))
      assert.deepEqual(await predicted(s, id), {}, `${label}, ${road}: nothing announced`)
      assert.equal((await s.imports.approve(id)).status, 200, `${label}, ${road}: no question about stock`)
      assert.equal(s.imports.jobRow(id).status, 'completed', `${label}, ${road}: ${s.imports.jobRow(id).last_error}`)
      assert.equal(s.stockPicture(), stock, `${label}, ${road}`)
      assert.equal(w.row('SELECT COUNT(*) AS n FROM inventory_movements').n, 0, `${label}, ${road}: no movement`)
    }
    s.assertLedgers(label)
  }
}

cases['replace the catalog: rows that state a stock end as their sum, the others say nothing'] = async (s, w) => {
  const head = 'name,barcode,stock_quantity,branch'
  for (const [road, rows, shop, store] of [
    ['5 and 4', ['5,Shop', '4,Shop'], 9, 12],
    ['9 and empty', ['9,Shop', ',Shop'], 9, 12],
    ['empty and 7', [',Shop', '7,Shop'], 7, 12],
    ['a row for each branch', ['6,Shop', '8,Warehouse'], 6, 8],
    ['three rows, one without a branch', ['6,Shop', '8,Shop', '100,'], 14, 8],
    ['0 and 0', ['0,Shop', '0,Shop'], 0, 8],
  ]) {
    const id = await s.imports.prepare(products(`${head}\n${rows.map((row) => `${NIGHT},${row}\n`).join('')}${others(w, 4)}`, { import_mode: 'replace_all' }))
    const step = await predicted(s, id)
    const before = held(s, w)
    assert.equal((await approve(s, id)).status, 200, road)
    assert.equal(s.imports.jobRow(id).status, 'completed', `${road}: ${s.imports.jobRow(id).last_error}`)
    assert.deepEqual(held(s, w), [shop, store], road)
    const [first, second] = w.rows('SELECT name FROM branches WHERE id IN (?,?) ORDER BY id', SHOP, STORE).map((row) => row.name)
    const wanted = Object.fromEntries([[first, before[0], shop], [second, before[1], store]].filter(([, from, to]) => from !== to).map(([branch, from, to]) => [branch, [from, to]]))
    assert.deepEqual(step, wanted, `${road}: the step said what happened`)
    s.assertLedgers(road)
  }
}

cases['a new product on several rows starts with everything the file says'] = async (s, w) => {
  let made = 0
  for (const import_mode of ['merge', 'replace_all']) {
    for (const [road, head, rows, shop, store] of [
      ['5 and 3 in one branch', 'cost_price_usd,stock_quantity,branch', ['2,5,Shop', '2,3,Shop'], 8, 0],
      ['empty and 5', 'cost_price_usd,stock_quantity,branch', ['2,,Shop', '2,5,Shop'], 5, 0],
      ['5 and empty', 'cost_price_usd,stock_quantity,branch', ['2,5,Shop', '2,,Shop'], 5, 0],
      ['three rows, one at another cost', 'cost_price_usd,stock_quantity,branch', ['2,5,Shop', '2,4,Shop', '3,3,Shop'], 12, 0],
      ['a row for each branch', 'cost_price_usd,stock_quantity,branch', ['2,5,Shop', '2,3,Warehouse'], 5, 3],
      ['no branch column', 'cost_price_usd,stock_quantity', ['2,5', '2,3'], 8, 0],
      ['no branch column, empty and 5', 'cost_price_usd,stock_quantity', ['2,', '2,5'], 5, 0],
      ['no branch column, two costs', 'cost_price_usd,stock_quantity', ['2,5', '3,3'], 8, 0],
      ['the second branch cell left empty', 'cost_price_usd,stock_quantity,branch', ['2,5,Warehouse', '2,3,'], 3, 5],
    ]) {
      const name = `${import_mode} ${road}`
      made += 1
      const line = (row) => `"${name}",77${String(made).padStart(6, '0')},${row}\n`
      const known = import_mode === 'merge' ? '' : w.rows('SELECT name, barcode FROM products ORDER BY id').map((row) => [`"${row.name}"`, row.barcode, ...head.split(',').map(() => '')].join(',') + '\n').join('')
      const done = await s.imports.run(products(`name,barcode,${head}\n${rows.map(line).join('')}${known}`, { import_mode }))
      assert.equal(done.job.status, 'completed', `${name}: ${done.job.last_error}`)
      assert.deepEqual(held(s, w, name), [shop, store], name)
      s.assertLedgers(name)
    }
  }
}

cases['a person without the stock right changes no stock with it, and a file that states stock is refused'] = async (s, w) => {
  const stock = s.stockPicture()
  for (const [road, csv, status] of [
    ['a price list with the product twice', `name,barcode,selling_price_usd,branch\n${NIGHT},23,Shop\n${NIGHT},24,Shop\n`, 200],
    ['stock 9 and 0 without a branch', `name,barcode,stock_quantity\n${NIGHT},9\n${NIGHT},0\n`, 200],
    ['stock 9 and 0 in a branch', `name,barcode,stock_quantity,branch\n${NIGHT},9,Shop\n${NIGHT},0,Shop\n`, 403],
  ]) {
    const id = await s.imports.prepare({ ...products(csv), as: 'pricer' })
    assert.equal((await approve(s, id, 'pricer')).status, status, road)
    assert.equal(s.stockPicture(), stock, road)
  }
  void w
}

cases['the last step that runs again, and a file sent in parts, end the same'] = async (s, w) => {
  // 700 rows are two parts; the product stands on the first row and on the last one.
  const filler = Array.from({ length: 700 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},,1,Shop\n`).join('')
  const id = await s.imports.prepare(products(`name,barcode,cost_price_usd,stock_quantity,branch\n${FRESH},2,5,Shop\n${filler}${FRESH},2,3,Shop\n${NIGHT},,,Shop\n${NIGHT},,,Shop\n`))
  assert.equal((await approve(s, id)).status, 200)
  assert.equal(s.imports.jobRow(id).status, 'completed', String(s.imports.jobRow(id).last_error))
  assert.deepEqual([held(s, w, 'Brand New'), held(s, w), held(s, w, 'Filler 699')], [[8, 0], [12, 12], [1, 0]])
  const end = s.stockPicture()
  // The Worker died after the last step wrote and before it said so: the queue hands the same message over again.
  w.exec(`UPDATE import_jobs SET status='applying', phase='applying', finished_at=NULL WHERE id='${id}'`)
  s.imports.messages.push({ jobId: id, kind: 'apply' })
  await s.imports.drain()
  assert.equal(s.stockPicture(), end)
  s.assertLedgers('again')
}

const RIGHTS = { products: true, inventory: true, 'inventory:adjust': false, product_cost_view: true, product_cost_edit: true, branches: true }
runImportCases(cases, { accounts: { pricer: { permissions: RIGHTS } } }).then(() => console.log('PASS exact import, one product on several rows'), (error) => { console.error(error); process.exitCode = 1 })
