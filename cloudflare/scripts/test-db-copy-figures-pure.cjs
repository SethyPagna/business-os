'use strict'
// The second check of the database copy (src/lib/dbFigures.ts), which does not use the copy's page statement.
// Checks, and what each rejects:
//  1. Every shop figure reads tables and columns that exist, and none is named as a table (a failure names one or the other).
//  2. Equal databases with whole numbers at the 64-bit limit, 0.1 + 0.2, infinity, NUL in text, blobs, Khmer and empty
//     tables differ nowhere.
//  3. One change on the new database names the table or figure that holds it: stock moved between branches, amounts
//     swapped between months, a debt moved to another customer, two rows that trade a value, a riel figure of a shift.
//  4. A table over 50,000 rows is read in parts of at most 50,000, and a difference in any part is found; a table too wide
//     for one statement is compared whole.
// Run: node scripts/test-db-copy-figures-pure.cjs
const assert = require('node:assert/strict')
const util = require('node:util')
const { DatabaseSync } = require('node:sqlite')
const { loadDbCopy, loadDbCopyWith } = require('./harness/db_copy_load.cjs')
const { world, migrated, seed, seedShop, permitted, drive, SEARCH_TERMS } = require('./harness/db_copy_world.cjs')
const { d1Over } = require('./harness/db_backend_world.cjs')

const core = loadDbCopy()
const driver = (db) => core.createD1Driver(d1Over(db))
const tablesOf = (db) => core.planSchema(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()).tables
const copiedTables = (db) => tablesOf(db).filter((table) => table.cls === 'copy').map((table) => table.name)

async function parts(source, target, table) {
  const found = []
  let after = null
  do {
    const part = await core.compareTablePart(source, target, table, after)
    found.push(part)
    after = part.next
  } while (after !== null)
  return found
}

/** The names of every table and shop figure on which the two databases differ. */
async function differing(data, target) {
  const names = []
  for (const table of copiedTables(data)) if ((await parts(driver(data), driver(target), table)).some((part) => !part.same)) names.push(table)
  for (const figure of core.SHOP_FIGURES) if (!await core.compareShopFigure(driver(data), driver(target), figure)) names.push(figure.name)
  return names
}

/** A change to the copy as a fault would make it: no trigger follows it. */
function quietly(db, sql) {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger'").all()
  for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`)
  db.exec(sql)
  for (const trigger of triggers) db.exec(trigger.sql)
}

const EDGES = [
  "INSERT INTO inventory_movements(id, product_id, reference_id, quantity, unit_cost_usd) VALUES (990101, 991001, 9223372036854775807, 0.1 + 0.2, 1e999), (990102, 991001, -9223372036854775807 - 1, -0.0, -1e999)",
  "INSERT INTO settings(key, value) VALUES ('copy_nul_khmer', 'ខ្មែរ' || char(0) || 'x'), ('copy_blob_empty', x'')",
]

const shopWorld = () => {
  const w = world({ source: seedShop(seed(migrated())) })
  permitted(w.data, () => { for (const sql of EDGES) w.data.exec(sql) })
  return w
}

async function copied() {
  const w = shopWorld()
  await w.core.createCopyJob(w.ends(), { jobId: w.jobId, searchTerms: SEARCH_TERMS })
  const { outcome } = await drive(w.core, w.ends, w.jobId)
  const { job } = await w.core.readCopyJob(w.ends().target, w.jobId)
  assert.equal(outcome, 'verified', JSON.stringify(job.failure))
  return { w, job }
}

function names() {
  const db = migrated()
  assert.ok(core.SHOP_FIGURES.length >= 15)
  const all = core.SHOP_FIGURES.map((figure) => figure.name)
  assert.equal(new Set(all).size, all.length, 'no two figures share a name')
  const tables = new Set(tablesOf(db).map((table) => table.name))
  assert.deepEqual(all.filter((name) => tables.has(name)), [], 'a figure named as a table')
  const unreadable = (database) => core.SHOP_FIGURES.filter((figure) => {
    // A quoted unknown name would be read as text, not refused.
    assert.ok(!figure.sql.includes('"'), figure.name)
    try { database.prepare(figure.sql); return false } catch { return true }
  }).map((figure) => figure.name)
  assert.deepEqual(unreadable(db), [], 'a figure names a table or column that does not exist')
  db.exec('ALTER TABLE fees RENAME COLUMN amount_khr TO amount_riel')
  assert.deepEqual(unreadable(db), ['expenses_by_type'], 'control: a renamed column is found')
  console.log(`PASS ${all.length} shop figures, each over columns that exist`)
}

async function figures() {
  const { w } = await copied()
  const data = w.data
  const target = w.target
  assert.ok(data.prepare('SELECT count(*) AS n FROM units').get().n === 0, 'control: an empty table is compared')
  assert.deepEqual(await differing(data, target), [], 'equal databases')
  for (const figure of core.SHOP_FIGURES) assert.ok(data.prepare(figure.sql).all().some((row) => Object.values(row).some((value) => value !== null && value !== 0 && value !== '0')), `${figure.name}: the seed holds nothing for it`)
  console.log('PASS equal databases with edge values differ nowhere')
  data.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('core_invariants_build', '{}'), ('database_move_live', 'x')")
  assert.deepEqual(await differing(data, target), [], 'the rows the copy leaves out by name are left out here')
  data.exec("DELETE FROM system_flags WHERE key IN ('core_invariants_build', 'database_move_live')")
  console.log('PASS the rows one database keeps for itself are not compared')

  const reported = async (label, sql, undo, expected, absent = []) => {
    quietly(target, sql)
    const found = await differing(data, target)
    for (const name of expected) assert.ok(found.includes(name), `${label}: ${name} is not named (${found})`)
    for (const name of absent) assert.ok(!found.includes(name), `${label}: control, ${name} should be equal (${found})`)
    quietly(target, undo)
    assert.deepEqual(await differing(data, target), [], `${label}: undone`)
    console.log(`PASS named: ${label} (${expected.join(', ')})`)
  }
  await reported('an amount changed by one ten-thousandth', 'UPDATE fees SET amount_usd = amount_usd + 0.0001 WHERE id = 990001', 'UPDATE fees SET amount_usd = 100 WHERE id = 990001', ['fees', 'expenses_by_type'])
  await reported('one row more', "INSERT INTO fees(id, fee_type, amount_usd, amount_khr, fee_date) VALUES (990009, 'expense', 0, 0, '2026-01-01')", 'DELETE FROM fees WHERE id = 990009', ['fees', 'expenses_by_type'])
  await reported('one row fewer', 'DELETE FROM sale_items WHERE id = 990005', 'INSERT INTO sale_items(id, sale_id, product_id, quantity, total_usd, total_khr, branch_id) VALUES (990005, 990005, 991002, 1, 7.75, 31000, 990001)', ['sale_items', 'sale_lines_by_month'])
  const move = (from, to, amount) => `UPDATE branch_stock SET quantity = quantity - ${amount} WHERE product_id = 991001 AND branch_id = ${from}; UPDATE branch_stock SET quantity = quantity + ${amount} WHERE product_id = 991001 AND branch_id = ${to}`
  await reported('stock moved from one branch to another', move(990001, 990002, 3), move(990002, 990001, 3), ['stock_by_branch', 'stock_ledgers_differ'])
  await reported('the riel opening float of a shift changed', 'UPDATE shift_sessions SET opening_float_khr = 4000 WHERE id = 990001', 'UPDATE shift_sessions SET opening_float_khr = 0 WHERE id = 990001', ['shift_sessions', 'shift_cash'])
  await reported('riel cash added to a shift', 'UPDATE shift_sessions SET additional_cash_khr = 4000 WHERE id = 990001', 'UPDATE shift_sessions SET additional_cash_khr = 0 WHERE id = 990001', ['shift_sessions', 'shift_cash'])
  const swap = (column, a, b) => `UPDATE sales SET ${column} = (SELECT sum(${column}) FROM sales WHERE id IN (${a}, ${b})) - ${column} WHERE id IN (${a}, ${b})`
  await reported('two amounts swapped between sales of different months', swap('total_usd', 990001, 990004), swap('total_usd', 990001, 990004), ['sales_by_month'])
  await reported('a debt moved to another customer', swap('customer_id', 990002, 990007), swap('customer_id', 990002, 990007), ['customer_debts'], ['sales_by_month'])
  w.server.close()
}

/** A column sum does not move when two rows of one table trade values, so each value is weighed by its row number. */
async function places() {
  const { w } = await copied()
  const data = w.data
  const target = w.target
  const both = (sql) => { for (const db of [data, target]) quietly(db, sql) }
  both('UPDATE sales SET subtotal_usd = total_usd WHERE id >= 990001')
  both('UPDATE sale_items SET cost_price_usd = total_usd / 2 WHERE id >= 990001')
  both("UPDATE returns SET return_scope = 'customer' WHERE id IN (990001, 990002)")
  both("UPDATE sale_payment_events SET payment_method = 'card' WHERE id = 990002")
  assert.deepEqual(await differing(data, target), [], 'equal before any trade')

  // The last column names who has to see it, where the table's own figure cannot: 'cash' and 'card' are of one length.
  for (const [label, table, column, a, b, seenBy = table] of [
    ['two sales trade customers', 'sales', 'customer_id', 990001, 990006],
    ['two sales trade branches', 'sales', 'branch_id', 990001, 990006],
    ['two sales of one month trade subtotals', 'sales', 'subtotal_usd', 990004, 990005],
    ['two sale lines trade costs', 'sale_items', 'cost_price_usd', 990001, 990002],
    ['two sale lines trade products', 'sale_items', 'product_id', 990001, 990002],
    ['two returns trade refunds', 'returns', 'total_refund_usd', 990001, 990002],
    ['two returns trade sales, one of them none', 'returns', 'sale_id', 990001, 990002],
    ['two payments trade cash and card', 'sale_payment_events', 'payment_method', 990001, 990002, 'payments_by_direction'],
  ]) {
    const read = (id) => target.prepare(`SELECT ${column} AS x FROM ${table} WHERE id = ?`).get(id).x
    const trade = () => {
      const [x, y] = [read(a), read(b)]
      assert.notEqual(x, y, `${label}: control, the two differ`)
      const literal = (value) => (value === null ? 'NULL' : typeof value === 'string' ? `'${value}'` : String(value))
      quietly(target, `UPDATE ${table} SET ${column} = CASE id WHEN ${a} THEN ${literal(y)} ELSE ${literal(x)} END WHERE id IN (${a}, ${b})`)
    }
    trade()
    const found = await differing(data, target)
    assert.ok(found.includes(seenBy), `${label}: ${seenBy} is not named (${found})`)
    trade()
    assert.deepEqual(await differing(data, target), [], `${label}: undone`)
    console.log(`PASS named: ${label} (${found.join(', ')})`)
  }
  w.server.close()

  // Row numbers and values at the 64-bit ends, negative row numbers, and one value of another kind.
  const made = () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE made_up(id INTEGER PRIMARY KEY, n, t);
      INSERT INTO made_up VALUES (-9223372036854775807 - 1, 9223372036854775807, 'a'), (-7, 0, ''), (-3, 1, '1'), (0, -9223372036854775807 - 1, x'31'), (5, 1e999, NULL), (9223372036854775807, -1e999, 'ខ្មែរ')`)
    return db
  }
  const source = made()
  const same = async (sql) => {
    const other = made()
    if (sql) other.exec(sql)
    const [part] = await parts(driver(source), driver(other), 'made_up')
    other.close()
    return part.same
  }
  assert.equal(await same(), true, 'equal made-up tables')
  for (const [label, sql] of [
    ['0 became an empty text', "UPDATE made_up SET n = '' WHERE id = -7"],
    ['an empty text became 0', 'UPDATE made_up SET t = 0 WHERE id = -7'],
    ["1 became '1'", "UPDATE made_up SET n = '1' WHERE id = -3"],
    ["'1' became 1", 'UPDATE made_up SET t = 1 WHERE id = -3'],
    ["the blob x'31' became the text '1'", "UPDATE made_up SET t = '1' WHERE id = 0"],
    ['values traded between the first and the last row', 'UPDATE made_up SET n = CASE WHEN id < 0 THEN -1e999 ELSE 9223372036854775807 END WHERE id IN (-9223372036854775807 - 1, 9223372036854775807)'],
    ['values traded between two negative rows', 'UPDATE made_up SET n = CASE id WHEN -7 THEN 1 ELSE 0 END WHERE id IN (-7, -3)'],
  ]) assert.equal(await same(sql), false, label)
  source.close()
  console.log('PASS kinds differ, and trades are seen at the ends of the row numbers')

  // Rows 999,983 apart trade, and the largest remainder meets the largest weight twice, to show it stays inside 64 bits.
  const wide = (change) => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE made_up(id INTEGER PRIMARY KEY, n); INSERT INTO made_up VALUES (1, 5), (999984, 7), (1000000005, 1000000006), (2000000011, -1000000006), (1000000006, 3)`)
    if (change) db.exec(change)
    return db
  }
  const alike = async (change) => (await parts(driver(wide()), driver(wide(change)), 'made_up'))[0].same
  assert.equal(await alike(), true, 'equal, without overflow')
  assert.equal(await alike('UPDATE made_up SET n = CASE id WHEN 1 THEN 7 ELSE 5 END WHERE id IN (1, 999984)'), false, 'rows 999,983 apart trade')
  assert.equal(await alike('UPDATE made_up SET n = 1000000005 WHERE id = 1000000005'), false, 'the largest product counts')
  assert.equal(await alike('UPDATE made_up SET n = 4 WHERE id = 1000000006'), false, 'no row number has a weight that hides its value')
  console.log('PASS the weight does not repeat within a thousand million rows')
}

/** A mistyped amount or quantity near the 64-bit limit of ten-thousandths is compared like any other. */
async function huge() {
  const made = () => {
    const db = seedShop(seed(migrated()))
    permitted(db, () => db.exec(`UPDATE sales SET total_khr = 5e14, amount_paid_khr = 5e14 WHERE id IN (990001, 990004);
      UPDATE sales SET sale_status = 'completed', created_at = '2026-01-05 03:00:00' WHERE id = 990004;
      UPDATE fees SET amount_khr = 5e14, fee_type = 'expense' WHERE id IN (990001, 990002);
      UPDATE branch_stock SET quantity = 5e14 WHERE product_id = 991001;
      UPDATE branch_batch_stock SET quantity = 5e14 WHERE batch_id = 990001`))
    return db
  }
  const data = made()
  const same = made()
  assert.deepEqual(await differing(data, same), [], 'equal databases with huge amounts')
  quietly(same, 'UPDATE fees SET amount_khr = 5e14 - 1 WHERE id = 990001')
  assert.deepEqual(await differing(data, same), ['fees', 'expenses_by_type'], 'and one riel less is still seen')
  data.close()
  same.close()
  console.log('PASS amounts and quantities of 5e14 are compared without overflow')
}

/** A table the plan would hide is found from the database's own list, also when the plan's rule is what is wrong. */
async function hiddenTable() {
  const rows = migrated().prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()
  assert.deepEqual(core.tablesNotPlanned(rows), [], 'every table of the migrations is planned, or an engine or this tool made it')
  const wrong = await loadDbCopyWith([['dbCopyCore.ts', 'hidden(row.name) || hidden(row.tbl_name) || !row.sql', "hidden(row.name) || hidden(row.tbl_name) || !row.sql || row.name === 'stock_transfers'"]])
  assert.deepEqual(wrong.tablesNotPlanned(rows), ['stock_transfers'])
  console.log('PASS a table a wrong rule hides is named')

  // The engines' own tables are known by their exact names: any other that starts like one is a table the copy would lose.
  const db = migrated()
  const listed = () => core.tablesNotPlanned(db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all())
  for (const name of ['_cf_KV', '_cf_METADATA', '_cf_ALARM', '_cf_EXTERNALS', '_litestream_seq', '_litestream_lock', 'libsql_wasm_func_table', 'libsql_vector_meta_shadow']) db.exec(`CREATE TABLE ${name}(id)`)
  assert.deepEqual(listed(), [], 'the engines\' own')
  for (const name of ['_cf_notes', '_litestream', 'libsql_orders']) db.exec(`CREATE TABLE ${name}(id)`)
  assert.deepEqual(listed(), ['_cf_notes', '_litestream', 'libsql_orders'])
  console.log('PASS only the exact names of the engines are left without a word')
}

async function large() {
  const pair = [new DatabaseSync(':memory:'), new DatabaseSync(':memory:')]
  // Even ids leave room for an extra row inside a part.
  const fill = (db, rows) => db.exec(`CREATE TABLE made_up(id INTEGER PRIMARY KEY, amount REAL, label TEXT);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO made_up SELECT i * 2, i / 4.0, 'row ' || i FROM n`)
  for (const db of pair) fill(db, 120001)
  const [data, target] = pair
  const statements = []
  const counted = (db) => { const real = driver(db); return { ...real, independent: async (stmts) => { const results = await real.independent(stmts); statements.push(...results.map((result, i) => ({ sql: stmts[i].sql, n: result.rows[0]?.n }))); return results } } }
  const run = () => parts(counted(data), counted(target), 'made_up')
  const clean = await run()
  assert.deepEqual(clean.map((part) => [part.rows, part.same, part.next]), [[50000, true, '100000'], [50000, true, '200000'], [20001, true, null]])
  const reads = statements.filter((one) => !one.sql.startsWith('PRAGMA'))
  assert.equal(reads.length, 6)
  assert.ok(reads.every((one) => one.n <= 50000 && /LIMIT 50000\)$/.test(one.sql)), 'no statement reads more than 50,000 rows')

  const sameAfter = async (sql, undo) => { target.exec(sql); const found = (await run()).map((part) => part.same); target.exec(undo); return found }
  assert.deepEqual(await sameAfter('DELETE FROM made_up WHERE id = 10', "INSERT INTO made_up VALUES (10, 1.25, 'row 5')"), [false, true, true], 'a row missing from the first part')
  assert.deepEqual(await sameAfter("INSERT INTO made_up VALUES (100001, 0, '')", 'DELETE FROM made_up WHERE id = 100001'), [true, false, true], 'an extra row inside a full part')
  assert.deepEqual(await sameAfter('UPDATE made_up SET amount = amount + 0.0001 WHERE id = 240002', 'UPDATE made_up SET amount = 30000.25 WHERE id = 240002'), [true, true, false], 'a change in the last part')
  assert.deepEqual(await sameAfter("INSERT INTO made_up VALUES (300000, 0, '')", 'DELETE FROM made_up WHERE id = 300000'), [true, true, false], 'an extra row past the end')

  for (const db of pair) db.exec('DELETE FROM made_up WHERE id > 200000')
  assert.deepEqual((await run()).map((part) => [part.rows, part.same]), [[50000, true], [50000, true], [0, true]], 'exactly two parts full')
  assert.deepEqual(await sameAfter("INSERT INTO made_up VALUES (300000, 0, '')", 'DELETE FROM made_up WHERE id = 300000'), [true, true, false])
  console.log('PASS 120,001 rows in parts of 50,000: a difference in any part, and past the end, is found')

  const columns = Array.from({ length: 99 }, (_, i) => `c${i} INTEGER`).join(', ')
  for (const db of pair) db.exec(`CREATE TABLE wide(id INTEGER PRIMARY KEY, ${columns}); INSERT INTO wide(id, c0, c95) VALUES (1, 1, 2)`)
  statements.length = 0
  assert.deepEqual((await parts(counted(data), counted(target), 'wide')).map((part) => part.same), [true])
  const wide = statements.filter((one) => !one.sql.startsWith('PRAGMA')).map((one) => data.prepare(one.sql).columns().length)
  assert.ok(wide.length === 6 && wide.every((n) => n <= 90), `${wide} result columns`)
  const totals = statements.map((one) => (one.sql.match(/\b(count|sum|min|max)\(/g) || []).length)
  assert.ok(Math.max(...totals) > 90 && totals.every((n) => n <= 100), `${totals} totals: D1 takes at most 100`)
  target.exec('UPDATE wide SET c95 = 3')
  assert.deepEqual((await parts(driver(data), driver(target), 'wide')).map((part) => part.same), [false])
  console.log('PASS a 100-column table takes three statements of at most 90 result columns and 100 totals')
  for (const db of pair) db.close()
}

const jobOf = async (w) => (await w.core.readCopyJob(w.ends().target, w.jobId)).job
const run = async (w, options) => { const { outcome, steps, thrown } = await drive(w.core, w.ends, w.jobId, options); return { outcome, steps, thrown, job: await jobOf(w) } }

// Unusual on purpose: an amount and a receipt number that no answer, job row or log line may hold.
const AMOUNT = 7731559.0913
const RECEIPT = 'PLANTED-RECEIPT-9931'
const SECRETS = ['7731559', String(AMOUNT * 10000), String((AMOUNT * 10000) % 1000000007), RECEIPT]

const MUTANTS = {
  'a month of sales left out of the page statement': ['dbCopyCore.ts', 'AS r, ${select} FROM ${quoteIdent(table)}', 'AS r, ${select} FROM ${table === "sales" ? "(SELECT id AS rowid, * FROM sales WHERE created_at NOT LIKE \'2026-03%\')" : quoteIdent(table)}'],
  "one column's value left out of the page statement": ['dbCopyCore.ts', '${valueExpr(column)} AS c${i}', '${table === "sales" && column === "total_usd" ? "\'NULL\'" : valueExpr(column)} AS c${i}'],
}

/** The one that matters: the row check reads both sides with one statement, so what it leaves out is "equal" to it. */
async function blindStatement() {
  const shown = []
  const log = console.log
  for (const [label, change] of Object.entries(MUTANTS)) {
    const source = seedShop(seed(migrated()))
    permitted(source, () => source.prepare("UPDATE sales SET total_usd = ?, receipt_number = ? WHERE id = 990007").run(AMOUNT, RECEIPT))
    const w = world({ source, core: await loadDbCopyWith([change]) })
    await w.core.createCopyJob(w.ends(), { jobId: w.jobId })
    for (const name of ['log', 'warn', 'error']) console[name] = (...args) => shown.push(util.format(...args))
    let ended
    try { ended = await run(w) } finally { console.log = log }
    const { outcome, job } = ended
    assert.equal(outcome, 'failed', `${label}: the job says ${outcome}`)
    assert.ok(job.tables.sales.verified, 'control: the row check calls sales equal')
    assert.deepEqual([job.failure.code, job.failure.table], ['figures_differ', 'sales'], label)
    const differ = job.figures.filter((one) => !one.same).map((one) => one.name)
    assert.ok(differ.includes('sales') && differ.includes('sales_by_month'), `${label}: ${differ}`)
    await assert.rejects(w.core.resumeCopyJob(w.ends(), w.jobId), (error) => error.code === 'job_needs_new_target')
    const summary = w.core.copySummary(job)
    for (const one of summary.figures) assert.deepEqual(Object.keys(one).filter((key) => !['name', 'rows', 'same'].includes(key)), [], one.name)
    const text = JSON.stringify([summary, job, shown])
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label}: ${secret} left in an answer, the job row or a log line`)
    w.server.close()
    log(`PASS figures_differ: ${label} (${differ.join(', ')})`)
  }
}

async function inTheJob() {
  const w = shopWorld()
  await w.core.createCopyJob(w.ends(), { jobId: w.jobId, searchTerms: SEARCH_TERMS })
  let dropped = 0
  const first = await run(w, {
    budget: 4,
    each: (step) => { if (step % 9 === 4) { w.server.next({ drop: step % 2 ? 'after' : 'before' }); dropped += 1 } },
  })
  assert.equal(first.outcome, 'verified', JSON.stringify(first.job.failure))
  assert.ok(first.thrown > 20 && dropped > 20, `${first.thrown} retried`)
  const expected = [...first.job.order.filter((name) => first.job.tables[name].cls === 'copy'), ...w.core.SHOP_FIGURES.map((figure) => figure.name)]
  const whole = (job) => {
    assert.deepEqual(job.figures.map((one) => one.name), expected, 'every copied table and shop figure, once each')
    assert.ok(job.figures.every((one) => one.same))
    for (const one of job.figures.filter((each) => job.tables[each.name])) assert.equal(one.rows, job.tables[one.name].rows, `${one.name}: rows`)
  }
  whole(first.job)
  const summary = w.core.copySummary(first.job)
  assert.deepEqual(summary.figures, first.job.figures)
  assert.deepEqual(summary.notCompared, first.job.order.filter((name) => first.job.tables[name].cls === 'skip'))
  assert.ok(summary.notCompared.includes('user_sessions'))
  console.log(`PASS in the job, over ${first.thrown} lost or dropped requests: ${expected.length} figures equal, ${summary.notCompared.length} tables named as not compared`)

  await w.core.reverifyCopyJob(w.ends(), w.jobId)
  assert.deepEqual((await jobOf(w)).figures, [], 'verify starts them again')
  const again = await run(w)
  whole(again.job)
  console.log('PASS verify runs the figures again')

  // A job row as the version before this one wrote it.
  const row = JSON.parse(w.target.prepare('SELECT data FROM _copy_job').get().data)
  delete row.figures
  w.target.prepare('UPDATE _copy_job SET data = ?').run(JSON.stringify(row))
  assert.deepEqual(w.core.copySummary(await jobOf(w)).figures, [])
  await w.core.reverifyCopyJob(w.ends(), w.jobId)
  whole((await run(w)).job)
  w.server.close()
  console.log('PASS a job row from before the figures is read, and gets them on verify')

  // A write on the old database after every row was compared: only the figures can still see it.
  const late = shopWorld()
  await late.core.createCopyJob(late.ends(), { jobId: late.jobId })
  const answer = late.server.fetch.bind(late.server)
  let written = false
  late.server.fetch = (url, init) => {
    if (!written && String(init.body).includes('foreign_key_check')) {
      written = true
      late.data.exec('UPDATE fees SET amount_usd = 101 WHERE id = 990001')
    }
    return answer(url, init)
  }
  const ended = await run(late)
  assert.deepEqual([written, ended.outcome, ended.job.failure?.code, ended.job.failure?.table], [true, 'failed', 'figures_differ', 'fees'])
  late.server.close()
  console.log('PASS a change after the row check is found before "verified"')
}

/** The second part of a large table, inside the job. */
async function largeInTheJob() {
  const change = ['dbCopyCore.ts', 'AS r, ${select} FROM ${quoteIdent(table)}', 'AS r, ${select} FROM ${table === "units" ? "(SELECT id AS rowid, * FROM units WHERE id <> 50001)" : quoteIdent(table)}']
  const source = seed(migrated())
  source.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50001) INSERT INTO units(id, name) SELECT i, 'unit ' || i FROM n")
  const w = world({ source, core: await loadDbCopyWith([change]) })
  await w.core.createCopyJob(w.ends(), { jobId: w.jobId, pageRows: 500 })
  const { outcome, job } = await run(w)
  assert.deepEqual([outcome, job.failure?.code, job.failure?.table, job.tables.units.verified], ['failed', 'figures_differ', 'units', true])
  assert.deepEqual(job.figures.find((one) => one.name === 'units'), { name: 'units', rows: 50001, same: false })
  w.server.close()
  console.log('PASS a row missing from the second part of a large table is found in the job')
}

;(async () => {
  const all = [names, figures, places, huge, hiddenTable, large,blindStatement, inTheJob, largeInTheJob]
  // Names as arguments run those alone, so that a busy laptop can take the file in parts.
  const named = process.argv.slice(2)
  for (const check of all) if (!named.length || named.includes(check.name)) await check()
  console.log('\nOK')
})().catch((error) => { process.stderr.write(`${util.inspect(error)}\n`); process.exitCode = 1 })
