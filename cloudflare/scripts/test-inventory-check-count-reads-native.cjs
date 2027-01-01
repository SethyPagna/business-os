'use strict'
// Rows read and D1 calls of the counts reads on the read-budget seed (Free, its second branch switched on, 500 closed counts, 200 closed tasks, open counts and open tasks).
// The history is dated back from the last midnight in Cambodia, not from "now": it lies the same way over the day boundaries whenever the test runs.
// Ceilings were measured on 28 Dec 2026. Every request that asks for one value read the same before several choices existed (base 859a60e4e). Release 45 then added
// 4 rows to every sessions, list and overlay request (its schema read now holds the four indexes of migration 0339) and 5 more with the two indexes and three triggers of migration 0340 and 5 more with the five objects of migration 0342, and to a list filtered by stock one settings read
// (1 call, 3 rows). That settings read is gone again: the list takes the low-stock line and its version from one question. The index of migration 0343 is 1 more row in the same schema read.
//
// Run: node scripts/test-inventory-check-count-reads-native.cjs
const { bootWorld, runShape } = require('./read-budget/world.cjs')

const HISTORY = 500

async function history(world) {
  const run = (sql, ...values) => world.db.prepare(sql).bind(...values).run()
  const midnight = new Date(`${world.ctx.today}T00:00:00+07:00`).toISOString()
  await run(`WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<${HISTORY})
    INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at)
    SELECT 'h'||printf('%05d',k),?1,1+(k%4=0),901,'Count '||k,'closed',1,'{"membership":"submission"}',strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*2)||' hours'),strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*2)||' hours'),
      strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*2)||' hours') FROM n`, world.orgId, midnight)
  await run(`WITH RECURSIVE l(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM l WHERE i<2)
    INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,updated_by,updated_at)
    SELECT s.id,1000+((CAST(substr(s.id,2) AS INTEGER)*7+l.i*131)%900),s.branch_id,'{}',5,'{}','done',5,901,s.updated_at FROM inventory_check_sessions s JOIN l WHERE s.id LIKE 'h%'`)
  // 200 closed tasks, so the closed pages and their filters have a history to walk.
  await run(`WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<200)
    INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at)
    SELECT 't'||printf('%05d',k),?1,1+(k%4=0),901,'Task '||k,'closed',1,'{"membership":"task","products":3,"selection":{"kind":"ids"}}',strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*12)||' hours'),strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*12)||' hours'),
      strftime('%Y-%m-%dT%H:%M:%fZ',?2,'-'||(k*12-1)||' hours') FROM n`, world.orgId, midnight)
  await run(`WITH RECURSIVE l(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM l WHERE i<2)
    INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json)
    SELECT s.id,1000+((CAST(substr(s.id,2) AS INTEGER)*7+l.i*131)%900),s.branch_id,'{}',NULL,'{}' FROM inventory_check_sessions s JOIN l WHERE s.id LIKE 't%' AND length(s.id)=6`)
  const send = async (url, body) => { const answer = await world.send('POST', url, body); if (answer.status >= 300) throw new Error(`${url} ${answer.status} ${answer.text.slice(0, 300)}`) }
  for (const [branch, first] of [[1, 1001], [2, 1031]]) {
    const ids = (await world.all(`SELECT id FROM products WHERE is_active=1 AND COALESCE(is_group,0)=0 AND id>=${first} ORDER BY id LIMIT 20`)).map((row) => row.id)
    const stock = new Map((await world.all(`SELECT product_id, quantity FROM branch_stock WHERE branch_id=${branch} AND product_id IN (${ids.join(',')})`)).map((row) => [row.product_id, row.quantity]))
    await send('/api/inventory-checks/submissions', { branchId: branch, requestId: `rows-sub-${branch}`, reasons: 1,
      lines: ids.map((id, at) => ({ productId: id, countedQuantity: (stock.get(id) || 0) + (at % 3 === 0 ? 1 : 0), seenQuantity: stock.get(id) || 0, ...(at % 3 === 0 ? { note: 'Shelf differs' } : {}) })) })
    for (let k = 0; k < 3; k++) await send('/api/inventory-checks/sessions', { branchId: branch, title: `Open ${k}`, productIds: ids.slice(k, k + 3), scope: {}, requestId: `rows-open-${branch}-${k}` })
    for (let k = 0; k < 3; k++) await send('/api/inventory-checks/tasks', { branchId: branch, title: `Task ${k}`, productIds: ids.slice(3 + k * 3, 6 + k * 3), requestId: `rows-task-${branch}-${k}` })
  }
}

const api = '/api/inventory-checks'
// [name, request, rows read, D1 calls, statements]
// 6.0.5183: a page with waiting counts asks once which of them an approved task rests on (no Hand back there): +1 call, and +96 rows (ses1), +175 (sesAll).
const CASES = [
  ['ses1', '/sessions?branchId=1&page=1&pageSize=20', 2264, 11, 12],
  ['sesAll', '/sessions?page=1&pageSize=20', 2401, 11, 12],
  ['out1', '/sessions?view=outside&branchId=1&page=1&pageSize=20', 2978, 11, 13],
  ['outAll', '/sessions?view=outside&page=1&pageSize=20', 3106, 11, 13],
  ['out2', '/sessions?view=outside&branchId=1,2&page=1&pageSize=20', 3112, 11, 13],
  ['tasks1', '/tasks?branchId=1', 163, 7, 7],
  ['tasks2', '/tasks?branchId=1,2', 300, 9, 9],
  ['tasks1from', '/tasks?branchId=1&startDate={since}', 164, 7, 7],
  ['tasks1mine', '/tasks?branchId=1&mine=1', 163, 7, 7],
  ['tasks2both', '/tasks?branchId=1,2&startDate={since}&mine=1', 301, 9, 9],
  ['list1', '/list?branchId=1&page=1&pageSize=50', 59332, 21, 23],
  ['listAll', '/list?page=1&pageSize=50', 40128, 17, 17],
  ['list2br', '/list?branchId=1,2&page=1&pageSize=50', 63135, 20, 25],
  ['stock1', '/list?branchId=1&stockState=low_stock&page=1&pageSize=50', 38496, 21, 23],
  ['stock2', '/list?branchId=1&stockState=low_stock,out_of_stock&page=1&pageSize=50', 56307, 21, 23],
  ['check1', '/list?branchId=1&checkState=issue&page=1&pageSize=50', 28883, 21, 23],
  ['check2', '/list?branchId=1&checkState=ok,issue&page=1&pageSize=50', 36401, 21, 23],
  ['unchecked', '/list?branchId=1&checkState=not_checked&page=1&pageSize=50', 67022, 21, 23],
  ['last1', '/list?branchId=1&groupBy=checked&page=1&pageSize=50', 94261, 22, 24],
  ['last2br', '/list?branchId=1,2&groupBy=checked&page=1&pageSize=50', 107691, 21, 26],
  ['all2', '/list?branchId=1,2&checkState=ok,issue&stockState=low_stock,out_of_stock&page=1&pageSize=50', 48218, 20, 25],
  ['over1', '/overlay?branchId=1&ids=1001,1002,1003,1031,1032&lots=0', 20202, 11, 17],
  ['over2', '/overlay?branchId=1,2&ids=1001,1002,1003,1031,1032&lots=0', 24052, 10, 19],
  ['sales1', '/sales-figures?branchId=1&days=30&ids=1001,1002,1003,1004,1005', 153, 7, 7],
  ['sales2', '/sales-figures?branchId=1,2&days=30&ids=1001,1002,1003,1004,1005', 184, 8, 8],
]
// Cloudflare Free: 50 D1 queries in one request.
const FREE_QUERIES = 50

;(async () => {
  const world = await bootWorld({ tier: 'free', switches: { ic_wired: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ic_simple: 'on' } })
  const over = []
  const since = new Date(Date.parse(world.ctx.today) - 26 * 86400e3).toISOString().slice(0, 10)
  try {
    await world.db.prepare("UPDATE branches SET name='Second Store',is_active=1,successor_branch_id=NULL WHERE id=2").run()
    await history(world)
    for (const [key, url, rows, calls, statements] of CASES) {
      const out = await runShape(world, { method: 'GET', url: api + url.replace('{since}', since) }, { cold: true })
      const line = `${key} ${out.status} ${out.rowsRead}r/${out.calls}c/${out.statements}s (ceiling ${rows}r/${calls}c/${statements}s)`
      console.log(line)
      if (out.status !== 200 || !out.rowsRead || out.rowsRead > rows || out.calls > calls || out.statements > statements || out.statements > FREE_QUERIES) over.push(line)
    }
  } finally { await world.dispose() }
  if (over.length) { console.log(`FAILED:\n${over.join('\n')}`); process.exit(1) }
  console.log('OK')
})().catch((error) => { console.log(String(error && error.stack || error).split('\n').slice(0, 6).join('\n')); process.exit(1) })
