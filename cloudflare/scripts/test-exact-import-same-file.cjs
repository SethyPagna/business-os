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
}, { accounts: { helper: { permissions: RIGHTS } } })
  .then(() => console.log('PASS exact import, the same file again'), (error) => { console.error(error); process.exitCode = 1 })
