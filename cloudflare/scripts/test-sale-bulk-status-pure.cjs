const productStockGuard = require('./harness/product_stock_guard.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const { sqliteD1Call } = require('./harness/sqlite_d1_bindings.cjs')
// Actual Hono routes + actual D1 adapter + real SQLite transactions. No SQL mocks.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const Database = require('better-sqlite3')
const root = path.join(__dirname, '..')
const recordContract = JSON.parse(fs.readFileSync(path.join(root, '..', 'outputs', 'takeover-20260908', 'f74-sales-records-backend-contract.json'), 'utf8'))
let user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: { all: true } }
const cache = new Map()
const actual = new Set(['stockTransaction','acquisitionCostAccess','courierCostAccess','actorSnapshot','businessDateWindow','businessMaintenanceGuard','movementBranchName','db','permissions','saleBulkStatus','saleBulkUpdate','saleRecordEvents','saleTransitions','saleTotals','sqlBinding','productBatches','batchCode','salesStatus','saleStatusResolution','financialPrecision','undoAppliers','branchWrites','branchRoles','branchRoleGuards','branchEffect','conflictControl','searchMatch','returnRefundSplit','failureText'])
function load(rel) {
  if (cache.has(rel)) return cache.get(rel).exports
  const mod = { exports: {} }; cache.set(rel,mod)
  const source = fs.readFileSync(path.join(root,'src',rel),'utf8')
  const output = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  const req = name => {
    if (name.endsWith('/productStockGuard')) return productStockGuard
    if (name.endsWith('/removedProducts')) return productStockGuard.removedProducts
    if (name==='hono') return require(name)
    if (name.endsWith('/auth')) return { requireAuth: async(c,next)=>{c.set('user',user);return next()} }
    if (name.endsWith('/cache')) return {bumpVersion:async()=>{},bumpVersions:async()=>{},getVersionWithFallback:async()=>0, getVersionsWithFallback: async (_e, names) => names.map(() => 0)}
    if (name.endsWith('/broadcastHub')) return {broadcast:async()=>{}}
    if (name.endsWith('/audit')) return {audit:async()=>{}}
    if (name.endsWith('/telegram')) return {formatSaleTelegramLines:()=>[],formatSaleStatusTelegramLines:()=>[],sendTelegramEvent:async()=>{},telegramMoney:()=>''}
    if (name.endsWith('/stockCrossingAlert')) return {recordStockCrossings:async(_env,input)=>{(globalThis.__crossingCalls ||= []).push(input);return {crossings:0,claimed:0,sent:0}}}
    if (rel.endsWith('saleRecordEvents.ts') && name === './saleRecords') return { SALE_RECORD_FIELDS: recordContract.fields, SALE_RECORD_KINDS: recordContract.kinds }
    if (name.startsWith('.')) {
      const target=path.posix.normalize(path.posix.join(path.posix.dirname(rel),name))+'.ts'
      if(actual.has(path.posix.basename(name))) return load(target)
      return {}
    }
    return require(name)
  }
  new Function('require','module','exports',output)(req,mod,mod.exports)
  return mod.exports
}
const sales = load('routes/sales.ts').default
const history = load('routes/actionHistory.ts').default
const helper = load('lib/saleBulkStatus.ts')
function fixture(migrate = true) {
  const sql=new Database(':memory:')
  sql.pragma('foreign_keys = OFF')
  for(const file of fs.readdirSync(path.join(root,'migrations')).filter(f=>f.endsWith('.sql') && (migrate || Number(f.slice(0,4)) < 120)).sort()) sql.exec(fs.readFileSync(path.join(root,'migrations',file),'utf8'))
  const seedCurrentStock = () => sql.exec("INSERT INTO branches(id,name) VALUES(1,'Shop'),(2,'Warehouse'); INSERT INTO products(id,name,stock_quantity) VALUES(1,'A',100),(2,'B',100); INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,50),(1,2,50),(2,1,100)")
  if (migrate) {
    seedStockFixture(sql, seedCurrentStock)
    assert.throws(() => sql.prepare('UPDATE branch_stock SET quantity=quantity WHERE product_id=1').run(), /stock_transaction_required/)
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
  } else {
    assert.equal(sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_schema_epoch'").get().n, 0)
    seedCurrentStock()
  }
  let failAt=null, beforeBatch=null, batches=0, reads=0
  const readRows=[]
  const env={DB:{
    prepare(text) {
      return {bind(...params) {
        if(params.length>100) throw Error('too many SQL variables')
        return {text,params, async first(){reads++;return sqliteD1Call(sql.prepare(text), 'get', params)||null}, async all(){reads++;const results=sqliteD1Call(sql.prepare(text), 'all', params);readRows.push({text,bindings:params.length,rows:results.length});return {results}},async run(){const r=sqliteD1Call(sql.prepare(text), 'run', params);return {meta:{changes:r.changes,last_row_id:Number(r.lastInsertRowid)}}}}
      }}
    },
    async batch(statements) {
      batches++
      if(beforeBatch) {const fn=beforeBatch;beforeBatch=null;await fn()}
      return sql.transaction(()=>statements.map((s,i)=>{if(failAt!==null&&(i===failAt||s.text.includes(failAt)))throw Error('injected failure');const r=sqliteD1Call(sql.prepare(s.text), 'run', s.params);return {meta:{changes:r.changes,last_row_id:Number(r.lastInsertRowid)}}}))()
    }
  }}
  const ctx={waitUntil(){},passThroughOnException(){}}
  const call=async(app,url,body,method='POST')=>{assert.equal(sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n,0);const response=await app.request(url,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)},env,ctx);const text=await response.text();let parsed;try{parsed=JSON.parse(text)}catch{parsed={error:text}}return {status:response.status,body:parsed}}
  return {sql,env,call,fail(value){failAt=value},barrier(fn){beforeBatch=fn},metrics:()=>({batches,reads,readRows})}
}
function seed(f,count=9) {
  for(let id=1;id<=count;id++) {
    f.sql.prepare("INSERT INTO sales(id,receipt_number,sale_status,branch_id,updated_at) VALUES(?,?,?,1,'same-second')").run(id,`R${id}`,id<=7?'awaiting_payment':'completed')
    f.sql.prepare('INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id) VALUES(?,?,1,\'A\',2,1)').run(id,id)
  }
}
function request(f,target='completed',key='request-0001') {
  return {client_request_id:key,target_status:target,items:f.sql.prepare('SELECT id,sale_status expected_status,updated_at expected_updated_at FROM sales ORDER BY id').all(),...(target==='cancelled'?{cancel_reason:'mistake'}:{})}
}
function snapshot(f) {
  return JSON.stringify(['sales','sale_items','products','product_batches','branch_stock','branch_batch_stock','sale_item_batch_allocations','damaged_stock_lots','fees','inventory_movements','undo_snapshots','action_history','sale_bulk_operations','sale_bulk_members','sale_record_events','sale_write_revisions','audit_logs'].map(t=>[t,f.sql.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]))
}
async function replay(f,id,direction='undo',generation=0) {return f.call(history,`/${id}/${direction}`,{require_applied:true,expected_generation:generation})}
async function run() {
  for (const marker of ['{"mode":"reset"}', '{"mode":"restore"}', '{corrupt']) {
    const f = fixture(); seed(f, 1)
    const input = request(f, 'completed', 'maintenance-status-0001')
    const before = snapshot(f)
    f.barrier(() => seedStockFixture(f.sql, () => f.sql.prepare("INSERT INTO system_flags(key,value) VALUES('maintenance',?)").run(marker)))
    const refused = await f.call(sales, '/bulk-status', input)
    assert.notEqual(refused.status, 200, 'maintenance arriving after HTTP precheck must refuse commit')
    assert.equal(f.sql.prepare("SELECT value FROM system_flags WHERE key='maintenance'").get()?.value, marker, 'the competing maintenance write actually committed')
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0, 'the competing setup closed admission before business dispatch')
    assert.equal(snapshot(f), before, 'refusal must leave stock, audit, receipt and history untouched')
    f.sql.prepare("DELETE FROM system_flags WHERE key='maintenance'").run()
    assert.equal((await f.call(sales, '/bulk-status', input)).status, 200, 'same request succeeds after release')
  }
  console.log('PASS actual Hono bulk status rejects reset/restore/corrupt marker inserted at commit without effect drift')
  {
    // Cost-unknown S6 (owner, 14 Oct 2026): a grouped status change moves stock with the line's OWN cost.
    // An unrecorded cost stays NULL, a recorded $0 stays 0, a held (damaged) lot is priced at the held lot's
    // own cost -- never a literal 0 and never today's catalog cost -- and the exact inverse repeats the saved cost.
    const costRows = f => f.sql.prepare('SELECT movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr FROM inventory_movements WHERE reference_id=1 ORDER BY id').all()
    const NULLS = { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null }
    for (const [label, usd, khr, expected] of [
      ['unrecorded', null, null, NULLS],
      ['recorded $0', 0, 0, { unit_cost_usd: 0, unit_cost_khr: 0, total_cost_usd: 0, total_cost_khr: 0 }],
      ['recorded cost', 4, 100, { unit_cost_usd: 4, unit_cost_khr: 100, total_cost_usd: 8, total_cost_khr: 200 }],
    ]) {
      const f = fixture(); seed(f, 1)
      f.sql.prepare('UPDATE sale_items SET cost_price_usd=?, cost_price_khr=? WHERE id=1').run(usd, khr)
      const applied = await f.call(sales, '/bulk-status', request(f, 'cancelled', 'cost-' + label.replace(/\W/g, '')))
      assert.equal(applied.status, 200, JSON.stringify(applied))
      assert.deepEqual(costRows(f), [{ movement_type: 'return', quantity: 2, ...expected }], label + ': the cancel restock movement carries the line cost exactly')
      assert.equal((await replay(f, applied.body.actionHistoryId)).status, 200)
      assert.deepEqual(costRows(f), [{ movement_type: 'return', quantity: 2, ...expected }, { movement_type: 'sale', quantity: -2, ...expected }], label + ': the exact inverse repeats the saved cost (a NULL survives the saved snapshot)')
    }
    const held = fixture(); seed(held, 1)
    seedStockFixture(held.sql, () => held.sql.exec(`UPDATE products SET cost_price_usd=9 WHERE id=1;
      INSERT INTO damaged_stock_lots(id,product_id,product_name,branch_id,quantity,quantity_remaining,unit_cost_usd) VALUES(1,1,'A',1,5,3,3);
      UPDATE sale_items SET damaged_lot_id=1, cost_price_usd=9, cost_price_khr=NULL WHERE id=1`))
    const heldApplied = await held.call(sales, '/bulk-status', request(held, 'cancelled', 'cost-held-lot'))
    assert.equal(heldApplied.status, 200, JSON.stringify(heldApplied))
    assert.deepEqual(costRows(held), [{ movement_type: 'damage_in', quantity: 2, unit_cost_usd: 3, unit_cost_khr: null, total_cost_usd: 6, total_cost_khr: null }], 'a held lot returns to the lot at its OWN cost 3 (old: literal 0; catalog is 9)')
    const heldNull = fixture(); seedStockFixture(heldNull.sql, () => heldNull.sql.exec(`INSERT INTO damaged_stock_lots(id,product_id,product_name,branch_id,quantity,quantity_remaining,unit_cost_usd) VALUES(1,1,'A',1,5,3,NULL);`)); seed(heldNull, 1)
    seedStockFixture(heldNull.sql, () => heldNull.sql.exec('UPDATE products SET cost_price_usd=9 WHERE id=1; UPDATE sale_items SET damaged_lot_id=1, cost_price_usd=9 WHERE id=1'))
    assert.equal((await heldNull.call(sales, '/bulk-status', request(heldNull, 'cancelled', 'cost-held-null'))).status, 200)
    assert.deepEqual(costRows(heldNull), [{ movement_type: 'damage_in', quantity: 2, ...NULLS }], 'a held lot with no recorded cost stays unknown, it is not priced at the catalog cost')
    console.log('PASS grouped sale status movements keep NULL / $0 / held-lot cost, and undo repeats them')
  }
  for (const inactiveSql of ['0', 'NULL']) for (const restoringFirst of [true, false]) {
    const f=fixture();seed(f,1)
    seedStockFixture(f.sql, () => f.sql.exec(`UPDATE sales SET sale_status='${restoringFirst?'completed':'cancelled'}',status_before_cancel='completed' WHERE id=1;
      INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(1,1,'archived-lot','2026-09-03',${restoringFirst?inactiveSql:1});
      INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(1,1,${restoringFirst?0:2});
      UPDATE sale_items SET batch_id=1,cost_price_usd=4 WHERE id=1;
      INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity,released_quantity,released_at)
        VALUES(1,1,1,1,2,${restoringFirst?0:2},${restoringFirst?'NULL':"'released'"});
      CREATE TRIGGER test_active_lot_insert BEFORE INSERT ON branch_batch_stock WHEN NEW.quantity>0
        AND NOT EXISTS(SELECT 1 FROM product_batches WHERE id=NEW.batch_id AND is_active=1)
        BEGIN SELECT RAISE(ABORT,'constraint failed: inactive parent'); END;
      CREATE TRIGGER test_active_lot_update BEFORE UPDATE OF quantity ON branch_batch_stock WHEN NEW.quantity>0
        AND NOT EXISTS(SELECT 1 FROM product_batches WHERE id=NEW.batch_id AND is_active=1)
        BEGIN SELECT RAISE(ABORT,'constraint failed: inactive parent'); END;`))
    const metadata=()=>{const {is_active,...row}=f.sql.prepare('SELECT * FROM product_batches WHERE id=1').get();return row}
    const originalMetadata=metadata()
    const originalAllocation=f.sql.prepare('SELECT * FROM sale_item_batch_allocations').all()
    const req=request(f,restoringFirst?'cancelled':'completed',`archived-sale-${restoringFirst}`)
    const before=snapshot(f);f.fail('INSERT INTO audit_logs')
    assert.equal((await f.call(sales,'/bulk-status',req)).status,500)
    assert.equal(snapshot(f),before,'apply failure must roll back parent activation and all stock/history')
    f.fail(null)
    ;(globalThis.__crossingCalls ||= []).length=0
    const applied=await f.call(sales,'/bulk-status',req)
    assert.equal(applied.status,200,JSON.stringify(applied))
    // Restoring a cancelled sale re-takes its stock and must reach the low / out-of-stock alert ONCE for the batch; cancelling gives stock back and must not.
    const crossingCalls=globalThis.__crossingCalls.splice(0)
    if(restoringFirst) assert.deepEqual(crossingCalls,[],'cancelling returns stock: no alert')
    else { assert.equal(crossingCalls.length,1,'one call for the batch'); assert.equal(crossingCalls[0].saleId,null); assert.deepEqual(crossingCalls[0].lines.map(l=>[l.productId,l.branchId]),[[1,1]]); assert.ok(crossingCalls[0].lines[0].quantity>0) }
    for(const [direction,generation,positive] of [['undo',0,!restoringFirst],['redo',1,restoringFirst]]) {
      if(positive) seedStockFixture(f.sql, () => f.sql.exec(`UPDATE product_batches SET is_active=${inactiveSql} WHERE id=1`))
      const beforeReplay=snapshot(f);f.fail('INSERT INTO audit_logs')
      const historyRow=f.sql.prepare('SELECT undo_payload,redo_payload FROM action_history WHERE id=?').get(applied.body.actionHistoryId)
      const payload=JSON.parse(historyRow[direction==='undo'?'undo_payload':'redo_payload'])
      await assert.rejects(()=>helper.replaySaleBulkStatus(f.env,user,direction,applied.body.actionHistoryId,generation,payload),/injected failure/)
      assert.equal(snapshot(f),beforeReplay,'failed replay must roll back activation, quantities, history and audit')
      f.fail(null)
      assert.equal((await replay(f,applied.body.actionHistoryId,direction,generation)).status,200)
      assert.equal(f.sql.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=1').get().quantity,positive?2:0)
      assert.equal(f.sql.prepare('SELECT is_active FROM product_batches WHERE id=1').get().is_active,1)
      assert.deepEqual(metadata(),originalMetadata,'activation must preserve every date/cost/identity field')
      if(direction==='undo') assert.deepEqual(f.sql.prepare('SELECT * FROM sale_item_batch_allocations').all(),originalAllocation)
    }
  }
  console.log('PASS archived and NULL-flag sale lot activation precedes stock restore for apply/undo/redo, preserves metadata and rolls back on failure')
  // Append 0120 to a populated pre-0120 fixture as well as the full fresh chain.
  let legacy=fixture(false);seed(legacy)
  // Prove this is really a pre-0120 tree before testing the populated
  // migration. Later migrations can recreate these objects and otherwise
  // turn a broken fixture filter into a misleading green run.
  assert.equal(legacy.sql.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='sale_write_revisions'").get().n,0,'fixture(false) is not a pre-0120 tree')
  assert.equal(legacy.sql.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'sale_revision_%'").get().n,0,'fixture(false) already carries 0120 revision triggers')
  const domain=legacy.sql.prepare('SELECT * FROM sales ORDER BY id').all()
  // The pre-0120 fixture is a database that really existed (every migration below 0120); replaying 0120 AND
  // everything after it, in order, is what production did. Filtering 0120 alone out of the full chain built a
  // database that never existed and broke once 0129 re-created 0120's triggers.
  legacy.sql.exec(fs.readFileSync(path.join(root,'migrations/0120_sale_bulk_status_actions.sql'),'utf8'))
  assert.deepEqual(legacy.sql.prepare('SELECT * FROM sales ORDER BY id').all(),domain)
  // ...and then every later migration, so the route below runs against the schema production actually has.
  for (const file of fs.readdirSync(path.join(root,'migrations')).filter(f=>f.endsWith('.sql') && Number(f.slice(0,4)) > 120).sort()) legacy.sql.exec(fs.readFileSync(path.join(root,'migrations',file),'utf8'))
  // Replaying the chain is not revision-neutral any more, and should not be:
  // 0179 (the membership-points switch-off) runs a real `UPDATE sales SET
  // loyalty_accrual = 0`, and 0120's triggers count that write like any
  // other. This assertion used to read `=== 0` and started failing at 9 the
  // moment that migration was written -- on the migration, not on anything
  // this file is about.
  //
  // What the file actually tests is below: restore mode suppresses revision
  // writes, and a normal write increments by exactly one. So the baseline is
  // cleared HERE, under the same restore flag, and the clearing is itself an
  // assertion -- if the flag did not suppress, deleting these rows would
  // immediately write more.
  seedStockFixture(legacy.sql, () => legacy.sql.exec(`INSERT INTO system_flags(key,value) VALUES('maintenance','{"mode":"restore"}') ON CONFLICT(key) DO UPDATE SET value='{"mode":"restore"}'; DELETE FROM sale_write_revisions;`))
  legacy.sql.exec("DELETE FROM system_flags WHERE key='maintenance'")
  assert.equal(legacy.sql.prepare('SELECT COUNT(*) n FROM sale_write_revisions').get().n,0,
    'restore mode must suppress the revision triggers, so clearing the baseline stays cleared')
  assert.equal((await legacy.call(sales,'/bulk-status',request(legacy))).status,200)
  const savedRevisions=legacy.sql.prepare('SELECT * FROM sale_write_revisions ORDER BY sale_id').all()
  seedStockFixture(legacy.sql, () => legacy.sql.exec(`INSERT INTO system_flags(key,value) VALUES('maintenance','{"mode":"restore"}'); DELETE FROM sale_write_revisions; DELETE FROM sale_items; DELETE FROM sales;`))
  for(const row of domain) {const keys=Object.keys(row);legacy.sql.prepare(`INSERT INTO sales(${keys}) VALUES(${keys.map(()=>'?')})`).run(...keys.map(k=>row[k]))}
  assert.equal(legacy.sql.prepare('SELECT COUNT(*) n FROM sale_write_revisions').get().n,0)
  for(const row of savedRevisions) legacy.sql.prepare('INSERT INTO sale_write_revisions(sale_id,revision) VALUES(?,?)').run(row.sale_id,row.revision)
  assert.deepEqual(legacy.sql.prepare('SELECT * FROM sale_write_revisions ORDER BY sale_id').all(),savedRevisions)
  legacy.sql.exec("DELETE FROM system_flags WHERE key='maintenance'")
  const revision=legacy.sql.prepare('SELECT revision FROM sale_write_revisions WHERE sale_id=1').get().revision
  legacy.sql.exec("UPDATE sales SET notes='normal write' WHERE id=1")
  assert.equal(legacy.sql.prepare('SELECT revision FROM sale_write_revisions WHERE sale_id=1').get().revision,revision+1)
  console.log('PASS fresh chain/populated migration, restore revision preservation, one increment per same-sale UPDATE')
  let f=fixture();seed(f)
  const result=await f.call(sales,'/bulk-status',request(f))
  assert.equal(result.status,200,JSON.stringify(result));assert.equal(result.body.changedCount,7);assert.equal(result.body.unchangedCount,2)
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM action_history').get().n,1)
  assert.equal(f.metrics().batches,1)
  let h=result.body.actionHistoryId
  // No browser closure or retained request state: the actual history route
  // loads the operation and snapshot from SQLite on every replay.
  assert.equal((await replay(f,h)).status,200)
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM sales WHERE sale_status='awaiting_payment'").get().n,7)
  assert.equal((await replay(f,h,'redo',1)).status,200)
  const recordEvents=f.sql.prepare('SELECT generation,kind,via,COUNT(*) n FROM sale_record_events GROUP BY generation,kind,via ORDER BY generation').all()
  assert.deepEqual(recordEvents,[
    {generation:0,kind:'status_changed',via:'apply',n:7},
    {generation:1,kind:'status_changed',via:'undo',n:7},
    {generation:2,kind:'status_changed',via:'redo',n:7},
  ])
  console.log('PASS one request, seven changes/two noops, one group, reload undo/redo')
  f=fixture();seed(f)
  const req=request(f,'cancelled'),first=await f.call(sales,'/bulk-status',req)
  assert.equal(first.status,200,JSON.stringify(first))
  assert.equal(f.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,68)
  const committed=snapshot(f)
  assert.deepEqual(await f.call(sales,'/bulk-status',req),first);assert.equal(snapshot(f),committed)
  assert.equal((await f.call(sales,'/bulk-status',{...req,notes:'different'})).status,409)
  assert.equal((await replay(f,first.body.actionHistoryId)).status,200)
  assert.equal(f.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,50)
  console.log('PASS exact stock inverse and request idempotency')

  f=fixture();seed(f)
  const conditional=request(f,'cancelled','request-source-filter')
  conditional.source_status='completed'
  conditional.items=conditional.items.map(item=>item.id<=7?{...item,expected_status:'completed',expected_updated_at:'stale'}:item)
  const conditionalResult=await f.call(sales,'/bulk-status',conditional)
  assert.equal(conditionalResult.status,200,JSON.stringify(conditionalResult))
  assert.deepEqual([conditionalResult.body.changedCount,conditionalResult.body.unchangedCount],[2,7])
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM sales WHERE id<=7 AND sale_status='awaiting_payment'").get().n,7)
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM sales WHERE id>7 AND sale_status='cancelled'").get().n,2)
  assert.equal(conditionalResult.body.items.filter(item=>item.reason==='source_mismatch').length,7)
  assert.equal((await replay(f,conditionalResult.body.actionHistoryId)).status,200)
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM sales WHERE sale_status='completed'").get().n,2)
  console.log('PASS conditional source status skips mismatches, including stale mismatches, and replays only changed members')

  f=fixture();seed(f,2)
  const perSale=request(f,'cancelled','request-per-sale-fees')
  delete perSale.cancel_reason
  perSale.items=perSale.items.map((item,index)=>({...item,cancel:{reason:index?'other':'buyer_refused',...(index?{note:'address wrong'}:{}),fee_usd:index?2.5:1,fee_khr:index?0:4000,fee_note:`fee ${index+1}`}}))
  const baselineFeeCount=f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n
  const withFees=await f.call(sales,'/bulk-status',perSale)
  assert.equal(withFees.status,200,JSON.stringify(withFees))
  const feeRows=f.sql.prepare('SELECT f.* FROM fees f JOIN sales s ON s.cancel_fee_id=f.id WHERE s.id IN (1,2) ORDER BY f.sale_id').all()
  assert.equal(feeRows.length,2)
  assert.deepEqual(feeRows.map(row=>[row.sale_id,row.branch_id]),[[1,1],[2,1]])
  assert.ok(feeRows.every(row=>row.id<0))
  assert.deepEqual(f.sql.prepare('SELECT cancel_fee_id FROM sales ORDER BY id').all().map(row=>row.cancel_fee_id),feeRows.map(row=>row.id))
  assert.equal((await replay(f,withFees.body.actionHistoryId)).status,200)
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n,baselineFeeCount)
  assert.equal((await replay(f,withFees.body.actionHistoryId,'redo',1)).status,200)
  assert.deepEqual(f.sql.prepare('SELECT f.* FROM fees f JOIN sales s ON s.cancel_fee_id=f.id WHERE s.id IN (1,2) ORDER BY f.sale_id').all(),feeRows)
  f.sql.prepare("UPDATE fees SET notes='edited later' WHERE id=?").run(feeRows[0].id)
  const editedFeeState=snapshot(f)
  assert.equal((await replay(f,withFees.body.actionHistoryId,'undo',2)).status,409)
  assert.equal(snapshot(f),editedFeeState)
  console.log('PASS per-sale cancellation answers and fees are atomic, exactly replayable, and guarded against later fee edits')

  f=fixture();seed(f,1)
  f.sql.exec('UPDATE sales SET branch_id=2 WHERE id=1; UPDATE sale_items SET branch_id=2 WHERE sale_id=1')
  const warehouseFee=request(f,'cancelled','request-warehouse-fee')
  delete warehouseFee.cancel_reason
  warehouseFee.items[0].cancel={reason:'mistake',fee_usd:1}
  const warehouseFeeCount=f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n
  const warehouseRejected=await f.call(sales,'/bulk-status',warehouseFee)
  assert.equal(warehouseRejected.status,400,JSON.stringify(warehouseRejected))
  assert.match(warehouseRejected.body.error,/active Shop/)
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n,warehouseFeeCount)
  assert.equal(f.sql.prepare('SELECT sale_status FROM sales WHERE id=1').get().sale_status,'awaiting_payment')

  f=fixture();seed(f,1)
  const racedShopFee=request(f,'cancelled','request-shop-fee-race')
  delete racedShopFee.cancel_reason
  racedShopFee.items[0].cancel={reason:'mistake',fee_usd:1}
  const racedShopFeeCount=f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n
  f.barrier(()=>f.sql.prepare("UPDATE branches SET name='Depot' WHERE id=1").run())
  const racedShopRejected=await f.call(sales,'/bulk-status',racedShopFee)
  assert.notEqual(racedShopRejected.status,200,JSON.stringify(racedShopRejected))
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n,racedShopFeeCount)
  assert.equal(f.sql.prepare('SELECT sale_status FROM sales WHERE id=1').get().sale_status,'awaiting_payment')
  console.log('PASS bulk cancellation expenses require an unchanged active Shop sale link before and inside the atomic batch')

  // CUTOVER-LC G-G: the guard is the branch ROLE. After the consolidation the selling branch is "LC Store" (role shop);
  // a rename is a label change, a role change is an identity change.
  const lcFeeRequest=(f,id)=>{const r=request(f,'cancelled',id);delete r.cancel_reason;r.items[0].cancel={reason:'mistake',fee_usd:1};return r}
  f=fixture();seed(f,1)
  f.sql.exec("UPDATE branches SET name='LC Store', role='shop' WHERE id=1")
  const lcFeeBefore=f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n
  const lcOk=await f.call(sales,'/bulk-status',lcFeeRequest(f,'request-lc-store-fee'))
  assert.equal(lcOk.status,200,'a renamed selling branch takes the cancellation expense: '+JSON.stringify(lcOk))
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n,lcFeeBefore+1)
  f=fixture();seed(f,1)
  f.sql.exec("UPDATE branches SET name='LC Store', role='shop' WHERE id=1")
  f.barrier(()=>f.sql.prepare("UPDATE branches SET name='Leang Cosmetics' WHERE id=1").run())
  const lcRenamedRace=await f.call(sales,'/bulk-status',lcFeeRequest(f,'request-lc-store-rename-race'))
  assert.equal(lcRenamedRace.status,200,'renaming the selling branch inside the race window is not an identity change: '+JSON.stringify(lcRenamedRace))
  f=fixture();seed(f,1)
  f.sql.exec("UPDATE branches SET name='LC Store', role='shop' WHERE id=1")
  const lcRaceCount=f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n
  f.barrier(()=>f.sql.prepare("UPDATE branches SET is_active=0 WHERE id=1").run())
  const lcRetiredRace=await f.call(sales,'/bulk-status',lcFeeRequest(f,'request-lc-store-retire-race'))
  assert.notEqual(lcRetiredRace.status,200,'the in-batch guard still refuses when the selling branch is retired before the commit')
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees').get().n,lcRaceCount)
  f=fixture();seed(f,1)
  f.sql.exec("UPDATE branches SET name='Shop', role='warehouse' WHERE id=1")
  const nameOnly=await f.call(sales,'/bulk-status',lcFeeRequest(f,'request-shop-named-warehouse-role'))
  assert.equal(nameOnly.status,400,'a branch NAMED Shop whose role is warehouse is a warehouse: the role outranks the name')
  console.log('PASS bulk cancellation expense guard follows the branch role, before and inside the atomic batch')

  f=fixture();seed(f,1)
  const beforeSingleFee=snapshot(f)
  f.fail('INSERT INTO fees')
  const failedSingleFee=await f.call(sales,'/1/status',{sale_status:'cancelled',expected_updated_at:'same-second',client_request_id:'single-fee-failure',cancel_reason:'mistake',cancel_fee_usd:3},'PATCH')
  assert.equal(failedSingleFee.status,500)
  assert.equal(snapshot(f),beforeSingleFee)
  f=fixture();seed(f,1)
  const singleFee=await f.call(sales,'/1/status',{sale_status:'cancelled',expected_updated_at:'same-second',client_request_id:'single-fee-success',cancel_reason:'mistake',cancel_fee_usd:3},'PATCH')
  assert.equal(singleFee.status,200,JSON.stringify(singleFee))
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees WHERE sale_id=1').get().n,1)
  assert.equal(f.sql.prepare('SELECT cancel_fee_id FROM sales WHERE id=1').get().cancel_fee_id,f.sql.prepare('SELECT id FROM fees WHERE sale_id=1').get().id)
  console.log('PASS single cancellation fee and status/stock commit atomically')

  for(const marker of ['UPDATE sales','INSERT INTO undo_snapshots','INSERT INTO action_history','INSERT INTO audit_logs']) {
    f=fixture();seed(f);const before=snapshot(f);f.fail(marker)
    assert.equal((await f.call(sales,'/bulk-status',request(f,'cancelled'))).status,500)
    assert.equal(snapshot(f),before,marker)
  }
  console.log('PASS failure injection rolls back every table including history/snapshot/audit')
  f=fixture();seed(f);const applied=await f.call(sales,'/bulk-status',request(f,'cancelled'));h=applied.body.actionHistoryId
  f.sql.exec("UPDATE sale_items SET quantity=3 WHERE id=9")
  const stale=snapshot(f)
  assert.equal((await replay(f,h)).status,409);assert.equal(snapshot(f),stale)
  console.log('PASS stale member rejects complete replay without history mutation')
  f=fixture();seed(f);h=(await f.call(sales,'/bulk-status',request(f,'cancelled'))).body.actionHistoryId
  let release;const gate=new Promise(r=>release=r);let entered;const ready=new Promise(r=>entered=r)
  f.barrier(async()=>{entered();await gate})
  const a=replay(f,h);await ready;const b=await replay(f,h);release();const ar=await a
  assert.deepEqual([ar.status,b.status].sort(),[200,409])
  assert.equal(f.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,50)
  console.log('PASS concurrent same-generation replay applies once')
  f=fixture();seed(f);const before=snapshot(f)
  user={id:2,name:'View',role_code:'user',permissions:{sales:'view'}}
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,403);assert.equal(snapshot(f),before)
  user={id:1,name:'Admin',username:'admin',role_code:'admin',permissions:{all:true}}
  // The tick is retired (6.0.3818): refused on unmarked sales; a sale the import or a migration marked still moves nothing.
  const unmarked=snapshot(f)
  const retired=await f.call(sales,'/bulk-status',{...request(f,'cancelled'),skip_stock:true})
  assert.equal(retired.status,400);assert.equal(retired.body.code,'sale_skip_stock_retired');assert.equal(snapshot(f),unmarked)
  f.sql.exec('UPDATE sales SET stock_skipped=1')
  const skipped=await f.call(sales,'/bulk-status',{...request(f,'cancelled'),skip_stock:true});assert.equal(skipped.status,200)
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,0)
  assert.equal((await replay(f,skipped.body.actionHistoryId)).status,200)
  assert.equal(f.sql.prepare('SELECT SUM(stock_skipped) n FROM sales').get().n,9)
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,0)
  console.log('PASS permission refusal and sticky skip in both directions')
  // A redo of such a group follows the same rule: on marked sales, by an administrator; never on sales that did take units.
  const groupId=skipped.body.actionHistoryId
  const undone=snapshot(f)
  user={id:1,name:'Former admin',username:'admin',role_code:'user',permissions:JSON.stringify({sales:true,'sales:bulk':true,'sales:status':true})} // its own maker, no longer an administrator
  for(const marked of [true,false]) {
    if(!marked) {
      user={id:1,name:'Admin',username:'admin',role_code:'admin',permissions:{all:true}}
      assert.equal((await replay(f,groupId,'redo',1)).status,200,'an administrator redoes it on marked sales')
      assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,0)
      assert.equal((await replay(f,groupId,'undo',2)).status,200)
      // A group saved before the rule: its sales carry no mark.
      f.sql.exec('UPDATE sales SET stock_skipped=0;UPDATE sale_bulk_members SET revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=sale_bulk_members.sale_id),0)')
    }
    const held=marked?undone:snapshot(f)
    const refused=await replay(f,groupId,'redo',marked?1:3)
    assert.deepEqual([refused.status,refused.body.code],[409,'sale_skip_stock_retired'],JSON.stringify(refused.body).slice(0,300))
    assert.equal(snapshot(f),held)
  }
  user={id:1,name:'Admin',username:'admin',role_code:'admin',permissions:{all:true}}
  console.log('PASS redo of a group that left stock out follows the rule of a new group')

  f=fixture();seed(f,4)
  seedStockFixture(f.sql, () => f.sql.exec(`
    UPDATE sale_items SET quantity=5 WHERE id=1;
    UPDATE sales SET sale_status='partial_return' WHERE id=1;
    UPDATE sale_items SET branch_id=2,batch_id=3 WHERE id=2;
    INSERT INTO product_batches(id,variant_product_id,batch_key) VALUES(1,1,'a'),(2,1,'b'),(3,1,'c');
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(1,1,20),(2,1,30),(3,2,50);
    INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity,released_quantity,released_at) VALUES(1,1,1,1,3,0,NULL),(2,1,2,1,2,1,'original');
    INSERT INTO returns(id,sale_id) VALUES(1,1);
    INSERT INTO return_items(id,return_id,sale_item_id,product_id,quantity) VALUES(1,1,1,1,1);
    INSERT INTO damaged_stock_lots(id,product_id,branch_id,quantity,quantity_remaining) VALUES(1,1,1,5,3);
    UPDATE sale_items SET damaged_lot_id=1 WHERE id=3;
    UPDATE sales SET stock_skipped=1 WHERE id=4;
  `))
  const allocBefore=f.sql.prepare('SELECT * FROM sale_item_batch_allocations ORDER BY id').all()
  const mixed=await f.call(sales,'/bulk-status',request(f,'cancelled'))
  assert.equal(mixed.status,200,JSON.stringify(mixed))
  assert.deepEqual(f.sql.prepare('SELECT quantity FROM branch_batch_stock ORDER BY batch_id').all().map(r=>r.quantity),[23,31,52])
  assert.equal(f.sql.prepare('SELECT quantity_remaining q FROM damaged_stock_lots').get().q,5)
  assert.equal((await replay(f,mixed.body.actionHistoryId)).status,200)
  assert.deepEqual(f.sql.prepare('SELECT quantity FROM branch_batch_stock ORDER BY batch_id').all().map(r=>r.quantity),[20,30,50])
  assert.deepEqual(f.sql.prepare('SELECT * FROM sale_item_batch_allocations ORDER BY id').all(),allocBefore)
  assert.equal(f.sql.prepare('SELECT quantity_remaining q FROM damaged_stock_lots').get().q,3)
  assert.equal((await replay(f,mixed.body.actionHistoryId,'redo',1)).status,200)
  console.log('PASS mixed branches, exact multiple allocations, legacy lot, partial return, damaged and sticky skip')

  f=fixture();seed(f,1)
  f.sql.exec("UPDATE sales SET sale_status='cancelled',status_before_cancel='completed',cancel_fee_id=999999,cancel_reason='mistake' WHERE id=1; INSERT INTO fees(id,fee_type,label,amount_usd,sale_id,fee_date) VALUES(999999,'expense','Lost fee',5,1,'2026-09-05')")
  const fee=f.sql.prepare('SELECT * FROM fees WHERE id=999999').get()
  h=(await f.call(sales,'/bulk-status',request(f))).body.actionHistoryId
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM fees WHERE id=999999').get().n,0)
  assert.equal((await replay(f,h)).status,200)
  assert.deepEqual(f.sql.prepare('SELECT * FROM fees WHERE id=999999').get(),fee)
  console.log('PASS cancellation fee deletion and exact durable restoration')

  for(const mutation of ["UPDATE sales SET notes='concurrent' WHERE id=1",'UPDATE sale_items SET quantity=3 WHERE id=1',"INSERT INTO returns(sale_id) VALUES(1)","INSERT INTO sale_amendments(sale_id,kind) VALUES(1,'delivery_fee_changed')"]) {
    f=fixture();seed(f);const req=request(f,'cancelled')
    let afterOther
    f.barrier(()=>{f.sql.exec(mutation);afterOther=snapshot(f)})
    assert.equal((await f.call(sales,'/bulk-status',req)).status,409,mutation)
    assert.equal(snapshot(f),afterOther,mutation)
  }
  f=fixture();seed(f,2);h=(await f.call(sales,'/bulk-status',request(f,'cancelled'))).body.actionHistoryId
  // A consumer takes the shared last units after replay planning. Final
  // member must fail and roll back the first member's deduction as well.
  let afterConsumer
  f.barrier(()=>{seedStockFixture(f.sql, () => f.sql.exec('UPDATE branch_stock SET quantity=3 WHERE product_id=1 AND branch_id=1'));afterConsumer=snapshot(f)})
  assert.equal((await replay(f,h)).status,409);assert.equal(snapshot(f),afterConsumer)
  console.log('PASS commit-time status/line/return/amendment interleavings and shared-stock atomic shortage')

  f=fixture();seed(f,1);f.sql.exec("UPDATE sales SET sale_status='completed' WHERE id=1")
  const noop=await f.call(sales,'/bulk-status',request(f));assert.equal(noop.body.changedCount,0)
  assert.equal(f.sql.prepare('SELECT reversible FROM action_history').get().reversible,0)
  assert.equal((await replay(f,noop.body.actionHistoryId)).status,400)
  assert.equal((await f.call(history,'/',{label:'forged',undo_payload:{applier:'sale.status.bulk',snapshot_id:1}})).status,403)
  assert.equal((await f.call(history,`/${noop.body.actionHistoryId}`,{status:'redoable'},'PATCH')).status,403)
  console.log('PASS all-noop recorded only; generic history cannot forge or flip grouped actions')

  f=fixture();seed(f,1)
  let wake;const held=new Promise(r=>wake=r);let started;const paused=new Promise(r=>started=r)
  f.barrier(async()=>{started();await held})
  const single=f.call(sales,'/1/status',{sale_status:'awaiting_delivery',expected_updated_at:'same-second',client_request_id:'single-race-status'},'PATCH')
  await paused
  const grouped=await f.call(sales,'/bulk-status',request(f,'cancelled'))
  assert.equal(grouped.status,200)
  const afterBulk=snapshot(f);wake()
  assert.equal((await single).status,409)
  assert.equal(snapshot(f),afterBulk)
  console.log('PASS actual single-status route cannot overwrite a concurrent bulk commit')

  f=fixture();seed(f,1)
  const valid=request(f)
  for(const invalid of [null,[],{...valid,items:[]},{...valid,items:[...valid.items,...valid.items]},{...valid,payment_method:'Cash'},{...valid,cancel_fee_usd:1},{...valid,skip_stock:'true'},{...valid,items:Array.from({length:26},(_,i)=>({...valid.items[0],id:i+1}))}]) {
    const before=snapshot(f);assert.equal((await f.call(sales,'/bulk-status',invalid)).status,400);assert.equal(snapshot(f),before)
  }
  for(const permissions of [{pos:true},{sales:'view'},{sales:'review'},{sales:true,'sales:status':true,'sales:bulk':false}]) {
    user={id:2,name:'Limited',role_code:'user',permissions:JSON.stringify(permissions)}
    assert.equal((await f.call(sales,'/bulk-status',valid)).status,403)
  }
  user={id:2,name:'Sales bulk operator',role_code:'user',permissions:JSON.stringify({sales:true,'sales:bulk':true})}
  assert.equal((await f.call(sales,'/bulk-status',{...valid,skip_stock:true})).status,403)
  const owned=await f.call(sales,'/bulk-status',valid);assert.equal(owned.status,200)
  h=owned.body.actionHistoryId
  user={id:3,name:'Foreign',role_code:'user',permissions:JSON.stringify({sales:true})}
  assert.equal((await replay(f,h)).status,404)
  user={id:2,name:'Demoted',role_code:'user',permissions:JSON.stringify({sales:'view'})}
  assert.equal((await replay(f,h)).status,404)
  user={id:1,name:'Admin',username:'admin',role_code:'admin',permissions:JSON.stringify({all:true})}
  assert.equal((await f.call(history,`/${h}/undo`,{require_applied:true})).status,409)
  f.sql.prepare("UPDATE action_history SET undo_payload=json_set(undo_payload,'$.snapshot_id',999999) WHERE id=?").run(h)
  const forged=snapshot(f);assert.equal((await replay(f,h)).status,409);assert.equal(snapshot(f),forged)
  console.log('PASS bounded input, POS/review/view/action/skip/foreign/demoted permissions, generation and forged snapshot guards')

  {
  f=fixture();seed(f,25)
  f.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(26) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO sale_items(id,sale_id,product_id,quantity,branch_id) SELECT i,1,1,1,1 FROM n`)
  let before=snapshot(f)
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,400)
  assert.equal(snapshot(f),before);assert.equal(f.metrics().batches,0)
  let limited=f.metrics().readRows.filter(r=>r.text.includes('FROM sale_items si LEFT JOIN damaged_stock_lots dl'))
  assert.equal(limited.length,1);assert.equal(limited[0].rows,151);assert.equal(limited[0].bindings,25)

  f=fixture();seed(f,25)
  f.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(26) UNION ALL SELECT i+1 FROM n WHERE i<150)
    INSERT INTO sale_items(id,sale_id,product_id,quantity,branch_id) SELECT i,1,1,1,1 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO sale_item_batch_allocations(sale_item_id,batch_id,branch_id,quantity) SELECT (i%150)+1,1,1,1 FROM n`)
  before=snapshot(f)
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,400)
  assert.equal(snapshot(f),before);assert.equal(f.metrics().batches,0)
  limited=f.metrics().readRows.filter(r=>r.text.includes('FROM sale_item_batch_allocations a'))
  assert.equal(limited.length,1);assert.equal(limited[0].rows,301);assert.equal(limited[0].bindings,25)

  f=fixture();seed(f,1)
  f.sql.exec(`INSERT INTO returns(id,sale_id) VALUES(1,1);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2000)
    INSERT INTO return_items(return_id,sale_item_id,product_id,quantity) SELECT 1,1,1,0 FROM n`)
  before=snapshot(f)
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,400)
  assert.equal(snapshot(f),before);assert.equal(f.metrics().batches,0)
  limited=f.metrics().readRows.filter(r=>r.text.includes('FROM returns r JOIN return_items'))
  assert.equal(limited.length,1);assert.equal(limited[0].rows,301)
  assert.doesNotMatch(limited[0].text,/GROUP BY|SUM\(/)
  console.log('PASS SQL sentinel caps return only 151 lines/301 allocations/301 raw returns; 25 ids use one query')

  const addMovements=(f,count)=>f.sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${count})
    INSERT INTO inventory_movements(product_id,branch_id,movement_type,quantity,reference_id) SELECT 1,1,'sale',0,1 FROM n`)
  f=fixture();seed(f,1);addMovements(f,2000);before=snapshot(f)
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,400)
  assert.equal(snapshot(f),before);assert.equal(f.metrics().batches,0)
  const fingerprintRead=f.metrics().readRows.find(r=>r.text.includes('AS movement_fingerprint'))
  assert.match(fingerprintRead.text,/LIMIT 257/)
  assert.equal(f.sql.prepare(fingerprintRead.text).get(1).movement_fingerprint,null)

  // Exactly at the cap may change status without stock. New movement rows
  // overflowing the cap must roll back, never save a truncated precondition.
  f=fixture();seed(f,1);addMovements(f,256)
  assert.equal((await f.call(sales,'/bulk-status',request(f))).status,200)
  f=fixture();seed(f,1);addMovements(f,256);before=snapshot(f)
  assert.equal((await f.call(sales,'/bulk-status',request(f,'cancelled'))).status,400)
  assert.equal(snapshot(f),before);assert.equal(f.metrics().batches,0)
  f=fixture();seed(f,1);addMovements(f,254)
  h=(await f.call(sales,'/bulk-status',request(f,'cancelled'))).body.actionHistoryId
  assert.equal((await replay(f,h)).status,200)
  before=snapshot(f)
  assert.equal((await replay(f,h,'redo',1)).status,409);assert.equal(snapshot(f),before)
  // A concurrent edit to the last selected member's history must also be
  // detected even when its first 256 rows still match the saved fingerprint.
  f=fixture();seed(f,1)
  h=(await f.call(sales,'/bulk-status',request(f,'cancelled'))).body.actionHistoryId
  addMovements(f,2000);before=snapshot(f)
  assert.equal((await replay(f,h)).status,409);assert.equal(snapshot(f),before)
  // A concurrent append beyond the cap also invalidates a prepared plan.
  f=fixture();seed(f,1);f.barrier(()=>{addMovements(f,2000);before=snapshot(f)})
  assert.equal((await f.call(sales,'/bulk-status',request(f,'cancelled'))).status,409)
  assert.equal(snapshot(f),before)
  console.log('PASS movement fingerprint overflow rejects reads, final writes, replay and concurrent append atomically')
  }
}
run().catch(error=>{console.error(error);process.exitCode=1})
