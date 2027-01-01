'use strict'
// Owner, 1 Jan 2027: a Set on a product with damaged pieces sees and sets the damaged number too. The requests are built
// by the page's own code (utils/heldStock.ts, utils/stockSessionDraft.ts) and answered by the whole Worker; then good
// pieces, damaged pieces, loss and received dates are rebuilt from the movements alone and compared with the stock tables.
const assert = require('node:assert/strict')
const path = require('node:path')
const { createExactWorld } = require('./harness/exact-world.cjs')

const utils = (file) => path.join(__dirname, '..', '..', 'frontend', 'src', 'utils', file)
const PRODUCT = 1000

async function loadPage() {
  const out = await require('esbuild').build({
    stdin: { contents: `export * from './heldStock.ts'; export { buildStockLineRequest, buildHeldStepRequests, reviewStockLine, scopedSetPreviewForLot, stockLineAsks } from './stockSessionDraft.ts'`, resolveDir: utils(''), loader: 'ts' },
    bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error',
  })
  const mod = { exports: {} }
  new Function('exports', 'module', out.outputFiles[0].text)(mod.exports, mod)
  return mod.exports
}

async function main() {
  const page = await loadPage()
  let branch, lotA, lotB
  const world = await createExactWorld({
    // Inventory open, the Adjust stock action switched off.
    accounts: { looker: { permissions: { inventory: true, products: true, 'inventory:adjust': false } } },
    seed(w) {
      branch = w.row('SELECT id FROM branches WHERE is_active=1 ORDER BY id LIMIT 1').id
      w.raw.prepare(`INSERT INTO products(id,name,barcode,unit,selling_price_usd,cost_price_usd,purchase_price_usd,stock_quantity,is_active) VALUES(?,?,?,'pcs',10,2,2,15,1)`).run(PRODUCT, 'Rose water', '8850001')
      w.raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,15)').run(PRODUCT, branch)
      const lot = (received, cost, quantity) => {
        const id = w.raw.prepare(`INSERT INTO product_batches(variant_product_id,batch_key,lot_code,received_at,unit_cost_usd,is_active) VALUES(?,?,?,?,?,1)`)
          .run(PRODUCT, `k${received}`, received.replace(/-/g, ''), `${received} 00:00:00`, cost).lastInsertRowid
        w.raw.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)').run(id, branch, quantity)
        return Number(id)
      }
      lotA = lot('2026-12-01', 2, 10)
      lotB = lot('2026-12-15', 3, 5)
    },
  })

  const ok = (r) => { assert.equal(r.status, 200, r.text.slice(0, 300)); return r.json }
  // Two pieces of the first date and one of the second are set aside as damaged, the shop's own way.
  for (const [batchId, quantity, id] of [[lotA, 2, 'seed-hold-a-0001'], [lotB, 1, 'seed-hold-b-0001']]) {
    ok(await world.send('POST', '/api/inventory/adjust', { productId: PRODUCT, type: 'remove', quantity, conditionTag: 'damaged', reason: 'Broken box', branchId: branch, batchId, client_request_id: id }))
  }
  const lastMovement = world.row('SELECT COALESCE(MAX(id),0) AS n FROM inventory_movements').n
  const reasons = ok(await world.send('GET', '/api/inventory/reasons'))
  const savedReason = (reasons.reasons || reasons.items || reasons)[0].label
  assert.ok(savedReason, JSON.stringify(reasons).slice(0, 200))

  const heldLots = async () => ok(await world.send('GET', `/api/batches/damaged-lots?productId=${PRODUCT}&branchId=${branch}`)).lots
  const tables = () => {
    const lot = (id) => world.row('SELECT COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=?),0) AS q', id, branch).q
    return {
      a: lot(lotA), b: lot(lotB),
      good: world.row('SELECT quantity AS q FROM branch_stock WHERE product_id=? AND branch_id=?', PRODUCT, branch).q,
      product: world.row('SELECT stock_quantity AS q FROM products WHERE id=?', PRODUCT).q,
      damaged: world.row('SELECT COALESCE(SUM(quantity_remaining),0) AS q FROM damaged_stock_lots WHERE product_id=? AND branch_id=?', PRODUCT, branch).q,
    }
  }
  // The second way: only the movements written after the seed, added to the figures the seed left.
  const SIGN_GOOD = { adjustment: 1, in: 1, remove: -1, damage_out: -1, write_off: 0 }
  const SIGN_DAMAGED = { damage_out: 1, write_off: -1, in: -1, adjustment: 0, remove: 0 }
  function fromMovements(start) {
    const rows = world.rows('SELECT movement_type AS type, quantity, batch_id, total_cost_usd AS cost, reason FROM inventory_movements WHERE id > ? ORDER BY id', lastMovement)
    const out = { ...start, lossUnits: 0, lossUsd: 0 }
    for (const row of rows) {
      assert.ok(row.type in SIGN_GOOD, `a movement type the check does not know: ${row.type}`)
      assert.ok(row.batch_id === lotA || row.batch_id === lotB, `every movement names its received date: ${row.type} ${row.reason}`)
      const good = SIGN_GOOD[row.type] * row.quantity
      out[row.batch_id === lotA ? 'a' : 'b'] += good
      out.good += good
      out.product += good
      out.damaged += SIGN_DAMAGED[row.type] * row.quantity
      if (row.type === 'write_off' || row.type === 'remove') { out.lossUnits += row.quantity; out.lossUsd += Number(row.cost) || 0 }
    }
    return out
  }

  let serial = 0
  /** The Set line the page keeps, for lot A: `damaged` is what was typed in the damaged figure, `away` what was chosen for the missing ones. */
  async function setLine(target, damaged, away = '') {
    const lots = await heldLots()
    const now = tables()
    const plan = page.planHeld({ lots, edits: damaged === null ? {} : { damaged: { text: String(damaged), away } }, lotId: lotA, lotQuantity: now.a })
    assert.equal(plan.problem, null, JSON.stringify(plan.problem))
    const dates = [{ quantity: now.a + plan.lotShift }, { quantity: now.b + (plan.lotShifts.get(lotB) || 0) }]
    const preview = page.scopedSetPreviewForLot(String(target), { quantity: dates[0].quantity }, now.good + plan.branchShift, dates)
    serial += 1
    const line = {
      key: `line-${serial}`, requestId: `stockline-${serial}-0000`, productName: 'Rose water', mode: 'set', quantity: target, freeQuantity: 0, unitCost: '', sellingPrice: '', wholesalePrice: '', freeGoods: false, expiryDate: '',
      product: { id: PRODUCT, name: 'Rose water', branch_stock: [{ branch_id: branch, quantity: now.good }] },
      batchChoice: lotA, batchLabel: '2026-12-01', setScope: 'lot', expectedLotQuantity: dates[0].quantity, datesQuantity: preview.datesQuantity,
      ...(plan.steps.length ? { held: { steps: plan.steps, lotBefore: now.a, branchShift: plan.branchShift } } : {}),
      savedReason: '', reason: 'Year-end count', conditionTag: '', createdProduct: false, status: 'queued', detail: '',
    }
    if (page.stockLineAsks(line, String(branch)) === 'reason-note') line.savedReason = savedReason
    return line
  }
  const requestsOf = (line) => {
    const ctx = { branchId: String(branch), receivedDate: '', supplier: { supplierId: null, supplierName: '' }, paymentStatus: 'paid', creditDueDate: '', sessionId: 7, canEditPrice: true, reasonFor: () => '' }
    return [...page.buildHeldStepRequests(line, ctx), page.buildStockLineRequest(line, ctx)]
  }
  const send = async (requests, as) => ok(await world.send('POST', '/api/inventory/fast-stock-in/commit', { lines: requests }, as ? { as } : {})).results
  const saved = (results) => assert.deepEqual(results.map((r) => r.ok), results.map(() => true), JSON.stringify(results))

  const START = { a: 8, b: 4, good: 12, product: 12, damaged: 3 }
  assert.deepEqual(tables(), START)
  /** One Set from the start figures; the movements and the tables must both give `want`. */
  async function scenario(name, target, damaged, away, want, loss, types) {
    await world.run(async () => {
      const line = await setLine(target, damaged, away)
      const review = page.reviewStockLine(line, String(branch))
      assert.equal(review.lotBefore, START.a, `${name}: the review starts from the date as it is`)
      assert.equal(review.lotAfter, want.a, `${name}: the review ends where the stock will`)
      assert.equal(review.stockAfter, want.good, `${name}: the review names the branch figure`)
      const requests = requestsOf(line)
      saved(await send(requests))
      assert.deepEqual(tables(), want, name)
      const ledger = fromMovements(START)
      assert.deepEqual({ a: ledger.a, b: ledger.b, good: ledger.good, product: ledger.product, damaged: ledger.damaged }, want, `${name}: the movements give the same figures`)
      assert.deepEqual([ledger.lossUnits, ledger.lossUsd], loss, `${name}: loss`)
      assert.deepEqual(world.rows('SELECT movement_type AS t FROM inventory_movements WHERE id > ? ORDER BY id', lastMovement).map((r) => r.t), types, `${name}: movements written`)
      // The same save sent again (a lost answer) moves nothing.
      saved(await send(requests))
      assert.deepEqual(tables(), want, `${name}: sent twice`)
    })
    console.log(`PASS ${name}`)
  }

  await scenario('two more are damaged and the good count drops by those two only', 6, 5, '', { a: 6, b: 4, good: 10, product: 10, damaged: 5 }, [0, 0], ['damage_out'])
  await scenario('one more damaged and two more missing: the missing two are the only loss', 5, 4, '', { a: 5, b: 4, good: 9, product: 9, damaged: 4 }, [2, 4], ['damage_out', 'remove'])
  await scenario('two damaged are thrown away: loss at their own cost, good stock untouched', 8, 1, 'dispose', { a: 8, b: 4, good: 12, product: 12, damaged: 1 }, [2, 4], ['write_off'])
  await scenario('all damaged go back to stock, each to its own date', 10, 0, 'restore', { a: 10, b: 5, good: 15, product: 15, damaged: 0 }, [0, 0], ['in', 'in'])
  await scenario('one goes back and the count is lower than that', 7, 2, 'restore', { a: 7, b: 4, good: 11, product: 11, damaged: 2 }, [2, 4], ['in', 'remove'])
  await scenario('more found than recorded: the date goes up and the damaged go up', 12, 6, '', { a: 12, b: 4, good: 16, product: 16, damaged: 6 }, [0, 0], ['damage_out', 'adjustment'])

  await world.run(async () => {
    // Stock of the date moved after the line was made: the Set is refused, and a piece kept apart by the same save stays exactly one step.
    const line = await setLine(6, 5)
    ok(await world.send('POST', '/api/inventory/adjust', { productId: PRODUCT, type: 'remove', quantity: 1, reason: 'Sold elsewhere', stock_reason: savedReason, branchId: branch, batchId: lotA, client_request_id: 'someone-else-0001' }))
    const results = await send(requestsOf(line))
    assert.deepEqual(results.map((r) => r.ok), [true, false])
    assert.equal(results[1].code, 'stock_conflict')
    assert.deepEqual(tables(), { a: 5, b: 4, good: 9, product: 9, damaged: 5 }, 'nothing was set over the newer figure')
  })
  console.log('PASS a Set whose date moved is refused; nothing is set over the newer figure')

  await world.run(async () => {
    // Somebody else threw the damaged pieces away first: the step is refused, and the Set that went with it is not made.
    const line = await setLine(6, 1, 'dispose')
    ok(await world.send('POST', '/api/inventory/tagged-lots/dispose', { productId: PRODUCT, branchId: branch, quantity: 3, conditionTag: 'damaged', reason: 'Binned', client_request_id: 'someone-else-bins-1' }))
    const before = tables()
    const results = await send(requestsOf(line))
    assert.deepEqual(results.map((r) => r.ok), [false, false], JSON.stringify(results))
    assert.equal(results[1].error, results[0].error, 'the item says why its step was refused')
    assert.deepEqual(tables(), before, 'no Set without its step')
  })
  console.log('PASS a refused damaged step takes its Set with it')

  await world.run(async () => {
    // A step's saved id carries what it starts from: the same line asked again after the figures moved is a new step.
    const line = await setLine(6, 5)
    const idsOf = (over) => requestsOf({ ...line, ...over }).slice(0, -1).map((request) => request.body.client_request_id)
    assert.deepEqual(idsOf({}), idsOf({}), 'sent again, it repeats nothing')
    const later = { held: { ...line.held, steps: line.held.steps.map((step) => ({ ...step, after: step.after + step.quantity })) }, expectedLotQuantity: line.expectedLotQuantity - 2 }
    assert.notDeepEqual(idsOf(later), idsOf({}))
  })
  console.log('PASS a step sent again repeats nothing; asked anew it is new')

  await world.run(async () => {
    const line = await setLine(8, 1, 'dispose')
    const results = await send(requestsOf(line), 'looker')
    assert.ok(results.every((r) => r.ok === false), JSON.stringify(results))
    assert.deepEqual(tables(), START)
  })
  console.log('PASS an account without the Adjust stock right changes neither figure')

  /** A count of the product waiting for approval (the counts queue live): two pieces short on the first date. */
  const waitingCount = (queue = ['ic_simple', 'ic_fix_stock']) => {
    const by = world.row("SELECT id FROM users WHERE username='admin'").id
    world.raw.prepare(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at)
      VALUES('wait-1',NULL,?,?,'','closed',0,'{}','2026-12-20T01:00:00.000Z','2026-12-20T01:00:00.000Z','2026-12-20T01:00:00.000Z')`).run(branch, by)
    world.raw.prepare(`INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at)
      VALUES('wait-1',?,?,'{}',12,'{}','issue',10,'Correction: Count differs from stock',1,?,'2026-12-20T01:00:00.000Z')`).run(PRODUCT, branch, by)
    for (const [batchId, counted, seen] of [[lotA, 6, 8], [lotB, 4, 4]]) world.raw.prepare(`INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at)
      VALUES('wait-1',?,?,?,'lot',?,?,'screen','2026-12-20T01:00:00.000Z')`).run(PRODUCT, branch, batchId, seen, counted)
    world.raw.prepare(`INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at,baselines_json)
      VALUES('wait-1',NULL,?,'pending',1,?,'2026-12-20T01:00:00.000Z',?)`).run(branch, by, JSON.stringify({ [PRODUCT]: 12 }))
    world.setSwitches(queue)
  }
  const movements = () => world.row('SELECT COUNT(*) AS n FROM inventory_movements').n
  const HELD = 'inventory_check_count_pending'

  // The count was made before anything moved: no step of the item is saved, whichever way it takes the pieces.
  for (const [name, target, damaged, away] of [['more damaged', 6, 5, ''], ['damaged thrown away', 8, 1, 'dispose'], ['damaged put back', 10, 0, 'restore']]) {
    await world.run(async () => {
      waitingCount()
      const requests = requestsOf(await setLine(target, damaged, away))
      assert.ok(requests.length > 1, `${name}: the item has a step before its Set`)
      const before = [tables(), movements()]
      const results = await send(requests)
      assert.deepEqual(results.map((r) => r.code), requests.map(() => HELD), `${name}: ${JSON.stringify(results)}`)
      assert.deepEqual([tables(), movements()], before, `${name}: nothing moved`)
    })
  }
  console.log('PASS a Set item with a count waiting is refused whole: no damaged step is saved first')

  await world.run(async () => {
    waitingCount()
    // Damaged pieces thrown away on their own are no step of a Set, and no part of the counted figure.
    ok(await world.send('POST', '/api/inventory/tagged-lots/dispose', { productId: PRODUCT, branchId: branch, quantity: 1, conditionTag: 'damaged', reason: 'Binned', client_request_id: 'binned-alone-0001' }))
  })
  console.log('PASS damaged pieces thrown away on their own are not held')

  await world.run(async () => {
    world.setSwitches(['ic_simple', 'ic_fix_stock'])
    const requests = requestsOf(await setLine(7, 2, 'restore'))
    saved(await send(requests))
    const after = [tables(), movements()]
    waitingCount()
    saved(await send(requests))
    assert.deepEqual([tables(), movements()], after, 'an answer that was lost is still given')
  })
  console.log('PASS a save made before the count answers again while the count waits')

  // The planner's own refusals: what the page says before anything is sent.
  const lots = await heldLots()
  const ask = (text, away, lotQuantity = 8, lotId = lotA) => page.planHeld({ lots, edits: { damaged: { text, away } }, lotId, lotQuantity }).problem
  assert.deepEqual(ask('', ''), { code: 'number', tag: 'damaged' })
  assert.deepEqual(ask('2.5', ''), { code: 'number', tag: 'damaged' })
  assert.deepEqual(ask('1', ''), { code: 'choose', tag: 'damaged' })
  assert.deepEqual(ask('12', '', 8), { code: 'too_many', tag: 'damaged', max: 8 })
  assert.deepEqual(ask('4', '', 8, null), { code: 'too_many', tag: 'damaged', max: 0 })
  assert.equal(ask('3', ''), null)
  assert.deepEqual(page.planHeld({ lots, edits: {}, lotId: lotA, lotQuantity: 8 }).steps, [])
  console.log('PASS the page refuses a figure that is not whole, a fall with no choice, and more than the date holds')
  world.dispose()
}
main().catch((error) => { console.error(error); process.exit(1) })
