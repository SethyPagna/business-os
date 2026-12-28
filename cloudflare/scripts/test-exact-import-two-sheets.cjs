'use strict'
// Two people send stock sheets at the same time (exact shop, the real requests, the small windows of the Free plan): one sheet
// is written at a time, the other person is told who imports what since when, and no row is written twice. And what a file
// left out because another import wrote it meanwhile is named in its result.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const HEAD = 'date,name,barcode,action,shop,cost_price,supplier'
const sheet = (mode, rows, fileName) => ({ type: 'stock_actions', policy: { stock_action_mode: mode }, csv: `${HEAD}\n${rows.join('\n')}\n`, fileName })
const oat = (quantity, action = 'add') => `12/20/2026,Oat Soap,8850000104,${action},${quantity},0.12,Supplier One`
const night = (quantity, action = 'add') => `12/20/2026,Night Cream,8850000105,${action},${quantity},9.8755,Supplier One`
const YES = { confirm_stock_actions: true }
const confirm = (s, id, as, body = YES) => s.call('POST', `/api/import-jobs/${id}/approve`, body, { as })
const stocks = (s) => [s.stock(104, SHOP), s.stock(105, SHOP)]
const planOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
const summaryOf = (s, id) => JSON.parse(s.imports.jobRow(id).summary_json)
const receipts = (w) => w.row('SELECT COUNT(*) AS n FROM sales').n
const waits = (answer, person, file, label) => {
  assert.deepEqual([answer.status, answer.json.code, answer.json.params?.person, answer.json.params?.file], [409, 'import_sheet_running', person, file], `${label}: ${JSON.stringify(answer.json)}`)
  assert.match(answer.json.params.date, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, label)
}
/** The corrected file of a sheet, its rows in another order. */
const KINDS = {
  'a sheet of changes': {
    first: sheet('direct', [oat(3), night(1, 'sale'), '12/20/2026,Clay Mask,8850000103,add,many,1.4,Supplier One'], 'first.csv'),
    second: sheet('direct', [oat(2), night(1, 'sale'), oat(3)], 'second.csv'),
    alone: [63, 11], together: [65, 11],
  },
  'a counted sheet': {
    first: sheet('reconcile', [oat(41, ''), night(10, 'sale'), '12/20/2026,Clay Mask,8850000103,,many,1.4,Supplier One'], 'first.csv'),
    second: sheet('reconcile', [night(10, 'sale'), oat(41, '')], 'second.csv'),
    alone: [41, 10], together: [41, 10],
  },
}

const cases = {}
for (const [what, { first, second, alone, together }] of Object.entries(KINDS)) {
  cases[`${what}: two confirmations at once, one is written and the other person waits; then only what is new`] = async (s, w) => {
    const ids = [await s.imports.prepare({ ...first, as: 'helper' }), await s.imports.prepare(second)]
    const answers = await Promise.all([confirm(s, ids[0], 'helper'), confirm(s, ids[1], 'admin')])
    assert.deepEqual(answers.map((answer) => answer.status), [200, 409], JSON.stringify(answers.map((answer) => answer.json)))
    waits(answers[1], 'helper', 'first.csv', what)
    await s.imports.drain()
    assert.deepEqual([stocks(s), receipts(w)], [alone, 1])
    // The step was looked at before the first one wrote: what it wrote since is left out and named.
    assert.equal((await s.imports.approve(ids[1], YES)).status, 200)
    assert.deepEqual([stocks(s), receipts(w)], [together, 1])
    const { leftOutSince, created, updated, skipped } = summaryOf(s, ids[1])
    assert.deepEqual([leftOutSince.count, leftOutSince.rows.map((row) => [row.by, row.name.length > 0])], [2, [['helper', true], ['helper', true]]], JSON.stringify(leftOutSince))
    assert.deepEqual([created + updated, skipped], what === 'a sheet of changes' ? [1, 2] : [0, 2], JSON.stringify(summaryOf(s, ids[1])))
    s.assertLedgers(what)
  }
}
cases['a second sheet while the first one writes, window after window: it waits until the first has ended'] = async (s) => {
  const rows = Array.from({ length: 60 }, () => oat(1))
  const first = await s.imports.prepare({ ...sheet('direct', rows, 'long.csv'), as: 'helper' })
  const second = await s.imports.prepare(sheet('direct', [...rows].reverse().concat(night(2)), 'other.csv'))
  assert.equal((await confirm(s, first, 'helper')).status, 200)
  const seen = []
  while (s.imports.messages.length) {
    waits(await confirm(s, second, 'admin'), 'helper', 'long.csv', `at ${stocks(s)}`)
    seen.push(s.stock(104, SHOP))
    await s.imports.drain(1)
  }
  assert.ok(new Set(seen).size > 1, `the first sheet was written in parts: ${seen}`)
  assert.deepEqual(stocks(s), [120, 12])
  assert.equal((await s.imports.approve(second, YES)).status, 200)
  assert.deepEqual([stocks(s), summaryOf(s, second).leftOutSince.count], [[120, 14], 60])
  s.assertLedgers('window after window')
}
// The first one stopped half-way. A sign of life that is too old stops nobody, and what comes back to life later writes nothing more.
for (const [how, stop] of Object.entries({
  'failed and is handed over again': (w, id) => w.exec(`UPDATE import_jobs SET status='failed', phase='failed', lease_token=NULL, lease_expires_at=NULL WHERE id='${id}'`),
  'died without a word': (w, id) => w.exec(`UPDATE import_jobs SET lease_expires_at='2026-01-01T00:00:00.000Z', updated_at=datetime('now','-21 minutes') WHERE id='${id}'`),
})) {
  cases[`the first sheet ${how}: the second is written, the first does not go on beside it, Retry finishes it`] = async (s, w) => {
    const rows = Array.from({ length: 60 }, () => oat(1))
    const first = await s.imports.prepare({ ...sheet('direct', [...rows, night(3)], 'long.csv'), as: 'helper' })
    const second = await s.imports.prepare(sheet('direct', [...rows, oat(5)], 'other.csv'))
    assert.equal((await confirm(s, first, 'helper')).status, 200)
    while (s.stock(104, SHOP) === 60) await s.imports.drain(1)
    const part = s.stock(104, SHOP)
    assert.ok(part > 60 && part < 120, `stopped half-way: ${part}`)
    const message = s.imports.messages.splice(0)
    if (how.startsWith('died')) waits(await confirm(s, second, 'admin'), 'helper', 'long.csv', 'it lives')
    stop(w, first)
    assert.equal((await confirm(s, second, 'admin')).status, 200)
    s.imports.messages.push(...message)
    await s.imports.drain()
    assert.deepEqual(stocks(s), [125, 12], 'each row once')
    s.assertLedgers(how)
    if (how.startsWith('died')) w.exec(`UPDATE import_jobs SET status='failed', phase='failed' WHERE id='${first}'`)
    assert.equal((await s.call('POST', `/api/import-jobs/${first}/retry`, {})).status, 200)
    await s.imports.drain()
    assert.equal((await s.imports.approve(first, YES)).status, 200)
    assert.deepEqual(stocks(s), [125, 15], 'Retry writes what nobody wrote')
    s.assertLedgers(`${how}, Retry`)
  }
}
cases['a sheet that is only read, waits, ended or was cancelled stops nobody'] = async (s) => {
  const other = await s.imports.prepare(sheet('direct', [oat(4)], 'waits.csv'))
  assert.equal((await s.imports.approve(await s.imports.prepare(sheet('direct', [night(1)], 'a.csv')), YES)).status, 200)
  assert.equal((await s.call('POST', `/api/import-jobs/${other}/cancel`, {})).status, 200)
  assert.equal((await s.imports.approve(await s.imports.prepare(sheet('direct', [night(2)], 'b.csv')), YES)).status, 200)
  assert.deepEqual(stocks(s), [60, 15])
}

const inventory = { type: 'inventory', policy: { inventory_action: 'add' }, csv: 'sku,branch,quantity,unit_cost_usd,supplier\nSKU-104,Shop,5,0.12,Supplier One\nSKU-105,Shop,2,9.8755,Supplier One\n' }
const products = (price) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,cost_price_usd,selling_price_usd,stock_quantity,branch\nOat Soap,8850000104,0.12,,5,Shop\nNight Cream,8850000105,9.8755,${price},2,Shop\n` })
cases['"Write these rows again" pressed twice: the second press is no yes to the new step'] = async (s) => {
  for (const file of [inventory, sheet('direct', [oat(5), night(2)], 'again.csv')]) {
    const before = stocks(s)
    await s.imports.run(file, YES)
    const id = await s.imports.prepare(file)
    for (let press = 0; press < 3; press += 1) {
      const answer = await s.imports.approve(id, { ...YES, write_again: true })
      assert.deepEqual([answer.status, answer.json.code, s.imports.jobRow(id).status], [409, 'import_rows_again', 'awaiting_review'], `press ${press + 1}`)
      assert.deepEqual(stocks(s), [before[0] + 5, before[1] + 2])
    }
    assert.equal((await s.imports.approve(id, YES)).status, 200)
    assert.deepEqual(stocks(s), [before[0] + 10, before[1] + 4])
  }
}
cases['rows another import wrote after the step was shown: left out, counted as skipped and named, not as updated'] = async (s, w) => {
  for (const [what, file, counts] of [['a stock file', inventory, [0, 0, 2]], ['a products file', products(''), [0, 0, 2]], ['a products file with a new price', products('23'), [0, 1, 1]]]) {
    w.exec('SAVEPOINT one')
    // Not the same bytes: that is a question about the whole file (test-exact-import-same-file.cjs).
    const ids = [await s.imports.prepare({ ...file, csv: `${file.csv}\n`, as: 'helper' }), await s.imports.prepare(file)]
    assert.equal((await s.imports.approve(ids[0], YES, 'helper')).status, 200, what)
    if (what.endsWith('price')) w.exec('UPDATE products SET selling_price_usd=21.99 WHERE id=105')
    assert.equal((await s.imports.approve(ids[1], YES)).status, 200, what)
    assert.deepEqual(stocks(s), [65, 14], what)
    const { created, updated, skipped, leftOutSince } = summaryOf(s, ids[1])
    assert.deepEqual([[created, updated, skipped], leftOutSince.count, leftOutSince.rows.map((row) => [row.row, row.by])], [counts, 2, [[2, 'helper'], [3, 'helper']]], `${what}: ${JSON.stringify(leftOutSince)}`)
    if (what.endsWith('price')) assert.equal(w.row('SELECT selling_price_usd AS price FROM products WHERE id=105').price, 23, 'its price is written')
    // The next one is told in the step already, so its result names none.
    const third = await s.imports.prepare(file)
    assert.equal((await planOf(s, third)).known.count, 2, what)
    assert.equal((await s.imports.approve(third, YES)).status, 200, what)
    assert.equal(summaryOf(s, third).leftOutSince, undefined, what)
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}

const RIGHTS = { inventory: true, 'inventory:adjust': true, products: true, 'products:price': true, sales: true, branches: true, product_cost_view: true, product_cost_edit: true }
runImportCases(cases, { accounts: { helper: { permissions: RIGHTS } }, bindings: { PLAN_TIER: 'free' } })
  .then(() => console.log('PASS exact import, two stock sheets at one time'), (error) => { console.error(error); process.exitCode = 1 })
