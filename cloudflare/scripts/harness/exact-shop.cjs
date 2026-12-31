'use strict'
// A small shop on the exact world (harness/exact-world.cjs): what is on the shelves, what a cashier can do (every action is the request the app sends, with the same
// "review the quote and send again" answers), and the figures that must hold after any of it. Synthetic data only.
const assert = require('node:assert/strict')
const { createExactWorld } = require('./exact-world.cjs')

const SHOP = 1
const STORE = 2
// Prices are uneven on purpose: riel rounding, cents and 4-decimal line totals all come into play. `lots`: [id, branch, received date, units, unit cost].
const PRODUCTS = [
  { id: 101, name: 'Rose Serum', usd: 12.5, cost: 5.1, lots: [[1011, SHOP, '2026-08-01', 30, 5.1], [1012, SHOP, '2026-10-01', 25, 5.25], [1012, STORE, '2026-10-01', 20, 5.25]] },
  { id: 102, name: 'Mint Balm', usd: 4.75, cost: 2.05, lots: [[1021, SHOP, '2026-09-01', 40, 2.05], [1021, STORE, '2026-09-01', 15, 2.05], [1022, STORE, '2026-11-01', 15, 2.1]] },
  { id: 103, name: 'Clay Mask', usd: 3.68, cost: 1.4, lots: [[1031, SHOP, '2026-07-01', 5, 1.4], [1032, SHOP, '2026-08-15', 5, 1.45], [1033, SHOP, '2026-09-20', 30, 1.3333]] },
  { id: 104, name: 'Oat Soap', usd: 0.35, cost: 0.12, lots: [[1041, SHOP, '2026-09-01', 60, 0.12], [1041, STORE, '2026-09-01', 60, 0.12]] },
  { id: 105, name: 'Night Cream', usd: 21.99, cost: 9.8755, lots: [[1051, SHOP, '2026-09-05', 12, 9.8755], [1052, STORE, '2026-10-05', 12, 10]] },
  { id: 106, name: 'Lip Tint', usd: 1.05, wholesale: 0.95, cost: 0.4, lots: [[1061, SHOP, '2026-06-01', 80, 0.4]] },
]
const CUSTOMERS = [{ id: 701, name: 'Member One', phone: '012000111', number: 'M1-0001' }, { id: 702, name: 'Member Two', phone: '012000222', number: 'M1-0002' }]
const COURIER = { id: 711, name: 'Courier One', phone: '012000333', area: 'Phnom Penh' }
const CLERK_RIGHTS = { pos: true, sales: true, returns: true, inventory: true, products: true, branches: true, contacts: true, fees: true, dashboard: true, inventory_checks: true }

// Two products that were entered a second time: same name and barcode, other received dates, another price or cost.
const TWINS = [
  { id: 201, of: 101, name: 'Rose Serum', usd: 13, cost: 6, lots: [[2011, SHOP, '2026-08-01', 7, 6], [2011, STORE, '2026-08-01', 3, 6], [2012, SHOP, '2026-09-15', 8, 5.5], [2012, STORE, '2026-09-15', 4, 5.5]] },
  { id: 202, of: 103, name: 'Clay Mask', usd: 3.68, cost: 1.3333, lots: [[2021, SHOP, '2026-09-20', 6, 1.3333], [2022, STORE, '2026-10-20', 9, 1.5]] },
]

function seedProduct(run, p, rate) {
  const total = p.lots.reduce((sum, lot) => sum + lot[3], 0)
  run(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,wholesale_price_usd,cost_price_usd,cost_price_khr,is_active) VALUES(?,?,?,?,'Skin','pcs',?,?,?,?,?,?,1)`,
    p.id, p.name, `SKU-${p.id}`, `8850000${p.of ?? p.id}`, total, p.usd, Math.round(p.usd * rate), p.wholesale ?? 0, p.cost, Math.round(p.cost * rate))
  const branches = new Map([[SHOP, 0], [STORE, 0]])
  const seen = new Set()
  let ordinal = 0
  for (const [id, branch, received, units, unitCost] of p.lots) {
    branches.set(branch, branches.get(branch) + units)
    if (!seen.has(id)) {
      seen.add(id); ordinal += 1
      const all = p.lots.filter((lot) => lot[0] === id).reduce((sum, lot) => sum + lot[3], 0)
      run(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(?,?,?,?,?,?,?,?,?,1,?)`,
        id, p.id, `lot-${id}`, `LOT${id}`, received, all, Math.round(all * unitCost * 1e4) / 1e4, branch, unitCost, ordinal)
    }
    run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)', id, branch, units)
  }
  for (const [branch, units] of branches) run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)', p.id, branch, units)
}

async function createExactShop(options = {}) {
  const rate = options.rate ?? 4100
  const settings = {
    exchange_rate: String(rate), change_exchange_rate: String(options.changeRate ?? rate), pos_payment_methods: JSON.stringify(['Cash', 'ABA']),
    tax_enabled: options.tax ? 'true' : 'false', tax_rate: '10', loyalty_points_enabled: options.loyalty === false ? 'false' : 'true',
    shift_scope_mode: 'shop_wide', shift_admin_exempt: 'true', ...(options.settings || {}),
  }
  const world = await createExactWorld({
    checkout: options.checkout, wholeClock: options.wholeClock, sourceEdits: options.sourceEdits, bindings: options.bindings, accounts: { clerk: { permissions: CLERK_RIGHTS }, nobody: { permissions: {} }, importer: { permissions: { ...CLERK_RIGHTS, 'inventory:adjust': false } }, ...(options.accounts || {}) },
    seed(w) {
      const run = (sql, ...v) => w.raw.prepare(sql).run(...v)
      for (const [key, value] of Object.entries(settings)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
      for (const p of PRODUCTS) seedProduct(run, p, rate)
      for (const c of CUSTOMERS) run('INSERT INTO customers(id,name,phone,membership_number) VALUES(?,?,?,?)', c.id, c.name, c.phone, c.number)
      run('INSERT INTO delivery_contacts(id,name,phone,area) VALUES(?,?,?,?)', COURIER.id, COURIER.name, COURIER.phone, COURIER.area)
    },
  })
  const organization = world.row('SELECT id FROM organizations ORDER BY id LIMIT 1')
  const shop = { world, rate, settings, SHOP, STORE, PRODUCTS, CUSTOMERS, COURIER, as: 'admin', requests: 0, last: null }
  let sequence = 0
  shop.key = (tag = 'k') => `${tag}-${String(++sequence).padStart(6, '0')}`
  /** Puts the twins into the shop of this run. */
  shop.addTwins = () => { world.stockWrite(() => { for (const p of TWINS) seedProduct((sql, ...v) => world.raw.prepare(sql).run(...v), p, shop.rate) }); shop.goods = [...PRODUCTS, ...TWINS, ...TWINS] }
  /** Whether this run also walks a combination that is otherwise only walked by hand: `wide` is true for all of them, or a list of their names. */
  shop.allows = (name) => shop.wide === true || (Array.isArray(shop.wide) && shop.wide.includes(name))
  shop.resetKeys = () => { sequence = 0 }
  /** Shop settings for one run (call it inside world.run, before the first request). */
  shop.configure = ({ rate: runRate = rate, changeRate = runRate, tax = false, switches = [], torn = false, points = false, wide = false, plant } = {}) => {
    Object.assign(shop, { goods: PRODUCTS, rate: runRate, tax, switches, torn, points, wide })
    if (torn) world.stockWrite(() => { for (const [id, product, units] of [[501, 105, 5], [502, 101, 3]]) world.exec(`INSERT INTO damaged_stock_lots(id,product_id,branch_id,quantity,quantity_remaining,reason) VALUES(${id},${product},${SHOP},${units},${units},'torn')`) })
    for (const [key, value] of [['exchange_rate', runRate], ['change_exchange_rate', changeRate], ['tax_enabled', tax ? 'true' : 'false']]) world.raw.prepare('UPDATE settings SET value=? WHERE key=?').run(String(value), key)
    if (points) for (const [key, value] of [['loyalty_points_enabled', 'true'], ['customer_portal_points_per_usd', '1'], ['customer_portal_redeem_points', '10'], ['customer_portal_redeem_value_usd', '1']]) world.raw.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
    if (plant) world.exec(plant)
    world.setSwitches(switches)
    world.fresh()
  }

  /** Sets the clock of the shop to this moment in Cambodia ('2026-12-30 23:58'); it runs on from there. Needs a shop made with `wholeClock`, inside world.run. */
  shop.at = (local) => { assert.ok(options.wholeClock, 'shop.at needs { wholeClock: true }'); world.clockMs = Date.parse(`${local.replace(' ', 'T')}${local.length === 16 ? ':00' : ''}+07:00`) - Date.now() }

  // ---------------------------------------------------------------- one request, remembered for a failure report
  shop.call = async (method, url, body, options2 = {}) => {
    const answer = await world.send(method, url, body, { as: options2.as ?? shop.as, headers: options2.headers })
    shop.requests += 1
    shop.last = { method, url, body, status: answer.status, answer: answer.json ?? answer.text.slice(0, 400) }
    return answer
  }
  const amounts = (quote) => Object.fromEntries(['gross_usd', 'product_discount_usd', 'manual_discount_usd', 'total_usd', 'total_khr'].map((name) => [name, quote[name]]))
  const NO_QUOTE = { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 }
  // The screens show the server's own quote and send again: at most the line quote, the header quote and the final send.
  shop.reviewed = async (method, url, request, options2) => {
    let answer
    for (let attempt = 0; attempt < 5; attempt += 1) {
      answer = await shop.call(method, url, request, options2)
      const body = answer.json || {}
      if (answer.status !== 409) return answer
      if (body.code === 'sale_pricing_quote_conflict' && Array.isArray(body.pricing_quotes) && Array.isArray(request.items)) {
        const quotes = new Map(body.pricing_quotes.map((quote) => [quote.client_line_key, quote]))
        for (const item of request.items) if (quotes.has(item.client_line_key)) item.pricing_quote = amounts(quotes.get(item.client_line_key))
        continue
      }
      if (body.code === 'sale_pricing_quote_conflict' && Array.isArray(body.pricing_quotes)) {
        const key = shop.lineKey(request.sale_item_id)
        request.pricing_quote = amounts(body.pricing_quotes.find((quote) => quote.client_line_key === key) || body.pricing_quotes[0]); continue
      }
      if (body.code === 'sale_pricing_quote_conflict' && body.quotes && request.replacement) { request.replacement.pricing_quote = amounts(body.quotes[request.replacement.client_line_key]); continue }
      if (body.code === 'sale_header_quote_conflict') { request.expected_header_quote = body.header_quote; continue }
      return answer
    }
    return answer
  }
  shop.lineKey = (itemId) => { try { return JSON.parse(world.row('SELECT pricing_snapshot_json AS j FROM sale_items WHERE id=?', itemId).j).line_key } catch { return null } }

  // ---------------------------------------------------------------- the actions
  const owner = (as) => ({ version: 1, actor_id: world.users[as], organization_id: organization?.id ?? null, authority: 'http://localhost', runtime: 'cloudflare-workers' })
  const line = (item, index, key) => ({
    product_id: item.product, quantity: item.quantity, branch_id: item.branch ?? SHOP, ...(item.batch ? { batch_id: item.batch } : {}), ...(item.damaged ? { damaged_lot_id: item.damaged } : {}), client_line_key: `${key}-l${index + 1}`,
    pricing_source: item.price != null ? 'manual' : item.wholesale ? 'wholesale' : 'selling', ...(item.price != null ? { selling_price_input_usd: item.price } : {}),
    ...(item.discount ? { manual_discount_type: item.discount.type, manual_discount_value: item.discount.value } : {}), pricing_quote: { ...NO_QUOTE },
  })
  /** What a sale of these lines costs, without a promotion. */
  shop.saleTotal = (items) => Number(items.reduce((sum, item) => {
    const product = PRODUCTS.find((p) => p.id === item.product)
    let total = BigInt(Math.round((item.price ?? (item.wholesale ? product.wholesale : product.usd)) * 1e4)) * BigInt(item.quantity)
    if (item.discount?.type === 'fixed') total -= BigInt(Math.round(item.discount.value * 1e4))
    if (item.discount?.type === 'percent') total -= total * BigInt(Math.round(item.discount.value * 100)) / 10000n
    return sum + total
  }, 0n)) / 1e4
  shop.saleRequest = ({ items, status = 'completed', payment = [], customer, key = shop.key('sale'), extra = {}, as = shop.as }) => {
    const usd = payment.reduce((sum, row) => sum + (row.amount_usd || 0), 0), khr = payment.reduce((sum, row) => sum + (row.amount_khr || 0), 0)
    return {
      branch_id: SHOP, money_precision_version: 1, sale_status: status, exchange_rate: shop.rate, payment_currency: 'USD', client_request_id: key, offline_owner: owner(as),
      ...(customer ? { customer_id: customer } : {}), items: items.map((item, index) => line(item, index, key)),
      ...(payment.length ? { payment_method: payment.map((row) => row.method).join(' + '), payment_details: payment } : {}), amount_paid_usd: Math.round(usd * 100) / 100, amount_paid_khr: khr, ...extra,
    }
  }
  shop.sell = (sale) => shop.reviewed('POST', '/api/sales', shop.saleRequest(sale), { as: sale.as ?? shop.as })
  shop.saleRow = (id) => world.row('SELECT * FROM sales WHERE id=?', id)
  shop.saleItems = (id) => world.rows('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id', id)
  shop.settle = (id, payment, { status = 'completed', key = shop.key('pay'), ...extra } = {}) => shop.call('PATCH', `/api/sales/${id}/status`,
    { sale_status: status, payment_details: payment, client_request_id: key, expected_exchange_rate: Number(shop.saleRow(id).exchange_rate), expected_updated_at: shop.saleRow(id).updated_at, ...extra })
  shop.status = (id, status, extra = {}) => shop.call('PATCH', `/api/sales/${id}/status`, { sale_status: status, client_request_id: shop.key('st'), expected_updated_at: shop.saleRow(id).updated_at, ...extra })
  shop.cancel = (id, extra = {}) => shop.status(id, 'cancelled', { cancel_reason: 'mistake', ...extra })
  shop.bringBack = (id, extra = {}) => shop.status(id, shop.saleRow(id).status_before_cancel || 'completed', extra)
  shop.addItems = (id, items, key = shop.key('add')) => shop.reviewed('POST', `/api/sales/${id}/items`, {
    money_precision_version: 1, expected_exchange_rate: Number(shop.saleRow(id).exchange_rate), client_request_id: key, expected_updated_at: shop.saleRow(id).updated_at, items: items.map((item, index) => line(item, index, key)),
  })
  shop.amend = (id, body, key = shop.key('am')) => shop.reviewed('POST', `/api/sales/${id}/amendments`, {
    money_precision_version: 1, expected_exchange_rate: Number(shop.saleRow(id).exchange_rate), client_request_id: key, expected_updated_at: shop.saleRow(id).updated_at, ...body,
  })
  shop.replaceLine = (id, itemId, item) => { const key = shop.key('rp'); return shop.amend(id, { kind: 'line_replaced', sale_item_id: itemId, replacement: line(item, 0, key) }, key) }
  shop.quote = (id, lines, extra = {}) => shop.call('POST', '/api/returns/quote', { sale_id: id, items: lines.map((l) => ({ sale_item_id: l.item, quantity: l.quantity })), ...extra })
  shop.returnItems = async (id, lines, { key = shop.key('ret'), replacements, payment, ...extra } = {}) => {
    const replacementItems = replacements?.map((r) => ({ product_id: r.product, quantity: r.quantity, branch_id: SHOP, ...(r.price != null ? { applied_price_usd: r.price } : {}) }))
    const quote = await shop.quote(id, lines, replacementItems ? { replacement_items: replacementItems } : {})
    if (quote.status !== 200) return quote
    const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange, ...expected } = quote.json
    const items = new Map(shop.saleItems(id).map((row) => [row.id, row]))
    return shop.call('POST', '/api/returns', {
      client_request_id: key, money_precision_version: 1, sale_id: id, reason: 'Exact walk', return_type: 'restock', expected_quote: expected,
      items: lines.map((l) => ({ sale_item_id: l.item, product_id: items.get(l.item)?.product_id, quantity: l.quantity, stock_action: l.action || 'restock', branch_id: SHOP })),
      ...(replacementItems ? { replacement_items: replacementItems, expected_exchange: exchange, exchange_payment: payment ? payment(exchange) : { details: exchange.net_usd > 0 ? [{ method: 'Cash', amount_usd: exchange.net_usd }] : [], change_currency: 'USD' } } : {}), ...extra,
    })
  }
  shop.returnStatus = (returnIds, source, target, key = shop.key('rb')) => shop.call('POST', '/api/returns/bulk', { client_request_id: key, field: 'status', source, target,
    items: [].concat(returnIds).map((id) => { const row = world.row('SELECT id,status,return_type,updated_at FROM returns WHERE id=?', id); return { id, expected_status: String(row.status || 'completed'), expected_method: String(row.return_type || 'restock'), expected_updated_at: row.updated_at ?? null } }) })
  shop.transfer = ({ product, from, to, quantity, batch, road = 'inventory', key = shop.key('tr') }) => shop.call('POST', `/api/${road}/transfer`, {
    transfer_provenance_version: 1, productId: product, fromBranchId: from, toBranchId: to, quantity, reason: 'Exact walk', client_request_id: key, ...(batch ? { batchId: batch } : {}),
  })
  // The Operation is read only where the figure goes down (lib/stockKindRule.ts).
  shop.adjust = (body, key = shop.key('adjust')) => shop.call('POST', '/api/inventory/adjust', { reason: 'Exact walk', stock_reason: 'Missing', client_request_id: key, ...body })
  shop.setLot = (product, branch, batch, quantity, key) => shop.adjust({ productId: product, branchId: branch, type: 'set', setScope: 'lot', batchId: batch, quantity, expectedLotQuantity: shop.lot(batch, branch), expectedBranchQuantity: shop.stock(product, branch) }, key)
  shop.setBranch = (product, branch, quantity, key) => shop.adjust({ productId: product, branchId: branch, type: 'set', setScope: 'branch', quantity, expectedBranchQuantity: shop.stock(product, branch) }, key)
  shop.clear = (products, key = shop.key('clear')) => shop.call('POST', '/api/inventory/clear', { client_request_id: key, stock_reason: 'Missing', reason: 'Exact walk', products: products.map((id) => ({ productId: id, shown: shop.stock(id, SHOP) + shop.stock(id, STORE) })) })
  shop.stockIn = (lines, key = shop.key('session')) => shop.call('POST', '/api/inventory/sessions', { client_request_id: key, mode: 'stock_in', items: lines.map((l, i) => ({
    line_id: `line-${String(i + 1).padStart(4, '0')}`, kind: 'receive', product_id: l.product, branch_id: l.branch, quantity: l.quantity, received_date: l.date, unit_cost_usd: l.cost, supplier_name: 'Supplier One', payment_status: 'paid' })) })
  shop.transferBulk = ({ from, to, items, key = shop.key('trb') }) => shop.call('POST', '/api/branches/transfer-bulk', { transfer_provenance_version: 1, fromBranchId: from, toBranchId: to, reason: 'Exact walk', client_request_id: key, items: items.map((i) => ({ productId: i.product, quantity: i.quantity, ...(i.batch ? { batchId: i.batch } : {}) })) })
  shop.bulkStatus = (ids, target, extra = {}, key = shop.key('bulkst')) => shop.call('POST', '/api/sales/bulk-status', { client_request_id: key, target_status: target, ...(target === 'cancelled' ? { cancel_reason: 'mistake' } : {}), ...extra,
    items: ids.map((id) => { const row = shop.saleRow(id); return { id, expected_status: row.sale_status, expected_updated_at: row.updated_at } }) })
  shop.count = (branch, lines, key = shop.key('count')) => shop.call('POST', '/api/inventory-checks/submissions', { branchId: branch, requestId: key,
    // Fewer than the shop has is a loss or a correction: the person says which.
    lines: lines.map((line) => (line.countedQuantity < line.seenQuantity ? { stock_reason: 'Missing', ...line } : line)) })
  /** The approval of a long count lands in parts: the window asks again with the same request until nothing is left. */
  shop.approveCount = async (id, productIds, key = shop.key('approve')) => {
    let answer
    for (let part = 0; part < 30; part += 1) { answer = await shop.call('POST', `/api/inventory-checks/sessions/${id}/approval`, { decision: 'approve', productIds, requestId: key }); answer.parts = part + 1; if (answer.status !== 200 || !answer.json?.approval?.applying) break }
    return answer
  }
  shop.expense = (body, key = shop.key('fee')) => shop.call('POST', '/api/fees', { client_request_id: key, fee_money_version: 1, fee_type: 'other', label: 'Walk', branch_id: SHOP, fee_date: new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10), amount_usd: 0, amount_khr: 0, ...body })
  shop.revertMovement = (id) => shop.call('POST', `/api/inventory/movements/${id}/revert`, { client_request_id: shop.key('rev'), reason: 'Exact walk' })
  shop.history = (id) => world.row('SELECT * FROM action_history WHERE id=?', id)
  shop.lastHistory = () => world.row('SELECT * FROM action_history ORDER BY id DESC LIMIT 1')
  shop.step = (historyId, direction) => {
    const row = shop.history(historyId)
    let generation
    try { generation = JSON.parse(direction === 'undo' ? row.undo_payload : row.redo_payload).generation } catch { /* a payload without one */ }
    return shop.call('POST', `/api/action-history/${historyId}/${direction}`, { require_applied: true, ...(generation === undefined ? {} : { expected_generation: generation }) })
  }

  // ---------------------------------------------------------------- the figures
  shop.stock = (product, branch) => Number(world.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', product, branch)?.quantity ?? 0)
  shop.lot = (batch, branch) => Number(world.row('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=?', batch, branch)?.quantity ?? 0)
  shop.lots = (product, branch) => world.rows(`SELECT pb.id AS batch, bbs.quantity AS quantity, pb.received_at AS received FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
    WHERE pb.variant_product_id=? AND bbs.branch_id=? AND bbs.quantity<>0 ORDER BY pb.received_at, pb.id`, product, branch).map((r) => ({ ...r }))
  return shop
}

module.exports = { createExactShop, SHOP, STORE, PRODUCTS, TWINS, CUSTOMERS, COURIER, CLERK_RIGHTS, assert }
