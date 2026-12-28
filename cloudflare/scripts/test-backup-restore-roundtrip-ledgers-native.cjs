// Native (workerd D1) backup -> restore round trip on the full migration chain
// for the ledgers that decide stock math and idempotency: stock_mutation_receipts
// (0192), imported_sale_stock_skip_0235 and its guard, and
// sale_status_normalization_ledger (0263). Rows must survive byte-identically,
// and password_reset_requests (transient reset requests) must never reach a backup. The immutable
// history tables (0259 inventory checks, 0224 branch cutovers) round-trip too: their guards carry the
// restore carve-out of 0268.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')
const root = path.resolve(__dirname, '..')

const COVERED = ['import_stock_action_guards', 'stock_mutation_receipts', 'imported_sale_stock_skip_0235', 'imported_sale_stock_skip_guard_0235', 'sale_status_normalization_ledger']
const HISTORY = ['inventory_check_sessions', 'inventory_check_items', 'inventory_check_events', 'branch_cutovers']
const CUTOVER_ID = '00000000-0000-4000-8000-000000000001'
const HEX = 'a'.repeat(64)
const cutoverStep = (phase, set = '') => `UPDATE branch_cutovers SET phase='${phase}', revision=revision+1${set} WHERE operation_id='${CUTOVER_ID}'`
const HISTORY_SEED = [
  `INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at)
     VALUES('s-ខ្មែរ',1,1,7,'Count ខ្មែរ','{"a":1}','2026-10-01 00:00:00','2026-10-01 00:00:01'),('s2',1,1,7,'Second','{}','2026-10-02','2026-10-02')`,
  `INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json)
     VALUES('s-ខ្មែរ',11,1,'{"n":"x"}',3.5,'{}'),('s-ខ្មែរ',12,1,'{}',NULL,'{}')`,
  `INSERT INTO inventory_check_events(id,session_id,product_id,actor_id,action,request_id,request_hash,before_json,after_json,result_json,created_at)
     VALUES(5,'s-ខ្មែរ',NULL,7,'create','r1','h1','{}','{}','{}','2026-10-01'),(9,'s-ខ្មែរ',11,7,'observe','r2','h2','{}','{"q":3}','{}','2026-10-01')`,
  `INSERT INTO branch_cutovers(operation_id,begin_request_id,actor_id,organization_id,control_incarnation,maintenance_token,
     source_branch_id,target_branch_id,intent_json,intent_digest,source_preimage_json,target_preimage_json,maintenance_flag_json,
     capture_digest,snapshot_digest,verification_digest,created_at,updated_at)
     VALUES('${CUTOVER_ID}','begin_request_1',7,'org','00000000-0000-4000-8000-000000000090','00000000-0000-4000-8000-000000000091',1,2,'{}','${HEX}',
     '{"id":1}','{"id":2}','{}','${HEX}','${HEX}','${HEX}','2026-10-01 00:00:00','2026-10-01 00:00:00')`,
  cutoverStep('snapshots', `, manifest_json='{}', manifest_digest='${HEX}'`), cutoverStep('verifying'), cutoverStep('ready'),
  cutoverStep('completed', `, terminal_json='{"version":1,"operationId":"${CUTOVER_ID}","kind":"completed"}'`),
]
const SEED = [
  // The marks of written import rows (lib/importRowsWritten.ts) belong to no import, and one import may be gone.
  `INSERT INTO import_stock_action_guards(job_id,action_key,guard_key,guard_value)
     VALUES('written_rows','11:1:add:5:2026-10-01','2026-10-01T03:00:00|7|gone|2',1),('written_rows_undated','11:1:set:2.5:','2026-10-01T03:00:00||gone|3',1)`,
  `INSERT INTO stock_mutation_receipts(id,actor_id,request_id,kind,request_json,written,response_status,response_json,created_at,completed_at)
     VALUES(41,7,'req-ខ្មែរ-1','adjust','{"lines":[{"p":1,"d":2.5}]}',1,200,'{"ok":true}','2026-10-01 01:02:03','2026-10-01 01:02:04'),
           (57,7,'req-2','receive','{"lines":[]}',0,NULL,NULL,'2026-10-02 00:00:00',NULL)`,
  `INSERT INTO imported_sale_stock_skip_0235(sale_id,client_request_id,receipt_number,sale_status,updated_at_before,stock_skipped_before,stock_skipped_at_before,stock_skipped_by_name_before,applied,applied_at)
     VALUES(901,'sales-import:job1:3','R-901','Completed','2026-09-01 00:00:00',0,NULL,NULL,1,'2026-10-03 00:00:00'),
           (902,'sales-import:job1:4',NULL,NULL,NULL,0,NULL,NULL,0,NULL)`,
  `INSERT INTO imported_sale_stock_skip_guard_0235(check_name,ok) VALUES('probe_check_a',1),('probe_check_b',1)`,
  `INSERT INTO sale_status_normalization_ledger(sale_id,sale_status_before,status_before_return_before,status_before_cancel_before,sale_status_after,status_before_cancel_after,return_state_after,loyalty_accrual_before,migrated_at)
     VALUES(801,'Returned','Completed',NULL,'Completed',NULL,'full',1,'2026-10-20 00:00:00'),(802,NULL,NULL,'Not Paid','Cancelled','Not Paid',NULL,NULL,'2026-10-20 00:00:01')`,
  `INSERT INTO password_reset_requests(user_id,request_ip,device_name) VALUES(1,'203.0.113.9','secret-device-must-not-leave')`,
]

async function main() {
  const bundle = await build({ stdin: { resolveDir: root, loader: 'ts', contents: `
    import { createCloudflareBackup, restoreCloudflareBackup } from './src/lib/backup.ts';
    export default { async fetch(request, bindings) {
      const input = await request.json();
      const env = { ...bindings, BACKUP_QUEUE: undefined };
      if (input.mode === 'backup') {
        const result = await createCloudflareBackup(env, 'manual');
        // gzip on the paid tier (real CompressionStream here); read either form
        const bytes = new Uint8Array(await (await bindings.ASSETS.get(result.key)).arrayBuffer());
        const text = bytes[0] === 0x1f && bytes[1] === 0x8b ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text() : new TextDecoder().decode(bytes);
        return Response.json({ key: result.key, text });
      }
      let error = null;
      try { await restoreCloudflareBackup(env, input.key, undefined, input.token) } catch (e) { error = e.message }
      return Response.json({ error });
    }}
  ` }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['node:*', 'cloudflare:*'] })
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], r2Buckets: ['ASSETS'], kvNamespaces: ['CACHE'], log: new Log(LogLevel.ERROR) })
  try {
    const db = await mf.getD1Database('DB')
    const dir = path.join(root, 'migrations')
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
      for (const sql of split(fs.readFileSync(path.join(dir, name), 'utf8'))) {
        try { await db.prepare(sql).run() } catch (error) { throw new Error(name + ': ' + error.message) }
      }
    }
    for (const t of [...COVERED, 'password_reset_requests']) await db.prepare(`DELETE FROM ${t}`).run()
    for (const sql of [...SEED, ...HISTORY_SEED]) await db.prepare(sql).run()
    const dump = async () => JSON.stringify(await Promise.all([...COVERED, ...HISTORY].map(async (t) =>
      [t, (await db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all()).results])))
    const call = async (input) => {
      const response = await mf.dispatchFetch('http://local.test/', { method: 'POST', body: JSON.stringify(input) })
      assert.equal(response.status, 200, await response.clone().text())
      return response.json()
    }

    const before = await dump()
    const { key, text } = await call({ mode: 'backup' })
    const doc = JSON.parse(text)
    for (const t of [...COVERED, ...HISTORY]) assert.ok(doc.tables[t], `${t} is in the backup`)
    assert.equal(doc.tables.stock_mutation_receipts.rows.length, 2)
    assert.ok(!('password_reset_requests' in doc.tables), 'password_reset_requests is not a backup table')
    assert.ok(!text.includes('secret-device-must-not-leave'), 'reset-request data never reaches the backup bytes')
    assert.equal(doc.tables.branch_cutovers.rows[0].phase, 'completed')
    console.log('PASS backup carries the four ledgers, the marks of imported rows, the four history tables and none of password_reset_requests')

    for (const t of COVERED) await db.prepare(`DELETE FROM ${t}`).run()
    await db.prepare("INSERT INTO stock_mutation_receipts(actor_id,request_id,kind,request_json) VALUES(9,'live-only','adjust','{}')").run()
    await db.prepare("INSERT INTO sale_status_normalization_ledger(sale_id,sale_status_after) VALUES(1,'Completed')").run()
    assert.notEqual(await dump(), before)
    const token = 'roundtrip-token'
    const state = JSON.stringify({
      mode: 'restore', token, backupKey: key, phase: 'deleting', startedAt: '2026-10-21T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z', startedBy: 'fixture',
    })
    await db.batch([
      db.prepare("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'"),
      db.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance',?)").bind(state),
      db.prepare("DELETE FROM system_flags WHERE key='stock_transaction_permit'"),
    ])
    // The guards refuse these deletes until the restore flag is set; the restore itself deletes the same way.
    for (const t of [...HISTORY].reverse()) await db.prepare(`DELETE FROM ${t}`).run()
    await db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('live-only',1,1,7,'Live','{}','x','x')").run()
    assert.notEqual(await dump(), before)
    const restored = await call({ mode: 'restore', key, token })
    assert.equal(restored.error, null, restored.error)
    assert.equal(await dump(), before, 'restored rows are byte-identical, ids included')
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM password_reset_requests').first()).n, 1, 'restore leaves live reset requests alone')
    console.log('PASS restore returns every covered and history row byte-identically on the full migration chain')
  } finally { await mf.dispose() }
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
