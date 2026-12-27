'use strict'
// A products file does what the words of its way say (exact shop, the real requests). Add: every matched row adds its quantity,
// whatever its cost, and its price and details are written. Replace: the figure, the price and the cost of the file are taken as
// they stand. A file that says neither may not touch stock that is there once the shop has sold something.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const NIGHT = 'Night Cream,8850000105'
const PRESETS = ['sku', 'category', 'brand', 'unit', 'supplier', 'description', 'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days', 'discount']
const TAKE = `"${JSON.stringify(Object.fromEntries(PRESETS.map((field) => [field, 'use_imported']))).replaceAll('"', '""')}"`
const file = (csv, policy) => ({ type: 'products', policy, csv })
const ADD = { import_mode: 'merge' }
const held = (s, id = 105) => [s.stock(id, SHOP), s.stock(id, STORE)]
const night = (w, ...columns) => Object.values({ ...w.row(`SELECT ${columns.join(', ')} FROM products WHERE id=105`) })
const others = (w, columns) => w.rows('SELECT name, barcode FROM products WHERE id<>105 ORDER BY id').map((row) => [row.name, row.barcode, ...Array(columns - 2).fill('')].join(',') + '\n').join('')
const stepOf = async (s, id) => {
  const { plan } = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json
  return { stock: Object.fromEntries(plan.lines.map((line) => [`${line.name}, ${line.branch}`, [line.from, line.to]])), totals: plan.totals, fields: Object.fromEntries(plan.fields.map((entry) => [entry.field, [entry.examples[0].from, entry.examples[0].to]])), unused: plan.unused.map((entry) => entry.field), refused: plan.refused }
}
const sellOne = async (s) => { const sale = await s.sell({ items: [{ product: 106, quantity: 1 }], payment: [{ method: 'Cash', amount_usd: 1.05 }] }); assert.equal(sale.status, 200, JSON.stringify(sale.json)) }

const cases = {}
cases['Add adds for every matched row: the same cost, another cost, no cost'] = async (s, w) => {
  const branch = w.row('SELECT name FROM branches WHERE id=?', SHOP).name
  let stock = 12
  for (const [road, cost] of [['the stored cost', w.row('SELECT cost_price_usd AS c FROM products WHERE id=105').c], ['another cost', 8.25], ['no cost', ''], ['the same row again', '']]) {
    const id = await s.imports.prepare(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${NIGHT},${cost},10,Shop\n`, ADD))
    // The same product, branch and quantity was written a moment ago: the person says that it came once more.
    if (stock > 12) {
      assert.deepEqual((await stepOf(s, id)).stock, {}, road)
      assert.equal((await s.imports.approve(id, { write_again: true })).json.code, 'import_rows_again', road)
    }
    const step = await stepOf(s, id)
    assert.deepEqual([step.stock, step.totals], [{ [`Night Cream, ${branch}`]: [stock, stock + 10] }, { from: stock, to: stock + 10 }], road)
    assert.equal((await s.imports.approve(id)).status, 200, `${road}: adding asks for no yes`)
    stock += 10
    assert.deepEqual(held(s), [stock, 12], road)
    s.assertLedgers(road)
  }
}
cases['Add: two rows are two deliveries, a typed 0 and an empty cell add nothing, each branch gets its own'] = async (s) => {
  for (const [road, rows, shop, store] of [
    ['5 and 4 at one cost', ['8,5,Shop', '8,4,Shop'], 21, 12],
    ['6 and 3 at two costs', ['8,6,Shop', '9,3,Shop'], 30, 12],
    ['0', ['8,0,Shop'], 30, 12],
    ['empty', ['8,,Shop'], 30, 12],
    ['a row for each branch', ['8,1,Shop', '8,2,Warehouse'], 31, 14],
  ]) {
    const done = await s.imports.run(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${rows.map((row) => `${NIGHT},${row}\n`).join('')}`, ADD))
    assert.equal(done.job.status, 'completed', road)
    assert.deepEqual(held(s), [shop, store], road)
    s.assertLedgers(road)
  }
}
cases['Add: a delivery at another cost keeps the price and the details of its row'] = async (s, w) => {
  const id = await s.imports.prepare(file(`name,barcode,category,supplier,selling_price_usd,cost_price_usd,stock_quantity,branch,_field_rules\n${NIGHT},Hair,Supplier Two,30,8.25,10,Shop,${TAKE}\n`, ADD))
  const step = await stepOf(s, id)
  assert.deepEqual([step.fields.category, step.fields.supplier, step.fields.selling_price_usd, step.unused], [['Skin', 'Hair'], [null, 'Supplier Two'], [21.99, 30], []])
  assert.equal(Object.hasOwn(step.fields, 'cost_price_usd'), false, 'the cost follows from the delivery, the step does not guess it')
  assert.equal((await s.imports.approve(id)).status, 200)
  assert.deepEqual([night(w, 'category', 'supplier', 'selling_price_usd'), held(s)], [['Hair', 'Supplier Two', 30], [22, 12]])
  // 12 at 9.8755 and 12 at 10 were there, 10 at 8.25 came.
  assert.ok(Math.abs(night(w, 'cost_price_usd')[0] - (12 * 9.8755 + 12 * 10 + 10 * 8.25) / 34) < 0.001, `cost ${night(w, 'cost_price_usd')[0]}`)
  const record = JSON.parse(w.row("SELECT new_value FROM audit_logs WHERE entity='product' AND entity_id='105' ORDER BY id DESC").new_value)
  assert.deepEqual([record.category, record.selling_price_usd, Object.hasOwn(record, 'cost_price_usd')], ['Hair', 30, false])
  // The lower price is not taken by Add, and that is said.
  const lower = await s.imports.prepare(file(`name,barcode,selling_price_usd,cost_price_usd,stock_quantity,branch\n${NIGHT},20,8,1,Shop\n`, ADD))
  assert.deepEqual((await stepOf(s, lower)).unused, ['selling_price_usd'])
}
cases['a delivery by file ends as the same delivery by hand'] = async (s, w) => {
  const picture = () => ({ held: held(s), cost: night(w, 'cost_price_usd', 'stock_quantity'), lots: w.rows(`SELECT pb.unit_cost_usd AS cost, substr(pb.received_at,1,10) AS received, b.branch_id AS branch, b.quantity AS quantity
    FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id WHERE pb.variant_product_id=105 AND b.quantity<>0 ORDER BY 2,3,1`).map((row) => ({ ...row })) })
  for (const cost of [9, 9.8755]) {
    w.exec('SAVEPOINT hand')
    const byHand = await s.adjust({ productId: 105, branchId: SHOP, type: 'add', quantity: 10, unitCostUsd: cost, supplierName: 'Supplier One', receivedDate: '2026-12-20' })
    assert.equal(byHand.status, 200, JSON.stringify(byHand.json))
    const hand = picture()
    w.exec('ROLLBACK TO hand'); w.exec('RELEASE hand')
    w.exec('SAVEPOINT file')
    await s.imports.run(file(`name,barcode,cost_price_usd,stock_quantity,branch,received_date\n${NIGHT},${cost},10,Shop,12/20/2026\n`, ADD))
    assert.deepEqual(picture(), hand, `at ${cost}`)
    w.exec('ROLLBACK TO file'); w.exec('RELEASE file')
  }
}
cases['Replace takes the stock, the price and the cost of the file, also lower ones and at another cost'] = async (s, w) => {
  const head = 'name,barcode,selling_price_usd,wholesale_price_usd,cost_price_usd,stock_quantity,branch'
  for (const [row, stock, price, cost] of [['20,15,8.25,7,Shop', 7, 20, 8.25], ['19.5,14,9.5,30,Shop', 30, 19.5, 9.5], ['25,16,9.5,30,Shop', 30, 25, 9.5]]) {
    const id = await s.imports.prepare(file(`${head}\n${NIGHT},${row}\n${others(w, 7)}`, { import_mode: 'replace_all' }))
    assert.deepEqual((await stepOf(s, id)).unused, [], row)
    assert.equal((await s.imports.approve(id)).status, 200, row)
    assert.equal(s.imports.jobRow(id).status, 'completed', String(s.imports.jobRow(id).last_error))
    assert.deepEqual([held(s), night(w, 'selling_price_usd', 'cost_price_usd')], [[stock, 12], [price, cost]], row)
    s.assertLedgers(row)
  }
  const stock = s.stockPicture()
  await s.imports.run(file(`${head}\n${NIGHT},18,13,7,500,Shop\n`, { import_mode: 'replace_columns', replace_columns: ['selling_price_usd', 'cost_price_usd'] }))
  assert.deepEqual([night(w, 'selling_price_usd', 'cost_price_usd', 'wholesale_price_usd'), s.stockPicture()], [[18, 7, 16], stock], 'the chosen columns only')
}
cases['a file that says neither Add nor Replace: refused once the shop has sales, by the line and before anything is written'] = async (s, w) => {
  const csv = `name,barcode,selling_price_usd,cost_price_usd,stock_quantity,branch\n${NIGHT},30,,10,Shop\nClay Mask,8850000103,9,1,10,Shop\nLip Tint,8850000106,2,,79,Shop\nMint Balm,8850000102,6,,,Shop\nClay Mask,8850000103,,,4,Warehouse\nBrand New,8850000999,3,1,5,Shop\n`
  await sellOne(s)
  const id = await s.imports.prepare(file(csv, {}))
  const rows = s.imports.rowsOf(id, 'analyze')
  assert.deepEqual(rows.map((row) => [row.line, row.action, row.code, row.params]), [
    [2, 'error', 'import_stock_choice_needed', { stock: '12', value: '10' }], [3, 'error', 'import_stock_choice_needed', { stock: '40', value: '10' }],
    [4, 'update', null, null], [5, 'update', null, null], [6, 'update', null, null], [7, 'create', null, null]], 'the figure that is there, a row without one, a branch without stock and a new product go on')
  assert.match(rows[0].message, /^There are 12 in stock and the file says 10\./)
  assert.equal((await s.imports.approve(id)).status, 200)
  assert.deepEqual([held(s), night(w, 'selling_price_usd'), held(s, 103), held(s, 106), w.row('SELECT selling_price_usd AS p FROM products WHERE id=102').p], [[12, 12], [21.99], [40, 4], [79, 0], 6])
  s.assertLedgers('no choice')
  // A person's own choice on the row is a choice.
  const chosen = await s.imports.prepare(file(csv, {}))
  assert.equal((await s.call('PATCH', `/api/import-jobs/${chosen}/decisions`, { decisions: { 2: { field_overrides: { _action: 'override_add' } } } })).status, 200)
  assert.equal((await approveAll(s, chosen)).status, 200)
  assert.deepEqual(held(s), [22, 12])
}
const approveAll = async (s, id) => { const answer = await s.imports.approve(id); return answer.json?.confirm ? s.imports.approve(id, answer.json.confirm) : answer }
cases['the take-over of a shop without sales keeps its rule: the same cost sets, another cost adds, and dropped details are named'] = async (s, w) => {
  const id = await s.imports.prepare(file(`name,barcode,category,selling_price_usd,cost_price_usd,stock_quantity,branch\n${NIGHT},,,,10,Shop\nClay Mask,8850000103,Hair,9,1,10,Shop\n`, {}))
  const step = await stepOf(s, id)
  assert.deepEqual([Object.values(step.stock), step.refused.count, step.unused.sort()], [[[12, 10], [40, 50]], 0, ['category', 'selling_price_usd']])
  assert.equal((await s.imports.approve(id)).status, 200)
  assert.deepEqual([held(s), held(s, 103), w.row('SELECT category AS c, selling_price_usd AS p FROM products WHERE id=103')].map((value) => JSON.stringify(value)), ['[10,12]', '[50,0]', '{"c":"Skin","p":3.68}'])
  s.assertLedgers('take-over')
}
cases['an Add that stops half-way and goes on, or is handed over twice, adds once'] = async (s) => {
  const filler = Array.from({ length: 1300 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},1,2,Shop\n`).join('')
  const id = await s.imports.prepare(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${NIGHT},8,10,Shop\n${filler}${NIGHT},9,3,Shop\n`, ADD))
  const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, {})
  assert.equal(answer.status, 200)
  const first = { ...s.imports.messages[0] }
  await s.imports.drain(1)
  assert.deepEqual(held(s), [22, 12], 'the first part is written, the rest waits')
  // The queue hands the first message over again before the next one.
  s.imports.messages.unshift(first)
  await s.imports.drain()
  assert.equal(s.imports.jobRow(id).status, 'completed', String(s.imports.jobRow(id).last_error))
  assert.deepEqual(held(s), [25, 12])
  s.assertLedgers('stopped and went on')
}
for (const [label, policy, night105] of [['Add', ADD, [22, 12]], ['no choice, no sales yet', {}, [10, 12]]]) {
  cases[`${label}: the Worker dies after it wrote a part and before it noted that; new and known products end the same`] = async (s, w) => {
    const filler = Array.from({ length: 700 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},1,2,Shop\n`).join('')
    const id = await s.imports.prepare(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${NIGHT},,10,Shop\nClay Mask,8850000103,1,5,Shop\nClay Mask,8850000103,1.1,4,Shop\nBrand New,8850000999,2,5,Shop\nBrand New,8850000999,2,3,Shop\nOther New,8850000998,2,4,\nOther New,8850000998,3,6,\n${filler}Brand New,8850000999,2,1,Shop\n`, policy))
    assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
    const message = { ...s.imports.messages[0] }
    await s.imports.drain(1)
    const { chunk_cursor: place } = w.row('SELECT chunk_cursor FROM import_jobs WHERE id=?', id)
    assert.ok(place > 0 && place < 706, `one part is written, not all: ${place}`)
    const written = s.stockPicture()
    // Everything of the part is in the database, only the note of the place is not.
    s.imports.messages.length = 0
    w.raw.prepare('UPDATE import_jobs SET chunk_cursor=0, chunk_state_json=? WHERE id=?').run(JSON.stringify({ startedAtMs: Date.now() }), id)
    s.imports.messages.push(message)
    await s.imports.drain(1)
    assert.equal(s.stockPicture(), written, 'the part that ran again changed nothing')
    await s.imports.drain()
    assert.equal(s.imports.jobRow(id).status, 'completed', String(s.imports.jobRow(id).last_error))
    const of = (name) => held(s, w.row('SELECT id FROM products WHERE name=?', name).id)
    assert.deepEqual([held(s), held(s, 103), of('Brand New'), of('Other New'), of('Filler 0'), of('Filler 699')], [night105, [49, 0], [9, 0], [10, 0], [2, 0], [2, 0]])
    assert.equal(w.row("SELECT COUNT(*) AS n FROM products WHERE name IN ('Brand New','Other New')").n, 2)
    s.assertLedgers(label)
  }
}
const dieAfterOnePart = async (s, w, id) => {
  const message = { ...s.imports.messages[0] }
  await s.imports.drain(1)
  s.imports.messages.length = 0
  w.raw.prepare('UPDATE import_jobs SET chunk_cursor=0, chunk_state_json=? WHERE id=?').run(JSON.stringify({ startedAtMs: Date.now() }), id)
  s.imports.messages.push(message)
}
for (const [label, stocks, chosen] of [['a row that sets and one that adds', [5, 3], 3], ['a row that adds and one that sets', [3, 5], 2]]) {
  cases[`Replace, one product on ${label}: their sum, also when a part runs twice or the removal refuses`] = async (s, w) => {
    const filler = Array.from({ length: 700 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},1,2,Shop\n`).join('')
    for (const [road, rest] of [['whole file', () => others(w, 5)], ['a product with stock is missing', () => '']]) {
      for (const dies of [false, true]) {
        w.exec('SAVEPOINT road')
        const id = await s.imports.prepare(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${stocks.map((stock) => `${NIGHT},9,${stock},Shop\n`).join('')}${rest()}${filler}`, { import_mode: 'replace_all' }))
        assert.equal((await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { [chosen]: { field_overrides: { _action: 'merge_stock' } } } })).status, 200)
        assert.deepEqual(Object.values((await stepOf(s, id)).stock), [[12, 8]], `${road}: the step`)
        const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, {})
        assert.equal(answer.status, 200, JSON.stringify(answer.json))
        if (dies) await dieAfterOnePart(s, w, id)
        await s.imports.drain().catch(() => {})
        assert.equal(s.imports.jobRow(id).status, rest() ? 'completed' : 'failed', `${road}: ${s.imports.jobRow(id).last_error}`)
        assert.deepEqual(held(s), [8, 12], `${road}${dies ? ', a part ran twice' : ''}`)
        s.assertLedgers(road)
        s.imports.messages.length = 0
        w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
      }
    }
  }
}
cases['Replace whose removal refuses, handed over again after a sale: the sale stands'] = async (s, w) => {
  const id = await s.imports.prepare(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${NIGHT},9,5,Shop\n${NIGHT},9,3,Shop\n`, { import_mode: 'replace_all' }))
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
  const message = { ...s.imports.messages[0] }
  await s.imports.drain().catch(() => {})
  assert.deepEqual([s.imports.jobRow(id).status, held(s)], ['failed', [8, 12]])
  const sale = await s.sell({ items: [{ product: 105, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 100 }] })
  assert.equal(sale.status, 200, JSON.stringify(sale.json))
  s.imports.messages.length = 0
  s.imports.messages.push(message)
  await s.imports.drain().catch(() => {})
  assert.deepEqual(held(s), [6, 12])
  s.assertLedgers('handed over again')
}
cases['a file without a choice on a shop with sales: stock comes only to a branch that holds none, from all its rows, once'] = async (s, w) => {
  await sellOne(s)
  const filler = Array.from({ length: 700 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},1,2,Shop\n`).join('')
  const csv = `name,barcode,category,cost_price_usd,stock_quantity,branch,_field_rules\nBrand New,8850000999,,2,5,Shop,\nClay Mask,8850000103,Hair,6,4,Warehouse,${TAKE}\n${NIGHT},,,12,Shop,\n${NIGHT},,,12,Shop,\n${filler.replaceAll('Shop\n', 'Shop,\n').replaceAll(',1,2,', ',,1,2,')}Brand New,8850000999,,2,3,Shop,\nClay Mask,8850000103,,,2,Warehouse,\n`
  for (const dies of [false, true]) {
    w.exec('SAVEPOINT road')
    const id = await s.imports.prepare(file(csv, {}))
    const step = await stepOf(s, id)
    assert.deepEqual([Object.values(step.stock), step.refused.count, step.unused], [[[0, 6]], 0, []])
    assert.equal((await s.call('POST', `/api/import-jobs/${id}/approve`, {})).status, 200)
    if (dies) await dieAfterOnePart(s, w, id)
    await s.imports.drain()
    assert.equal(s.imports.jobRow(id).status, 'completed', JSON.stringify(s.imports.rowsOf(id, 'apply').filter((row) => row.action === 'error')))
    assert.deepEqual([held(s), held(s, 103), held(s, w.row("SELECT id FROM products WHERE name='Brand New'").id), w.row('SELECT category AS c FROM products WHERE id=103').c], [[12, 12], [40, 6], [8, 0], 'Hair'], dies ? 'a part ran twice' : 'one run')
    s.assertLedgers('no choice, sales')
    // Retry later, after a sale: every row that wrote is done, no figure is set again.
    const sale = await s.sell({ items: [{ product: w.row("SELECT id FROM products WHERE name='Brand New'").id, quantity: 1, price: 3 }], payment: [{ method: 'Cash', amount_usd: 3 }] })
    if (sale.status === 200) {
      const after = s.stockPicture()
      w.raw.prepare("UPDATE import_jobs SET status='completed_with_errors' WHERE id=?").run(id)
      assert.equal((await s.call('POST', `/api/import-jobs/${id}/retry`, {})).status, 200)
      await s.imports.drain()
      await s.imports.approve(id)
      assert.equal(s.stockPicture(), after, 'Retry after a sale')
    } else assert.fail(JSON.stringify(sale.json))
    s.imports.messages.length = 0
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}
cases['Retry on a file with a refused row:what was written is neither announced nor written again'] = async (s, w) => {
  const done = await s.imports.run(file(`name,barcode,cost_price_usd,stock_quantity,branch\n${NIGHT},8,10,Shop\nBrand New,8850000999,2,5,Shop\nBrand New,8850000999,2,3,Shop\nClay Mask,8850000103,1,many,Shop\n`, ADD))
  assert.equal(done.job.status, 'completed_with_errors')
  const stock = s.stockPicture()
  assert.equal((await s.call('POST', `/api/import-jobs/${done.id}/retry`, {})).status, 200)
  await s.imports.drain()
  const step = await stepOf(s, done.id)
  assert.deepEqual([step.stock, step.refused.count], [{}, 1])
  assert.equal((await s.imports.approve(done.id)).status, 200)
  assert.equal(s.stockPicture(), stock)
  assert.equal(w.row("SELECT COUNT(*) AS n FROM products WHERE name='Brand New'").n, 1)
}

runImportCases(cases).then(() => console.log('PASS exact import, Add adds and Replace sets'), (error) => { console.error(error); process.exitCode = 1 })
