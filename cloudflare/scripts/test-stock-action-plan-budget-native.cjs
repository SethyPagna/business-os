const fs = require('fs')
const path = require('path')
const assert = require('assert')
// Reuse the existing native fixture and its real action-kernel loader.
const fixturePath = path.join(__dirname, 'test-stock-action-apply-pure.cjs')
const fixture = fs.readFileSync(fixturePath, 'utf8').split('let failures = 0')[0].replace('const engineAbs =', `REAL.add('importMaintenanceFence'); REAL.add('permissions'); REAL.add('acquisitionCostAccess'); REAL.add('cache'); REAL.add('quotaGuard'); REAL.add('analytics');
STUBS['./db'].getImportFencedDb = env => loadReal('importMaintenanceFence').getImportFencedDb(env);
STUBS['./db'].isRetryableD1Error = e => { const m={exports:{}}; new Function('exports','require','module',transpile(path.join(libDir,'db.ts')))(m.exports,r=>r==='./importMaintenanceFence'?loadReal('importMaintenanceFence'):require(r),m); return m.exports.isRetryableD1Error(e) };
STUBS['./db'].isImportMaintenanceFenceError = e => loadReal('importMaintenanceFence').isImportMaintenanceFenceError(e);
const engineAbs =`)
const native = new Function('require', '__dirname', fixture + `
  REAL.add('importMaintenanceFence');
  return { makeDb, seedProduct, seedJob, applyStockActionsJob, runImportApply, loadReal, sw, APPLY_ACTOR, seedBatch, engine:engineMod.exports, transpile, makeRequire };
`)(require, __dirname)
const fence = native.loadReal('importMaintenanceFence')
const fenceAbs = path.join(__dirname,'..','src','lib','importMaintenanceFence.ts')
function freshFenceIsolate() {
  // A new isolate has new module memory for BOTH the fence and the schema probe (6.0.1641 moved the system_flags answer into lib/schemaObjectProbe,
  // which remembers positive answers per isolate). Sharing the probe would let an earlier shape's positive answer hide the missing table.
  const probeAbs = path.join(__dirname,'..','src','lib','schemaObjectProbe.ts')
  const probe = {exports:{}}
  new Function('exports','require','module',native.transpile(probeAbs))(probe.exports,native.makeRequire(path.dirname(probeAbs)),probe)
  const baseRequire = native.makeRequire(path.dirname(fenceAbs))
  const freshRequire = request => request === './schemaObjectProbe' ? probe.exports : baseRequire(request)
  const m = {exports:{}}
  new Function('exports','require','module','__filename','__dirname',native.transpile(fenceAbs))(m.exports,freshRequire,m,fenceAbs,path.dirname(fenceAbs))
  assert.notStrictEqual(m.exports,fence)
  return m.exports
}
const queuePath = path.join(__dirname,'..','src','queue.ts')
const queueModule = {exports:{}}
new Function('exports','require','module',native.transpile(queuePath))(queueModule.exports,request =>
  request === './lib/importEngine' ? native.engine : request === './lib/importMaintenanceFence' ? fence : native.makeRequire(path.dirname(queuePath))(request),queueModule)

// call_counting (lib/callCounting.ts) reaches the import queue through this Symbol.for hook; absent is OFF, the statement count. A shape with
// callCounting registers the hook for its run, so the budget is charged in D1 calls and a db.batch() is one.
const CALL_COUNTING_HOOK = Symbol.for('business-os.call-counting.v1')
async function measure(tier, units, shape = {}) {
  if (shape.callCounting) globalThis[CALL_COUNTING_HOOK] = { on: async (env) => env.PLAN_TIER === 'free' }
  else delete globalThis[CALL_COUNTING_HOOK]
  const {sqlite, db} = native.makeDb()
  sqlite.exec(`CREATE TABLE import_job_row_signatures(job_id TEXT); CREATE TABLE quota_usage(resource TEXT,window_key TEXT,used INTEGER,updated_at TEXT,UNIQUE(resource,window_key)); CREATE TABLE cache_versions(namespace TEXT PRIMARY KEY,version INTEGER,updated_at TEXT); CREATE TABLE roles(id INTEGER PRIMARY KEY,code TEXT,name TEXT,permissions TEXT); DROP TABLE users; CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,name TEXT,organization_id INTEGER,role_id INTEGER,permissions TEXT,is_active INTEGER,deleted_at TEXT); INSERT INTO roles VALUES(1,'admin','Admin','{}'); INSERT INTO users VALUES(61,'admin','Administrator',1,1,'{}',1,NULL);`)
  if (!shape.create) native.seedProduct(sqlite,{id:50,name:'Budget',barcode:'B50',shop:shape.sale?units:0})
  if(shape.sale) native.seedBatch(sqlite,{id:1,productId:50,key:'source',lot:'source',received:'2026-01-01',qty:units})
  // A counted sheet names the count: one more on every next day, so each row adds one; or one less after each numbered sale.
  const counted=shape.reconcile&&!shape.sale
  const rows = Array.from({length:units},(_,i)=>({_rowNumber:i+2,name:'Budget',barcode:'B50',shop:counted?String(i+1):shape.reconcileRefusal?String(units-1-i):'1',warehouse:shape.twoBranches?'1':'',date:counted?new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10):'2026-01-01',action:shape.sale?(shape.reconcileRefusal?'sale'+(i+1):'sale1'):shape.reconcile?'':'add',selling_price:shape.sale?'5':'',cost_price:'4',supplier:'Bong Long',batch:shape.sale?'':`B${i}`}))
  if(shape.mixed){rows.forEach(r=>r._rowNumber++);rows.unshift({_rowNumber:2,name:'Budget',barcode:'B50',shop:'1',date:'2026-01-01',action:'add',cost_price:'4',supplier:'Bong Long',batch:'added'})}
  native.seedJob(sqlite,'budget',rows,{stock_action_mode:shape.reconcile?'reconcile':'direct',apply_authorized_by_id:61})
  let statements=0, calls=0, injected=false
  const instrument=adapter=>{
    const prepare=adapter.prepare.bind(adapter),batch=adapter.batch.bind(adapter)
    adapter.prepare=sql=>{const p=prepare(sql);const once=Object.fromEntries(['get','all','run'].map(method=>[method,async params=>{statements++;calls++;if(shape.finalizeFault&&!injected&&method==='run'&&/UPDATE import_jobs SET\s+status = @status, phase = @status/.test(sql)){injected=true;throw new Error('Injected finalizer failure')}return p[method](params)}]));once.getOnce=once.get;once.allOnce=once.all;return once}
    adapter.batch=async ss=>{statements+=ss.length;calls++;if(shape.finalizeFault&&!injected&&ss.some(s=>/UPDATE import_jobs SET\s+status = @status, phase = @status/.test(s.sql))){injected=true;throw new Error('Injected finalizer failure')}const result=await batch(ss);if(shape.lostAck&&!injected&&ss.some(s=>/INSERT INTO inventory_movements/.test(s.sql))){injected=true;throw new Error('D1_ERROR: internal error lost acknowledgement')}return result}
    adapter.batchOnce=adapter.batch
  }
  instrument(db)
  let separate
  if(shape.separate){
    separate=native.makeDb()
    for(const row of sqlite.prepare('SELECT * FROM import_job_source_rows').all()) separate.sqlite.prepare('INSERT INTO import_job_source_rows VALUES(@job_id,@sequence,@row_number,@data_json)').run(row)
    sqlite.exec('DELETE FROM import_job_source_rows')
    instrument(separate.db)
    db.staging=separate.db
  }
  if(shape.noFlag) sqlite.exec('DROP TABLE system_flags')
  let queued=0
  const env={DB:db,PLAN_TIER:tier,CACHE:{get:async()=>null,put:async()=>{},delete:async()=>{}},IMPORT_QUEUE:{send:async()=>{queued++}}}
  // 6.0.882 (1e590bab7) memoises a PRESENT system_flags table per isolate
  // (positive only), so the earlier shapes have already taught the shared
  // module that the table exists. A legacy database without the table is only
  // ever met by an isolate that has not seen one: give it a fresh module.
  const accounting=await (shape.noFlag?freshFenceIsolate():fence).getImportFencedDb(env)
  assert.strictEqual(accounting.importWriteFenceStatements,shape.noFlag?0:1,'actual factory records exact fence cost')
  assert.strictEqual(Object.getOwnPropertyDescriptor(accounting,'importWriteFenceStatements').writable,false,'accounting seam is readonly')
  assert.strictEqual(accounting.staging===accounting,!shape.separate,'staging alias is preserved precisely')
  const resultsDb=separate?.sqlite||sqlite
  let firstSnapshot
  const physicalSnapshot=()=>JSON.stringify(['products','product_batches','branch_stock','branch_batch_stock','inventory_movements','sales','sale_items','sale_item_batch_allocations'].map(table=>sqlite.prepare(`SELECT * FROM ${table}`).all()))
  if(shape.noFlag){
    const before=physicalSnapshot()
    await accounting.prepare('UPDATE import_jobs SET last_error = @error WHERE id = @id').run({error:'fence fallback probe',id:'budget'})
    assert.strictEqual(sqlite.prepare("SELECT last_error FROM import_jobs WHERE id='budget'").get().last_error,'fence fallback probe')
    await accounting.batch([{sql:"UPDATE import_jobs SET last_error = NULL WHERE id='budget'"}])
    assert.strictEqual(sqlite.prepare("SELECT last_error FROM import_jobs WHERE id='budget'").get().last_error,null)
    await assert.rejects(()=>native.loadReal('stockTransaction').executeStockTransaction(accounting,[
      {sql:'UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=50'},
    ],'once'),/no such table: system_flags/)
    assert.strictEqual(physicalSnapshot(),before,'missing epoch refuses stock without changing any physical ledger')
    sqlite.close()
    separate?.sqlite.close()
    console.log('PASS missing flags preserve ordinary fence fallback and refuse current stock writes')
    return []
  }
  if(shape.missingQueue){
    const checkpoint=sqlite.prepare('SELECT chunk_cursor,chunk_state_json FROM import_jobs').get()
    const before=physicalSnapshot();delete env.IMPORT_QUEUE
    await assert.rejects(()=>native.runImportApply(env,'budget'),e=>e.code==='import_queue_required')
    assert.strictEqual(physicalSnapshot(),before,'missing queue refuses before business effects')
    assert.deepStrictEqual(sqlite.prepare('SELECT chunk_cursor,chunk_state_json FROM import_jobs').get(),checkpoint,'existing checkpoint retained')
    sqlite.close();return []
  }
  if(shape.reconcileRefusal){
    statements=0;calls=0
    const before=physicalSnapshot()
    await assert.rejects(()=>native.runImportApply(env,'budget'),e=>e.code==='stock_import_reconcile_over_tier_budget')
    assert.ok(statements<=50,'full entry classification refusal stays below Free budget')
    assert.strictEqual(physicalSnapshot(),before,'oversized snapshot classification refuses before every business effect')
    console.log(JSON.stringify({tier,units,shape,statements,calls,refusedBeforeEffects:true}))
    sqlite.close();return []
  }
  const stats=[]
  for(let i=0;i<1000;i++) {
    statements=0;calls=0;queued=0
    native.loadReal('planTier').__resetPlanTierCacheForTests()
    // runImportApply obtains the real maintenance-fenced adapter itself.
    const before=sqlite.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n
    let acked=false,retried=false
    await queueModule.exports.handleImportQueue({messages:[{body:{jobId:'budget',kind:'apply'},timestamp:new Date(),attempts:1,ack(){acked=true},retry(){retried=true}}]},env)
    if(retried){assert.ok((shape.finalizeFault||shape.lostAck)&&injected,'only injected finalizerfailure retries');queued++}else assert.ok(acked,'successful or deferred continuation is acknowledged')
    const moved=sqlite.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n-before
    stats.push({tier,statements,calls,moved})
    if(shape.callCounting) assert.ok(calls<=(tier==='free'?50:1000),'whole queue entry call bound')
    else assert.ok(statements<=(tier==='free'?50:1000),'whole queue entry statement bound')
    if(!shape.oversized) assert.strictEqual(resultsDb.prepare(`SELECT COUNT(*) n FROM import_job_rows WHERE action='error'`).get().n,0,'budget deferrals never become row failures')
    if(!queued){if(shape.replay&&!firstSnapshot){firstSnapshot=physicalSnapshot();continue}break}
  }
  assert.strictEqual(sqlite.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,shape.mixed?1:shape.oversized?0:units*(shape.twoBranches?2:1))
  if(shape.sale) assert.strictEqual(sqlite.prepare('SELECT COUNT(*) n FROM sales').get().n,shape.oversized?0:1)
  if(shape.oversized) assert.strictEqual(resultsDb.prepare("SELECT COUNT(*) n FROM import_job_rows WHERE action='error' AND json_extract(result_json,'$.message') LIKE '%holds at most 8 products%'").get().n,units,'entire oversize atomicgroup fails before any effects')
  assert.strictEqual(sqlite.prepare('SELECT SUM(quantity) quantity FROM branch_stock').get().quantity,shape.mixed?units+1:shape.sale?(shape.oversized?units:0):units*(shape.twoBranches?2:1))
  console.log(JSON.stringify({tier,units,shape,invocations:stats.length,maxStatements:Math.max(...stats.map(s=>s.statements)),maxCalls:Math.max(...stats.map(s=>s.calls))}))
  if(shape.replay) assert.strictEqual(physicalSnapshot(),firstSnapshot,'full queue replay changes no physical business rows')
  if(shape.finalizeFault||shape.lostAck) assert.ok(injected,'requested fault must actually execute')
  sqlite.close()
  separate?.sqlite.close()
  return stats
}
async function singleAttemptReadOracle() {
  const dbPath=path.join(__dirname,'..','src','lib','db.ts'), mod={exports:{}}
  new Function('exports','require','module',native.transpile(dbPath))(mod.exports,request=>request==='./importMaintenanceFence'?fence:require(request),mod)
  assert.strictEqual(mod.exports.isRetryableD1Error(new Error('D1_ERROR: internal error')),true)
  for(const message of ['D1_ERROR: constraint failed','D1_ERROR: no such table','D1 DB is overloaded','CPU time limit exceeded','product_has_stock']) assert.strictEqual(mod.exports.isRetryableD1Error(new Error(message)),false,message)
  let calls=0
  const raw={prepare(){return{bind(){return{async all(){calls++;if(calls===1)throw new Error('D1_ERROR: internal error');return{results:[{id:1}],meta:{}}}}}}}}
  const db=new mod.exports.D1Compat(raw)
  for(const method of ['getOnce','allOnce']){
    calls=0;await assert.rejects(()=>db.prepare('SELECT 1')[method](),/internal error/);assert.strictEqual(calls,1)
  }
  calls=0;assert.deepStrictEqual(await db.prepare('SELECT 1').get(),{id:1});assert.strictEqual(calls,2,'default read keeps existing retry')
  calls=0;assert.deepStrictEqual(await db.prepare('SELECT 1').all(),[{id:1}]);assert.strictEqual(calls,2)
  console.log('PASS read-once actual D1Compat methods skip implicitretry; defaults preserve retry')
}
async function groupFinalizerOracle() {
  const {sqlite,db}=native.makeDb()
  const rows=[
    [1,'Group A','Y','B','2026-10-08'],[2,'Group A','X','C','2026-01-01'],[3,'Group A','X','','2026-01-01'],
    [4,'Untouched','A','B','2026-01-01'],[5,'Untouched','C','D','2026-01-01'],
    [6,'Empty','',null,'2026-10-08'],[7,'Empty',null,'','2026-01-01'],
    [8,'Noop','X','B','2026-10-08'],[9,'Noop','X','B','2026-01-01'],
  ]
  const insert=sqlite.prepare('INSERT INTO products(id,name,category,brand,updated_at,is_active) VALUES(?,?,?,?,?,1)')
  rows.forEach(row=>insert.run(row))
  const before=sqlite.prepare('SELECT * FROM products ORDER BY id').all()
  let statementCount=0
  const batch=db.batch.bind(db)
  db.batch=async statements=>{statementCount+=statements.length;for(const statement of statements){const plan=sqlite.prepare('EXPLAIN QUERY PLAN '+statement.sql).all(statement.params);assert.ok(plan.some(row=>/SEARCH products USING INTEGER PRIMARY KEY/.test(row.detail)),'finalizer uses product primary-keylookup');assert.ok(!plan.some(row=>/CORRELATED/.test(row.detail)),'no per-product correlated JSONscan')}return batch(statements)}
  assert.strictEqual(await native.engine.unifyTouchedProductGroups(db,'2026-10-01'),1)
  const after=sqlite.prepare('SELECT * FROM products ORDER BY id').all()
  const expected=before.map(row=>row.id<=3?{...row,category:'X',brand:'B',updated_at:after[row.id-1].updated_at}:row)
  assert.deepStrictEqual(after,expected,'set-based finalization preserves exact winner, tie, empty and untouched semantics')
  assert.strictEqual(statementCount,2,'one update perfield, no per-product query growth')
  assert.strictEqual(await native.engine.unifyTouchedProductGroups(db,'2026-10-01'),0,'finalizer replay is no-op')
  sqlite.close()
  console.log('PASS set-based full-row finalizer oracle and replay')
}
;(async()=>{
  await singleAttemptReadOracle()
  await groupFinalizerOracle()
  await measure('free',1)
  await measure('free',1,{create:true})
  await measure('free',1,{twoBranches:true})
  await measure('free',1,{separate:true})
  await measure('free',1,{noFlag:true})
  await measure('free',1,{finalizeFault:true})
  await measure('free',1,{lostAck:true,replay:true})
  await measure('free',1,{replay:true})
  await measure('free',1,{missingQueue:true})
  // A sale writes each table with one statement, so a full receipt fits the Free plan; one above 8 products is refused whole.
  await measure('free',8,{sale:true,replay:true})
  await measure('paid',8,{sale:true,replay:true})
  await measure('free',12,{sale:true,oversized:true})
  await measure('free',12,{sale:true,oversized:true,mixed:true})
  const free=await measure('free',60)
  const paid=await measure('paid',480)
  const freeMax=Math.max(...free.map(s=>s.statements)),paidMax=Math.max(...paid.map(s=>s.statements))
  await measure('free',1,{reconcile:true})
  await measure('free',60,{reconcile:true})
  await measure('free',60,{reconcile:true,sale:true,reconcileRefusal:true})
  assert.ok(freeMax<=50,`Free whole invocation ${freeMax}>50`)
  // call_counting ON: the same 60 actions leave the same rows in FEWER queue invocations, each inside 50 CALLS (a batch is one call).
  const counted=await measure('free',60,{callCounting:true})
  const countedMax=Math.max(...counted.map(s=>s.calls))
  assert.ok(countedMax<=50,`Free call-counted invocation ${countedMax}>50 calls`)
  assert.ok(counted.length<free.length,`call counting must need fewer queue deliveries than statement counting (${counted.length} vs ${free.length})`)
  assert.ok(Math.max(...counted.map(s=>s.statements))>50,'a call-counted invocation is allowed to hold more than 50 statements')
  await measure('free',60,{callCounting:true,reconcile:true})
  await measure('free',8,{callCounting:true,sale:true})
  await measure('free',12,{callCounting:true,sale:true,oversized:true})
  await measure('free',12,{callCounting:true,sale:true,oversized:true,mixed:true})
  await measure('free',1,{callCounting:true,replay:true})
  await measure('free',1,{callCounting:true,lostAck:true,replay:true})
  await measure('paid',480,{callCounting:true})
  delete globalThis[CALL_COUNTING_HOOK]
  console.log(JSON.stringify({callCounting:{freeDeliveries:{statements:free.length,calls:counted.length},freeMaxCalls:countedMax}}))
  assert.ok(paidMax<=1000,`Paid single-delivery budget ${paidMax}>1000`)
})().catch(e=>{console.error(e);process.exitCode=1})
