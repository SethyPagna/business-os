'use strict'
// A day of typed sales in a stock sheet (exact shop, the real requests): any number of products and received dates is written, in
// receipts of at most 8 lines, all of them or none where the plan's limits allow it, and never one line twice.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const DAY = '12/20/2026'
const sheet = (mode, rows) => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: mode, auto_approve: true }, csv: `date,name,barcode,action,shop,warehouse,selling_price,cost_price,supplier\n${rows.join('\n')}\n` })
/** `count` products with `dates` received dates of 2 units each at the Shop. */
const stockUp = (w, count, dates = 1) => w.stockWrite(() => {
  for (let at = 0; at < count; at += 1) {
    const id = 900 + at
    w.exec(`INSERT INTO products(id,name,name_normalized,sku,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Day ${at}','day ${at}','DAY-${at}','77${String(at).padStart(8, '0')}','pcs',${dates * 2},2.5,1,1)`)
    for (let lot = 0; lot < dates; lot += 1) {
      const batch = 90000 + at * 100 + lot
      w.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(${batch},${id},'day-${batch}','DAY${batch}','2026-10-${String(lot + 1).padStart(2, '0')}',2,2,${SHOP},1,1,${lot + 1});
        INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${batch},${SHOP},2)`)
    }
    w.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${id},${SHOP},${dates * 2})`)
  }
})
const lines = (count, action, quantity) => Array.from({ length: count }, (_, at) => `${DAY},Day ${at},77${String(at).padStart(8, '0')},${action},${quantity},,2.5,1,`)
const left = (w) => w.rows('SELECT quantity FROM branch_stock WHERE product_id>=900 ORDER BY product_id').map((row) => row.quantity)
const receipts = (w) => w.rows("SELECT COUNT(si.id) AS n, s.total_usd AS usd, s.created_at AS day, COUNT(DISTINCT s.receipt_number) AS numbers FROM sales s JOIN sale_items si ON si.sale_id=s.id WHERE s.cashier_name='Unified stock import' GROUP BY s.id ORDER BY s.id")
const refused = (s, id) => s.imports.rowsOf(id, 'apply').filter((row) => row.action === 'error')
const approve = async (s, id) => { const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, { confirm_stock_actions: true }); assert.equal(answer.status, 200, JSON.stringify(answer.json)) }
const sellAll = async (s, w, count, dates, quantity = dates * 2) => {
  stockUp(w, count, dates)
  const id = await s.imports.prepare(sheet('direct', lines(count, 'sale', quantity)))
  // Selling everything is what the person typed; only a count to 0 is asked.
  await approve(s, id)
  await s.imports.drain(400)
  const job = s.imports.jobRow(id)
  assert.deepEqual([job.status, refused(s, id).map((row) => row.message)], ['completed', []], `${count} products, ${dates} dates: ${job.last_error}`)
  assert.deepEqual(left(w), Array(count).fill(dates * 2 - quantity))
  const written = receipts(w)
  assert.equal(written.reduce((sum, row) => sum + row.n, 0), count, 'each product is on one line')
  assert.equal(Math.round(written.reduce((sum, row) => sum + row.usd, 0) * 100), Math.round(count * quantity * 250))
  assert.ok(written.every((row) => row.n <= 8 && row.day.startsWith('2026-12-20') && row.numbers === 1))
  assert.equal(new Set(w.rows('SELECT receipt_number FROM sales').map((row) => row.receipt_number)).size, written.length, 'every receipt has its own number')
  s.assertLedgers(`${count} products, ${dates} dates`)
  return written.map((row) => row.n)
}

const paid = {}
for (const [count, dates, expected] of [[8, 1, [8]], [9, 1, [8, 1]], [30, 1, [8, 8, 8, 6]], [5, 3, [5]], [1, 30, [1]], [12, 3, [8, 4]]]) {
  paid[`Paid: ${count} products with ${dates} received date(s) sold on one day`] = async (s, w) => { assert.deepEqual(await sellAll(s, w, count, dates), expected) }
}
paid['Paid: one receipt that breaks leaves the whole day unwritten, and the next try writes it once'] = async (s, w) => {
  stockUp(w, 30)
  const id = await s.imports.prepare(sheet('direct', lines(30, 'sale', 2)))
  w.exec("CREATE TRIGGER broken BEFORE INSERT ON sale_items WHEN NEW.product_id=920 BEGIN SELECT RAISE(ABORT, 'broken line'); END")
  await approve(s, id)
  await s.imports.drain()
  assert.deepEqual([s.imports.jobRow(id).status, receipts(w).length, left(w).filter((n) => n === 2).length], ['failed', 0, 30])
  w.exec('DROP TRIGGER broken')
  assert.equal((await s.call('POST', `/api/import-jobs/${id}/retry`, {})).status, 200)
  await s.imports.drain()
  if (s.imports.jobRow(id).status === 'awaiting_review') { await approve(s, id); await s.imports.drain() }
  assert.deepEqual([s.imports.jobRow(id).status, receipts(w).map((row) => row.n), left(w).filter(Boolean)], ['completed', [8, 8, 8, 6], []])
  s.assertLedgers('second try')
}
paid['a numbered sale is one receipt: more than 8 products are refused in plain words, nothing of it is written'] = async (s, w) => {
  stockUp(w, 9)
  const id = await s.imports.prepare(sheet('direct', lines(9, 'sale2', 2)))
  await approve(s, id)
  await s.imports.drain()
  assert.deepEqual([...new Set(refused(s, id).map((row) => row.message))], ['A numbered sale is one receipt and holds at most 8 products. Use one more number for the rest.'])
  assert.deepEqual([refused(s, id).length, receipts(w).length], [9, 0])
}

const free = {}
for (const [count, dates] of [[1, 5], [2, 3], [3, 1], [9, 1], [12, 3]]) free[`Free: ${count} products with ${dates} received date(s) sold on one day`] = async (s, w) => { await sellAll(s, w, count, dates) }
free['Free: parts of the import are handed over twice after the day is written: no line is sold twice'] = async (s, w) => {
  stockUp(w, 9)
  const id = await s.imports.prepare(sheet('direct', lines(9, 'sale', 2)))
  await approve(s, id)
  let steps = 0
  for (; s.imports.messages.length && steps < 60; steps += 1) {
    const message = { ...s.imports.messages[0] }
    const job = w.row('SELECT status, phase, chunk_cursor, chunk_state_json FROM import_jobs WHERE id=?', id)
    await s.imports.drain(1)
    if (!receipts(w).length || steps % 2) continue
    // As if the part had died right after writing: its message comes again, on the old state.
    if (!['completed', 'completed_with_errors'].includes(s.imports.jobRow(id).status)) {
      w.exec(`UPDATE import_jobs SET status='${job.status}', phase='${job.phase}', chunk_cursor=${job.chunk_cursor}, chunk_state_json='${job.chunk_state_json.replaceAll("'", "''")}' WHERE id='${id}'`)
      s.imports.messages.length = 0
      s.imports.messages.push(message)
    }
  }
  assert.deepEqual([s.imports.jobRow(id).status, left(w).filter(Boolean), receipts(w).reduce((sum, row) => sum + row.n, 0)], ['completed', [], 9])
  s.assertLedgers('twice')
}
/** Every row of `day` is refused in the step before applying, the others go on, and the end is what the step said. */
const tooMany = (count, day, sentence, more = []) => async (s, w) => {
  stockUp(w, count + 1)
  const rows = [...lines(count, day, 1), `12/21/2026,Day ${count},77${String(count).padStart(8, '0')},sale,1,,2.5,1,`, ...more]
  const id = await s.imports.prepare(sheet('direct', rows))
  const step = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
  assert.deepEqual([step.refused.count, step.refused.rows[0].message, step.lineCount, step.sold.count], [count, sentence, 1, 1])
  assert.deepEqual(w.rows('SELECT row_number, message FROM import_job_errors WHERE job_id=?', id).map((row) => [row.row_number, row.message]), [[2, sentence]])
  await approve(s, id)
  await s.imports.drain(400)
  assert.deepEqual([refused(s, id).length, new Set(refused(s, id).map((row) => row.message)).size, left(w)], [count, 1, [...Array(count).fill(2), 1]])
  s.assertLedgers('too many')
}
paid['Paid: a numbered sale of 9 products is refused before anything is written'] = tooMany(9, 'sale1', 'A numbered sale is one receipt and holds at most 8 products. Use one more number for the rest.')
paid['Paid: a day of 601 sold rows is refused before anything is written'] = tooMany(601, 'sale', 'This day has 601 sold rows. One file holds at most 600 for one day. Put the rest in another file.')
free['Free: a day of 151 sold rows is refused before anything is written'] = tooMany(151, 'sale', 'This day has 151 sold rows. One file holds at most 150 for one day. Put the rest in another file.')
paid['a counted sheet: a later count that builds on a refused day is refused with it, in the step too'] = async (s, w) => {
  stockUp(w, 10)
  const id = await s.imports.prepare(sheet('reconcile', [...lines(9, 'sale1', 1), '12/21/2026,Day 0,7700000000,,0,,2.5,1,', '12/21/2026,Day 9,7700000009,,1,,2.5,1,']))
  const step = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
  assert.deepEqual([step.refused.count, step.lineCount, step.zero.count, step.refused.rows[9].message], [10, 1, 0, 'Row 2 counts the same product earlier and was not written, so this count was not written either.'])
  await approve(s, id)
  await s.imports.drain(400)
  assert.deepEqual([refused(s, id).length, left(w)], [10, [...Array(9).fill(2), 1]])
}
free['Free: a counted sheet with 12 products down, 3 received dates each: corrected, not sold'] = async (s, w) => {
  stockUp(w, 12, 3)
  const id = await s.imports.prepare(sheet('reconcile', lines(12, '', 1)))
  await approve(s, id)
  await s.imports.drain(400)
  assert.deepEqual([s.imports.jobRow(id).status, refused(s, id).map((row) => row.message), left(w), receipts(w).length], ['completed', [], Array(12).fill(1), 0])
  s.assertLedgers('counted')
}

runImportCases(paid).then(() => runImportCases(free, { bindings: { PLAN_TIER: 'free' } }))
  .then(() => console.log('PASS exact import, a day of sales'), (error) => { console.error(error); process.exitCode = 1 })
