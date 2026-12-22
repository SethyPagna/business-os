'use strict'
// A customer or supplier with history is never deleted (owner rule: history is never deleted). A restored contact gets a
// new id, so its sales, returns, points, lots, invoices and website account would point at nothing for good.
// Both hard-delete writers: DELETE /api/{customers|suppliers}/:id (the real route) and the bulk-delete engine, on the
// full migrated schema.
//
// Run (from cloudflare/scripts): node test-contact-history-delete-guard-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const source = fs.readFileSync(path.join(__dirname, 'test-contact-merge-n-records-native.cjs'), 'utf8')
const harnessBase = source.split('// Three customers the system detects as one person')[0]
const ANCHOR = "'../lib/anonymousCustomer': load('lib/anonymousCustomer.ts'),"
const EXTRA = [
  "'../lib/contactDeleteGuard': load('lib/contactDeleteGuard.ts'),",
  "'../lib/audit': load('lib/audit.ts', { './db': { getDb: () => state.db }, './actorSnapshot': load('lib/actorSnapshot.ts') }),",
].map((line) => '\n  ' + line).join('')
const harnessReal = harnessBase.replace(ANCHOR, ANCHOR + EXTRA)
if (harnessReal === harnessBase) throw new Error('the contacts override anchor moved')

const checks = `
async function del(url) {
  const res = await app.request(url, { method: 'DELETE' }, {}, { waitUntil: () => {} })
  const text = await res.text()
  try { return { status: res.status, body: JSON.parse(text) } } catch { throw new Error('DELETE ' + url + ' ' + res.status + ': ' + text) }
}
const CUSTOMERS = "INSERT INTO customers(id,name,phone,address,notes,updated_at) VALUES (1,'Has History','012 111 111','Street 1','vip','2026-09-01 10:00:00'),(2,'Free','012 222 222','Street 2','note','2026-09-02 10:00:00');"
const SUPPLIERS = "INSERT INTO suppliers(id,name,phone,updated_at) VALUES (1,'Has History','012 111 111','2026-09-01 10:00:00'),(2,'Free','012 222 222','2026-09-02 10:00:00');" +
  "INSERT INTO products(id,name) VALUES (101,'Rice');"
const CUSTOMER_HISTORY = {
  'a sale': "INSERT INTO sales(id,receipt_number,customer_id) VALUES (11,'R-11',1)",
  'a return': "INSERT INTO returns(id,customer_id,customer_name,return_scope) VALUES (21,1,'Has History','customer')",
  'a points row': "INSERT INTO loyalty_point_adjustments(id,customer_id,points) VALUES (41,1,5)",
  'a shared post': "INSERT INTO customer_share_submissions(id,customer_id,customer_name) VALUES (31,1,'Has History')",
  'a website account': "INSERT INTO portal_accounts(id,membership_id,name,phone,password_hash,contact_id) VALUES (51,'P-1','Has History','012111111','hash',1)",
  'an old invoice': "INSERT INTO customer_receivables(id,legacy_id,customer_id,customer_name,invoice_date,status,source_file,source_row) VALUES (61,1,1,'Has History','2026-01-01','outstanding','ar.csv',1)",
}
const SUPPLIER_HISTORY = {
  'a lot': "INSERT INTO product_batches(id,variant_product_id,batch_key,supplier_id,supplier_name) VALUES (201,101,'b1',1,'Has History')",
  'a supplier return': "INSERT INTO returns(id,supplier_id,supplier_name,return_scope) VALUES (22,1,'Has History','supplier')",
  'an invoice': "INSERT INTO supplier_invoices(id,legacy_id,source_branch,supplier_id,supplier_name,invoice_date,status,source_file,source_row) VALUES (71,1,'main',1,'Has History','2026-01-01','outstanding','ap.csv',1)",
}
const TABLES = ['customers', 'suppliers', 'sales', 'returns', 'loyalty_point_adjustments', 'customer_share_submissions', 'portal_accounts', 'customer_receivables', 'product_batches', 'supplier_invoices', 'audit_logs']

async function main() {
  for (const [table, seed, histories] of [['customers', CUSTOMERS, CUSTOMER_HISTORY], ['suppliers', SUPPLIERS, SUPPLIER_HISTORY]]) {
    for (const [what, sql] of Object.entries(histories)) {
      await check(table + ': DELETE of a contact with ' + what + ' is 409 and changes nothing', async () => {
        const raw = fresh(seed + sql)
        const before = dump(raw, TABLES)
        const r = await del('/api/' + table + '/1')
        assert.equal(r.status, 409, JSON.stringify(r.body))
        assert.equal(r.body.code, 'contact_has_history')
        assert.match(r.body.error, /Has History/)
        assert.equal(dump(raw, TABLES), before)
      })
    }
    await check(table + ': a contact with no history still deletes, and the audit row keeps the whole row', async () => {
      const raw = fresh(seed + Object.values(histories)[0])
      const row = one(raw, 'SELECT * FROM ' + table + ' WHERE id = 2')
      const r = await del('/api/' + table + '/2')
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.deepEqual(rows(raw, 'SELECT id FROM ' + table + ' ORDER BY id'), [{ id: 1 }])
      const audit = one(raw, "SELECT old_value FROM audit_logs WHERE action='delete' AND record_id = 2")
      assert.deepEqual(JSON.parse(audit.old_value), row)
    })
    await check(table + ': history added between the read and the delete still refuses (same batch)', async () => {
      const raw = fresh(seed)
      state.hook = (db) => db.exec(table === 'customers'
        ? "INSERT INTO sales(id,receipt_number,customer_id) VALUES (11,'R-11',2)"
        : "INSERT INTO returns(id,supplier_id,supplier_name,return_scope) VALUES (22,2,'Free','supplier')")
      const r = await del('/api/' + table + '/2')
      assert.equal(r.status, 409, JSON.stringify(r.body))
      assert.equal(rows(raw, 'SELECT id FROM ' + table).length, 2)
    })
  }

  const { makeLoader, quietly } = require('./harness/free_call_budget.cjs')
  const realDb = makeLoader({})('lib/db.ts')
  for (const [table, seed, sql] of [
    ['customers', CUSTOMERS, CUSTOMER_HISTORY['a sale'] + ';' + CUSTOMER_HISTORY['a return'].replace(',1,', ',3,')],
    ['suppliers', SUPPLIERS, SUPPLIER_HISTORY['a lot'] + ';' + SUPPLIER_HISTORY['a supplier return'].replace(",1,'", ",3,'")],
  ]) {
    await check(table + ': bulk delete keeps and names every contact with history and deletes the rest', async () => {
      const raw = fresh(seed + 'INSERT INTO ' + table + "(id,name) VALUES (3,'Returned only'),(4,'Also free');" + sql)
      const env = { PLAN_TIER: 'free', queue: [] }
      const engine = makeLoader({
        './db': { getDb: (e) => e.DB, getImportFencedDb: async (e) => e.DB, isImportMaintenanceFenceError: () => false, isRetryableD1Error: realDb.isRetryableD1Error },
        './queueDispatch': { dispatchImportWork: async (e, m) => { e.queue.push(m); return 'queued' } },
        './cache': { bumpVersion: async () => {} },
        '../durable-objects/broadcastHub': { broadcast: async () => {} },
        './importEngine': { runD1BatchInChunks: async (db, s) => { if (s.length) await db.batch(s) } },
      })('lib/bulkDeleteEngine.ts')
      env.DB = { prepare: state.db.prepare, batch: state.db.batch, batchOnce: state.db.batch }
      const { jobId } = await engine.createBulkDeleteJob(env, table, [1, 2, 3, 4], 'cleanup', { id: 7, name: 'ana' })
      while (env.queue.length) { const m = env.queue.shift(); await quietly(() => engine.runBulkDeleteJob(env, m.jobId)) }
      assert.deepEqual(rows(raw, 'SELECT id FROM ' + table + ' ORDER BY id'), [{ id: 1 }, { id: 3 }])
      const job = one(raw, 'SELECT status, failed_ids_json, last_error FROM bulk_delete_jobs WHERE id = ?', jobId)
      assert.equal(job.status, 'completed')
      assert.deepEqual(JSON.parse(job.failed_ids_json).sort(), [1, 3])
      assert.match(job.last_error, /^contact_has_history: /)
      assert.deepEqual(rows(raw, "SELECT record_id FROM audit_logs WHERE action='delete' ORDER BY record_id").map((r) => Number(r.record_id)), [2, 4])
    })
  }

  console.log(failed ? '\\n' + failed + ' check(s) failed' : '\\nall checks passed')
  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
`
const runner = new Module(__filename, module)
runner.filename = __filename
runner.paths = module.paths
runner._compile(harnessReal + checks, __filename)
