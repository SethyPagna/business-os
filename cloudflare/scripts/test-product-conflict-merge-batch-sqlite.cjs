const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
function seedFixture(raw, seed) {
  const value = seedStockFixture(raw, seed)
  assert.throws(() => raw.exec("INSERT INTO products(name) VALUES('unadmitted fixture probe')"), /stock_transaction_required/)
  return value
}
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..', 'src')

function loadTs(rel, stubs = {}) {
  const file = path.join(root, rel)
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file,
  })
  const permissive = () => new Proxy(function () {}, {
    get: (_target, property) => property === 'default' ? permissive() : permissive(),
    apply: () => undefined,
    construct: () => ({}),
  })
  const original = Module._load
  Module._load = (request, parent, main) => {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
    const helper = request.split('/').pop()
    if (['stockTransaction', 'stockMutationReceipt', 'productCostReview', 'productMergeCostPreview', 'productConflictActionGroups', 'catalogCostRecompute', 'productIdentity', 'productDetailRule', 'productMerge', 'productConflictMergeBatch', 'sqlBinding', 'moneyPrecision'].includes(helper)) return loadTs(path.join('lib', helper + '.ts'))
    if (/(^|\/)(productMergeLots|businessDateWindow)$/.test(request)) return loadTs(path.join('lib', request.split('/').pop() + '.ts'), {})
    if (request.startsWith('.') || request === 'hono') return permissive()
    return original.call(Module, request, parent, main)
  }
  const mod = { exports: {} }
  try { new Function('exports', 'require', 'module', outputText)(mod.exports, require, mod) }
  finally { Module._load = original }
  return mod.exports
}

class FakeHono {
  constructor() { this.posts = new Map(); FakeHono.instance = this }
  post(path, handler) { this.posts.set(path, handler); return this }
  get() { return this } put() { return this } patch() { return this } delete() { return this }
  use() { return this } on() { return this } all() { return this } route() { return this }
  onError() { return this } notFound() { return this }
}

function adapter(d1, controls) {
  const enforceCompoundSelectLimit = (sql) => {
    const terms = 1 + (sql.match(/\bUNION(?:\s+ALL)?\b/gi) || []).length
    controls.maxObservedCompoundTerms = Math.max(controls.maxObservedCompoundTerms, terms)
    if (controls.compoundSelectLimit && terms > controls.compoundSelectLimit) {
      throw new Error(`D1_ERROR: too many terms in compound SELECT (${terms} > ${controls.compoundSelectLimit})`)
    }
  }
  return {
    prepare(sql) {
      enforceCompoundSelectLimit(sql)
      const statement = d1.prepare(sql)
      return {
        get: (params) => {
          controls.statementCount += 1
          return statement.get(params || {})
        },
        all: (params) => { controls.statementCount += 1; return statement.all(params || {}) },
        run: (params) => { controls.statementCount += 1; return statement.run(params || {}) },
      }
    },
    async batchOnce(statements) { return this.batch(statements) },
    batch: async (statements) => {
      statements.forEach(({ sql }) => enforceCompoundSelectLimit(sql))
      if (controls.beforeBatch) await controls.beforeBatch(statements)
      controls.statementCount += statements.length
      if (controls.failNextHistoryFinalize > 0
        && statements.some(({ sql }) => /UPDATE\s+action_history\s+SET\s+reversible=1,status='undoable'/i.test(sql))) {
        controls.failNextHistoryFinalize -= 1
        throw new Error('D1 DB is overloaded: injected history finalizer failure')
      }
      const readOnly = statements.every(({ sql }) => /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(sql))
      if (!readOnly) return d1.batch(statements)
      const results = statements.map(({ sql, params }) => ({ success: true, results: d1.prepare(sql).all(params || {}) }))
      if (controls.dropNextReadBatchResult) {
        controls.dropNextReadBatchResult = false
        results.pop()
      }
      return Promise.resolve(results)
    },
  }
}

function loadRoute(d1) {
  const controls = {
    beforeBatch: null,
    compoundSelectLimit: null,
    dropNextReadBatchResult: false,
    failNextHistoryFinalize: 0,
    maxObservedCompoundTerms: 0,
    statementCount: 0,
  }
  const db = adapter(d1, controls)
  const actor = loadTs('lib/actorSnapshot.ts')
  const detail = loadTs('lib/productDetailRule.ts')
  const binding = loadTs('lib/sqlBinding.ts')
  const identity = loadTs('lib/productIdentity.ts', { './db': {}, './sqlBinding': binding, './productDetailRule': detail })
  const merge = loadTs('lib/productMerge.ts')
  const snapshot = loadTs('lib/productMergeSnapshot.ts', { './db': {} })
  const selected = loadTs('lib/productConflictMergeBatch.ts', {
    './productIdentity': identity, './productDetailRule': detail, './productMerge': merge,
  })
  const permissions = {
    getActionTier: (user, section, action) => action === 'merge_duplicates' && user.noMerge
      ? 'none'
      : action === 'image' && user.noImages ? 'none' : 'full',
    getPermissionTier: () => 'full', hasPermission: () => true, getMergedPermissions: () => ({}), isAdminControlUser: () => true,
  }
  // U-cost: merge folds and their undo re-derive the keeper's catalog cost.
  const catalogCost = loadTs('lib/catalogCostRecompute.ts', { './db': {} })
  const undo = loadTs('lib/undoAppliers.ts', {
    './catalogCostRecompute': catalogCost,
    './actorSnapshot': actor, '../index': {}, './auth': {}, './db': { getDb: () => db }, './audit': { audit: async () => {} },
    '../durable-objects/broadcastHub': { broadcast: async () => {} }, './branchWrites': { branchUpdateStatements: () => [] },
    './permissions': permissions,
  })
  loadTs('routes/products.ts', {
    hono: { Hono: FakeHono }, '../index': {}, '../lib/db': { getDb: () => db }, '../lib/auth': { requireAuth: async () => {} },
    '../lib/actorSnapshot': actor, '../lib/productDetailRule': detail, '../lib/sqlBinding': binding,
    '../lib/productIdentity': identity, '../lib/productMerge': merge, '../lib/productMergeSnapshot': snapshot,
    '../lib/productConflictMergeBatch': selected, '../lib/undoAppliers': undo, '../lib/permissions': permissions,
    '../lib/catalogCostRecompute': catalogCost, '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
    '../lib/audit': { audit: async () => {} }, '../lib/cache': { bumpVersion: async () => {}, cachedJsonResponse: async () => null, getVersionWithFallback: async () => '1' },
    '../durable-objects/broadcastHub': { broadcast: async () => {} },
  })
  return { app: FakeHono.instance, db, controls }
}

function seed() {
  const d1 = openDb(loadAll())
  seedFixture(d1.db, () => d1.db.exec(`
    INSERT INTO branches(id,name,is_active) VALUES(901,'Shop',1),(902,'Warehouse',1);
    INSERT INTO products(id,name,name_key,barcode,is_active,is_group,stock_quantity,image_path,cost_price_usd,cost_price_khr,
      selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr,updated_at)
    VALUES
      (9101,'Tea Cream','tea cream','1111',1,0,5,NULL,4,16000,8,32000,7,28000,'2026-09-08 01:00:00'),
      (9102,'Tea Cream','tea cream','1111',1,0,2,NULL,6,24000,9,36000,8,32000,'2026-09-08 01:00:00'),
      (9201,'Face Wash','face wash','2222',1,0,0,NULL,3,12000,5,20000,4,16000,'2026-09-08 01:00:00'),
      (9202,'Face Wash','face wash','2222',1,0,0,NULL,4,16000,6,24000,5,20000,'2026-09-08 01:00:00');
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(9101,901,5),(9102,901,2);
    INSERT INTO product_batches(id,variant_product_id,batch_key,batch_number,lot_code,is_active)
      VALUES(9301,9101,'keeper-lot',1,'K1',1),(9302,9102,'discard-lot',1,'D1',1);
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(9301,901,5),(9302,901,2);
  `))
  return d1
}

function seedManyPairs(count = 12, lotsPerProduct = 10) {
  const d1 = openDb(loadAll())
  d1.db.prepare("INSERT INTO branches(id,name,is_active) VALUES(901,'Shop',1)").run()
  const cases = []
  for (let index = 0; index < count; index += 1) {
    const left = 10001 + index * 2
    const right = left + 1
    const name = `Budget Pair ${index + 1}`
    const nameKey = name.toLowerCase()
    const barcode = String(5000 + index)
    seedFixture(d1.db, () => d1.db.prepare(`INSERT INTO products
      (id,name,name_key,barcode,is_active,is_group,stock_quantity,cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr)
      VALUES(@left,@name,@nameKey,@barcode,1,0,0,5,20000,8,32000,7,28000),
            (@right,@name,@nameKey,@barcode,1,0,0,5,20000,8,32000,7,28000)`).run({ left, right, name, nameKey, barcode }))
    for (let lot = 0; lot < lotsPerProduct; lot += 1) {
      const keeperBatchId = 200000 + index * 100 + lot * 2
      const mergedBatchId = keeperBatchId + 1
      seedFixture(d1.db, () => d1.db.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,batch_number,lot_code,is_active)
        VALUES(@keeperBatchId,@left,@batchKey,@batchNumber,@lotCode,1),
              (@mergedBatchId,@right,@batchKey,@batchNumber,@lotCode,1)`).run({
        keeperBatchId, mergedBatchId, left, right, batchKey: `lot-${lot}`, batchNumber: lot + 1, lotCode: `L${lot + 1}`,
      }))
    }
    cases.push({ case_key: `barcode:${barcode}`, cluster_type: 'barcode', cluster_value: barcode, product_ids: [left, right] })
  }
  return { d1, cases }
}

function seedProductionPreviewFixture() {
  const d1 = openDb(loadAll())
  d1.db.exec("INSERT INTO branches(id,name,is_active) VALUES(1,'Warehouse',1),(2,'Shop',1)")
  const product = d1.db.prepare(`INSERT INTO products
    (id,name,sku,barcode,category,unit,selling_price_usd,selling_price_khr,purchase_price_usd,purchase_price_khr,
      cost_price_usd,cost_price_khr,stock_quantity,low_stock_threshold,is_active,supplier,custom_fields,brand,is_group,
      name_key,name_normalized,unit_normalized,brand_compact,wholesale_price_usd,wholesale_price_khr)
    VALUES(@id,@name,@sku,@barcode,'F46 QA','pcs',@sell,@sellKhr,@cost,@costKhr,@cost,@costKhr,@stock,10,1,
      'F46 local','{}','F46',0,@nameKey,@nameKey,'pcs','f46',@wholesale,@wholesaleKhr)`)
  const branchStock = d1.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity,rfid_confirmed_qty) VALUES(?,?,?,0)')
  const batch = d1.db.prepare(`INSERT INTO product_batches
    (id,variant_product_id,batch_key,lot_code,expiry_date,received_at,is_active,notes,synthetic,batch_number,
      unit_cost_usd,received_quantity,received_branch_id,received_cost_usd)
    VALUES(@id,@productId,@key,@lot,'2027-12-31','2026-09-08',1,'F46 local browser fixture',0,@number,4,@quantity,2,4)`)
  const batchStock = d1.db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)')
  const cases = []
  for (let pair = 1; pair <= 11; pair += 1) {
    const keeperId = 2000 + pair * 2 - 1
    const duplicateId = keeperId + 1
    const suffix = String(pair).padStart(2, '0')
    const name = `F46 QA Pair ${suffix}`
    const nameKey = name.toLowerCase()
    const barcode = `84600000${String(pair).padStart(4, '0')}`
    const keeperShop = pair === 11 ? 0 : 5
    const keeperWarehouse = pair === 11 ? 0 : 2
    const duplicateShop = pair === 11 ? 0 : 2
    const duplicateWarehouse = pair === 11 ? 0 : 1
    seedFixture(d1.db, () => product.run({ id: keeperId, name, sku: `F46-K-${suffix}`, barcode, sell: 10 + pair, sellKhr: (10 + pair) * 4100,
      cost: 4, costKhr: 16400, stock: keeperShop + keeperWarehouse, nameKey, wholesale: 8 + pair, wholesaleKhr: (8 + pair) * 4100 }))
    seedFixture(d1.db, () => product.run({ id: duplicateId, name, sku: `F46-D-${suffix}`, barcode, sell: 12 + pair, sellKhr: (12 + pair) * 4100,
      cost: 4, costKhr: 16400, stock: duplicateShop + duplicateWarehouse, nameKey, wholesale: 9 + pair, wholesaleKhr: (9 + pair) * 4100 }))
    for (const [branchId, quantity] of [[1, keeperWarehouse], [2, keeperShop]]) seedFixture(d1.db, () => branchStock.run(keeperId, branchId, quantity))
    for (const [branchId, quantity] of [[1, duplicateWarehouse], [2, duplicateShop]]) seedFixture(d1.db, () => branchStock.run(duplicateId, branchId, quantity))
    if (pair !== 11) {
      const batchId = 5000 + pair
      seedFixture(d1.db, () => batch.run({ id: batchId, productId: duplicateId, key: `f46-${suffix}-duplicate-lot`, lot: `F46-LOT-${suffix}`,
        number: pair, quantity: duplicateShop + duplicateWarehouse }))
      seedFixture(d1.db, () => batchStock.run(batchId, 1, duplicateWarehouse))
      seedFixture(d1.db, () => batchStock.run(batchId, 2, duplicateShop))
    }
    cases.push({ case_key: `barcode:${barcode}`, cluster_type: 'barcode', cluster_value: barcode, product_ids: [keeperId, duplicateId] })
  }
  const blockedName = 'F46 QA Blocked Trio'
  const blockedNameKey = blockedName.toLowerCase()
  for (let index = 0; index < 3; index += 1) {
    const id = 2101 + index
    seedFixture(d1.db, () => product.run({ id, name: blockedName, sku: `F46-B-${index + 1}`, barcode: '846009999999', sell: 20, sellKhr: 82000,
      cost: 4, costKhr: 16400, stock: 0, nameKey: blockedNameKey, wholesale: 18, wholesaleKhr: 73800 }))
    seedFixture(d1.db, () => branchStock.run(id, 1, 0))
    seedFixture(d1.db, () => branchStock.run(id, 2, 0))
  }
  return { d1, cases }
}

async function call(app, path, body, user = { id: 900, username: 'reviewer' }) {
  const waits = []
  const response = await app.posts.get(path)({
    env: {}, req: { json: async () => body }, get: () => user,
    json: (payload, status = 200) => ({ status, body: payload }),
    executionCtx: { waitUntil: (promise) => waits.push(Promise.resolve(promise)) },
  })
  await Promise.allSettled(waits)
  return response
}

const tableCounts = (d1) => Object.fromEntries(d1.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
  .map(({ name }) => [name, d1.db.prepare(`SELECT COUNT(*) n FROM "${name}"`).get().n]))

async function seedPre0154LegacyLots(d1, setup) {
  await assert.rejects(loadTs('lib/stockTransaction.ts').executeStockTransaction(d1, [{ sql: 'UPDATE product_batches SET is_active=0 WHERE id=9301' }], 'retry'),
    /Cannot deactivate a received lot/, 'current schema rejects positive-lot deactivation')
  // Reproduce pre-0154 corruption for merge recovery coverage. All current
  // guards are restored before the route runs, including rollback scenarios.
  const guards = d1.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('positive_lot_require_active_insert_0154','positive_lot_require_active_update_0154','positive_lot_reject_inactive_insert_0154','positive_lot_reject_inactive_update_0154')").all()
  assert.equal(guards.length, 4)
  for (const guard of guards) d1.db.exec('DROP TRIGGER ' + guard.name)
  try { setup() } finally {
    for (const guard of guards) d1.db.exec(guard.sql)
    const restored = d1.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('positive_lot_require_active_insert_0154','positive_lot_require_active_update_0154','positive_lot_reject_inactive_insert_0154','positive_lot_reject_inactive_update_0154') ORDER BY name").all()
    assert.deepEqual(restored, [...guards].sort((a, b) => a.name.localeCompare(b.name)))
    assert.equal(d1.db.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
    assert.throws(() => d1.db.exec("INSERT INTO products(name) VALUES('unadmitted legacy probe')"), /stock_transaction_required/)
  }
}

async function main() {
  // MERGE-UNBLOCK (1 Oct 2026): a stock-in session that can still be undone no
  // longer refuses the selected-conflict merge; the same batch closes its Undo
  // (both undoable and redoable), and a session on an unrelated product is left
  // alone. Before, this apply answered stock_session_reversible for 9102.
  {
    const sessions = seed()
    seedFixture(sessions.db, () => sessions.db.exec(`
      INSERT INTO products(id,name,name_key,barcode,is_active,is_group,stock_quantity) VALUES(9901,'Other','other','9999',1,0,0);
      INSERT INTO action_history(id,scope,entity,entity_id,label,status) VALUES(8001,'inventory','product','9102','Stock in','undoable'),
        (8002,'inventory','product','9101','Stock in','redoable'),(8003,'inventory','product','9901','Stock in','undoable');
      INSERT INTO stock_session_operations(id,actor_id,request_id,mode,request_json,receipt_json,history_id)
        VALUES('op-a',1,'ra','stock_in','{}','{}',8001),('op-b',1,'rb','stock_in','{}','{}',8002),('op-c',1,'rc','stock_in','{}','{}',8003);
      INSERT INTO stock_session_members(operation_id,line_id,command_kind,product_id,branch_id,quantity)
        VALUES('op-a','l1','receive',9102,901,2),('op-b','l1','receive',9101,901,5),('op-c','l1','receive',9901,901,1);
    `))
    const { app: sessionApp } = loadRoute(sessions)
    const preview = await call(sessionApp, '/possible-duplicates/merge-batch/preview', { cases: [{ case_key: 'barcode:1111', cluster_type: 'barcode', cluster_value: '1111', product_ids: [9101, 9102] }] })
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    const applied = await call(sessionApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'sessions_close', manifest_version: 1, manifest_digest: preview.body.manifest_digest,
      cases: preview.body.cases.map((item, ordinal) => ({ ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id, state_digest: item.state_digest, stock: 'merge' })),
    })
    assert.equal(applied.body.complete, true, JSON.stringify(applied.body))
    assert.deepEqual((applied.body.refusals || []).map((item) => item.code), [], 'no stock_session_reversible refusal')
    const status = (id) => ({ ...sessions.db.prepare('SELECT status,reversible,last_error FROM action_history WHERE id=?').get(id) })
    assert.deepEqual(status(8001), { status: 'recorded', reversible: 0, last_error: 'undo_closed:products_merged' })
    assert.deepEqual(status(8002), { status: 'recorded', reversible: 0, last_error: 'undo_closed:products_merged' })
    assert.deepEqual(status(8003), { status: 'undoable', reversible: 1, last_error: null }, 'an unrelated session keeps its Undo')
    assert.equal(sessions.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='stock_session_undo_closed'").get().n, 2)
    console.log('PASS selected-conflict merge closes the Undo of sessions on either product instead of refusing')
  }
  // Positive stock must stay selectable after either merge disposition.
  // Exercise the real route/transaction, including inactive lots at both
  // branches, an empty source with retained keeper stock, and late rollback.
  for (const collision of [true, false]) {
    for (const rollback of [false, true]) {
      const lots = seed()
      await seedPre0154LegacyLots(lots, () => {
        seedFixture(lots.db, () => lots.db.exec(`
        UPDATE product_batches SET received_at='2026-08-21',expiry_date='2028-01-01',
          unit_cost_usd=4,received_quantity=9,received_cost_usd=36 WHERE id=9301;
        UPDATE product_batches SET received_at='2026-08-22',expiry_date='2029-01-01',
          unit_cost_usd=6,received_quantity=5,received_cost_usd=30,is_active=0 WHERE id=9302;
        INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(9101,902,4),(9102,902,3);
        INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(9301,902,4),(9302,902,3);
        UPDATE products SET stock_quantity=9 WHERE id=9101;
        UPDATE products SET stock_quantity=5 WHERE id=9102;
        INSERT INTO sales(id,branch_id) VALUES(9701,901);
        INSERT INTO sale_items(id,sale_id,product_id,quantity,branch_id) VALUES(9702,9701,9102,1,901);
        INSERT INTO returns(id,sale_id,branch_id) VALUES(9703,9701,901);
        INSERT INTO return_items(id,return_id,sale_item_id,product_id,quantity,branch_id) VALUES(9704,9703,9702,9102,1,901);
        INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity,lot_code,expiry_date)
          VALUES(9705,9702,9302,901,1,'D1','2029-01-01');
        INSERT INTO return_item_batch_allocations(id,return_item_id,sale_item_id,batch_id,branch_id,quantity,lot_code,expiry_date)
          VALUES(9706,9704,9702,9302,901,1,'D1','2029-01-01');
      `))
      if (collision) seedFixture(lots.db, () => lots.db.exec("UPDATE product_batches SET batch_key='keeper-lot', received_at='2026-08-21' WHERE id=9302; UPDATE product_batches SET is_active=0 WHERE id=9301"))
      })
      // Proves activation occurs before the stock write, not just eventually.
      lots.db.exec(`CREATE TRIGGER require_active_merge_destination BEFORE INSERT ON branch_batch_stock
        WHEN NEW.quantity>0 AND NOT EXISTS(SELECT 1 FROM product_batches WHERE id=NEW.batch_id AND is_active=1)
        BEGIN SELECT RAISE(ABORT,'positive merge destination is inactive'); END;`)
      const tracked = ['products','branch_stock','product_batches','branch_batch_stock','sale_items','return_items','sale_item_batch_allocations','return_item_batch_allocations']
      const before = Object.fromEntries(tracked.map(t=>[t,lots.db.prepare('SELECT * FROM '+t+' ORDER BY id').all()]))
      // Lead ruling 16 Nov 2026: a merge never reactivates an archived kept lot and leaves an already-inactive lot as it was, so legacy stock that
      // already sat on an inactive lot stays there (the merge neither fixes nor creates it): the count of such rows must not change.
      const stuckOnInactive = () => lots.db.prepare('SELECT COUNT(*) n FROM branch_batch_stock b JOIN product_batches p ON p.id=b.batch_id WHERE b.quantity>0 AND COALESCE(p.is_active,0)<>1').get().n
      const stuckBefore = stuckOnInactive()
      const { app: lotApp } = loadRoute(lots)
      const preview = await call(lotApp, '/possible-duplicates/merge-batch/preview', { cases: [{case_key:'barcode:1111',cluster_type:'barcode',cluster_value:'1111',product_ids:[9101,9102]}] })
      assert.equal(preview.status,200)
      if(rollback) lots.db.exec(`CREATE TRIGGER fail_lot_merge_late BEFORE INSERT ON audit_logs
        WHEN NEW.action='merge_duplicate' BEGIN SELECT RAISE(ABORT,'D1 DB is overloaded: injected lot failure'); END;`)
      const applied=await call(lotApp,'/possible-duplicates/merge-batch',{
        client_request_id:`active_lot_${collision}_${rollback}`,manifest_version:1,manifest_digest:preview.body.manifest_digest,
        cases:preview.body.cases.map((item,ordinal)=>({ordinal,case_key:item.case_key,keep_id:item.keep_id,merge_id:item.merge_id,state_digest:item.state_digest,stock:'merge'})),
      })
      if(rollback) {
        assert.equal(applied.body.complete,false)
        for(const t of tracked) assert.deepEqual(lots.db.prepare('SELECT * FROM '+t+' ORDER BY id').all(),before[t],t+' rolls back with activation')
        assert.equal(lots.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='merge_duplicate'").get().n,0)
        continue
      }
      assert.equal(applied.body.complete,true,JSON.stringify(applied.body))
      assert.ok(stuckOnInactive()<=stuckBefore,'the merge creates no stock on an inactive lot (it may fold legacy stock into an active lot, never the reverse)')
      assert.deepEqual(lots.db.prepare('SELECT branch_id,quantity FROM branch_stock WHERE product_id=9101 ORDER BY branch_id').all().map(row=>({...row})),[{branch_id:901,quantity:7},{branch_id:902,quantity:7}])
      for(const row of before.product_batches) {
        const after=lots.db.prepare('SELECT * FROM product_batches WHERE id=?').get(row.id)
        // Lead ruling 16 Nov 2026: in the collision variant the kept lot (9301, same day as the source) is ARCHIVED, and an archived kept lot is never a
        // match target nor reactivated: the source lot is created on the keeper instead, so no lot's cost, dates or code change.
        for(const key of ['received_at','expiry_date','unit_cost_usd','received_quantity','received_cost_usd','lot_code']) assert.equal(after[key],row[key],key+' preserved')
      }
      for(const t of ['sale_item_batch_allocations','return_item_batch_allocations']) {
        const expected=before[t].map(row=>({...row,batch_id:9302}))
        assert.deepEqual(lots.db.prepare('SELECT * FROM '+t+' ORDER BY id').all().map(row=>({...row})),expected,'allocation provenance preserved')
      }
      for(const row of before.product_batches) assert.equal(lots.db.prepare('SELECT is_active FROM product_batches WHERE id=?').get(row.id).is_active,row.id===9302?1:row.is_active,`lot ${row.id}: a merge reactivates no archived KEPT lot; only the moved source lot that still holds stock (9302) is activated so its stock stays selectable`)
      const counts=tableCounts(lots)
      console.log(`PASS ${collision?'same-key inactive keeper (not a target, not reactivated)':'inactive reparented source'}: lots keep their activity, provenance intact (${counts.product_batches} lots)`)
    }
  }
  for(const keeperQuantity of [0,5]) {
    const lots=seed()
    await seedPre0154LegacyLots(lots, () => seedFixture(lots.db, () => lots.db.exec(`UPDATE product_batches SET is_active=0;
      UPDATE product_batches SET received_at='2026-08-21'; -- lots meet by RECEIVED DATE (16 Nov 2026): both arrived the same day
      UPDATE product_batches SET batch_key='keeper-lot' WHERE id=9302;
      UPDATE branch_stock SET quantity=0 WHERE product_id=9102;
      UPDATE branch_batch_stock SET quantity=0 WHERE batch_id=9302;
      UPDATE products SET stock_quantity=0 WHERE id=9102;
      UPDATE branch_stock SET quantity=${keeperQuantity} WHERE product_id=9101;
      UPDATE branch_batch_stock SET quantity=${keeperQuantity} WHERE batch_id=9301;
      UPDATE products SET stock_quantity=${keeperQuantity} WHERE id=9101;`)))
    const {app:lotApp}=loadRoute(lots)
    const preview=await call(lotApp,'/possible-duplicates/merge-batch/preview',{cases:[{case_key:'barcode:1111',cluster_type:'barcode',cluster_value:'1111',product_ids:[9101,9102]}]})
    const applied=await call(lotApp,'/possible-duplicates/merge-batch',{
      client_request_id:`active_keeper_only_${keeperQuantity}`,manifest_version:1,manifest_digest:preview.body.manifest_digest,
      cases:preview.body.cases.map((item,ordinal)=>({ordinal,case_key:item.case_key,keep_id:item.keep_id,merge_id:item.merge_id,state_digest:item.state_digest,stock:item.needs_stock_choice?'merge':null})),
    })
    assert.equal(applied.body.complete,true,JSON.stringify(applied.body))
    // Lead ruling 16 Nov 2026: a merge never reactivates a kept lot, with or without retained stock; an empty inactive source lot is left as it was.
    assert.equal(lots.db.prepare('SELECT is_active FROM product_batches WHERE id=9301').get().is_active,0,'an archived kept lot stays archived whatever stock it holds')
    assert.deepEqual({...lots.db.prepare('SELECT is_active,variant_product_id,merge_deactivated_at FROM product_batches WHERE id=9302').get()},{is_active:0,variant_product_id:9101,merge_deactivated_at:null},'an empty inactive source lot stays inactive and unmarked and is re-pointed onto the keeper (B2: its sale lines follow the product)')
  }
  // Exact local-browser fixture metadata: 11 selected exact pairs among 12
  // detected clusters (the remaining three-member cluster is client-blocked).
  // Enforcing local D1's observed five-term compound ceiling makes the former
  // 22-source fingerprint fail and proves every repaired fragment stays safe.
  {
    const { d1: productionFixture, cases } = seedProductionPreviewFixture()
    const { app: productionApp, controls } = loadRoute(productionFixture)
    controls.compoundSelectLimit = 5
    assert.equal(cases.length, 11)
    assert.equal(productionFixture.db.prepare("SELECT COUNT(*) n FROM (SELECT name_key FROM products GROUP BY name_key)").get().n, 12)
    const before = tableCounts(productionFixture)
    const preview = await call(productionApp, '/possible-duplicates/merge-batch/preview', { cases })
    assert.equal(preview.status, 200)
    assert.equal(preview.body.cases.length, 11)
    assert.equal(preview.body.skipped.length, 0)
    assert.equal(preview.body.cases[0].case_key, 'barcode:846000000001')
    assert.equal(preview.body.cases[10].case_key, 'barcode:846000000011')
    assert.equal(preview.body.cases[0].needs_stock_choice, true)
    assert.equal(preview.body.cases[10].needs_stock_choice, false)
    assert.equal(controls.maxObservedCompoundTerms, 5)
    assert.deepEqual(tableCounts(productionFixture), before, '11-case production-shaped preview writes nothing')
  }

  const d1 = seed()
  const { app } = loadRoute(d1)
  const previewBody = { cases: [
    { case_key: 'barcode:1111', cluster_type: 'barcode', cluster_value: '1111', product_ids: [9101, 9102] },
    { case_key: 'barcode:2222', cluster_type: 'barcode', cluster_value: '2222', product_ids: [9201, 9202] },
  ] }
  const beforePreview = tableCounts(d1)
  const previewDenied = await call(app, '/possible-duplicates/merge-batch/preview', previewBody, { id: 901, username: 'viewer', noMerge: true })
  assert.equal(previewDenied.status, 403)
  assert.deepEqual(tableCounts(d1), beforePreview, 'permission refusal writes nothing')
  const preview = await call(app, '/possible-duplicates/merge-batch/preview', previewBody)
  assert.equal(preview.status, 200)
  assert.equal(preview.body.cases.length, 2)
  assert.equal(preview.body.skipped.length, 0)
  assert.equal(preview.body.cases[0].needs_stock_choice, true)
  assert.equal(preview.body.cases[1].needs_stock_choice, false)
  assert.deepEqual(tableCounts(d1), beforePreview, 'preview writes nothing')
  assert.equal(preview.body.cases[0].before.stock[0].discarded_quantity, 2)
  assert.equal(preview.body.cases[0].after_by_stock_choice.merge.stock[0].quantity, 7)
  assert.equal(preview.body.cases[0].after_by_stock_choice.write_off.stock[0].quantity, 5)

  // A partial D1 read batch cannot be mistaken for an empty fingerprint.
  // Preview fails closed before producing a manifest or writing any ledger.
  {
    const incompleteDb = seed()
    const { app: incompleteApp, controls } = loadRoute(incompleteDb)
    const before = tableCounts(incompleteDb)
    controls.dropNextReadBatchResult = true
    await assert.rejects(
      call(incompleteApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] }),
      /selected_conflict_fingerprint_batch_incomplete/,
    )
    assert.deepEqual(tableCounts(incompleteDb), before, 'partial fingerprint read writes nothing')
  }

  // Merge permission does not imply image permission. A no-image-effect pair
  // remains allowed, while one discarded primary image blocks the complete
  // manifest before a receipt or business write.
  {
    const imageDb = seed()
    seedFixture(imageDb.db, () => imageDb.db.prepare("UPDATE products SET image_path='/media/discarded.jpg' WHERE id=9102").run())
    const { app: imageApp } = loadRoute(imageDb)
    const imagePreview = await call(imageApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] }, { id: 902, username: 'merge-only', noImages: true })
    assert.equal(imagePreview.status, 200)
    assert.equal(imagePreview.body.cases[0].blocked.code, 'image_permission_required')
    const countsBeforeDeniedApply = tableCounts(imageDb)
    const imageApply = await call(imageApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'selected_merge_image_001', manifest_version: 1, manifest_digest: imagePreview.body.manifest_digest,
      cases: imagePreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: 'merge',
      })),
    }, { id: 902, username: 'merge-only', noImages: true })
    assert.equal(imageApply.status, 403)
    assert.equal(imageApply.body.code, 'image_permission_required')
    assert.deepEqual(tableCounts(imageDb), countsBeforeDeniedApply, 'image refusal creates no receipt or merge write')
  }

  {
    const mixedDb = seed()
    seedFixture(mixedDb.db, () => mixedDb.db.prepare("UPDATE products SET image_path='/media/discarded.jpg' WHERE id=9102").run())
    seedFixture(mixedDb.db, () => mixedDb.db.exec(`INSERT INTO products
      (id,name,name_key,barcode,is_active,is_group,stock_quantity,cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr)
      VALUES(9501,'Body Lotion','body lotion','3333',1,0,0,5,20000,8,32000,7,28000),
            (9502,'Body Lotion','body lotion','3333',1,0,0,5,20000,8,32000,7,28000);`))
    const { app: mixedApp } = loadRoute(mixedDb)
    const mixedCases = [...previewBody.cases, {
      case_key: 'barcode:3333', cluster_type: 'barcode', cluster_value: '3333', product_ids: [9501, 9502],
    }]
    const mixedPreview = await call(mixedApp, '/possible-duplicates/merge-batch/preview', { cases: mixedCases }, { id: 904, username: 'merge-only', noImages: true })
    assert.equal(mixedPreview.status, 200)
    assert.equal(mixedPreview.body.cases[0].blocked.code, 'image_permission_required')
    assert.equal(mixedPreview.body.cases[1].blocked, null)
    assert.equal(mixedPreview.body.cases[2].blocked, null)
    const actionable = mixedPreview.body.cases.filter((item) => !item.blocked)
    const mixedApplyBody = {
      client_request_id: 'selected_merge_mixed_001', manifest_version: 1, manifest_digest: mixedPreview.body.manifest_digest,
      cases: actionable.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: item.needs_stock_choice ? 'merge' : null,
      })),
    }
    const mixedApply = await call(mixedApp, '/possible-duplicates/merge-batch', mixedApplyBody, { id: 904, username: 'merge-only', noImages: true })
    assert.equal(mixedApply.status, 200)
    assert.equal(mixedApply.body.complete, true)
    assert.deepEqual(mixedApply.body.processedCaseKeys, ['barcode:2222', 'barcode:3333'])
    assert.equal(mixedDb.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 1, 'blocked pair stays untouched')
    assert.equal(mixedDb.db.prepare('SELECT is_active FROM products WHERE id=9202').get().is_active, 0, 'actionable pair commits')
    assert.equal(mixedDb.db.prepare('SELECT is_active FROM products WHERE id=9502').get().is_active, 0, 'second actionable pair commits')

    const allBlockedPreview = await call(mixedApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] }, { id: 904, username: 'merge-only', noImages: true })
    assert.equal(allBlockedPreview.status, 200)
    assert.equal(allBlockedPreview.body.cases.filter((item) => !item.blocked).length, 0, 'all-blocked preview has no apply manifest cases')
  }

  {
    const noImageDb = seed()
    const { app: noImageApp } = loadRoute(noImageDb)
    const noImagePreview = await call(noImageApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[1]] }, { id: 903, username: 'merge-only', noImages: true })
    const noImageApply = await call(noImageApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'selected_merge_no_image_001', manifest_version: 1, manifest_digest: noImagePreview.body.manifest_digest,
      cases: noImagePreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: null,
      })),
    }, { id: 903, username: 'merge-only', noImages: true })
    assert.equal(noImageApply.status, 200)
    assert.equal(noImageApply.body.complete, true)
  }

  // A stale reviewed financial value is rejected before even the durable run
  // receipt is created. The external edit is the only database change.
  {
    const stale = seed()
    const { app: staleApp } = loadRoute(stale)
    const stalePreview = await call(staleApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] })
    seedFixture(stale.db, () => stale.db.prepare('UPDATE products SET selling_price_usd=8.5 WHERE id=9101').run())
    const countsAfterExternalEdit = tableCounts(stale)
    const staleApply = await call(staleApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'selected_merge_stale_001', manifest_version: 1, manifest_digest: stalePreview.body.manifest_digest,
      cases: stalePreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: 'merge',
      })),
    })
    assert.equal(staleApply.status, 409)
    assert.equal(staleApply.body.code, 'merge_state_conflict')
    assert.equal(stale.db.prepare('SELECT COUNT(*) n FROM product_conflict_merge_runs').get().n, 0)
    assert.deepEqual(tableCounts(stale), countsAfterExternalEdit, 'stale preflight writes no receipt, product, history, or audit row')
  }

  // A write between preview read phases cannot pair an old displayed price
  // with a newer fingerprint. The stable pre/post fingerprint check refuses
  // that preview so no apparently reviewed manifest can be confirmed.
  {
    const torn = seed()
    const { app: tornApp, controls } = loadRoute(torn)
    let injected = false
    controls.beforeBatch = async (statements) => {
      if (injected || !statements.some(({ sql }) => /SELECT batch_id, branch_id, quantity FROM branch_batch_stock WHERE batch_id IN \(SELECT value FROM json_each/.test(sql))) return
      injected = true
      seedFixture(torn.db, () => torn.db.prepare('UPDATE products SET selling_price_usd=99 WHERE id=9102').run())
    }
    const tornPreview = await call(tornApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] })
    assert.equal(tornPreview.status, 200)
    assert.equal(tornPreview.body.cases.length, 0)
    assert.equal(tornPreview.body.skipped[0].code, 'merge_state_conflict')
  }

  const applyBody = {
    client_request_id: 'selected_merge_sqlite_001', manifest_version: 1, manifest_digest: preview.body.manifest_digest,
    cases: preview.body.cases.map((item, ordinal) => ({
      ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
      state_digest: item.state_digest, stock: item.needs_stock_choice ? 'merge' : null,
    })),
  }
  const applied = await call(app, '/possible-duplicates/merge-batch', applyBody)
  assert.equal(applied.status, 200)
  assert.equal(applied.body.complete, true)
  assert.equal(applied.body.committedCases.length, 2)
  assert.equal(d1.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 0)
  assert.equal(d1.db.prepare('SELECT is_active FROM products WHERE id=9202').get().is_active, 0)
  assert.equal(d1.db.prepare('SELECT quantity FROM branch_stock WHERE product_id=9101 AND branch_id=901').get().quantity, 7)
  assert.equal(d1.db.prepare('SELECT COUNT(*) n FROM undo_snapshots WHERE kind=\'product.merge\'').get().n, 2)
  assert.equal(d1.db.prepare('SELECT COUNT(*) n FROM action_history WHERE entity=\'product\'').get().n, 2)
  assert.equal(d1.db.prepare('SELECT COUNT(*) n FROM audit_logs WHERE action=\'merge_duplicate\'').get().n, 2)
  assert.equal(d1.db.prepare('SELECT COUNT(*) n FROM product_conflict_merge_run_cases WHERE status=\'undo_ready\'').get().n, 2)

  const countsAfter = tableCounts(d1)
  const exactRetry = await call(app, '/possible-duplicates/merge-batch', applyBody)
  assert.equal(exactRetry.status, 200)
  assert.equal(exactRetry.body.complete, true)
  assert.deepEqual(tableCounts(d1), countsAfter, 'exact retry adds no graph, stock, history, audit, or receipt row')
  const writeOffBody = { ...applyBody, cases: applyBody.cases.map((item, index) => index ? item : { ...item, stock: 'write_off' }) }
  const lost = { stock_reason: 'Missing', reason: 'Not on the shelf' }
  const conflict = await call(app, '/possible-duplicates/merge-batch', { ...writeOffBody, ...lost })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'idempotency_conflict')

  // Stock written off in a batch has a reason that is a loss and a Note, once for the whole request; the same request goes through once it does.
  {
    const lostDb = seed()
    const { app: lostApp } = loadRoute(lostDb)
    const lostPreview = await call(lostApp, '/possible-duplicates/merge-batch/preview', previewBody)
    const body = { ...writeOffBody, manifest_digest: lostPreview.body.manifest_digest,
      cases: writeOffBody.cases.map((item, index) => ({ ...item, state_digest: lostPreview.body.cases[index].state_digest })) }
    const counts = tableCounts(lostDb)
    for (const [words, code] of [[{}, 'stock_reason_required'], [{ stock_reason: 'Correction', reason: 'counted' }, 'stock_line_not_a_loss'], [{ stock_reason: 'Missing' }, 'stock_note_required']]) {
      const refused = await call(lostApp, '/possible-duplicates/merge-batch', { ...body, ...words })
      assert.equal(refused.status, 400)
      assert.equal(refused.body.code, code)
      assert.deepEqual(tableCounts(lostDb), counts, 'a refusal writes nothing')
    }
    const done = await call(lostApp, '/possible-duplicates/merge-batch', { ...body, ...lost })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(done.body.complete, true)
    const written = lostDb.db.prepare("SELECT SUM(quantity) n, MIN(removal_kind) kind, MIN(reason) reason FROM inventory_movements WHERE movement_type='write_off'").get()
    assert.deepEqual([written.n, written.kind], [2, 'lost'])
    assert.ok(written.reason.startsWith('Missing: Not on the shelf -- '))
    assert.equal(lostDb.db.prepare("SELECT COUNT(*) n FROM inventory_movements WHERE movement_type='adjustment'").get().n, 0, 'and no second row for the same units')
  }

  d1.db.prepare('DELETE FROM action_history').run()
  const missingHistory = await call(app, '/possible-duplicates/merge-batch', applyBody)
  assert.equal(missingHistory.status, 200)
  assert.equal(missingHistory.body.interruptionCode, 'merge_history_unavailable')
  assert.equal(missingHistory.body.undoPendingOperationIds.length, 0)
  assert.ok(missingHistory.body.undoUnavailableOperationIds.length > 0)
  assert.ok(missingHistory.body.committedCases.every((item) => item.undoAvailability === 'unavailable'))
  assert.ok(missingHistory.body.committedCases.every((item) => item.undoReady === false), 'deleted history can never retain an enabled Undo')

  // A product changing after the all-case receipt preflight but before the
  // pair batch must trip the in-batch fingerprint guard. The concurrent edit
  // remains, while every merge/history/receipt transition in that batch rolls
  // back and the durable case is explicitly refused as stale.
  {
    const raced = seed()
    const { app: raceApp, controls } = loadRoute(raced)
    const racePreview = await call(raceApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] })
    const raceApply = {
      client_request_id: 'selected_merge_race_001', manifest_version: 1, manifest_digest: racePreview.body.manifest_digest,
      cases: racePreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: 'merge',
      })),
    }
    let injected = false
    controls.beforeBatch = async (statements) => {
      if (injected || !statements.some(({ sql }) => /selected_conflict_receipt_guard/.test(sql))) return
      injected = true
      seedFixture(raced.db, () => raced.db.prepare('UPDATE products SET cost_price_usd=5 WHERE id=9102').run())
    }
    const result = await call(raceApp, '/possible-duplicates/merge-batch', raceApply)
    assert.equal(result.status, 200)
    assert.equal(result.body.interruptionCode, 'merge_state_conflict')
    assert.equal(result.body.refusals[0].code, 'merge_state_conflict')
    assert.equal(raced.db.prepare('SELECT cost_price_usd,is_active FROM products WHERE id=9102').get().cost_price_usd, 5)
    assert.equal(raced.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 1)
    assert.equal(raced.db.prepare('SELECT quantity FROM branch_stock WHERE product_id=9101 AND branch_id=901').get().quantity, 5)
    assert.equal(raced.db.prepare("SELECT COUNT(*) n FROM product_conflict_merge_run_cases WHERE status='committed'").get().n, 0)
    assert.equal(raced.db.prepare("SELECT COUNT(*) n FROM undo_snapshots WHERE kind='product.merge'").get().n, 0)
    assert.equal(raced.db.prepare("SELECT COUNT(*) n FROM action_history WHERE entity='product'").get().n, 0)
    assert.equal(raced.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='merge_duplicate'").get().n, 0)
  }

  // Exact-two eligibility belongs to the pair transaction guard, not only
  // preview. A third matching active product appearing immediately before the
  // write makes the case stale and leaves the reviewed pair unchanged.
  {
    const membership = seed()
    const { app: membershipApp, controls } = loadRoute(membership)
    const membershipPreview = await call(membershipApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] })
    let injected = false
    controls.beforeBatch = async (statements) => {
      if (injected || !statements.some(({ sql }) => /selected_conflict_receipt_guard/.test(sql))) return
      injected = true
      seedFixture(membership.db, () => membership.db.prepare(`INSERT INTO products
        (id,name,name_key,barcode,is_active,is_group,stock_quantity,cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr)
        VALUES(9401,'Tea Cream','tea cream','1111',1,0,0,5,20000,8,32000,7,28000)`).run())
    }
    const result = await call(membershipApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'selected_merge_membership_001', manifest_version: 1, manifest_digest: membershipPreview.body.manifest_digest,
      cases: membershipPreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: 'merge',
      })),
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.interruptionCode, 'merge_state_conflict')
    assert.equal(membership.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 1)
    assert.equal(membership.db.prepare("SELECT COUNT(*) n FROM action_history WHERE entity='product'").get().n, 0)
  }

  // The fingerprint records each linked row's current owner. An external
  // reparent between review and fold stays external and cannot be claimed by
  // this merge's Undo snapshot.
  {
    const linked = seed()
    linked.db.prepare(`INSERT INTO inventory_movements
      (id,product_id,product_name,branch_id,branch_name,movement_type,quantity,reason)
      VALUES(9999,9102,'Tea Cream',901,'Shop','adjustment',1,'external fixture')`).run()
    const { app: linkedApp, controls } = loadRoute(linked)
    const linkedPreview = await call(linkedApp, '/possible-duplicates/merge-batch/preview', { cases: [previewBody.cases[0]] })
    let injected = false
    controls.beforeBatch = async (statements) => {
      if (injected || !statements.some(({ sql }) => /selected_conflict_receipt_guard/.test(sql))) return
      injected = true
      linked.db.prepare('UPDATE inventory_movements SET product_id=9101 WHERE id=9999').run()
    }
    const result = await call(linkedApp, '/possible-duplicates/merge-batch', {
      client_request_id: 'selected_merge_linked_001', manifest_version: 1, manifest_digest: linkedPreview.body.manifest_digest,
      cases: linkedPreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: 'merge',
      })),
    })
    assert.equal(result.status, 200)
    assert.equal(result.body.interruptionCode, 'merge_state_conflict')
    assert.equal(linked.db.prepare('SELECT product_id FROM inventory_movements WHERE id=9999').get().product_id, 9101)
    assert.equal(linked.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 1)
    assert.equal(linked.db.prepare("SELECT COUNT(*) n FROM undo_snapshots WHERE kind='product.merge'").get().n, 0)
  }

  // Inject a failure at the final statement of the second pair's real SQLite
  // transaction. Pair one stays durable; every graph/stock/receipt/history
  // statement for pair two rolls back and its remaining count is unknown.
  {
    const failed = seed()
    const { app: failureApp, controls } = loadRoute(failed)
    const failurePreview = await call(failureApp, '/possible-duplicates/merge-batch/preview', previewBody)
    const failureApply = {
      client_request_id: 'selected_merge_rollback_001', manifest_version: 1, manifest_digest: failurePreview.body.manifest_digest,
      cases: failurePreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: item.needs_stock_choice ? 'merge' : null,
      })),
    }
    let pairBatch = 0
    controls.beforeBatch = async (statements) => {
      if (!statements.some(({ sql }) => /selected_conflict_receipt_guard/.test(sql))) return
      pairBatch += 1
      if (pairBatch !== 2) return
      failed.db.exec(`CREATE TRIGGER inject_selected_merge_failure BEFORE INSERT ON audit_logs
        WHEN NEW.action='merge_duplicate' AND NEW.entity_id='9202'
        BEGIN SELECT RAISE(ABORT,'D1 DB is overloaded: injected pair failure'); END;`)
    }
    const result = await call(failureApp, '/possible-duplicates/merge-batch', failureApply)
    assert.equal(result.status, 200)
    assert.equal(result.body.interruptionCode, 'merge_infrastructure_interrupted')
    assert.equal(result.body.remainingCaseCount, null)
    assert.equal(result.body.maxAdditionalRequests, null)
    assert.deepEqual(result.body.processedCaseKeys, ['barcode:1111'])
    assert.deepEqual(result.body.pendingCaseKeys, ['barcode:2222'])
    assert.equal(failed.db.prepare('SELECT is_active FROM products WHERE id=9102').get().is_active, 0)
    assert.equal(failed.db.prepare('SELECT is_active FROM products WHERE id=9202').get().is_active, 1)
    assert.equal(failed.db.prepare("SELECT COUNT(*) n FROM product_conflict_merge_run_cases WHERE status='undo_ready'").get().n, 1)
    assert.equal(failed.db.prepare("SELECT COUNT(*) n FROM product_conflict_merge_run_cases WHERE status='planned'").get().n, 1)
    assert.equal(failed.db.prepare("SELECT COUNT(*) n FROM undo_snapshots WHERE kind='product.merge'").get().n, 1)
    assert.equal(failed.db.prepare("SELECT COUNT(*) n FROM action_history WHERE entity='product'").get().n, 1)
    assert.equal(failed.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='merge_duplicate'").get().n, 1)
  }

  // A post-commit finalizer failure leaves the first pair visibly committed
  // and stops pair two. An exact retry finalizes the same operation and then
  // continues; it never folds the first pair a second time.
  {
    const pending = seed()
    const { app: pendingApp, controls } = loadRoute(pending)
    const pendingPreview = await call(pendingApp, '/possible-duplicates/merge-batch/preview', previewBody)
    const pendingApply = {
      client_request_id: 'selected_merge_history_001', manifest_version: 1, manifest_digest: pendingPreview.body.manifest_digest,
      cases: pendingPreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: item.needs_stock_choice ? 'merge' : null,
      })),
    }
    controls.failNextHistoryFinalize = 1
    const interrupted = await call(pendingApp, '/possible-duplicates/merge-batch', pendingApply)
    assert.equal(interrupted.status, 200)
    assert.equal(interrupted.body.complete, false)
    assert.equal(interrupted.body.interruptionCode, 'merge_history_pending')
    assert.equal(interrupted.body.committedCases.length, 1)
    assert.equal(interrupted.body.committedCases[0].undoReady, false)
    assert.deepEqual(interrupted.body.pendingCaseKeys, ['barcode:2222'])
    assert.equal(pending.db.prepare('SELECT quantity FROM branch_stock WHERE product_id=9101 AND branch_id=901').get().quantity, 7)
    const recovered = await call(pendingApp, '/possible-duplicates/merge-batch', pendingApply)
    assert.equal(recovered.status, 200)
    assert.equal(recovered.body.complete, true)
    assert.equal(recovered.body.committedCases.length, 2)
    assert.ok(recovered.body.committedCases.every((item) => item.undoReady))
    assert.equal(pending.db.prepare('SELECT quantity FROM branch_stock WHERE product_id=9101 AND branch_id=901').get().quantity, 7, 'retry does not repeat the committed stock move')
    assert.equal(pending.db.prepare("SELECT COUNT(*) n FROM undo_snapshots WHERE kind='product.merge'").get().n, 2)
    assert.equal(pending.db.prepare("SELECT COUNT(*) n FROM action_history WHERE entity='product'").get().n, 2)
    assert.equal(pending.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='merge_duplicate'").get().n, 2)
  }

  // The complete request accounting includes initial verification, receipts,
  // fold batches, history finalization, and response reconciliation. A large
  // valid manifest continues under one request id without any call exceeding
  // the 700-statement ceiling.
  {
    const { d1: budget, cases } = seedManyPairs()
    const { app: budgetApp, controls } = loadRoute(budget)
    controls.compoundSelectLimit = 5
    assert.equal(cases.length, 12)
    const budgetPreview = await call(budgetApp, '/possible-duplicates/merge-batch/preview', { cases })
    const budgetApply = {
      client_request_id: 'selected_merge_budget_001', manifest_version: 1, manifest_digest: budgetPreview.body.manifest_digest,
      cases: budgetPreview.body.cases.map((item, ordinal) => ({
        ordinal, case_key: item.case_key, keep_id: item.keep_id, merge_id: item.merge_id,
        state_digest: item.state_digest, stock: null,
      })),
    }
    let result
    let requests = 0
    do {
      controls.statementCount = 0
      result = await call(budgetApp, '/possible-duplicates/merge-batch', budgetApply)
      requests += 1
      assert.ok(controls.statementCount <= 700, `request ${requests} used ${controls.statementCount} statements`)
      assert.ok(requests <= 12, 'continuation bound remains finite')
    } while (!result.body.complete)
    assert.equal(result.body.committedCases.length, 12)
    assert.equal(controls.maxObservedCompoundTerms, 5)
    assert.equal(budget.db.prepare("SELECT COUNT(*) n FROM action_history WHERE entity='product'").get().n, 12)
  }

  console.log('test-product-conflict-merge-batch-sqlite: all checks passed')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
