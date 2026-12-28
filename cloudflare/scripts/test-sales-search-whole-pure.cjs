// The Sales page's whole search (the list and the header figures) through the real routes on the real migration chain.
//
//   1. The list: a search over every sale first looks at the last weeks and only then at everything. On random shops, for every order, page and size, it answers the page that ONE plain statement over all
//      sales gives: also with sales without a date, equal dates and pages that the last weeks fill exactly or miss by one.
//   2. The header: the sales are found once. Whatever is written between finding them and reading their money (a payment, a return, a line, a new name, a new sale, a restore), the answer is that of ONE
//      moment: before the write, or after it. Never a sum of two moments.
//   3. The cost: the text is matched once for the header (it was twice), and once for a page that the last weeks fill.
//   4. Controls: plausible wrong versions, each caught by 1 or 2.
//
// Run: node scripts/test-sales-search-whole-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const { build, OPEN } = require('./harness/phone_route_slices.cjs')

const root = path.resolve(__dirname, '../src')
const db = openDb(loadAll())
const plain = build()
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } }
const ADMIN = { id: 1, username: 'admin', role_code: 'admin' }
let statements = [], afterFinding = null
const SEARCHES = /search_normalized/

function server(edits = []) {
  const modules = new Map(), reached = new Set()
  const load = (file) => {
    if (modules.has(file)) return modules.get(file).exports
    const mod = { exports: {} }; modules.set(file, mod)
    let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    for (const [name, from, to] of edits) if (file.replace(/\\/g, '/').endsWith(name)) { assert.equal(source.split(from).length, 2, `the edit must match once: ${from}`); source = source.replace(from, () => to); reached.add(from) }
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)((name) => {
      if (name === '../lib/auth') return { requireAuth: async (c, next) => { c.set('user', ADMIN); return next() } }
      if (name === '../lib/db' || name === './db') return { ...load(path.join(root, 'lib/db.ts')), getDb: () => ({ ...db,
        prepare: (sql) => { statements.push(sql); return db.prepare(sql) },
        batch: async (list) => {
          for (const { sql } of list) statements.push(sql)
          const results = await db.batch(list)
          if (afterFinding && list.some(({ sql }) => SEARCHES.test(sql))) { const write = afterFinding; afterFinding = null; write() }
          return results
        } }) }
      if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`))
      return require(name)
    }, mod, mod.exports)
    return mod.exports
  }
  const app = new Hono()
  app.onError((error, c) => c.json({ refused: error.message }, 503))
  app.route('/', load(path.join(root, 'routes/sales.ts')).default)
  for (const [, from] of edits) assert.ok(reached.has(from), from)
  const env = { DB: {}, CACHE: { get: async () => null, put: async () => {} } }
  return async (endpoint, query) => {
    statements = []
    const waits = [], response = await app.request(`http://local.test${endpoint}?${new URLSearchParams(query)}`, {}, env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
    await Promise.all(waits)
    return { status: response.status, json: await response.json() }
  }
}

let state = 7
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const WORDS = ['Cream', 'Serum', 'Balm', 'ក្រែម', 'Night'], CUSTOMERS = ['Dara', 'Sophea', 'Cream Lover', null]
const run = (sql, ...values) => db.prepare(sql).run(values)
const normalize = plain.match.normalizeSearchText

function fill() {
  seedStockFixture(db, () => {
    db.exec("DELETE FROM return_items; DELETE FROM returns; DELETE FROM sale_items; DELETE FROM sales; DELETE FROM sale_write_revisions; DELETE FROM products; INSERT OR IGNORE INTO branches (id, name) VALUES (1, 'Main')")
    for (let id = 1; id <= 12; id += 1) { const name = `${pick(WORDS)} ${id}`; run('INSERT INTO products (id, name, name_normalized, brand, barcode) VALUES (?,?,?,?,?)', id, name, normalize(name), pick(['Laneige', 'COSRX', null]), `88500${id}`) }
    for (let id = 1; id <= 90; id += 1) {
      // Many within the last weeks, some old, some at the same second, two without a date.
      const day = id % 40 === 0 ? null : new Date(Date.parse('2026-12-20T05:00:00Z') - Math.floor(rnd() * pick([3, 14, 40, 300])) * 864e5).toISOString().slice(0, 19).replace('T', ' ')
      const total = pick([10, 7.35, 3]), customer = pick(CUSTOMERS)
      run("INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, branch_name, customer_name, subtotal_usd, total_usd, amount_paid_usd, payment_method) VALUES (?,?,?,?,1,'B',?,?,?,?,'Cash')", id, `T-${id}`, day, pick(['completed', 'completed', 'awaiting_payment', 'cancelled']), customer, total, total, total)
      if (day === null) run('UPDATE sales SET created_at = NULL WHERE id = ?', id)
      for (let n = Math.floor(rnd() * 3); n >= 0; n -= 1) { const product = 1 + Math.floor(rnd() * 12); run('INSERT INTO sale_items (sale_id, product_id, product_name, quantity, applied_price_usd, total_usd) VALUES (?,?,?,1,1,1)', id, product, pick([`${pick(WORDS)} old name`, 'Item'])) }
    }
  })
}

const ORDERS = { date: 's.created_at', total: 'COALESCE(s.total_usd, 0)', customer: "COALESCE(s.customer_name, '') COLLATE NOCASE" }
function wholeList({ search, searchMode, page, limit, sortBy, sortDir }) {
  const params = {}, where = plain.buildSalesSearchWhere({ search, searchMode }, params, OPEN), dir = sortDir === 'asc' ? 'ASC' : 'DESC'
  return db.prepare(`SELECT s.id FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE ${where} ORDER BY ${ORDERS[sortBy]} ${dir}, s.id ${dir} LIMIT ${limit} OFFSET ${(page - 1) * limit}`).all(params).map((row) => row.id)
}
const QUERIES = ['cream', 'serum', 'balm', 'ក្រែម', 'dara', 'T-7', '88500', 'laneige', 'cream night', 'cream night balm serum', 'zzz', 'old name', 'cream, dara', 'serum, sophea', 'balm, dara']
async function lists(get, shops, queries = QUERIES) {
  const found = { compared: 0, different: 0, rows: 0, near: 0, whole: 0, late: 0, either: 0 }
  for (let shop = 0; shop < shops; shop += 1) {
    fill()
    for (let n = 0; n < 60; n += 1) {
      const query = { search: pick(queries), page: pick([1, 1, 1, 2, 3, 5]), limit: pick([1, 5, 10, 20, 50]), sortBy: pick(['date', 'date', 'date', 'total', 'customer']), sortDir: pick(['desc', 'desc', 'asc']) }
      if (query.search.includes(',') && n % 2) query.searchMode = 'OR'
      const { status, json } = await get('/', query), right = wholeList(query)
      assert.equal(status, 200, JSON.stringify(json))
      const searches = statements.filter((sql) => SEARCHES.test(sql) && /LIMIT @limit/.test(sql)).length
      if (query.search.split(' ').length > 3) assert.equal(searches, 1, 'four words: the plain form, once')
      else if (query.sortBy === 'date' && query.sortDir === 'desc') { if (query.page > 4) { assert.equal(searches, 1, 'a late page looks once'); found.late += 1 } else if (searches === 1) { found.near += 1; assert.equal(right.length, query.limit) } else found.whole += 1 }
      found.compared += 1; found.rows += right.length; if (query.searchMode) found.either += 1
      if (JSON.stringify(json.map((sale) => sale.id)) !== JSON.stringify(right)) found.different += 1
    }
  }
  return found
}

// What can be written between finding the sales and reading their money. Each write is one transaction, as the routes write.
const inOne = (...writes) => () => db.exec(['BEGIN', ...writes, 'COMMIT'].join(';'))
const WRITES = {
  'a found sale is paid less': inOne("UPDATE sales SET total_usd = total_usd - 1, subtotal_usd = subtotal_usd - 1, amount_paid_usd = amount_paid_usd - 1 WHERE id IN (SELECT sale_id FROM sale_items WHERE product_name LIKE 'Cream%')"),
  'a sale leaves the search with its line and its money': inOne("UPDATE sales SET customer_name = 'Dara', total_usd = total_usd + 2, subtotal_usd = subtotal_usd + 2 WHERE customer_name = 'Cream Lover'", "DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE customer_name = 'Dara')"),
  'goods come back': inOne("INSERT INTO returns (sale_id, status, return_scope, total_refund_usd) SELECT id, 'completed', 'customer', 1 FROM sales WHERE customer_name = 'Cream Lover' AND sale_status = 'completed'"),
  'a return is cancelled': inOne("UPDATE returns SET status = 'cancelled' WHERE id IN (SELECT MIN(id) FROM returns)"),
  'a sale is cancelled': inOne("UPDATE sales SET sale_status = 'cancelled' WHERE customer_name = 'Cream Lover'"),
  'another sale joins the search': inOne("UPDATE sales SET customer_name = 'Cream Lover' WHERE customer_name = 'Dara'"),
  'a sale joins, another one changes': inOne("UPDATE sales SET customer_name = 'Cream Lover' WHERE id = (SELECT MIN(id) FROM sales WHERE customer_name = 'Dara')", "UPDATE sales SET total_usd = total_usd + 5, subtotal_usd = subtotal_usd + 5 WHERE id = (SELECT MAX(id) FROM sales WHERE customer_name = 'Cream Lover')"),
  'a new sale': inOne("INSERT INTO sales (receipt_number, created_at, sale_status, branch_id, branch_name, customer_name, subtotal_usd, total_usd, amount_paid_usd, payment_method) VALUES ('T-900','2026-12-20 06:00:00','completed',1,'B','Cream Lover',4,4,4,'Cash')"),
  'a restore puts other names and money in place': () => seedStockFixture(db, () => {
    db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('maintenance', '{\"mode\":\"restore\"}')")
    db.exec("UPDATE sales SET total_usd = 1, subtotal_usd = 1, amount_paid_usd = 1, customer_name = CASE customer_name WHEN 'Dara' THEN 'Cream Lover' WHEN 'Cream Lover' THEN 'Dara' ELSE customer_name END; DELETE FROM system_flags WHERE key = 'maintenance'; UPDATE system_flags SET value = lower(hex(randomblob(16))) WHERE key = 'data_epoch'")
  }),
}
async function headers(get, shops) {
  const found = { compared: 0, mixed: 0, moved: 0, before: 0, after: 0, refused: 0 }
  for (let shop = 0; shop < shops; shop += 1) for (const [label, write] of Object.entries(WRITES)) for (const search of ['cream', 'cream lover', 'zzz']) {
    fill()
    db.exec("INSERT INTO returns (sale_id, status, return_scope, total_refund_usd) SELECT id, 'completed', 'customer', 2 FROM sales WHERE sale_status = 'completed' AND id % 5 = 0")
    const query = { search }, before = await get('/stats', query)
    assert.equal(before.status, 200, JSON.stringify(before.json))
    afterFinding = write
    const answer = await get('/stats', query)
    assert.equal(afterFinding, null, `${label}: the write took place`)
    const after = await get('/stats', query), text = JSON.stringify(answer.json)
    found.compared += 1
    if (JSON.stringify(before.json) !== JSON.stringify(after.json)) found.moved += 1
    if (answer.status !== 200) found.refused += 1
    else if (text === JSON.stringify(before.json)) found.before += 1
    else if (text === JSON.stringify(after.json)) found.after += 1
    else found.mixed += 1
  }
  return found
}

const SALES = 'routes/sales.ts', KERNEL = 'lib/salesAnalytics.ts'
const LIST_CONTROLS = {
  'a page that is not full is taken for the page': [[SALES, 'if (near.length === limit) return near', 'if (near.length) return near']],
  'the last weeks serve every order': [[SALES, 'if (sortExpression === sortExpressions.date && page', 'if (page']],
  'the last weeks serve the oldest first': [[SALES, "(sortExpression === sortExpressions.date && sortDirection === 'ASC') || ", '']],
  'either word, without its brackets': [[SALES, "&& mode === 'OR' ? `(${joined})` : joined", '&& false ? joined : joined']],
  'the page number is lost': [[SALES, 'const values: Record<string, unknown> = { ...baseParams, limit, offset }', 'const values: Record<string, unknown> = { ...baseParams, limit, offset: 0 }']],
}
const HEADER_CONTROLS = {
  'nothing is compared after the read': [[KERNEL, 'await reportScopeMark(env, pinned.ids) === pinned.mark) return report', 'true) return report']],
  'only the found sales are compared, not their revisions': [[KERNEL, 'const revisions = rows.reduce((sum, row) => sum + Number(row.revision), 0)', 'const revisions = rows.length'], [KERNEL, 'COALESCE(SUM(v.revision), 0) AS revisions', 'COUNT(*) AS revisions']],
  'a restore is not seen': [[KERNEL, "const REPORT_SCOPE_STATE_SQL = \"COALESCE((SELECT value FROM system_flags WHERE key='data_epoch'),'') || '|' || COALESCE((SELECT value FROM system_flags WHERE key='maintenance'),'')\"", 'const REPORT_SCOPE_STATE_SQL = "\'\'"']],
}

async function main() {
  const get = server()
  const list = await lists(get, 8)
  assert.equal(list.different, 0, JSON.stringify(list))
  assert.ok(list.near > 40 && list.whole > 40 && list.rows > 1000 && list.late > 10 && list.either > 8, JSON.stringify(list))
  console.log(`ok  ${list.compared} pages are those of one plain statement (${list.near} from the last weeks alone, ${list.whole} looked at every sale)`)
  const header = await headers(get, 3)
  assert.equal(header.mixed + header.refused, 0, JSON.stringify(header))
  assert.ok(header.moved > 20 && header.after > 15 && header.before > 15, JSON.stringify(header))
  console.log(`ok  ${header.compared} header answers with a write in between: ${header.before} of the moment before, ${header.after} of the moment after, none mixed (${header.moved} writes changed the figures)`)
  fill()
  assert.equal((await get('/stats', { search: 'cream' })).status, 200)
  assert.equal(statements.filter((sql) => SEARCHES.test(sql)).length, 1, 'the text is matched once for the header')
  console.log('ok  the header matches the text once')
  for (const [label, edits] of Object.entries(LIST_CONTROLS)) {
    const wrong = await lists(server(edits), 4, /either word/.test(label) ? QUERIES.filter((search) => search.includes(',')) : QUERIES).catch((error) => ({ different: 1, error: error.message }))
    assert.ok(wrong.different > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.different} pages)`)
  }
  for (const [label, edits] of Object.entries(HEADER_CONTROLS)) {
    const wrong = await headers(server(edits), 1)
    assert.ok(wrong.mixed > 0, `control not caught: ${label} ${JSON.stringify(wrong)}`)
    console.log(`ok  control caught: ${label} (${wrong.mixed} answers of two moments)`)
  }
  console.log('PASS test-sales-search-whole-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
