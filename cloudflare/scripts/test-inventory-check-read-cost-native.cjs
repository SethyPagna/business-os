'use strict'
// Rows read and D1 calls of the counts reads on the read-budget seed (Free, its second branch switched on, 500 closed counts, open counts and open tasks).
// This run measures the sources of 859a60e4e beside the present ones and prints both; it fails on purpose until the ceilings are written in.
//
// Run: node scripts/test-inventory-check-read-cost-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { bootWorld, runShape } = require('./read-budget/world.cjs')

const ROOT = path.join(__dirname, '..')
const FILES = ['src/lib/inventoryCheckSessions.ts', 'src/lib/inventoryCheckApprovals.ts', 'src/lib/inventoryCheckLineInput.ts', 'src/lib/inventoryCheckAccess.ts', 'src/lib/inventoryCheckList.ts',
  'src/lib/inventoryCheckOverlay.ts', 'src/lib/inventoryCheckGrouping.ts', 'src/lib/inventoryCheckSalesFigures.ts', 'src/routes/inventoryChecks.ts']
const patches = () => FILES.map((file) => ({ name: file, file, from: fs.readFileSync(path.join(ROOT, file), 'utf8'), to: execFileSync('git', ['show', `859a60e4e:cloudflare/${file}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }) }))
  .filter((patch) => patch.from !== patch.to)
const HISTORY = 500

async function history(world) {
  const run = (sql, ...values) => world.db.prepare(sql).bind(...values).run()
  await run(`WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<${HISTORY})
    INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at)
    SELECT 'h'||printf('%05d',k),?,1+(k%4=0),901,'Count '||k,'closed',1,'{"membership":"submission"}',strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*2)||' hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*2)||' hours'),
      strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*2)||' hours') FROM n`, world.orgId)
  await run(`WITH RECURSIVE l(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM l WHERE i<2)
    INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,updated_by,updated_at)
    SELECT s.id,1000+((CAST(substr(s.id,2) AS INTEGER)*7+l.i*131)%900),s.branch_id,'{}',5,'{}','done',5,901,s.updated_at FROM inventory_check_sessions s JOIN l WHERE s.id LIKE 'h%'`)
  // 200 closed tasks, so the closed pages and their filters have a history to walk.
  await run(`WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k+1 FROM n WHERE k<200)
    INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at)
    SELECT 't'||printf('%05d',k),?,1+(k%4=0),901,'Task '||k,'closed',1,'{"membership":"task","products":3,"selection":{"kind":"ids"}}',strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*12)||' hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*12)||' hours'),
      strftime('%Y-%m-%dT%H:%M:%fZ','now','-'||(k*12-1)||' hours') FROM n`, world.orgId)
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
const CASES = [
  ['ses1', '/sessions?branchId=1&page=1&pageSize=20'], ['sesAll', '/sessions?page=1&pageSize=20'],
  ['out1', '/sessions?view=outside&branchId=1&page=1&pageSize=20'], ['outAll', '/sessions?view=outside&page=1&pageSize=20'], ['out2', '/sessions?view=outside&branchId=1,2&page=1&pageSize=20'],
  ['tasks1', '/tasks?branchId=1'], ['tasks2', '/tasks?branchId=1,2'],
  ['tasks1from', '/tasks?branchId=1&startDate=2026-12-01'], ['tasks1mine', '/tasks?branchId=1&mine=1'], ['tasks2both', '/tasks?branchId=1,2&startDate=2026-12-01&mine=1'],
  ['list1', '/list?branchId=1&page=1&pageSize=50'], ['listAll', '/list?page=1&pageSize=50'], ['list2br', '/list?branchId=1,2&page=1&pageSize=50'],
  ['stock1', '/list?branchId=1&stockState=low_stock&page=1&pageSize=50'], ['stock2', '/list?branchId=1&stockState=low_stock,out_of_stock&page=1&pageSize=50'],
  ['check1', '/list?branchId=1&checkState=issue&page=1&pageSize=50'], ['check2', '/list?branchId=1&checkState=ok,issue&page=1&pageSize=50'], ['unchecked', '/list?branchId=1&checkState=not_checked&page=1&pageSize=50'],
  ['last1', '/list?branchId=1&groupBy=checked&page=1&pageSize=50'], ['last2br', '/list?branchId=1,2&groupBy=checked&page=1&pageSize=50'],
  ['all2', '/list?branchId=1,2&checkState=ok,issue&stockState=low_stock,out_of_stock&page=1&pageSize=50'],
  ['over1', '/overlay?branchId=1&ids=1001,1002,1003,1031,1032&lots=0'], ['over2', '/overlay?branchId=1,2&ids=1001,1002,1003,1031,1032&lots=0'],
  ['sales1', '/sales-figures?branchId=1&days=30&ids=1001,1002,1003,1004,1005'], ['sales2', '/sales-figures?branchId=1,2&days=30&ids=1001,1002,1003,1004,1005'],
]

;(async () => {
  const measured = new Map(CASES.map(([key]) => [key, []]))
  for (const before of [true, false]) {
    const world = await bootWorld({ tier: 'free', switches: { ic_wired: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ic_simple: 'on' }, patches: before ? patches() : [] })
    try {
      await world.db.prepare("UPDATE branches SET name='Second Store',is_active=1,successor_branch_id=NULL WHERE id=2").run()
      await history(world)
      for (const [key, url] of CASES) {
        const out = await runShape(world, { method: 'GET', url: api + url }, { cold: true })
        measured.get(key).push(out.status === 200 ? `${out.rowsRead}r/${out.calls}c/${out.statements}s` : `!${out.status}`)
      }
    } finally { await world.dispose() }
  }
  const rows = [...measured].map(([key, [before, after]]) => `${key} ${before} > ${after}`)
  for (let at = 0; at < rows.length; at += 3) console.log(rows.slice(at, at + 3).join(' ; '))
  process.exit(1)
})().catch((error) => { console.log(String(error && error.stack || error).split('\n').slice(0, 6).join('\n')); process.exit(1) })
