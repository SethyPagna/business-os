// CUTOVER-LR import jobs (owner ruling 6 Oct 2026): after the branch cutover "Old Shop" is disabled (successor
// LC Store). A sheet row addressed to it ("shop") is never silently redirected: the request that would move
// anything -- POST /api/import-jobs/:id/approve, or /:id/retry when it re-applies -- answers 409
// branch_redirect_required until it carries X-Branch-Redirect naming the active branch the operator confirmed;
// then the job keeps that target in its policy and the background apply lands every such row there, still
// addressed to Shop, re-proving the pair inside each write batch.
//
// The REAL routes/importJobs.ts and lib/importEngine.ts (and every module they use) run against an in-memory
// SQLite with every migration applied, through the real lib/db.ts D1Compat. The queue is drained by calling the
// real runImportAnalyze / runImportApply. Covered for each job type that moves stock or records a sale
// (products, inventory, sales, stock_actions):
//   * before the cutover (both branches active) the new code writes byte-identical business statements and ends
//     in identical rows -- an ORACLE world loads the import files exactly as they were at da2004932 (the documented
//     exceptions: the stock-action add batch gains its in-batch landing-branch guard, the closed loophole; and the
//     inventory row also moves its branch and counted lot, AL-STOCK B, so it is held to the oracle's rows plus that);
//   * after the cutover with no header: 409 branch_redirect_required with the redirect detail, the job stays in
//     review, and not one business row is written;
//   * an invalid target (the disabled branch itself, an unknown id): 409 branch_redirect_target_invalid;
//   * a valid header: applied at LC Store, Old Shop rows exactly 0 in both stock ledgers, the movements carry
//     addressed_branch_name, and the confirmed target is kept on the job;
//   * the oracle on the post-cutover world shows the defect the fix removes (the old code redirected silently).
//
// Run (from cloudflare/): node scripts/test-cutover-lr-import-jobs-pure.cjs

const assert = require('node:assert/strict')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
function withoutProductAdmission(value) {
  const normalize = sql => sql.replace(/@[A-Za-z_]+|\?[0-9]*/g, '?').replace(/\s+/g, ' ').trim()
  const allowed = normalize(require('./harness/product_stock_guard.cjs').productStockGuardStatement([1], 'active').sql)
  const wrappedGuards = value.flat(Infinity).map(entry=>{try{return typeof entry==='string'?JSON.parse(entry):entry}catch{return entry}}).filter(entry=>entry && typeof entry.sql==='string').flatMap(entry=>{
    const physical = normalize(entry.sql).match(/^UPDATE products SET stock_quantity = stock_quantity \+ ?[^]*? WHERE id = \? AND (.+)$/)
    return physical ? [allowed.replace('p.is_active IS NOT 1', 'p.is_active IS NOT 1 AND '+physical[1])] : []
  })
  const walk = entry => {
    if (Array.isArray(entry)) return entry.map(walk).filter(v => v !== undefined)
    let statement = entry
    if (typeof entry === 'string') { try { statement = JSON.parse(entry) } catch {} }
    if (statement && typeof statement.sql === 'string' && statement.sql.includes('$[product_has_stock]')) {
      const single = normalize("SELECT CASE WHEN EXISTS(SELECT 1 FROM products WHERE id=@productId AND is_active IS NOT 1) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END")
      const batch = normalize("SELECT CASE WHEN EXISTS(SELECT 1 FROM product_batches pb JOIN products p ON p.id=pb.variant_product_id WHERE pb.id=@batchId AND p.is_active IS NOT 1) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END")
      assert.ok([allowed, single, batch, ...wrappedGuards].includes(normalize(statement.sql)), 'only exact active-product admission guards may differ from historical SQL: '+statement.sql)
      const bound = Array.isArray(statement.params) ? statement.params[0] : statement.params.productIds
      const ids = bound === undefined ? [Number(statement.params.productId ?? statement.params.batchId)] : (typeof bound === 'number' ? [bound] : JSON.parse(bound))
      assert.ok(ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0), 'guard names real product identities')
      return undefined
    }
    return entry
  }
  return walk(value)
}

const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { execFileSync } = require('node:child_process')
const Database = require('better-sqlite3')
const { sqliteD1Call } = require('./harness/sqlite_d1_bindings.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ORACLE = 'da2004932b4510df0effee0399bc002b14d97372'
const ORACLE_FILES = new Set([
  'routes/importJobs.ts', 'lib/importEngine.ts', 'lib/importBranchAuthority.ts', 'lib/stockActionImport.ts',
  'lib/stockActionCatalog.ts', 'lib/stockActionCommit.ts', 'lib/salesImportCommit.ts',
])
const USER = { id: 71, username: 'owner', name: 'Owner', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const executionCtx = { waitUntil(promise) { promise?.catch?.(() => {}) }, passThroughOnException() {} }
const noop = async () => {}
const REPO_ROOT = path.join(__dirname, '..', '..')
const loyaltyModule = { exports: {} }
new Function('exports', ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'loyaltyEligibility.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(loyaltyModule.exports)
const LOYALTY_PROJECTION = loyaltyModule.exports.loyaltyAccrualSql('?39')

function normalizeLoyaltyBirthProjection(writes) {
  let projections = 0
  const normalized = writes.map(batch => batch.map(text => {
    const statement = JSON.parse(text)
    const index = statement.sql.indexOf(LOYALTY_PROJECTION)
    if (index < 0) return text
    assert.match(statement.sql, /^INSERT INTO sales\s*\(/)
    assert.match(statement.sql, /\bloyalty_accrual\b/)
    assert.match(statement.sql.slice(0, index), /\?37,\s*\?38,\s*$/)
    assert.match(statement.sql.slice(index + LOYALTY_PROJECTION.length), /^,\s*\?40,/)
    assert.equal(statement.sql.indexOf(LOYALTY_PROJECTION, index + 1), -1)
    projections++
    return JSON.stringify({ ...statement, sql: statement.sql.replace(LOYALTY_PROJECTION, '?39') })
  }))
  return { normalized, projections }
}

// The engine's own timing lines are noise here.
const consoleLog = console.log
console.log = (...args) => { if (!/^\[import/.test(String(args[0] ?? ''))) consoleLog(...args) }

// Deterministic job ids, so the two worlds hash the same client_request_ids and receipt numbers.
let nextJobId = null
const realRandomUUID = globalThis.crypto.randomUUID.bind(globalThis.crypto)
Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: () => nextJobId || realRandomUUID() })

function makeWorld(oracleSha = null) {
  const cache = new Map()
  const partial = {
    'lib/auth.ts': { requireAuth: async (c, next) => { c.set('user', USER); return next() } },
    'lib/audit.ts': { audit: noop },
    'durable-objects/broadcastHub.ts': { broadcast: noop },
    'lib/cache.ts': { bumpVersion: noop, bumpVersions: noop, getVersionWithFallback: async () => '0', cachedJsonResponse: async (_r, _c, _k, _t, loader) => loader() },
  }
  function load(rel) {
    if (cache.has(rel)) return cache.get(rel).exports
    const sourcePath = path.join(__dirname, '..', 'src', rel)
    let text = oracleSha && ORACLE_FILES.has(rel)
      ? execFileSync('git', ['show', `${oracleSha}:cloudflare/src/${rel}`], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      : fs.readFileSync(sourcePath, 'utf8')
    if (oracleSha && ['lib/stockActionCommit.ts', 'lib/salesImportCommit.ts'].includes(rel)) {
      assert.equal(text.split('await db.batch(').length - 1, rel === 'lib/stockActionCommit.ts' ? 2 : 1)
      text = text.replaceAll('await db.batch(', 'await executeHistoricalStockTransaction(db, ')
      if (rel === 'lib/salesImportCommit.ts') {
        // J7 (6.0.1850) changed uniqueBusinessDateTimeNumber to take readTaken(candidates) -> the taken ones. The oracle's file still passes its
        // one-candidate probe, so adapt it at the call and keep the oracle's own behaviour: probe in order and stop at the first free candidate.
        const mint = /uniqueBusinessDateTimeNumber\(\s*'',\s*receiptNumberTaken,/
        assert.equal(text.match(new RegExp(mint.source, 'g')).length, 1)
        text = text.replace(mint, "uniqueBusinessDateTimeNumber('', async (candidates) => { const held = []; for (const candidate of candidates) { if (!(await receiptNumberTaken(candidate))) break; held.push(candidate) } return held },")
      }
    }
    if (oracleSha && rel === 'lib/importEngine.ts') {
      // 6.0.910 moved the blank received_date default (and the lot code derived from it) to the Cambodia business
      // day; the oracle still took the UTC date, so from 00:00 to 07:00 Cambodia the two worlds stamped different lot
      // codes. Give the oracle today's business date so only the behaviour under test differs.
      const utcToday = "return new Date().toISOString().slice(0, 10)"
      assert.equal(text.split(utcToday).length - 1, 1)
      text = text.replace(utcToday, "return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)")
      for (const [call, receiver, count] of [['runD1BatchGroupsInChunks', 'importWriteDb', 2], ['runD1BatchInChunks', 'importWriteDb', 1], ['runD1BatchGroupsInChunks', 'guardedDb', 1]]) {
        const prefix = call + '(' + receiver + ','
        assert.equal(text.split(prefix).length - 1, count)
        text = text.replaceAll(prefix, call + '(historicalStockDb(' + receiver + '),')
      }
    }
    const output = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourcePath }).outputText
    const mod = { exports: {} }
    cache.set(rel, mod)
    const localRequire = (request) => {
      if (!request.startsWith('.')) return require(request)
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), request))
      return load(resolved.endsWith('.ts') ? resolved : `${resolved}.ts`)
    }
    new Function('require', 'module', 'exports', 'executeHistoricalStockTransaction', 'historicalStockDb', output)(localRequire, mod, mod.exports,
      (db, statements) => load('lib/stockTransaction.ts').executeStockTransaction(db, statements, 'retry'),
      db => Object.assign(Object.create(db), { batch: statements => load('lib/stockTransaction.ts').executeStockTransaction(db, statements, 'retry') }))
    if (partial[rel]) mod.exports = Object.assign({}, mod.exports, partial[rel])
    return mod.exports
  }
  return { app: load('routes/importJobs.ts').default, engine: load('lib/importEngine.ts') }
}

let template = null
function migratedDb() {
  if (!template) {
    const seed = new Database(':memory:')
    seed.pragma('foreign_keys = OFF')
    for (const migration of loadAll()) seed.exec(migration)
    template = seed.serialize()
    seed.close()
  }
  const db = new Database(template)
  db.pragma('foreign_keys = OFF')
  return db
}

// The D1 binding lib/db.ts wraps. Every write is captured in order: a batch as one entry, a run() as one statement.
function binding(sql, capture) {
  const bump = (text, changes) => (/INSERT\s+INTO\s+sales\s*\(/i.test(text) && changes > 0 ? changes + 1 : changes)
  return {
    prepare(text) {
      return {
        bind(...params) {
          return {
            text, params,
            async first() { return sqliteD1Call(sql.prepare(text), 'get', params) || null },
            async all() { return { results: sqliteD1Call(sql.prepare(text), 'all', params) } },
            async run() {
              if (!sql.prepare(text).reader) capture.push([{ sql: text, params }])
              const r = sqliteD1Call(sql.prepare(text), 'run', params)
              return { meta: { changes: bump(text, Number(r.changes)), last_row_id: Number(r.lastInsertRowid) } }
            },
          }
        },
      }
    },
    async batch(statements) {
      capture.push(statements.map((statement) => ({ sql: statement.text, params: statement.params })))
      return sql.transaction(() => statements.map((statement) => {
        if (sql.prepare(statement.text).reader) {
          return { results: sqliteD1Call(sql.prepare(statement.text), 'all', statement.params), meta: { changes: 0 } }
        }
        const r = sqliteD1Call(sql.prepare(statement.text), 'run', statement.params)
        return { meta: { changes: bump(statement.text, Number(r.changes)), last_row_id: Number(r.lastInsertRowid) } }
      }))()
    },
  }
}

function assets() {
  const objects = new Map()
  return {
    objects,
    async get(key, options) {
      const bytes = objects.get(key)
      if (!bytes) return null
      const offset = Number(options?.range?.offset || 0)
      const length = Number(options?.range?.length || bytes.byteLength)
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + length))
      return {
        size: bytes.byteLength,
        async arrayBuffer() { return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) },
        async text() { return Buffer.from(slice).toString('utf8') },
      }
    },
    async head(key) { return objects.has(key) ? { size: objects.get(key).byteLength } : null },
    async put(key, value) { objects.set(key, Buffer.from(value)) },
    async delete(keys) { for (const key of [].concat(keys)) objects.delete(key) },
    async list() { return { objects: [], truncated: false } },
  }
}

// Production ids: 1 = LC Store (formerly Warehouse), 2 = Shop. Product 10 "Serum" (ABC) with lots at both branches
// before; after the consolidation all of it is on LC Store (lot 500 folded into 600) and Old Shop holds nothing.
function seed(sql, state) {
  sql.exec('DELETE FROM branches')
  if (state === 'before') {
    sql.prepare("INSERT INTO branches(id,name,is_default,is_active) VALUES(1,'Warehouse',1,1)").run()
    sql.prepare("INSERT INTO branches(id,name,is_default,is_active) VALUES(2,'Shop',0,1)").run()
  } else {
    sql.prepare("INSERT INTO branches(id,name,is_default,is_active,role,canonical_key) VALUES(1,'LC Store',1,1,'shop','warehouse')").run()
    sql.prepare("INSERT INTO branches(id,name,is_default,is_active,role,canonical_key,successor_branch_id) VALUES(2,'Old Shop',0,0,'shop','shop',1)").run()
  }
  sql.prepare("INSERT INTO users(id,username,name,password,permissions,is_active) VALUES(71,'owner','Owner','x',?,1)").run(JSON.stringify({ all: true }))
  seedStockFixture(sql, () => {
  sql.prepare(`INSERT INTO products(id,name,name_normalized,barcode,sku,unit,selling_price_usd,cost_price_usd,stock_quantity,is_active)
    VALUES(10,'Serum','serum','ABC','SER-1','pcs',12,4,?,1)`).run(state === 'before' ? 8 : 8)
  sql.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd,supplier_name,received_quantity)
    VALUES(600,10,'lot-a','LOT-A','2026-08-01',1,1,4,'Acme',5)`).run()
  if (state === 'before') {
    sql.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd,supplier_name,received_quantity)
      VALUES(500,10,'lot-b','LOT-B','2026-08-01',1,2,4,'Acme',3)`).run()
    sql.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(10,1,5),(10,2,3)').run()
    sql.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(600,1,5),(500,2,3)').run()
  } else {
    sql.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(10,1,8),(10,2,0)').run()
    sql.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(600,1,8)').run()
  }
  })
  assert.throws(() => sql.exec('UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=10'), /stock_transaction_required/)
}

const CSV = {
  products: 'name,barcode,branch,stock_quantity,cost_price_usd,selling_price_usd\nToner,TON-1,shop,4,2,5\n',
  inventory: 'barcode,name,branch,quantity,reason\nABC,Serum,shop,2,count\n',
  // The returned unit restocks the receipt's lot: LOT-B lived at Shop before the cutover; after it the fold put Old
  // Shop's units on LC Store's LOT-A, which is the lot a sheet names now.
  sales: (state) => `receipt_number,sale_date,branch,barcode,name,quantity,unit_price_usd,sale_status,returned_quantity,batch_label\nR-100,2026-09-01 10:00,shop,ABC,Serum,2,12,partial_return,1,${state === 'before' ? 'LOT-B' : 'LOT-A'}\n`,
  stock_actions: 'name,barcode,shop,warehouse,date,action,selling_price,cost_price,supplier\nSerum,ABC,2,1,09/02/2026,add,12,4,Acme\n',
}
const POLICY = { stock_actions: { stock_action_mode: 'direct' } }

async function world(state, { oracle = false } = {}) {
  const sql = migratedDb()
  seed(sql, state)
  const capture = []
  const queue = []
  const env = { DB: binding(sql, capture), ASSETS: assets(), IMPORT_QUEUE: { async send(message) { queue.push(message) } } }
  const w = makeWorld(oracle ? ORACLE : null)
  const request = async (method, url, body, redirect = null) => {
    const headers = { 'content-type': 'application/json', ...(redirect == null ? {} : { 'x-branch-redirect': String(redirect) }) }
    const response = await w.app.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env, executionCtx)
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = { error: text } }
    return { status: response.status, body: json }
  }
  const failures = []
  const drain = async () => {
    for (let guard = 0; queue.length && guard < 200; guard++) {
      const message = queue.shift()
      const run = message.kind === 'analyze' ? w.engine.runImportAnalyze : w.engine.runImportApply
      await run(env, message.jobId).catch((error) => failures.push(error))
    }
  }
  return { state, sql, env, capture, queue, request, drain, failures }
}

// Creates the job, gives it the CSV, runs the analysis to the review step.
async function analysed(w, type, jobId, policy = POLICY[type] || {}) {
  nextJobId = jobId
  const created = await w.request('POST', '/', { type, policy })
  nextJobId = null
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(created.body.job.id, jobId)
  const key = `imports/${jobId}/incoming/sheet.csv`
  const bytes = Buffer.from(typeof CSV[type] === 'function' ? CSV[type](w.state) : CSV[type], 'utf8')
  w.env.ASSETS.objects.set(key, bytes)
  w.sql.prepare("INSERT INTO import_job_files(job_id,kind,original_name,stored_path,byte_size) VALUES(?,?,?,?,?)").run(jobId, 'csv', 'sheet.csv', key, bytes.byteLength)
  const started = await w.request('POST', `/${jobId}/start`, {})
  assert.equal(started.status, 200, JSON.stringify(started.body))
  await w.drain()
  const job = w.sql.prepare('SELECT status, last_error FROM import_jobs WHERE id = ?').get(jobId)
  assert.equal(job.status, 'awaiting_review', `${type}: analysis reaches review (${job.last_error || ''}) ${w.failures.map((e) => e.stack).join('\n')}`)
}

const approveBody = (type) => (type === 'stock_actions' ? { confirm_stock_actions: true } : {})

const BUSINESS = ['products', 'branch_stock', 'product_batches', 'branch_batch_stock', 'inventory_movements', 'sales', 'sale_items', 'sale_item_batch_allocations', 'import_sales_commits', 'import_stock_action_commits']
const VOLATILE = new Set(['created_at', 'updated_at', 'applied_at', 'received_at', 'recorded_at', 'stock_skipped_at', 'creation_snapshot_json'])
function businessRows(sql) {
  const out = {}
  for (const table of BUSINESS) {
    out[table] = sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !VOLATILE.has(key))))
  }
  return out
}
const businessTableRe = new RegExp(`\\b(${BUSINESS.join('|')})\\b`, 'i')
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g
function businessWrites(capture) {
  return capture.map((batch) => batch.filter((statement) => businessTableRe.test(statement.sql) && !/\bimport_jobs\b/.test(statement.sql)))
    .filter((batch) => batch.length)
    .map((batch) => batch.map((statement) => JSON.stringify(statement).replace(ISO, 'TS')))
}
const oldShopRows = (sql) => ({
  stock: sql.prepare('SELECT COUNT(*) n FROM branch_stock WHERE branch_id = 2 AND quantity <> 0').get().n,
  lots: sql.prepare('SELECT COUNT(*) n FROM branch_batch_stock WHERE branch_id = 2').get().n,
  movements: sql.prepare('SELECT COUNT(*) n FROM inventory_movements WHERE branch_id = 2').get().n,
  sales: sql.prepare('SELECT COUNT(*) n FROM sales WHERE branch_id = 2').get().n,
  saleItems: sql.prepare('SELECT COUNT(*) n FROM sale_items WHERE branch_id = 2').get().n,
})
const ZERO = { stock: 0, lots: 0, movements: 0, sales: 0, saleItems: 0 }

let checks = 0
const check = async (name, fn) => { await fn(); checks++; console.log(`PASS ${name}`) }

async function main() {
  for (const enabled of [false, true]) {
    await check(`sales: actual import route preserves financial rows with loyalty ${enabled ? 'ON' : 'OFF'}`, async () => {
      const w = await world('before')
      w.sql.prepare("INSERT INTO settings(key,value) VALUES('loyalty_points_enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(enabled))
      const id = `job-loyalty-${enabled}`
      await analysed(w, 'sales', id, { accrue_loyalty: true })
      const approved = await w.request('POST', `/${id}/approve`, approveBody('sales'))
      assert.equal(approved.status, 200, JSON.stringify(approved.body))
      await w.drain()
      assert.match(w.sql.prepare('SELECT status FROM import_jobs WHERE id=?').get(id).status, /^completed/)
      const sale = w.sql.prepare('SELECT loyalty_accrual,sale_status,return_state,total_usd,branch_id FROM sales').get()
      // Owner, 20 Oct 2026: the CSV's partial_return is the return tag of a Completed sale.
      assert.deepEqual(sale, { loyalty_accrual: enabled ? 1 : 0, sale_status: 'completed', return_state: 'partial', total_usd: 24, branch_id: 2 })
      assert.equal(w.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=10 AND branch_id=2').get().quantity, 4)
    })
  }
  // A delivery's expiry is what its own row says: an empty cell never gives new goods the product's old date.
  await check('products: an empty expiry cell leaves the new delivery without an expiry', async () => {
    const w = await world('before')
    w.sql.prepare("UPDATE products SET expiry_date='2026-12-30' WHERE id=10").run()
    const csv = CSV.products
    CSV.products = 'name,barcode,branch,stock_quantity,cost_price_usd,selling_price_usd,expiry_date,_action\nSerum,ABC,shop,7,4,12,,merge_stock\n'
    try { await analysed(w, 'products', 'job-blank-expiry') } finally { CSV.products = csv }
    const approved = await w.request('POST', '/job-blank-expiry/approve', {})
    assert.equal(approved.status, 200, JSON.stringify(approved.body))
    await w.drain()
    const lots = w.sql.prepare('SELECT expiry_date,received_quantity FROM product_batches WHERE variant_product_id=10 AND id>600 AND id<>700').all()
    assert.deepEqual(lots.map((row) => [row.expiry_date, row.received_quantity]), [[null, 7]], JSON.stringify(w.sql.prepare('SELECT status,last_error FROM import_jobs').all()))
  })

  const TYPES = ['products', 'inventory', 'sales', 'stock_actions']

  for (const type of TYPES) {
    // ---- before the cutover: inert ------------------------------------------------------------------------------
    await check(`${type}: before the cutover the approve + apply writes ${type === 'inventory' ? 'the oracle\'s rows plus the AL-STOCK B branch and lot halves' : 'byte-identical business statements and rows'} (oracle da2004932)`, async () => {
      const results = []
      for (const oracle of [false, true]) {
        const w = await world('before', { oracle })
        await analysed(w, type, `job-before-${type}`)
        const mark = w.capture.length
        const approved = await w.request('POST', `/job-before-${type}/approve`, approveBody(type), 1)
        assert.equal(approved.status, 200, JSON.stringify(approved.body))
        await w.drain()
        const job = w.sql.prepare('SELECT status, policy_json, last_error FROM import_jobs WHERE id = ?').get(`job-before-${type}`)
        assert.match(job.status, /^completed/, `${type} applies (oracle=${oracle}; ${job.last_error || ''})`)
        assert.ok(!/branch_redirect/.test(job.policy_json), 'no redirect key is ever recorded while every branch is active (the header was even sent)')
        results.push({ writes: businessWrites(w.capture.slice(mark)), rows: businessRows(w.sql) })
      }
      const [fresh, old] = results
      if (type === 'inventory') {
        // AL-STOCK B (6.0.56) is the one deliberate difference: the oracle's inventory row (+2 at Shop) moved only
        // the product total and wrote a movement under no lot; it now also moves Shop's branch_stock and lands in
        // Shop's counted lot, which the movement names. Every other row is the oracle's.
        const SHOP = 2
        const added = fresh.rows.product_batches.filter((batch) => !old.rows.product_batches.some((prior) => prior.id === batch.id))
        assert.equal(added.length, 1, 'the counted increase opens exactly one lot')
        const [lot] = added
        assert.deepEqual([lot.variant_product_id, lot.received_branch_id, lot.is_active, lot.notes, lot.batch_key.startsWith(` snapshot:${SHOP}:`)],
          [10, SHOP, 1, 'Stock counted up by an inventory import', true], 'the lot is Shop\'s dated snapshot lot')
        const lotStock = fresh.rows.branch_batch_stock.filter((row) => row.batch_id === lot.id)
        assert.deepEqual(lotStock.map((row) => [row.branch_id, row.quantity]), [[SHOP, 2]], 'the lot holds the 2 units at Shop')
        assert.equal(old.rows.inventory_movements.length, 1, 'the oracle wrote one movement')
        const expected = JSON.parse(JSON.stringify(old.rows))
        expected.branch_stock.find((row) => row.product_id === 10 && row.branch_id === SHOP).quantity += 2
        expected.product_batches.push(lot)
        expected.branch_batch_stock.push(...lotStock)
        expected.inventory_movements[0].batch_id = lot.id
        // S8 (15 Oct 2026): the +2 is a count, not a receipt; it carries no cost of its own, so the movement is unknown
        // (NULL) instead of being priced at the catalog cost (4) the oracle used.
        Object.assign(expected.inventory_movements[0], { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null })
        assert.deepEqual(fresh.rows, expected, `${type}: the oracle's rows plus the branch and lot halves of the same +2`)
        const shopLots = fresh.rows.branch_batch_stock.filter((row) => row.branch_id === SHOP).reduce((sum, row) => sum + row.quantity, 0)
        const shopStock = fresh.rows.branch_stock.find((row) => row.product_id === 10 && row.branch_id === SHOP).quantity
        assert.deepEqual([shopLots, shopStock, fresh.rows.products.find((row) => row.id === 10).stock_quantity], [5, 5, 10], 'lots = branch_stock at Shop; the total is unchanged from the oracle')
        // Still inert before the cutover: no redirect pair is re-proved and no stock write is clamped; the row's
        // stock writes and movement travel in one batch.
        const flat = fresh.writes.flat()
        assert.ok(!flat.some((text) => /"addressed\\?":/.test(text)), 'no redirect pair while every branch is active')
        // (The counted lot's MAX(0, branch - lots) only measures units held under no lot; it never sets a quantity.)
        assert.ok(!flat.some((text) => /quantity\s*=\s*MAX\(0/i.test(text)), 'no clamped stock write')
        const withMovement = fresh.writes.filter((batch) => batch.some((text) => /INSERT INTO inventory_movements/.test(text)))
        assert.equal(withMovement.length, 1, 'one batch carries the movement')
        assert.ok(['UPDATE products SET stock_quantity', 'INSERT INTO branch_stock', 'INSERT INTO branch_batch_stock'].every((head) => withMovement[0].some((text) => text.includes(head))),
          'the same batch moves the product total, branch_stock and the lot')
        return
      }
      // S5 (14 Oct 2026): the stock-action movements now state their KHR cost columns as unknown (NULL) instead of
      // taking the DEFAULT 0 the oracle's INSERT left them with. Every other column is still compared as it was.
      // S8 (15 Oct 2026): the imported Toner row has no KHR cost cell, so it now stores an unknown cost (NULL) instead of the 0
      // the oracle wrote, and the product-import receipt movement names its KHR cost columns as unknown.
      const unknownCost = (row, columns) => row.name !== 'Toner' ? row : ({ ...row, ...Object.fromEntries(columns.filter((column) => row[column] === 0).map((column) => [column, null])) })
      const openingMovement = (rows) => {
        assert.deepEqual(rows.map((row) => [row.movement_type, row.quantity, row.batch_id !== null]), [['add', 4, true]], 'the opening movement')
        return rows[0]
      }
      const expectedRows = type === 'stock_actions'
        ? { ...old.rows, inventory_movements: old.rows.inventory_movements.map((row) => ({ ...row, unit_cost_khr: null, total_cost_khr: null })) }
        : type === 'products'
          // 26 Dec 2026: a new imported product's opening stock is written as a movement too (the oracle wrote none).
          ? { ...old.rows, products: old.rows.products.map((row) => unknownCost(row, ['cost_price_khr'])), inventory_movements: [openingMovement(fresh.rows.inventory_movements)] }
          : type === 'sales'
            // The sales sheet states no line cost, so the imported line is unknown (NULL), not the catalog's 4, and its
            // return restock movement carries that same unknown cost instead of the DEFAULT 0 the oracle left.
            ? {
              ...old.rows,
              // Owner, 20 Oct 2026: the CSV's partial_return is stored as the return tag of a Completed sale.
              sales: old.rows.sales.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'string'
                ? value.replace(/"cost_price_usd":[^,]*,"cost_price_khr":[^,}]*/g, '"cost_price_usd":null,"cost_price_khr":null').replace(/"sale_status":"partial_return"/g, '"sale_status":"completed"')
                  // 27 Dec 2026: a sheet without a riel price gives the dollar price at the sale's rate, as the till does (the oracle wrote 0).
                  .replace(/"(applied_price|base_price)_khr":0/g, '"$1_khr":49200').replace(/"total_khr":0/g, '"total_khr":98400') : value])))
                .map((row) => row.sale_status === 'partial_return' ? { ...row, sale_status: 'completed', return_state: 'partial', subtotal_khr: 98400 } : row),
              sale_items: old.rows.sale_items.map((row) => ({ ...row, cost_price_usd: null, cost_price_khr: null, applied_price_khr: 49200, base_price_khr: 49200, total_khr: 98400 })),
              inventory_movements: old.rows.inventory_movements.map((row) => ({ ...row, unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null })),
            }
            : old.rows
      // 28 Dec 2026: a file's received date is keyed to the file, so it joins no other delivery; the oracle's key had no such tail.
      const noPurchaseTag = (text) => JSON.stringify(JSON.parse(text, (_key, value) => (typeof value === 'string' ? value.replace(/:buy:%5B.*?%5D/g, '') : value)))
      fresh.rows = JSON.parse(noPurchaseTag(JSON.stringify(fresh.rows)))
      fresh.writes = fresh.writes.map((batch) => batch.map(noPurchaseTag))
      assert.deepEqual(fresh.rows, expectedRows, `${type}: identical business rows`)
      if (type === 'stock_actions') {
        // The one deliberate addition: the add batch's in-batch guard that its landing branch is still active (the
        // closed loophole). Remove it and the rest is byte-identical.
        const isLandingGuard = (text) => /landing_branch_guard/.test(text)
        const added = fresh.writes.flat().filter(isLandingGuard)
        const adds = fresh.rows.inventory_movements.filter((movement) => movement.movement_type === 'add').length
        assert.ok(adds === 2 && added.length === adds, 'exactly one landing guard per applied add (shop 2 -> Shop, warehouse 1 -> Warehouse)')
        // S5 (14 Oct 2026) rewrote two statement shapes on purpose: the movement INSERT states its KHR cost columns (NULL,
        // not the DEFAULT 0), and a lot's received-money running sum stays unknown when a receipt's money is. Those keep
        // every bound parameter the oracle had; every other statement is still byte-identical.
        const S5_REWRITTEN = /INSERT INTO inventory_movements|received_cost_usd = /
        const now = withoutProductAdmission(fresh.writes).map((batch) => batch.filter((text) => !isLandingGuard(text)))
        // 6.0.4423: a row that does not raise the stored prices (12 and 0) binds none; the oracle wrote the stored ones once more.
        const withoutStoredPrices = (text) => {
          const statement = JSON.parse(text)
          if (!/ELSE MAX\(COALESCE\(selling_price_usd, 0\), \?2\) END/.test(statement.sql)) return text
          assert.deepEqual(statement.params.slice(1, 3), [12, 0], `${type}: the oracle bound the stored prices`)
          statement.params.splice(1, 2, null, null)
          return JSON.stringify(statement)
        }
        const then = withoutProductAdmission(old.writes).map((batch) => batch.map(withoutStoredPrices))
        assert.equal(now.length, then.length, `${type}: same batches`)
        now.forEach((batch, b) => {
          assert.equal(batch.length, then[b].length, `${type}: batch ${b} has the same statements`)
          batch.forEach((text, s) => {
            if (!S5_REWRITTEN.test(then[b][s])) return assert.equal(text, then[b][s], `${type}: batch ${b} statement ${s} byte-identical`)
            const after = JSON.parse(text), before = JSON.parse(then[b][s])
            assert.match(after.sql, S5_REWRITTEN, `${type}: batch ${b} statement ${s} is the same writer`)
            assert.deepEqual(after.params, before.params, `${type}: batch ${b} statement ${s} binds the same values`)
          })
        })
      } else if (type === 'products') {
        // S8 (15 Oct 2026) rewrote two statement shapes on purpose: a new product states the cost its sheet left blank as
        // NULL (the oracle bound 0), and a new lot's received money is the receipt's own (NULL when unknown, not
        // COALESCE(x, 0)). Lane 6.0.944 added the purchase_price_* twin of each cost to that INSERT, binding the cost's own
        // values again. Everything else is byte-identical.
        const asOracleWrote = (text) => {
          const statement = JSON.parse(text)
          if (statement.sql.startsWith('INSERT INTO products (')) {
            const columns = statement.sql.slice(statement.sql.indexOf('(') + 1, statement.sql.indexOf(')')).split(',').map((column) => column.trim())
            statement.params[columns.indexOf('cost_price_khr')] = null
            const usd = columns.indexOf('cost_price_usd') + 1, khr = columns.indexOf('cost_price_khr') + 1
            statement.sql = statement.sql.replace('cost_price_khr, stock_quantity', 'cost_price_khr, purchase_price_usd, purchase_price_khr, stock_quantity')
              .replace(`?${khr}, ?${khr + 1},`, `?${khr}, COALESCE(?${usd}, 0), COALESCE(?${khr}, 0), ?${khr + 1},`)
          }
          return JSON.stringify(statement)
        }
        const oldLotMoney = (text) => text.replace('COALESCE(?9, 0)', '?9')
        // The opening movement reads the job's approver from import_jobs, so businessWrites leaves it out; its row is pinned above.
        // A file without a choice also marks, in the batch that brings it, the stock it brought itself (its table is no business table).
        const isOwnMark = (text) => /^{"sql":"INSERT OR IGNORE INTO import_stock_action_guards /.test(text) && /"own:\d+:\d+"/.test(text)
        assert.ok(fresh.writes.some((batch) => batch.some(isOwnMark)), 'the mark is written with the stock')
        // 28 Dec 2026: an opening received date takes the expiry the file brought (none here), where the oracle wrote NULL.
        const withoutExpiry = (text) => {
          const statement = JSON.parse(text)
          if (!statement.sql.includes('date(?5)')) return text
          assert.equal(statement.params[4], null)
          statement.params.splice(4, 1)
          statement.sql = statement.sql.replace('date(?5)', 'NULL').replace(/\?(\d+)/g, (mark, n) => (Number(n) > 5 ? `?${Number(n) - 1}` : mark))
          return JSON.stringify(statement)
        }
        const now = withoutProductAdmission(fresh.writes).map((batch) => batch.filter((text) => !isOwnMark(text)).map(withoutExpiry))
        const then = withoutProductAdmission(old.writes).map((batch) => batch.map((text) => oldLotMoney(asOracleWrote(text))))
        assert.deepEqual(now, then, `${type}: byte-identical business statements apart from the S8 unknown-cost rewrites`)
      } else if (type === 'sales') {
        // S8 (15 Oct 2026): the imported line's cost (a bound value) and the return restock movement's cost columns (its
        // statement text) changed on purpose; the business rows above pin their values. Every other statement is
        // byte-identical, in the same order.
        const costBound = /^{"sql":"INSERT INTO (sales|sale_items|inventory_movements)/
        const withoutDriverGuard = (text) => text.replace(/(.*)AND \(1=1\) AND \(1=1\)/s, '$1AND (1=1)')
        // 28 Dec 2026: the first statement also proves that the shop has no sale under the number the file names (one more bound value).
        const withoutNumberGuard = (text) => {
          const statement = JSON.parse(text)
          const sql = statement.sql.replace(/ AND NOT \(EXISTS \(SELECT 1 FROM sales WHERE receipt_number = \?6[\s\S]*?legacy_receipt_number = \?6 AND client_request_id IS NOT \?5\)\)/, '')
          if (sql === statement.sql) return text
          assert.equal(statement.params.splice(5, 1)[0], 'R-100')
          return JSON.stringify({ ...statement, sql: sql.replace(/\?(\d+)/g, (mark, n) => Number(n) > 6 ? `?${n - 1}` : mark) })
        }
        const now = withoutProductAdmission(fresh.writes).map((batch) => batch.map(withoutDriverGuard).map(withoutNumberGuard))
        const then = withoutProductAdmission(old.writes)
        assert.equal(now.length, then.length, `${type}: same batches`)
        now.forEach((batch, b) => {
          assert.deepEqual(batch.filter((text) => !costBound.test(text)), then[b].filter((text) => !costBound.test(text)), `${type}: batch ${b} apart from the cost-bearing inserts`)
          assert.deepEqual(batch.map((text) => (costBound.exec(text) || [])[1]), then[b].map((text) => (costBound.exec(text) || [])[1]), `${type}: batch ${b} writes the same tables in the same order`)
        })
      } else {
        if (type === 'sales') {
          const current = normalizeLoyaltyBirthProjection(fresh.writes)
          const historical = normalizeLoyaltyBirthProjection(old.writes)
          assert.equal(current.projections, 1, 'only the imported sale birth projection differs')
          assert.equal(historical.projections, 0, 'the historical oracle keeps its original bare binding')
          assert.deepEqual(withoutProductAdmission(current.normalized), withoutProductAdmission(historical.normalized), `${type}: all other SQL and bound financial/branch/stock values remain byte-identical`)
        } else {
          assert.deepEqual(withoutProductAdmission(fresh.writes), withoutProductAdmission(old.writes), `${type}: byte-identical business statements`)
        }
      }
    })

    // ---- after the cutover, no header: refused, nothing written --------------------------------------------------
    await check(`${type}: after the cutover approve without X-Branch-Redirect is 409 branch_redirect_required and writes nothing`, async () => {
      const w = await world('after')
      await analysed(w, type, `job-noheader-${type}`)
      const rowsBefore = businessRows(w.sql)
      const mark = w.capture.length
      const refused = await w.request('POST', `/job-noheader-${type}/approve`, approveBody(type))
      assert.equal(refused.status, 409, JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'branch_redirect_required')
      assert.equal(refused.body.error, 'This change is addressed to a disabled branch. Choose the active branch it should go to. Nothing was changed.')
      assert.deepEqual(refused.body.redirect, {
        addressed_branch_id: 2, addressed_branch_name: 'Old Shop', successor_branch_id: 1, successor_branch_name: 'LC Store',
        targets: [{ id: 1, name: 'LC Store' }], requested_target_id: null,
      })
      assert.equal(w.capture.length, mark, 'the refusal writes no statement at all')
      assert.equal(w.queue.length, 0, 'nothing is queued')
      const job = w.sql.prepare('SELECT status, policy_json FROM import_jobs WHERE id = ?').get(`job-noheader-${type}`)
      assert.equal(job.status, 'awaiting_review', 'the job stays in review')
      assert.ok(!/branch_redirect/.test(job.policy_json))
      assert.deepEqual(businessRows(w.sql), rowsBefore, 'no business row changed')
    })

    // ---- after the cutover, invalid target ----------------------------------------------------------------------
    await check(`${type}: after the cutover an invalid target is 409 branch_redirect_target_invalid and writes nothing`, async () => {
      const w = await world('after')
      await analysed(w, type, `job-invalid-${type}`)
      const rowsBefore = businessRows(w.sql)
      for (const target of [2, 99]) {
        const mark = w.capture.length
        const refused = await w.request('POST', `/job-invalid-${type}/approve`, approveBody(type), target)
        assert.equal(refused.status, 409, JSON.stringify(refused.body))
        assert.equal(refused.body.code, 'branch_redirect_target_invalid', `target ${target}`)
        assert.equal(refused.body.redirect.requested_target_id, target)
        assert.deepEqual(refused.body.redirect.targets, [{ id: 1, name: 'LC Store' }])
        assert.equal(w.capture.length, mark)
      }
      assert.equal(w.queue.length, 0)
      assert.deepEqual(businessRows(w.sql), rowsBefore)
    })

    // ---- after the cutover, confirmed target: lands on LC Store, addressed to Shop --------------------------------
    await check(`${type}: after the cutover a confirmed X-Branch-Redirect applies at LC Store, addressed to Shop; Old Shop rows stay 0`, async () => {
      const w = await world('after')
      await analysed(w, type, `job-ok-${type}`)
      const approved = await w.request('POST', `/job-ok-${type}/approve`, approveBody(type), 1)
      assert.equal(approved.status, 200, JSON.stringify(approved.body))
      const policy = JSON.parse(w.sql.prepare('SELECT policy_json FROM import_jobs WHERE id = ?').get(`job-ok-${type}`).policy_json)
      assert.equal(policy.branch_redirect_target, 1, 'the confirmed target is kept with the job')
      assert.equal(policy.branch_redirect_addressed_id, 2)
      assert.equal(policy.branch_redirect_confirmed_by, 71)
      await w.drain()
      const job = w.sql.prepare('SELECT status, last_error FROM import_jobs WHERE id = ?').get(`job-ok-${type}`)
      assert.equal(job.status, 'completed', `${type} applies (${job.last_error || ''}) ${w.failures.map((e) => e.message).join('; ')}`)
      assert.deepEqual(oldShopRows(w.sql), ZERO, 'Old Shop receives nothing in either ledger')
      // Both ledgers agree at LC Store for every product touched.
      for (const { product_id: productId } of w.sql.prepare('SELECT DISTINCT product_id FROM branch_stock WHERE branch_id = 1').all()) {
        const aggregate = w.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id = ? AND branch_id = 1').get(productId).quantity
        const lots = w.sql.prepare('SELECT COALESCE(SUM(s.quantity),0) q FROM branch_batch_stock s JOIN product_batches b ON b.id = s.batch_id WHERE b.variant_product_id = ? AND s.branch_id = 1').get(productId).q
        assert.equal(lots, aggregate, `product ${productId}: lot ledger = branch_stock at LC Store`)
      }
      const redirectGuardSeen = w.capture.flat().some((statement) => /"addressed\\?":2,\\?"effect\\?":1/.test(JSON.stringify(statement.params)))
      assert.ok(redirectGuardSeen, 'the write batch re-proves the Old Shop -> LC Store pair')
      if (type === 'products') {
        const toner = w.sql.prepare("SELECT id FROM products WHERE barcode = 'TON-1'").get()
        assert.ok(toner, 'the product was created')
        assert.equal(w.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id = ? AND branch_id = 1').get(toner.id).quantity, 4)
      }
      if (type === 'inventory') {
        const movement = w.sql.prepare("SELECT branch_id, addressed_branch_name, reason, quantity FROM inventory_movements WHERE product_id = 10 ORDER BY id DESC LIMIT 1").get()
        assert.deepEqual([movement.branch_id, movement.addressed_branch_name, movement.quantity], [1, 'Shop', 2])
        assert.match(movement.reason, /addressed to Shop, stock recorded at LC Store/)
      }
      if (type === 'sales') {
        const sale = w.sql.prepare("SELECT id, branch_id, branch_name, notes FROM sales WHERE legacy_receipt_number = 'R-100' OR receipt_number = 'R-100'").get()
        assert.deepEqual([sale.branch_id, sale.branch_name], [1, 'LC Store'], 'the historical receipt is recorded at the confirmed branch')
        assert.match(sale.notes, /Import addressed to Shop/)
        const restock = w.sql.prepare("SELECT branch_id, addressed_branch_name, quantity FROM inventory_movements WHERE movement_type = 'return'").get()
        assert.deepEqual([restock.branch_id, restock.addressed_branch_name, restock.quantity], [1, 'Shop', 1], 'the returned unit goes back to LC Store, addressed to Shop')
        assert.equal(w.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id = 10 AND branch_id = 1').get().quantity, 9)
      }
      if (type === 'stock_actions') {
        const movement = w.sql.prepare("SELECT branch_id, addressed_branch_name, quantity, reason FROM inventory_movements WHERE movement_type = 'add'").get()
        assert.deepEqual([movement.branch_id, movement.addressed_branch_name, movement.quantity], [1, 'Shop', 3], 'shop 2 + warehouse 1 = one Add of 3 at LC Store')
        assert.match(movement.reason, /addressed to Shop, recorded at LC Store/)
        assert.equal(w.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id = 10 AND branch_id = 1').get().quantity, 11)
      }
    })

    // ---- the defect: the old code redirects silently ------------------------------------------------------------
    await check(`${type}: control -- the pre-change code applies the same post-cutover job with no confirmation at all`, async () => {
      const w = await world('after', { oracle: true })
      await analysed(w, type, `job-old-${type}`)
      const approved = await w.request('POST', `/job-old-${type}/approve`, approveBody(type))
      assert.equal(approved.status, 200, 'the old route never asked')
      await w.drain()
      const moved = w.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n + w.sql.prepare('SELECT COUNT(*) n FROM sales').get().n
        + w.sql.prepare("SELECT COUNT(*) n FROM products WHERE barcode = 'TON-1'").get().n
      assert.ok(moved > 0, 'it wrote business rows without the operator choosing a branch')
    })
  }

  // ---- a job analysed with no target cannot apply without one (the engine refuses, coded) --------------------------
  await check('apply without a confirmed target refuses with branch_redirect_required (no business row), and Retry then asks for the landing', async () => {
    for (const type of TYPES) {
      const w = await world('after')
      await analysed(w, type, `job-engine-${type}`)
      // Bypass the route gate on purpose: queue the apply as if approved, with no target on the job.
      w.sql.prepare("UPDATE import_jobs SET status = 'approved', phase = 'approved', policy_json = json_set(COALESCE(policy_json,'{}'), '$.apply_authorized_by_id', 71) WHERE id = ?").run(`job-engine-${type}`)
      const rowsBefore = businessRows(w.sql)
      w.queue.push({ jobId: `job-engine-${type}`, kind: 'apply' })
      await w.drain()
      const job = w.sql.prepare('SELECT status, last_error FROM import_jobs WHERE id = ?').get(`job-engine-${type}`)
      assert.equal(job.status, 'failed', type)
      assert.equal(job.last_error, 'This change is addressed to a disabled branch. Choose the active branch it should go to. Nothing was changed.', type)
      assert.deepEqual(businessRows(w.sql), rowsBefore, `${type}: nothing written`)
      // A Retry of a failed job re-analyses (importLifecycleGate); the approve after it is the confirmation point.
      const retry = await w.request('POST', `/job-engine-${type}/retry`, {})
      assert.equal(retry.status, 200, `${type}: ${JSON.stringify(retry.body)}`)
      await w.drain()
      assert.equal(w.sql.prepare('SELECT status FROM import_jobs WHERE id = ?').get(`job-engine-${type}`).status, 'awaiting_review', type)
      const refused = await w.request('POST', `/job-engine-${type}/approve`, approveBody(type))
      assert.equal(refused.status, 409, type)
      assert.equal(refused.body.code, 'branch_redirect_required')
      // A Retry that RE-APPLIES (an approved job) is a confirmation point of its own: same gate, same refusal.
      w.sql.prepare("UPDATE import_jobs SET status = 'approved', phase = 'approved' WHERE id = ?").run(`job-engine-${type}`)
      const reapply = await w.request('POST', `/job-engine-${type}/retry`, {})
      assert.equal(reapply.status, 409, `${type}: ${JSON.stringify(reapply.body)}`)
      assert.equal(reapply.body.code, 'branch_redirect_required')
      assert.equal(w.queue.length, 0, 'nothing queued by either refusal')
      const confirmed = await w.request('POST', `/job-engine-${type}/retry`, {}, 1)
      assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body))
      assert.equal(JSON.parse(w.sql.prepare('SELECT policy_json FROM import_jobs WHERE id = ?').get(`job-engine-${type}`).policy_json).branch_redirect_target, 1)
      await w.drain()
      assert.equal(w.sql.prepare('SELECT status FROM import_jobs WHERE id = ?').get(`job-engine-${type}`).status, 'completed', type)
      assert.deepEqual(oldShopRows(w.sql), ZERO, type)
    }
  })

  // ---- a row analysed BEFORE the cutover and approved after it ------------------------------------------------------
  await check('a job analysed while Shop was active and approved after the cutover is gated too (its analysed branch is now disabled)', async () => {
    const w = await world('before')
    await analysed(w, 'inventory', 'job-stale')
    // The cutover happens while the job waits for review.
    w.sql.exec("UPDATE branches SET name='LC Store', role='shop', canonical_key='warehouse' WHERE id=1")
    w.sql.exec("UPDATE branches SET name='Old Shop', role='shop', canonical_key='shop', is_active=0, successor_branch_id=1 WHERE id=2")
    const refused = await w.request('POST', '/job-stale/approve', {})
    assert.equal(refused.status, 409)
    assert.equal(refused.body.code, 'branch_redirect_required')
    assert.equal(refused.body.redirect.addressed_branch_id, 2)
    const approved = await w.request('POST', '/job-stale/approve', {}, 1)
    assert.equal(approved.status, 200)
    await w.drain()
    // The reviewed preview said Shop; the landing is now LC Store, so the existing review seal refuses the apply
    // (nothing written) and asks for a fresh analysis -- which previews the confirmed landing.
    const stale = w.sql.prepare("SELECT status, last_error FROM import_jobs WHERE id='job-stale'").get()
    assert.equal(stale.status, 'failed')
    assert.match(stale.last_error, /changed product, branch, direction, or quantity after review/)
    assert.equal(w.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 0, 'nothing applied')
    const reanalyse = await w.request('POST', '/job-stale/retry', {})
    assert.equal(reanalyse.status, 200)
    await w.drain()
    const preview = JSON.parse(w.sql.prepare("SELECT result_json FROM import_job_rows WHERE job_id='job-stale' AND phase='analyze'").get().result_json)
    assert.deepEqual([preview.data.branch_id, preview.data.branch_redirect_addressed_id, preview.data.branch_redirect_pending], [1, 2, undefined], 'the fresh preview shows the confirmed landing, addressed to Old Shop')
    assert.equal((await w.request('POST', '/job-stale/approve', {})).status, 409, 'a new approve is a new confirmation')
    assert.equal((await w.request('POST', '/job-stale/approve', {}, 1)).status, 200)
    await w.drain()
    const done = w.sql.prepare("SELECT status, last_error FROM import_jobs WHERE id='job-stale'").get()
    assert.equal(done.status, 'completed', done.last_error)
    assert.equal(w.sql.prepare('SELECT COUNT(*) n FROM inventory_movements WHERE branch_id = 2').get().n, 0)
    assert.equal(w.sql.prepare("SELECT addressed_branch_name FROM inventory_movements WHERE product_id = 10 ORDER BY id DESC LIMIT 1").get().addressed_branch_name, 'Shop')
  })

  // ---- a row that reaches LC Store directly needs no confirmation ---------------------------------------------------
  await check('after the cutover a sheet that only names warehouse / store applies with no header (nothing addressed to a disabled branch)', async () => {
    const w = await world('after')
    CSV.inventory_direct = 'barcode,name,branch,quantity,reason\nABC,Serum,warehouse,2,count\n'
    const original = CSV.inventory
    CSV.inventory = CSV.inventory_direct
    try {
      await analysed(w, 'inventory', 'job-direct')
    } finally { CSV.inventory = original }
    const approved = await w.request('POST', '/job-direct/approve', {})
    assert.equal(approved.status, 200, JSON.stringify(approved.body))
    await w.drain()
    const movement = w.sql.prepare('SELECT branch_id, addressed_branch_name FROM inventory_movements ORDER BY id DESC LIMIT 1').get()
    assert.deepEqual([movement.branch_id, movement.addressed_branch_name], [1, null])
    assert.ok(!/branch_redirect/.test(w.sql.prepare("SELECT policy_json FROM import_jobs WHERE id='job-direct'").get().policy_json))
  })

  // ---- a client cannot pre-seed the confirmed target ---------------------------------------------------------------
  await check('a client-supplied policy never carries the confirmed target (stripped at create)', async () => {
    const w = await world('after')
    nextJobId = 'job-seeded'
    const created = await w.request('POST', '/', { type: 'inventory', policy: { branch_redirect_target: 1, branch_redirect_confirmed_by: 1, keep: 'me' } })
    nextJobId = null
    assert.equal(created.status, 200)
    assert.deepEqual(JSON.parse(w.sql.prepare("SELECT policy_json FROM import_jobs WHERE id='job-seeded'").get().policy_json), { keep: 'me' })
  })

  console.log(`\n${checks} checks passed`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
