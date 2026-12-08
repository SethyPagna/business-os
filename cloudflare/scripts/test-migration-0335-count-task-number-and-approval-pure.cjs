'use strict'
// Pins migration 0335 (task number + approval columns on inventory_check_sessions) on the REAL migration chain: additive only, the backfill numbers existing tasks by issue time per organisation,
// a new task is numbered by the trigger inside its own insert (two in one batch get two numbers), a set number never changes, and the statements the Worker of today runs still work on the migrated schema.
//
// Run: node scripts/test-migration-0335-count-task-number-and-approval-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0335_count_task_number_and_approval.sql'
const MUTANT = process.env.A0335_MUTANT_SQL
const sql = MUTANT ?? fs.readFileSync(path.join(directory, migration), 'utf8')
assert.equal(sql.includes('\r'), false, 'migration SQL is LF-only')
assert.equal(/WITHOUT ROWID|ANALYZE|\bDROP\b/i.test(sql.split('\n').filter(line => !line.startsWith('--')).join('\n')), false, 'no drop, no ANALYZE, no WITHOUT ROWID')
const files = fs.readdirSync(directory).filter(file => file.endsWith('.sql') && file < migration).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const file of files) db.exec(fs.readFileSync(path.join(directory, file), 'utf8')); return db }
const insert = (db, id, org, membership, started) => db.exec(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('${id}',${org},1,1,'t','{"membership":"${membership}"}','${started}','${started}')`)
const numbers = (db) => Object.fromEntries(db.prepare('SELECT id,task_no FROM inventory_check_sessions ORDER BY id').all().map(row => [row.id, row.task_no]))

let passed = 0
const check = (name, run) => { run(); passed++; console.log(`PASS ${name}`) }

check('the backfill numbers existing tasks by issue time per organisation and leaves other sessions NULL', () => {
  const db = chain()
  insert(db, 'c', 1, 'task', '2026-11-03'); insert(db, 'a', 1, 'task', '2026-11-01'); insert(db, 'b', 1, 'task', '2026-11-02')
  insert(db, 'o', 2, 'task', '2026-11-05'); insert(db, 'p', 1, 'pickup', '2026-11-04'); insert(db, 'n', null, 'task', '2026-11-06')
  const before = db.prepare('SELECT COUNT(*) AS n FROM inventory_check_sessions').get().n
  db.exec(sql)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_sessions').get().n, before, 'no row added or removed')
  assert.deepEqual(numbers(db), { a: 1, b: 2, c: 3, o: 1, p: null, n: 1 })
})

check('two tasks issued in one batch get two numbers, in order, and a null organisation is its own sequence', () => {
  const db = chain(); db.exec(sql)
  db.exec("BEGIN; INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('x',1,1,1,'t','{\"membership\":\"task\"}','2026-12-01','2026-12-01'); INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('y',1,1,1,'t','{\"membership\":\"task\"}','2026-12-01','2026-12-01'); COMMIT")
  insert(db, 'z', 2, 'task', '2026-12-01'); insert(db, 'k', null, 'task', '2026-12-01'); insert(db, 'q', 1, 'submission', '2026-12-01')
  assert.deepEqual(numbers(db), { x: 1, y: 2, z: 1, k: 1, q: null })
})

check('a set number never changes, a number is never taken twice, and the index is unique per organisation', () => {
  const db = chain(); db.exec(sql)
  insert(db, 'x', 1, 'task', '2026-12-01'); insert(db, 'y', 1, 'task', '2026-12-01')
  assert.throws(() => db.exec("UPDATE inventory_check_sessions SET task_no=9 WHERE id='x'"), /inventory_check_task_no_immutable/)
  assert.throws(() => db.exec("UPDATE inventory_check_sessions SET task_no=NULL WHERE id='x'"), /inventory_check_task_no_immutable/)
  db.exec("UPDATE inventory_check_sessions SET task_no=1 WHERE id='x'")
  insert(db, 'w', 2, 'task', '2026-12-01')
  assert.deepEqual(numbers(db), { x: 1, y: 2, w: 1 })
  db.exec('DROP TRIGGER inventory_check_sessions_task_no_fixed')
  assert.throws(() => db.exec("UPDATE inventory_check_sessions SET task_no=1 WHERE id='y'"), /UNIQUE/, 'the unique index alone refuses a repeat')
})

check('the statements of the Worker that runs today still work on the migrated schema', () => {
  const db = chain(); db.exec(sql)
  db.exec("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at) VALUES('t1',1,1,1,'','open',0,'{\"membership\":\"task\",\"products\":1}','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')")
  db.exec("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at) VALUES('p1',1,1,2,'','open',0,'{\"membership\":\"pickup\",\"task\":\"t1\"}','2026-12-01T00:00:01Z','2026-12-01T00:00:01Z')")
  db.exec("INSERT INTO inventory_check_events(session_id,product_id,actor_id,actor_name,action,request_id,request_hash,before_json,after_json,result_json,created_at) VALUES('t1',NULL,1,'a','create','req-00000001','h','null','{}','{}','2026-12-01')")
  db.exec("UPDATE inventory_check_sessions SET status='closed',revision=revision+1,updated_at='2026-12-02',closed_at='2026-12-02' WHERE id IN ('t1','p1') AND status='open'")
  const row = db.prepare("SELECT s.*,pk.id AS pickup_id FROM inventory_check_sessions s LEFT JOIN inventory_check_sessions pk INDEXED BY inventory_check_sessions_kind_task ON pk.organization_id IS s.organization_id AND json_extract(pk.scope_json,'$.membership')='pickup' AND json_extract(pk.scope_json,'$.task')=+s.id WHERE s.id='t1' AND json_extract(s.scope_json,'$.membership')='task'").get()
  assert.equal(row.status, 'closed'); assert.equal(row.task_no, 1); assert.equal(row.pickup_id, 'p1')
  assert.throws(() => db.exec("UPDATE inventory_check_sessions SET title='x' WHERE id='t1'"), /inventory_check_baseline_immutable/, 'the identity guard is untouched')
})

check('the next-number read is one index seek, and the PRE and POST assertions fire', () => {
  const db = chain(); db.exec(sql)
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT COALESCE(MAX(m.task_no),0)+1 FROM inventory_check_sessions m WHERE COALESCE(m.organization_id,0)=COALESCE(?,0) AND m.task_no IS NOT NULL").all(1).map(row => row.detail).join(' | ')
  assert.match(plan, /inventory_check_sessions_task_no/, plan)
  assert.throws(() => db.exec(sql), /count_task_number_0335_pre/, 'applying twice is refused by the PRE assertion')
  const partial = chain(); partial.exec('ALTER TABLE inventory_check_sessions ADD COLUMN task_no INTEGER')
  assert.throws(() => partial.exec(sql), /count_task_number_0335_pre/)
})

console.log(`${passed} checks passed`)

// Mutants: each plausible break of the migration, run through this same file in a child process; every one must make it fail.
if (MUTANT === undefined) {
  const original = fs.readFileSync(path.join(directory, migration), 'utf8')
  const cutBetween = (from, to) => { const start = original.indexOf(from), end = original.indexOf(to, start); assert.ok(start >= 0 && end > start, `the mutant ${from} finds its text`); return original.slice(0, start) + original.slice(end + to.length) }
  const swapped = (from, to) => { const mutated = original.replace(from, to); assert.notEqual(mutated, original, `the mutant ${from} changes the migration`); return mutated }
  const MUTANTS = [
    ['no guard that a set number never changes', cutBetween('CREATE TRIGGER inventory_check_sessions_task_no_fixed', 'END;')],
    ['no trigger that numbers a new task', cutBetween('CREATE TRIGGER inventory_check_sessions_task_no_assign', 'END;')],
    ['no PRE assertion (a second application is not refused)', cutBetween('SELECT CASE WHEN (SELECT COUNT(*) FROM pragma_table_info', "$[count_task_number_0335_pre]') END;")],
    ['the unique index is not unique', swapped('CREATE UNIQUE INDEX', 'CREATE INDEX')],
    ['the backfill numbers newest first', swapped('o.started_at < inventory_check_sessions.started_at', 'o.started_at > inventory_check_sessions.started_at')],
    ['numbers are shared across organisations', swapped('WHERE COALESCE(m.organization_id,0) = COALESCE(NEW.organization_id,0) AND m.task_no IS NOT NULL', 'WHERE m.task_no IS NOT NULL')],
  ]
  for (const [name, mutated] of MUTANTS) {
    const run = require('node:child_process').spawnSync(process.execPath, [__filename], { env: { ...process.env, A0335_MUTANT_SQL: mutated }, encoding: 'utf8' })
    assert.notEqual(run.status, 0, `mutant not caught: ${name}`)
    console.log(`PASS mutant killed: ${name}`)
  }
}
