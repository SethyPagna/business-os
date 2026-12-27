// lib/expiryAlerts.ts: the products the bell and the Dashboard warn about because of an expiry date.
//
//   1. An expiry typed on Add stock (it is saved on the received date only) is in both lists. The old statement, which reads the product's own date alone, misses it.
//   2. Oracle: on random stock the same products, dates, days left, order and totals as a plain walk over every received date in JavaScript, for the bell's window and for each product's own window.
//   3. Nothing is hidden: with a short list the totals still count every product; a product is listed once.
//   4. Days left are whole days of the shop's date: today 0, tomorrow 1, yesterday -1, at any hour.
//   5. Plan: received dates outside the window are not read.
//   6. Controls: eight plausible wrong versions, each caught by 2.
//
// Run: node scripts/test-expiry-alerts-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
let state = 7
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]

const world = openDb(loadAll())
// Stock on a product that is not active cannot be made through the app; the alerts must still show one that exists, so the rows are written without the guards.
for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('products','product_batches','branch_batch_stock','branch_stock')").all()) world.db.exec(`DROP TRIGGER "${name}"`)
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const day = (offset) => new Date(Date.parse(`${today()}T00:00:00Z`) + offset * 86400e3).toISOString().slice(0, 10)
const product = world.db.prepare('INSERT INTO products (id, name, category, unit, is_active, stock_quantity, expiry_date, expiry_alert_days) VALUES (?,?,?,?,?,?,?,?)')
const lot = world.db.prepare("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, expiry_date, is_active) VALUES (?,?,?,'2026-10-01',?,1)")
const stock = world.db.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?,?,?)')
const clear = () => world.db.exec('DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM products')

const OFFSETS = [-400, -31, -2, -1, 0, 1, 2, 6, 7, 8, 29, 30, 31, 45, 59, 60, 61, 89, 90, 91, 400]
function fill(products) {
  clear()
  let batch = 0
  for (let id = 1; id <= products; id += 1) {
    const active = rnd() < 0.8 ? 1 : pick([0, null, 2, -1]), ownStock = pick([0, 0, 3])
    const own = rnd() < 0.5 ? null : pick(['', 'not a date', `${day(pick(OFFSETS))} 13:45:00`, day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS))])
    product.run(id, pick(['Rose', 'rose', 'ក្រែម', 'សាប៊ូ', 'Zinc', null].filter((name) => name !== null)) + (id % 3 ? '' : ` ${id}`), pick(['Face', null]), 'pcs', active, ownStock, own, pick([null, null, 30, 30, 7, 0, 1.5, 60, 90, -5, 'abc']))
    for (let lots = pick([0, 0, 1, 1, 2, 3, 5]); lots > 0; lots -= 1) {
      batch += 1
      lot.run(batch, id, `k${batch}`, rnd() < 0.3 ? null : pick(['', '2029', 'soon', 'now', '15/01/2027', `${day(pick(OFFSETS))}T09:00:00`, day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS))]))
      for (const branch of [1, 2]) if (rnd() < 0.6) stock.run(batch, branch, pick([0, 0, 1, 4.5]))
    }
  }
}

// The rule in plain steps, from every row.
const readable = (text) => (typeof text === 'string' && /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null)
function truth(window) {
  const products = world.db.prepare('SELECT * FROM products').all(), lots = world.db.prepare('SELECT * FROM product_batches').all(), held = world.db.prepare('SELECT * FROM branch_batch_stock').all()
  const now = today(), flagged = []
  for (const p of products) {
    const stocked = lots.filter((l) => l.variant_product_id === p.id && held.some((h) => h.batch_id === l.id && h.quantity > 0))
    const own = readable(p.expiry_date)
    const dates = stocked.length ? stocked.map((l) => readable(l.expiry_date) ?? own) : p.stock_quantity ? [own] : []
    const first = dates.filter(Boolean).sort()[0]
    if (!first) continue
    const ahead = window === 'product' ? (p.expiry_alert_days === null ? 30 : p.expiry_alert_days) : window.days
    if (typeof ahead !== 'number' || ahead < 0) continue
    const left = Math.round((Date.parse(`${first}T00:00:00Z`) - Date.parse(`${now}T00:00:00Z`)) / 86400e3)
    if (left <= Math.floor(ahead)) flagged.push({ id: p.id, name: p.name, category: p.category, unit: p.unit, day: first, days_until_expiry: left })
  }
  const bytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  flagged.sort((a, b) => bytes(a.day, b.day) || bytes(a.name, b.name) || a.id - b.id)
  return { rows: flagged, total: flagged.length, expired: flagged.filter((row) => row.days_until_expiry < 0).length }
}

async function load(edit) {
  const out = await build({ stdin: { contents: "export * from './src/lib/expiryAlerts'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error' })
  let text = out.outputFiles[0].text
  if (edit) { assert.equal(text.split(edit[0]).length, 2, `the edit must match once: ${edit[0]}`); text = text.replace(edit[0], () => edit[1]) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', text)(mod, mod.exports, require)
  return mod.exports
}
const db = { prepare: (sql) => { const statement = world.prepare(sql); return { all: async (params) => statement.all(params) } } }
const WINDOWS = ['product', { days: 30 }, { days: 0 }, { days: 7 }, { days: 120 }]
const same = (answer, right, limit) => {
  const shape = (rows) => JSON.stringify(rows.map((row) => [row.id, row.name, row.category, row.unit, row.day ?? String(row.expiry_date).slice(0, 10), row.days_until_expiry]))
  return shape(answer.rows) === shape(right.rows.slice(0, limit)) && (!right.total || (answer.total === right.total && answer.expired === right.expired))
}

async function differences(lib, rounds, seed) {
  state = seed
  let differing = 0, listed = 0, compared = 0
  for (let round = 0; round < rounds; round += 1) {
    fill(pick([1, 4, 12, 40]))
    for (const window of WINDOWS) for (const limit of [10, 500]) {
      const right = truth(window)
      let answer
      try { answer = await lib.readExpiringProducts(db, window, limit) } catch { answer = { rows: [], total: -1, expired: -1 } }
      compared += 1; listed += right.total
      if (!same(answer, right, limit)) differing += 1
    }
  }
  return { differing, listed, compared }
}

async function main() {
  const lib = await load()

  // 1. the reported fault
  clear()
  product.run(1, 'Sunscreen', 'Face', 'pcs', 1, 5, null, 30)
  lot.run(1, 1, 'a', day(18)); stock.run(1, 1, 5)
  const old = world.db.prepare("SELECT id FROM products p WHERE p.is_active = 1 AND expiry_date IS NOT NULL AND date(expiry_date) <= date('now', '+30 day')").all()
  assert.equal(old.length, 0, 'control: the product alone carries no date')
  for (const window of ['product', { days: 30 }]) {
    const { rows, total } = await lib.readExpiringProducts(db, window, 10)
    assert.deepEqual([rows.length, total, rows[0].id, rows[0].expiry_date, rows[0].days_until_expiry], [1, 1, 1, day(18), 18])
  }
  world.db.exec('UPDATE branch_batch_stock SET quantity = 0')
  assert.equal((await lib.readExpiringProducts(db, { days: 30 }, 10)).total, 0, 'sold out: nothing left to warn about')
  // An old date of the product's own, and fresh stock: nothing while the fresh pieces are there, and nothing on the day the last one is sold.
  world.db.exec(`UPDATE products SET expiry_date = '${day(-200)}'; UPDATE product_batches SET expiry_date = '${day(300)}'; UPDATE branch_batch_stock SET quantity = 5`)
  assert.equal((await lib.readExpiringProducts(db, { days: 30 }, 10)).total, 0, 'every piece carries its own later date')
  world.db.exec('UPDATE branch_batch_stock SET quantity = 0; UPDATE products SET stock_quantity = 0')
  assert.equal((await lib.readExpiringProducts(db, { days: 30 }, 10)).total, 0, 'the last piece sold: the old date does not come up')
  world.db.exec('UPDATE products SET stock_quantity = 1')
  assert.equal((await lib.readExpiringProducts(db, { days: 30 }, 10)).expired, 1, 'a piece without a received date goes by the date of the product')
  console.log('ok  an expiry typed on Add stock is in both lists while that stock lasts')

  // 2 and 3. the oracle
  const answer = await differences(lib, 60, 11)
  assert.equal(answer.differing, 0, `${answer.differing} of ${answer.compared} answers differ`)
  assert.ok(answer.listed > 1500, `the stock has alerts (${answer.listed})`)
  console.log(`ok  ${answer.compared} answers equal the plain walk (${answer.listed} alerts)`)

  // 4. whole days
  clear()
  for (const [id, offset] of [[1, -1], [2, 0], [3, 1], [4, 30], [5, 31]]) { product.run(id, `P${id}`, null, 'pcs', 1, 1, null, null); lot.run(id, id, `d${id}`, day(offset)); stock.run(id, 1, 1) }
  const days = await lib.readExpiringProducts(db, 'product', 10)
  assert.deepEqual(days.rows.map((row) => row.days_until_expiry), [-1, 0, 1, 30])
  assert.equal(days.expired, 1)
  assert.match(lib.expiringProductsSql('product'), /'\+7 hours'/)
  // D1 refuses a UNION of more than five SELECTs ("too many terms in compound SELECT"); this database does not.
  for (const window of ['product', { days: 60 }]) for (const list of lib.expiringProductsSql(window).split(/\bAS \(/).slice(1)) assert.ok(list.split('UNION ALL').length <= 5, 'at most five SELECTs in one UNION')
  console.log('ok  yesterday -1, today 0, tomorrow 1, the last day of the window is in it')

  // 5. the plan
  for (const window of ['product', { days: 30 }]) {
    const plan = world.db.prepare(`EXPLAIN QUERY PLAN ${lib.expiringProductsSql(window)}`).all().map((row) => row.detail)
    assert.ok(plan.some((line) => /SEARCH pb USING INDEX idx_product_batches_expiry_day/.test(line)), plan.join('\n'))
    assert.ok(!plan.some((line) => /^SCAN (pb|p|s)\b/.test(line)), plan.join('\n'))
    if (window === 'product') assert.ok(plan.some((line) => /idx_products_long_expiry_alert/.test(line)), plan.join('\n'))
  }
  console.log('ok  the plan seeks the window and scans no table')

  // 6. controls
  const CONTROLS = {
    'received dates without stock count': ['s.quantity > 0)', 's.quantity >= 0)'],
    'the product date is never read when stock has dates': ['THEN 1 ELSE 0 END) FROM product_batches', 'THEN 1 ELSE 1 END) FROM product_batches'],
    'the product date always counts': ['} = 0`', '} >= 0`'],
    'a sold-out product is listed': ['THEN 0 ELSE 1 END)`', 'THEN 0 ELSE 0 END)`'],
    'a long window is forgotten': ['p.expiry_alert_days > ${USUAL_DAYS}', 'p.expiry_alert_days > 100000'],
    'a short window is forgotten': ['WHERE first.day <= ${until}', 'WHERE first.day <= ${usual}'],
    'the latest date is shown': ['MIN(day) AS day', 'MAX(day) AS day'],
    'the last day is not in the window': ['`${LOT_DAY} <= ${usual}`', '`${LOT_DAY} < ${usual}`'],
    'an unreadable date is a date': ["pb.expiry_date GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*'", 'pb.expiry_date IS NOT NULL'],
  }
  for (const [label, edit] of Object.entries(CONTROLS)) {
    const wrong = await differences(await load(edit), 14, 11)
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.differing} of ${wrong.compared})`)
  }
  console.log('PASS test-expiry-alerts-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
