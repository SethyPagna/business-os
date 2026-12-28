// Native D1 enforces a 50-byte LIKE/GLOB pattern limit that better-sqlite3
// does not. Keep this a workerd test: the production defect is invisible in
// the existing SQLite route suites.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')
const { Miniflare } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')
const migrations = path.join(__dirname, '../migrations')
const migrationName = '0156_d1_pattern_limit_guards.sql'
const tables = ['sale_record_events', 'return_mutation_receipts', 'return_create_receipts', 'return_create_guards', 'fee_operation_receipts']

function oldSchema() {
  const db = new Database(':memory:')
  for (const file of fs.readdirSync(migrations).filter(f => f.endsWith('.sql') && f < migrationName).sort()) db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'))
  return db
}

// Split only literal GLOB patterns with fixed-width tokens. Each character
// class or literal consumes exactly one input character, so conjunction of
// substring matches preserves the original language, including UUID version
// and variant positions. No wildcard pattern is rewritten.
function boundedPatterns(sql) {
  return sql.replace(/\b(\w+) GLOB '([^']+)'/g, (original, column, pattern) => {
    if (Buffer.byteLength(pattern) <= 50) return original
    const tokens = pattern.match(/\[[^\]]+\]|./g)
    assert.ok(tokens.every(t => t !== '*' && t !== '?'))
    const groups = []; let group = [], bytes = 0, start = 1
    for (const token of tokens) {
      if (bytes + Buffer.byteLength(token) > 50) {
        groups.push(`substr(${column},${start},${group.length}) GLOB '${group.join('')}'`)
        start += group.length; group = []; bytes = 0
      }
      group.push(token); bytes += Buffer.byteLength(token)
    }
    groups.push(`substr(${column},${start},${group.length}) GLOB '${group.join('')}'`)
    return `(${groups.join('\n      AND ')})`
  })
}

function migrationText() {
  const db = oldSchema()
  const objects = db.prepare("SELECT name,tbl_name,type,sql FROM sqlite_master WHERE sql IS NOT NULL").all()
  const affected = objects.filter(o => /\b(?:LIKE|GLOB)\s+'[^']{51,}'/i.test(o.sql))
  assert.deepEqual(affected.map(o => o.name).sort(), [...tables].sort(), 'audit every active table/trigger/index, not historical migration text')
  let sql = `-- 0156: retain exact UUID/timestamp validation within native D1's 50-byte\n-- LIKE/GLOB pattern limit. The old 251-byte UUID CHECK aborts sale events,\n-- rolling back settlement/status transactions. Historical migrations remain immutable.\n--\n-- Run through D1 migrations apply (one atomic transaction including the ledger).\n-- No foreign key points INTO these five tables. Their outward references,\n-- all rows/IDs, indexes, CHECKs and immutable triggers are preserved.\n-- PRE/POST: compare each table's complete rows and sales/returns/fees/stock\n-- counters. The EXCEPT assertions below compare every copied column in both\n-- directions before dropping any original table. A failure rolls everything back.\n-- Recovery: retain this corrected schema when rolling application code back;\n-- never delete replay receipts. Use the pre-migration D1 bookmark only under\n-- coordinated maintenance if transaction/ledger postflight is inconsistent.\n\nCREATE TABLE _pattern_guard_0156(value INTEGER NOT NULL CHECK(value=1));\n`
  for (const name of tables) {
    const definition = objects.find(o => o.type === 'table' && o.name === name).sql
    sql += '\n' + boundedPatterns(definition).replace(`CREATE TABLE ${name}`, `CREATE TABLE ${name}_0156`) + ';\n'
    sql += `INSERT INTO ${name}_0156 SELECT * FROM ${name};\n`
    sql += `INSERT INTO _pattern_guard_0156 SELECT CASE WHEN\n  NOT EXISTS(SELECT * FROM ${name} EXCEPT SELECT * FROM ${name}_0156)\n  AND NOT EXISTS(SELECT * FROM ${name}_0156 EXCEPT SELECT * FROM ${name})\n  THEN 1 ELSE 0 END;\n`
    for (const obj of objects.filter(o => o.tbl_name === name && o.type === 'trigger')) sql += `DROP TRIGGER ${obj.name};\n`
    sql += `DROP TABLE ${name};\nALTER TABLE ${name}_0156 RENAME TO ${name};\n`
    for (const obj of objects.filter(o => o.tbl_name === name && o.type !== 'table')) sql += obj.sql + ';\n'
  }
  sql += '\nDROP TABLE _pattern_guard_0156;\n'
  db.close()
  return sql
}

if (process.argv.includes('--print-migration-patch')) {
  console.log('*** Begin Patch\n*** Add File: ' + path.join(migrations, migrationName).replaceAll('\\', '/') + '\n' + migrationText().split('\n').map(l => '+' + l).join('\n') + '\n*** End Patch')
} else if (require.main === module) {
  const run = process.argv.includes('--routes-only')
    ? verifyRealSettlementRoute(fs.readFileSync(path.join(migrations,migrationName),'utf8'))
    : process.argv.includes('--schema-only') ? verifyWholeChainWithinPatternLimit().then(verifyPortalMembersMigrationOnWorkerd) : main()
  run.catch(e => { console.error(e); process.exitCode = 1 })
}

async function main() {
  const migration = fs.readFileSync(path.join(migrations, migrationName), 'utf8')
  assert.equal(migration.trimEnd(), migrationText().trimEnd())
  assert.ok(!migration.includes('\r'), 'trigger SQL must be LF-only')
  const original = oldSchema()
  const objects = original.prepare("SELECT name,tbl_name,type,sql FROM sqlite_master WHERE sql IS NOT NULL").all()
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['DB'] })
  try {
    const db = await mf.getD1Database('DB')
    await db.batch([
      db.prepare('CREATE TABLE sales(id INTEGER PRIMARY KEY,sale_status TEXT)'),
      db.prepare('CREATE TABLE returns(id INTEGER PRIMARY KEY)'),
      db.prepare('CREATE TABLE system_flags(key TEXT PRIMARY KEY,value TEXT)'),
      ...objects.filter(o => tables.includes(o.tbl_name)).sort((a,b) => (a.type === 'table' ? 0 : 1) - (b.type === 'table' ? 0 : 1)).map(o => db.prepare(o.sql)),
      db.prepare("INSERT INTO sales VALUES(17000,'awaiting_payment')"),
      db.prepare('INSERT INTO returns VALUES(1)'),
    ])
    const uuid = '12345678-1234-4234-8234-123456789abc'
    const event = () => db.prepare("INSERT INTO sale_record_events(id,sale_id,source_kind,source_id,generation,kind,via,occurred_at,changes_json) VALUES(?,17000,'sale_settlement','test',0,'payment_settled','apply','2026-09-11T10:00:00.000Z','[{}]')").bind(uuid)
    await assert.rejects(db.batch([db.prepare("UPDATE sales SET sale_status='completed' WHERE id=17000"),event()]), /LIKE or GLOB pattern too complex/)
    assert.equal((await db.prepare('SELECT sale_status FROM sales').first()).sale_status, 'awaiting_payment')
    console.log('PASS original native D1 event CHECK aborts settlement and atomically rolls back sale status')
    // This fixture-only pragma lets old, valid historical rows be present in
    // the broken schema; the migration itself NEVER disables any CHECK.
    await db.batch([db.prepare('PRAGMA ignore_check_constraints=ON'), event(),
      db.prepare("INSERT INTO return_mutation_receipts VALUES(?,1,1,17000,'edit','request',?, '{}','{\"id\":1,\"updated_at\":\"stamp\"}','stamp')").bind(uuid,'a'.repeat(64)),
      db.prepare("INSERT INTO return_create_receipts VALUES(?,1,1,17000,'request',?, '{\"sale_id\":17000}','{\"id\":1,\"returnNumber\":\"R1\",\"replacementSaleId\":null,\"replacementReceiptNumber\":null}','2026-09-11T10:00:00.000Z')").bind(uuid,'a'.repeat(64)),
      db.prepare("INSERT INTO return_create_guards VALUES(?,'precondition',1)").bind(uuid),
      db.prepare("INSERT INTO fee_operation_receipts VALUES(?,1,1,'request-1',?,'{}','{\"fee\":{\"id\":1}}','2026-09-11T10:00:00.000Z')").bind(uuid,'a'.repeat(64)),
      db.prepare('PRAGMA ignore_check_constraints=OFF'),
    ])
    const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async t => [t,(await db.prepare(`SELECT * FROM ${t}`).all()).results])))
    const before = await snapshot()
    const statements = split(migration).map(sql => db.prepare(sql))
    // Inject a final failure to prove DDL, copies, triggers and rows roll back.
    await assert.rejects(db.batch([...statements,db.prepare('SELECT * FROM absent_postcondition_0156')]), /no such table/)
    assert.deepEqual(await snapshot(), before)
    assert.match((await db.prepare("SELECT sql FROM sqlite_master WHERE name='sale_record_events'").first()).sql, /id GLOB/)
    await db.batch(statements)
    assert.deepEqual(await snapshot(), before)
    const currentObjects = (await db.prepare("SELECT name,tbl_name,type,sql FROM sqlite_master WHERE sql IS NOT NULL").all()).results
    for (const obj of objects.filter(o => tables.includes(o.tbl_name) && o.type !== 'table')) assert.equal(currentObjects.find(o => o.name === obj.name)?.sql.replace(/\s+/g,' '), obj.sql.replace(/\s+/g,' '))
    assert.ok(currentObjects.every(o => !/\b(?:LIKE|GLOB)\s+'[^']{51,}'/i.test(o.sql)))
    for (const t of tables.filter(t => t !== 'return_create_guards')) {
      await assert.rejects(db.prepare(`UPDATE ${t} SET id=id`).run(), /immutable/)
      await assert.rejects(db.prepare(`DELETE FROM ${t}`).run(), /immutable/)
    }
    console.log('PASS populated migration preserves every column, index and trigger; failure restores original schema/data')
    await db.batch([db.prepare("UPDATE sales SET sale_status='completed' WHERE id=17000"), db.prepare("INSERT INTO sale_record_events SELECT '22345678-1234-4234-8234-123456789abc',sale_id,source_kind,'after',generation,kind,via,subject,actor_id,actor_username,occurred_at,changes_json,request_digest,response_json FROM sale_record_events WHERE id=?").bind(uuid)])
    assert.equal((await db.prepare('SELECT sale_status FROM sales').first()).sale_status,'completed')
    for (const invalid of [uuid.toUpperCase(),uuid.replace('-4','-3'),uuid.replace('-8','-7'),uuid.slice(1),uuid.replace('a','g')]) {
      await assert.rejects(db.prepare("INSERT INTO return_create_guards VALUES(?,'postcondition',1)").bind(invalid).run(),/CHECK constraint/)
    }
    for (const stamp of ['2026-09-11T10:00:00X000Z','2026-09-11 10:00:00.000Z','2026-09-11T1A:00:00.000Z']) {
      await assert.rejects(db.prepare("INSERT INTO fee_operation_receipts VALUES('32345678-1234-4234-8234-123456789abc',1,2,'request-2',?,'{}','{\"fee\":{\"id\":2}}',?)").bind('a'.repeat(64),stamp).run(),/CHECK constraint/)
    }
    console.log('PASS corrected event commits status; invalid UUID version/variant/hex/case/length and timestamp shapes reject')
  } finally { original.close(); await mf.dispose() }
  await verifyRealSettlementRoute(migration)
  await verifyWranglerMigration(migration)
  await verifyWholeChainWithinPatternLimit()
  await verifyPortalMembersMigrationOnWorkerd()
}

// 0321 (G38) and every migration after 0156: no ACTIVE schema object may carry a LIKE/GLOB literal over 50 bytes.
// A single long member_code GLOB is accepted by SQLite and refused by native D1 on every INSERT/UPDATE, which would
// fail every sign-up, sign-in and /auth/me. The control runs that shape and the shipped CHECK on workerd side by side.
async function verifyWholeChainWithinPatternLimit() {
  const db = new Database(':memory:')
  const files = fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()
  assert.ok(files.includes('0321_portal_members_separation.sql'), '0321 is in the chain')
  assert.ok(files.includes('0342_portal_telegram_signin.sql'), '0342 is in the chain and its checks stay inside the 50-byte pattern limit')
  for (const file of files) db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'))
  const objects = db.prepare('SELECT name,tbl_name,type,sql FROM sqlite_master WHERE sql IS NOT NULL').all()
  db.close()
  const tooLong = objects.filter(o => /\b(?:LIKE|GLOB)\s+'[^']{51,}'/i.test(o.sql)).map(o => o.name)
  assert.deepEqual(tooLong, [], 'every active table/index/trigger pattern must fit native D1 (50 bytes)')
  const shipped = objects.find(o => o.name === 'portal_accounts').sql
  const C = '[0-9A-HJKMNP-TV-Z]'
  const longShape = `CREATE TABLE portal_accounts_long_shape (member_code TEXT CHECK (member_code IS NULL OR member_code GLOB 'W-${C.repeat(4)}-${C.repeat(4)}'))`
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['DB'] })
  try {
    const d1 = await mf.getD1Database('DB')
    await d1.batch([d1.prepare(shipped), d1.prepare(longShape)])
    await assert.rejects(d1.prepare("INSERT INTO portal_accounts_long_shape VALUES ('W-7KQ4-M9XD')").run(), /LIKE or GLOB pattern too complex/)
    await d1.prepare("INSERT INTO portal_accounts (name, member_code) VALUES ('ok', 'W-7KQ4-M9XD')").run()
    await d1.prepare("UPDATE portal_accounts SET member_code = 'W-0000-0000' WHERE name = 'ok'").run()
    for (const bad of ['W-7KQ4-M9XI', 'w-7kq4-m9xd', 'W-7KQ4M9XD', 'W-7KQ4-M9XDD']) {
      await assert.rejects(d1.prepare("INSERT INTO portal_accounts (name, member_code) VALUES ('bad', ?)").bind(bad).run(), /CHECK constraint/, bad)
    }
  } finally { await mf.dispose() }
  console.log('PASS whole chain (incl. 0321) keeps every active LIKE/GLOB within 50 bytes; on workerd the single long member_code GLOB aborts and the shipped CHECK commits')
}

// 0321 (G38) and ops/queries/g38-s1-premigration.sql on workerd's own D1 binding, not node:sqlite: the whole chain up to 0320 is applied
// through the binding the way scripts/harness/real_worker_world.cjs does, three synthetic accounts are seeded (a removed id above MAX(id)
// leaves sqlite_sequence above it), the pre-migration query runs through the same binding, then 0321 is applied twice on two databases:
// as one db.batch (what a D1 migration run does) and one statement at a time (the worst case, remote D1 treating each statement alone).
// Both must end identical, keep the AUTOINCREMENT mark read from sqlite_sequence, and the ops query must still be accepted afterwards.
async function verifyPortalMembersMigrationOnWorkerd() {
  const names = fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()
  const target = '0321_portal_members_separation.sql'
  assert.ok(names.includes(target))
  const statementsOf = file => split(fs.readFileSync(path.join(migrations, file), 'utf8')).filter(s => s.trim())
  const applyInChunks = async (db, files) => {
    const all = files.flatMap(file => statementsOf(file).map(statement => ({ file, statement })))
    for (let i = 0; i < all.length; i += 100) {
      const chunk = all.slice(i, i + 100)
      try { await db.batch(chunk.map(x => db.prepare(x.statement))) } catch (error) { error.message = `${chunk[0].file}+: ${error.message}`; throw error }
    }
  }
  const opsSql = fs.readFileSync(path.join(__dirname, '../../ops/queries/g38-s1-premigration.sql'), 'utf8')
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['ONE_BATCH', 'EACH_STATEMENT'] })
  try {
    const signatures = {}
    for (const binding of ['ONE_BATCH', 'EACH_STATEMENT']) {
      const db = await mf.getD1Database(binding)
      await applyInChunks(db, names.filter(f => f < target))
      await db.batch([
        db.prepare("INSERT INTO portal_accounts (id, membership_id, name, phone, password_hash, consent_version, consent_at, consent_locale, age_confirmed_at) VALUES (1, 'LC-00001', 'Synthetic One', '012000001', 'x', 'portal-legal-2026-10-20', '2026-10-21 08:00:00', 'en', '2026-10-21 08:00:00')"),
        db.prepare("INSERT INTO portal_accounts (id, membership_id, name, phone, password_hash) VALUES (2, 'LC-00002', 'Synthetic Two', '012000002', 'x')"),
        db.prepare("INSERT INTO portal_accounts (id, membership_id, name, phone, password_hash, age_confirmed_at) VALUES (5, 'LC-00005', 'Synthetic Five', '012000005', 'x', '2026-10-22 08:00:00')"),
        db.prepare("INSERT INTO portal_accounts (id, membership_id, name, phone, password_hash) VALUES (6, 'LC-00006', 'Removed', '012000006', 'x')"),
        db.prepare('DELETE FROM portal_accounts WHERE id = 6'),
      ])
      assert.equal((await db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'portal_accounts'").first()).seq, 6, `${binding}: sqlite_sequence is readable through the binding and sits above MAX(id)`)
      const pre = await db.prepare(opsSql).first()
      assert.deepEqual({ ...pre }, { age_column_missing: 0, duplicate_contact_links: 0, g38_columns_present: 0, account_rows: 3, max_id: 5, sequence_above_max_id: 1, age_confirmed_rows: 2 }, `${binding}: pre-migration query`)

      const statements = statementsOf(target)
      if (binding === 'ONE_BATCH') await db.batch(statements.map(s => db.prepare(s)))
      else for (const statement of statements) await db.prepare(statement).run()
      await applyInChunks(db, names.filter(f => f > target))

      const post = await db.prepare(opsSql).first()
      assert.deepEqual({ ...post }, { age_column_missing: 0, duplicate_contact_links: 0, g38_columns_present: 3, account_rows: 3, max_id: 5, sequence_above_max_id: 1, age_confirmed_rows: 2 }, `${binding}: the ops query is accepted after the migration too, and the mark is unchanged`)
      assert.equal((await db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'portal_accounts'").first()).seq, 6, `${binding}: mark kept`)
      assert.equal((await db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('portal_accounts_0321_new','portal_accounts_0321_old','portal_members_guard_0321')").first()).n, 0)
      assert.equal((await db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('idx_portal_accounts_phone','idx_portal_accounts_membership','idx_portal_accounts_member_code','idx_portal_accounts_contact','idx_portal_accounts_status_seen')").first()).n, 5)
      assert.doesNotMatch((await db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_portal_accounts_membership'").first()).sql, /WHERE/i)
      assert.equal((await db.prepare("INSERT INTO portal_accounts (name) VALUES ('After')").run()).meta.last_row_id, 7, `${binding}: a removed id is not reissued`)
      assert.equal((await db.prepare('SELECT COUNT(*) n FROM portal_accounts WHERE age_confirmed_at IS NOT NULL').first()).n, 2)
      signatures[binding] = JSON.stringify({
        rows: (await db.prepare('SELECT id, membership_id, name, phone, password_hash, contact_id, consent_version, consent_at, age_confirmed_at, member_code, status, link_version, created_contact_id, closed_at FROM portal_accounts WHERE id <= 5 ORDER BY id').all()).results,
        objects: (await db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'portal_accounts' ORDER BY name").all()).results,
      })
    }
    assert.equal(signatures.ONE_BATCH, signatures.EACH_STATEMENT, 'one batch and one statement at a time end identical')
  } finally { await mf.dispose() }
  const empty = new Miniflare({ modules: true, script: '', d1Databases: ['EMPTY_ONE_BATCH', 'EMPTY_EACH_STATEMENT'] })
  try {
    const emptySignatures = {}
    for (const binding of ['EMPTY_ONE_BATCH', 'EMPTY_EACH_STATEMENT']) {
      const db = await empty.getD1Database(binding)
      await applyInChunks(db, names.filter(f => f < target))
      const pre = await db.prepare(opsSql).first()
      assert.deepEqual({ ...pre }, { age_column_missing: 0, duplicate_contact_links: 0, g38_columns_present: 0, account_rows: 0, max_id: 0, sequence_above_max_id: 0, age_confirmed_rows: 0 }, `${binding}: pre-migration query on an empty table`)
      const statements = statementsOf(target)
      if (binding === 'EMPTY_ONE_BATCH') await db.batch(statements.map(s => db.prepare(s)))
      else for (const statement of statements) await db.prepare(statement).run()
      await applyInChunks(db, names.filter(f => f > target))
      const post = await db.prepare(opsSql).first()
      assert.deepEqual({ ...post }, { age_column_missing: 0, duplicate_contact_links: 0, g38_columns_present: 3, account_rows: 0, max_id: 0, sequence_above_max_id: 0, age_confirmed_rows: 0 }, `${binding}: the ops query is accepted after the migration on an empty table`)
      assert.equal((await db.prepare("SELECT COUNT(*) n FROM sqlite_sequence WHERE name LIKE 'portal_accounts%' AND seq > 0").first()).n, 0, `${binding}: an empty table leaves no used sequence`)
      assert.equal((await db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('portal_accounts_0321_new','portal_members_guard_0321')").first()).n, 0)
      assert.equal((await db.prepare("INSERT INTO portal_accounts (name) VALUES ('First')").run()).meta.last_row_id, 1, `${binding}: the first account is id 1`)
      emptySignatures[binding] = JSON.stringify((await db.prepare("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'portal_accounts' ORDER BY name").all()).results)
    }
    assert.equal(emptySignatures.EMPTY_ONE_BATCH, emptySignatures.EMPTY_EACH_STATEMENT, 'empty table: one batch and one statement at a time end identical')
  } finally { await empty.dispose() }
  console.log('PASS 0321 and the pre-migration ops query run on workerd D1 (whole chain through the binding): sqlite_sequence is accepted, on a table with rows and on an empty table one batch and statement-by-statement end identical')
}

async function verifyWranglerMigration(migration) {
  const os = require('node:os')
  const { spawnSync } = require('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bos-pattern-migration-'))
  const persist = path.join(dir,'persist')
  const config = path.join(dir,'wrangler.json')
  const migrationFile = path.join(dir,'migrations',migrationName)
  const id = '00000000-0000-0000-0000-000000000156'
  fs.mkdirSync(path.dirname(migrationFile))
  fs.writeFileSync(config,JSON.stringify({name:'pattern-migration-test',compatibility_date:'2026-09-01',d1_databases:[{binding:'DB',database_name:'pattern-migration-test',database_id:id}]}))
  const wrangler = path.join(path.dirname(require.resolve('wrangler/package.json')),'bin/wrangler.js')
  const env = {...process.env,WRANGLER_SEND_METRICS:'false',CI:'true'}
  for (const key of Object.keys(env)) if (/^(CLOUDFLARE_|CF_)/.test(key)) delete env[key]
  const apply = () => {
    const result = spawnSync(process.execPath,[wrangler,'d1','migrations','apply','pattern-migration-test','--local','--config',config,'--persist-to',persist],{cwd:dir,env,encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024})
    if (result.error) throw result.error
    return {status:result.status,output:result.stdout+result.stderr}
  }
  const local = () => new Miniflare({modules:true,script:'',d1Databases:{DB:id},d1Persist:path.join(persist,'v3/d1')})
  const original = oldSchema()
  const objects = original.prepare("SELECT type,sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name IN ('sale_record_events','return_mutation_receipts','return_create_receipts','return_create_guards','fee_operation_receipts') ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END").all()
  let mf = local()
  let before
  const snapshot = async db => Object.fromEntries(await Promise.all(tables.map(async t=>[t,(await db.prepare(`SELECT * FROM ${t}`).all()).results])))
  try {
    const db = await mf.getD1Database('DB')
    await db.batch([db.prepare('CREATE TABLE sales(id INTEGER PRIMARY KEY)'),db.prepare('CREATE TABLE returns(id INTEGER PRIMARY KEY)'),db.prepare('CREATE TABLE system_flags(key TEXT,value TEXT)'),...objects.map(o=>db.prepare(o.sql)),db.prepare('CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE,applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)'),db.prepare('INSERT INTO sales VALUES(17000)'),db.prepare('INSERT INTO returns VALUES(1)')])
    const uuid = '12345678-1234-4234-8234-123456789abc'
    await db.batch([db.prepare('PRAGMA ignore_check_constraints=ON'),
      db.prepare("INSERT INTO sale_record_events(id,sale_id,source_kind,source_id,generation,kind,via,occurred_at,changes_json) VALUES(?,17000,'sale_settlement','test',0,'payment_settled','apply','2026-09-11T10:00:00.000Z','[{}]')").bind(uuid),
      db.prepare("INSERT INTO return_mutation_receipts VALUES(?,1,1,17000,'edit','request',?,'{}','{\"id\":1,\"updated_at\":\"stamp\"}','stamp')").bind(uuid,'a'.repeat(64)),
      db.prepare("INSERT INTO return_create_receipts VALUES(?,1,1,17000,'request',?,'{\"sale_id\":17000}','{\"id\":1,\"returnNumber\":\"R1\",\"replacementSaleId\":null,\"replacementReceiptNumber\":null}','2026-09-11T10:00:00.000Z')").bind(uuid,'a'.repeat(64)),
      db.prepare("INSERT INTO return_create_guards VALUES(?,'precondition',1)").bind(uuid),
      db.prepare("INSERT INTO fee_operation_receipts VALUES(?,1,1,'request-1',?,'{}','{\"fee\":{\"id\":1}}','2026-09-11T10:00:00.000Z')").bind(uuid,'a'.repeat(64)),db.prepare('PRAGMA ignore_check_constraints=OFF')])
    before = await snapshot(db)
  } finally { await mf.dispose();original.close() }
  // Only the wrapper's final ledger INSERT fails, after all migration SQL.
  fs.writeFileSync(migrationFile,migration+`\nINSERT INTO d1_migrations(name) VALUES('${migrationName}');\n`)
  const failed = apply()
  assert.notEqual(failed.status,0,failed.output)
  assert.match(failed.output,/UNIQUE constraint failed.*d1_migrations.name/s)
  mf = local()
  try {
    const db = await mf.getD1Database('DB')
    assert.deepEqual(await snapshot(db),before)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM d1_migrations').first()).n,0)
    assert.match((await db.prepare("SELECT sql FROM sqlite_master WHERE name='sale_record_events'").first()).sql,/id GLOB/)
  } finally { await mf.dispose() }
  fs.writeFileSync(migrationFile,migration)
  const success = apply()
  assert.equal(success.status,0,success.output)
  mf = local()
  try {
    const db = await mf.getD1Database('DB')
    assert.deepEqual(await snapshot(db),before)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM d1_migrations WHERE name=?').bind(migrationName).first()).n,1)
    assert.doesNotMatch((await db.prepare("SELECT sql FROM sqlite_master WHERE name='sale_record_events'").first()).sql,/id GLOB/)
    assert.equal((await db.prepare('PRAGMA foreign_key_check').all()).results.length,0)
  } finally { await mf.dispose() }
  console.log('PASS actual Wrangler local migration preserves all five populated tables; last-ledger conflict rolls back schema/data/ledger, exact migration applies once')
}

async function verifyRealSettlementRoute(migration) {
  // Reuse only the existing real-Hono route loader and seed, replacing its
  // instantaneous SQLite D1 adapter with native workerd for every DB call.
  const source = fs.readFileSync(path.join(__dirname, 'test-payment-fx-pure.cjs'), 'utf8').split('async function run() {')[0]
    .replace('if (actual.has(path.posix.basename(name))) return load(target)', 'return load(target)')
    .replace('sendTelegramEvent: async () => {}', 'sendTelegramEvent: async () => {}, sendReturnTelegramEvent: async () => {}')
  const { sales, fixture, seed, request, load, settlementAction } = new Function('require','__dirname', source + '\nreturn { sales, fixture, seed, request, load, settlementAction };')(require,__dirname)
  const fees = load('routes/fees.ts').default
  const returns = load('routes/returns.ts').default
  const f = fixture()
  seed(f)
  assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
  // This isolated route fixture starts with no expenses so one request has an exact cardinality
  // (a chain built before 22 Oct 2026 also imported 4,240 old-system expenses in 0064).
  f.sql.exec('DELETE FROM fees')
  f.sql.exec("INSERT INTO users(id,username,name,password) VALUES(1,'admin','Admin','test')")
  const original = oldSchema()
  // The fee writers stamp fees.branch_name (0236, applied after this historical schema), so the route fixture carries it.
  if (!original.prepare("PRAGMA table_info(fees)").all().some(column => column.name === 'branch_name')) original.exec('ALTER TABLE fees ADD COLUMN branch_name TEXT')
  original.exec('ALTER TABLE products ADD COLUMN cost_review_key TEXT DEFAULT NULL')
  const required = new Set([...tables,'sales','sale_items','users','returns','return_items','settings','sale_item_batch_allocations','sale_write_revisions','sale_mutation_receipts','sale_mutation_guards','sale_bulk_guards','action_history','audit_logs','system_flags','products','branches','branch_stock','inventory_movements','fees','delivery_contacts','return_write_revisions','return_bulk_guards','return_item_batch_allocations','return_replacement_items','damaged_stock_lots','product_batches','branch_batch_stock','transfer_operation_receipts'])
  required.add('customers')
  required.add('pending_actions')
  required.add('shift_sessions') // R40: the settlement route reads today's shift before it takes cash
  // Preserve all transitive foreign-key targets instead of turning FK checks off.
  for (const name of required) for (const fk of original.prepare(`PRAGMA foreign_key_list(${name})`).all()) required.add(fk.table)
  const objects = original.prepare("SELECT name,tbl_name,type,sql FROM sqlite_master WHERE sql IS NOT NULL").all().filter(o => required.has(o.tbl_name))
  const mf = new Miniflare({ modules: true, script: '', d1Databases: ['DB'] })
  try {
    const db = await mf.getD1Database('DB')
    await db.batch(objects.filter(o => o.type === 'table').map(o => db.prepare(o.sql)))
    // The return edit reads the held lot's own cost (0162 added it after this historical schema).
    if (required.has('damaged_stock_lots') && !original.prepare('PRAGMA table_info(damaged_stock_lots)').all().some(column => column.name === 'unit_cost_usd')) await db.prepare('ALTER TABLE damaged_stock_lots ADD COLUMN unit_cost_usd REAL').run()
    // Current settlement queries and seed rows include the additive money
    // contract. Apply its exact migration while retaining the old pattern
    // CHECKs so the before/after 0156 regression remains meaningful. The
    // seeded users row likewise carries 0202's must_change_password column.
    for (const file of ['0158_sale_return_money_precision.sql', '0159_sale_item_pricing_snapshot.sql', '0160_customer_return_refund_snapshot.sql', '0202_users_must_change_password.sql', '0223_branch_lifecycle_identity.sql', '0260_return_refund_tender.sql', '0263_sale_return_tags.sql', '0271_sale_payment_events.sql']) {
      await db.batch(split(fs.readFileSync(path.join(migrations, file), 'utf8')).map(sql => db.prepare(sql)))
    }
    const inserts = []
    for (const name of required) for (const row of f.sql.prepare(`SELECT * FROM ${name}`).all()) {
      const columns = Object.keys(row)
      inserts.push(db.prepare(`INSERT INTO ${name}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).bind(...Object.values(row)))
    }
    await db.batch([db.prepare('PRAGMA defer_foreign_keys=ON'),...inserts])
    // Product search/activation triggers belong to other surfaces and reference
    // their own tables; this route never writes products. Keep every trigger
    // on settlement-mutated tables, including the real revision guards.
    await db.batch(objects.filter(o => o.type === 'index' || (o.type === 'trigger' && ([...tables,'sales','sale_items','returns','return_items','return_item_batch_allocations'].includes(o.tbl_name) || o.name==='transfer_receipts_require_provenance_insert'))).map(o => db.prepare(o.sql)))
    const context = { waitUntil() {}, passThroughOnException() {} }
    const call = async body => {
      const response = await sales.request('/1/status',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body)},{DB:db},context)
      return {status:response.status,body:await response.json()}
    }
    // The real route sees the exact same old CHECK failure as production.
    // Hono's generic 500 body is text, so inspect this raw response directly.
    const broken = await sales.request('/1/status',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(request('native-before'))},{DB:db},context)
    assert.equal(broken.status,500)
    assert.equal((await db.prepare('SELECT sale_status FROM sales WHERE id=1').first()).sale_status,'awaiting_payment')
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM sale_mutation_receipts').first()).n,0)
    await db.batch(split(migration).map(sql=>db.prepare(sql)))
    const body = request('native-after')
    const applied = await call(body)
    assert.equal(applied.status,200,JSON.stringify(applied))
    assert.equal(applied.body.sale_status,'completed')
    assert.equal(applied.body.payment_method,'Legacy Cash + ABA Bank')
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM sale_record_events').first()).n,1)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM sale_mutation_receipts').first()).n,1)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM inventory_movements').first()).n,0)
    const replay = await call(body)
    assert.equal(replay.status,200)
    assert.equal(replay.body.operationId,applied.body.operationId)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM sale_record_events').first()).n,1)
    console.log('PASS real Hono settlement on native D1 fails before repair, commits exact payment/receipt/event after repair, and retries without duplicate stock or event')
    await db.batch([
      db.prepare("UPDATE sales SET sale_status='awaiting_payment',amount_paid_usd=0,amount_paid_khr=0,payment_method=NULL,payment_details='[]',subtotal_usd=54,total_usd=54 WHERE id=1"),
      db.prepare('UPDATE sale_items SET quantity=2,applied_price_usd=27,total_usd=54,base_price_usd=30,manual_discount_usd=3 WHERE sale_id=1'),
    ])
    const screenshot = await call({client_request_id:'native-screenshot-54',sale_status:'completed',expected_updated_at:applied.body.updated_at,expected_exchange_rate:4100,payment_details:[{method:'ABA Bank',amount_usd:54,amount_khr:0}]})
    assert.equal(screenshot.status,200,JSON.stringify(screenshot))
    assert.equal(screenshot.body.amount_paid_usd,54)
    assert.deepEqual(await db.prepare('SELECT quantity,applied_price_usd,total_usd,base_price_usd,manual_discount_usd FROM sale_items WHERE sale_id=1').first(),{quantity:2,applied_price_usd:27,total_usd:54,base_price_usd:30,manual_discount_usd:3})
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM inventory_movements').first()).n,0)
    console.log('PASS native $54 unpaid discounted-line settlement records ABA payment without changing quantities, unit discounts, USD totals or stock')
    const actor = {id:1,username:'admin',name:'Admin',role_code:'admin',permissions:{all:true}}
    await settlementAction.replaySaleSettlementAction({DB:db},actor,'undo',screenshot.body.actionHistoryId,0,{operation_id:screenshot.body.operationId})
    assert.equal((await db.prepare('SELECT sale_status FROM sales WHERE id=1').first()).sale_status,'awaiting_payment')
    await settlementAction.replaySaleSettlementAction({DB:db},actor,'redo',screenshot.body.actionHistoryId,1,{operation_id:screenshot.body.operationId})
    assert.equal((await db.prepare('SELECT amount_paid_usd FROM sales WHERE id=1').first()).amount_paid_usd,54)
    const reopen = await call({client_request_id:'native-reopen-payment',sale_status:'awaiting_payment'})
    assert.equal(reopen.status,200,JSON.stringify(reopen))
    // Settlement reviews the sale's own booked 4100 (owner rule, 24 Sep 2026:
    // older sales keep their own rate), so $34 in riel is 34 x 4100.
    const corrected = await call({client_request_id:'native-correct-payment',sale_status:'completed',replace_existing_payment:true,expected_exchange_rate:4100,payment_details:[{method:'ABA Bank',amount_usd:20,amount_khr:139400}]})
    assert.equal(corrected.status,200,JSON.stringify(corrected))
    assert.equal(corrected.body.paymentCorrection,true)
    assert.equal(corrected.body.amount_paid_usd,20)
    assert.equal(corrected.body.amount_paid_khr,139400)
    assert.equal((await db.prepare('SELECT exchange_rate FROM sales WHERE id=1').first()).exchange_rate,4100)
    console.log('PASS native settlement undo/redo, plain status reopen, mixed USD/KHR correction and immutable replay events')
    const invoke = async (route,url,method,body) => {
      let batchError
      const observedDb={prepare:sql=>db.prepare(sql),batch:async statements=>{try{return await db.batch(statements)}catch(error){batchError=error.message;throw error}}}
      const response=await route.request(url,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)},{DB:observedDb},context)
      const text=await response.text();let result;try{result=JSON.parse(text)}catch{result={error:text}}
      return {status:response.status,body:result,...(batchError?{batchError}:{})}
    }
    const feeBody={client_request_id:'native-fee-create',fee_type:'expense',label:'Packing tape',amount_usd:2.5,amount_khr:0,fee_date:'2026-09-11',branch_id:1,delivery_contact_id:null}
    const fee=await invoke(fees,'/','POST',feeBody)
    assert.equal(fee.status,201,JSON.stringify(fee))
    const feeRetry=await invoke(fees,'/','POST',feeBody)
    assert.equal(feeRetry.status,200,JSON.stringify(feeRetry))
    assert.equal(feeRetry.body.fee.id,fee.body.fee.id)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM fee_operation_receipts').first()).n,1)
    assert.equal((await invoke(fees,'/','POST',{...feeBody,amount_usd:3})).status,409)
    console.log('PASS native actual fee create, exact retry and changed-request conflict preserve one fee/receipt')
    const returnBody={client_request_id:'native-return-create',sale_id:1,reason:'Wrong size',branch_id:1,items:[{sale_item_id:1,product_id:1,quantity:1,applied_price_usd:27,stock_action:'none',branch_id:1}]}
    const returned=await invoke(returns,'/','POST',returnBody)
    assert.equal(returned.status,200,JSON.stringify(returned))
    const returnRetry=await invoke(returns,'/','POST',returnBody)
    assert.equal(returnRetry.status,200,JSON.stringify(returnRetry))
    assert.equal(returnRetry.body.id,returned.body.id)
    const row=await db.prepare('SELECT * FROM returns WHERE id=?').bind(returned.body.id).first()
    const editBody={client_request_id:'native-return-edit',expected_updated_at:row.updated_at,reason:'Customer changed mind'}
    const edited=await invoke(returns,'/'+row.id,'PATCH',editBody)
    assert.equal(edited.status,200,JSON.stringify(edited))
    const editRetry=await invoke(returns,'/'+row.id,'PATCH',editBody)
    assert.equal(editRetry.status,200,JSON.stringify(editRetry))
    assert.deepEqual(editRetry.body,edited.body)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM return_create_receipts').first()).n,1)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM return_mutation_receipts').first()).n,1)
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM inventory_movements').first()).n,0)
    console.log('PASS native actual linked return create/edit, exact retries and immutable receipts with no stock action')
  } finally { f.sql.close(); original.close(); await mf.dispose() }
}

module.exports = { oldSchema, boundedPatterns, migrationText, tables }
