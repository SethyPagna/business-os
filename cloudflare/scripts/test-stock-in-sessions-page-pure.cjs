const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// The Stock-in Sessions list without a search reads a narrow page of session keys first and groups only those sessions (lib/stockInSessionsQuery.ts
// stockInSessionKeyPageSql / stockInSessionPageQuery). Every page must equal the old statement (group the whole history, order, LIMIT/OFFSET, COUNT OVER).
// The fixture holds what a wrong key or a wrong line set would change: a reverted session, legacy sessions without a reference (one shared key, one split by
// supplier), two sessions at one created_at (the tie on session_key DESC), an edited line that moved lots, a zero-quantity session, a mixed session, and a
// receipt whose lot row is gone (the old inner join hides it).
// Run: node scripts/test-stock-in-sessions-page-pure.cjs
const assert = require('node:assert/strict')
const { execSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-in-sessions-page-'))
fs.copyFileSync(path.join(root, 'src', 'lib', 'stockInSessionsQuery.ts'), path.join(tmp, 'stockInSessionsQuery.ts'))
fs.copyFileSync(path.join(root, 'src', 'lib', 'movementActorName.ts'), path.join(tmp, 'movementActorName.ts'))
const version = execSync('npx tsc --version', { cwd: root, encoding: 'utf8' }).trim()
const ignore = /^Version\s+(?:[6-9]|\d{2,})\./.test(version) ? ' --ignoreConfig' : ''
execSync(`npx tsc "${path.join(tmp, 'stockInSessionsQuery.ts')}" "${path.join(tmp, 'movementActorName.ts')}" --outDir "${tmp}" --module commonjs --target es2022 --strict --skipLibCheck${ignore}`, { cwd: root })
const kernel = require(path.join(tmp, 'stockInSessionsQuery.js'))
const db = openDb(loadAll())

seedStockFixture(db, () => db.exec(`
  INSERT INTO users (id,username,name,password) VALUES (7,'james','Ung Sethy','x'), (8,'dara','Dara','x');
  INSERT INTO branches (id,name,is_active) VALUES (1,'Shop',1), (2,'Warehouse',1);
  INSERT INTO suppliers (id,name) VALUES (1,'Bong Long');
  INSERT INTO products (id,name,barcode,unit,is_active) VALUES (1,'Lip Oil A','1001','pcs',1), (2,'Lip Oil B','1002','pcs',1), (3,'Toner','1003','pcs',1);
  INSERT INTO product_batches (id,variant_product_id,batch_key,lot_code,received_at,is_active,supplier_id,supplier_name,unit_cost_usd,received_cost_usd,updated_at) VALUES
    (1,1,'A','A','2026-09-01',1,1,'Bong Long',9,45,'2026-09-01 10:00:00'),
    (2,2,'B','B','2026-09-01',1,NULL,'  Acme Trading ',8,24,'2026-09-01 10:00:00'),
    (3,3,'C','C','2026-09-01',1,NULL,'Other Co',4,12,'2026-09-01 10:00:00');
`))
let id = 1
const add = (over) => {
  const m = { ref: null, type: 'add', qty: 2, user: 7, branch: 1, at: '2026-09-01 03:00:00', batch: 1, ...over }
  seedStockFixture(db, () => db.prepare(`INSERT INTO inventory_movements (id,product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,total_cost_usd,reference_id,user_id,user_name,created_at,batch_id)
    VALUES (@id,1,'Lip Oil A',@branch,'Shop',@type,@qty,9,18,@ref,@user,'Za',@at,@batch)`).run({ id: id++, ...m }))
  return id - 1
}
// 14 modern sessions, two lines each, on staggered days; refs 5 and 50 start at one created_at (tie broken by key text)
for (let n = 1; n <= 14; n += 1) {
  const at = `2026-09-${String(n).padStart(2, '0')} 0${n % 9}:00:00`
  add({ ref: n * 10, at }); add({ ref: n * 10, at: at.replace(' 0', ' 1'), batch: 2 })
}
add({ ref: 5, at: '2026-09-05 05:00:00' })
// a reverted session: its receipt plus the Revert row (a remove typed row, not a receipt)
const reverted = add({ ref: 900, at: '2026-09-21 05:00:00' })
add({ ref: `revert:${reverted}`, type: 'remove', at: '2026-09-21 05:05:00' })
// legacy receipts without a reference: one shared key (same time, user, branch, supplier) and one split by the lot's supplier
add({ at: '2026-09-22 06:00:00', batch: 2 }); add({ at: '2026-09-22 06:00:00', batch: 2 }); add({ at: '2026-09-22 06:00:00', batch: 3 })
add({ at: '2026-09-22 06:00:00', batch: 1, user: 8, branch: 2 })
// an edited line: the root receipt plus an edit delta that moved it to lot 3
const root0 = add({ ref: 910, at: '2026-09-23 05:00:00' })
add({ ref: `stock-in-edit:${root0}:op1:1`, qty: 3, at: '2026-09-23 06:00:00', batch: 3 })
// a receipt whose lot row does not exist: the old inner join hides it, so it must not make a session
seedStockFixture(db, () => db.prepare(`INSERT INTO inventory_movements (id,product_id,product_name,branch_id,branch_name,movement_type,quantity,reference_id,user_id,user_name,created_at,batch_id)
  VALUES (@id,1,'Lip Oil A',1,'Shop','add',1,911,7,'Za','2026-09-24 05:00:00',9999)`).run({ id: id++ }))
// a zero-quantity session and a mixed one
db.prepare(`INSERT INTO stock_session_operations (id,actor_id,request_id,mode,request_json,created_at) VALUES ('op-zero',8,'rz','stock_in','{"items":[]}','2026-09-25 08:00:00')`).run()
const zeroRef = db.prepare(`SELECT rowid AS r FROM stock_session_operations WHERE id='op-zero'`).get().r
db.exec(`INSERT INTO stock_session_members (operation_id,line_id,command_kind,product_id,product_created,branch_id,batch_id,movement_id,quantity,unit_cost_usd) VALUES ('op-zero','z1','create_receive',3,1,1,NULL,NULL,0,4)`)
db.prepare(`INSERT INTO stock_session_operations (id,actor_id,request_id,mode,request_json,created_at) VALUES ('op-mixed',7,'rm','stock_in','{"items":[]}','2026-09-26 08:00:00')`).run()
const mixedRef = db.prepare(`SELECT rowid AS r FROM stock_session_operations WHERE id='op-mixed'`).get().r
const mixedMovement = add({ ref: mixedRef, at: '2026-09-26 08:00:01' })
db.exec(`INSERT INTO stock_session_members (operation_id,line_id,command_kind,product_id,product_created,branch_id,batch_id,movement_id,quantity,unit_cost_usd) VALUES
  ('op-mixed','m1','create_receive',3,1,1,NULL,NULL,0,4), ('op-mixed','m2','receive',1,0,1,1,${mixedMovement},2,9)`)

// the old list statement, exactly
const plain = (rows) => JSON.parse(JSON.stringify(rows))
const oldPage = (page, pageSize) => {
  const { groupedSql, params } = kernel.buildStockInSessionListQuery('')
  return plain(db.prepare(`SELECT grouped.*, COUNT(*) OVER () AS total FROM (${groupedSql}) grouped ORDER BY created_at DESC, session_key DESC LIMIT @limit OFFSET @offset`)
    .bind({ ...params, limit: pageSize, offset: (page - 1) * pageSize }).all())
}
const oldCount = () => db.prepare(`SELECT COUNT(*) AS total FROM (${kernel.buildStockInSessionListQuery('').groupedSql}) grouped`).get().total
// the new list, as GET /stock-in-sessions runs it without a search
const newPage = (page, pageSize) => {
  const keys = db.prepare(kernel.stockInSessionKeyPageSql()).bind({ limit: pageSize, offset: (page - 1) * pageSize }).all()
  if (!keys.length) return []
  const plan = kernel.stockInSessionPageQuery(keys.map((k) => k.session_key))
  assert.ok(plan, 'every key of this fixture reads back')
  const grouped = new Map(db.prepare(plan.groupedSql).bind(plan.params).all().map((r) => [String(r.session_key), r]))
  assert.equal(grouped.size, keys.length, 'one group per key')
  return plain(keys.map((k) => ({ ...grouped.get(k.session_key), total: k.total })))
}

const checks = []
const check = (name, fn) => { try { fn(); checks.push(name); console.log('PASS', name) } catch (error) { console.log('FAIL', name, '\n  ', String(error.message).split('\n').join('\n   ')); process.exitCode = 1 } }

check('the fixture holds the cases that break a wrong key or line set', () => {
  const all = oldPage(1, 1000)
  const keys = all.map((r) => r.session_key)
  assert.ok(all.length > 20)
  assert.ok(keys.some((k) => k.startsWith('legacy:')) && keys.filter((k) => k.startsWith('legacy:')).length >= 3, 'legacy sessions, one split by supplier or user')
  assert.ok(!keys.includes('session:911'), 'the lot-less receipt is hidden by the old join')
  assert.ok(keys.includes('session:900'), 'a reverted session stays listed')
  assert.ok(keys.includes(`session:${zeroRef}`) && keys.includes(`session:${mixedRef}`))
  const tie = all.filter((r) => r.session_key === 'session:5' || r.session_key === 'session:50')
  assert.equal(tie.length, 2); assert.equal(tie[0].created_at, tie[1].created_at)
  assert.ok(all.some((r) => Number(r.reverted_line_count) > 0))
})

for (const pageSize of [1, 3, 5, 7, 50]) {
  check(`every page at size ${pageSize} equals the old statement (rows, columns, order, total), plus one page past the end`, () => {
    const pages = Math.ceil(oldCount() / pageSize)
    for (let page = 1; page <= pages; page += 1) assert.deepEqual(newPage(page, pageSize), oldPage(page, pageSize), `page ${page}`)
    assert.deepEqual(newPage(pages + 1, pageSize), [])
    assert.deepEqual(oldPage(pages + 1, pageSize), [])
  })
}

check('the count past the end is the old count', () => {
  assert.equal(db.prepare(kernel.stockInSessionKeyCountSql()).get().total, oldCount())
})

check('a key that does not read back falls to the whole-history path (null plan)', () => {
  assert.equal(kernel.stockInSessionPageQuery(['legacy::7:1:x']), null)
  assert.equal(kernel.stockInSessionPageQuery([]), null)
})

console.log(`\n${process.exitCode ? 'RED' : 'GREEN'} stock-in sessions page pure: ${checks.length} checks passed`)
