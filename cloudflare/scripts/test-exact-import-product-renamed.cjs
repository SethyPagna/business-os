'use strict'
// The same file comes again after a product of it was merged into another one or got another name: no second product is made and
// no piece is written twice. A new line of such a file goes to the product of today, or is refused with what to write instead.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const CREAM = 105 // Night Cream, 8850000105, 12 at the Shop
const OTHER = '8850009205' // a second Night Cream with a barcode of its own, made by the file
const HEAD = 'date,name,barcode,action,shop,cost_price,supplier'
const sheet = (mode, rows) => ({ type: 'stock_actions', policy: { stock_action_mode: mode }, csv: `${HEAD}\n${rows.join('\n')}\n` })
const line = (day, quantity, action = 'add', name = 'Night Cream') => `12/${day}/2026,${name},${OTHER},${action},${quantity},9,Supplier One`
const productFile = (rows) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,cost_price_usd,selling_price_usd,stock_quantity,branch,received_date\n${rows.map(([day, quantity, name = 'Night Cream']) => `${name},${OTHER},9,20,${quantity},Shop,2026-12-${day}`).join('\n')}\n` })
const YES = { confirm_stock_actions: true }
const ok = (answer, what) => { assert.ok(answer.status >= 200 && answer.status < 300, `${what}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 500)}`); return answer.json }
const named = (w) => w.rows('SELECT id, is_active FROM products WHERE barcode=? ORDER BY id', OTHER)
const products = (w) => w.row('SELECT COUNT(*) AS n FROM products WHERE is_active=1').n
const send = async (s, file) => {
  const id = await s.imports.prepare(file)
  ok(await s.imports.approve(id, YES), 'approve')
  return s.imports.rowsOf(id, 'apply').map((row) => [row.action, row.code ?? null])
}
const KNOWN = ['skip', 'import_row_written_before']
const merge = async (s, w) => {
  const [made] = named(w)
  ok(await s.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: made.id, keep: true, stock: 'merge' }), 'merge')
  assert.deepEqual([w.row('SELECT is_active FROM products WHERE id=?', made.id).is_active, s.stock(CREAM, SHOP)], [0, 17])
  return made.id
}
const rename = (w, name) => { const [made] = named(w); w.exec(`UPDATE products SET name='${name}', name_normalized='${name.toLowerCase()}' WHERE id=${made.id}`); return made.id }

const cases = {
  async 'merged, a sheet of changes: the written line is left out, a new line goes to the product that was kept'(s, w) {
    await send(s, sheet('direct', [line(20, 5)]))
    await merge(s, w)
    const before = products(w)
    assert.deepEqual(await send(s, sheet('direct', [line(20, 5), line(21, 2)])), [KNOWN, ['update', null]])
    assert.deepEqual([products(w), s.stock(CREAM, SHOP)], [before, 19])
    assert.deepEqual(await send(s, sheet('direct', [line(20, 5), line(21, 2)])), [KNOWN, KNOWN], 'and once more')
    assert.equal(s.stock(CREAM, SHOP), 19)
  },
  async 'merged, a counted sheet: the written line is left out, a new count is refused with the name to write'(s, w) {
    await send(s, sheet('reconcile', [line(20, 5, '')]))
    await merge(s, w)
    const before = products(w)
    assert.deepEqual(await send(s, sheet('reconcile', [line(20, 5, '')])), [KNOWN])
    const id = await s.imports.prepare(sheet('reconcile', [line(20, 5, ''), line(21, 4, '')]))
    const refused = s.imports.rowsOf(id, 'analyze')[1]
    assert.deepEqual([refused.action, refused.message], ['error', `Night Cream (${OTHER}) was merged into Night Cream (8850000105). Write Night Cream (8850000105) in this row, with the count of both.`])
    ok(await s.imports.approve(id, YES), 'approve')
    assert.deepEqual([products(w), s.stock(CREAM, SHOP)], [before, 17], 'the count of a part is not the count of both')
  },
  async 'merged, a counted sheet that also counts the kept product, before and after that day: only those counts count'(s, w) {
    await send(s, sheet('reconcile', [line(20, 5, '')]))
    await merge(s, w)
    const kept = (day, quantity) => `12/${day}/2026,Night Cream,8850000105,,${quantity},9,Supplier One`
    assert.deepEqual(await send(s, sheet('reconcile', [kept(19, 14), line(20, 5, ''), kept(21, 18)])), [['update', null], KNOWN, ['update', null]])
    assert.equal(s.stock(CREAM, SHOP), 18)
  },
  async 'two equal lines, one written to each product before the merge: both are left out, a third one is new'(s, w) {
    const cream = '12/20/2026,Night Cream,8850000105,add,5,9,Supplier One'
    await send(s, sheet('direct', [line(20, 5), cream]))
    const [made] = named(w)
    ok(await s.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: made.id, keep: true, stock: 'merge' }), 'merge')
    assert.equal(s.stock(CREAM, SHOP), 22)
    assert.deepEqual(await send(s, sheet('direct', [cream, line(20, 5), cream])), [KNOWN, KNOWN, ['update', null]])
    assert.equal(s.stock(CREAM, SHOP), 27)
  },
  async 'a products file is safe already: the merged product is refused, the renamed one is asked about, nothing is doubled'(s, w) {
    await send(s, productFile([['20', 5]]))
    await merge(s, w)
    const before = [products(w), s.stockPicture()]
    assert.equal((await send(s, productFile([['20', 5]])))[0][0], 'error')
    assert.deepEqual([products(w), s.stockPicture()], before)
  },
  async 'merged and the merge undone: the product is itself again'(s, w) {
    await send(s, sheet('direct', [line(20, 5)]))
    const id = await merge(s, w)
    ok(await s.step(s.lastHistory().id, 'undo'), 'undo')
    assert.deepEqual(await send(s, sheet('direct', [line(20, 5), line(21, 2)])), [KNOWN, ['update', null]])
    assert.deepEqual([s.stock(CREAM, SHOP), s.stock(id, SHOP)], [12, 7])
  },
  async 'renamed, a sheet of changes: the written line is left out, a new line of that name goes to the same product'(s, w) {
    await send(s, sheet('direct', [line(20, 5, 'add', 'Balm A')]))
    const id = rename(w, 'Balm A rich')
    const before = products(w)
    assert.deepEqual(await send(s, sheet('direct', [line(20, 5, 'add', 'Balm A'), line(21, 2, 'add', 'Balm A')])), [KNOWN, ['update', null]])
    assert.deepEqual([products(w), s.stock(id, SHOP)], [before, 7])
  },
  async 'renamed, a counted sheet: the later count of the same product counts'(s, w) {
    await send(s, sheet('reconcile', [line(20, 5, '', 'Balm A')]))
    const id = rename(w, 'Balm A rich')
    const before = products(w)
    assert.deepEqual(await send(s, sheet('reconcile', [line(20, 5, '', 'Balm A'), line(21, 9, '', 'Balm A')])), [KNOWN, ['update', null]])
    assert.deepEqual([products(w), s.stock(id, SHOP)], [before, 9])
  },
  async 'renamed, a products file: asked before anything is written'(s, w) {
    await send(s, productFile([['20', 5, 'Balm A']]))
    rename(w, 'Balm A rich')
    const before = [products(w), s.stockPicture()]
    const id = await s.imports.prepare(productFile([['20', 5, 'Balm A']]))
    assert.equal((await s.imports.approve(id, YES)).json.code, 'product_conflicts_unresolved')
    assert.deepEqual([products(w), s.stockPicture()], before)
  },
  async 'renamed after the import was stopped: Retry goes on with the same product'(s, w) {
    const id = await s.imports.prepare(sheet('direct', [line(20, 5, 'add', 'Balm A'), line(21, 2, 'add', 'Balm A')]))
    w.exec("CREATE TRIGGER lost_line BEFORE INSERT ON inventory_movements WHEN NEW.quantity=2 BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Network connection lost.'); END")
    await s.imports.approve(id, YES).catch(() => {})
    w.exec('DROP TRIGGER lost_line')
    s.imports.messages.length = 0
    w.exec(`UPDATE import_jobs SET status='failed', phase='failed', lease_token=NULL, lease_expires_at=NULL WHERE id='${id}'`)
    const [made] = named(w)
    assert.equal(s.stock(made.id, SHOP), 5, 'the first line is written')
    rename(w, 'Balm A rich')
    const before = products(w)
    ok(await s.call('POST', `/api/import-jobs/${id}/retry`, {}), 'retry')
    await s.imports.drain()
    if (s.imports.jobRow(id).status === 'awaiting_review') ok(await s.imports.approve(id, YES), 'approve again')
    assert.deepEqual([products(w), s.stock(made.id, SHOP)], [before, 7])
  },
  async 'another product with the same barcode, nothing known: asked once, then made'(s, w) {
    const file = sheet('direct', ['12/20/2026,Travel Cream,8850000105,add,3,9,Supplier One'])
    const id = await s.imports.prepare(file)
    const [row] = s.imports.rowsOf(id, 'analyze')
    assert.deepEqual([row.action, row.message], ['create', 'Barcode 8850000105 belongs to Night Cream. This row makes Travel Cream as a new product.'])
    assert.equal((await s.imports.approve(id, {})).json.code, 'stock_action_confirmation_required')
    ok(await s.imports.approve(id, YES), 'approve')
    assert.deepEqual([s.stock(CREAM, SHOP), w.row("SELECT stock_quantity AS q FROM products WHERE name='Travel Cream'").q], [12, 3])
  },
}
for (const name of Object.keys(cases)) {
  const body = cases[name]
  cases[name] = async (s, w) => { s.as = 'admin'; await body(s, w); s.assertLedgers(name) }
}
runImportCases(cases).then(() => console.log('PASS exact import, a product that was merged or renamed'), (error) => { console.error(error); process.exitCode = 1 })
