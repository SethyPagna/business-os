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

async function createExactShop(options = {}) {
  const rate = options.rate ?? 4100
  const settings = {
    exchange_rate: String(rate), change_exchange_rate: String(options.changeRate ?? rate), pos_payment_methods: JSON.stringify(['Cash', 'ABA']),
    tax_enabled: options.tax ? 'true' : 'false', tax_rate: '10', loyalty_points_enabled: options.loyalty === false ? 'false' : 'true',
    shift_scope_mode: 'shop_wide', shift_admin_exempt: 'true', ...(options.settings || {}),
  }
  const world = await createExactWorld({
    sourceEdits: options.sourceEdits, bindings: options.bindings, accounts: { clerk: { permissions: CLERK_RIGHTS }, nobody: { permissions: {} }, ...(options.accounts || {}) },
    seed(w) {
      const run = (sql, ...v) => w.raw.prepare(sql).run(...v)
      for (const [key, value] of Object.entries(settings)) run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
      for (const p of PRODUCTS) {
        const total = p.lots.reduce((sum, lot) => sum + lot[3], 0)
        run(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,wholesale_price_usd,cost_price_usd,cost_price_khr,is_active) VALUES(?,?,?,?,'Skin','pcs',?,?,?,?,?,?,1)`,
          p.id, p.name, `SKU-${p.id}`, `8850000${p.id}`, total, p.usd, Math.round(p.usd * rate), p.wholesale ?? null, p.cost, Math.round(p.cost * rate))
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
      for (const c of CUSTOMERS) run('INSERT INTO customers(id,name,phone,membership_number) VALUES(?,?,?,?)', c.id, c.name, c.phone, c.number)
      run('INSERT INTO delivery_contacts(id,name,phone,area) VALUES(?,?,?,?)', COURIER.id, COURIER.name, COURIER.phone, COURIER.area)
    },
  })
  const organization = world.row('SELECT id FROM organizations ORDER BY id LIMIT 1')
  const shop = { world, rate, settings, SHOP, STORE, PRODUCTS, CUSTOMERS, COURIER, as: 'admin', requests: 0, last: null }
  let sequence = 0
  shop.key = (tag = 'k') => `${tag}-${String(++sequence).padStart(6, '0')}`
  shop.resetKeys = () => { sequence = 0 }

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
    product_id: item.product, quantity: item.quantity, branch_id: item.branch ?? SHOP, ...(item.batch ? { batch_id: item.batch } : {}), client_line_key: `${key}-l${index + 1}`,
    pricing_source: item.price != null ? 'manual' : item.wholesale ? 'wholesale' : 'selling', ...(item.price != null ? { selling_price_input_usd: item.price } : {}),
    ...(item.discount ? { manual_discount_type: item.discount.type, manual_discount_value: item.discount.value } : {}), pricing_quote: { ...NO_QUOTE },
  })
  /** What the sale will cost, as the till shows it before payment (the server prices it; nothing is saved). */
  shop.saleTotal = (items, extra = {}) => {
    let cents = 0n
    void extra
    for (const item of items) {
      const product = PRODUCTS.find((p) => p.id === item.product)
      const unit = BigInt(Math.round((item.price ?? (item.wholesale ? product.wholesale : product.usd)) * 1e4))
      let total = unit * BigInt(item.quantity)
      if (item.discount?.type === 'fixed') total -= BigInt(Math.round(item.discount.value * 1e4))
      if (item.discount?.type === 'percent') total -= total * BigInt(Math.round(item.discount.value * 100)) / 10000n
      cents += total
    }
    return Number(cents) / 1e4
  }
  shop.sell = async ({ items, status = 'completed', payment = [], customer, key = shop.key('sale'), extra = {}, as = shop.as }) => {
    const usd = payment.reduce((sum, row) => sum + (row.amount_usd || 0), 0), khr = payment.reduce((sum, row) => sum + (row.amount_khr || 0), 0)
    const request = {
      branch_id: SHOP, money_precision_version: 1, sale_status: status, exchange_rate: rate, payment_currency: 'USD', client_request_id: key, offline_owner: owner(as),
      ...(customer ? { customer_id: customer } : {}), items: items.map((item, index) => line(item, index, key)),
      ...(payment.length ? { payment_method: payment.map((row) => row.method).join(' + '), payment_details: payment } : {}), amount_paid_usd: Math.round(usd * 100) / 100, amount_paid_khr: khr, ...extra,
    }
    return shop.reviewed('POST', '/api/sales', request, { as })
  }
  shop.saleRow = (id) => world.row('SELECT * FROM sales WHERE id=?', id)
  shop.saleItems = (id) => world.rows('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id', id)
  shop.settle = (id, payment, { status = 'completed', key = shop.key('pay'), ...extra } = {}) => shop.call('PATCH', `/api/sales/${id}/status`,
    { sale_status: status, payment_details: payment, client_request_id: key, expected_exchange_rate: Number(shop.saleRow(id).exchange_rate), expected_updated_at: shop.saleRow(id).updated_at, ...extra })
  shop.status = (id, status, extra = {}) => shop.call('PATCH', `/api/sales/${id}/status`, { sale_status: status, client_request_id: shop.key('st'), expected_updated_at: shop.saleRow(id).updated_at, ...extra })
  shop.cancel = (id, extra = {}) => shop.status(id, 'cancelled', { cancel_reason: 'mistake', ...extra })
  shop.bringBack = (id) => shop.status(id, shop.saleRow(id).status_before_cancel || 'completed')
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

module.exports = { createExactShop, SHOP, STORE, PRODUCTS, CUSTOMERS, COURIER, CLERK_RIGHTS, assert }
