// A shop with years of promotions behind it can still sell: 150 ended rules that nobody switched off and one open rule, on a real local Worker. Before, every way below was refused
// ("Too many active promotion rules to capture safely"). Each price is the one the same sale had when only the open rule was saved.
//   the till; a line added to a sale; a product replaced in a sale; a sale paid later. (An import of old sales reads no promotion at all: test-sales-import-commit-pure.cjs.)
//
// Run: node scripts/test-sale-ended-promotions-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { bootWorld, ORIGIN } = require('./read-budget/world.cjs')

const QUOTE = ['gross_usd', 'product_discount_usd', 'manual_discount_usd', 'total_usd', 'total_khr']
let seq = 0
const uid = (label) => `ended-${label}-${Date.now()}-${++seq}`

async function main() {
  const world = await bootWorld({ tier: 'paid' })
  const day = (offset) => new Date(Date.parse(world.ctx.anchorDate + 'T00:00:00Z') + offset * 86400e3).toISOString().slice(0, 10)
  try {
    const lots = await world.all(`SELECT b.variant_product_id AS pid, b.id AS batch, p.selling_price_usd AS price FROM branch_batch_stock s JOIN product_batches b ON b.id = s.batch_id
      JOIN products p ON p.id = b.variant_product_id AND p.is_active = 1 AND COALESCE(p.discount_enabled, 0) = 0 AND p.selling_price_usd >= 5 WHERE s.branch_id = 1 AND s.quantity >= 5 GROUP BY b.variant_product_id ORDER BY b.id LIMIT 4`)
    assert.equal(lots.length, 4)
    await world.db.prepare('UPDATE promotion_rules SET is_active = 0').run()
    const rule = (title, percent, ends) => world.db.prepare(`INSERT INTO promotion_rules (title, rule_type, percent_off, scope_type, product_ids, starts_at, ends_at, is_active, updated_at)
      VALUES (?, 'percent_off', ?, 'products', ?, '2020-01-01', ?, 1, '2026-12-01 00:00:00')`).bind(title, percent, JSON.stringify([lots[0].pid]), ends)
    await rule('Now', 20, day(5)).run()

    // The till's two steps: a first try answers the quote, the second is saved.
    const send = async (method, url, body) => {
      for (let attempt = 0; ; attempt += 1) {
        const r = await world.send(method, url, body, { deadlineMs: 600_000 })
        if (r.status !== 409 || attempt === 4) return r
        if (r.json?.code === 'sale_pricing_quote_conflict' && (r.json.pricing_quotes || r.json.quotes)) {
          const quotes = new Map(r.json.quotes ? Object.entries(r.json.quotes) : r.json.pricing_quotes.map((quote) => [quote.client_line_key, quote]))
          for (const item of body.items ?? [body.replacement]) item.pricing_quote = Object.fromEntries(QUOTE.map((key) => [key, quotes.get(item.client_line_key)[key]]))
          if (body.payment_details) { const total = Math.ceil(body.items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0)); body.payment_details[0].amount_usd = total; body.amount_paid_usd = total }
        } else if (r.json?.code === 'sale_header_quote_conflict') body.expected_header_quote = r.json.header_quote
        else return r
      }
    }
    const line = (lot, source) => ({ product_id: lot.pid, quantity: 1, branch_id: 1, batch_id: lot.batch, client_line_key: uid('line'), pricing_source: source, pricing_quote: Object.fromEntries(QUOTE.map((key) => [key, 0])) })
    const sell = async (status) => {
      const requestId = uid('sale'), paid = status === 'completed'
      const sale = await send('POST', '/api/sales', { branch_id: 1, money_precision_version: 1, sale_status: status, exchange_rate: 4000, payment_currency: 'USD', client_request_id: requestId,
        offline_owner: { version: 1, actor_id: 901, organization_id: world.orgId, authority: ORIGIN, runtime: 'cloudflare-workers' }, amount_paid_usd: 0, amount_paid_khr: 0,
        ...(paid ? { payment_method: 'Cash', payment_details: [{ method: 'Cash', amount_usd: 0, amount_khr: 0 }] } : {}), items: [line(lots[0], 'promotion'), line(lots[1], 'selling')] })
      assert.equal(sale.status, 200, `the sale: ${sale.status} ${sale.text.slice(0, 300)}`)
      return (await world.all('SELECT id FROM sales WHERE client_request_id = ?', requestId))[0].id
    }
    const lines = (id) => world.all('SELECT product_id AS pid, id, total_usd AS total, pricing_snapshot_json AS snapshot FROM sale_items WHERE sale_id = ? AND quantity > 0 ORDER BY id', id)
    const prices = async (id) => { const rows = await lines(id); assert.ok(!/Past \d/.test(JSON.stringify(rows)), 'the stored price names no ended promotion'); return rows.map((row) => [row.pid, row.total]) }
    const add = async (id) => { const r = await send('POST', `/api/sales/${id}/items`, { money_precision_version: 1, expected_exchange_rate: 4000, client_request_id: uid('add'), items: [line(lots[2], 'selling')] }); assert.equal(r.status, 200, `an added line: ${r.status} ${r.text.slice(0, 300)}`) }
    const replace = async (id) => {
      const old = (await lines(id)).find((row) => row.pid === lots[1].pid)
      const r = await send('POST', `/api/sales/${id}/amendments`, { kind: 'line_replaced', sale_item_id: old.id, money_precision_version: 1, expected_exchange_rate: 4000, client_request_id: uid('replace'), replacement: line(lots[3], 'selling') })
      assert.equal(r.status, 200, `a replaced product: ${r.status} ${r.text.slice(0, 300)}`)
    }
    const pay = async (id) => {
      const total = (await world.all('SELECT total_usd AS total FROM sales WHERE id = ?', id))[0].total
      const r = await world.send('PATCH', `/api/sales/${id}/status`, { sale_status: 'completed', client_request_id: uid('pay'), expected_exchange_rate: 4000, payment_details: [{ method: 'Cash', amount_usd: Math.ceil(total) + 1, amount_khr: 0 }] }, { deadlineMs: 600_000 })
      assert.equal(r.status, 200, `a later payment: ${r.status} ${r.text.slice(0, 300)}`)
      assert.equal((await world.all('SELECT sale_status AS status FROM sales WHERE id = ?', id))[0].status, 'completed')
    }
    const everyWay = async () => {
      const till = await sell('completed'), atTill = await prices(till)
      await add(till)
      const added = await prices(till)
      await replace(till)
      const replaced = await prices(till), later = await sell('awaiting_payment'), owed = await prices(later)
      await pay(later)
      return { atTill, added, replaced, owed, paid: await prices(later) }
    }
    const before = await everyWay()
    assert.ok(before.atTill[0][1] < lots[0].price && before.atTill[0][1] > lots[0].price * 0.75, `20% off ${lots[0].price}: ${before.atTill[0][1]}`)
    assert.deepEqual([before.atTill[1][1], before.added.length, before.replaced.map(([pid]) => pid).includes(lots[3].pid)], [lots[1].price, 3, true])
    await world.db.batch(Array.from({ length: 150 }, (_, index) => rule(`Past ${index}`, 90, day(-10 - index))))
    assert.equal((await world.all('SELECT COUNT(*) AS n FROM promotion_rules WHERE is_active = 1'))[0].n, 151)
    assert.deepEqual(await everyWay(), before, 'the same prices as with the open promotion alone')
    console.log(`ok  with 150 ended promotions saved: a sale at the till, a line added, a product replaced and a later payment, at the same prices (${lots[0].price} at 20% off is ${before.atTill[0][1]})`)

    // The limit itself still holds for promotions that are open: the 101st is refused where it is made, so a sale never meets it.
    await world.db.batch(Array.from({ length: 99 }, (_, index) => rule(`Open ${index}`, 5, null)))
    const make = (extra) => world.send('POST', '/api/promotions/rules', { title: 'One more', rule_type: 'percent_off', percent_off: 5, scope_type: 'products', product_ids: [lots[1].pid], is_active: 1, client_request_id: uid('rule'), ...extra })
    const refused = await make({})
    assert.deepEqual([refused.status, refused.json?.code], [409, 'promotion_rule_limit'], refused.text.slice(0, 200))
    assert.equal((await make({ is_active: 0 })).status, 200, 'one that is off can be saved')
    console.log('ok  with 100 open promotions the next one is refused, one that is off is saved')
    console.log('PASS test-sale-ended-promotions-native')
  } finally { await world.dispose() }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
