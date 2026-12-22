'use strict'
// A stored sales day is trusted until it is marked dirty, so every writer that changes what a day would hold must dirty it. This test runs the REAL kernel (the cron's
// computeDays) before and after each writer on a fully migrated schema and holds one rule: a day whose payload bytes changed is dirty. Two kinds of writer:
//   - writers that change a fact of a sale (a line's product, a sale's customer or branch, a branch label snapshot): the day goes dirty;
//   - writers that change only what the reader folds LIVE (a customer made anonymous or deleted, a product renamed, deactivated or deleted, a branch renamed or disabled in its own
//     table, a courier renamed): no stored byte changes, so no mark is needed (sales_day_group keys the RAW customer id, sales_day_product the raw product id, labels are not stored).
// Positive controls keep the rule from being vacuous (the first kind really changes the payload), and a mutant (the revision mark triggers dropped) must turn the rule red.
// The customer relink runs the exact statement text read from lib/contactMerge.ts; the product merge and its undo run the real fold in test-merge-identity-fk-pure.cjs.
// Run (from cloudflare/): node scripts/test-sales-daily-live-reads-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { openDb } = require('./harness/d1compat.cjs')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const ROOT = path.join(__dirname, '..')
const lf = (text) => text.replace(/\r\n/g, '\n')
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => lf(fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8')))
const raw = openDb(migrations)
const statementOf = (sql) => {
  const stmt = raw.prepare(sql)
  return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
}
const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: (env) => env.DB }]]))
const env = { DB: { prepare: statementOf, batch: (items) => raw.batch(items) }, Business_OS_Analytics: { points: [], writeDataPoint(p) { this.points.push(p) } } }
const kernel = loader.src('lib/salesDailyKernel.ts').getSalesDailyKernel()

const exec = (sql, ...params) => raw.prepare(sql).run(params)
const insert = (table, values) => { const names = Object.keys(values); return Number(raw.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(Object.values(values)).meta.last_row_id) }
const permitted = (fn) => {
  exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
  try { return fn() } finally { exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'") }
}
exec("INSERT INTO branches(name) VALUES('LC Store')"); exec("INSERT INTO branches(name) VALUES('LC Shop')")
const customer = (name, anonymous = 0) => insert('customers', { name, is_anonymous: anonymous })
const sok = customer('Sok'), dara = customer('Dara'), walkin = customer('Walk-in', 1)
const courier = insert('delivery_contacts', { name: 'Courier One' })
const [soap, cream] = permitted(() => ['Soap', 'Cream'].map((name) => insert('products', { name })))
let receipt = 0
function sale(values, lines) {
  receipt += 1
  const subtotal = lines.reduce((acc, l) => acc + l.total, 0)
  const id = insert('sales', { receipt_number: `R${receipt}`, client_request_id: `req-${receipt}`, loyalty_accrual: 0, branch_id: 1, branch_name: 'LC Store', payment_method: 'Cash', sale_status: 'completed', subtotal_usd: subtotal, total_usd: subtotal, amount_paid_usd: subtotal, ...values })
  for (const l of lines) insert('sale_items', { sale_id: id, product_id: l.product, product_name: l.name, quantity: l.qty, total_usd: l.total, cost_price_usd: l.total / l.qty / 2 })
  return id
}
const D1 = '2026-11-08', D2 = '2026-11-09', D3 = '2026-11-10'
const DAYS = [D1, D2, D3, '']
const at = (day) => `${day}T03:00:00.000Z`
const line = (product, name, qty, unit) => ({ product, name, qty, total: qty * unit })
const saleA = sale({ created_at: at(D1), customer_id: sok, customer_name: 'Sok', delivery_contact_id: courier, delivery_contact_name: 'Courier One' }, [line(soap, 'Soap', 2, 2.5), line(cream, 'Cream', 1, 6)])
const saleB = sale({ created_at: at(D2), customer_id: sok, customer_name: 'Sok', branch_id: 2, branch_name: 'LC Shop' }, [line(cream, 'Cream', 2, 6)])
sale({ created_at: at(D3), customer_id: dara, customer_name: 'Dara' }, [line(soap, 'Soap', 3, 2.5)])
sale({ created_at: at(D3), customer_id: walkin, customer_name: 'Walk-in' }, [line(cream, 'Cream', 1, 6)])

const stateOf = () => Object.fromEntries(raw.prepare('SELECT business_date, state FROM sales_daily_totals').all().map((r) => [r.business_date, r.state]))
const dirtyDays = () => DAYS.filter((day) => stateOf()[day] !== undefined && stateOf()[day] !== 0)
async function payloads() {
  const computed = await kernel.computeDays(env, DAYS)
  return Object.fromEntries(DAYS.map((day) => [day, JSON.stringify([computed.get(day)?.refusal ?? null, computed.get(day)?.payload ?? null])]))
}
async function observe(write) {
  raw.db.exec('SAVEPOINT iso')
  try {
    exec('UPDATE sales_daily_totals SET state = 0')
    const before = await payloads()
    write()
    const after = await payloads()
    return { dirty: dirtyDays(), changed: DAYS.filter((day) => before[day] !== after[day]) }
  } finally { raw.db.exec('ROLLBACK TO iso'); raw.db.exec('RELEASE iso') }
}

const contactMergeSource = lf(fs.readFileSync(path.join(SRC, 'lib/contactMerge.ts'), 'utf8'))
const relinkSql = /sql: '(UPDATE sales SET customer_id = @keepId[^']*WHERE customer_id = @mergeId)'/.exec(contactMergeSource)?.[1]

// [name, write, days that must be dirty, days whose payload must change]
const CASES = [
  ['customer merge relink (lib/contactMerge.ts, the exact statement)', () => exec(relinkSql.replace(/@keepId/g, dara).replace(/@mergeId/g, sok).replace(/@keeperName/g, "'Dara'").replace(/@keeperPhone/g, 'NULL').replace(/@keeperAddress/g, 'NULL')), [D1, D2], [D1, D2]],
  ['product merge reparent shape (UPDATE sale_items SET product_id ... WHERE product_id)', () => exec(`UPDATE sale_items SET product_id = ${cream} WHERE product_id = ${soap}`), [D1, D3], [D1, D3]],
  ['product merge undo shape (UPDATE sale_items SET product_id ... WHERE id IN (...))', () => exec(`UPDATE sale_items SET product_id = ${soap} WHERE id IN (SELECT id FROM sale_items WHERE sale_id = ${saleB})`), [D2], [D2]],
  ['sale moved to another branch (sales.branch_id)', () => exec(`UPDATE sales SET branch_id = 2 WHERE id = ${saleA}`), [D1], [D1]],
  ['branch rename snapshot over history (sales.branch_name, branchWrites.ts): that sale day is marked, no stored byte moves (labels are read live)', () => exec("UPDATE sales SET branch_name = 'Renamed' WHERE branch_id = 2"), [D2], []],
  ['customer made anonymous (customers.is_anonymous)', () => exec(`UPDATE customers SET is_anonymous = 1 WHERE id = ${dara}`), [], []],
  ['anonymous customer made named again', () => exec(`UPDATE customers SET is_anonymous = 0 WHERE id = ${walkin}`), [], []],
  ['customer deleted (routes/contacts.ts DELETE FROM customers; the sales keep their customer_id)', () => exec(`DELETE FROM customers WHERE id = ${sok}`), [], []],
  ['product renamed in the catalog (products.name)', () => permitted(() => exec(`UPDATE products SET name = 'Soap renamed' WHERE id = ${soap}`)), [], []],
  ['product deactivated (productDelete.ts: is_active and stock columns)', () => permitted(() => exec(`UPDATE products SET is_active = 0, stock_quantity = 0, rfid_confirmed_qty = 0 WHERE id = ${soap}`)), [], []],
  ['product row deleted (reset)', () => permitted(() => exec(`DELETE FROM products WHERE id = ${cream}`)), [], []],
  ['branch renamed and disabled in its own table (branches.name, is_active)', () => exec("UPDATE branches SET name = 'Closed shop', is_active = 0 WHERE id = 2"), [], []],
  ['courier renamed (delivery_contacts.name)', () => exec(`UPDATE delivery_contacts SET name = 'Courier Two' WHERE id = ${courier}`), [], []],
]

async function main() {
  assert.ok(relinkSql, 'the customer relink statement must be found in lib/contactMerge.ts (the test reads its text, so a changed statement is a changed test)')
  const baseline = await observe(() => {})
  assert.deepEqual(baseline, { dirty: [], changed: [] }, 'control: with no writer nothing is dirty and nothing changes')
  for (const [name, write, expectDirty, expectChanged] of CASES) {
    const seen = await observe(write)
    assert.deepEqual(seen.changed, expectChanged, `${name}: the days whose stored payload changes`)
    assert.deepEqual(seen.changed.filter((day) => !seen.dirty.includes(day)), [], `${name}: a day changed without being marked dirty`)
    for (const day of expectDirty) assert.ok(seen.dirty.includes(day), `${name}: ${day} must be dirty (dirty: ${seen.dirty.join(',')})`)
    if (!expectDirty.length) assert.deepEqual(seen.dirty, [], `${name}: a live-read writer marks nothing`)
    console.log(`PASS ${name}: dirty ${seen.dirty.join(', ') || 'none'}; changed ${seen.changed.join(', ') || 'none'}`)
  }

  const positive = CASES.filter(([, , , changed]) => changed.length)
  assert.ok(positive.length >= 4, 'control: several writers really change a stored payload, so the live-read cases are not vacuous')
  const groupKeys = (await payloads())[D1]
  assert.ok(groupKeys.includes(`id:${sok}`) && groupKeys.includes(`id:${soap}`), 'control: the stored payload keys the raw customer id and the raw product id (what the live-read cases rely on)')

  for (const trigger of ['sales_daily_mark_revision_insert', 'sales_daily_mark_revision_update']) raw.db.exec(`DROP TRIGGER ${trigger}`)
  const mutant = await observe(positive[0][1])
  assert.ok(mutant.changed.some((day) => !mutant.dirty.includes(day)), 'MUTANT: without the revision mark triggers a changed day stays clean, and the rule above would have gone red')
  console.log('PASS mutant: the rule turns red when the revision mark triggers are dropped')
  console.log(`\n${CASES.length + 3} checks passed`)
}
main().catch((error) => { console.error(error); process.exit(1) })
