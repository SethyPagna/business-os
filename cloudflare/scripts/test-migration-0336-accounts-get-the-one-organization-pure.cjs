'use strict'
// Pins migration 0336 on the REAL migration chain: an account created before the organisation was seeded (organization_id NULL) sees no count task and no count filed under the organisation, is not counted as an approver,
// and after the migration sees them and is counted. The change happens only with exactly one organisation; the rows filed under NULL move with it; the four immutability triggers come back word for word.
// Both account-creating paths (POST /api/users by an admin, the core-data seed) keep giving an organisation.
//
// Run: node scripts/test-migration-0336-accounts-get-the-one-organization-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { transformSync } = require('esbuild')

const directory = path.join(__dirname, '../migrations')
const migration = '0336_accounts_get_the_one_organization.sql'
const sql = process.env.A0336_MUTANT_SQL ?? fs.readFileSync(path.join(directory, migration), 'utf8')
assert.equal(sql.includes('\r'), false, 'migration SQL is LF-only')
assert.equal(/ANALYZE|WITHOUT ROWID|CREATE TABLE|CREATE INDEX/i.test(sql.split('\n').filter(line => !line.startsWith('--')).join('\n')), false, 'no ANALYZE, no new table, no new index')
const files = fs.readdirSync(directory).filter(file => file.endsWith('.sql') && file < migration).sort()

const cache = new Map()
function load(file) {
  if (cache.has(file)) return cache.get(file).exports
  const module = { exports: {} }
  cache.set(file, module)
  const source = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', source)(id => id.startsWith('.') ? load(path.resolve(path.dirname(file), id.endsWith('.ts') ? id : `${id}.ts`)) : require(id), module, module.exports)
  return module.exports
}
const src = (name) => load(path.join(__dirname, '../src', name))
const { getDb } = src('lib/db.ts')
const sessions = src('lib/inventoryCheckSessions.ts')
const tasks = src('lib/inventoryCheckTasks.ts')

function binding(db) {
  return {
    prepare(statement) {
      return { sql: statement, values: [], bind(...values) { return { ...this, values } },
        async all() { const results = db.prepare(statement).all(...this.values); return { success: true, results, meta: {} } },
        async run() { const result = db.prepare(statement).run(...this.values); return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } } } }
    },
    async batch(statements) { const out = []; for (const statement of statements) out.push(await statement.all()); return out },
  }
}
const d1 = (db) => getDb({ DB: binding(db) })
const tokenOf = (id) => createHash('sha256').update(`token-${id}`).digest('hex')

const ROLE_ADMIN = 900003
const ADMIN_OLD = 900010, ADMIN_NEW = 900011, COUNTER = 900012
function world() {
  const db = new DatabaseSync(':memory:')
  for (const file of files) db.exec(fs.readFileSync(path.join(directory, file), 'utf8'))
  db.exec(`INSERT OR REPLACE INTO roles(id,name,code,permissions) VALUES (900001,'Counter','employee','{"inventory":true,"inventory_checks":true}'),(${ROLE_ADMIN},'Administrator','admin','{}');
    INSERT INTO users(id,username,name,password,role_id,organization_id,organization_group_id) VALUES
      (${ADMIN_OLD},'old-admin','Old Admin','unused',${ROLE_ADMIN},NULL,NULL),
      (${ADMIN_NEW},'new-admin','New Admin','unused',${ROLE_ADMIN},1,1),
      (${COUNTER},'counter','Counter','unused',900001,1,1);
    INSERT OR IGNORE INTO branches(id,name,is_active) VALUES(1,'One',1);`)
  for (const id of [ADMIN_OLD, ADMIN_NEW, COUNTER]) db.prepare("INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(?,?,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)").run(id, tokenOf(id))
  return db
}
const session = (db, id, org, kind, started, extra = {}) => db.prepare(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at,status) VALUES(?,?,1,?,?,?,?,?,?)`)
  .run(id, org, COUNTER, id, JSON.stringify({ membership: kind }), started, started, extra.status || 'open')
const principalOf = (id) => ({ id, tokenHash: tokenOf(id) })
async function whatSees(db, id) {
  const actor = await sessions.currentInventoryCheckActor(d1(db), principalOf(id))
  const list = await sessions.listInventoryCheckSessions(d1(db), principalOf(id), {})
  const board = await tasks.readTaskRows(d1(db), { organization: actor.organization_id, branchId: 1, closedShown: 5 })
  return { counts: list.items.map(item => item.id), tasks: board.rows.map(row => row.id), approver: await sessions.anotherTaskApproverExists(d1(db), { id: ADMIN_NEW, organization_id: 1 }) }
}
const triggers = (db) => Object.fromEntries(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('inventory_check_sessions','inventory_check_approvals') ORDER BY name").all().map(row => [row.name, row.sql]))
const fixtureRows = (db) => { session(db, 'task-1', 1, 'task', '2026-12-01T01:00:00.000Z'); session(db, 'count-1', 1, 'visible_page', '2026-12-01T02:00:00.000Z') }

let passed = 0
async function check(name, run) { await run(); passed++; console.log(`PASS ${name}`) }

;(async () => {
  await check('before: the account with no organisation sees nothing; the account with one sees the task and the count (the fixture is real)', async () => {
    const db = world(); fixtureRows(db)
    assert.deepEqual(await whatSees(db, ADMIN_OLD), { counts: [], tasks: [], approver: false })
    const seen = await whatSees(db, ADMIN_NEW)
    assert.deepEqual([seen.counts, seen.tasks], [['count-1'], ['task-1']])
  })

  await check('after: the same account sees the task and the count, and is counted as an approver', async () => {
    const db = world(); fixtureRows(db)
    db.exec(sql)
    const seen = await whatSees(db, ADMIN_OLD)
    assert.deepEqual(seen, { counts: ['count-1'], tasks: ['task-1'], approver: true })
    assert.deepEqual({ ...db.prepare('SELECT organization_id AS org, organization_group_id AS grp FROM users WHERE id = ?').get(ADMIN_OLD) }, { org: 1, grp: 1 })
  })

  await check('every account is covered: deleted, inactive and a missing group alone; accounts that already hold values keep them', async () => {
    const db = world()
    db.exec(`INSERT INTO users(id,username,name,password,role_id,organization_id,organization_group_id,is_active,deleted_at) VALUES
      (900020,'gone','Gone','unused',900001,NULL,NULL,0,'2026-11-01'),(900021,'off','Off','unused',900001,NULL,NULL,0,NULL),(900022,'nogroup','NoGroup','unused',900001,1,NULL,1,NULL);
      INSERT INTO organization_groups(id,organization_id,name,slug,is_default,is_active) VALUES(50,1,'Other','other',0,1),(51,1,'Retired','retired',1,0);
      UPDATE users SET organization_group_id = 50 WHERE id = ${COUNTER}`)
    db.exec(sql)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE organization_id IS NULL').get().n, 0)
    const group = (id) => db.prepare('SELECT organization_group_id AS g FROM users WHERE id = ?').get(id).g
    assert.equal(group(900020), 1, 'the default active group, not the inactive one and not the newer one')
    assert.equal(group(900021), 1)
    assert.equal(group(900022), 1)
    assert.equal(group(COUNTER), 50, 'a group already set stays')
  })

  await check('two organisations, or none: nothing changes at all', async () => {
    for (const make of [(db) => db.exec("INSERT INTO organizations(name,slug,public_id) VALUES('Second','second','second')"), (db) => { db.exec('PRAGMA foreign_keys = OFF; DELETE FROM organization_groups; DELETE FROM organizations') }]) {
      const db = world(); fixtureRows(db); make(db)
      session(db, 'orphan', null, 'task', '2026-12-02T01:00:00.000Z')
      const before = { users: db.prepare('SELECT * FROM users ORDER BY id').all(), sessions: db.prepare('SELECT * FROM inventory_check_sessions ORDER BY id').all(), triggers: triggers(db) }
      db.exec(sql)
      assert.deepEqual(db.prepare('SELECT * FROM users ORDER BY id').all(), before.users)
      assert.deepEqual(db.prepare('SELECT * FROM inventory_check_sessions ORDER BY id').all(), before.sessions)
      assert.deepEqual(triggers(db), before.triggers)
      assert.equal(db.prepare('SELECT organization_id AS o FROM users WHERE id = ?').get(ADMIN_OLD).o, null)
    }
  })

  await check('rows filed under NULL move to the organisation, tasks take the next free numbers in their old order, the unique number index holds', async () => {
    const db = world(); fixtureRows(db)
    session(db, 'null-a', null, 'task', '2026-12-03T01:00:00.000Z'); session(db, 'null-b', null, 'task', '2026-12-03T02:00:00.000Z'); session(db, 'null-c', null, 'visible_page', '2026-12-03T03:00:00.000Z')
    const numbers = () => Object.fromEntries(db.prepare('SELECT id,task_no AS n FROM inventory_check_sessions ORDER BY id').all().map(row => [row.id, row.n]))
    assert.deepEqual(numbers(), { 'count-1': null, 'null-a': 1, 'null-b': 2, 'null-c': null, 'task-1': 1 }, 'the fixture collides on number 1 across the two organisations')
    db.exec(`INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at) VALUES('null-c',NULL,1,'pending',1,${COUNTER},'2026-12-03T03:00:00.000Z');
      INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at,decided_by,decided_at,decision_request_id) VALUES('count-1',NULL,1,'approved',1,${COUNTER},'2026-12-03T03:00:00.000Z',${ADMIN_NEW},'2026-12-03T04:00:00.000Z','req-decision-1')`)
    db.exec(sql)
    assert.deepEqual(numbers(), { 'count-1': null, 'null-a': 2, 'null-b': 3, 'null-c': null, 'task-1': 1 })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_sessions WHERE organization_id IS NOT 1').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_check_approvals WHERE organization_id IS NOT 1').get().n, 0)
    const seen = await whatSees(db, ADMIN_OLD)
    assert.deepEqual(seen.tasks.sort(), ['null-a', 'null-b', 'task-1'])
  })

  await check('the four immutability triggers are back word for word and still refuse the changes they guard', async () => {
    const db = world(); fixtureRows(db)
    db.exec(`INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at,decided_by,decided_at,decision_request_id) VALUES('count-1',1,1,'approved',1,${COUNTER},'2026-12-03T03:00:00.000Z',${ADMIN_NEW},'2026-12-03T04:00:00.000Z','req-decision-1')`)
    const before = triggers(db)
    assert.equal(Object.keys(before).length >= 4, true)
    db.exec(sql)
    assert.deepEqual(triggers(db), before)
    assert.throws(() => db.exec("UPDATE inventory_check_sessions SET organization_id = 7 WHERE id = 'task-1'"), /inventory_check_baseline_immutable/)
    assert.throws(() => db.exec("UPDATE inventory_check_sessions SET task_no = 9 WHERE id = 'task-1'"), /inventory_check_task_no_immutable/)
    assert.throws(() => db.exec("UPDATE inventory_check_approvals SET organization_id = 7 WHERE session_id = 'count-1'"), /inventory_check_approval_immutable/)
    assert.throws(() => db.exec("UPDATE inventory_check_approvals SET decision_note = 'x' WHERE session_id = 'count-1'"), /inventory_check_approval_immutable/)
  })

  await check('the file is safe to read as D1 wants it: no statement that is only a comment, the PRE check aborts on a missing trigger', async () => {
    assert.equal(sql.trimEnd().endsWith(';'), true, 'no comment after the last statement')
    assert.equal(sql.split(/;[ \t]*\n/).some(part => part.trim() !== '' && part.split('\n').every(line => line.trim() === '' || line.trim().startsWith('--'))), false, 'no statement made only of comments')
    const db = world(); fixtureRows(db)
    db.exec('ALTER TABLE users DROP COLUMN organization_group_id')
    assert.throws(() => db.exec(sql), /accounts_organization_0336_pre/)
    const noTriggers = world(); fixtureRows(noTriggers); noTriggers.exec('DROP TRIGGER inventory_check_approvals_decided')
    noTriggers.exec(sql)
    assert.equal(Object.keys(triggers(noTriggers)).includes('inventory_check_approvals_decided'), true, 'a missing trigger is created, not a reason to stop')
  })


  await check('a stop after ANY statement, then a rerun of the whole file, ends exactly where a clean apply ends (and a second full run changes nothing)', async () => {
    const statements = sql.split(/\n{2,}/).map(block => block.split('\n').filter(line => !line.startsWith('--')).join('\n').trim()).filter(Boolean).flatMap(block => block.startsWith('DROP') ? block.split('\n') : [block])
    assert.ok(statements.length >= 14, `statements: ${statements.length}`)
    const seed = () => {
      const db = world(); fixtureRows(db)
      session(db, 'null-a', null, 'task', '2026-12-03T01:00:00.000Z'); session(db, 'null-b', null, 'task', '2026-12-03T02:00:00.000Z'); session(db, 'null-c', null, 'visible_page', '2026-12-03T03:00:00.000Z')
      db.exec(`INSERT INTO inventory_check_approvals(session_id,organization_id,branch_id,status,lines,submitted_by,submitted_at) VALUES('null-c',NULL,1,'pending',1,${COUNTER},'2026-12-03T03:00:00.000Z');
        INSERT INTO users(id,username,name,password,role_id,organization_id,organization_group_id,is_active,deleted_at) VALUES(900040,'gone','Gone','unused',900001,NULL,NULL,0,'2026-11-01')`)
      return db
    }
    const state = (db) => JSON.stringify({ users: db.prepare('SELECT id,organization_id,organization_group_id FROM users ORDER BY id').all().map(r => ({ ...r })), sessions: db.prepare('SELECT id,organization_id,task_no FROM inventory_check_sessions ORDER BY id').all().map(r => ({ ...r })),
      approvals: db.prepare('SELECT session_id,organization_id FROM inventory_check_approvals ORDER BY session_id').all().map(r => ({ ...r })), triggers: triggers(db) })
    const clean = seed(); clean.exec(sql); const expected = state(clean)
    clean.exec(sql); assert.equal(state(clean), expected, 'a second full run changes nothing')
    for (let stop = 1; stop < statements.length; stop++) {
      const db = seed()
      for (const statement of statements.slice(0, stop)) db.exec(statement)
      db.exec(sql)
      assert.equal(state(db), expected, `stopped after statement ${stop} of ${statements.length}: ${statements[stop - 1].slice(0, 60)}`)
    }
  })

  await check('the read-only census answers in one row of numbers before and after: nothing identifying, every *_null column 0 afterwards', async () => {
    const query = fs.readFileSync(path.join(__dirname, '../../ops/queries/a125-account-organization-census.sql'), 'utf8')
    assert.match(query, /^-- ops:min-rows 1$/m); assert.match(query, /^-- ops:max-rows 1$/m); assert.match(query, /^-- ops:max-rows-read \d+$/m)
    const db = world(); fixtureRows(db)
    db.exec("INSERT INTO users(id,username,name,password,role_id,organization_id,is_active,deleted_at) VALUES(900030,'gone','Gone','unused',900001,NULL,0,'2026-11-01')")
    session(db, 'null-a', null, 'task', '2026-12-03T01:00:00.000Z')
    const read = () => { const rows = db.prepare(query).all(); assert.equal(rows.length, 1); const row = { ...rows[0] }; for (const value of Object.values(row)) assert.equal(typeof value, 'number'); return row }
    const before = read()
    assert.deepEqual([before.users_org_null, before.users_active_org_null, before.admins_active_org_null, before.users_deleted_org_null, before.tasks_org_null, before.migration_acts], [2, 1, 1, 1, 1, 1])
    db.exec(sql)
    const after = read()
    assert.deepEqual([after.users_org_null, after.users_group_null, after.users_active_org_null, after.admins_active_org_null, after.sessions_org_null, after.tasks_org_null, after.approvals_org_null], [0, 0, 0, 0, 0, 0, 0])
    assert.equal(after.users_total, before.users_total)
  })

  console.log(`${passed} groups passed`)
})().catch(error => { console.error(error); process.exit(1) })
