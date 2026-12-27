'use strict'
// What the step before applying says is what is written (exact shop, the real requests), whatever happens between the reading
// and the writing: stock received at another cost, the file's own earlier rows, and a row the person leaves out.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const HEAD = 'name,barcode,cost_price_usd,stock_quantity,branch\n'
const night = (stock, cost = '', branch = 'Shop') => `Night Cream,8850000105,${cost},${stock},${branch}\n`
const filler = Array.from({ length: 640 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},1,1,Shop\n`).join('')
const products = (csv, policy = {}) => ({ type: 'products', policy, csv })
const costOf = (w) => w.row('SELECT cost_price_usd AS c FROM products WHERE id=105').c
const held = (s) => [s.stock(105, SHOP), s.stock(105, STORE)]
const receive = async (s, quantity, unitCostUsd) => {
  const answer = await s.adjust({ productId: 105, branchId: SHOP, type: 'add', quantity, unitCostUsd, supplierName: 'Supplier One' })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
}
const planOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
/** Says yes to what the step asks, does `late` before the queue starts, and hands the queue over. */
const apply = async (s, id, late) => {
  let answer = await s.call('POST', `/api/import-jobs/${id}/approve`, {})
  if (answer.status === 409 && answer.json.confirm) answer = await s.call('POST', `/api/import-jobs/${id}/approve`, answer.json.confirm)
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  await late?.()
  await s.imports.drain()
  assert.match(s.imports.jobRow(id).status, /^completed/, String(s.imports.jobRow(id).last_error))
  assert.deepEqual(s.imports.rowsOf(id, 'apply').filter((row) => row.action === 'error').map((row) => [row.line, row.message]), [])
}

const cases = {}
for (const [road, policy, to] of [['a file without a choice, no sales yet', {}, (from, count) => count], ['Add', { import_mode: 'merge' }, (from, count) => from + count]]) {
  cases[`${road}: 6 received at another cost before or after the yes change nothing about what a row does`] = async (s, w) => {
    for (const count of [5, 0]) for (const cost of [costOf(w), '']) for (const when of ['before the yes', 'after the yes']) {
      w.exec('SAVEPOINT road')
      const id = await s.imports.prepare(products(HEAD + night(count, cost), policy))
      if (when === 'before the yes') await receive(s, 6, 12)
      const plan = await planOf(s, id)
      const said = plan.lines.find((line) => line.productId === 105)
      const from = when === 'before the yes' ? 18 : 12
      assert.deepEqual(said ? [said.from, said.to] : [from, from], [from, to(from, count)], `${count} at ${cost || 'no cost'}, ${when}: the step`)
      await apply(s, id, when === 'after the yes' ? () => receive(s, 6, 12) : undefined)
      assert.deepEqual(held(s), [to(18, count), 12],`${count} at ${cost || 'no cost'}, 6 received ${when}`)
      s.assertLedgers(when)
      s.imports.messages.length = 0
      w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
    }
  }
}
cases['a count for each branch, far apart in one file: the first one moves the cost, the second one still counts'] = async (s, w) => {
  await receive(s, 4, 14)
  for (const [second, policy] of [[7, {}], [0, {}]]) {
    w.exec('SAVEPOINT road')
    const now = costOf(w)
    const id = await s.imports.prepare(products(HEAD + night(5, now) + filler + night(second, now, 'Warehouse'), policy))
    const plan = await planOf(s, id)
    assert.deepEqual(plan.lines.filter((line) => line.productId === 105).map((line) => [line.from, line.to]), [[16, 5], [12, second]])
    await apply(s, id)
    assert.deepEqual(held(s), [5, second])
    s.assertLedgers('two branches')
    w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
  }
}
const stored = (w) => Object.values({ ...w.row('SELECT selling_price_usd, category, supplier FROM products WHERE id=105') })
for (const policy of [{ import_mode: 'merge' }, {}]) {
  cases[`a row the person leaves out leaves nothing behind (${policy.import_mode || 'no choice'})`] = async (s, w) => {
    const TAKE = `"${JSON.stringify({ category: 'use_imported', supplier: 'use_imported' }).replaceAll('"', '""')}"`
    const start = stored(w)
    for (const [second, details] of [[`,,,7,Warehouse,${TAKE}`, start], [`,,,,Shop,${TAKE}`, start], [`,Hair,,,Shop,${TAKE}`, [start[0], 'Hair', start[2]]], [null, start]]) {
      w.exec('SAVEPOINT road')
      const id = await s.imports.prepare(products(`name,barcode,selling_price_usd,category,supplier,stock_quantity,branch,_field_rules\nNight Cream,8850000105,30,Hair,Supplier Two,5,Shop,${TAKE}\n${second === null ? '' : `Night Cream,8850000105,${second}\n`}`, policy))
      assert.equal((await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { 2: { action: 'skip' } } })).status, 200)
      const fields = Object.fromEntries((await planOf(s, id)).fields.map((entry) => [entry.field, [entry.count, entry.examples[0].from, entry.examples[0].to]]))
      assert.deepEqual(fields, details[1] === 'Hair' ? { category: [1, start[1], 'Hair'], categories: [1, null, 'Hair'] } : {}, `the step, second row ${second}`)
      await apply(s, id)
      assert.deepEqual(stored(w), details, `second row ${second}`)
      s.assertLedgers('left out')
      w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
    }
  }
}

runImportCases(cases).then(() => console.log('PASS exact import, a row is judged once'), (error) => { console.error(error); process.exitCode = 1 })
