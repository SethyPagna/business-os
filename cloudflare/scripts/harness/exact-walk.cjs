'use strict'
// Random walks over the shop of harness/exact-shop.cjs. A walk is a list of steps { kind, seed }; each step picks what it does from its own seed and the shop as it finds
// it, so any step can be left out and the rest still make sense. That is what lets a failing walk be shortened to the fewest steps that still fail.
//
// After every step the whole shop is recounted from the raw rows (`recount`) and compared with a second set of books kept here by the meaning of each action (`books`):
// a sale of three takes three from the branch, a cancel brings back what is still out, an undo gives the exact start.
const { SHOP, STORE, TWINS, CUSTOMERS, COURIER } = require('./exact-shop.cjs')
const { importQueue, addFiles } = require('./exact-files.cjs')

function random(seed) {
  let a = seed >>> 0
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 }
  next.int = (low, high) => low + Math.floor(next() * (high - low + 1))
  next.pick = (list) => list[Math.floor(next() * list.length)]
  next.chance = (p) => next() < p
  return next
}
class WalkFailure extends Error { constructor(rule, message) { super(`${rule}: ${message}`); this.rule = rule } }
const fail = (rule, message) => { throw new WalkFailure(rule, message) }

const units4 = (value) => Math.round(Number(value) * 1e4)
const cents = (value) => Math.round(Number(value) * 100)
const halfUpCents = (u4) => Math.floor((u4 + 50) / 100)
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6

// What nets stock down, written here on purpose instead of read from the app. A damaged return goes to the damaged shelf (damaged_stock_lots), never to sellable stock.
const OUT = new Set(['remove', 'sale', 'supplier_return', 'return_reversal', 'transfer_out', 'row_move_out', 'move_out', 'write_off', 'damage_out', 'replacement_out', 'out'])
/** What one movement does: [good units, damaged units]. A tagged removal lays good units on the damaged shelf; the same word with a sale behind it is a damaged unit sold. */
function effect({ type, quantity, reference }) {
  const n = Math.abs(quantity)
  if (type === 'damage_out') return reference == null ? [-n, n] : [0, -n]
  if (type === 'damage_in') return [0, n]
  if (type === 'damage_reversal') return [0, -n]
  return [OUT.has(type) ? -n : n, 0]
}

// ---------------------------------------------------------------- photographs
const PLACE = '(SELECT COUNT(*) FROM sale_items x WHERE x.sale_id=i.sale_id AND x.id<=i.id)'
const PHOTO = {
  products: 'SELECT id,stock_quantity,cost_price_usd,selling_price_usd,is_active FROM products ORDER BY id',
  branch_stock: 'SELECT product_id,branch_id,quantity FROM branch_stock WHERE quantity<>0 ORDER BY 1,2',
  lots: 'SELECT batch_id,branch_id,quantity FROM branch_batch_stock WHERE quantity<>0 ORDER BY 1,2',
  batches: `SELECT id,variant_product_id,received_at,is_active,unit_cost_usd,supplier_name,payment_status,received_quantity,received_cost_usd FROM product_batches
    WHERE is_active=1 OR EXISTS(SELECT 1 FROM branch_batch_stock b WHERE b.batch_id=product_batches.id AND b.quantity<>0) ORDER BY id`,
  damaged: 'SELECT product_id,branch_id,batch_id,quantity_remaining FROM damaged_stock_lots WHERE quantity_remaining<>0 ORDER BY id',
  sales: `SELECT id,sale_status,return_state,delivery_pending,subtotal_usd,discount_usd,tax_usd,total_usd,total_khr,calculated_total_usd,rounding_adjustment_usd,amount_paid_usd,amount_paid_khr,change_usd,change_khr,change_is_actual,
    payment_method,payment_details,is_delivery,delivery_fee_usd,delivery_fee_paid_by,delivery_actual_cost_usd,customer_id,membership_points_redeemed,membership_discount_usd,COALESCE(notes,'') AS notes FROM sales ORDER BY id`,
  // A line is named by its sale and its place in it: a redo writes the line again and gives it a new row number.
  sale_items: `SELECT sale_id,${PLACE} AS place,product_id,quantity,applied_price_usd,total_usd,total_khr,manual_discount_usd,returned_quantity,batch_id,damaged_lot_id FROM sale_items i ORDER BY 1,2`,
  taken: `SELECT i.sale_id,${PLACE} AS place,a.batch_id,a.branch_id,SUM(a.quantity-a.released_quantity) AS held FROM sale_item_batch_allocations a JOIN sale_items i ON i.id=a.sale_item_id GROUP BY 1,2,3,4 HAVING held<>0 ORDER BY 1,2,3,4`,
  returns: 'SELECT id,sale_id,status,total_refund_usd,total_refund_khr,owed_reduction_usd,refund_currency,replacement_sale_id FROM returns ORDER BY id',
  return_items: 'SELECT id,return_id,product_id,quantity,total_usd,stock_action FROM return_items ORDER BY id',
  points: 'SELECT id,customer_id,points,voided_at IS NOT NULL AS voided FROM loyalty_point_adjustments ORDER BY id',
  fees: 'SELECT id,fee_type,amount_usd,amount_khr,sale_id FROM fees ORDER BY id',
}
const APPENDED = { movements: 'SELECT COUNT(*) AS n FROM inventory_movements', history: "SELECT COUNT(*) AS n FROM action_history", sales: 'SELECT COUNT(*) AS n FROM sales', returns: 'SELECT COUNT(*) AS n FROM returns', amendments: 'SELECT COUNT(*) AS n FROM sale_amendments' }
function photograph(world, withCounts = false) {
  const photo = {}
  for (const [name, sql] of Object.entries(PHOTO)) photo[name] = JSON.stringify(world.rows(sql))
  if (withCounts) for (const [name, sql] of Object.entries(APPENDED)) photo[`count of ${name}`] = String(world.row(sql).n)
  return photo
}
function difference(before, after) {
  const out = []
  for (const name of Object.keys(before)) {
    if (before[name] === after[name]) continue
    if (name.startsWith('count')) { out.push(`${name}: ${before[name]} -> ${after[name]}`); continue }
    const a = JSON.parse(before[name]).map((r) => JSON.stringify(r)), b = JSON.parse(after[name]).map((r) => JSON.stringify(r))
    out.push(`${name}: was ${a.filter((r) => !b.includes(r)).slice(0, 3).join(' ') || '(nothing)'} now ${b.filter((r) => !a.includes(r)).slice(0, 3).join(' ') || '(nothing)'}`)
  }
  return out.join(' | ')
}

// ---------------------------------------------------------------- the books kept by meaning
// Damaged goods are a second shelf of the shop: a unit sold from it goes back to it, and never among the good ones.
const TORN = 'torn'
const torn = (shop, product) => Number(shop.world.row('SELECT COALESCE(SUM(quantity_remaining),0) AS n FROM damaged_stock_lots WHERE product_id=?', product).n)
const shelf = (line) => (line.damaged_lot_id ? TORN : SHOP)
function newBooks(shop) {
  const stock = new Map()
  for (const p of shop.goods) { for (const b of [SHOP, STORE]) stock.set(`${p.id}:${b}`, shop.stock(p.id, b)); stock.set(`${p.id}:${TORN}`, torn(shop, p.id)) }
  return { stock, seedStock: new Map(stock), drawer: { usd: 0, khr: 0 }, cash: new Map(), notes: new Map(), undo: [], redo: [] }
}
/** What a product is, field by field; an empty text, no value and 0 are the same here. */
function details(shop) {
  const fields = ['name', 'sku', 'barcode', 'category', 'brand', 'unit', 'supplier', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr', 'cost_price_usd', 'cost_price_khr', 'low_stock_threshold', 'discount_enabled', 'discount_percent', 'discount_amount_usd', 'stock_quantity', 'is_active']
  return new Map(shop.world.rows('SELECT * FROM products').flatMap((row) => fields.map((field) => [`product ${row.id} ${field}`, String(row[field] || '')])))
}
/** The note box that travels with a status change: usually left empty, sometimes typed in. Only a typed note may replace the note a sale has. */
function noteBox(shop, r) {
  if (!shop.allows('note')) return { sent: {}, keep() {} }
  const typed = r.chance(0.35) ? `Note ${r.int(1, 9999)}` : null
  return { sent: { notes: typed ?? r.pick(['', '  ']) }, keep(books, id) { if (typed) books.notes.set(id, typed) } }
}
const move = (books, product, branch, units) => { const key = `${product}:${branch}`; books.stock.set(key, (books.stock.get(key) ?? 0) + units) }

/** Units of each line still out with the customer: sold, less what active returns brought back. */
function stillOut(shop, saleId) {
  return shop.world.rows(`SELECT si.id,si.product_id,si.quantity,si.damaged_lot_id,COALESCE((SELECT SUM(ri.quantity) FROM return_items ri JOIN returns r ON r.id=ri.return_id
    WHERE ri.sale_item_id=si.id AND COALESCE(r.status,'completed')<>'cancelled'),0) AS back FROM sale_items si WHERE si.sale_id=?`, saleId)
}

// ---------------------------------------------------------------- recount from the raw rows
async function recount(shop, books, { drawer = false, revenue = false } = {}) {
  const { world } = shop
  for (const [table, column] of [['branch_stock', 'quantity'], ['branch_batch_stock', 'quantity'], ['products', 'stock_quantity'], ['damaged_stock_lots', 'quantity_remaining']]) {
    const bad = world.rows(`SELECT * FROM ${table} WHERE ${column}<0 LIMIT 1`)[0]
    if (bad) fail('nothing negative', `${table} ${JSON.stringify(bad)}`)
  }
  const permit = world.row("SELECT COUNT(*) AS n FROM system_flags WHERE key='stock_transaction_permit'").n
  if (permit) fail('stock permit released', 'a stock permit was left behind')
  for (const row of world.rows('SELECT p.id,p.stock_quantity AS total,COALESCE((SELECT SUM(quantity) FROM branch_stock WHERE product_id=p.id),0) AS branches FROM products p')) {
    if (!near(row.total, row.branches)) fail('product equals its branches', `product ${row.id}: ${row.total} against ${row.branches}`)
  }
  const dated = new Map(world.rows(`SELECT pb.variant_product_id||':'||bbs.branch_id AS k,SUM(bbs.quantity) AS n FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id GROUP BY k`).map((r) => [r.k, r.n]))
  const signed = new Map()
  // The rows of an undone merge stay behind, and a redone one writes them a second time under the same number.
  const standing = new Set(world.rows("SELECT json_extract(undo_payload,'$.operation_id') AS id FROM action_history WHERE status<>'redoable' AND json_extract(undo_payload,'$.applier')='product.merge'").map((row) => row.id))
  const written = new Set()
  for (const row of world.rows('SELECT product_id,branch_id,movement_type AS type,quantity,reference_id AS reference,reason FROM inventory_movements ORDER BY id')) {
    // A merge hands the movements over and writes the units once more; its removal carries its sign in the figure.
    const merge = row.type === 'adjustment' ? /\[merge:([^\]]+)\]/.exec(row.reason ?? '') : null
    if (merge && (row.quantity > 0 || !standing.has(merge[1]) || written.has(`${merge[1]}:${row.branch_id}`))) continue
    if (merge) written.add(`${merge[1]}:${row.branch_id}`)
    const [good, damaged] = row.type === 'adjustment' && row.quantity < 0 ? [row.quantity, 0] : effect(row)
    for (const [key, units] of [[`${row.product_id}:${row.branch_id}`, good], [`${row.product_id}:${TORN}`, damaged]]) if (units) signed.set(key, (signed.get(key) ?? 0) + units)
  }
  for (const [key, expected] of books.stock) {
    const [product, branch] = key.split(':').map(Number)
    if (key.endsWith(TORN)) { if (!near(torn(shop, product), expected)) fail('damaged shelf is what the actions mean', `product ${product}: ${torn(shop, product)}, the actions add up to ${expected}`); continue }
    const live = shop.stock(product, branch)
    if (!near(live, expected)) fail('stock is what the actions mean', `product ${product} branch ${branch}: ${live}, the actions add up to ${expected}`)
    if (!near(live, dated.get(key) ?? 0)) fail('branch equals its received dates', `product ${product} branch ${branch}: ${live} against ${dated.get(key) ?? 0} on received dates`)
  }
  // A merge gives a product's movements to the one that is kept, so twins are added up together.
  const root = (key) => { const [product, branch] = key.split(':'); return `${TWINS.find((p) => p.id === Number(product))?.of ?? product}:${branch}` }
  const live = new Map(), explained = new Map()
  const add = (map, key, units) => map.set(root(key), (map.get(root(key)) ?? 0) + units)
  for (const [key, units] of books.stock) { add(live, key, units); add(explained, key, books.seedStock.get(key) + (signed.get(key) ?? 0)) }
  for (const [key, units] of live) if (!near(units, explained.get(key))) fail('every change has a movement', `product ${key.replace(':', ' branch ')}: ${units}, start and movements give ${explained.get(key)}`)
  recountMoney(shop, books)
  for (const [id, note] of books.notes) if (String(shop.saleRow(id).notes ?? '') !== note) fail('a sale keeps its note', `sale ${id}: "${shop.saleRow(id).notes ?? ''}", the last typed note is "${note}"`)
  if (drawer) await recountDrawer(shop, books)
  if (drawer && shop.points) await recountPoints(shop)
  if (revenue) await recountRevenue(shop)
}

function recountMoney(shop) {
  const { world } = shop
  const lines = new Map()
  for (const item of world.rows('SELECT * FROM sale_items ORDER BY id')) { if (!lines.has(item.sale_id)) lines.set(item.sale_id, []); lines.get(item.sale_id).push(item) }
  const held = new Map(world.rows('SELECT sale_item_id AS i,SUM(quantity-released_quantity) AS n FROM sale_item_batch_allocations GROUP BY i').map((r) => [r.i, r.n]))
  const back = new Map(world.rows("SELECT ri.sale_item_id AS i,SUM(ri.quantity) AS n FROM return_items ri JOIN returns r ON r.id=ri.return_id WHERE COALESCE(r.status,'completed')<>'cancelled' GROUP BY i").map((r) => [r.i, r.n]))
  const refunds = new Map(world.rows("SELECT sale_id AS s,SUM(ROUND(total_refund_usd*10000)) AS n,SUM(ROUND(owed_reduction_usd*10000)) AS lowered FROM returns WHERE COALESCE(status,'completed')<>'cancelled' GROUP BY s").map((r) => [r.s, r]))
  for (const sale of world.rows('SELECT * FROM sales ORDER BY id')) {
    const items = lines.get(sale.id) ?? []
    const at = `sale ${sale.id} (${sale.sale_status})`
    if (!items.length) fail('a sale has its lines', `${at} has none`)
    const subtotal = items.reduce((sum, item) => sum + units4(item.total_usd), 0)
    if (subtotal !== units4(sale.subtotal_usd)) fail('subtotal is the sum of its lines', `${at}: ${sale.subtotal_usd} against ${subtotal / 1e4}`)
    const fee = sale.is_delivery && sale.delivery_fee_paid_by !== 'store' ? units4(sale.delivery_fee_usd) : 0
    const exact = subtotal - units4(sale.discount_usd) - units4(sale.membership_discount_usd) + units4(sale.tax_usd) + fee
    if (cents(sale.total_usd) !== halfUpCents(exact)) fail('total is lines, discount, tax and delivery', `${at}: ${sale.total_usd} against ${exact / 1e4}`)
    // A sale written by the stock sheet keeps no exact total beside the rounded one.
    const bySheet = sale.calculated_total_usd === null && String(sale.receipt_number).startsWith('IMP-')
    if (!bySheet && units4(sale.calculated_total_usd) !== exact) fail('calculated total', `${at}: ${sale.calculated_total_usd} against ${exact / 1e4}`)
    if (!bySheet && units4(sale.total_usd) - units4(sale.calculated_total_usd) !== units4(sale.rounding_adjustment_usd)) fail('rounding is the difference', `${at}: ${sale.total_usd} ${sale.calculated_total_usd} ${sale.rounding_adjustment_usd}`)
    if (!(bySheet && !shop.allows('sheet')) && !near(sale.total_khr, Number(sale.total_usd) * Number(sale.exchange_rate))) fail('riel total follows the rate', `${at}: ${sale.total_khr} for ${sale.total_usd} at ${sale.exchange_rate}`)
    for (const item of items) {
      const gone = back.get(item.id) ?? 0
      if (gone > item.quantity + 1e-9) fail('no more back than sold', `${at} line ${item.id}: ${gone} of ${item.quantity}`)
      if (!(units4(item.total_usd) >= 0)) fail('no negative line', `${at} line ${item.id}: ${item.total_usd}`)
      if (item.damaged_lot_id) continue
      const holds = held.get(item.id) ?? 0
      const expected = sale.sale_status === 'cancelled' ? 0 : item.quantity
      if (sale.sale_status !== 'cancelled' && holds > expected + 1e-9) fail('a line holds what it sold', `${at} line ${item.id}: received dates give ${holds}, sold ${expected}`)
      if (sale.sale_status === 'cancelled' && holds > gone + 1e-9 && holds > 1e-9) fail('a cancelled line holds nothing', `${at} line ${item.id}: still ${holds}`)
      if (sale.sale_status !== 'cancelled' && holds + gone < expected - 1e-9) fail('a line holds what it sold', `${at} line ${item.id}: received dates give ${holds}, ${gone} came back, sold ${expected}`)
    }
    let details = []
    try { details = JSON.parse(sale.payment_details || '[]') || [] } catch { fail('payment rows are readable', at) }
    if (details.length) {
      const usd = details.reduce((sum, row) => sum + cents(row.amount_usd || 0), 0), khr = details.reduce((sum, row) => sum + Number(row.amount_khr || 0), 0)
      if (usd !== cents(sale.amount_paid_usd) || !near(khr, sale.amount_paid_khr)) fail('paid is the sum of its payments', `${at}: ${sale.amount_paid_usd}/${sale.amount_paid_khr} against ${usd / 100}/${khr}`)
    }
    if (Number(sale.change_usd) < 0 || Number(sale.change_khr) < 0) fail('no negative change', `${at}: ${sale.change_usd}/${sale.change_khr}`)
    const refund = refunds.get(sale.id)
    if (refund && refund.n > units4(sale.total_usd) + 50) fail('refunds stay within the sale', `${at}: ${refund.n / 1e4} of ${sale.total_usd}`)
    const all = items.every((item) => near(back.get(item.id) ?? 0, item.quantity))
    if (refund && all && Math.abs(refund.n - (units4(sale.total_usd) - fee)) > 50) fail('everything back is everything refunded', `${at}: refunded ${refund.n / 1e4}, the goods cost ${(units4(sale.total_usd) - fee) / 1e4}`)
    const state = sale.return_state ?? null
    const some = items.some((item) => (back.get(item.id) ?? 0) > 0)
    const expectedState = !some ? null : all ? 'full' : 'partial'
    if (sale.sale_status !== 'cancelled' && state !== expectedState) fail('the return tag tells the truth', `${at}: ${state}, the returns say ${expectedState}`)
  }
}

/** Revenue as the shop defines it: goods sold less discounts and refunds; tax and delivery apart; a cancelled sale counts for nothing. Not Paid sales count. */
async function recountRevenue(shop) {
  const { world } = shop
  let exact = 0, count = 0
  for (const sale of world.rows("SELECT * FROM sales WHERE sale_status<>'cancelled'")) { count += 1; exact += units4(sale.total_usd) - units4(sale.tax_usd) - (sale.is_delivery && sale.delivery_fee_paid_by !== 'store' ? units4(sale.delivery_fee_usd) : 0) }
  for (const row of world.rows("SELECT * FROM returns WHERE COALESCE(status,'completed')<>'cancelled'")) {
    const sale = shop.saleRow(row.sale_id)
    if (sale.sale_status === 'cancelled') continue
    // A refund gives the tax of its goods back too; tax was never revenue, so only the goods part comes off.
    const goods = units4(sale.subtotal_usd) - units4(sale.discount_usd) - units4(sale.membership_discount_usd), tax = units4(sale.tax_usd)
    exact -= tax ? (units4(row.total_refund_usd) * goods) / (goods + tax) : units4(row.total_refund_usd)
  }
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
  const range = `startDate=${today}&endDate=${today}`
  const answers = new Map()
  const get = async (url) => { if (!answers.has(url)) { const answer = await world.send('GET', url); if (answer.status !== 200) fail('the server answers', `${url} ${answer.status} ${answer.text.slice(0, 200)}`); answers.set(url, answer.json) } return answers.get(url) }
  const total = (rows, field = 'revenue_usd') => rows.reduce((sum, row) => sum + Number(row[field] || 0), 0)
  const grouped = (by) => async () => { const answer = await get(`/api/reports/grouped?by=${by}&${range}`); return total(answer.rows ?? answer.items ?? answer.groups) }
  const roads = {
    'Sales list': async () => (await get('/api/sales/stats')).revenue_usd,
    'Sales strip': async () => (await get(`/api/sales/stats-strip?${range}`)).totals.revenue_usd,
    'Sales by day': async () => total((await get(`/api/sales/daily-report?${range}`)).days),
    'One day': async () => (await get(`/api/sales/day-report?date=${today}`)).totals.revenue_usd,
    'One day, its sales': async () => total((await get(`/api/sales/day-report?date=${today}`)).sales),
    Dashboard: async () => (await get(`/api/analytics?${range}`)).totals.revenue_usd,
    'Dashboard first screen': async () => (await get(`/api/dashboard/startup?${range}`)).analytics.totals.revenue_usd,
    'Dashboard by period': async () => total((await get(`/api/analytics?${range}`)).periodData),
    'Dashboard by payment': async () => total((await get(`/api/analytics?${range}`)).byPayment),
    'Dashboard by branch': async () => total((await get(`/api/analytics?${range}`)).byBranch),
    'Dashboard by hour': async () => total((await get(`/api/analytics?${range}`)).hourlyDist),
    Reports: async () => (await get(`/api/reports/overview?${range}`)).sales.totals.revenue_usd,
    'Reports by period': async () => total((await get(`/api/reports/periods?${range}`)).rows),
    'Sales export': async () => (await get(`/api/sales/export?${range}`)).summary.net_revenue_usd,
    ...Object.fromEntries(['customer', 'cashier', 'payment_method', 'hour', 'weekday', 'branch'].map((by) => [`Reports by ${by}`, grouped(by)])),
  }
  for (const [name, read] of Object.entries(roads)) {
    const shown = await read()
    // Each sale and refund is stored to four decimals and each row of a page rounds its own sum once.
    if (!(Math.abs(units4(shown) - exact) <= 100 + 2 * count)) fail('revenue is one figure everywhere', `${name} shows ${shown}, the records give ${exact / 1e4}`)
  }
}

/** Points as a member would count them: one for each dollar paid, less those of goods brought back, less those spent, for sales that stand. */
function memberPoints(shop, customer) {
  let points = 0, plain = true
  for (const sale of shop.world.rows('SELECT * FROM sales WHERE customer_id=?', customer)) {
    const back = shop.world.row("SELECT COALESCE(SUM(total_refund_usd),0) AS n FROM returns WHERE sale_id=? AND COALESCE(status,'completed')<>'cancelled'", sale.id).n
    if (sale.sale_status !== 'completed' && back) plain = false
    if (sale.sale_status === 'cancelled') continue
    points -= Number(sale.membership_points_redeemed || 0)
    if (sale.sale_status === 'completed') points += Number(sale.total_usd) - Number(back)
  }
  return { points, plain }
}
async function recountPoints(shop) {
  const answer = await shop.world.send('GET', '/api/customers/points-summary?limit=50')
  if (answer.status !== 200) fail('the server answers', `points ${answer.status} ${answer.text.slice(0, 200)}`)
  for (const row of answer.json) {
    const { points, plain } = memberPoints(shop, row.id)
    if ((plain || shop.allows('points')) && Math.abs(row.points_balance - Math.max(0, points)) > 0.011) fail('points are what the sales earned', `customer ${row.id}: ${row.points_balance}, the sales give ${points.toFixed(2)}`)
  }
}

/** The box as a person would count it: opening money, cash taken less change on every sale that stands, cash refunds that stand. */
async function recountDrawer(shop, books) {
  const { world } = shop
  if (!books.shift) return
  const { from, float } = books.segment // what was there when this part of the shift began belongs to the part before
  let usd = cents(float.usd), khr = float.khr, plain = true
  for (const sale of world.rows("SELECT * FROM sales WHERE sale_status<>'cancelled' AND id>?", from.sales)) {
    const details = JSON.parse(sale.payment_details || '[]') || []
    for (const row of details) if (row.method === 'Cash') { usd += cents(row.amount_usd || 0); khr += Number(row.amount_khr || 0) }
    if (Number(sale.change_is_actual) === 1) { usd -= cents(sale.change_usd); khr -= Number(sale.change_khr) }
    if (sale.delivery_actual_cost_usd > 0) usd -= cents(sale.delivery_actual_cost_usd)
  }
  // A cancelled sale hands back what it cost, less what its refunds had already paid out. Change given in the other currency was given and stays given; what is handed back comes
  // out of the last money first, riel in whole notes of 100.
  for (const sale of world.rows("SELECT * FROM sales WHERE sale_status='cancelled' AND id>?", from.sales)) {
    const paidBack = world.rows("SELECT * FROM returns WHERE sale_id=? AND COALESCE(status,'completed')<>'cancelled'", sale.id).reduce((sum, row) => sum + units4(row.total_refund_usd) - units4(row.owed_reduction_usd), 0)
    const cash = (JSON.parse(sale.payment_details || '[]') || []).filter((row) => row.method === 'Cash'), changed = Number(sale.change_is_actual) === 1
    const inKhr = cash.reduce((sum, row) => sum + Number(row.amount_khr || 0), 0), outKhr = changed ? Number(sale.change_khr) : 0
    let boxUsd = cash.reduce((sum, row) => sum + cents(row.amount_usd || 0), 0) - (changed ? cents(sale.change_usd) : 0), boxKhr = inKhr - outKhr
    if (paidBack <= 0 && !(changed && (outKhr > 0 || (sale.change_usd > 0 && inKhr > 0)))) continue
    let due = Math.max(0, boxUsd / 100 + inKhr / sale.exchange_rate - outKhr / (sale.change_exchange_rate || sale.exchange_rate) - Math.max(0, paidBack) / 1e4)
    for (const riel of cash[0] && !cash[0].amount_usd ? [false, true] : [true, false]) {
      if (riel) { const notes = Math.floor((due * sale.exchange_rate) / 100 + 1e-6) * 100, given = Math.min(Math.max(0, boxKhr), notes); boxKhr -= given; due = given < notes ? due - given / sale.exchange_rate : given ? 0 : due }
      else { const given = Math.min(Math.max(0, boxUsd), due * 100); boxUsd -= given; due -= given / 100 }
    }
    if (boxUsd || boxKhr) { plain = false; usd += halfUpCents(Math.round(boxUsd * 100)); khr += boxKhr }
  }
  for (const row of world.rows("SELECT * FROM returns WHERE COALESCE(status,'completed')<>'cancelled' AND id>?", from.returns)) {
    const cash = units4(row.total_refund_usd) - units4(row.owed_reduction_usd)
    if (row.refund_currency === 'KHR') khr -= row.total_refund_usd > 0 ? Math.floor((row.total_refund_khr * cash) / units4(row.total_refund_usd) / 100 + 1e-9) * 100 : 0
    else usd -= halfUpCents(cash)
  }
  for (const row of world.rows('SELECT * FROM fees WHERE id>?', from.fees)) { usd -= cents(row.amount_usd); khr -= Number(row.amount_khr) }
  if (!plain && !shop.allows('drawer')) return
  world.clockMs = 5000
  const answer = await world.send('GET', `/api/shifts/${books.shift}/history`)
  for (const part of books.ended ?? []) {
    const now = (await world.send('GET', `/api/shifts/${part.id}/history`)).json?.shift?.reconciliation?.expected
    if (JSON.stringify(now) !== part.expected) fail('an ended shift keeps its figures', `shift ${part.id}: ${part.expected} became ${JSON.stringify(now)}`)
  }
  world.clockMs = 0
  const drawer = answer.json?.shift?.reconciliation
  if (!drawer) fail('the shift shows its drawer', `${answer.status} ${answer.text.slice(0, 200)}`)
  if (Math.abs(cents(drawer.expected.usd) - usd) > 1 || Math.abs(drawer.expected.khr - khr) > 1) {
    fail('the drawer equals the shift', `the shift expects ${drawer.expected.usd} and ${drawer.expected.khr} riel, the records give ${usd / 100} and ${khr} ${JSON.stringify(drawer)}`)
  }
}

// ---------------------------------------------------------------- the steps
const someSale = (shop, r, where = '1=1') => { const rows = shop.world.rows(`SELECT * FROM sales WHERE ${where} ORDER BY id DESC LIMIT 12`); return rows.length ? r.pick(rows) : null }
const basket = (shop, r, max = 3, damaged = false) => Array.from({ length: r.int(1, max) }, () => {
  if (shop.allows('dates') && r.chance(0.6)) { const have = shop.stock(103, SHOP); if (have > 6) return { product: 103, quantity: r.int(4, Math.min(14, have)) } } // small received dates: one line draws from several
  const product = r.pick(shop.goods)
  if (damaged && r.chance(0.2)) { const held = shop.world.rows('SELECT * FROM damaged_stock_lots WHERE quantity_remaining>0 AND branch_id=1'); if (held.length) { const lot = r.pick(held); return { product: lot.product_id, quantity: r.int(1, lot.quantity_remaining), damaged: lot.id } } }
  const have = shop.stock(product.id, SHOP)
  const item = { product: product.id, quantity: r.chance(0.04) ? have + r.int(1, 3) : r.int(1, Math.max(1, Math.min(9, have))) }
  if (r.chance(0.35)) { const lots = shop.lots(product.id, SHOP); if (lots.length) { const lot = r.pick(lots); item.batch = lot.batch; item.quantity = Math.min(item.quantity, lot.quantity) } }
  if (product.wholesale && r.chance(0.5)) item.wholesale = true
  else if (r.chance(0.12)) item.price = r.pick([0.99, 2.25, 3.333, 7, 11.11])
  if (r.chance(0.15)) item.discount = r.chance(0.5) ? { type: 'percent', value: r.pick([5, 10, 12.5, 33]) } : { type: 'fixed', value: r.pick([0.1, 0.25, 0.33]) }
  return item
})
/** Money for `totalUsd`, the way it reaches a till: exact, too much with change, riel, both, by bank. */
function tender(shop, r, totalUsd) {
  const total = cents(totalUsd)
  const way = r.pick(['exact', 'over', 'over', 'riel', 'both', 'bank', 'split'])
  if (total <= 0) return { payment: [], change: {} }
  if (way === 'exact') return { payment: [{ method: 'Cash', amount_usd: total / 100 }], change: {} }
  if (way === 'bank') return { payment: [{ method: 'ABA', amount_usd: total / 100 }], change: {} }
  if (way === 'split' && total > 1) { const part = r.int(1, total - 1); return { payment: [{ method: 'ABA', amount_usd: part / 100 }, { method: 'Cash', amount_usd: (total - part) / 100 }], change: {} } }
  if (way === 'riel') return { payment: [{ method: 'Cash', amount_khr: Math.ceil((total * shop.rate) / 100 / 100) * 100 }], change: {} }
  if (way === 'both' && total > 100) { const dollars = Math.floor(total / 100); return { payment: [{ method: 'Cash', amount_usd: dollars, amount_khr: Math.ceil(((total - dollars * 100) * shop.rate) / 100 / 100) * 100 }], change: {} } }
  const note = [500, 1000, 2000, 5000, 10000, 20000].find((n) => n >= total) ?? Math.ceil(total / 10000) * 10000
  const surplus = note - total
  if (!surplus) return { payment: [{ method: 'Cash', amount_usd: note / 100 }], change: {} }
  const rielChange = r.chance(0.4)
  return { payment: [{ method: 'Cash', amount_usd: note / 100 }], change: { change_is_actual: true, ...(rielChange ? { change_usd: Math.floor(surplus / 100), change_khr: Math.round(((surplus % 100) * shop.rate) / 100 / 100) * 100 } : { change_usd: surplus / 100, change_khr: 0 }) } }
}
/** What this basket costs, from the server's own refusal of an unquoted sale (nothing is saved by asking). */
async function priced(shop, items, extra) {
  const probe = await shop.world.send('POST', '/api/sales', shop.saleRequest({ items, extra, key: 'price-check' }), { as: shop.as })
  const quotes = probe.json?.pricing_quotes
  if (!quotes) return null
  const exact = quotes.reduce((sum, quote) => sum + units4(quote.total_usd), 0) - units4(extra.discount_usd || 0) - units4(extra.membership_discount_usd || 0) + units4(extra.tax_usd || 0) + (extra.is_delivery && extra.delivery_fee_paid_by !== 'store' ? units4(extra.delivery_fee_usd || 0) : 0)
  return halfUpCents(exact) / 100
}
const done = (answer) => answer.status >= 200 && answer.status < 300
const takeBack = (books, shop, saleId, sign) => { for (const line of stillOut(shop, saleId)) move(books, line.product_id, shelf(line), sign * (line.quantity - line.back)) }

const STEPS = {
  async sell(shop, books, r) {
    const items = basket(shop, r, 3, shop.torn)
    const extra = {}
    if (r.chance(0.15)) extra.discount_usd = r.pick([0.05, 0.1, 0.5])
    if (r.chance(0.2)) Object.assign(extra, { is_delivery: true, delivery_contact_id: COURIER.id, delivery_fee_usd: r.pick([1, 1.5, 2.25]), delivery_fee_paid_by: r.chance(0.3) ? 'store' : 'customer', ...(r.chance(0.5) ? { delivery_actual_cost_usd: r.pick([1, 1.25]) } : {}) })
    const customer = r.chance(0.4) ? r.pick(CUSTOMERS).id : undefined
    if (shop.points && customer && r.chance(0.5)) {
      const units = Math.min(r.int(1, 4), Math.floor(memberPoints(shop, customer).points / 10)), goods = units > 0 ? await priced(shop, items, {}) : 0
      if (units > 0 && goods > units + 1) Object.assign(extra, { membership_points_redeemed: units * 10, membership_discount_usd: units })
    }
    if (shop.tax) { const goods = await priced(shop, items, {}); if (goods !== null) extra.tax_usd = Math.round((goods - (extra.discount_usd ?? 0) - (extra.membership_discount_usd ?? 0)) * 10) / 100 }
    const total = await priced(shop, items, extra)
    if (total === null) return shop.sell({ items, extra })
    const later = r.chance(0.25)
    const money = later ? { payment: [], change: {} } : tender(shop, r, total)
    const answer = await shop.sell({ items, status: later ? 'awaiting_payment' : 'completed', payment: money.payment, customer, extra: { ...extra, ...money.change }, as: r.chance(0.5) ? 'clerk' : 'admin' })
    if (done(answer)) for (const item of items) move(books, item.product, item.damaged ? TORN : SHOP, -item.quantity)
    return answer
  },
  async pay(shop, books, r) {
    const sale = someSale(shop, r, "sale_status='awaiting_payment'"); if (!sale) return null
    const lowered = shop.world.row("SELECT COALESCE(SUM(owed_reduction_usd),0) AS n FROM returns WHERE sale_id=? AND COALESCE(status,'completed')<>'cancelled'", sale.id).n
    const owes = Math.max(0, (cents(sale.total_usd) - cents(lowered)) / 100)
    const money = tender(shop, r, owes)
    return shop.settle(sale.id, money.payment, { ...money.change, ...(shop.allows('note') ? { notes: '' } : {}) })
  },
  async cancel(shop, books, r) {
    const sale = someSale(shop, r, "sale_status<>'cancelled'"); if (!sale) return null
    const plan = books.stock; const copy = new Map(plan)
    takeBack({ stock: copy }, shop, sale.id, 1)
    const extra = { ...(r.chance(0.3) ? { cancel_reason: 'other', cancel_note: 'walk' } : {}), ...(r.chance(0.2) ? { cancel_fee_usd: 1.5, cancel_fee_note: 'walk' } : {}) }, note = noteBox(shop, r)
    const answer = await shop.cancel(sale.id, { ...extra, ...note.sent })
    if (done(answer) && shop.saleRow(sale.id).sale_status === 'cancelled') { books.stock = copy; note.keep(books, sale.id) }
    return answer
  },
  async bringBack(shop, books, r) {
    const sale = someSale(shop, r, "sale_status='cancelled'"); if (!sale) return null
    const copy = new Map(books.stock)
    takeBack({ stock: copy }, shop, sale.id, -1)
    const note = noteBox(shop, r)
    const answer = await shop.bringBack(sale.id, note.sent)
    if (done(answer) && shop.saleRow(sale.id).sale_status !== 'cancelled') { books.stock = copy; note.keep(books, sale.id) }
    return answer
  },
  async addItems(shop, books, r) {
    const sale = someSale(shop, r, "sale_status<>'cancelled'"); if (!sale) return null
    const items = basket(shop, r, 2)
    const answer = await shop.addItems(sale.id, items)
    if (done(answer)) for (const item of items) move(books, item.product, SHOP, -item.quantity)
    return answer
  },
  async edit(shop, books, r) {
    const sale = someSale(shop, r, "sale_status<>'cancelled'"); if (!sale) return null
    const items = shop.saleItems(sale.id).filter((row) => shop.allows('torn') || !row.damaged_lot_id); if (!items.length) return null
    const item = r.pick(items); const place = shelf(item)
    const kind = r.pick(['up', 'down', 'price', 'both', 'discount', 'remove', 'replace', 'delivery', 'fee'])
    if (kind === 'up') { const n = r.int(1, 4); const a = await shop.amend(sale.id, { kind: 'line_quantity_increased', sale_item_id: item.id, quantity: n }); if (done(a)) move(books, item.product_id, place, -n); return a }
    if (kind === 'down') { const n = r.int(1, Math.max(1, item.quantity)); const a = await shop.amend(sale.id, { kind: 'line_quantity_decreased', sale_item_id: item.id, quantity: n }); if (done(a)) move(books, item.product_id, place, n); return a }
    if (kind === 'price') return shop.amend(sale.id, { kind: 'line_updated', sale_item_id: item.id, selling_price_input_usd: r.pick([0.99, 1.5, 2.755, 4.2, 13]) })
    if (kind === 'both') { const n = r.int(1, 9); const a = await shop.amend(sale.id, { kind: 'line_updated', sale_item_id: item.id, quantity: n, selling_price_input_usd: r.pick([1.11, 2.5, 6.66]) }); if (done(a)) move(books, item.product_id, place, item.quantity - n); return a }
    if (kind === 'discount') return shop.amend(sale.id, { kind: 'line_updated', sale_item_id: item.id, manual_discount_type: r.pick(['percent', 'fixed']), manual_discount_value: r.pick([0.1, 5, 10]) })
    if (kind === 'remove') { const a = await shop.amend(sale.id, { kind: 'line_removed', sale_item_id: item.id }); if (done(a)) move(books, item.product_id, place, item.quantity); return a }
    if (kind === 'replace') { const next = basket(shop, r, 1)[0]; delete next.batch; const a = await shop.replaceLine(sale.id, item.id, next); if (done(a)) { move(books, item.product_id, place, item.quantity); move(books, next.product, SHOP, -next.quantity) } return a }
    if (kind === 'delivery') return shop.amend(sale.id, { kind: 'delivery_added', delivery_contact_id: COURIER.id, delivery_fee_usd: r.pick([1, 1.5]), delivery_actual_cost_usd: r.pick([null, 1]) })
    return shop.amend(sale.id, { kind: 'delivery_fee_changed', delivery_fee_usd: r.pick([0.75, 2, 3]), ...(r.chance(0.4) ? { delivery_fee_paid_by: r.pick(['customer', 'store']) } : {}) })
  },
  async returnPart(shop, books, r) {
    const sale = someSale(shop, r, "sale_status<>'cancelled'"); if (!sale) return null
    const open = stillOut(shop, sale.id).filter((line) => line.quantity - line.back > 0); if (!open.length) return null
    const lines = open.filter(() => r.chance(0.7)).concat([]).slice(0, 4); if (!lines.length) lines.push(open[0])
    const chosen = lines.map((line) => ({ item: line.id, product: line.product_id, quantity: r.chance(0.4) ? line.quantity - line.back : r.int(1, line.quantity - line.back), place: shelf(line), action: line.damaged_lot_id && !shop.allows('torn') ? r.pick(['damaged', 'none']) : r.pick(['restock', 'restock', 'restock', 'damaged', 'none']) }))
    const answer = await shop.returnItems(sale.id, chosen, r.chance(0.3) ? { refund_currency: 'KHR' } : {})
    if (done(answer)) for (const line of chosen) if (line.action !== 'none') move(books, line.product, line.action === 'damaged' ? TORN : line.place, line.quantity)
    return answer
  },
  async exchange(shop, books, r) {
    const sale = someSale(shop, r, "sale_status<>'cancelled'"); if (!sale) return null
    const open = stillOut(shop, sale.id).filter((line) => line.quantity - line.back > 0 && (shop.allows('torn') || !line.damaged_lot_id)); if (!open.length) return null
    const line = r.pick(open); const quantity = r.int(1, line.quantity - line.back)
    const next = r.pick(shop.goods); const units = r.int(1, 4)
    const answer = await shop.returnItems(sale.id, [{ item: line.id, quantity, action: 'restock' }], { replacements: [{ product: next.id, quantity: units, ...(r.chance(0.2) ? { price: r.pick([1, 5.5]) } : {}) }] })
    if (done(answer)) { move(books, line.product_id, shelf(line), quantity); move(books, next.id, SHOP, -units) }
    return answer
  },
  async returnStatus(shop, books, r) {
    const rows = shop.world.rows('SELECT * FROM returns ORDER BY id DESC LIMIT 8'); if (!rows.length) return null
    const row = r.pick(rows); const cancelled = row.status === 'cancelled'
    const lines = shop.world.rows("SELECT ri.product_id,ri.quantity,ri.stock_action,si.damaged_lot_id FROM return_items ri LEFT JOIN sale_items si ON si.id=ri.sale_item_id WHERE ri.return_id=? AND ri.stock_action IN ('restock','damaged')", row.id)
    const replacement = row.replacement_sale_id ? { sale: row.replacement_sale_id, status: shop.saleRow(row.replacement_sale_id).sale_status, out: stillOut(shop, row.replacement_sale_id) } : null
    const answer = await shop.returnStatus(row.id, cancelled ? 'cancelled' : 'completed', cancelled ? 'completed' : 'cancelled')
    if (done(answer) && Number(answer.json?.changedCount)) {
      for (const line of lines) move(books, line.product_id, line.stock_action === 'damaged' ? TORN : shelf(line), cancelled ? line.quantity : -line.quantity)
      if (replacement) {
        const now = shop.saleRow(replacement.sale).sale_status
        if (replacement.status !== 'cancelled' && now === 'cancelled') for (const line of replacement.out) move(books, line.product_id, SHOP, line.quantity - line.back)
        if (replacement.status === 'cancelled' && now !== 'cancelled') for (const line of replacement.out) move(books, line.product_id, SHOP, -(line.quantity - line.back))
      }
    }
    return answer
  },
  async transfer(shop, books, r) {
    const product = r.pick(shop.goods); const from = r.pick([SHOP, SHOP, STORE]); const to = from === SHOP ? STORE : SHOP
    const lots = shop.lots(product.id, from); if (!lots.length) return null
    const lot = r.chance(0.5) ? r.pick(lots) : null
    const quantity = r.int(1, Math.min(12, lot ? lot.quantity : shop.stock(product.id, from)))
    const answer = await shop.transfer({ product: product.id, from, to, quantity, batch: lot?.batch, road: r.pick(['inventory', 'branches']) })
    // A product entered twice lands on its twin at the other branch, and the answer says so.
    if (done(answer)) { move(books, product.id, from, -quantity); move(books, answer.json.mergedIntoProductId ?? product.id, to, quantity) }
    return answer
  },
  async addStock(shop, books, r) {
    const product = r.pick(shop.goods); const branch = r.pick([SHOP, STORE]); const quantity = r.int(1, 12)
    const answer = await shop.adjust({ productId: product.id, branchId: branch, type: 'add', quantity, receivedDate: r.pick(['2026-10-01', '2026-11-15', '2026-12-01']), unitCostUsd: r.pick([product.cost, 1.2345]), supplierName: 'Supplier One', paymentStatus: 'paid', ...(r.chance(0.2) ? { freeQuantity: 2 } : {}) })
    if (done(answer)) move(books, product.id, branch, quantity + (shop.last.body.freeQuantity || 0))
    return answer
  },
  async removeStock(shop, books, r) {
    const product = r.pick(shop.goods); const branch = r.pick([SHOP, STORE]); const lots = shop.lots(product.id, branch); if (!lots.length) return null
    const lot = r.chance(0.6) ? r.pick(lots) : null; const quantity = r.int(1, Math.min(8, lot ? lot.quantity : shop.stock(product.id, branch)))
    const answer = await shop.adjust({ productId: product.id, branchId: branch, type: 'remove', quantity, ...(lot ? { batchId: lot.batch } : {}), ...(r.chance(0.2) ? { conditionTag: 'broken' } : {}) })
    if (done(answer)) { move(books, product.id, branch, -quantity); if (shop.last.body.conditionTag) move(books, product.id, TORN, quantity) }
    return answer
  },
  async setStock(shop, books, r) {
    const product = r.pick(shop.goods); const branch = r.pick([SHOP, STORE]); const lots = shop.lots(product.id, branch); if (!lots.length) return null
    const lot = r.pick(lots); const target = r.chance(0.15) ? 0 : r.int(0, 30); const before = lot.quantity
    const answer = await shop.setLot(product.id, branch, lot.batch, target)
    if (done(answer)) move(books, product.id, branch, target - before)
    return answer
  },
  async clearStock(shop, books, r) {
    const ids = [...new Set([r.pick(shop.goods).id, r.pick(shop.goods).id])]
    const before = ids.flatMap((id) => [SHOP, STORE].map((branch) => [id, branch, shop.stock(id, branch)]))
    const answer = await shop.clear(ids)
    if (done(answer)) for (const [id, branch, units] of before) move(books, id, branch, -units)
    return answer
  },
  async stockIn(shop, books, r) {
    const products = [...new Set([r.pick(shop.goods), r.pick(shop.goods), r.pick(shop.goods)])]
    const lines = products.map((p) => ({ product: p.id, branch: r.pick([SHOP, STORE]), quantity: r.int(1, 9), date: r.pick(['2026-09-01', '2026-10-01', '2026-12-05']), cost: r.pick([p.cost, 2.3456]) }))
    const answer = await shop.stockIn(lines)
    if (done(answer)) for (const l of lines) move(books, l.product, l.branch, l.quantity)
    return answer
  },
  async transferBulk(shop, books, r) {
    const from = r.pick([SHOP, STORE]); const to = from === SHOP ? STORE : SHOP
    const items = [...new Set([r.pick(shop.goods), r.pick(shop.goods), r.pick(shop.goods)])].filter((p) => shop.stock(p.id, from) > 0).map((p) => ({ product: p.id, quantity: r.int(1, Math.min(9, shop.stock(p.id, from))) }))
    if (!items.length) return null
    const answer = await shop.transferBulk({ from, to, items })
    const landed = new Map((answer.json?.merges ?? []).map((row) => [row.productId, row.mergedIntoProductId]))
    if (done(answer)) for (const i of items) { move(books, i.product, from, -i.quantity); move(books, landed.get(i.product) ?? i.product, to, i.quantity) }
    return answer
  },
  async bulkStatus(shop, books, r) {
    const target = r.pick(['cancelled', 'cancelled', 'completed', 'awaiting_payment'])
    const ids = shop.world.rows('SELECT id FROM sales ORDER BY id DESC LIMIT 5').map((row) => row.id).filter(() => r.chance(0.6)); if (!ids.length) return null
    const was = new Map(ids.map((id) => [id, { status: shop.saleRow(id).sale_status, out: stillOut(shop, id) }]))
    const note = noteBox(shop, r)
    const answer = await shop.bulkStatus(ids, target, note.sent)
    if (done(answer)) for (const [id, sale] of was) {
      const now = shop.saleRow(id).sale_status
      if (now !== sale.status) note.keep(books, id)
      const sign = sale.status !== 'cancelled' && now === 'cancelled' ? 1 : sale.status === 'cancelled' && now !== 'cancelled' ? -1 : 0
      for (const line of sale.out) if (sign) move(books, line.product_id, shelf(line), sign * (line.quantity - line.back))
    }
    return answer
  },
  async count(shop, books, r) {
    const branch = r.pick([SHOP, STORE]); const product = r.pick(shop.goods); const lots = shop.lots(product.id, branch); if (!lots.length) return null
    const counted = lots.map((lot) => ({ batchId: lot.batch, scope: 'lot', counted: r.chance(0.5) ? lot.quantity : r.int(0, lot.quantity + 5), seen: lot.quantity }))
    const sum = (field) => counted.reduce((n, lot) => n + lot[field], 0)
    const differs = counted.some((lot) => lot.counted !== lot.seen)
    const sent = await shop.count(branch, [{ productId: product.id, countedQuantity: sum('counted'), seenQuantity: sum('seen'), ...(shop.switches.includes('ic_lot_counts') ? { lots: counted } : {}), ...(differs ? { note: 'Exact walk' } : {}) }])
    if (!done(sent) || !differs) return sent
    // Something may be sold between the count and its approval: the approval moves the difference, never the old figure.
    if (branch === SHOP && r.chance(0.5) && shop.stock(product.id, SHOP) > 0) { const extra = await shop.sell({ items: [{ product: product.id, quantity: 1 }], status: 'awaiting_payment' }); if (done(extra)) move(books, product.id, SHOP, -1) }
    books.begins = start(shop, books) // the sale is not part of what Undo takes back
    const now = new Map(shop.lots(product.id, branch).map((lot) => [lot.batch, lot.quantity]))
    const answer = await shop.approveCount(sent.json.item.id, [product.id])
    if (done(answer) && !shop.switches.includes('ic_lot_counts')) move(books, product.id, branch, Math.max(0, [...now.values()].reduce((a, b) => a + b, 0) + sum('counted') - sum('seen')) - [...now.values()].reduce((a, b) => a + b, 0))
    else if (done(answer)) for (const lot of counted) { const have = now.get(lot.batchId) ?? 0; move(books, product.id, branch, Math.max(0, have + lot.counted - lot.seen) - have) }
    return answer
  },
  /** A product that was entered twice becomes one, with the stock of both or without the stock of the one that goes. */
  async merge(shop, books, r) {
    const pair = shop.goods.filter((p) => p.of); if (!pair.length) return null
    const twin = r.pick(pair), [keep, gone] = r.chance(0.6) ? [twin.of, twin.id] : [twin.id, twin.of], remove = r.chance(0.25)
    const answer = await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: keep, mergeId: gone, stock: remove ? 'write_off' : 'merge', ...(remove ? { stock_reason: 'Missing', reason: 'Exact walk' } : {}) })
    if (done(answer)) for (const place of [SHOP, STORE, TORN]) { if (!remove || place === TORN) move(books, keep, place, books.stock.get(`${gone}:${place}`)); books.stock.set(`${gone}:${place}`, 0) }
    return answer
  },
  /** A line of a delivery is corrected: how many came, at what cost, on which day. */
  async editDelivery(shop, books, r) {
    const { world } = shop
    const roots = world.rows("SELECT * FROM inventory_movements WHERE movement_type='add' AND COALESCE(reference_id,'') NOT LIKE '%:%' ORDER BY id DESC LIMIT 8"); if (!roots.length) return null
    const root = r.pick(roots)
    const parts = [root, ...world.rows('SELECT * FROM inventory_movements WHERE reference_id>=? AND reference_id<? ORDER BY id', `stock-in-edit:${root.id}:`, `stock-in-edit:${root.id};`)]
    const units = parts.reduce((sum, part) => sum + effect({ type: part.movement_type, quantity: part.quantity, reference: part.reference_id })[0], 0)
    const batch = parts.filter((part) => effect({ type: part.movement_type, quantity: part.quantity, reference: part.reference_id })[0] > 0).at(-1)?.batch_id ?? root.batch_id
    const quantity = r.chance(0.3) ? units : r.int(0, units + 5)
    const answer = await shop.call('POST', `/api/inventory/stock-in-lines/${root.id}/edit`, {
      client_request_id: shop.key('line-edit'), reason: 'Exact walk', quantity, expected_quantity: units, expected_batch_id: batch, expected_batch_revision: Number(world.row("SELECT revision AS n FROM stock_session_revisions WHERE entity_type='batch' AND entity_key=?", String(batch))?.n ?? 0),
      ...(r.chance(0.3) ? { unit_cost_usd: r.pick([1.1, 2.3456, 7]) } : {}), ...(r.chance(0.35) ? { received_date: r.pick(['2026-09-01', '2026-10-01', '2026-11-20']) } : {}),
    })
    if (done(answer) && !answer.json?.unchanged) move(books, root.product_id, root.branch_id, quantity - units)
    return answer
  },
  /** A file, one row per product and branch; now and then it is stopped part way and started again with Retry. */
  async file(shop, books, r) {
    const kind = r.pick(['add', 'add', 'remove', 'set', 'set', 'prices', 'new', 'direct', 'direct', 'reconcile', 'day', ...(shop.allows('rows') ? ['rows', 'rows', 'rows'] : []), ...(shop.allows('again') ? ['again', 'again', 'again'] : []), ...(shop.allows('long') ? ['long'] : [])])
    // A file finds a product by its name and barcode, so it refuses a row that fits two of them: the twins and their originals stay out of files.
    const alone = shop.goods.filter((p) => !p.of && !shop.goods.some((other) => other.of === p.id))
    const chosen = [...new Set(Array.from({ length: r.int(1, 4) }, () => r.pick(alone)))]
    const rows = chosen.map((p) => { const branch = r.pick([SHOP, SHOP, STORE]); return { product: p.id, branch, have: shop.stock(p.id, branch), cost: r.pick([p.cost, 1.2345]) } })
    const options = r.chance(0.3) ? { stopAt: r.int(1, 3), whenStopped: async () => {
      // Half a file: whatever is saved by now must hang together, and Retry must bring the rest once.
      const now = { ...books, stock: new Map([...books.stock.keys()].map((key) => { const [product, branch] = key.split(':').map(Number); return [key, key.endsWith(TORN) ? torn(shop, product) : shop.stock(product, branch)] })) }
      await recount(shop, now)
    } } : {}
    const column = (row, value) => (row.branch === SHOP ? { shop: value } : { warehouse: value })
    const expected = [] // [product, branch, units]
    // The sales of one day on a sheet are one receipt: with a line at the Warehouse, where nothing is sold, none of them is saved.
    // With the rule 'ownrow' only the line at the Warehouse is refused.
    const oneReceipt = (list) => (shop.allows('ownrow') ? list.filter(([, branch, units]) => units > 0 || branch === SHOP) : list.some(([, branch, units]) => units < 0 && branch !== SHOP) ? list.filter(([, , units]) => units > 0) : list)
    // A cell without a readable figure is no figure: that row changes nothing.
    const spoil = () => (shop.allows('cells') && r.chance(0.35) ? { cell: r.pick(['', ' ', 'abc', '-3', '1,5,0', '#N/A', '?']) } : null)
    let answer, spoiled = null
    if (kind === 'add') {
      const list = rows.flatMap((row) => Array.from({ length: r.int(1, 2) }, () => ({ ...row, quantity: r.int(1, 9) })))
      for (const row of list) if ((spoiled = spoil())) row.quantity = spoiled.cell; else expected.push([row.product, row.branch, row.quantity])
      answer = await shop.stockFile('add', list, options)
    } else if (kind === 'remove') {
      for (const row of rows) { if ((spoiled = spoil())) { row.quantity = spoiled.cell; continue } row.quantity = r.chance(0.15) ? row.have + 2 : r.int(1, Math.max(1, row.have)); if (row.quantity <= row.have) expected.push([row.product, row.branch, -row.quantity]) }
      answer = await shop.stockFile('remove', rows, options)
    } else if (kind === 'set') {
      for (const row of rows) { if ((spoiled = spoil())) { row.quantity = spoiled.cell; continue } row.quantity = r.chance(0.15) ? 0 : r.int(0, 40); expected.push([row.product, row.branch, row.quantity - row.have]) }
      answer = await shop.stockFile('set', rows, options)
    } else if (kind === 'prices') {
      const details = () => chosen.map((p) => JSON.stringify(shop.world.row('SELECT id,name,sku,barcode,category,brand,unit,supplier,low_stock_threshold FROM products WHERE id=?', p.id))).join(' ')
      const had = details()
      // A price list that names a branch but gives no stock figure is still only a price list.
      const plain = shop.allows('cells') ? r.pick([[], ['branch'], ['stock_quantity', 'branch'], ['cost_price_usd', 'stock_quantity', 'branch']]) : []
      answer = await shop.productFile(['name', 'barcode', 'selling_price_usd', ...plain], chosen.map((p) => ({ name: p.name, barcode: `8850000${p.id}`, selling_price_usd: r.pick([p.usd, 1.99, 6.25]), stock_quantity: '', branch: 'Shop' })), options)
      if (shop.allows('cells') && details() !== had) fail('a price list changes prices only', `was ${had} now ${details()}`)
    } else if (kind === 'new') {
      const tag = r.int(100000, 999999)
      const list = chosen.map((p, i) => ({ name: `New ${tag} ${i}`, sku: `N-${tag}-${i}`, barcode: `77${tag}${i}`, stock_quantity: r.int(1, 9), cost_price_usd: 1.5, selling_price_usd: 3.25, supplier: 'Supplier One', branch: 'Shop' }))
      answer = await shop.productFile(['name', 'sku', 'barcode', 'stock_quantity', 'cost_price_usd', 'selling_price_usd', 'supplier', 'branch'], list, options)
      if (done(answer)) for (const item of list) {
        const made = shop.world.rows('SELECT id FROM products WHERE name=?', item.name)
        if (made.length !== 1) fail('a file makes each product once', `${item.name}: ${made.length}`)
        for (const key of [`${made[0].id}:${SHOP}`, `${made[0].id}:${STORE}`, `${made[0].id}:${TORN}`]) { books.stock.set(key, 0); books.seedStock.set(key, 0) }
        expected.push([made[0].id, SHOP, item.stock_quantity])
      }
    } else if (kind === 'rows') {
      // A price list may name a product more than once, once per branch or by mistake. Without a stock figure it changes no stock.
      const head = ['name', 'barcode', 'selling_price_usd', ...r.pick([[], ['branch'], ['stock_quantity'], ['stock_quantity', 'branch']])]
      // Somebody without the stock right may write figures there: they are refused or left out, never applied.
      const as = r.chance(0.4) ? 'importer' : shop.as
      const list = chosen.flatMap((p) => Array.from({ length: r.int(1, 3) }, () => ({ name: p.name, barcode: `8850000${p.id}`, selling_price_usd: r.pick([p.usd, 1.99, 6.25]), stock_quantity: as === 'importer' ? r.pick(['', 0, 9]) : '', branch: r.pick(['Shop', 'Warehouse']) })))
      answer = await shop.pageFile(shop.csv(head, list), { mode: r.pick(['merge', 'fill_blank']), ...options, as })
      shop.byImporter = as === 'importer'
    } else if (kind === 'again') {
      const before = details(shop), options2 = r.pick([{}, { branchId: SHOP }, { branchId: STORE }, { groups: ['basic', 'pricing', 'discount', 'supplier'] }])
      answer = await shop.pageFile(await shop.exported(options2), { mode: r.pick(['merge', 'fill_blank']), ...options })
      if (done(answer)) { const after = details(shop); for (const [key, was] of before) if (after.get(key) !== was) fail('an exported file loaded back changes nothing', `${JSON.stringify(options2)} ${key}: ${was} became ${after.get(key)}`) }
    } else if (kind === 'long') {
      const list = Array.from({ length: r.int(601, 900) }, () => ({ ...r.pick(rows), quantity: 1 }))
      for (const row of list) expected.push([row.product, row.branch, 1])
      answer = await shop.stockFile('add', list, options)
    } else if (kind === 'direct') {
      const list = rows.map((row) => { if ((spoiled = spoil())) return { product: row.product, action: 'add', ...column(row, spoiled.cell), cost: row.cost }; const sale = row.have > 0 && r.chance(0.5); const n = r.int(1, sale ? Math.min(9, row.have) : 9); expected.push([row.product, row.branch, sale ? -n : n]); return { product: row.product, action: sale ? 'sale' : 'add', ...column(row, n), ...(sale ? {} : { cost: row.cost }) } })
      answer = await shop.stockSheet('direct', list, options); expected.splice(0, expected.length, ...oneReceipt(expected))
    } else if (kind === 'reconcile') {
      const list = rows.map((row) => { if ((spoiled = spoil())) return { product: row.product, ...column(row, spoiled.cell), cost: row.cost }; const count = r.int(0, 40); expected.push([row.product, row.branch, count - row.have]); return { product: row.product, ...column(row, count), ...(count > row.have ? { cost: row.cost } : {}) } })
      answer = await shop.stockSheet('reconcile', list, options) // a sheet of counts sells nothing: only a row on which a person wrote "sale" is a sale
    } else {
      for (const row of rows) { if ((spoiled = spoil())) { row.count = spoiled.cell; continue } row.count = r.int(0, 40); expected.push([row.product, row.branch, row.count - row.have]) }
      answer = await shop.dayCount(rows)
    }
    shop.fileKind = `${kind}${kind === 'rows' && shop.byImporter ? ' without the stock right' : ''}${answer.stopped ? ' stopped' : ''}`
    if (!done(answer)) return answer
    if (answer.job && !/^completed/.test(answer.job.status)) fail('a file ends', `${kind}: ${answer.text}`)
    // The sales of one day are one receipt; on the Free plan a receipt of several products does not fit one request, and its rows say so.
    const large = new Set(!shop.allows('free') && answer.job?.failed_rows ? shop.jobRows(answer.id, 'apply').filter((row) => row.action === 'error' && /too large for the current plan/.test(row.message ?? '')).map((row) => row.data?.productId) : [])
    for (const [product, branch, units] of expected) if (!(units < 0 && large.has(product))) move(books, product, branch, units)
    return answer
  },
  /** The shift is ended with a count and opened again. Its times are whole seconds, so each side waits for the next one. */
  async shift(shop, books, r) {
    const { world } = shop
    const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1050 - (Date.now() % 1000)))
    const read = async (id) => (await world.send('GET', `/api/shifts/${id}/history`)).json.shift
    await nextSecond()
    const open = await read(books.shift), counted = { usd: Math.max(0, open.reconciliation.expected.usd + r.pick([0, 0, 1.5, -2])), khr: Math.max(0, Math.round((open.reconciliation.expected.khr + r.pick([0, 0, 500])) / 100) * 100) }
    const ended = await shop.call('POST', '/api/shifts/close', { shift_id: books.shift, branch_id: SHOP, expected_revision: open.revision, closing_counted_usd: counted.usd, closing_counted_khr: counted.khr, client_request_id: `walk-${shop.key('shift-close')}` }, { as: 'clerk' })
    if (!done(ended)) return ended
    const closed = await read(books.shift), box = closed.reconciliation
    if (box.expected.usd !== open.reconciliation.expected.usd || box.expected.khr !== open.reconciliation.expected.khr) fail('ending a shift changes nothing in it', `${JSON.stringify(open.reconciliation.expected)} became ${JSON.stringify(box.expected)}`)
    if (cents(box.difference.usd) !== cents(counted.usd) - cents(box.expected.usd) || box.difference.khr !== counted.khr - box.expected.khr) fail('the difference is counted less expected', JSON.stringify(box))
    ;(books.ended ??= []).push({ id: books.shift, expected: JSON.stringify(box.expected) })
    await nextSecond()
    const float = { usd: counted.usd, khr: counted.khr }
    const again = await shop.call('POST', `/api/shifts/${books.shift}/reopen`, { reason: 'Exact walk', expected_revision: closed.revision, opening_float_usd: float.usd, opening_float_khr: float.khr, client_request_id: `walk-${shop.key('shift-open')}` }, { as: 'admin' })
    if (!done(again)) return again
    books.shift = again.json.shift.id
    books.segment = { float, from: newest(world) }
    return again
  },
  async expense(shop, books, r) { return shop.expense(r.chance(0.5) ? { amount_usd: r.pick([1, 2.5, 0.35]) } : { amount_khr: r.pick([1000, 4000, 12500]) }) },
  async revertMovement(shop, books, r) {
    const rows = shop.world.rows("SELECT * FROM inventory_movements WHERE movement_type IN ('add','remove') ORDER BY id DESC LIMIT 10"); if (!rows.length) return null
    const row = r.pick(rows)
    const answer = await shop.revertMovement(row.id)
    if (done(answer) && !answer.json?.replayed) move(books, row.product_id, row.branch_id, row.movement_type === 'add' ? -Math.abs(row.quantity) : Math.abs(row.quantity))
    return answer
  },
}
const newest = (world) => Object.fromEntries(['sales', 'returns', 'fees'].map((table) => [table, world.row(`SELECT COALESCE(MAX(id),0) AS n FROM ${table}`).n]))
const VIEWS = ['/api/sales?limit=20', '/api/sales/stats', '/api/dashboard', '/api/dashboard/startup', '/api/reports/overview', '/api/products/search?page=1&pageSize=20', '/api/inventory/products/search?page=1&pageSize=20', '/api/inventory/stats',
  '/api/returns', '/api/branches/summary', '/api/branches/1/stock', '/api/products/stock-ledger?page=1&pageSize=20', '/api/batches?productId=103', '/api/customers?limit=20', '/api/sales/export']
/** A page that was opened before must show the same as one that has never been opened: a kept answer may not outlive a change. */
async function lookAgain(shop) {
  const { world } = shop
  const read = async () => { const seen = {}; for (const url of VIEWS) { const answer = await world.send('GET', url); if (answer.status >= 500) fail('the server answers', `${url} ${answer.status} ${answer.text.slice(0, 200)}`); seen[url] = answer.text.replace(/"(generated_at|generatedAt|cached_at|as_of|asOf|stock_as_of|server_time|now|evaluated_at)":("[^"]*"|\d+)/g, '"$1":0') } return seen }
  world.clockMs = 5000 // an open shift counts up to the last whole second
  const kept = await read(), fresh = await world.withoutMemory(read)
  world.clockMs = 0
  for (const url of VIEWS) if (kept[url] !== fresh[url]) { let i = 0; while (kept[url][i] === fresh[url][i]) i += 1; fail('a kept answer equals a fresh one', `${url}: ...${kept[url].slice(Math.max(0, i - 80), i + 80)} against ...${fresh[url].slice(Math.max(0, i - 80), i + 80)}`) }
}
const WEIGHTS = { sell: 9, pay: 3, cancel: 4, bringBack: 3, addItems: 3, edit: 7, returnPart: 5, exchange: 2, returnStatus: 4, transfer: 4, addStock: 3, removeStock: 2, setStock: 3, clearStock: 1, stockIn: 2, transferBulk: 2, bulkStatus: 3, count: 2, expense: 1, revertMovement: 2, undo: 6, redo: 3, twice: 3, together: 3, look: 3 }
const WHEEL = Object.entries(WEIGHTS).flatMap(([kind, weight]) => Array(weight).fill(kind))
// The first steps sell, so the rest of the walk has something to work on.
const makeWalk = (seed, length, { files = false, shifts = false, late = false, merges = false } = {}) => { const r = random(seed), wheel = [...WHEEL, ...Array(files ? 24 : 0).fill('file'), ...Array(shifts ? 6 : 0).fill('shift'), ...Array(merges ? 9 : 0).fill('merge'), ...Array(late ? 14 : 0).fill('late'), ...Array(late ? 5 : 0).fill('editDelivery')]; return Array.from({ length }, (_, i) => ({ kind: i < 3 ? 'sell' : r.pick(wheel), seed: r.int(1, 2 ** 31 - 1) })) }
// Every speed-up that is only a faster way to the same answer; each walk has some of them on.
const SWITCHES = ['report_atomic', 'report_atomic_long', 'call_counting', 'expense_reads', 'ic_simple', 'ic_fix_stock', 'ic_wired', 'ic_lot_counts', 'catalog_ranked_scope', 'products_parent_seek', 'ledger_keyset', 'stock_bump_narrow', 'products_typed_order_js', 'inventory_seek', 'ledger_filter_sets']
const COUNTING = ['ic_simple', 'ic_fix_stock', 'ic_wired', 'ic_lot_counts']
/** The shop a walk runs in: rates, tax, plan and switches. */
function makeConditions(seed) {
  const r = random(seed ^ 0x5bd1e995)
  const rate = r.pick([4100, 4100, 4000, 4075])
  const some = r.pick(['all', 'none', 'some'])
  return { rate, changeRate: r.chance(0.3) ? r.pick([4000, 4050]) : rate, tax: r.chance(0.25), torn: r.chance(0.5), points: r.chance(0.4), plan: r.chance(0.25) ? 'free' : 'paid', switches: SWITCHES.filter((name) => COUNTING.includes(name) || some === 'all' || (some === 'some' && r.chance(0.5))) }
}

// ---------------------------------------------------------------- the received dates of returned units
/** Per received date: what the shop has, what each sold line drew from it and what standing returns put back on it. */
function datesPicture(shop) {
  const { world } = shop, map = (sql) => new Map(world.rows(sql).map((row) => [row.k, Number(row.n)]))
  const standing = "FROM return_item_batch_allocations a JOIN return_items ri ON ri.id=a.return_item_id JOIN returns r ON r.id=ri.return_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND r.sale_id IS NOT NULL"
  return {
    lots: map(`SELECT batch_id AS k,quantity AS n FROM branch_batch_stock WHERE branch_id=${SHOP}`),
    sold: map("SELECT sale_item_id||':'||batch_id AS k,SUM(quantity) AS n FROM sale_item_batch_allocations GROUP BY k"),
    back: map(`SELECT COALESCE(a.sale_item_id,ri.sale_item_id)||':'||a.batch_id AS k,SUM(a.quantity) AS n ${standing} GROUP BY k`),
    good: map(`SELECT a.batch_id AS k,SUM(a.quantity) AS n ${standing} AND ri.stock_action='restock' GROUP BY k`),
  }
}
/** Units that come back go to the dates they were sold from, never more to one date than it gave. */
function judgeDates(shop, kind, was, answer) {
  const now = datesPicture(shop), changed = (name) => new Map([...new Set([...was[name].keys(), ...now[name].keys()])].map((key) => [key, (now[name].get(key) ?? 0) - (was[name].get(key) ?? 0)]))
  for (const [key, units] of now.back) if (units > (now.sold.get(key) ?? 0) + 1e-9) { const [line, batch] = key.split(':'); fail('returned units go back to their received dates', `line ${line}: ${units} came back on received date ${batch}, ${now.sold.get(key) ?? 0} were sold from it`) }
  const lots = changed('lots')
  if (kind === 'returnPart') { const good = changed('good'); for (const [batch, units] of lots) if (!near(units, good.get(batch) ?? 0)) fail('returned units go back to their received dates', `received date ${batch} changed by ${units}, the return says ${good.get(batch) ?? 0}`) }
  if (kind === 'cancel') {
    const id = Number(answer.json?.id ?? 0), room = new Map()
    for (const { id: line } of shop.saleItems(id)) for (const [key, units] of was.sold) if (key.startsWith(`${line}:`)) { const batch = Number(key.split(':')[1]); room.set(batch, (room.get(batch) ?? 0) + units - (was.back.get(key) ?? 0)) }
    if (id) for (const [batch, units] of lots) if (units < -1e-9 || units > (room.get(batch) ?? 0) + 1e-9) fail('returned units go back to their received dates', `cancelling sale ${id} changed received date ${batch} by ${units}, ${room.get(batch) ?? 0} were still out from it`)
  }
}
const start = (shop, books) => ({ photo: photograph(shop.world), stock: new Map(books.stock), notes: new Map(books.notes) })

async function takeStep(shop, books, step, tally) {
  const r = random(step.seed)
  const { world } = shop
  const count = (what) => tally.set(what, (tally.get(what) ?? 0) + 1)
  const historyBefore = shop.lastHistory()?.id ?? 0

  if (step.kind === 'undo' || step.kind === 'redo') {
    // Straight after the action (nothing in between) an undo must give the exact start and a redo the exact end.
    const stack = books[step.kind]
    const entry = stack.at(-1)
    if (!entry) return
    const answer = await shop.step(entry.history, step.kind)
    if (answer.status >= 500 && (entry.kind !== 'merge' || shop.allows('merge'))) fail('the server answers', `${step.kind} ${answer.status} ${answer.text.slice(0, 300)}`)
    count(`${step.kind} ${done(answer) ? 'ok' : answer.json?.code ?? answer.status}`)
    if (!done(answer)) { const now = photograph(world, true); if (difference(entry.standing, now)) fail('a refusal changes nothing', `${step.kind} ${JSON.stringify(answer.json).slice(0, 200)} ${difference(entry.standing, now)}`); stack.length = 0; return }
    const target = step.kind === 'undo' ? entry.before : entry.after
    const now = photograph(world)
    // A transfer onto the twin leaves its new received date behind, empty.
    if (entry.kind.startsWith('transfer') && shop.goods.some((p) => p.of) && !shop.allows('merge')) now.batches = target.photo.batches
    const lost = difference(target.photo, now)
    if (lost) fail(step.kind === 'undo' ? 'undo gives the exact start' : 'redo gives the exact end', `${entry.kind} (${entry.label}): ${lost}`)
    books.stock = new Map(target.stock); books.notes = new Map(target.notes)
    stack.pop()
    const standing = photograph(world, true)
    books[step.kind === 'undo' ? 'redo' : 'undo'].push({ ...entry, standing })
    for (const list of [books.undo, books.redo]) for (const other of list) other.standing = standing
    await recount(shop, books, { drawer: true })
    return
  }

  let before = start(shop, books)
  const standing = photograph(world, true)
  if (step.kind === 'twice') {
    // The same request sent again (a lost answer, a double tap): it may answer or refuse, it may not act a second time.
    const last = books.lastDone; if (!last) return
    const answer = await world.send(last.method, last.url, last.body, { as: last.as })
    count(`twice ${done(answer) ? 'answered' : 'refused'}`)
    if (answer.status >= 500) fail('the server answers', `the same request again: ${last.method} ${last.url} ${answer.status} ${answer.text.slice(0, 300)}`)
    const changed = difference(standing, photograph(world, true))
    if (changed) fail('the same request acts once', `${last.method} ${last.url}: ${changed}`)
    return
  }
  if (step.kind === 'late') {
    // An older action is undone, or done again, after other things have happened: it moves exactly its own units, or refuses and moves nothing.
    const entry = (books.log ?? []).length ? r.pick(books.log.slice(-6)) : null
    if (!entry) return
    const direction = shop.history(entry.history).status === 'redoable' ? 'redo' : 'undo'
    const answer = await shop.step(entry.history, direction)
    if (answer.status >= 500 && (entry.kind !== 'merge' || shop.allows('merge'))) fail('the server answers', `late ${direction} ${answer.status} ${answer.text.slice(0, 300)}`)
    count(`late ${done(answer) ? 'ok' : 'refused'} ${direction} ${entry.kind}${done(answer) ? '' : ` ${answer.json?.code ?? String(answer.json?.error ?? '').slice(0, 50)}`}`)
    if (!done(answer)) { const changed = difference(standing, photograph(world, true)); if (changed) fail('a refusal changes nothing', `late ${direction} of ${entry.kind}: ${changed}`); return }
    for (const [id, was, is] of entry.notes) { const back = direction === 'undo' ? was : is; if (back === undefined) books.notes.delete(id); else books.notes.set(id, back) }
    // The units of a product that has been merged since are with the product that was kept.
    const holder = (key) => { const [product, place] = key.split(':'), twin = TWINS.find((p) => p.id === Number(product) || p.of === Number(product)); return !twin || entry.kind === 'merge' || world.row('SELECT is_active AS n FROM products WHERE id=?', Number(product)).n ? key : `${Number(product) === twin.id ? twin.of : twin.id}:${place}` }
    for (const [was, units] of entry.delta) for (const key of [holder(was)]) books.stock.set(key, (books.stock.get(key) ?? 0) + (direction === 'undo' ? -units : units))
    shop.last = { ...shop.last, late: `${direction} of ${entry.kind} (${entry.label})` }
    books.undo.length = 0; books.redo.length = 0; books.lastDone = null
    return
  }
  if (step.kind === 'look') { await lookAgain(shop); count('look'); return }
  if (step.kind === 'together') {
    // Two people at once. Whatever each is told, the books of the accepted ones must hold.
    const kinds = ['sell', 'cancel', 'returnPart', 'addItems', 'transfer', 'removeStock', 'setStock', 'pay', 'returnStatus', 'edit']
    const pair = [r.pick(kinds), r.pick(kinds)]
    await together(shop, books, pair, [r.int(1, 1e9), r.int(1, 1e9)], count)
    books.undo.length = 0; books.redo.length = 0; books.lastDone = null
    return
  }

  shop.last = null
  const dates = shop.allows('dates') ? datesPicture(shop) : null
  const answer = await STEPS[step.kind](shop, books, r)
  if (!answer) { count(`${step.kind} nothing to do`); return }
  if (answer.status >= 500) fail('the server answers', `${step.kind}: ${answer.status} ${answer.text.slice(0, 400)} for ${JSON.stringify(shop.last?.body).slice(0, 400)}`)
  if (!done(answer)) {
    if (step.kind === 'cancel' && shop.allows('merge')) fail('a sale can be cancelled', `${answer.status} ${answer.text.slice(0, 300)}`)
    count(`${step.kind} refused ${answer.json?.code ?? String(answer.json?.error ?? '').slice(0, 60)}`)
    const midway = books.begins; delete books.begins
    books.stock = (midway ?? before).stock; books.notes = (midway ?? before).notes
    const changed = midway ? difference(midway.photo, photograph(world)) : difference(standing, photograph(world, true))
    if (changed) fail('a refusal changes nothing', `${step.kind} ${JSON.stringify(answer.json).slice(0, 200)}: ${changed}`)
    return
  }
  count(`${step.kind} ok${step.kind === 'file' ? ` ${shop.fileKind}` : ''}`)
  if (dates) judgeDates(shop, step.kind, dates, answer)
  books.lastDone = { ...shop.last, as: shop.as }
  if (books.begins) { before = books.begins; delete books.begins }
  const made = shop.world.rows('SELECT id,label,reversible,status FROM action_history WHERE id>? ORDER BY id', historyBefore), history = made.at(-1)
  const nowCounted = photograph(world, true)
  books.redo.length = 0
  // An approval that landed in parts has one Undo for each part, and one of several received dates one for each date.
  const byHand = answer.parts > 1 || (step.kind === 'count' && made.length > 1) || (step.kind === 'stockIn' && !shop.allows('stockin')) || (step.kind === 'addItems' && shop.tax && !shop.allows('tax'))
  if (!byHand && history && history.reversible && history.status === 'undoable') books.undo = [{ kind: step.kind, label: history.label, history: history.id, before, after: { photo: photograph(world), stock: new Map(books.stock), notes: new Map(books.notes) }, standing: nowCounted }]
  else books.undo.length = 0
  if (!byHand && history && history.reversible) (books.log ??= []).push({ kind: step.kind, label: history.label, history: history.id, notes: [...books.notes].filter(([id, note]) => before.notes.get(id) !== note).map(([id, note]) => [id, before.notes.get(id), note]), delta: [...books.stock].map(([key, units]) => [key, units - (before.stock.get(key) ?? 0)]).filter(([, units]) => units) })
}

/** Two steps started in the same moment on one database: their reads and writes interleave at every await. */
async function together(shop, books, pair, seeds, count) {
  const { world } = shop
  const startStock = new Map(books.stock)
  const results = []
  // Each side keeps its own books from the same start; the accepted changes are then added up.
  await Promise.all(pair.map(async (kind, i) => {
    const mine = { ...books, stock: new Map(startStock) }
    const answer = await STEPS[kind](shop, mine, random(seeds[i]))
    results[i] = { kind, answer, stock: mine.stock }
  }))
  for (const { kind, answer } of results) if (answer && answer.status >= 500 && answer.status !== 503) fail('the server answers', `${pair.join(' and ')} together: ${kind} ${answer.status} ${answer.text.slice(0, 300)}`)
  for (const [key, start] of startStock) books.stock.set(key, start + results.reduce((sum, result) => sum + (result.answer && done(result.answer) ? (result.stock.get(key) ?? start) - start : 0), 0))
  count(`together ${results.map((x) => (!x.answer ? 'idle' : done(x.answer) ? 'ok' : 'refused')).sort().join('+')}`)
  void world
}

/** Runs one walk. Returns null, or the failure with the step it stopped at. */
async function runWalk(shop, steps, tally = new Map(), conditions = {}) {
  const queue = importQueue()
  return shop.world.run(async () => {
    shop.configure(conditions)
    if (conditions.merges) shop.addTwins()
    addFiles(shop, queue)
    shop.resetKeys()
    shop.as = 'admin'
    const books = newBooks(shop)
    const opened = await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' })
    books.shift = opened.json?.shift?.id
    books.segment = { float: { usd: 100, khr: 400000 }, from: newest(shop.world) }
    let index = -1
    try {
      if (!books.shift) fail('the shift opens', opened.text.slice(0, 200))
      for (const [i, step] of steps.entries()) {
        index = i
        await takeStep(shop, books, step, tally)
        await recount(shop, books, { drawer: i % 4 === 3 || i === steps.length - 1, revenue: i === steps.length - 1 })
        if (shop.world.outside.length) fail('nothing leaves the shop', shop.world.outside.join(' '))
      }
      return null
    } catch (error) {
      return { rule: error instanceof WalkFailure ? error.rule : 'the test itself', message: error instanceof WalkFailure ? error.message : error.stack, at: index, step: steps[index], last: shop.last, logs: shop.world.logs.slice(-3) }
    } finally { await conditions.atEnd?.() }
  }, { bindings: { PLAN_TIER: conditions.plan ?? 'paid', ...(conditions.files ? { IMPORT_QUEUE: queue.binding } : {}) } })
}

/** Leaves out steps while the same rule still breaks, until no single step can go. */
async function shorten(shop, steps, failure, { ms = 120000, conditions } = {}) {
  const until = Date.now() + ms
  let best = steps.slice(0, failure.at + 1), last = failure
  for (let size = Math.ceil(best.length / 2); size >= 1 && Date.now() < until; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < best.length && Date.now() < until;) {
      const candidate = [...best.slice(0, from), ...best.slice(from + size)]
      const result = candidate.length ? await runWalk(shop, candidate, new Map(), conditions) : null
      if (result && result.rule === last.rule) { best = candidate.slice(0, result.at + 1); last = result } else from += size
    }
  }
  return { steps: best, failure: last }
}

module.exports = { random, makeWalk, makeConditions, SWITCHES, runWalk, shorten, recount, newBooks, photograph, difference, STEPS, WEIGHTS, units4, cents, halfUpCents }
