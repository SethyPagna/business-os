'use strict'
// ops/queries/count-by-date-evidence.sql on a world where every figure has a case that counts and one that must not.
//
// Run: node scripts/test-ops-count-by-date-evidence-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { DatabaseSync } = require('node:sqlite')
const { loadAll } = require('./harness/load_migrations.cjs')

async function main() {
  const guard = await import(pathToFileURL(path.resolve(__dirname, '../../ops/scripts/ops-sql-guard.mjs')).href)
  const query = guard.loadQuery('count-by-date-evidence')
  const db = new DatabaseSync(':memory:')
  for (const sql of loadAll({ through: 242 })) db.exec(sql)
  for (const file of ['0259_inventory_check_sessions.sql', '0285_inventory_check_items_latest.sql', '0286_inventory_check_approvals.sql', '0294_inventory_check_lot_lines.sql', '0316_inventory_check_line_decisions.sql', '0318_inventory_check_task_index.sql', '0319_inventory_check_open_task_index.sql', '0332_inventory_check_items_done_indexes.sql', '0335_count_task_number_and_approval.sql']) db.exec(fs.readFileSync(path.join(__dirname, '../migrations', file), 'utf8'))
  db.exec("INSERT OR IGNORE INTO branches(id,name,is_active) VALUES(1,'One',1),(2,'Two',1)")
  let batch = 1000
  const product = (id, branchQuantity) => {
    db.prepare('INSERT INTO products(id,name,stock_quantity) VALUES(?,?,0)').run(id, `Product ${id}`)
    db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,?)').run(id, branchQuantity)
  }
  const dates = (productId, quantities, branchId = 1) => {
    for (const quantity of quantities) {
      batch += 1
      db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,is_active) VALUES(?,?,?,'2026-10-19',1)").run(batch, productId, `batch-${batch}`)
      db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)').run(batch, branchId, quantity)
    }
  }
  product(1, 16); dates(1, [6, 10])
  product(2, 16); dates(2, [6])
  product(3, 101); dates(3, Array(101).fill(1))
  product(4, 2); dates(4, [1, 1, ...Array(49).fill(0)])
  product(5, 30); dates(5, Array(30).fill(1)); dates(5, Array(30).fill(0), 2)
  product(6, 50); dates(6, Array(50).fill(1))

  const now = new Date().toISOString()
  const session = (id, approvalState, lines) => {
    db.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at,approval_state) VALUES(?,1,1,1,'','closed',0,'{\"membership\":\"submission\"}',?,?,?,?)").run(id, now, now, now, approvalState)
    for (const productId of new Set(lines.map(line => line[0]))) db.prepare("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at) VALUES(?,?,1,'{}',0,'{}','issue',0,'differs',1,1,?)").run(id, productId, now)
    lines.forEach(([productId, seen, counted], index) => db.prepare("INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at) VALUES(?,?,1,?,'lot',?,?,'screen',?)").run(id, productId, 1 + index, seen, counted, now))
  }
  session('waiting-part', 'waiting', [[2, 6, 15]])
  session('waiting-whole', 'waiting', [[1, 6, 16], [1, 10, 0]])
  session('approved-part', 'approved', [[3, 1, 1]])

  const set = (productId, details, age = '-1 days') => db.prepare("INSERT INTO audit_logs(user_id,action,entity,entity_id,details,created_at) VALUES(1,'stock_set','product',?,?,datetime('now',?))").run(productId, JSON.stringify(details), age)
  set(1, { setScope: 'lot', reason: 'Inventory check' })
  set(1, { setScope: 'lot', reason: 'ការរាប់ស្តុក' })
  set(2, { setScope: 'lot', reason: 'Inventory check' })
  set(3, { setScope: 'branch', reason: 'Inventory check' })
  set(4, { setScope: 'lot', reason: 'Inventory check approved: counted 1' })
  set(5, { setScope: 'lot', reason: 'Inventory check' }, '-61 days')

  assert.deepEqual({ ...db.prepare(query.sql).get() }, {
    pairs_two_or_more_dates: 5, // 1, 3, 4, 5 and 6 at branch 1
    pairs_over_count_cap: 1,
    pairs_over_50_dates: 2, // 3 (101) and 4 (51, empty ones included); 6 holds exactly 50
    rows_over_list_date_limit: 3, // 3, 4 and 5 (30 here + 30 at the other branch)
    pairs_dates_not_branch: 1,
    waiting_dated_counts_not_branch: 1,
    zero_and_raised_pairs_60d: 1,
    date_sets_from_count_60d: 3,
    date_sets_products_60d: 2,
  })
  console.log('PASS test-ops-count-by-date-evidence-pure')
}
main().catch(error => { console.error(error); process.exit(1) })
