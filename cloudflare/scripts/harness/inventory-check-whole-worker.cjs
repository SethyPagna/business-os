'use strict'
// The whole Worker (src/index.ts, bundled with esbuild: every route and lib as shipped) inside this process, on an in-memory SQLite that holds every migration.
// Only the platform is a stand-in: D1 over node:sqlite, KV, R2, the Cache API and the Durable Objects live in memory, and fetch refuses. For tests that must put
// one request after another through DIFFERENT writers of stock (import files, till sales, returns, transfers) and then approve a count.
// One database serves many runs: `run(fn)` opens a transaction, gives `fn` a fresh Worker instance on it and rolls everything back.
const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./load_migrations.cjs')
const { seedStockFixture } = require('./seed-stock-fixture.cjs')

const root = path.resolve(__dirname, '..', '..')
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const SHOP = 1
const STORE = 2
const PRODUCT = 105
const LOT = 1051
const SWITCHES = ['ic_simple', 'ic_fix_stock', 'ic_lot_counts', 'ic_wired']

/** `edits` plants a wrong rule ({ 'lib/x.ts': [[from, to]] }) so a test can show it turns red; an anchor that is not there is an error. */
async function workerScript(edits = {}, sourceRoot = root) {
  const planted = { name: 'planted', setup(build) {
    for (const [file, pairs] of Object.entries(edits)) {
      const target = path.join(root, 'src', file)
      build.onLoad({ filter: new RegExp(`${path.basename(file).replace(/\./g, '\\.')}$`) }, (args) => {
        if (path.resolve(args.path) !== target) return undefined
        let contents = require('node:fs').readFileSync(target, 'utf8').replace(/\r\n/g, '\n')
        for (const [from, to] of pairs) { assert.ok(contents.includes(from), `the anchor is not in ${file}: ${from}`); contents = contents.replace(from, () => to) }
        return { contents, loader: 'ts' }
      })
    }
  } }
  const built = await require('esbuild').build({
    entryPoints: [path.join(sourceRoot, 'src', 'index.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*'], logLevel: 'error', plugins: [planted],
  })
  return new vm.Script(`(function(exports,require,module,setTimeout,caches,fetch,console){${built.outputFiles[0].text}\n})`, { filename: 'worker-bundle.cjs' })
}

const bindable = (value) => (typeof value === 'boolean' ? (value ? 1 : 0) : value instanceof ArrayBuffer ? new Uint8Array(value) : value)
function d1(raw) {
  const cache = new Map()
  const lastInsert = raw.prepare('SELECT total_changes() AS n, last_insert_rowid() AS id')
  const statement = (sql) => { let found = cache.get(sql); if (!found) { found = raw.prepare(sql); if (cache.size > 4000) cache.clear(); cache.set(sql, found) } return found }
  const prepared = (sql, values = []) => {
    const execute = () => {
      if (values.length > 100) throw new Error(`D1_ERROR: too many SQL variables at offset 0: SQLITE_ERROR (${values.length} bound)`)
      try {
        const compiled = statement(sql), bound = values.map(bindable)
        const before = lastInsert.get().n
        let results = []
        if (compiled.columns().length > 0) results = compiled.all(...bound)
        else compiled.run(...bound)
        const after = lastInsert.get()
        return { success: true, results, meta: { changes: after.n - before, last_row_id: Number(after.id), changed_db: after.n !== before, rows_read: 0, rows_written: after.n - before, duration: 0 } }
      } catch (error) {
        const suffix = /constraint|RAISE/i.test(error.message) || (error.errcode & 0xff) === 19 ? 'SQLITE_CONSTRAINT' : 'SQLITE_ERROR'
        throw new Error(`D1_ERROR: ${error.message}: ${suffix}`)
      }
    }
    return {
      execute, bind: (...bound) => prepared(sql, bound),
      all: async () => execute(), run: async () => execute(),
      first: async (column) => { const row = execute().results[0] ?? null; return column === undefined || row === null ? row : row[column] },
      raw: async () => execute().results.map((row) => Object.values(row)),
    }
  }
  const db = {
    prepare: (sql) => prepared(sql),
    // One transaction, as on D1; a run already sits in one, so a savepoint.
    async batch(statements) {
      raw.exec('SAVEPOINT d1_batch')
      try { const results = statements.map((each) => each.execute()); raw.exec('RELEASE d1_batch'); return results }
      catch (error) { if (raw.isTransaction) { raw.exec('ROLLBACK TO d1_batch'); raw.exec('RELEASE d1_batch') } throw error }
    },
    async exec(sql) { raw.exec(sql); return { count: 1, duration: 0 } },
    withSession() { return db },
  }
  return db
}

const memoryKv = () => {
  const store = new Map()
  return {
    get: async (key, type) => { const v = store.get(key); if (v === undefined) return null; return (type === 'json' || type?.type === 'json') ? JSON.parse(v) : v },
    put: async (key, value) => { store.set(key, String(value)) },
    delete: async (key) => { store.delete(key) },
    list: async ({ prefix = '' } = {}) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: '' }),
  }
}
const memoryR2 = () => {
  const store = new Map()
  const head = (key) => (store.has(key) ? { key, size: store.get(key).length, etag: 'e', httpEtag: '"e"', uploaded: new Date(), httpMetadata: {}, customMetadata: {} } : null)
  return {
    head: async (key) => head(key),
    get: async (key) => { const found = head(key); if (!found) return null; const bytes = store.get(key); return { ...found, body: new Blob([bytes]).stream(), arrayBuffer: async () => bytes.slice().buffer, text: async () => Buffer.from(bytes).toString('utf8'), json: async () => JSON.parse(Buffer.from(bytes).toString('utf8')), writeHttpMetadata() {} } },
    put: async (key, value) => { store.set(key, new Uint8Array(await new Response(value).arrayBuffer())); return head(key) },
    delete: async (keys) => { for (const key of [].concat(keys)) store.delete(key) },
    list: async ({ prefix = '' } = {}) => ({ objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map(head), truncated: false, delimitedPrefixes: [] }),
  }
}
const durableObject = () => ({ idFromName: (name) => ({ name }), idFromString: (name) => ({ name }), newUniqueId: () => ({ name: 'n' }), get: () => ({ fetch: async () => new Response('{}', { status: 200 }) }) })
const memoryCaches = () => {
  const store = new Map(), key = (request) => (typeof request === 'string' ? request : request.url)
  return { default: {
    match: async (request) => { const hit = store.get(key(request)); return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined },
    put: async (request, response) => { store.set(key(request), { body: await response.text(), status: response.status, headers: [...response.headers] }) },
    delete: async (request) => store.delete(key(request)),
  } }
}

/**
 * The shop: product 105 "Night Cream" (12 in Shop on received date 1051, 12 in Store on 1052) and product 106 "Day Cream" (5 in Shop).
 * Accounts, all administrators: `admin` and `second` approve, `counter` counts (nobody approves their own count while another approver exists).
 */
async function createCountShop(edits) {
  const script = await workerScript(edits)
  const raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) raw.exec(sql)
  raw.limits.exprDepth = 100
  const logs = []
  const sink = { log() {}, info() {}, debug() {}, warn: (...a) => logs.push(a.map(String).join(' ')), error: (...a) => logs.push(a.map((x) => (x && x.stack) || String(x)).join(' ')) }
  const tokens = {}, users = {}
  let live
  const instance = () => {
    const mod = { exports: {} }
    const refuseFetch = async () => { throw new TypeError('fetch failed: this world has no network') }
    script.runInThisContext()(mod.exports, require, mod, (fn, ms, ...args) => setTimeout(fn, ms > 1000 ? ms : 0, ...args), memoryCaches(), refuseFetch, sink)
    return { worker: mod.exports.default, env: {
      DB: d1(raw), CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(),
      PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_URL: 'https://admin.example.test',
      BUSINESS_OS_ADMIN_PASSWORD: 'count-shop-first-password-1', EPOCH_SETTLE_MS: '0' } }
  }
  live = instance()

  async function send(method, url, body, { as = 'admin', form } = {}) {
    const waits = []
    const headers = { ...(body === undefined || form ? {} : { 'content-type': 'application/json' }), 'cf-connecting-ip': '203.0.113.7', ...(as ? { cookie: `bos_session=${tokens[as]}` } : {}) }
    const response = await live.worker.fetch(new Request(`http://localhost${url}`, { method, headers, ...(form ? { body: form } : body === undefined ? {} : { body: JSON.stringify(body) }) }),
      live.env, { waitUntil: (p) => { waits.push(Promise.resolve(p).catch(() => {})) }, passThroughOnException() {} })
    const text = await response.text()
    while (waits.length) await waits.shift()
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, json, text }
  }
  const rows = (sql, ...bind) => raw.prepare(sql).all(...bind)
  const row = (sql, ...bind) => rows(sql, ...bind)[0]
  const signIn = (name, userId) => {
    tokens[name] = `tok-${name}-${sha256(name).slice(0, 12)}`; users[name] = userId
    raw.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test Device','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))").run(userId, sha256(tokens[name]))
  }

  // The Worker seeds its organization, branches, roles and first administrator on the first request.
  const first = await send('GET', '/api/settings', undefined, { as: null })
  assert.ok(first.status < 500, `the Worker did not start: ${first.status} ${first.text.slice(0, 300)} ${logs.join('\n').slice(0, 2000)}`)
  const admin = row("SELECT id,organization_id,role_id FROM users WHERE username='admin'")
  raw.prepare('UPDATE users SET must_change_password=0 WHERE id=?').run(admin.id)
  signIn('admin', admin.id)
  for (const name of ['second', 'counter']) {
    raw.prepare("INSERT INTO users(username,name,password,role_id,permissions,is_active,organization_id) VALUES(?,?,'x',?,'{}',1,?)").run(name, name, admin.role_id, admin.organization_id)
    signIn(name, row('SELECT id FROM users WHERE username=?', name).id)
  }
  // An approver who is shown no stock, and so no approvals: all they learn about a count is its own state.
  const blind = { inventory_checks: true, inventory_checks_check: true, inventory_check_show_stock: false, inventory_check_show_barcode: true, inventory_check_show_brand: true, inventory_check_show_category: true, inventory_check_show_received: true, inventory_check_approve: true }
  raw.prepare("INSERT INTO users(username,name,password,permissions,is_active,organization_id) VALUES('blind','blind','x',?,1,?)").run(JSON.stringify(blind), admin.organization_id)
  signIn('blind', row("SELECT id FROM users WHERE username='blind'").id)

  seedStockFixture(raw, () => {
    const run = (sql, ...v) => raw.prepare(sql).run(...v)
    for (const [key, value] of [['exchange_rate', '4100'], ['change_exchange_rate', '4100'], ['pos_payment_methods', JSON.stringify(['Cash'])], ['tax_enabled', 'false'], ['shift_scope_mode', 'shop_wide'], ['shift_admin_exempt', 'true']]) {
      run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
    }
    const product = (id, name, cost, stock) => run(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(?,?,?,?,'Skin','pcs',?,20,82000,?,?,1)`,
      id, name, `SKU-${id}`, `8850000${id}`, stock, cost, Math.round(cost * 4100))
    const lot = (id, productId, branch, units, cost, date, number) => {
      run('INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(?,?,?,?,?,?,?,?,?,1,?)',
        id, productId, `lot-${id}`, `LOT${id}`, date, units, units * cost, branch, cost, number)
      run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)', id, branch, units)
      run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)', productId, branch, units)
    }
    product(PRODUCT, 'Night Cream', 10, 24); lot(LOT, PRODUCT, SHOP, 12, 10, '2026-09-05', 1); lot(1052, PRODUCT, STORE, 12, 10, '2026-10-05', 2)
    product(106, 'Day Cream', 5, 5); lot(1061, 106, SHOP, 5, 5, '2026-09-05', 1)
  })
  raw.exec('PRAGMA foreign_keys = ON') // as on D1
  live = instance()

  let sequence = 0
  const key = (tag) => `${tag}-${String(++sequence).padStart(8, '0')}`
  const shop = { raw, rows, row, send, key, logs, users, SHOP, STORE, PRODUCT, LOT }
  shop.stock = (product = PRODUCT, branch = SHOP) => Number(row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', product, branch)?.quantity ?? 0)
  shop.lot = (batch = LOT, branch = SHOP) => Number(row('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=?', batch, branch)?.quantity ?? 0)
  shop.lotsTotal = (product = PRODUCT, branch = SHOP) => Number(row('SELECT COALESCE(SUM(s.quantity),0) AS q FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id WHERE b.variant_product_id=? AND s.branch_id=?', product, branch).q)
  shop.held = () => Number(row('SELECT COALESCE(SUM(quantity_remaining),0) AS q FROM damaged_stock_lots WHERE product_id=? AND branch_id=?', PRODUCT, SHOP).q)
  shop.lastMovementId = () => Number(row('SELECT COALESCE(MAX(id),0) AS id FROM inventory_movements').id)
  /** Everything `fn` does, on a fresh Worker, is taken back afterwards. */
  shop.run = async (fn) => {
    raw.exec('BEGIN')
    live = instance()
    logs.length = 0
    try {
      raw.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('read_switches',?)").run(JSON.stringify({ epoch: 1, set_at: '2026-11-04T00:00:00.000Z', set_by: 1, switches: Object.fromEntries(SWITCHES.map((name) => [name, 'on'])) }))
      return await fn(shop)
    } finally { raw.exec('ROLLBACK') }
  }
  shop.dispose = () => raw.close()

  // ---------------------------------------------------------------- the actions, each the request the app sends
  const ok = (answer, why) => { assert.ok(answer.status < 300, `${why}: ${answer.status} ${answer.text.slice(0, 500)}`); return answer }
  shop.ok = ok
  /** A count of product 105 at Shop on its received date: `counted` against the `seen` figure of now. It waits for approval. */
  shop.count = async (counted, { as = 'counter', taskId } = {}) => {
    const seen = shop.lot()
    const answer = ok(await send('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: key('count'), ...(taskId ? { taskId } : {}), lines: [{ productId: PRODUCT, countedQuantity: counted, seenQuantity: seen, note: 'counted on the shelf', ...(counted < seen ? { stock_reason: 'Correction' } : {}), lots: [{ batchId: LOT, scope: 'lot', counted, seen }] }] }, { as }), 'count')
    return answer.json.item.id
  }
  /** A count task of both products; product 106 counted as it stands (5: nothing differs, so no stock approval); the task's own approval. */
  shop.issueTask = async () => ok(await send('POST', '/api/inventory-checks/tasks', { branchId: SHOP, requestId: key('issue'), productIds: [PRODUCT, 106] }), 'issue task').json.item.id
  shop.countDayAsIs = async (taskId) => ok(await send('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: key('count'), taskId, lines: [{ productId: 106, countedQuantity: 5, seenQuantity: 5, lots: [{ batchId: 1061, scope: 'lot', counted: 5, seen: 5 }] }] }, { as: 'counter' }), 'count day').json.item.id
  shop.approveTask = async (taskId) => ok(await send('POST', `/api/inventory-checks/tasks/${taskId}/approve`, { requestId: key('task-approval') }), 'approve task')
  /** One count of both products at Shop: 105 (12 on its received date) and 106 (5). */
  shop.countBoth = async (night, day, { as = 'counter' } = {}) => {
    const line = (productId, batchId, counted) => { const seen = shop.lot(batchId); return { productId, countedQuantity: counted, seenQuantity: seen, note: 'counted on the shelf', ...(counted < seen ? { stock_reason: 'Correction' } : {}), lots: [{ batchId, scope: 'lot', counted, seen }] } }
    return ok(await send('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: key('count'), lines: [line(PRODUCT, LOT, night), line(106, 1061, day)] }, { as }), 'count both').json.item.id
  }
  const decide = (sessionId, body, { as = 'admin', requestId = key('approve') } = {}) => send('POST', `/api/inventory-checks/sessions/${sessionId}/approval`, { ...body, requestId }, { as })
  shop.approve = (sessionId, { productIds = [PRODUCT], ...options } = {}) => decide(sessionId, { decision: 'approve', productIds }, options)
  shop.reject = async (sessionId, options) => ok(await decide(sessionId, { decision: 'reject', note: 'Count again' }, options), 'reject')
  shop.close = async (sessionId, options) => ok(await decide(sessionId, { decision: 'close', note: 'Enough' }, options), 'close')
  shop.rejectLine = async (sessionId, productId) => ok(await send('POST', `/api/inventory-checks/sessions/${sessionId}/approval/lines`, { productId, action: 'reject', note: 'Count again', requestId: key('line') }), 'reject line')
  shop.adjust = async (body) => ok(await send('POST', '/api/inventory/adjust', { productId: PRODUCT, branchId: SHOP, reason: 'walk', stock_reason: 'Correction', client_request_id: key('adjust'), ...body }), 'adjust')
  shop.revert = async (movementId) => ok(await send('POST', `/api/inventory/movements/${movementId}/revert`, { client_request_id: key('revert'), reason: 'walk' }), 'revert')
  shop.restore = async (quantity) => ok(await send('POST', '/api/inventory/tagged-lots/restore', { productId: PRODUCT, branchId: SHOP, quantity, conditionTag: 'broken', reason: 'fine after all', client_request_id: key('restore') }), 'restore')
  shop.datedCount = async (count, daysAgo = 0) => {
    const date = new Date(Date.now() + 7 * 3600e3 - daysAgo * 86400e3).toISOString().slice(0, 10)
    return ok(await send('POST', '/api/inventory/dated-stock-count/apply', { entries: [{ date, productId: PRODUCT, branchId: SHOP, count }] }), 'dated count')
  }
  shop.moveRow = async (quantity) => ok(await send('POST', '/api/inventory/move-row', { sourceProductId: PRODUCT, destinationProductId: 106, branchId: SHOP, quantity, reason: 'belongs to the other row', client_request_id: key('move') }), 'move row')
  shop.transfer = async (from, to, quantity) => ok(await send('POST', '/api/inventory/transfer', { transfer_provenance_version: 1, productId: PRODUCT, fromBranchId: from, toBranchId: to, batchId: LOT, quantity, reason: 'walk', client_request_id: key('transfer') }), 'transfer')
  /** A movement of before the count, stamped an hour ago (`at` 'earlier') or in the very second the count was submitted. */
  shop.stamp = (movementId, at) => raw.prepare(at === 'earlier' ? "UPDATE inventory_movements SET created_at=datetime('now','-1 hour') WHERE id=?"
    : "UPDATE inventory_movements SET created_at=(SELECT substr(replace(MAX(submitted_at),'T',' '),1,19) FROM inventory_check_approvals) WHERE id=?").run(movementId)
  /** A stock sheet: `direct` (the number is what was sold or added, by `action`) or `reconcile` (the number is the total count). */
  shop.stockSheet = (mode, number, action = '') => shop.importFile('stock_actions', { stock_action_mode: mode },
    `name,barcode,shop,date,action\nNight Cream,8850000${PRODUCT},${number},${new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)},${action}\n`)
  shop.stockIn = async (quantity) => ok(await send('POST', '/api/inventory/sessions', { client_request_id: key('session'), mode: 'stock_in', items: [{ line_id: 'line-0001', kind: 'receive', product_id: PRODUCT, branch_id: SHOP, quantity, received_date: '2026-12-01', unit_cost_usd: 10, supplier_name: 'Supplier One', payment_status: 'paid' }] }), 'stock in')
  /** One CSV through an import job: create, upload, analyse, approve (the world has no queue, so it all runs inside the requests). */
  shop.importFile = async (type, policy, csv) => {
    // A stock sheet is applied by the queue consumer only; the other imports run inside their requests when there is no queue.
    const queued = []
    if (type === 'stock_actions') live.env.IMPORT_QUEUE = { send: async (body) => { queued.push(body) }, sendBatch: async (messages) => { queued.push(...messages.map((message) => message.body)) } }
    const drain = async () => {
      for (let round = 0; queued.length && round < 50; round += 1) {
        const body = queued.shift()
        await live.worker.queue({ queue: 'business-os-import', messages: [{ id: `message-${round}`, timestamp: new Date(), body, attempts: 1, ack() {}, retry() {} }], ackAll() {}, retryAll() {} }, live.env)
      }
    }
    const job = ok(await send('POST', '/api/import-jobs', { type, policy }), 'create import').json.job.id
    const form = new FormData()
    form.append('file', new File([csv], 'file.csv', { type: 'text/csv' }))
    ok(await send('POST', `/api/import-jobs/${job}/csv`, undefined, { form }), 'upload')
    ok(await send('POST', `/api/import-jobs/${job}/start`, {}), 'start')
    await drain()
    ok(await send('POST', `/api/import-jobs/${job}/approve`, {}), 'approve import')
    await drain()
    const done = row('SELECT status,failed_rows,last_error FROM import_jobs WHERE id=?', job)
    assert.ok(String(done.status).startsWith('completed') && !done.failed_rows, `the import landed: ${JSON.stringify(done)} ${JSON.stringify(rows('SELECT result_json FROM import_job_rows WHERE job_id=?', job).map((r) => JSON.parse(r.result_json).message))}`)
  }
  shop.inventoryFile = (action, quantity, extra = {}) => {
    const cells = { sku: `SKU-${PRODUCT}`, name: 'Night Cream', quantity, branch_name: 'Shop', ...extra }
    return shop.importFile('inventory', { inventory_action: action }, `${Object.keys(cells).join(',')}\n${Object.values(cells).join(',')}\n`)
  }
  shop.productsFile = (stock) => shop.importFile('products', { mode: 'replace_columns', replace_columns: ['stock_quantity'] }, `name,sku,barcode,stock_quantity,branch\nNight Cream,SKU-${PRODUCT},8850000${PRODUCT},${stock},Shop\n`)

  // The till: the server's own quote is shown and the same request sent again, as the screen does.
  const amounts = (quote) => Object.fromEntries(['gross_usd', 'product_discount_usd', 'manual_discount_usd', 'total_usd', 'total_khr'].map((name) => [name, quote[name]]))
  const NO_QUOTE = { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 }
  shop.sell = async (quantity, extra = {}) => {
    const request = {
      branch_id: SHOP, money_precision_version: 1, sale_status: 'completed', exchange_rate: 4100, payment_currency: 'USD', client_request_id: key('sale'),
      offline_owner: { version: 1, actor_id: users.admin, organization_id: admin.organization_id, authority: 'http://localhost', runtime: 'cloudflare-workers' },
      items: [{ product_id: PRODUCT, quantity, branch_id: SHOP, client_line_key: key('line'), pricing_source: 'selling', pricing_quote: { ...NO_QUOTE }, ...extra }],
      payment_method: 'Cash', payment_details: [{ method: 'Cash', amount_usd: quantity * 20 }], amount_paid_usd: quantity * 20, amount_paid_khr: 0,
    }
    let answer
    for (let attempt = 0; attempt < 5; attempt += 1) {
      answer = await send('POST', '/api/sales', request)
      if (answer.status !== 409) break
      if (answer.json.code === 'sale_pricing_quote_conflict') for (const item of request.items) item.pricing_quote = amounts(answer.json.pricing_quotes.find((q) => q.client_line_key === item.client_line_key))
      else if (answer.json.code === 'sale_header_quote_conflict') request.expected_header_quote = answer.json.header_quote
      else break
    }
    ok(answer, 'sale')
    return Number(row('SELECT MAX(id) AS id FROM sales').id)
  }
  shop.cancelSale = async (id) => ok(await send('PATCH', `/api/sales/${id}/status`, { sale_status: 'cancelled', cancel_reason: 'mistake', client_request_id: key('cancel'), expected_updated_at: row('SELECT updated_at FROM sales WHERE id=?', id).updated_at }), 'cancel sale')
  shop.returnSale = async (saleId, quantity, action = 'restock') => {
    const item = row('SELECT id,product_id FROM sale_items WHERE sale_id=?', saleId)
    const quote = ok(await send('POST', '/api/returns/quote', { sale_id: saleId, items: [{ sale_item_id: item.id, quantity }] }), 'return quote')
    const { customer_return_create_version: _create, customer_return_edit_version: _edit, exchange: _exchange, ...expected } = quote.json
    ok(await send('POST', '/api/returns', { client_request_id: key('return'), money_precision_version: 1, sale_id: saleId, reason: 'walk', return_type: 'restock', expected_quote: expected,
      items: [{ sale_item_id: item.id, product_id: item.product_id, quantity, stock_action: action, branch_id: SHOP }] }), 'return')
  }
  /** Undo of the history row an approval left for its line. */
  shop.undoApproval = async (sessionId) => {
    const applied = JSON.parse(row('SELECT applied_json FROM inventory_check_approvals WHERE session_id=?', sessionId).applied_json)
    const historyId = applied.lines[String(PRODUCT)].lots[0].historyId
    const history = row('SELECT undo_payload FROM action_history WHERE id=?', historyId)
    return ok(await send('POST', `/api/action-history/${historyId}/undo`, { require_applied: true, expected_generation: JSON.parse(history.undo_payload).generation }), 'undo approval')
  }
  return shop
}

module.exports = { createCountShop, SHOP, STORE, PRODUCT, LOT, workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject }
