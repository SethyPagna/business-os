'use strict'
// GET /api/sales, on the whole Worker: an administrator gets the text that was stored in the cache, so the answer is turned into text once, and not at
// all on a cache hit. Staff get their own answer, without the costs they may not see, whoever filled the cache.
// Run: node scripts/test-sales-list-text-once-pure.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./harness/load_migrations.cjs')
const { workerScript, d1, memoryKv, memoryR2, memoryCaches, durableObject } = require('./harness/inventory-check-whole-worker.cjs')

const SEED = `
  INSERT INTO system_flags(key,value) VALUES('stock_transaction_permit','legacy-separate-pool-v1');
  UPDATE branches SET name='Main Shop',is_active=1,is_default=1 WHERE id=1;
  INSERT INTO products(id,name,sku,barcode,supplier,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(1000,'Serum “A” ក្រែម','SKU-1','8850000000017','Supplier 1',3.5,14000,1.25,5000,1),(1001,'Toner','SKU-2','8850000000024',NULL,2,8000,0.75,3000,1);
  WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<30)
    INSERT INTO sales(id,receipt_number,cashier_id,cashier_name,branch_id,branch_name,customer_name,customer_phone,payment_method,exchange_rate,sale_status,created_at,updated_at,money_precision_version,loyalty_accrual,search_normalized,stock_skipped,
      total_usd,total_khr,subtotal_usd,delivery_actual_cost_usd,creation_snapshot_json)
    SELECT k,'R'||printf('%07d',k),901,'Admin',1,'Main Shop','Customer '||k,'0120000'||printf('%02d',k),'Cash',4000,'completed','2026-12-'||printf('%02d',k)||' 03:00:00','2026-12-'||printf('%02d',k)||' 03:00:00',0,0,'r'||k,0,
      5.5,22000,5.5,0.5,'{"lines":"secret-snapshot-'||k||'"}' FROM n;
  INSERT INTO sale_items(sale_id,product_id,product_name,sku,quantity,applied_price_usd,applied_price_khr,base_price_usd,base_price_khr,cost_price_usd,cost_price_khr,total_usd,total_khr,branch_id,price_mode)
    SELECT s.id,p.id,p.name,p.sku,1,p.selling_price_usd,p.selling_price_khr,p.selling_price_usd,p.selling_price_khr,p.cost_price_usd,p.cost_price_khr,p.selling_price_usd,p.selling_price_khr,1,'selling' FROM sales s JOIN products p;
  DELETE FROM system_flags WHERE key='stock_transaction_permit';`

async function shop(edits) {
  const script = await workerScript(edits), raw = new DatabaseSync(':memory:')
  raw.exec('PRAGMA foreign_keys = OFF')
  for (const sql of loadAll()) raw.exec(sql)
  raw.limits.exprDepth = 100
  const env = { DB: d1(raw), CACHE: memoryKv(), ASSETS: memoryR2(), BROADCAST_HUB: durableObject(), SYNC_UPLOADS: durableObject(), PLAN_TIER: 'paid', BUSINESS_OS_PUBLIC_URL: 'https://shop.example.test', BUSINESS_OS_ADMIN_PASSWORD: 'Test-Admin-Pass-2026', BUSINESS_OS_ORGANIZATION_SLUG: 'testorg', EPOCH_SETTLE_MS: '0' }
  const sink = { log() {}, info() {}, debug() {}, warn() {}, error() {} }, caches = memoryCaches()
  const mod = { exports: {} }
  script.runInThisContext()(mod.exports, require, mod, setTimeout, caches, async () => { throw new TypeError('no network') }, sink)
  const ask = async (who, url) => {
    const waits = [], real = JSON.stringify
    let texts = 0
    // Only the list itself: an array whose first row is a sale with its lines.
    JSON.stringify = function (value, ...rest) { if (Array.isArray(value) && value[0]?.items && value[0]?.receipt_number) texts += 1; return real.call(this, value, ...rest) }
    try {
      const response = await mod.exports.default.fetch(new Request(`https://admin.example.test${url}`, { headers: { accept: 'application/json', ...(who ? { cookie: `bos_session=${who}` } : {}) } }), env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
      const text = await response.text()
      await Promise.all(waits)
      return { status: response.status, text, texts, headers: Object.fromEntries(response.headers) }
    } finally { JSON.stringify = real }
  }
  await ask(null, '/api/settings') // the first request makes the organization and the roles
  raw.exec(SEED)
  const org = raw.prepare('SELECT id FROM organizations ORDER BY id LIMIT 1').get().id
  const people = { admin: '{"all":true}', costs: '{"sales":true,"product_cost_view":true}', staff: '{"sales":true,"sales:view_courier_cost":false}' }
  Object.entries(people).forEach(([name, permissions], i) => {
    raw.prepare('INSERT INTO roles(id,name,code,permissions,is_system) VALUES(?,?,?,?,0)').run(901 + i, `Role ${name}`, name === 'admin' ? 'admin' : `role_${name}`, permissions)
    raw.prepare("INSERT INTO users(id,username,name,password,role_id,permissions,is_active,organization_id,must_change_password) VALUES(?,?,?,'x',?,'{}',1,?,0)").run(901 + i, name, name, 901 + i, org)
    raw.prepare("INSERT INTO user_sessions(user_id,token_hash,device_name,device_tz,expires_at,last_seen_at) VALUES(?,?,'Test','Asia/Phnom_Penh','2099-01-01T00:00:00.000Z',datetime('now'))").run(901 + i, createHash('sha256').update(name).digest('hex'))
  })
  ask.permit = (name, permissions) => raw.prepare('UPDATE roles SET permissions = ? WHERE name = ?').run(permissions, `Role ${name}`)
  return ask
}

const COST = /cost_price_usd|cost_price_khr|creation_snapshot_json|secret-snapshot|delivery_actual_cost/
const LIST = (limit) => `/api/sales?page=1&limit=${limit}&startDate=2026-12-01&endDate=2026-12-31`

async function check(edits) {
  const ask = await shop(edits)
  const miss = await ask('admin', LIST(20)), hit = await ask('admin', LIST(20))
  assert.equal(miss.status, 200, miss.text.slice(0, 200))
  const rows = JSON.parse(miss.text)
  assert.equal(rows.length, 20)
  assert.ok(rows.every((row) => row.items.length === 2 && COST.test(JSON.stringify(row))), 'the administrator sees every line and every cost')
  assert.equal(miss.text, JSON.stringify(rows), 'the text is what the rows give')
  assert.equal(miss.texts, 1, 'a miss: turned into text once, for the cache and for the reader')
  assert.equal(hit.texts, 0, 'a hit: the stored text goes out as it is')
  assert.equal(hit.text, miss.text)
  for (const answer of [miss, hit]) {
    assert.equal(answer.headers['content-type'], 'application/json')
    assert.match(answer.headers['cache-control'], /no-store/)
  }
  // The cache was filled by the administrator (20 rows) and by the staff account (10 rows).
  for (const [who, limit] of [['staff', 20], ['costs', 20], ['staff', 10], ['costs', 10]]) {
    const answer = await ask(who, LIST(limit))
    assert.equal(answer.status, 200, answer.text.slice(0, 200))
    const own = JSON.parse(answer.text)
    assert.deepEqual(own.map((row) => row.id), rows.slice(0, limit).map((row) => row.id), `${who}: the same sales in the same order`)
    assert.equal(answer.text.match(/creation_snapshot_json|secret-snapshot|Supplier 1/), null, `${who}: no snapshot and no supplier`)
    if (who === 'staff') assert.equal(answer.text.match(COST), null, 'staff without the courier cost: no cost at all')
    else assert.deepEqual([own[0].items[0].cost_price_usd, own[0].delivery_actual_cost_usd], [rows[0].items[0].cost_price_usd, 0.5], 'a cost viewer keeps both costs')
  }
  const after = await ask('admin', LIST(10))
  assert.equal(after.text, JSON.stringify(rows.slice(0, 10)), 'the administrator after staff: every field again')
  assert.equal(after.texts, 0)
  assert.ok(after.text.includes('Supplier 1'), 'the administrator sees the supplier')
  for (const who of ['admin', 'staff', 'admin']) assert.equal((await ask(who, '/api/sales?page=1&limit=20&startDate=2030-01-01&endDate=2030-01-02')).text, '[]', `${who}: a period without sales`)
  // A right given and taken back while the cached answer is still there.
  ask.permit('staff', '{"all":true}')
  assert.equal((await ask('staff', LIST(20))).text, miss.text, 'made an administrator: every field')
  ask.permit('staff', '{"sales":true,"sales:view_courier_cost":false}')
  assert.equal((await ask('staff', LIST(20))).text.match(COST), null, 'no longer an administrator: no cost')
}

const FAULTS = {
  'the supplier wall is open': { 'lib/acquisitionCostAccess.ts': [['if (hidesSupplier) args[0] = hideSupplier', 'if (false) args[0] = hideSupplier']] },
  'every account gets the stored text': { 'routes/sales.ts': [['isAdminControlUser(user) ? payload : payload.map', 'user ? payload : payload.map']] },
  'turned into text twice': { 'lib/phoneMaskMiddleware.ts': [['args.length === 1 ? answerTextOf(args[0]) : undefined', 'undefined']] },
  'the content type is lost': { 'lib/phoneMaskMiddleware.ts': [["{ 'Content-Type': 'application/json' }", '{}']] },
}

;(async () => {
  await check()
  console.log('PASS the sales list becomes text once, never on a cache hit; staff get their own answer')
  for (const [name, edits] of Object.entries(FAULTS)) {
    await assert.rejects(check(edits), assert.AssertionError, `planted fault not found: ${name}`)
    console.log(`PASS found: ${name}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
