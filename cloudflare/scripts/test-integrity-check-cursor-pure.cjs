// F29 B6: GET /api/system/verify-integrity as a walk of short requests (lib/dataIntegrity.ts runIntegrityPart) plus migration 0326.
//
// Against every migration applied verbatim (node:sqlite) this proves:
//   1. SAME ANSWER: for chunk sizes from 1 sale/product up to "everything", the answers of one walk, folded by assembleIntegrityWalk, deep-equal the answer
//      runDataIntegrityCheck(env, false) gives on the same data (the old single request), on a clean database and on a dirty one: return tags wrong in the
//      first, middle and last chunk, a retired status word, a negative branch stock row, products whose total is wrong, NULL-cost lines, NULL-cost movements
//      of type sale and return (counted) and of type add (not counted).
//   2. THE WALK REACHES THE END: one bad row only in the LAST chunk of each walked part flips the verdict; every earlier request of that part answers clean;
//      the request count is the chunk count; the last answer says next = null and every other answer names the next step.
//   3. THE COUNTS READ THROUGH THE PARTIAL INDEXES, the walked statements seek an id range, the negative rows seek by branch: by EXPLAIN QUERY PLAN with and
//      without ANALYZE. As a control, the same count on a schema without the partial indexes does scan.
//   4. The request parameters: no parameters answer the first part; unknown part, a non-numeric or negative cursor, a cursor on the counts part are refused.
//   5. MUTANTS: each of four breakages of the library (an off-by-one chunk bound, a walk that stops after the first chunk, a count that no longer matches the index
//      predicate, a negatives statement that ignores one branch) turns a named check red.
//
// Run: node scripts/test-integrity-check-cursor-pure.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const SRC = path.join(__dirname, '..', 'src')
const migrations = loadAll()

function loadLib(cdbHolder, mutate) {
  const filename = path.join(SRC, 'lib/dataIntegrity.ts')
  let source = fs.readFileSync(filename, 'utf8').replace(/\r\n/g, '\n')
  if (mutate) {
    const mutated = mutate(source)
    assert.notEqual(mutated, source, 'the mutant changed the library source')
    source = mutated
  }
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const overrides = {
    './stockTransaction': { executeStockTransaction: async () => {} },
    './db': { getDb: () => cdbHolder.db },
    './productStockGuard': { assertProductsActive: async () => {}, productStockGuardError: () => null, productStockGuardStatement: () => ({ sql: 'SELECT 1' }) },
  }
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => {
    if (Object.hasOwn(overrides, name)) return overrides[name]
    if (name.startsWith('.')) throw new Error(`unexpected dependency ${name}`)
    return require(name)
  }, mod, mod.exports)
  return mod.exports
}

function adapter(d1, seen) {
  return {
    prepare(sql) {
      if (seen) seen.push(sql)
      const statement = d1.prepare(sql)
      return {
        get: async (params) => statement.get(params || {}) ?? null,
        all: async (params) => statement.all(params || {}),
        run: async (params) => statement.run(params || {}),
      }
    },
    batch: (statements) => d1.batch(statements),
  }
}

const SALES = 20
const PRODUCTS = 10

// Clean: every sale one line, every product's stock equal to its branch total. `dirty(db)` then breaks rows.
function build({ dirty, sales = SALES, products = PRODUCTS, migrationSqls = migrations } = {}) {
  const d1 = openDb(migrationSqls)
  const raw = d1.db
  raw.exec("INSERT INTO branches (id, name) VALUES (1, 'A'), (2, 'B')")
  const sale = raw.prepare("INSERT INTO sales (id, sale_status, return_state) VALUES (?, 'completed', NULL)")
  const line = raw.prepare('INSERT INTO sale_items (id, sale_id, product_id, quantity, returned_quantity, cost_price_usd) VALUES (?, ?, 1, 2, 0, 1.5)')
  for (let id = 1; id <= sales; id += 1) { sale.run(id); line.run(id, id) }
  seedStockFixture(raw, () => {
    const product = raw.prepare('INSERT INTO products (id, name, stock_quantity, is_active, is_group) VALUES (?, ?, ?, 1, 0)')
    const stock = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)')
    for (let id = 1; id <= products; id += 1) { product.run(id, `P${id}`, id + 1); stock.run(id, 1, id); stock.run(id, 2, 1) }
  })
  if (dirty) dirty(raw)
  return d1
}

function breakStock(raw, fn) { seedStockFixture(raw, () => fn(raw)) }

const dirtyFixture = (raw) => {
  raw.exec("UPDATE sales SET return_state = 'full' WHERE id = 2")
  raw.exec("INSERT INTO returns (id, sale_id, status, return_scope) VALUES (91, 9, 'completed', 'customer')")
  raw.exec('INSERT INTO return_items (id, return_id, sale_item_id, product_id, quantity) VALUES (91, 91, 9, 1, 1)')
  raw.exec("UPDATE sales SET sale_status = 'returned' WHERE id = 14")
  raw.exec("UPDATE sales SET return_state = 'partial' WHERE id = 20")
  raw.exec('UPDATE sale_items SET cost_price_usd = NULL WHERE id IN (3, 17)')
  raw.exec("INSERT INTO inventory_movements (id, product_id, movement_type, unit_cost_usd) VALUES (1, 1, 'sale', NULL), (2, 1, 'return', NULL), (3, 1, 'add', NULL), (4, 1, 'sale', 2), (5, 1, 'sale', NULL)")
  breakStock(raw, () => {
    raw.exec('UPDATE products SET stock_quantity = 99 WHERE id IN (3, 10)')
    raw.exec('PRAGMA ignore_check_constraints = ON')
    raw.exec('UPDATE branch_stock SET quantity = -2 WHERE product_id = 6 AND branch_id = 2')
    raw.exec('PRAGMA ignore_check_constraints = OFF')
    raw.exec('UPDATE products SET stock_quantity = 7 WHERE id = 6')
  })
}

async function walk(lib, d1, sizes) {
  const answers = []
  let cursor = lib.parseIntegrityCursor(undefined, undefined)
  for (let guard = 0; cursor && guard < 500; guard += 1) {
    const answer = await lib.runIntegrityPart({}, cursor, sizes)
    answers.push(answer)
    cursor = answer.next
  }
  return answers
}

const withoutTime = (value) => { const copy = { ...value }; delete copy.timestamp; return copy }

async function libFor(d1, mutate, seen) {
  const holder = { db: adapter(d1, seen) }
  return loadLib(holder, mutate)
}

// Check set 1 and 2 against a library; throws on the first failure.
async function sameAnswerAndEnd(mutate) {
  for (const [label, dirty] of [['clean', null], ['dirty', dirtyFixture]]) {
    const d1 = build({ dirty })
    const lib = await libFor(d1, mutate)
    const old = await lib.runDataIntegrityCheck({}, false)
    assert.equal(old.healthy, label === 'clean', `${label}: the old single request reads the fixture as expected`)
    for (const [sales, products] of [[1, 1], [3, 2], [7, 4], [5, 3], [SALES, PRODUCTS], [100000, 100000]]) {
      const answers = await walk(lib, d1, { salesPerRequest: sales, productsPerRequest: products })
      assert.deepEqual(withoutTime(lib.assembleIntegrityWalk(answers)), withoutTime(old), `${label}: walk with ${sales} sales and ${products} products per request equals the single request`)
      const parts = answers.map((a) => a.part)
      assert.equal(parts.filter((p) => p === 'counts').length, 1)
      assert.equal(parts.filter((p) => p === 'returnState').length, Math.ceil(SALES / sales), `${label}: one returnState request per sales chunk`)
      assert.equal(parts.filter((p) => p === 'stockSum').length, Math.ceil(PRODUCTS / products), `${label}: one stockSum request per products chunk`)
      assert.equal(answers[answers.length - 1].next, null)
      assert.ok(answers.slice(0, -1).every((a) => a.next && typeof a.next.part === 'string'))
      assert.ok(answers.slice(0, -1).every((a) => a.complete === false), `${label}: every answer with a next step says complete: false`)
      assert.equal(answers[answers.length - 1].complete, true, `${label}: only the final answer says complete: true`)
      assert.equal(answers.filter((a) => a.complete).length, 1)
    }
  }
}

const GAP_SALES = [4, 5, 6, 11, 12, 13, 16]
const GAP_PRODUCTS = [4, 5, 8]
const gapFixture = (raw) => {
  dirtyFixture(raw)
  raw.exec(`DELETE FROM sale_items WHERE sale_id IN (${GAP_SALES.join(',')})`)
  raw.exec(`DELETE FROM sales WHERE id IN (${GAP_SALES.join(',')})`)
  breakStock(raw, () => {
    raw.exec(`DELETE FROM branch_stock WHERE product_id IN (${GAP_PRODUCTS.join(',')})`)
    raw.exec(`UPDATE products SET stock_quantity = 0 WHERE id IN (${GAP_PRODUCTS.join(",")})`)
    raw.exec(`DELETE FROM products WHERE id IN (${GAP_PRODUCTS.join(',')})`)
  })
}

// Ids with holes: chunks hold N existing rows, not N ids, and the union still equals the old answer.
async function gaps(mutate) {
  const salesLeft = SALES - GAP_SALES.length
  const productsLeft = PRODUCTS - GAP_PRODUCTS.length
  const d1 = build({ dirty: gapFixture })
  const lib = await libFor(d1, mutate)
  const old = await lib.runDataIntegrityCheck({}, false)
  assert.equal(old.healthy, false, 'gaps: the old single request still finds the dirty rows')
  assert.ok(old.errors.some((line) => /Sale 20:/.test(line)) && old.errors.some((line) => /Product 10:/.test(line)), 'gaps: rows past the holes are still read')
  for (const [sales, products] of [[1, 1], [2, 2], [3, 2], [4, 3], [salesLeft, productsLeft], [100000, 100000]]) {
    const answers = await walk(lib, d1, { salesPerRequest: sales, productsPerRequest: products })
    assert.deepEqual(withoutTime(lib.assembleIntegrityWalk(answers)), withoutTime(old), `gaps: walk with ${sales} sales and ${products} products per request equals the single request`)
    const count = (part) => answers.filter((a) => a.part === part).length
    assert.equal(count('returnState'), Math.ceil(salesLeft / sales), `gaps: ${sales} sales per request is ${Math.ceil(salesLeft / sales)} requests over ${salesLeft} rows`)
    assert.equal(count('stockSum'), Math.ceil(productsLeft / products), `gaps: ${products} products per request is ${Math.ceil(productsLeft / products)} requests over ${productsLeft} rows`)
  }
}

// N rows with chunk size N: the last chunk ends on the last row, rowsRemain says no, so there is no empty extra request and no wrong next.
async function boundary(mutate) {
  const d1 = build({ dirty: dirtyFixture })
  const lib = await libFor(d1, mutate)
  const old = await lib.runDataIntegrityCheck({}, false)
  for (const [sales, products, requests] of [[SALES, PRODUCTS, 3], [SALES / 2, PRODUCTS / 2, 5], [SALES / 4, PRODUCTS / 5, 10]]) {
    const answers = await walk(lib, d1, { salesPerRequest: sales, productsPerRequest: products })
    assert.equal(answers.length, requests, `boundary: ${sales}/${products} per request is exactly ${requests} requests, none empty`)
    assert.deepEqual(withoutTime(lib.assembleIntegrityWalk(answers)), withoutTime(old))
    const lastSales = answers.filter((a) => a.part === 'returnState').pop()
    assert.deepEqual(lastSales.next, { part: 'stockSum', after: 0 }, 'boundary: the last sales request hands over to stockSum')
    const lastProducts = answers[answers.length - 1]
    assert.equal(lastProducts.part, 'stockSum')
    assert.equal(lastProducts.next, null)
    assert.equal(lastProducts.complete, true)
    assert.equal(lastProducts.after, PRODUCTS - products, 'boundary: the final request starts at the last full chunk, not past the end')
  }
}

async function lastChunkOnly(mutate) {
  const cases = [
    ['returnState', (raw) => raw.exec(`UPDATE sales SET return_state = 'partial' WHERE id = ${SALES}`), { salesPerRequest: 5, productsPerRequest: 100 }, /Sale 20: return tag mismatched from partial to none/],
    ['stockSum', (raw) => breakStock(raw, () => raw.exec(`UPDATE products SET stock_quantity = 99 WHERE id = ${PRODUCTS}`)), { salesPerRequest: 100, productsPerRequest: 4 }, /Product 10: stock mismatched from 99 to 11/],
  ]
  const cleanD1 = build()
  const cleanLib = await libFor(cleanD1, mutate)
  const cleanAnswers = await walk(cleanLib, cleanD1, { salesPerRequest: 5, productsPerRequest: 4 })
  assert.equal(cleanLib.assembleIntegrityWalk(cleanAnswers).healthy, true, 'a clean database is verified, as before')
  for (const [part, breakIt, sizes, finding] of cases) {
    const d1 = build({ dirty: breakIt })
    const lib = await libFor(d1, mutate)
    const answers = await walk(lib, d1, sizes)
    const verdict = lib.assembleIntegrityWalk(answers)
    assert.equal(verdict.healthy, false, `${part}: a bad row only in the last chunk flips the verdict`)
    assert.ok(verdict.errors.some((line) => finding.test(line)), `${part}: the finding names the row (got ${JSON.stringify(verdict.errors)})`)
    const ofPart = answers.filter((a) => a.part === part)
    assert.ok(ofPart.slice(0, -1).every((a) => a.errors.length === 0), `${part}: every earlier chunk is clean`)
    assert.equal(ofPart[ofPart.length - 1].errors.length, 1, `${part}: only the last chunk carries the finding`)
  }
}

async function plans(mutateMigrations) {
  const sqls = mutateMigrations ? mutateMigrations(migrations) : migrations
  for (const analyze of [false, true]) {
    const d1 = build({ dirty: dirtyFixture, migrationSqls: sqls })
    if (analyze) d1.db.exec('ANALYZE')
    const seen = []
    const lib = await libFor(d1, null, seen)
    await walk(lib, d1, { salesPerRequest: 6, productsPerRequest: 4 })
    const plan = (sql, params) => d1.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params).map((row) => row.detail)
    const find = (re) => { const hit = seen.find((sql) => re.test(sql)); assert.ok(hit, `statement ${re} was issued`); return hit }
    const label = analyze ? 'with ANALYZE' : 'without ANALYZE'
    const items = plan(find(/FROM sale_items WHERE cost_price_usd IS NULL/), {})
    assert.ok(items.some((d) => /USING (COVERING )?INDEX idx_sale_items_unknown_cost/.test(d)) && !items.some((d) => /^SCAN sale_items\b(?! USING)/.test(d)), `${label}: unknown-cost lines counted through the partial index (${items.join(' | ')})`)
    const moves = plan(find(/FROM inventory_movements\s+WHERE unit_cost_usd IS NULL/), {})
    assert.ok(moves.some((d) => /USING (COVERING )?INDEX idx_inventory_movements_unknown_cost/.test(d)), `${label}: unknown-cost movements counted through the partial index (${moves.join(' | ')})`)
    const negatives = plan(find(/FROM branch_stock INDEXED BY/), {})
    assert.ok(negatives.some((d) => /SEARCH branch_stock USING (COVERING )?INDEX idx_branch_stock_branch_qty_product_pg \(branch_id=\? AND quantity<\?\)/.test(d)), `${label}: negative stock sought by branch (${negatives.join(' | ')})`)
    const sales = plan(find(/WHERE COALESCE\(s\.sale_status, 'completed'\) != 'cancelled' AND s\.id > @after/), { after: 0, hi: 6 })
    assert.ok(sales.some((d) => /SEARCH s USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<=?\?\)/.test(d)), `${label}: sales walked by id range (${sales.join(' | ')})`)
    const products = plan(find(/WHERE p\.id > @after AND p\.id <= @hi/), { after: 0, hi: 4 })
    assert.ok(products.some((d) => /SEARCH p USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<=?\?\)/.test(d)), `${label}: products walked by id range (${products.join(' | ')})`)
  }
}

async function parameters(mutate) {
  const lib = loadLib({ db: null }, mutate)
  assert.deepEqual(lib.parseIntegrityCursor(undefined, undefined), { part: 'counts', after: 0 })
  assert.deepEqual(lib.parseIntegrityCursor('', ''), { part: 'counts', after: 0 })
  assert.deepEqual(lib.parseIntegrityCursor('returnState', '120'), { part: 'returnState', after: 120 })
  assert.deepEqual(lib.parseIntegrityCursor('stockSum', undefined), { part: 'stockSum', after: 0 })
  for (const [part, after] of [['other', '0'], ['returnState', '-1'], ['returnState', '1.5'], ['returnState', 'abc'], ['counts', '5'], [undefined, '5'], ['stockSum', '1e3']]) {
    assert.equal(lib.parseIntegrityCursor(part, after), null, `refused: part=${part} after=${after}`)
  }
}

async function main() {
  let passed = 0
  const step = async (name, fn) => { await fn(); passed += 1; console.log('PASS', name) }
  await step('same answer as the single request, every chunk size, clean and dirty; the walk reaches the end', () => sameAnswerAndEnd(null))
  await step('one bad row only in the last chunk of each walked part flips the verdict', () => lastChunkOnly(null))
  await step('plans: partial indexes for the counts, id ranges for the walks, branch seek for the negatives (both passes)', () => plans(null))
  await step('ids with gaps: chunks straddle holes and the union equals the single request', () => gaps(null))
  await step('walk ending exactly on a chunk boundary: no empty extra request', () => boundary(null))
  await step('request parameters', () => parameters(null))

  const mutants = [
    ['an off-by-one chunk bound (products id < hi) skips the last product of every chunk', (s) => s.replace('WHERE p.id > @after AND p.id <= @hi', 'WHERE p.id > @after AND p.id < @hi'), (m) => sameAnswerAndEnd(m)],
    ['a walk that stops after the first chunk never reaches a last-chunk row', (s) => s.replace("(await rowsRemain(db, 'sales', hi)) ? { part: 'returnState', after: hi } : { part: 'stockSum', after: 0 }", "{ part: 'stockSum', after: 0 }"), (m) => lastChunkOnly(m)],
    ['a negatives statement that ignores branch 2 misses its row', (s) => s.replace('WHERE branch_id IN (SELECT id FROM branches) AND quantity < 0', 'WHERE branch_id IN (SELECT id FROM branches WHERE id < 2) AND quantity < 0'), (m) => sameAnswerAndEnd(m)],
    ['a chunk end by id arithmetic instead of by existing rows turns gap chunks into empty requests', (s) => s.replace('SELECT MAX(id) AS hi FROM (SELECT id FROM ${table} WHERE id > @after ORDER BY id LIMIT @size)', 'SELECT @after + @size AS hi'), (m) => gaps(m)],
    ['a rowsRemain that counts the boundary row adds an empty extra request', (s) => s.replace('WHERE id > @hi LIMIT 1', 'WHERE id >= @hi LIMIT 1'), (m) => boundary(m)],
    ['a returnState answer that says complete: true while a next step exists', (s) => s.replace('complete: next === null, errors: finding.errors, repairs: finding.repairs, saleStatus', 'complete: true, errors: finding.errors, repairs: finding.repairs, saleStatus'), (m) => sameAnswerAndEnd(m)],
    ['a final answer that says complete: false', (s) => s.replace('complete: next === null, errors: finding.errors, repairs: finding.repairs, stock: finding', 'complete: false, errors: finding.errors, repairs: finding.repairs, stock: finding'), (m) => sameAnswerAndEnd(m)],
    ['a cursor parser that accepts a negative or fractional cursor', (s) => s.replace('/^\\d{1,15}$/', '/^-?[\\d.]{1,15}$/'), (m) => parameters(m)],
  ]
  for (const [name, mutate, check] of mutants) {
    await step(`mutant is caught: ${name}`, async () => {
      let red = false
      try { await check(mutate) } catch (error) { red = true; if (error && error.code !== 'ERR_ASSERTION') throw error }
      assert.ok(red, 'the mutant must turn the check red')
    })
  }
  await step('mutant is caught: a count whose predicate no longer matches the index scans the table', async () => {
    let red = false
    try {
      await plans((sqls) => sqls.map((sql) => sql.replace('WHERE cost_price_usd IS NULL;', 'WHERE cost_price_usd IS NULL AND id > 0;')))
    } catch (error) { red = true; if (error && error.code !== 'ERR_ASSERTION') throw error }
    assert.ok(red, 'a predicate that differs from the statement turns the plan check red')
  })
  await step('control: without the partial indexes the same count scans the table', async () => {
    const d1 = build({ migrationSqls: migrations.map((sql) => sql.replace(/CREATE INDEX IF NOT EXISTS idx_(sale_items|inventory_movements)_unknown_cost[^;]*;/g, '')) })
    const plan = d1.db.prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM sale_items WHERE cost_price_usd IS NULL').all().map((row) => row.detail)
    assert.ok(plan.some((d) => /^SCAN sale_items/.test(d)), plan.join(' | '))
  })
  console.log(`PASS ${passed} checks`)
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
