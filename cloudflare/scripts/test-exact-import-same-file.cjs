'use strict'
// The same file imported a second time (exact shop, the real requests): the app says when and by whom it was imported and asks;
// a file that changes no stock, another action or another file is no question.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const HEAD = 'sku,branch,quantity,unit_cost_usd,supplier'
const inventory = (action, rows, more = {}) => ({ type: 'inventory', policy: { source: 'inventory_modal', inventory_action: action }, csv: `${HEAD}\n${rows.join('\n')}\n`, ...more })
const ADD = inventory('add', ['SKU-105,Shop,5,9.8755,Supplier One'])
const sheet = { type: 'stock_actions', policy: { stock_action_mode: 'direct' }, csv: 'date,name,barcode,action,shop,cost_price,supplier\n12/20/2026,Oat Soap,8850000104,add,4,0.12,Supplier One\n' }
const cream = (s) => s.stock(105, SHOP)
const approve = (s, id, body, as) => s.call('POST', `/api/import-jobs/${id}/approve`, body ?? {}, { as: as ?? 'admin' })
const planOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan

// What became of the first import since it wrote. One row of every file is refused, so Retry is offered.
const post = async (s, id, step) => assert.equal((await s.call(step === 'delete' ? 'DELETE' : 'POST', `/api/import-jobs/${id}${step === 'delete' ? '' : `/${step}`}`, step === 'delete' ? undefined : {})).status, 200, step)
const SINCE = {
  'it is finished': async () => {},
  'Retry was pressed and it waits for a yes': async (s, id) => { await post(s, id, 'retry'); await s.imports.drain(); assert.equal(s.imports.jobRow(id).status, 'awaiting_review') },
  'Retry was pressed and it was cancelled': async (s, id) => { await post(s, id, 'retry'); await s.imports.drain(); await post(s, id, 'cancel'); assert.equal(s.imports.jobRow(id).status, 'cancelled') },
  'Retry was pressed and cancelled before the file was read': async (s, id) => { await post(s, id, 'retry'); await post(s, id, 'cancel'); await s.imports.drain(); assert.equal(s.imports.jobRow(id).status, 'cancelled') },
  'it was deleted': async (s, id) => { await post(s, id, 'delete'); assert.equal(s.imports.jobRow(id).id, undefined) },
  'Retry was pressed and it was deleted': async (s, id) => { await post(s, id, 'retry'); await s.imports.drain(); await post(s, id, 'delete') },
  'its rows were cleaned up and the job deleted later': async (s, id, w) => { w.exec(`DELETE FROM import_job_rows WHERE job_id='${id}'; DELETE FROM import_job_source_rows WHERE job_id='${id}'`); await post(s, id, 'delete') },
}
const SHEET = 'date,name,barcode,action,shop,cost_price,supplier'
const FILES = {
  'a stock file that adds': { file: inventory('add', ['SKU-105,Shop,5,9.8755,Supplier One', 'SKU-104,Shop,3,0.12,Supplier One', 'SKU-999,Shop,5,1,Supplier One']), ends: [[17, 63], [22, 66]] },
  'a products file that adds': { file: { type: 'products', policy: { import_mode: 'merge' }, csv: 'name,barcode,cost_price_usd,stock_quantity,branch\nNight Cream,8850000105,9.8755,5,Shop\nOat Soap,8850000104,0.12,3,Shop\nClay Mask,8850000103,1.4,many,Shop\n' }, ends: [[17, 63], [22, 66]] },
  'a sheet of changes': { file: { ...sheet, csv: `${SHEET}\n12/20/2026,Night Cream,8850000105,add,5,9.8755,Supplier One\n12/20/2026,Oat Soap,8850000104,add,3,0.12,Supplier One\n12/20/2026,Clay Mask,8850000103,add,many,1.4,Supplier One\n` }, ends: [[17, 63], [22, 66]] },
  'a counted sheet': { file: { type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: `${SHEET}\n12/10/2026,Night Cream,8850000105,,17,9.8755,Supplier One\n12/20/2026,Night Cream,8850000105,sale,15,9.8755,Supplier One\n12/20/2026,Oat Soap,8850000104,,63,0.12,Supplier One\n12/20/2026,Clay Mask,8850000103,,many,1.4,Supplier One\n` }, ends: [[15, 63], [15, 63]] },
}
const YES = { confirm_stock_actions: true }
const books = (w) => JSON.stringify([w.rows('SELECT product_id, branch_id, quantity FROM branch_stock ORDER BY 1,2'), w.rows('SELECT id FROM inventory_movements'), w.rows('SELECT id FROM sales')])
const again = {}
for (const [what, { file, ends }] of Object.entries(FILES)) {
  again[`${what}: the refused row is corrected and the whole file sent again, only that row is written`] = async (s, w) => {
    for (const [since, change] of Object.entries(SINCE)) {
      const label = `${what}, corrected: ${since}`
      w.exec('SAVEPOINT one')
      const clay = s.stock(103, SHOP)
      const fixed = { ...file, fileName: 'corrected.csv', csv: file.csv.replace('SKU-999,Shop,5,1,', 'SKU-103,Shop,5,1.4,').replace('many', what === 'a counted sheet' ? clay + 5 : 5) }
      const first = (await s.imports.run({ ...file, as: 'helper' }, YES)).id
      await s.sell({ items: [{ product: 104, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 0.7 }] })
      await change(s, first, w)
      const before = w.rows('SELECT id FROM inventory_movements').length
      const id = await s.imports.prepare(fixed)
      const plan = await planOf(s, id)
      assert.deepEqual([plan.sameFile, plan.known.count, plan.known.imports.map(({ id: from, by }) => [from, by]), plan.lines.map((line) => [line.name, line.from, line.to]), plan.sold?.count ?? 0],
        [undefined, what === 'a counted sheet' ? 3 : 2, [[first, 'helper']], [['Clay Mask', clay, clay + 5]], 0], `${label}: ${JSON.stringify(plan.known)}`)
      const answer = await s.imports.approve(id, YES)
      assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.json)}`)
      const now = () => [cream(s), s.stock(104, SHOP), s.stock(103, SHOP), w.rows('SELECT id FROM inventory_movements').length]
      const whole = [ends[0][0], ends[0][1] - 2, clay + 5, before + 1]
      assert.deepEqual(now(), whole, label)
      s.assertLedgers(label)
      // The whole corrected file once more: every row is known now, each by the import that wrote it.
      const third = await s.imports.prepare({ ...fixed, fileName: 'third.csv' })
      const seen = await planOf(s, third)
      assert.deepEqual([seen.sameFile, seen.lineCount, Object.fromEntries(seen.known.imports.map((entry) => [entry.id, entry.count]))], [undefined, 0, { [id]: 1, [first]: what === 'a counted sheet' ? 3 : 2 }], `${label}, third time`)
      assert.equal((await s.imports.approve(third, YES)).status, 200)
      assert.deepEqual(now(), whole, `${label}, third time`)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
  }
  again[`${what}, partly written, sent again whatever became of the first import: its rows are left out, and written only when the person says so`] = async (s, w) => {
    for (const [since, change] of Object.entries(SINCE)) {
      const label = `${what}: ${since}`
      w.exec('SAVEPOINT one')
      const first = (await s.imports.run({ ...file, as: 'helper' }, YES)).id
      const now = () => [cream(s), s.stock(104, SHOP)]
      assert.deepEqual([now(), s.imports.jobRow(first).status], [ends[0], 'completed_with_errors'], label)
      await change(s, first, w)
      const before = books(w)
      const id = await s.imports.prepare({ ...file, fileName: 'again.csv' })
      const plan = await planOf(s, id)
      assert.deepEqual([plan.sameFile, plan.lineCount, plan.known.imports.map((entry) => [entry.id, entry.by])], [undefined, 0, [[first, 'helper']]], label)
      assert.equal((await s.imports.approve(id, YES)).status, 200, label)
      assert.equal(books(w), before, label)
      const third = await s.imports.prepare({ ...file, fileName: 'third.csv' })
      const told = await s.imports.approve(third, { ...YES, write_again: true })
      assert.deepEqual([told.status, told.json.code, s.imports.jobRow(third).status, books(w)], [409, 'import_rows_again', 'awaiting_review', before], label)
      const step = await planOf(s, third)
      assert.deepEqual([step.sameFile, step.known.count, step.lineCount], [undefined, 0, what === 'a counted sheet' ? 0 : 2], label)
      const yes = await s.imports.approve(third, YES)
      assert.equal(yes.status, 200, `${label}: ${JSON.stringify(yes.json)}`)
      assert.deepEqual(now(), ends[1], label)
      s.assertLedgers(label)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
  }
  again[`${what}, stopped half-way and cancelled or deleted, sent again: the rows it wrote are left out, the others are written`] = async (s, w) => {
    for (const end of ['cancel', 'delete']) {
      const label = `${what}: stopped, ${end}`
      w.exec('SAVEPOINT one')
      const first = await s.imports.prepare(file)
      const before = w.row('SELECT COUNT(*) AS n FROM inventory_movements').n
      w.exec(`CREATE TRIGGER lost_line BEFORE INSERT ON inventory_movements WHEN (SELECT COUNT(*) FROM inventory_movements) >= ${before + 1} BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Network connection lost.'); END`)
      await s.imports.approve(first, YES).catch(() => {})
      w.exec('DROP TRIGGER lost_line')
      if (w.row('SELECT COUNT(*) AS n FROM inventory_movements').n === before) { w.exec('ROLLBACK TO one'); w.exec('RELEASE one'); continue } // this road writes whole or not at all
      s.imports.messages.length = 0
      if (end === 'cancel') w.exec(`UPDATE import_jobs SET status='cancelled' WHERE id='${first}'`)
      else await post(s, first, 'delete')
      const id = await s.imports.prepare({ ...file, fileName: 'again.csv' })
      assert.deepEqual((await planOf(s, id)).known.imports.map((entry) => entry.id), [first], label)
      assert.equal((await s.imports.approve(id, YES)).status, 200, label)
      assert.deepEqual([cream(s), s.stock(104, SHOP), w.rows('SELECT id FROM inventory_movements').length], [...ends[0], before + (what === 'a counted sheet' ? 3 : 2)], label)
      s.assertLedgers(label)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
  }
}
again['after the shop was reset the file is new again, a reset of contacts changes nothing'] = async (s, w) => {
  const { file } = FILES['a counted sheet']
  for (const gone of [false, true]) {
    w.exec('SAVEPOINT one')
    const first = (await s.imports.run(file, YES)).id
    if (gone) await post(s, first, 'delete')
    const reset = (mode) => w.exec(`INSERT INTO audit_logs(action, entity, details, created_at) VALUES('reset_data', 'system', '{"mode":"${mode}"}', datetime('now', '+2 seconds'))`)
    reset('section:customers')
    w.exec(`INSERT INTO audit_logs(action, entity, details, created_at) VALUES('reset_data', 'system', '{"section":"loyalty"}', datetime('now', '+2 seconds'))`)
    assert.deepEqual((await planOf(s, await s.imports.prepare(file))).known.imports.map((entry) => entry.id), [first])
    reset('sales')
    // Of a day before the count, so the count did not hold those units.
    await s.sell({ items: [{ product: 105, quantity: 4 }], payment: [{ method: 'Cash', amount_usd: 87.96 }] })
    w.exec("UPDATE inventory_movements SET created_at='2026-12-19 03:00:00' WHERE id=(SELECT MAX(id) FROM inventory_movements)")
    const plan = await planOf(s, await s.imports.prepare(file))
    assert.deepEqual([plan.sameFile, plan.known.count, plan.lines.map((line) => [line.from, line.to])], [undefined, 0, [[11, 15]]])
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}
for (const [what, { file, ends }] of Object.entries(FILES)) {
  again[`${what}: sent before a reset of the shop and confirmed after it, its rows are known`] = async (s, w) => {
    const first = await s.imports.prepare(file)
    w.exec(`UPDATE import_jobs SET created_at=datetime('now', '-2 hours') WHERE id='${first}'`)
    w.exec(`INSERT INTO audit_logs(action, entity, details, created_at) VALUES('reset_data', 'system', '{"mode":"sales"}', datetime('now', '-1 hour'))`)
    assert.equal((await s.imports.approve(first, YES)).status, 200)
    assert.deepEqual([cream(s), s.stock(104, SHOP)], ends[0])
    const more = await s.imports.prepare({ ...file, csv: file.csv.replace('SKU-999,Shop,5,1,', 'SKU-103,Shop,5,1.4,').replace('many', s.stock(103, SHOP) + 5) })
    assert.deepEqual((await planOf(s, more)).known.imports.map((entry) => entry.id), [first])
    assert.equal((await s.imports.approve(more, YES)).status, 200)
    assert.deepEqual([cream(s), s.stock(104, SHOP)], ends[0])
    s.assertLedgers(what)
  }
  again[`${what}: written before a reset, it stays forgotten, also when that import is deleted after the reset`] = async (s, w) => {
    const first = (await s.imports.run(file, YES)).id
    w.exec(`INSERT INTO audit_logs(action, entity, details, created_at) VALUES('reset_data', 'system', '{"mode":"sales"}', datetime('now', '+2 seconds'))`)
    await post(s, first, 'delete')
    const plan = await planOf(s, await s.imports.prepare(file))
    assert.deepEqual([plan.sameFile, plan.known.count], [undefined, 0])
  }
}
again['a sheet that was confirmed twice has written each row once: one more equal row is one new row'] = async (s, w) => {
  const file = FILES['a sheet of changes'].file
  const first = (await s.imports.run(file, YES)).id
  await post(s, first, 'retry')
  await s.imports.drain()
  w.exec(`UPDATE import_jobs SET policy_json=json_set(policy_json, '$.apply_authorized_at', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')) WHERE id='${first}'`)
  assert.equal((await s.imports.approve(first, YES)).status, 200)
  await post(s, first, 'delete')
  const line = file.csv.split('\n')[1]
  const id = await s.imports.prepare({ ...file, csv: `${file.csv.split('\n').slice(0, 3).join('\n')}\n${line}\n` })
  assert.equal((await planOf(s, id)).known.count, 2)
  assert.equal((await s.imports.approve(id, YES)).status, 200)
  assert.deepEqual([cream(s), s.stock(104, SHOP)], [22, 63])
}
again['an import that was approved and wrote nothing is no question, in any state'] = async (s, w) => {
  const nothing = inventory('add', ['SKU-999,Shop,5,1,Supplier One'])
  const first = (await s.imports.run(nothing)).id
  assert.equal((await planOf(s, await s.imports.prepare(nothing))).sameFile, undefined)
  await post(s, first, 'delete')
  assert.equal((await planOf(s, await s.imports.prepare(nothing))).sameFile, undefined)
}
const RIGHTS = { inventory: true, 'inventory:adjust': true, products: true, sales: true, branches: true, product_cost_view: true, product_cost_edit: true }

runImportCases({
  async 'an Add file without dates, days later: asked with the date and the person, added only after a yes'(s, w) {
    const first = await s.imports.run({ ...ADD, as: 'helper' })
    assert.equal(cream(s), 17)
    const mark = w.row("SELECT guard_key FROM import_stock_action_guards WHERE job_id='written_rows_undated'").guard_key
    const day = (ago) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 19)
    for (const [ago, known] of [[6, 1], [8, 0]]) {
      w.exec(`UPDATE import_stock_action_guards SET guard_key='${day(ago)}${mark.slice(19)}' WHERE job_id='written_rows_undated'`)
      const plan = await planOf(s, await s.imports.prepare(ADD))
      assert.deepEqual([plan.known.count, plan.lineCount, Boolean(plan.sameFile)], [known, 1 - known, !known], `${ago} days`)
      // Another file with that row is a new delivery by then; a row with its own date never is.
      const other = await planOf(s, await s.imports.prepare(inventory('add', ['SKU-105,Shop,5,9.8755,Supplier One', 'SKU-102,Shop,1,2.05,Supplier One'])))
      assert.deepEqual([other.known.count, other.lineCount, other.sameFile], [known, 2 - known, undefined], `${ago} days, another file`)
    }
    const id = await s.imports.prepare({ ...ADD, fileName: 'again.csv' })
    const plan = await planOf(s, id)
    assert.deepEqual([plan.sameFile?.id, plan.sameFile?.by], [first.id, 'helper'], JSON.stringify(plan.sameFile))
    const asked = await s.imports.approve(id)
    assert.deepEqual([asked.status, asked.json.code, asked.json.params.person, asked.json.confirm], [409, 'import_same_file', 'helper', { confirm_same_file: first.id }], JSON.stringify(asked.json))
    assert.match(asked.json.params.date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    assert.deepEqual([cream(s), s.imports.jobRow(id).status], [17, 'awaiting_review'])
    assert.equal((await s.imports.approve(id, asked.json.confirm)).status, 200)
    assert.equal(cream(s), 22)
    s.assertLedgers('added twice on purpose')
  },
  async 'two people with the same file at the same moment: one of them is asked'(s) {
    const ids = [await s.imports.prepare({ ...ADD, as: 'helper' }), await s.imports.prepare(ADD)]
    assert.equal((await planOf(s, ids[1])).sameFile, undefined, 'nobody has imported it yet')
    const answers = await Promise.all([approve(s, ids[0], {}, 'helper'), approve(s, ids[1])])
    await s.imports.drain()
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409], JSON.stringify(answers.map((answer) => answer.json)))
    assert.equal(cream(s), 17)
  },
  async 'two files with one row in common at the same moment: that row is written once, the others too'(s) {
    const ids = [await s.imports.prepare(inventory('add', ['SKU-105,Shop,5,9.8755,Supplier One', 'SKU-104,Shop,3,0.12,Supplier One'])), await s.imports.prepare(inventory('add', ['SKU-105,Shop,5,9.8755,Supplier One', 'SKU-102,Shop,1,2.05,Supplier One']))]
    const balm = s.stock(102, SHOP)
    const answers = await Promise.all(ids.map((id) => approve(s, id)))
    await s.imports.drain()
    assert.deepEqual([answers.map((answer) => answer.status), cream(s), s.stock(104, SHOP), s.stock(102, SHOP)], [[200, 200], 17, 63, balm + 1])
    const left = s.imports.rowsOf(ids[1], 'apply')[0]
    assert.deepEqual([left.action, left.code, left.params.person], ['skip', 'import_row_written_before', 'Admin'])
    s.assertLedgers('one row in common')
  },
  async '"write them again" counts for the imports the person was shown, not for one that came since'(s) {
    await s.imports.run(ADD)
    const waiting = await s.imports.prepare(ADD)
    assert.equal((await s.imports.approve(waiting, { write_again: true })).json.code, 'import_rows_again')
    const other = await s.imports.prepare(ADD)
    await s.imports.approve(other, { write_again: true })
    assert.equal((await s.imports.approve(other)).status, 200)
    assert.equal(cream(s), 22)
    assert.deepEqual([(await s.imports.approve(waiting)).status, cream(s)], [200, 22])
    assert.equal(s.imports.rowsOf(waiting, 'apply')[0].code, 'import_row_written_before')
    // Written twice by now: one answer is about both.
    const third = await s.imports.prepare(ADD)
    await s.imports.approve(third, { write_again: true })
    assert.deepEqual([(await planOf(s, third)).known.count, (await s.imports.approve(third)).status, cream(s)], [0, 200, 27])
  },
  async 'a second equal row is a second delivery; the first one stays known'(s) {
    const one = 'SKU-105,Shop,5,9.8755,Supplier One'
    await s.imports.run(inventory('add', [one]))
    const id = await s.imports.prepare(inventory('add', [one, one]))
    const plan = await planOf(s, id)
    assert.deepEqual([plan.known.count, plan.lines.map((line) => [line.from, line.to])], [1, [[17, 22]]])
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual([cream(s), (await planOf(s, await s.imports.prepare(inventory('add', [one, one])))).lineCount], [22, 0])
  },
  async 'products made by the first file, on two rows, in two branches: the corrected file adds nothing to them'(s, w) {
    const file = (last) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,cost_price_usd,selling_price_usd,stock_quantity,branch\nRice Mask,8850000901,2,4,5,Shop\nRice Mask,8850000901,2,4,7,Warehouse\nRice Mask,8850000901,2,4,5,Shop\nNight Cream,8850000105,9.8755,${last ? 23 : 21.99},5,Shop\nClay Mask,8850000103,1.4,2,${last || 'many'},Shop\n` })
    await s.imports.run(file(''))
    const made = w.row("SELECT id FROM products WHERE barcode='8850000901'").id
    const clay = s.stock(103, SHOP)
    assert.deepEqual([s.stock(made, SHOP), s.stock(made, 2), cream(s)], [10, 7, 17])
    const id = await s.imports.prepare(file('4'))
    const plan = await planOf(s, id)
    assert.deepEqual([plan.known.count, plan.lines.map((line) => [line.name, line.from, line.to])], [4, [['Clay Mask', clay, clay + 4]]])
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual([s.stock(made, SHOP), s.stock(made, 2), cream(s), s.stock(103, SHOP), w.row('SELECT selling_price_usd AS price FROM products WHERE id=105').price], [10, 7, 17, clay + 4, 23], 'the details of a known row are still written')
    s.assertLedgers('made by the first file')
  },
  async 'a file that sets the stock, corrected and sent again: what was sold since does not come back without a yes'(s, w) {
    const rows = (last) => inventory('set', ['SKU-105,Shop,17,9.8755,Supplier One', 'SKU-104,Shop,60,0.12,Supplier One', `${last},Shop,9,1.4,Supplier One`])
    const clay = s.stock(103, SHOP)
    const sell = () => s.sell({ items: [{ product: 105, quantity: 3 }, { product: 104, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 66.67 }] })
    const stocks = () => [cream(s), s.stock(104, SHOP), s.stock(103, SHOP)]
    const known = (plan) => plan.known.rows.map((row) => [row.rowNumber, row.id, row.set, row.now])
    const first = (await s.imports.run({ ...rows('SKU-999'), as: 'helper' })).id
    assert.deepEqual(stocks(), [17, 60, clay], 'the second row was at its count already')
    for (const [since, change] of Object.entries(SINCE)) {
      w.exec('SAVEPOINT one')
      await change(s, first, w)
      // Nothing has moved: setting it again changes nothing, and nothing is asked or listed.
      const still = await planOf(s, await s.imports.prepare(rows('SKU-103')))
      assert.deepEqual([still.sameFile, still.known.count, still.lines.map((line) => line.name)], [undefined, 0, ['Clay Mask']], since)
      await sell()
      const id = await s.imports.prepare(rows('SKU-103'))
      const plan = await planOf(s, id)
      assert.deepEqual([plan.sameFile, plan.known.imports.map(({ by, count }) => [by, count]), known(plan), plan.lines.map((line) => [line.name, line.from, line.to])],
        [undefined, [['helper', 2]], [[2, first, 17, 14], [3, first, 60, 58]], [['Clay Mask', clay, 9]]], since)
      assert.equal((await s.imports.approve(id)).status, 200)
      assert.deepEqual(stocks(), [14, 58, 9], since)
      s.assertLedgers(since)
      const third = await s.imports.prepare(rows('SKU-103'))
      assert.equal((await s.imports.approve(third, { write_again: true })).json.code, 'import_rows_again')
      const step = await planOf(s, third)
      assert.deepEqual([step.known.count, step.lines.map((line) => [line.name, line.from, line.to])], [0, [['Oat Soap', 58, 60], ['Night Cream', 14, 17]].sort()], since)
      assert.deepEqual([(await s.imports.approve(third)).status, stocks()], [200, [17, 60, 9]], since)
      s.assertLedgers(`${since}, set again on purpose`)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
    // Sold between the look and the yes.
    const waiting = await s.imports.prepare(rows('SKU-103'))
    await sell()
    assert.deepEqual([(await s.imports.approve(waiting)).status, stocks()], [200, [14, 58, 9]])
    assert.deepEqual(s.imports.rowsOf(waiting, 'apply').map((row) => row.code ?? null).slice(0, 2), ['import_row_written_before', 'import_row_written_before'])
  },
  async 'a file that sets the stock, stopped after a row that was at its count already: Retry and the same file do not set that row again'(s, w) {
    const set = inventory('set', ['SKU-104,Shop,60,0.12,Supplier One', 'SKU-105,Shop,17,9.8755,Supplier One'])
    for (const retry of [true, false]) {
      w.exec('SAVEPOINT one')
      const first = await s.imports.prepare(set)
      w.exec("CREATE TRIGGER lost_line BEFORE INSERT ON inventory_movements BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Network connection lost.'); END")
      await s.imports.approve(first).catch(() => {})
      w.exec("DROP TRIGGER lost_line; UPDATE import_jobs SET status='failed' WHERE id='" + first + "'")
      s.imports.messages.length = 0
      await s.sell({ items: [{ product: 104, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 0.7 }] })
      let id = first
      if (retry) { await post(s, first, 'retry'); await s.imports.drain() } else id = await s.imports.prepare(set)
      const plan = await planOf(s, id)
      assert.deepEqual([plan.known.count, plan.lines.map((line) => [line.name, line.from, line.to])], [retry ? 0 : 1, [['Night Cream', 12, 17]]], JSON.stringify(plan.known))
      assert.deepEqual([(await s.imports.approve(id)).status, s.stock(104, SHOP), cream(s)], [200, 58, 17])
      s.assertLedgers(retry ? 'Retry' : 'sent again')
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
  },
  async 'the same count more than seven days later is a new count; the same file is still asked about'(s, w) {
    const set = inventory('set', ['SKU-105,Shop,17,9.8755,Supplier One'])
    const first = (await s.imports.run(set)).id
    await s.sell({ items: [{ product: 105, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 43.98 }] })
    w.exec(`UPDATE import_stock_action_guards SET guard_key='${new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 19)}' || substr(guard_key, 20) WHERE job_id LIKE 'written_rows%'`)
    const other = await planOf(s, await s.imports.prepare(inventory('set', ['SKU-105,Shop,17,9.8755,Supplier One', 'SKU-103,Shop,9,1.4,Supplier One'])))
    assert.deepEqual([other.sameFile, other.known.count, other.lineCount], [undefined, 0, 2])
    const id = await s.imports.prepare(set)
    const plan = await planOf(s, id)
    assert.deepEqual([plan.sameFile?.id, plan.known.count, plan.lines.map((line) => [line.from, line.to])], [first, 0, [[15, 17]]])
    assert.equal((await s.imports.approve(id)).json.code, 'import_same_file')
    assert.deepEqual([(await s.imports.approve(id, { confirm_same_file: first })).status, cream(s)], [200, 17])
  },
  async 'the same request again stays harmless'(s) {
    const first = await s.imports.run(sheet, { confirm_stock_actions: true })
    assert.equal(s.stock(104, SHOP), 64)
    assert.equal((await approve(s, first.id, { confirm_stock_actions: true })).status, 409)
    assert.equal(s.stock(104, SHOP), 64)
  },
  async 'no question: another action, another file, nothing to change, an import that was cancelled or failed before it wrote'(s) {
    await s.imports.run(ADD)
    for (const file of [inventory('remove', ['SKU-105,Shop,5,9.8755,Supplier One']), inventory('add', ['SKU-105,Shop,6,9.8755,Supplier One'])]) {
      assert.equal((await s.imports.approve(await s.imports.prepare(file))).status, 200)
    }
    const set = inventory('set', ['SKU-105,Shop,18,,'])
    assert.equal((await s.imports.approve(await s.imports.prepare(set))).status, 200)
    assert.equal((await s.imports.approve(await s.imports.prepare(set))).status, 200, 'the stock is already at the count')
    assert.equal(cream(s), 18)
    const other = inventory('add', ['SKU-102,Shop,1,2.05,Supplier One'])
    const cancelled = await s.imports.prepare(other)
    assert.equal((await s.call('POST', `/api/import-jobs/${cancelled}/cancel`, {})).status, 200)
    assert.equal((await s.imports.approve(await s.imports.prepare(other))).status, 200)
  },
  ...again,
}, { accounts: { helper: { permissions: RIGHTS } } })
  .then(() => console.log('PASS exact import, the same file again'), (error) => { console.error(error); process.exitCode = 1 })
