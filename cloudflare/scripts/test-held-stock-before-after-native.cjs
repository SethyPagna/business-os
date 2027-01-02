'use strict'
// Stock Changes: every row's "before -> after" is what the shelf held then, also when damaged goods moved (they are held apart and never touch the shelf).
// The expected figures never come from the movements: branch_stock is noted around every action of the real routes, and every row must read those figures
// from the moment it is written and after every later action. Whole Worker, full schema. Controls plant the old rule and too narrow or too wide ones.
// Run: node scripts/test-held-stock-before-after-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const { createDamagedLineShop, CREAM, SHOP, STORE, assert } = require('./harness/damaged-line-shop.cjs')

const LOT = 1051
const healthSql = (name) => fs.readFileSync(path.join(__dirname, '..', '..', 'ops', 'queries', `${name}.sql`), 'utf8')
const BALANCE = healthSql('health-movement-balance')
const BALANCE_ROWS = healthSql('health-movement-balance-rows')

/** One product's history with the stock noted beside it. */
function notebook(shop) {
  const { world } = shop
  const noted = new Map()
  const wrong = new Set()
  const examples = []
  const photo = () => {
    const branch = Object.fromEntries([SHOP, STORE].map((id) => [id, shop.stock(CREAM, id)]))
    const total = branch[SHOP] + branch[STORE]
    assert.equal(Number(world.row('SELECT stock_quantity AS n FROM products WHERE id=?', CREAM).n), total, 'the product total is the sum of its branches')
    return { branch, total }
  }
  const see = (id, item, where) => {
    const want = noted.get(id)
    const got = [item.before_qty, item.after_qty, item.branch_before_qty, item.branch_after_qty]
    if (JSON.stringify(got) === JSON.stringify(want.figures)) return
    if (!wrong.has(id)) examples.push(`${want.at}: ${want.type} reads ${got.slice(0, 2).join(' -> ')} (branch ${got.slice(2).join(' -> ')}), the shelf had ${want.figures.slice(0, 2).join(' -> ')} (branch ${want.figures.slice(2).join(' -> ')}) [${where}]`)
    wrong.add(id)
  }
  const list = async (query = '') => shop.ok(await shop.call('GET', `/api/products/stock-ledger?productId=${CREAM}&branchIds=${SHOP},${STORE}&pageSize=100${query}`), 'ledger').items
  const readList = async (where, query) => {
    const items = await list(query)
    assert.equal(items.length, noted.size, `${where}: every row is listed`)
    for (const item of items) see(Number(item.id), item, where)
    return items
  }
  // The opening stock the two health queries work out: no correct action moves it.
  const implied = () => {
    const pairs = world.rows(BALANCE_ROWS).filter((row) => row.product_id === CREAM).map((row) => [row.branch_id, row.implied_opening])
    const all = world.row(BALANCE)
    return JSON.stringify([pairs, all.product_checksum, all.pair_checksum])
  }
  const opening = implied()
  const book = {
    noted, wrong, examples, list,
    /** `moves`: what each row did to the shelf, where the photographs alone cannot tell (several rows, one branch). */
    async step(at, act, { moves, types } = {}) {
      world.clockMs += 60_000
      const mark = shop.movementMark(), before = photo()
      const answer = await act()
      if (answer && answer.status !== undefined) shop.ok(answer, at)
      const after = photo()
      const rows = world.rows('SELECT id,branch_id,movement_type FROM inventory_movements WHERE id>? AND product_id=? ORDER BY id', mark, CREAM)
      if (types) assert.deepEqual(rows.map((row) => row.movement_type), types, `${at}: the rows it wrote`)
      assert.ok(rows.length, `${at}: it wrote a row`)
      const change = (branch) => after.branch[branch] - before.branch[branch]
      const still = change(SHOP) === 0 && change(STORE) === 0
      const onePerBranch = new Set(rows.map((row) => row.branch_id)).size === rows.length
      assert.ok(moves || still || onePerBranch, `${at}: the test must say what each row did`)
      const transfer = rows.every((row) => row.movement_type.startsWith('transfer_'))
      const now = { total: before.total, ...before.branch }
      rows.forEach((row, index) => {
        const moved = moves ? moves[index] : still ? 0 : change(row.branch_id)
        const was = { ...now }
        now[row.branch_id] += moved; now.total += moved
        // The two rows of a transfer are one event: neither changes the total.
        noted.set(Number(row.id), { at, type: row.movement_type, figures: [...(transfer ? [before.total, after.total] : [was.total, now.total]), was[row.branch_id], now[row.branch_id]] })
      })
      assert.deepEqual([now[SHOP], now[STORE], now.total], [after.branch[SHOP], after.branch[STORE], after.total], `${at}: the noted rows add up to the photograph`)
      await readList(`after "${at}"`)
      if (implied() !== opening) book.healthMoved.push(at)
      return answer?.json
    },
    healthMoved: [],
    async everyReader() {
      for (const id of noted.keys()) for (const url of ['/api/products/stock-ledger', '/api/inventory/movements']) see(id, shop.ok(await shop.call('GET', `${url}/${id}/balance`), url), url)
      world.setSwitches(['ledger_keyset']); world.fresh()
      await readList('cursor page')
    },
  }
  return book
}

const roads = {}
const sale = (shop, quantity = 2, torn = false) => shop.saleOf([{ product: CREAM, quantity, torn }])
const lineOf = (shop) => shop.saleItems(1).find((row) => row.product_id === CREAM)
const tagged = (shop, action, tag, quantity = 1) => shop.call('POST', `/api/inventory/tagged-lots/${action}`, { productId: CREAM, branchId: SHOP, quantity, conditionTag: tag, reason: 'looked at it again', client_request_id: shop.key(action) })
const receipt = { batchId: LOT, unitCostUsd: 9.8755, supplierName: 'Supplier One', paymentStatus: 'paid' }
const add = (shop) => shop.adjust({ productId: CREAM, branchId: SHOP, type: 'add', quantity: 5, ...receipt })
const giveBack = (shop, action, extra = {}) => shop.returnItems(1, [{ item: lineOf(shop).id, quantity: 1, action }], extra.disposition ? { items: [{ sale_item_id: lineOf(shop).id, product_id: CREAM, quantity: 1, stock_action: action, branch_id: SHOP, condition_tag: 'broken', damaged_disposition: extra.disposition }] } : {})
const start = async (shop, book) => { await book.step('add 5', () => add(shop)); await book.step('sell 2', () => sale(shop)) }
const undoLast = (shop) => shop.step(shop.lastHistory().id, 'undo')
const redoLast = (shop) => shop.step(shop.lastHistory().id, 'redo')

roads['damaged return, kept'] = async (shop, book) => {
  await start(shop, book)
  const { id } = await book.step('return 1 damaged', () => giveBack(shop, 'damaged'), { types: ['damage_in'] })
  const row = (await book.list()).find((item) => item.movement_type === 'damage_in')
  assert.deepEqual([row.signed_quantity, row.ledger_bucket], [1, 'in'], 'the row still says what it is about')
  await book.step('cancel the return', () => shop.returnStatus(id, 'completed', 'cancelled'), { types: ['damage_reversal'] })
  await book.step('undo the cancel', () => undoLast(shop), { types: ['damage_in'] })
  await book.step('redo the cancel', () => redoLast(shop), { types: ['damage_reversal'] })
}
roads['damaged return, edited'] = async (shop, book) => {
  const { world } = shop
  await start(shop, book)
  const { id } = await book.step('return 1 damaged', () => giveBack(shop, 'damaged'))
  // Only a return with the old money figures can be edited.
  world.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0 WHERE id=1')
  world.exec(`UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0 WHERE id=${id}`)
  const edit = (quantity, action) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Exact walk',
    items: [{ sale_item_id: lineOf(shop).id, product_id: CREAM, product_name: 'Night Cream', quantity, stock_action: action, branch_id: SHOP }] })
  await book.step('edit to 2 damaged', () => edit(2, 'damaged'), { types: ['damage_reversal', 'damage_in'] })
  await book.step('edit to 1 on the shelf', () => edit(1, 'restock'), { types: ['damage_reversal', 'return'], moves: [0, 1] })
}
roads['damaged return, thrown away at once'] = async (shop, book) => {
  await start(shop, book)
  const { id } = await book.step('return 1, thrown away', () => giveBack(shop, 'damaged', { disposition: 'remove' }), { types: ['damage_in', 'write_off'] })
  await book.step('cancel the return', () => shop.returnStatus(id, 'completed', 'cancelled'), { types: ['damage_in', 'damage_reversal'] })
  await book.step('undo the cancel', () => undoLast(shop), { types: ['damage_in', 'write_off'] })
  await book.step('redo the cancel', () => redoLast(shop), { types: ['damage_in', 'damage_reversal'] })
}
roads['sale of a damaged unit'] = async (shop, book) => {
  shop.tear()
  await book.step('add 5', () => add(shop))
  await book.step('sell 2 damaged', () => sale(shop, 2, true), { types: ['damage_out'] })
  await book.step('one less', () => shop.amend(1, { kind: 'line_quantity_decreased', sale_item_id: lineOf(shop).id, quantity: 1 }), { types: ['damage_in'] })
  await book.step('one more', () => shop.amend(1, { kind: 'line_quantity_increased', sale_item_id: lineOf(shop).id, quantity: 1 }), { types: ['damage_out'] })
  await book.step('cancel the sale', () => shop.cancel(1), { types: ['damage_in'] })
  await book.step('bring it back', () => shop.bringBack(1), { types: ['damage_out'] })
  await book.step('cancel in a group', () => shop.groupStatus([1], 'cancelled'), { types: ['damage_in'] })
  await book.step('undo the group', () => undoLast(shop), { types: ['damage_out'] })
  await book.step('redo the group', () => redoLast(shop), { types: ['damage_in'] })
}
roads['return of a unit sold as damaged'] = async (shop, book) => {
  shop.tear()
  await book.step('add 5', () => add(shop))
  await book.step('sell 2 damaged', () => sale(shop, 2, true))
  const { id } = await book.step('return 1', () => giveBack(shop, 'restock'), { types: ['damage_in'] })
  await book.step('cancel the return', () => shop.returnStatus(id, 'completed', 'cancelled'), { types: ['damage_reversal'] })
  await book.step('undo the cancel', () => undoLast(shop), { types: ['damage_in'] })
}
roads['damaged return, then Remove entirely'] = async (shop, book) => {
  await start(shop, book)
  await book.step('return 1 damaged', () => giveBack(shop, 'damaged'))
  await book.step('remove entirely', () => tagged(shop, 'dispose', 'damaged'), { types: ['write_off'] })
}
roads['damaged return, then Restore to sellable'] = async (shop, book) => {
  await start(shop, book)
  await book.step('return 1 damaged', () => giveBack(shop, 'damaged'))
  await book.step('restore', () => tagged(shop, 'restore', 'damaged'), { types: ['in'] })
}
roads['taken off the shelf as damaged'] = async (shop, book) => {
  await start(shop, book)
  await book.step('remove 3, keep as damaged', () => shop.adjust({ productId: CREAM, branchId: SHOP, type: 'remove', quantity: 3, batchId: LOT, conditionTag: 'broken' }), { types: ['damage_out'] })
  await book.step('remove 1 entirely', () => tagged(shop, 'dispose', 'broken'), { types: ['write_off'] })
  await book.step('restore 1', () => tagged(shop, 'restore', 'broken'), { types: ['in'] })
  await book.step('add 2 as opened', () => shop.adjust({ productId: CREAM, branchId: SHOP, type: 'add', quantity: 2, ...receipt, conditionTag: 'opened' }), { types: ['add', 'damage_out'], moves: [2, -2] })
  const lot = shop.lot(LOT, SHOP)
  await book.step('set down by 2 as expired', () => shop.adjust({ productId: CREAM, branchId: SHOP, type: 'set', setScope: 'lot', batchId: LOT, quantity: lot - 2, expectedLotQuantity: lot, expectedBranchQuantity: shop.stock(CREAM, SHOP), conditionTag: 'expired' }), { types: ['damage_out'] })
  await book.step('undo the set', () => undoLast(shop), { types: ['adjustment'] })
  await book.step('redo the set', () => redoLast(shop), { types: ['damage_out'] })
}
roads['ordinary sale, return, count, transfer'] = async (shop, book) => {
  const { world } = shop
  world.setSwitches(['ic_simple', 'ic_fix_stock', 'ic_wired']); world.fresh()
  await start(shop, book)
  const { id } = await book.step('return 1 to the shelf', () => giveBack(shop, 'restock'), { types: ['return'] })
  await book.step('cancel the return', () => shop.returnStatus(id, 'completed', 'cancelled'), { types: ['return_reversal'] })
  await book.step('transfer 3', () => shop.transfer({ product: CREAM, from: SHOP, to: STORE, quantity: 3, batch: LOT }), { types: ['transfer_out', 'transfer_in'] })
  await book.step('count one less', async () => {
    const seen = shop.stock(CREAM, SHOP)
    const count = shop.ok(await shop.count(SHOP, [{ productId: CREAM, countedQuantity: seen - 1, seenQuantity: seen, note: 'Exact walk' }]), 'count')
    return shop.approveCount(count.item.id, [CREAM])
  })
  await book.step('cancel the sale', () => shop.cancel(1), { types: ['return'] })
  // Shelf stock thrown away: the two kinds of rows an older release and a merge leave (no reference; the operation of a product removal).
  for (const reference of ['NULL', "'product_remove:op-1:1'"]) await book.step(`write off 1 from the shelf (${reference})`, () => world.stockWrite(() => world.exec(`
    UPDATE branch_batch_stock SET quantity=quantity-1 WHERE batch_id=${LOT} AND branch_id=${SHOP}; UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=${CREAM} AND branch_id=${SHOP};
    UPDATE products SET stock_quantity=stock_quantity-1 WHERE id=${CREAM};
    INSERT INTO inventory_movements(product_id,branch_id,branch_name,movement_type,quantity,reference_id,created_at) VALUES(${CREAM},${SHOP},'Shop','write_off',1,${reference},datetime('now'))`)))
}

async function walk(options) {
  const shop = await createDamagedLineShop({ wholeClock: true, ...options })
  const found = {}
  try {
    for (const [name, road] of Object.entries(roads)) await shop.world.run(async () => {
      const book = notebook(shop)
      let error
      try { await road(shop, book); await book.everyReader() } catch (caught) { error = caught.message }
      found[name] = { rows: book.noted.size, wrong: book.wrong.size, example: book.examples[0], healthMoved: book.healthMoved.length, error }
    })
  } finally { shop.world.dispose() }
  return found
}

const SHELF = 'function movementShelfQuantitySql(movement) {'
const wholeRule = [[SHELF, `${SHELF} return movementSignedQuantitySql(movement);`]]
const controls = {
  'the old rule (every row by its signed quantity)': [wholeRule, ['damaged return, kept', 'damaged return, edited', 'damaged return, thrown away at once', 'sale of a damaged unit', 'return of a unit sold as damaged', 'damaged return, then Remove entirely', 'damaged return, then Restore to sellable', 'taken off the shelf as damaged']],
  'without damage_in and damage_reversal': [[["movement_type IN ('damage_in', 'damage_reversal')", "movement_type IN ('none')"]], ['damaged return, kept']],
  'without the damaged unit sold': [[["movement_type = 'damage_out' AND COALESCE(${movement}.quantity, 0) < 0", "movement_type = 'none'"]],['sale of a damaged unit']],
  'without the damaged goods thrown away': [[["movement_type = 'write_off' AND ${movement}.reference_id <> ''", "movement_type = 'none' AND ${movement}.reference_id <> ''"]], ['damaged return, then Remove entirely', 'damaged return, thrown away at once']],
  'too wide: every damage_out': [[["movement_type = 'damage_out' AND COALESCE(${movement}.quantity, 0) < 0", "movement_type = 'damage_out' AND 1"]], ['taken off the shelf as damaged']],
  'too wide: every write_off': [[["movement_type = 'write_off' AND ${movement}.reference_id <> '' AND", "movement_type = 'write_off' OR 0 AND"]], ['ordinary sale, return, count, transfer']],
}

;(async () => {
  const found = await walk()
  let failed = false
  for (const [name, { rows, wrong, example, healthMoved, error }] of Object.entries(found)) {
    const red = wrong > 0 || healthMoved || error
    if (red) failed = true
    console.log(`${red ? 'FAIL' : 'PASS'} ${name}: ${wrong} of ${rows} rows wrong${healthMoved ? `; the health queries moved after ${healthMoved} steps` : ''}${example ? `\n     ${example}` : ''}${error ? `\n     STOPPED: ${error}` : ''}`)
  }
  const sum = (key) => Object.values(found).reduce((total, road) => total + road[key], 0)
  console.log(`${sum('wrong')} of ${sum('rows')} rows wrong`)
  if (failed) throw new Error('a row does not read what the shelf held')
  for (const [name, [bundle, caught]] of Object.entries(controls)) {
    const planted = await walk({ sourceEdits: { bundle } })
    for (const [road, { error }] of Object.entries(planted)) assert.equal(error, undefined, `control "${name}", ${road}`)
    const red = Object.keys(planted).filter((road) => planted[road].wrong > 0)
    for (const road of caught) assert.ok(red.includes(road), `control "${name}" must be caught by "${road}", it was caught by: ${red.join(', ') || 'nothing'}`)
    console.log(`PASS control ${name}: ${Object.values(planted).reduce((total, road) => total + road.wrong, 0)} rows wrong, caught by ${red.length} roads`)
  }
})().catch((error) => { console.error(error.stack || error); process.exitCode = 1 })
