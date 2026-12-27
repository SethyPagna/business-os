// lib/expiryAlerts.ts: the products the bell and the Dashboard warn about because of an expiry date.
//
//   1. An expiry typed on Add stock (it is saved on the received date only) is in both lists. The old statement, which reads the product's own date alone, misses it.
//   2. Oracle: on random stock the same products, dates, days left, order and totals as a plain walk over every received date in JavaScript, for the bell's window and for each product's own window.
//   3. Nothing is hidden: with a short list the totals still count every product; a product is listed once.
//   4. Days left are whole days of the shop's date: today 0, tomorrow 1, yesterday -1, at any hour.
//      A date that cannot be read is listed with its text and no number of days, among the products that expire today.
//   5. Plan: received dates outside the window are not read.
//   6. Controls: plausible wrong versions, each caught by 2.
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
for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('products','product_batches','branch_batch_stock','branch_stock','damaged_stock_lots')").all()) world.db.exec(`DROP TRIGGER "${name}"`)
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const day = (offset) => new Date(Date.parse(`${today()}T00:00:00Z`) + offset * 86400e3).toISOString().slice(0, 10)
const product = world.db.prepare('INSERT INTO products (id, name, category, unit, is_active, stock_quantity, expiry_date, expiry_alert_days) VALUES (?,?,?,?,?,?,?,?)')
const lot = world.db.prepare("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, expiry_date, is_active) VALUES (?,?,?,'2026-10-01',?,1)")
const stock = world.db.prepare('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (?,?,?)')
const branchStock = world.db.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?,1,?)')
const clear = () => world.db.exec('DELETE FROM branch_stock; DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM products')

const OFFSETS = [-400, -31, -2, -1, 0, 1, 2, 6, 7, 8, 29, 30, 31, 45, 59, 60, 61, 89, 90, 91, 400]
function fill(products) {
  clear()
  let batch = 0
  for (let id = 1; id <= products; id += 1) {
    const active = rnd() < 0.8 ? 1 : pick([0, null, 2, -1]), ownStock = pick([0, 0, 3, -2, 'lots', 'lots', 'lots', 'more'])
    const own = rnd() < 0.5 ? null : pick(['', 'not a date', '46387', '31/12/2026', '\t', '\u00a0', `${day(pick(OFFSETS))} (new box)`, `${day(pick(OFFSETS))},`, `${day(pick(OFFSETS))} 13:45:00`, day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS))])
    product.run(id, pick(['Rose', 'rose', 'ក្រែម', 'សាប៊ូ', 'Zinc', null].filter((name) => name !== null)) + (id % 3 ? '' : ` ${id}`), pick(['Face', null]), 'pcs', active, typeof ownStock === 'number' ? ownStock : 0, own, pick([null, null, 30, 30, 7, 0, 1.5, 60, 90, -5, 'abc']))
    // A date typed or corrected on the product form, beside pieces that all carry another date.
    if (own && rnd() < 0.25) { batch += 1; lot.run(batch, id, `k${batch}`, day(pick([-2, 6, 400, 400, 400]))); stock.run(batch, 1, 3); world.db.prepare('UPDATE products SET stock_quantity = 3 WHERE id = ?').run(id); continue }
    if (rnd() < 0.15) branchStock.run(id, pick([0, 2]))
    let pieces = 0
    // Now and then the product's date is the one of its first received date, which is sold out.
    if (own && rnd() < 0.3) { batch += 1; lot.run(batch, id, `k${batch}`, own); stock.run(batch, 1, 0) }
    for (let lots = pick([0, 0, 1, 1, 2, 3, 5]); lots > 0; lots -= 1) {
      batch += 1
      lot.run(batch, id, `k${batch}`, rnd() < 0.3 ? null : pick(['', '2029', 'soon', 'now', '\t\n', '15/01/2027', '2026-19-39', '2026-19-05', '2026-05-39', own, own, `${day(pick(OFFSETS))}T09:00:00`, day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS)), day(pick(OFFSETS))]))
      for (const branch of [1, 2]) if (rnd() < 0.6) { const quantity = pick([0, 0, 1, 4.5]); pieces += quantity; stock.run(batch, branch, quantity) }
    }
    // The usual product: its stock is the pieces of its received dates, or a few more without one.
    if (typeof ownStock === 'string') world.db.prepare('UPDATE products SET stock_quantity = ? WHERE id = ?').run(pieces + (ownStock === 'more' ? 2 : 0), id)
  }
}

// The rule in plain steps, from every row.
const unread = (text) => typeof text === 'string' && text.trim() !== '' && !readable(text)
const readable = (text) => (typeof text === 'string' && /^\d{4}-\d{2}-\d{2}/.test(text) && !Number.isNaN(Date.parse(text.slice(0, 10))) ? text.slice(0, 10) : null)
function truth(window) {
  const products = world.db.prepare('SELECT * FROM products').all(), lots = world.db.prepare('SELECT * FROM product_batches').all(), held = world.db.prepare('SELECT * FROM branch_batch_stock').all(), branches = world.db.prepare('SELECT * FROM branch_stock').all()
  const now = today(), flagged = []
  for (const p of products) {
    const dated = lots.filter((l) => l.variant_product_id === p.id && readable(l.expiry_date))
    const piecesOf = (l) => held.filter((h) => h.batch_id === l.id && h.quantity > 0).reduce((sum, h) => sum + h.quantity, 0)
    const dates = dated.filter((l) => piecesOf(l) > 0).map((l) => readable(l.expiry_date)), own = readable(p.expiry_date)
    // The product's own date speaks for the pieces without one: stock without a received date, or on a received date without an expiry.
    const atBranches = branches.filter((b) => b.product_id === p.id && b.quantity > 0).reduce((sum, b) => sum + b.quantity, 0)
    const undated = Math.max(p.stock_quantity, atBranches) - dated.reduce((sum, l) => sum + piecesOf(l), 0)
    if (own && (undated > 0 || lots.some((l) => l.variant_product_id === p.id && !readable(l.expiry_date) && piecesOf(l) > 0))) dates.push(own)
    const speaks = undated > 0 || lots.some((l) => l.variant_product_id === p.id && !readable(l.expiry_date) && piecesOf(l) > 0)
    const texts = [...lots.filter((l) => l.variant_product_id === p.id && unread(l.expiry_date) && piecesOf(l) > 0).map((l) => l.expiry_date), ...(speaks && unread(p.expiry_date) ? [p.expiry_date] : [])]
    const first = dates.filter(Boolean).sort()[0]
    const ahead = window === 'product' ? (p.expiry_alert_days === null ? 30 : p.expiry_alert_days) : window.days
    const leftOf = (date) => (date ? Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${now}T00:00:00Z`)) / 86400e3) : NaN), left = leftOf(first)
    // Every piece carries another date, and no received date ever had the one of the product: one of the two is wrong.
    const known = lots.some((l) => l.variant_product_id === p.id && (readable(l.expiry_date) ?? l.expiry_date) === (own ?? p.expiry_date))
    if (!speaks && !known && Math.max(p.stock_quantity, atBranches) > 0 && (own ? typeof ahead === 'number' && ahead >= 0 && leftOf(own) <= Math.floor(ahead) : unread(p.expiry_date))) texts.push(p.expiry_date)
    const base = { id: p.id, name: p.name, category: p.category, unit: p.unit }
    if (typeof ahead === 'number' && ahead >= 0 && left <= Math.floor(ahead)) flagged.push({ ...base, day: first, days_until_expiry: left })
    else if (texts.length) flagged.push({ ...base, day: null, texts, days_until_expiry: null })
  }
  const bytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))
  flagged.sort((a, b) => bytes(a.day ?? now, b.day ?? now) || bytes(a.name, b.name) || a.id - b.id)
  return { rows: flagged, total: flagged.length, expired: flagged.filter((row) => row.day && row.days_until_expiry < 0).length, unreadable: flagged.filter((row) => !row.day).length }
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
  const shape = (rows) => JSON.stringify(rows.map((row) => [row.id, row.name, row.category, row.unit, row.days_until_expiry === null ? null : row.day ?? String(row.expiry_date).slice(0, 10), row.days_until_expiry]))
  return shape(answer.rows) === shape(right.rows.slice(0, limit)) && (!right.total || (answer.total === right.total && answer.expired === right.expired && answer.unreadable === right.unreadable))
    && answer.rows.every((row, index) => row.days_until_expiry !== null || right.rows[index].texts.some((text) => text.slice(0, 40) === row.expiry_date))
}

async function differences(lib, rounds, seed, untilFound = false) {
  state = seed
  let differing = 0, listed = 0, compared = 0
  for (let round = 0; round < rounds; round += 1) {
    fill(pick([1, 4, 12, 40]))
    for (const window of WINDOWS) for (const limit of [10, 500]) {
      const right = truth(window)
      let answer
      try { answer = await lib.readExpiringProducts(db, window, limit) } catch { answer = { rows: [], total: -1, expired: -1, unreadable: -1 } }
      compared += 1; listed += right.total
      if (!same(answer, right, limit)) differing += 1
      if (untilFound && differing) return { differing, listed, compared }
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
  // Add stock writes the first expiry on the product too. Once that received date is sold out, its old date says nothing about the fresh pieces, nor on the day the last one is sold.
  const total = async () => (await lib.readExpiringProducts(db, { days: 30 }, 10)).total
  world.db.exec(`UPDATE products SET expiry_date = '${day(-200)}'; UPDATE product_batches SET expiry_date = '${day(-200)}'`)
  lot.run(2, 1, 'b', day(300)); stock.run(2, 1, 5)
  assert.equal(await total(), 0, 'every piece carries its own later date, and the old one is of a sold-out received date')
  world.db.exec('UPDATE products SET stock_quantity = 6')
  assert.equal(await total(), 1, 'a sixth piece without a received date goes by the date of the product')
  // The product says in 4 days, its received dates never did, and every piece carries a later one: a correction typed on the product form, or an old mistake left there. Somebody looks.
  world.db.exec(`UPDATE products SET stock_quantity = 5, expiry_date = '${day(4)}'`)
  for (const window of ['product', { days: 30 }]) {
    const { rows, unreadable, expired } = await lib.readExpiringProducts(db, window, 10)
    assert.deepEqual([rows.length, unreadable, expired, rows[0].expiry_date, rows[0].days_until_expiry], [1, 1, 0, day(4), null], 'to be checked, without a number of days that may be wrong')
  }
  world.db.exec(`UPDATE products SET expiry_date = '${day(300)}'`)
  assert.equal(await total(), 0, 'the product and its pieces say the same')
  world.db.exec(`UPDATE products SET expiry_date = '${'9'.repeat(5000)}'`)
  assert.equal((await lib.readExpiringProducts(db, 'product', 10)).rows[0].expiry_date.length, 40, 'a long text is cut')
  world.db.exec(`UPDATE products SET expiry_date = '${day(4)}'`)
  world.db.exec('UPDATE product_batches SET expiry_date = NULL WHERE id = 2')
  assert.equal(await total(), 1, 'pieces on a received date without an expiry go by the date of the product')
  world.db.exec(`UPDATE products SET expiry_date = '${day(-200)}', stock_quantity = 0; UPDATE branch_batch_stock SET quantity = 0; INSERT INTO damaged_stock_lots (product_id, branch_id, quantity, quantity_remaining) VALUES (1, 1, 1, 1)`)
  assert.equal(await total(), 0, 'the last piece sold, one broken piece kept: the old date does not come up')
  world.db.exec('UPDATE products SET stock_quantity = 1')
  assert.equal((await lib.readExpiringProducts(db, { days: 30 }, 10)).expired, 1, 'a piece without a received date goes by the date of the product')
  console.log('ok  an expiry typed on Add stock is in both lists while that stock lasts')

  // 2 and 3. the oracle
  const answer = await differences(lib, 60, 11)
  assert.equal(answer.differing, 0, `${answer.differing} of ${answer.compared} answers differ`)
  assert.ok(answer.listed > 1000, `the stock has alerts (${answer.listed})`)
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
    assert.ok(!plan.some((line) => /^SCAN (pb|p|s)\b(?!.*expiry_unreadable)/.test(line)), plan.join('\n'))
    assert.equal(plan.filter((line) => /^SCAN (pb|p) USING .*expiry_unreadable/.test(line)).length, 2, plan.join('\n'))
    if (window === 'product') assert.ok(plan.some((line) => /idx_products_long_expiry_alert/.test(line)), plan.join('\n'))
  }
  console.log('ok  the plan seeks the window and scans no table')

  // 6. controls
  const CONTROLS = {
    'a correction on the product form is passed over': ['${PIECES} > 0.0001 AND NOT EXISTS', '0 AND NOT EXISTS'],
    'the date of a sold-out delivery is to be checked': ['AND ${condition}))`', 'AND ${condition} AND ${HOLDS_STOCK}))`'],
    'a correction gets a number of days': ['CASE WHEN ${OWN_DATE_SPEAKS} THEN ${day} END', '${day}'],
    'a date with a word behind it is passed over': ['${OWN_DAY} IS NULL AND ${OWN_TEXT_DAY} <=', '0 AND ${OWN_TEXT_DAY} <='],
    'a tab is a date to be checked': ['char(9, 10, 11, 12, 13, 32, 160)', 'char(32)'],
    'a received date that cannot be read is passed over': ['SELECT pb.variant_product_id, NULL, pb.expiry_date FROM product_batches pb WHERE', 'SELECT pb.variant_product_id, NULL, pb.expiry_date FROM product_batches pb WHERE 0 AND'],
    'a date of the product that cannot be read is passed over': ['SELECT p.id, NULL, p.expiry_date FROM products p WHERE', 'SELECT p.id, NULL, p.expiry_date FROM products p WHERE 0 AND'],
    'a far date hides one to be checked': ['WHERE d.day IS NULL OR d.day <=', 'WHERE 1 OR d.day <='],
    'a month 19 is a date': ["OR substr(${date}, 6, 2) NOT BETWEEN '01' AND '12'", ''],
    'dates to be checked come first': ['ORDER BY COALESCE(first.day, ${TODAY}) ASC', 'ORDER BY first.day ASC'],
    'received dates without stock count': ['s.batch_id = pb.id AND s.quantity > 0)', 's.batch_id = pb.id AND s.quantity >= 0)'],
    'pieces without a received date are forgotten': ['${PIECES} > ${DATED_PIECES} + 0.0001', '1 = 0'],
    'a received date without an expiry is forgotten': ['OR EXISTS (SELECT 1 FROM product_batches pb WHERE', 'OR 0 AND EXISTS (SELECT 1 FROM product_batches pb WHERE'],
    'the product date always counts': ['OR EXISTS (SELECT 1 FROM product_batches pb WHERE', 'OR 1 OR EXISTS (SELECT 1 FROM product_batches pb WHERE'],
    'a sold-out product is listed': ['${PIECES} > ${DATED_PIECES} + 0.0001', '${PIECES} >= ${DATED_PIECES}'],
    'a total that is behind hides the product': ['FROM branch_stock s WHERE s.product_id = p.id AND s.quantity > 0', 'FROM branch_stock s WHERE s.product_id = p.id AND s.quantity > 99'],
    'an impossible date is a date': ['${LOT_HAS_DAY} AND date(${LOT_DAY}) IS NOT NULL', '${LOT_HAS_DAY}'],
    'a long window is forgotten': ['p.expiry_alert_days > ${USUAL_DAYS}', 'p.expiry_alert_days > 100000'],
    'a short window is forgotten': ['WHERE d.day IS NULL OR d.day <= ${until}', 'WHERE d.day IS NULL OR d.day <= ${usual}'],
    'the latest date is shown': ['MIN(day) AS day', 'MAX(day) AS day'],
    'the last day is not in the window': ['`${LOT_DAY} <= ${usual}`', '`${LOT_DAY} < ${usual}`'],
    'an unreadable date is a date': ['var LOT_HAS_DAY = `pb.expiry_date ${DAY_PATTERN}`', 'var LOT_HAS_DAY = `pb.expiry_date IS NOT NULL`'],
  }
  for (const [label, edit] of Object.entries(CONTROLS)) {
    const wrong = await differences(await load(edit), 60, 11, true)
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (answer ${wrong.compared})`)
  }
  console.log('PASS test-expiry-alerts-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
