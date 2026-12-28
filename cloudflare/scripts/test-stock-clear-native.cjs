'use strict'
// Set Out of Stock as one request (POST /api/inventory/clear) and its Undo, on the real Worker and every migration.
// The harness is the one at the top of test-al-stock-b-native.cjs, loaded from that file, with two additions made to
// its text: a fault that fails a statement BEFORE it writes, and a count of rows read.
// Run (from cloudflare/): node scripts/test-stock-clear-native.cjs [--only=C2,C3]
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

function harness() {
  const file = path.join(__dirname, 'test-al-stock-b-native.cjs')
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  text = text.slice(0, text.indexOf('// FINDING B --'))
  const swap = (from, to) => { if (!text.includes(from)) throw new Error('harness anchor missing: ' + from); text = text.split(from).join(to) }
  swap('async function before(sqls, env) {\n', `async function before(sqls, env) {
  for (const fault of control.ackLoss) if (fault.before && fault.times > 0 && matches(fault.pattern, sqls)) { fault.times--; fault.hits++; throw new Error('D1_ERROR: Network connection lost') }
`)
  swap('if (fault.times > 0 && matches(fault.pattern, sqls)) {', 'if (!fault.before && fault.times > 0 && matches(fault.pattern, sqls)) {')
  swap('first: async (...a) => { await before([sql], env); counter.n++; counter.log.push(sql); const r = await inner.first(...a);',
    'first: async () => { await before([sql], env); counter.n++; counter.log.push(sql); const got = await inner.all(); counter.rows += got.meta.rows_read || 0; const r = got.results[0] ?? null;')
  swap('const r = await inner.all(...a); await after', 'const r = await inner.all(...a); counter.rows += r.meta.rows_read || 0; await after')
  swap('const result = await db.batch(statements.map(s => s.inner))\n', 'const result = await db.batch(statements.map(s => s.inner))\n      for (const one of result) counter.rows += one.meta.rows_read || 0\n')
  swap('for (const one of result) counter.rows += one.meta.rows_read || 0\n', "for (const one of result) counter.rows += one.meta.rows_read || 0\n      result.forEach((one, i) => { if ((one.meta.rows_read || 0) > 3000) console.log('ROWS ' + one.meta.rows_read + ' ' + sqls[i].slice(0, 110).split(String.fromCharCode(10)).join(' ')) })\n")
  swap('{ n: 0, log: [] }', '{ n: 0, log: [], rows: 0 }')
  swap("headers.set('x-al-d1', String(counter.n))", "headers.set('x-al-d1', String(counter.n)); headers.set('x-al-rows', String(counter.rows))")
  swap("d1: Number(response.headers.get('x-al-d1') || 0), sql }", "d1: Number(response.headers.get('x-al-d1') || 0), rows: Number(response.headers.get('x-al-rows') || 0), sql }")
  const loaded = new Module(file, module)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(text + '\nmodule.exports = { world, check, finish, executeRawStockTransaction }\n', file)
  return loaded.exports
}
const { world, check, finish, executeRawStockTransaction } = harness()

const LC = 1, OLD = 2, SECOND = 3
let seq = 0
const rid = () => 'clear_test_' + String(++seq).padStart(6, '0')

/** dates: [branch, received day, cost, quantity]; loose: { branch: units on no date } */
async function seed(H, dates, loose = {}) {
  const p = 1000 + ++seq, branches = {}
  for (const [b, , , q] of dates) branches[b] = (branches[b] || 0) + q
  for (const [b, q] of Object.entries(loose)) branches[b] = (branches[b] || 0) + q
  const lots = dates.map((d, i) => p * 10 + i + 1)
  await executeRawStockTransaction(H.db, [
    H.db.prepare('INSERT INTO products(id,name,barcode,cost_price_usd,cost_price_khr,stock_quantity,is_active) VALUES(?,?,?,2,0,?,1)')
      .bind(p, 'Clear ' + p, '77' + p, Object.values(branches).reduce((a, b) => a + b, 0)),
    ...Object.entries(branches).map(([b, q]) => H.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').bind(p, Number(b), q)),
    ...dates.flatMap(([b, day, cost, q], i) => [
      H.db.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,unit_cost_usd,is_active) VALUES(?,?,?,?,?,?,?,1)')
        .bind(lots[i], p, 'K' + lots[i], 'K' + lots[i], day, i + 1, cost),
      H.db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)').bind(lots[i], b, q),
    ]),
  ])
  return { p, lots, total: Object.values(branches).reduce((a, b) => a + b, 0), name: 'Clear ' + p }
}

async function books(H, ids) {
  const list = JSON.stringify(ids)
  return {
    dates: await H.q('SELECT d.variant_product_id p, s.branch_id b, s.batch_id l, s.quantity q FROM branch_batch_stock s JOIN product_batches d ON d.id=s.batch_id WHERE d.variant_product_id IN (SELECT value FROM json_each(?))', list),
    branches: await H.q('SELECT product_id p, branch_id b, quantity q FROM branch_stock WHERE product_id IN (SELECT value FROM json_each(?))', list),
    products: await H.q('SELECT id p, stock_quantity q FROM products WHERE id IN (SELECT value FROM json_each(?))', list),
    last: (await H.q1('SELECT COALESCE(MAX(id),0) id FROM inventory_movements')).id,
    moves: await H.q('SELECT id, product_id p, branch_id b, batch_id l, movement_type t, quantity q, unit_cost_usd cost, reference_id ref FROM inventory_movements WHERE product_id IN (SELECT value FROM json_each(?)) ORDER BY id', list),
  }
}
const sum = (rows, pick = r => r.q) => Math.round(rows.reduce((a, r) => a + Number(pick(r)), 0) * 1e6) / 1e6
/** The books: every change of a date and of a branch equals its new movements; branch >= its dates; product = branches. */
async function balanced(t, H, ids, before, label) {
  const after = await books(H, ids)
  const moved = after.moves.filter(m => m.id > before.last)
  const signed = m => (m.t === 'remove' || m.t === 'out' ? -m.q : m.q)
  const keys = new Set([...before.branches, ...after.branches].map(r => r.p + ':' + r.b))
  for (const key of keys) {
    const [p, b] = key.split(':').map(Number)
    const at = rows => sum(rows.filter(r => r.p === p && r.b === b))
    t.eq(`${label} branch ${key} moved`, at(after.branches) - at(before.branches), sum(moved.filter(m => m.p === p && m.b === b), signed))
    t.ok(`${label} branch ${key} covers its dates`, at(after.branches) >= at(after.dates))
  }
  for (const r of [...before.dates, ...after.dates]) {
    const of = rows => sum(rows.filter(x => x.l === r.l && x.b === r.b))
    t.eq(`${label} date ${r.l}:${r.b} moved`, of(after.dates) - of(before.dates), sum(moved.filter(m => m.l === r.l && m.b === r.b), signed))
  }
  for (const r of after.products) t.eq(`${label} product ${r.p} total`, r.q, sum(after.branches.filter(x => x.p === r.p)))
  return after
}
const same = (t, label, a, b) => t.eq(label, { d: a.dates, b: a.branches, p: a.products, m: a.moves.length }, { d: b.dates, b: b.branches, p: b.products, m: b.moves.length })
const body = (items, id = rid()) => ({ client_request_id: id, reason: 'Bulk set out of stock', stock_reason: 'Missing', products: items.map(s => ({ productId: s.p, shown: s.total })) })
const clear = (H, b, as) => H.api('POST', '/api/inventory/clear', b, as ? { as } : {})
const historyId = async H => (await H.q1("SELECT MAX(id) id FROM action_history WHERE entity='stock_clear'")).id
const replay = (H, id, direction) => H.api('POST', `/api/action-history/${id}/${direction}`, { require_applied: true })
const revert = (H, movement) => H.api('POST', `/api/inventory/movements/${movement}/revert`, {})
const two = async H => [await seed(H, [[LC, '2026-09-02', 3, 6], [LC, '2026-09-09', 5, 4], [SECOND, '2026-09-09', 5, 2]]),
  await seed(H, [[LC, '2026-09-02', 3, 5]], { [SECOND]: 3 })]
const historyCount = async H => (await H.q1("SELECT COUNT(*) n FROM action_history WHERE entity='stock_clear'")).n

async function main() {
  const H = await world()
  await H.db.prepare("INSERT INTO branches(id,name,is_active,is_default) VALUES(?,'Second',1,0)").bind(SECOND).run()

  await check('C1', 'Undo puts the units back on their own date, with its cost', 'F1', async t => {
    const old = await seed(H, [[LC, '2026-09-02', 3, 10]])
    const send = extra => H.api('POST', '/api/inventory/adjust', { productId: old.p, branchId: LC, quantity: 10, reason: 'Bulk set out of stock', client_request_id: rid(), ...extra })
    await send({ type: 'remove', stock_reason: 'Missing' })
    await send({ type: 'add', attribution: 'correction' })
    const dates = await H.q('SELECT d.received_at day, d.unit_cost_usd cost, s.quantity q FROM branch_batch_stock s JOIN product_batches d ON d.id=s.batch_id WHERE d.variant_product_id=? ORDER BY d.id', old.p)
    t.note('old path, /adjust remove then the page Undo: ' + JSON.stringify(dates))
    const s = await seed(H, [[LC, '2026-09-02', 3, 10]]), before = await books(H, [s.p])
    const done = await clear(H, body([s]))
    t.eq('clear', [done.status, done.body.changed, done.body.units], [200, 1, 10])
    const cleared = await balanced(t, H, [s.p], before, 'clear')
    t.eq('cost on the removal', cleared.moves.map(m => [m.t, m.q, m.cost, m.l]), [['remove', 10, 3, s.lots[0]]])
    t.eq('undo', (await replay(H, await historyId(H), 'undo')).status, 200)
    const after = await balanced(t, H, [s.p], cleared, 'undo')
    t.eq('same dates back', after.dates, before.dates)
    t.eq('no new date', (await H.q1('SELECT COUNT(*) n FROM product_batches WHERE variant_product_id=?', s.p)).n, 1)
  })

  await check('C2', 'cut before the write: nothing changed anywhere', 'F3', async t => {
    const set = [...await two(H), await seed(H, [[LC, '2026-09-02', 3, 1]])], ids = set.map(s => s.p)
    const before = await books(H, ids), had = await historyCount(H), request = body(set)
    await H.control('ackloss', { faults: [{ pattern: 'INSERT INTO undo_snapshots', times: 1, before: true }] })
    const cut = await clear(H, request)
    await H.disarm()
    t.ok('refused', cut.status >= 500, cut.status)
    same(t, 'untouched', await books(H, ids), before)
    t.eq('no history', await historyCount(H), had)
    t.eq('same id then writes', (await clear(H, request)).status, 200)
    await balanced(t, H, ids, before, 'after')
  })

  await check('C3', 'answer lost after the write: same id answers, Undo puts back all', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), before = await books(H, ids), request = body(set)
    await H.control('ackloss', { faults: [{ pattern: 'INSERT INTO undo_snapshots', times: 1 }] })
    const lost = await clear(H, request)
    const hits = (await H.controlGet('ackloss/result'))[0].hits
    await H.disarm()
    t.eq('fault fired', hits, 1)
    const again = await clear(H, request)
    t.eq('same id', [lost.status >= 500 || lost.status === 200, again.status, again.body.changed, again.body.units], [true, 200, 2, 20])
    const cleared = await balanced(t, H, ids, before, 'clear')
    t.eq('one movement per line', cleared.moves.length, 5)
    t.eq('undo', (await replay(H, await historyId(H), 'undo')).status, 200)
    const after = await balanced(t, H, ids, cleared, 'undo')
    t.eq('all back', [after.dates, after.branches, after.products], [before.dates, before.branches, before.products])
  })

  await check('C4', 'one id five times at once is written once; other content refused', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), before = await books(H, ids), had = await historyCount(H), request = body(set)
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => clear(H, request)))
    t.ok('answers', all.every(r => r.status === 200 || r.status === 409), all.map(r => r.status))
    const after = await balanced(t, H, ids, before, 'five')
    t.eq('once', [after.moves.length, await historyCount(H) - had], [5, 1])
    const other = await clear(H, { ...request, products: [request.products[0]] })
    t.eq('other content', [other.status, other.body.code], [409, 'idempotency_conflict'])
    same(t, 'still', await books(H, ids), after)
  })

  await check('C5', 'two people clear the same products at once: no movement twice', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), before = await books(H, ids), had = await historyCount(H)
    await H.control('barrier', { pattern: 'INSERT INTO stock_session_guards', count: 2 })
    const both = await Promise.all([clear(H, body(set)), clear(H, body(set))])
    await H.disarm()
    t.eq('answers', both.map(r => [r.status, r.body.changed]).sort((a, b) => a[1] - b[1]), [[200, 0], [200, 2]])
    const after = await balanced(t, H, ids, before, 'two')
    t.eq('once', [after.moves.length, await historyCount(H) - had], [5, 1])
  })

  await check('C6', 'a sale between read and write: ends at 0, movements add up', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), before = await books(H, ids)
    await H.control('hooks', { hooks: [{ pattern: 'INSERT INTO stock_session_guards', request: H.hookRequest('POST', '/api/inventory/adjust', { productId: set[0].p, type: 'remove', quantity: 3, branchId: LC, reason: 'sold', stock_reason: 'Missing', client_request_id: rid() }) }] })
    const done = await clear(H, body(set))
    const hook = (await H.controlGet('hooks/result'))[0]
    await H.disarm()
    t.eq('sale ran in the middle', [hook.fired, hook.result.status], [true, 200])
    t.eq('clear', [done.status, done.body.units], [200, 17])
    const after = await balanced(t, H, ids, before, 'sale')
    t.eq('empty', sum(after.branches), 0)
  })

  await check('C7', 'a delivery after the question refuses the whole request', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), before = await books(H, ids), request = body(set)
    request.products[1].shown -= 1
    const refused = await clear(H, request)
    t.eq('refused', [refused.status, refused.body.code, refused.body.params], [409, 'stock_conflict', { name: set[1].name }])
    same(t, 'nothing for any product', await books(H, ids), before)
  })

  await check('C8', 'no-date units, a date switched off, a switched-off branch', 'F3', async t => {
    const s = await seed(H, [[LC, '2026-09-02', 3, 2]], { [LC]: 7 }), before = await books(H, [s.p])
    t.eq('clear', (await clear(H, body([s]))).status, 200)
    const cleared = await balanced(t, H, [s.p], before, 'clear')
    t.eq('lines', cleared.moves.map(m => [m.q, m.l, m.cost]), [[2, s.lots[0], 3], [7, null, null]])
    t.eq('took-none record', (await H.q('SELECT quantity q FROM dated_stock_count_batch_actions WHERE movement_id=?', cleared.moves[1].id)).map(r => r.q), [0])
    await executeRawStockTransaction(H.db, [H.db.prepare('UPDATE product_batches SET is_active=0 WHERE id=?').bind(s.lots[0])])
    t.eq('undo', (await replay(H, await historyId(H), 'undo')).status, 200)
    const after = await balanced(t, H, [s.p], cleared, 'undo')
    t.eq('back', [after.dates, after.branches], [before.dates, before.branches])
    const closed = await seed(H, [[LC, '2026-09-02', 3, 2]], { [OLD]: 4 }), was = await books(H, [closed.p])
    const refused = await clear(H, body([closed]))
    // No redirect question: the clear could not act on its answer.
    t.eq('switched-off branch', [refused.status, refused.body.code, refused.body.params], [409, 'stock_clear_closed_branch', { name: closed.name, branch: 'Old Shop' }])
    same(t, 'nothing', await books(H, [closed.p]), was)
    const drifted = await seed(H, [[LC, '2026-09-02', 3, 5]])
    await executeRawStockTransaction(H.db, [H.db.prepare('UPDATE branch_stock SET quantity=4 WHERE product_id=?').bind(drifted.p)])
    const differ = await clear(H, body([drifted]))
    t.eq('dates above branch', [differ.status, differ.body.code], [409, 'stock_ledgers_differ'])
  })

  await check('C9', 'undo twice, redo, undo again; single Revert both ways', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p), start = await books(H, ids)
    await clear(H, body(set))
    const id = await historyId(H), cleared = await balanced(t, H, ids, start, 'clear')
    t.eq('undo', (await replay(H, id, 'undo')).status, 200)
    const undone = await balanced(t, H, ids, cleared, 'undo')
    await replay(H, id, 'undo')
    same(t, 'second undo changes nothing', await books(H, ids), undone)
    const single = await revert(H, cleared.moves[0].id)
    t.eq('single Revert after Undo', [single.status, single.body.code], [409, 'already_reverted'])
    same(t, 'still', await books(H, ids), undone)
    t.eq('redo', (await replay(H, id, 'redo')).status, 200)
    const redone = await balanced(t, H, ids, undone, 'redo')
    t.eq('empty', sum(redone.branches), 0)
    t.eq('undo again', (await replay(H, id, 'undo')).status, 200)
    const back = await balanced(t, H, ids, redone, 'undo again')
    t.eq('all back', [back.dates, back.branches], [start.dates, start.branches])
    const other = await two(H), otherIds = other.map(s => s.p), was = await books(H, otherIds)
    await clear(H, body(other))
    const gone = await balanced(t, H, otherIds, was, 'clear 2')
    t.eq('single Revert', (await revert(H, gone.moves[0].id)).status, 200)
    const reverted = await books(H, otherIds)
    const refused = await replay(H, await historyId(H), 'undo')
    t.eq('Undo after a Revert', [refused.status, refused.body.code], [409, 'already_reverted'])
    same(t, 'refused whole', await books(H, otherIds), reverted)
  })

  await check('C10', 'Undo after a product was removed: refused, nothing written', 'F3', async t => {
    const set = await two(H), ids = set.map(s => s.p)
    await clear(H, body(set))
    await executeRawStockTransaction(H.db, [H.db.prepare('UPDATE products SET is_active=0 WHERE id=?').bind(set[1].p)])
    const before = await books(H, ids)
    const refused = await replay(H, await historyId(H), 'undo')
    t.eq('refused', refused.status, 409)
    same(t, 'nothing', await books(H, ids), before)
  })

  await check('C11', '1 and 100 products: the same statements, under 50', 'F3', async t => {
    const one = [await seed(H, [[LC, '2026-09-02', 3, 1]])]
    const many = []
    for (let i = 0; i < 100; i++) many.push(await seed(H, [[LC, '2026-09-02', 3, 1], [LC, '2026-09-03', 3, 1], [LC, '2026-09-04', 3, 1], [SECOND, '2026-09-02', 3, 1], [SECOND, '2026-09-03', 3, 1], [SECOND, '2026-09-04', 3, 1]]))
    for (const [label, set] of [['1', one], ['100', many]]) {
      const ids = set.map(s => s.p), before = await books(H, ids), started = Date.now()
      const done = await clear(H, body(set))
      t.note(`${label} products clear: ${done.d1} statements, ${done.rows} rows read, ${Date.now() - started} ms wall`)
      t.ok('clear ok under 50', done.status === 200 && done.d1 < 50, [done.status, done.d1, done.body])
      const cleared = await balanced(t, H, ids, before, label)
      const undone = await replay(H, await historyId(H), 'undo')
      t.note(`${label} products undo: ${undone.d1} statements, ${undone.rows} rows read`)
      t.ok('undo ok under 50', undone.status === 200 && undone.d1 < 50, [undone.status, undone.d1, undone.body])
      await balanced(t, H, ids, cleared, label + ' undo')
    }
    const tooMany = await clear(H, { client_request_id: rid(), reason: 'x', stock_reason: 'Missing', products: Array.from({ length: 101 }, (_, i) => ({ productId: i + 1, shown: 0 })) })
    t.eq('101 refused', [tooMany.status, tooMany.body.code], [400, 'stock_clear_too_many'])
  })

  await check('C12', 'the loss report counts the removal once, and not after Undo', 'F3', async t => {
    const { removalLossMovementWhere } = require('../src/lib/removalLosses.ts')
    const set = await two(H)
    const counted = async () => (await H.q(`SELECT m.quantity q FROM inventory_movements m WHERE m.product_id IN (?,?) AND ${removalLossMovementWhere('m')}`, set[0].p, set[1].p)).reduce((a, r) => a + r.q, 0)
    await clear(H, body(set))
    t.eq('after clear', await counted(), 20)
    await replay(H, await historyId(H), 'undo')
    t.eq('after undo', await counted(), 0)
    await replay(H, await historyId(H), 'redo')
    t.eq('after redo', await counted(), 20)
  })

  await check('C13', 'permission, missing id and reason', 'F3', async t => {
    const s = await seed(H, [[LC, '2026-09-02', 3, 1]])
    await H.addUser(50, 'viewer', { inventory: 'view' })
    await H.addSession('viewer', 50)
    t.eq('viewer', (await clear(H, body([s]), 'viewer')).status, 403)
    t.eq('no id', (await clear(H, { ...body([s]), client_request_id: undefined })).status, 400)
    t.eq('no Note', (await clear(H, { ...body([s]), reason: '' })).body.code, 'stock_note_required')
    t.eq('no reason', (await clear(H, { ...body([s]), stock_reason: undefined })).body.code, 'stock_reason_required')
    t.eq('twice', (await clear(H, body([s, s]))).body.code, 'invalid_products')
  })

  await check('C14', 'fractions (as the arithmetic leaves them) are cleared and put back', 'P2-4', async t => {
    const set = [await seed(H, [[LC, '2026-09-02', 3, 1]]), await seed(H, [[LC, '2026-09-02', 3, 1]])], ids = set.map(s => s.p)
    for (const [i, q] of [0.7000000000000001, 1 / 3].entries()) {
      const s = set[i]
      await executeRawStockTransaction(H.db, [
        H.db.prepare('UPDATE branch_batch_stock SET quantity=? WHERE batch_id=?').bind(q, s.lots[0]),
        H.db.prepare('UPDATE branch_stock SET quantity=? WHERE product_id=?').bind(q, s.p),
        H.db.prepare('UPDATE products SET stock_quantity=? WHERE id=?').bind(q, s.p),
      ])
      s.total = q
    }
    const done = await clear(H, body(set))
    t.eq('clear', [done.status, done.body.code ?? null], [200, null])
    t.eq('empty', (await books(H, ids)).branches.map(r => r.q), [0, 0])
    t.eq('undo', (await replay(H, await historyId(H), 'undo')).status, 200)
    t.ok('back', (await books(H, ids)).branches.every((r, i) => Math.abs(r.q - set[i].total) < 1e-6))
  })

  await check('C15', 'Revert of the "Undo:" row after a Redo is refused', 'P2-6', async t => {
    const s = await seed(H, [[LC, '2026-09-02', 3, 10]])
    await clear(H, body([s]))
    const id = await historyId(H)
    await replay(H, id, 'undo')
    await replay(H, id, 'redo')
    // Ten new units arrive on the same received date.
    await executeRawStockTransaction(H.db, [
      H.db.prepare('UPDATE branch_batch_stock SET quantity=quantity+10 WHERE batch_id=?').bind(s.lots[0]),
      H.db.prepare('UPDATE branch_stock SET quantity=quantity+10 WHERE product_id=?').bind(s.p),
      H.db.prepare('UPDATE products SET stock_quantity=stock_quantity+10 WHERE id=?').bind(s.p),
    ])
    const undoRow = await H.q1("SELECT id FROM inventory_movements WHERE product_id=? AND reason LIKE 'Undo:%'", s.p)
    const before = await books(H, [s.p])
    const refused = await revert(H, undoRow.id)
    t.eq('refused', [refused.status, refused.body.code], [409, 'revert_use_history'])
    same(t, 'nothing', await books(H, [s.p]), before)
  })

  await check('C16', 'Free plan: a sale between read and write ends in a plain "stock changed", and the same press then works', 'P2-1', async t => {
    const F = await world({ plan: 'free' })
    try {
      const s = await seed(F, [[LC, '2026-09-02', 3, 6]]), request = body([s])
      await F.control('hooks', { hooks: [{ pattern: 'INSERT INTO stock_session_guards', request: F.hookRequest('POST', '/api/inventory/adjust', { productId: s.p, type: 'remove', quantity: 1, branchId: LC, reason: 'sold', stock_reason: 'Missing', client_request_id: rid() }) }] })
      const first = await clear(F, request)
      await F.disarm()
      const again = await clear(F, request)
      t.note('first ' + first.status + ' ' + first.body.code + ', again ' + again.status + ' ' + (again.body.code || again.body.units))
      t.ok('first is a success or a plain refusal', first.status === 200 || first.body.code === 'stock_changed', [first.status, first.body.code])
      t.eq('same press again', again.status, 200)
      t.eq('empty', sum((await books(F, [s.p])).branches), 0)
    } finally { await F.dispose() }
  })

  await H.dispose()
  finish('stock-clear')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
