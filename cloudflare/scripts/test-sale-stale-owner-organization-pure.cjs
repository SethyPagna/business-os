'use strict'
// A till page opened before migration 0336 stores the account with no organisation and freezes every sale with offline_owner.organization_id null.
// Once the account has the organisation, the REAL routes/sales.ts must still record that sale (stored none, live set = the same account) and must still refuse
// the other directions: set to none, and one organisation for another. Drives the real POST /api/sales over in-memory node:sqlite with every migration applied.
//
// Run: node scripts/test-sale-stale-owner-organization-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.join(__dirname, '..')
let user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: { all: true }, organization_id: 1 }
const stubs = {
  auth: { requireAuth: async (c, next) => { c.set('user', user); return next() } },
  audit: { audit: async () => {}, changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false },
  cache: { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => 0, getVersionsWithFallback: async (_e, names) => names.map(() => 0), cachedJsonResponse: async (_env, _key, _ttl, fn) => fn() },
  broadcastHub: { broadcast: async () => {} },
  telegram: { formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [], sendTelegramEvent: async () => false, sendReturnTelegramEvent: async () => false },
  undoAppliers: { recordSaleAddItemsUndoSnapshot: async () => null },
}
const modules = new Map()
function load(rel) {
  if (modules.has(rel)) return modules.get(rel).exports
  const mod = { exports: {} }
  modules.set(rel, mod)
  const sourcePath = path.join(root, 'src', rel)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourcePath }).outputText
  const req = (name) => name.startsWith('.') ? (stubs[path.posix.basename(name)] || load(`${path.posix.join(path.posix.dirname(rel), name)}.ts`)) : require(name)
  new Function('require', 'module', 'exports', output)(req, mod, mod.exports)
  return mod.exports
}
const salesApp = load('routes/sales.ts').default
const ownership = load('lib/offlineSaleOwnership.ts')
const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort().map((name) => fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))

function fixture() {
  const sql = new DatabaseSync(':memory:')
  sql.exec('PRAGMA foreign_keys = OFF;')
  for (const text of migrations) sql.exec(text)
  const meta = (result) => ({ meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } })
  const statement = (text, values = []) => ({
    text, values,
    bind: (...next) => statement(text, next.map((value) => value === undefined ? null : typeof value === 'boolean' ? Number(value) : value)),
    first: async () => sql.prepare(text).get(...values) ?? null,
    all: async () => ({ results: sql.prepare(text).all(...values) }),
    run: async () => meta(sql.prepare(text).run(...values)),
  })
  const DB = {
    prepare: (text) => statement(text),
    async batch(statements) {
      sql.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map(({ text, values }) => {
          const prepared = sql.prepare(text)
          if (/^\s*(SELECT|WITH)\b/i.test(text)) return { results: prepared.all(...values), meta: { changes: 0 } }
          if (prepared.columns().length > 0) {
            const before = sql.prepare('SELECT total_changes() AS n').get().n
            const rows = prepared.all(...values)
            return { results: rows, meta: sql.prepare('SELECT total_changes() - ? AS changes, last_insert_rowid() AS last_row_id').get(before) }
          }
          return meta(prepared.run(...values))
        })
        sql.exec('COMMIT')
        return results
      } catch (error) { sql.exec('ROLLBACK'); throw error }
    },
  }
  const ctx = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException() {} }
  seedStockFixture(sql, () => sql.exec(`
    INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('exchange_rate','4200','s1'),('change_exchange_rate','4200','s1'),('pos_payment_methods','["ABA Bank","Cash"]','s1');
    INSERT INTO branches(id,name,is_active,is_default) VALUES(1,'Shop',1,1);
    INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd) VALUES(1,'Serum',1,10,NULL);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,10);
  `))
  const post = async (body) => { const response = await salesApp.request('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, ctx); return { status: response.status, body: await response.json() } }
  return { sql, post }
}
let seq = 0
const sale = (owner) => ({
  offline_owner: owner, money_precision_version: 1, branch_id: 1, payment_currency: 'USD',
  items: [{ product_id: 1, quantity: 1, applied_price_usd: 5, branch_id: 1, client_line_key: `stale-line-${++seq}`, pricing_source: 'manual', selling_price_input_usd: 5,
    pricing_quote: { gross_usd: 5, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 5, total_khr: 21000 } }],
  payment_details: [{ method: 'ABA Bank', amount_usd: 5, amount_khr: 0 }], amount_paid_usd: 5, amount_paid_khr: 0,
  change_is_actual: true, change_usd: 0, change_khr: 0, client_request_id: `stale-owner-sale-${seq}`,
})
const ownerOf = (organization) => ({ ...ownership.canonicalOfflineSaleOwner({ ...user, organization_id: 1 }, 'http://localhost/'), organization_id: organization })
const salesRecorded = (f) => f.sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n

let passed = 0
async function check(name, run) { await run(); passed++; console.log(`PASS ${name}`) }
;(async () => {
  await check('a sale frozen with owner organisation null by a page opened before the migration is recorded for the account that has the organisation now', async () => {
    user = { ...user, organization_id: 1 }
    const f = fixture()
    const res = await f.post(sale(ownerOf(null)))
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(salesRecorded(f), 1)
    assert.equal(res.body.offline_owner.organization_id, 1, 'the answer names the owner as it is now')
  })
  await check('control: owner and account both without an organisation, and both with the same one, are recorded', async () => {
    for (const organization of [null, 1]) {
      user = { ...user, organization_id: organization }
      const f = fixture()
      const res = await f.post(sale(ownerOf(organization)))
      assert.equal(res.status, 200, JSON.stringify(res.body))
    }
  })
  await check('the other directions stay refused and record nothing: an owner with an organisation against an account with none, and one organisation against another', async () => {
    for (const [live, stored] of [[null, 1], [1, 2], [2, 1]]) {
      user = { ...user, organization_id: live }
      const f = fixture()
      const res = await f.post(sale(ownerOf(stored)))
      assert.equal(res.status, 409, `live ${live}, stored ${stored}`)
      assert.equal(res.body.code, 'offline_owner_mismatch')
      assert.equal(salesRecorded(f), 0)
    }
  })
  await check('another account is still refused whatever the organisation', async () => {
    user = { ...user, organization_id: 1 }
    const f = fixture()
    const res = await f.post(sale({ ...ownerOf(null), actor_id: 2 }))
    assert.equal(res.status, 409)
    assert.equal(salesRecorded(f), 0)
  })
  await check('the till stamp (frontend stampOfflineSaleOwner) accepts a frozen owner with no organisation for the same account that has one now, and refuses every other change', async () => {
    const sourcePath = path.join(root, '..', 'frontend', 'src', 'api', 'offlineQueueOwnership.ts')
    const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourcePath }).outputText
    let account = { id: 1, organization_id: 1 }
    const store = { getItem: () => JSON.stringify(account) }
    const deps = { '../constants.ts': { STORAGE_KEYS: { USER: 'user' } }, './httpState.ts': { getSyncServerUrl: () => 'http://localhost' } }
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', output)((name) => deps[name], mod, mod.exports)
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
    const previousWindow = globalThis.window
    globalThis.window = { location: { origin: 'http://localhost' }, sessionStorage: store, localStorage: store }
    try {
      const frozen = (actor, organization) => ({ client_request_id: 'frozen-1', offline_owner: { version: 1, actor_id: actor, organization_id: organization, authority: 'http://localhost', runtime: 'cloudflare-workers' } })
      const stampFor = (live, actor, stored) => { account = { id: 1, organization_id: live }; return () => mod.exports.stampOfflineSaleOwner(frozen(actor, stored)) }

      account = { id: 1, organization_id: 1 }
      const fresh = mod.exports.stampOfflineSaleOwner({ client_request_id: 'fresh-1' })
      assert.equal(fresh.offline_owner.organization_id, 1, 'control: a payload with no owner is stamped with the live one')

      const accepted = stampFor(1, 1, null)()
      assert.equal(accepted.offline_owner.actor_id, 1)
      assert.equal(accepted.offline_owner.organization_id, 1, 'stored none, live set, same account: stamped with the live organisation')
      assert.equal(accepted.client_request_id, 'frozen-1', 'the rest of the frozen body is kept')

      assert.equal(stampFor(1, 1, 1)().offline_owner.organization_id, 1, 'control: equal organisations')
      assert.equal(stampFor(null, 1, null)().offline_owner.organization_id, null, 'control: both none')

      assert.throws(stampFor(null, 1, 1), /Keep this pending sale/, 'stored set, live none')
      assert.throws(stampFor(1, 1, 2), /Keep this pending sale/, 'stored 2, live 1')
      assert.throws(stampFor(2, 1, 1), /Keep this pending sale/, 'stored 1, live 2')
      for (const [live, stored] of [[1, null], [1, 1], [null, null]]) assert.throws(stampFor(live, 2, stored), /Keep this pending sale/, `another account, live ${live}, stored ${stored}`)
    } finally {
      if (hadWindow) globalThis.window = previousWindow
      else delete globalThis.window
    }
  })
  console.log(`${passed} groups passed`)
})().catch((error) => { console.error(error); process.exit(1) })
