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
  again[`${what}, partly written, sent again whatever became of the first import: it asks, and only a yes writes`] = async (s, w) => {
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
      assert.deepEqual([plan.sameFile?.id, plan.sameFile?.by, Object.keys(plan.sameFile ?? {}).includes('written')], [first, 'helper', false], label)
      const asked = await s.imports.approve(id, YES)
      assert.deepEqual([asked.status, asked.json.code, books(w)], [409, 'import_same_file', before], label)
      const yes = await s.imports.approve(id, { ...YES, ...asked.json.confirm })
      assert.equal(yes.status, 200, `${label}: ${JSON.stringify(yes.json)}`)
      assert.deepEqual(now(), ends[1], label)
      if (what === 'a counted sheet') assert.equal(books(w), before, label)
      s.assertLedgers(label)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
  }
  again[`${what}, stopped half-way and cancelled or deleted, sent again: it asks`] = async (s, w) => {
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
      assert.equal((await planOf(s, id)).sameFile?.id, first, label)
      assert.equal((await s.imports.approve(id, YES)).json.code, 'import_same_file', label)
      if (what === 'a counted sheet') {
        assert.equal((await s.imports.approve(id, { ...YES, confirm_same_file: first })).status, 200)
        assert.deepEqual([cream(s), s.stock(104, SHOP), w.rows("SELECT id FROM inventory_movements WHERE movement_type='add' AND product_id=105").length], [15, 63, 1], label)
      }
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
    assert.equal((await planOf(s, await s.imports.prepare(file))).sameFile?.id, first)
    reset('sales')
    await s.sell({ items: [{ product: 105, quantity: 4 }], payment: [{ method: 'Cash', amount_usd: 87.96 }] })
    const plan = await planOf(s, await s.imports.prepare(file))
    assert.deepEqual([plan.sameFile, plan.lines.map((line) => [line.from, line.to])], [undefined, [[11, 15]]])
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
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
  async 'the same Add file again: refused with the date and the person, added only after a yes'(s) {
    const first = await s.imports.run({ ...ADD, as: 'helper' })
    assert.equal(cream(s), 17)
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
  async 'a yes for one earlier import is no yes for a later one'(s) {
    const first = await s.imports.run(ADD)
    const waiting = await s.imports.prepare(ADD)
    await s.imports.run(ADD)
    assert.equal(cream(s), 22)
    const answer = await s.imports.approve(waiting, { confirm_same_file: first.id })
    assert.deepEqual([answer.status, answer.json.code, cream(s)], [409, 'import_same_file', 22])
  },
  async 'the stock sheet asks too; the same request again stays harmless'(s) {
    const first = await s.imports.run(sheet, { confirm_stock_actions: true })
    assert.equal(s.stock(104, SHOP), 64)
    assert.equal((await approve(s, first.id, { confirm_stock_actions: true })).status, 409)
    const id = await s.imports.prepare(sheet)
    assert.equal((await s.imports.approve(id, { confirm_stock_actions: true })).json.code, 'import_same_file')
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
