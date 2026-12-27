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

// Every detail a file gives is either written, and then the step names it with its new value, or it is named as not used.
const GIVEN = { selling_price_usd: 30, category: 'Hair', supplier: 'Supplier Two', low_stock_threshold: 9 }
const details = (w) => ({ ...w.row(`SELECT ${Object.keys(GIVEN).join(', ')} FROM products WHERE id=105`) })
const COLUMNS = Object.keys(GIVEN)
for (const [label, policy, action = ''] of [['no choice', {}], ['Add', { import_mode: 'merge' }], ['fill missing details', { import_mode: 'fill_blank' }], ['replace columns', { import_mode: 'replace_columns', replace_columns: COLUMNS }],
  ['replace two columns', { import_mode: 'replace_columns', replace_columns: COLUMNS.slice(0, 2) }], ...['merge_stock', 'override_add', 'override_replace'].map((way) => [`the row's own way ${way}`, { import_mode: 'merge' }, way])]) {
  cases[`${label}: with its own cost or another one, a row's details are written and named, or named as not used`] = async (s, w) => {
    const before = details(w)
    for (const cost of ['', costOf(w), 11, 60]) for (const stock of ['', 3]) for (const rules of ['', JSON.stringify({ category: 'use_imported', supplier: 'use_imported', low_stock_threshold: 'use_imported' })]) {
      w.exec('SAVEPOINT road')
      const id = await s.imports.prepare(products(`name,barcode,cost_price_usd,stock_quantity,branch,${COLUMNS.join(',')},_action,_field_rules\nNight Cream,8850000105,${cost},${stock},Shop,${Object.values(GIVEN).join(',')},${action},"${rules.replaceAll('"', '""')}"\n`, policy))
      const plan = await planOf(s, id)
      const shape = `cost ${cost || 'empty'}, stock ${stock || 'empty'}, ${rules ? 'Use imported' : 'no rules'}`
      await apply(s, id)
      const after = details(w)
      const written = Object.fromEntries(COLUMNS.filter((field) => after[field] !== before[field]).map((field) => [field, after[field]]))
      const named = Object.fromEntries(plan.fields.filter((entry) => COLUMNS.includes(entry.field)).map((entry) => [entry.field, entry.examples[0].to]))
      assert.deepEqual(named, written, `${shape}: named as written`)
      if (policy.import_mode === 'fill_blank' || policy.import_mode === 'replace_columns') { w.exec('ROLLBACK TO road'); w.exec('RELEASE road'); continue }
      const unused = plan.unused.map((entry) => entry.field)
      // "Add stock", chosen on the row by the person, leaves the details alone as it says.
      if (action === 'merge_stock') assert.deepEqual(written, {}, shape)
      else assert.deepEqual(COLUMNS.filter((field) => !(field in written) && !unused.includes(field)), [], `${shape}: passed over without a word`)
      s.assertLedgers(shape)
      w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
    }
  }
}

cases['two prices and two categories for one product, near or far apart: the step names what is there at the end, once'] = async (s, w) => {
  const head = 'name,barcode,selling_price_usd,category,_field_rules\n'
  const row = (price, category) => `Night Cream,8850000105,${price},${category},"${JSON.stringify({ category: 'use_imported' }).replaceAll('"', '""')}"\n`
  const far = Array.from({ length: 640 }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},,,\n`).join('')
  const price = w.row('SELECT selling_price_usd AS p FROM products WHERE id=105').p
  for (const policy of [{ import_mode: 'merge' }, { import_mode: 'replace_columns', replace_columns: ['selling_price_usd', 'category'] }]) {
    for (const between of ['', far]) for (const [first, second] of [[25, 30], [30, 25]]) {
      w.exec('SAVEPOINT road')
      const id = await s.imports.prepare(products(head + row(first, 'Hair') + between + row(second, 'Gift'), policy))
      const plan = await planOf(s, id)
      const label = `${policy.import_mode}, ${first} then ${second}${between ? ', far apart' : ''}`
      await apply(s, id)
      const now = w.row('SELECT selling_price_usd AS price, category FROM products WHERE id=105')
      const step = Object.fromEntries(plan.fields.map((entry) => [entry.field, [entry.count, entry.examples.map((example) => [example.from, example.to])]]))
      assert.deepEqual([step.selling_price_usd, step.category], [[1, [[price, now.price]]], [1, [['Skin', now.category]]]], label)
      w.exec('ROLLBACK TO road'); w.exec('RELEASE road')
    }
  }
}
cases['a decision on a row cannot bring figures the step never showed'] = async (s) => {
  for (const [type, policy, csv] of [['products', {}, HEAD + night(5)], ['inventory', { inventory_action: 'set' }, 'sku,branch,quantity\nSKU-105,Shop,5\n']]) {
    const id = await s.imports.prepare({ type, policy, csv })
    const before = s.imports.jobRow(id).policy_json
    for (const overrides of [{ stock_quantity: 0 }, { quantity: 0 }, { _action: 'merge_stock', selling_price_usd: 1 }]) {
      const answer = await s.call('PATCH', `/api/import-jobs/${id}/decisions`, { decisions: { 2: { action: 'apply', field_overrides: overrides } } })
      assert.deepEqual([answer.status, answer.json.code], [400, 'import_decision_not_allowed'], `${type} ${JSON.stringify(overrides)}`)
    }
    assert.equal(s.imports.jobRow(id).policy_json, before)
    await apply(s, id)
    assert.deepEqual(held(s), [5, 12], type)
  }
}

runImportCases(cases).then(() => console.log('PASS exact import, a row is judged once'), (error) => { console.error(error); process.exitCode = 1 })
