// A new client database = the schema baseline + the ledger stamp, never the chain.
//
// Proves, on real SQLite (the engine D1 runs):
//   1. cloudflare/baseline/schema-0269.sql is exactly what the current chain would
//      produce, minus data (rebuild + byte compare), LF only, with no row but the seeds
//   2. ops/scripts/client/provision-database.mjs --local provisions an empty file,
//      stamps d1_migrations, and the schema fingerprint equals a schema-only replay of
//      the chain; it refuses anything that is not empty, a stale baseline, and any
//      extra row; a failed run leaves the database empty
//   3. baseline + stamp, then the real 0270-0337 and a dummy 0338 applied the way wrangler applies pending
//      migrations, ends with the SAME schema as the full chain plus that 0338, and holds
//      zero rows in fees, organizations, user_aliases, customers, products and sales
//   4. --remote only prints; the file imports nothing that can run a command or reach the
//      network; --verify-schema-json accepts a matching export and rejects a tampered one
//
// Why: docs/setup/migrations-multi-client.md. The chain's own leftovers:
// test-migration-fresh-chain-rows-pure.cjs.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const Database = require('better-sqlite3')
const base = require('./harness/client_baseline.cjs')
const { splitStatements, MIGRATIONS_DIR } = require('./harness/migration_sql.cjs')
const { lintMigration } = require('./harness/migration_lint.cjs')

const ROOT = path.join(__dirname, '..', '..')
const PROVISION = path.join(ROOT, 'ops', 'scripts', 'client', 'provision-database.mjs')
const BUILD = path.join(ROOT, 'ops', 'scripts', 'client', 'build-baseline.mjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-baseline-'))
// Also after a failed check.
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))
let passed = 0
function check(name, fn) { fn(); passed += 1; console.log(`PASS ${name}`) }
const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 120000, cwd: tmp })

const built = base.buildBaseline()
const baselineOnDisk = fs.readFileSync(base.baselinePath(), 'utf8')
const BUSINESS_ZERO = ['fees', 'organizations', 'organization_groups', 'user_aliases', 'customers', 'products', 'sales', 'settings', 'audit_logs', 'loyalty_points_reset_log']

// A conforming 0338 (the first file after today's last one): DDL only. The lint must accept it, or this proof proves nothing.
const DUMMY_NEXT = {
  name: '0338_client_probe.sql',
  sql: 'CREATE TABLE client_probe_0338 (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);\nALTER TABLE products ADD COLUMN probe_0338 TEXT;\nCREATE INDEX idx_client_probe_0338 ON client_probe_0338 (note);\n',
}

// ---------------------------------------------------------------- 1. the baseline file

check('the baseline on disk equals a fresh build from the current chain, byte for byte', () => {
  assert.equal(baselineOnDisk, built.text, 'cloudflare/baseline/schema-0269.sql is stale: node ops/scripts/client/build-baseline.mjs')
  const result = run(BUILD, ['--check'])
  assert.equal(result.status, 0, result.stderr)
})

check('the baseline is LF only and covers the whole schema through 0269', () => {
  assert.equal(base.DEFAULT_THROUGH, JSON.parse(fs.readFileSync(base.MANIFEST_PATH, 'utf8')).baselineThrough, 'the manifest and the builder must name the same baseline')
  assert.ok(!baselineOnDisk.includes('\r'), 'trigger SQL must stay LF (.gitattributes covers cloudflare/baseline/*.sql)')
  const attrs = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8')
  assert.match(attrs, /^cloudflare\/baseline\/\*\.sql text eol=lf\s*$/m)
  assert.deepEqual(base.schemaCounts(built.objects), { table: 159, index: 208, view: 0, trigger: 220 })
  assert.match(baselineOnDisk, new RegExp(`schema-fingerprint: ${built.fingerprint}`))
})

check('the baseline contains CREATE statements and the seed rows and nothing else', () => {
  const statements = splitStatements(baselineOnDisk)
  const inserts = statements.filter((s) => s.kind === 'insert')
  const others = statements.filter((s) => s.kind !== 'insert').map((s) => s.kind)
  assert.equal(inserts.length, base.SEED_ROWS.length)
  for (const s of inserts) assert.match(s.text, /^INSERT INTO system_flags \(key, value, updated_at\) VALUES \('(stock_schema_epoch|stock_schema_receipt_boundary|multilot_revert_watermark)'/)
  assert.deepEqual([...new Set(others)].sort(), ['create_index', 'create_table', 'create_trigger', 'create_vtable'])
  assert.equal(statements.length, 159 + 208 + 220 + base.SEED_ROWS.length)
  for (const table of ['organizations', 'fees', 'user_aliases', 'customers', 'products', 'sales', 'settings', 'loyalty_points_reset_log']) {
    assert.ok(!new RegExp(`INSERT\\s+(OR\\s+\\w+\\s+)?INTO\\s+${table}\\b`, 'i').test(baselineOnDisk), `the baseline must not insert into ${table}`)
  }
})

check('the schema query that defines the fingerprint drops exactly the FTS shadow tables', () => {
  const db = base.replayChain({ through: base.DEFAULT_THROUGH })
  try {
    const shadow = db.prepare("SELECT name FROM pragma_table_list WHERE type = 'shadow'").all().map((r) => r.name).sort()
    const all = db.prepare("SELECT name FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all().map((r) => r.name)
    const kept = new Set(base.readSchema(db).map((r) => r.name))
    assert.equal(shadow.length, 36)
    assert.deepEqual(all.filter((n) => !kept.has(n)).sort(), shadow)
  } finally { db.close() }
})

check('the first client\'s residue in the baseline DDL is pinned: one trigger writes the literal Old system, two tables CHECK pinned sale ids', () => {
  const holders = (needle) => built.objects.filter((o) => o.sql.includes(needle)).map((o) => `${o.type} ${o.name}`).sort()
  assert.deepEqual(holders("'Old system'"), ['trigger trg_legacy_inventory_effect_apply'])
  assert.deepEqual(holders('16951'), ['table sale_incident_recovery_members'])
  assert.deepEqual(holders('16954'), ['table sale_incident_recovery_members', 'table sale_not_paid_stock_recovery_members'])
  // The identity migration 0030 seeds must not appear in any schema object.
  const chain = base.replayChain({ through: 30 })
  const org = chain.prepare('SELECT name, slug FROM organizations').get()
  chain.close()
  for (const term of [org.name, org.slug]) assert.deepEqual(holders(term), [], `${term} appears in baseline DDL`)
})

// ---------------------------------------------------------------- 2. the provisioner

const chainDb = base.replayChain({ through: base.DEFAULT_THROUGH })
const chainFingerprint = base.fingerprint(base.readSchema(chainDb))
chainDb.close()

check('provision-database.mjs --local provisions an empty file: fingerprint equals a schema-only replay, stamp is complete, rows are the seeds and the read switches', () => {
  assert.equal(chainFingerprint, built.fingerprint)
  const file = path.join(tmp, 'client-a.sqlite')
  const result = run(PROVISION, ['--local', file])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /equals a schema-only replay of the chain through 0269/)
  const db = new Database(file, { readonly: true })
  try {
    assert.equal(base.fingerprint(base.readSchema(db)), chainFingerprint)
    assert.deepEqual(db.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r) => r.name), base.chainFiles({ through: 269 }))
    assert.equal(db.prepare('SELECT COUNT(*) n FROM d1_migrations').get().n, 215)
    assert.deepEqual(base.rowCensus(db), { d1_migrations: 215, system_flags: 4 })
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

check('it refuses to provision the same file twice, and a database with any object or any ledger row', () => {
  const file = path.join(tmp, 'client-a.sqlite')
  const before = fs.readFileSync(file)
  const again = run(PROVISION, ['--local', file])
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /refusing to provision: the database is not empty/)
  assert.ok(fs.readFileSync(file).equals(before), 'a refused run must not change the file')

  const stray = path.join(tmp, 'stray.sqlite')
  let db = new Database(stray)
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)')
  db.close()
  const strayRun = run(PROVISION, ['--local', stray])
  assert.notEqual(strayRun.status, 0)
  assert.match(strayRun.stderr, /not empty \(1 schema object\(s\), first: table notes\)/)
  db = new Database(stray)
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name), ['notes'])
  db.close()

  const ledger = path.join(tmp, 'ledger.sqlite')
  db = new Database(ledger)
  db.exec(base.D1_MIGRATIONS_DDL)
  db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run('0001_init.sql')
  db.close()
  const ledgerRun = run(PROVISION, ['--local', ledger])
  assert.notEqual(ledgerRun.status, 0)
  assert.match(ledgerRun.stderr, /d1_migrations holds 1 row/)
})

check('a database that wrangler already touched (an EMPTY d1_migrations table) is still empty and is provisioned', () => {
  const file = path.join(tmp, 'wrangler-touched.sqlite')
  let db = new Database(file)
  db.exec(base.D1_MIGRATIONS_DDL)
  db.close()
  const result = run(PROVISION, ['--local', file])
  assert.equal(result.status, 0, result.stderr)
  db = new Database(file, { readonly: true })
  assert.equal(db.prepare('SELECT COUNT(*) n FROM d1_migrations').get().n, 215)
  db.close()
})

check('a stale baseline is refused before anything is written', () => {
  const stale = path.join(tmp, 'stale.sql')
  fs.writeFileSync(stale, baselineOnDisk.replace(/CREATE INDEX [^\n]+\n\n/, ''))
  const file = path.join(tmp, 'client-stale.sqlite')
  const result = run(PROVISION, ['--local', file, '--baseline', stale])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /baseline is stale against the migration chain/)
  assert.ok(!fs.existsSync(file), 'no database file is created for a refused run')
})

check('provision() asserts the rows: an extra business row smuggled into the baseline is refused and rolled back', () => {
  const db = new Database(':memory:')
  try {
    const tainted = `${built.text}\nINSERT INTO fees (fee_type, label, amount_usd, fee_date, created_by_name) VALUES ('expense', 'x', 1, '2025-01-01', 'Old system');\n`
    assert.throws(() => base.provision(db, { baselineSql: tainted, stampNames: built.stampNames, expectedFingerprint: built.fingerprint }), /provisioned rows differ from the seed allowlist/)
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get().n, 0, 'rollback leaves the database empty')
  } finally { db.close() }
})

check('provision() asserts the schema: a baseline missing one index is refused and rolled back', () => {
  const db = new Database(':memory:')
  try {
    const broken = built.text.replace(/CREATE INDEX [^\n]+\n\n/, '')
    assert.throws(() => base.provision(db, { baselineSql: broken, stampNames: built.stampNames, expectedFingerprint: built.fingerprint }), /schema fingerprint mismatch/)
    assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get().n, 0)
  } finally { db.close() }
})

// ---------------------------------------------------------------- 3. baseline + stamp + 0270..0337 + 0338 == chain + 0338

check('the dummy 0338 passes the client-neutral lint as a SCHEMA migration', () => {
  assert.deepEqual(lintMigration({ name: DUMMY_NEXT.name, sql: DUMMY_NEXT.sql, cls: 'SCHEMA' }), [])
})

check('baseline + stamp + the real 0270-0337 + 0338 ends with the same schema as the full chain + 0338, and no client rows', () => {
  const files = [...base.chainFiles().map((name) => ({ name, sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8') })), DUMMY_NEXT]

  const viaChain = base.replayChain({ extra: [DUMMY_NEXT] })
  const viaBaseline = new Database(':memory:')
  try {
    base.provision(viaBaseline, { baselineSql: built.text, stampNames: built.stampNames, expectedFingerprint: built.fingerprint })
    // What `wrangler d1 migrations apply` does next: only the files not in the ledger.
    const ran = base.applyPending(viaBaseline, files)
    assert.deepEqual(ran, [...base.chainFiles().filter((n) => Number(n.slice(0, 4)) > 269), DUMMY_NEXT.name], 'only 0270 and later are pending after the stamp')

    assert.equal(base.fingerprint(base.readSchema(viaBaseline)), base.fingerprint(base.readSchema(viaChain)), 'schema differs from the full chain + 0338')
    assert.ok(base.readSchema(viaBaseline).some((o) => o.name === 'client_probe_0338'))
    assert.deepEqual(viaBaseline.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r) => r.name), files.map((f) => f.name))
    const census = base.rowCensus(viaBaseline)
    for (const table of BUSINESS_ZERO) assert.equal(census[table] || 0, 0, `${table} must hold zero rows`)
    for (const table of ['fees', 'organizations', 'user_aliases', 'customers', 'products', 'sales']) assert.equal(viaBaseline.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0)
    assert.deepEqual(census, { d1_migrations: 259, inventory_population_token: 1, system_flags: 9 }, '3 seed constants + the 6 generic flags 0270+ writes (cost_zero_watermark, data_epoch, sales_daily_coverage, 0310 x2, 0323) and the count-population stamp')

    // The chain route, for contrast, is not empty (see test-migration-fresh-chain-rows-pure.cjs).
    assert.equal(viaChain.prepare('SELECT COUNT(*) n FROM organizations').get().n, 1)
    assert.equal(viaChain.prepare("SELECT value FROM settings WHERE key = 'loyalty_points_enabled'").get().value, 'false')
  } finally { viaBaseline.close(); viaChain.close() }
})

check('the stock triggers work on the provisioned database: the seed epoch lets a permitted stock write through and still refuses a bare one', () => {
  const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
  const db = new Database(':memory:')
  try {
    base.provision(db, { baselineSql: built.text, stampNames: built.stampNames, expectedFingerprint: built.fingerprint })
    db.exec("INSERT INTO branches (name) VALUES ('Probe Branch')")
    const branchId = db.prepare('SELECT last_insert_rowid() AS id').get().id
    seedStockFixture(db, () => db.exec("INSERT INTO products (name) VALUES ('Probe Product')"))
    const productId = db.prepare('SELECT last_insert_rowid() AS id').get().id
    assert.throws(() => db.prepare('INSERT INTO branch_stock (branch_id, product_id, quantity) VALUES (?, ?, 1)').run(branchId, productId), /stock_transaction_required/)
    seedStockFixture(db, () => db.prepare('INSERT INTO branch_stock (branch_id, product_id, quantity) VALUES (?, ?, 1)').run(branchId, productId))
    assert.equal(db.prepare('SELECT quantity FROM branch_stock WHERE branch_id = ? AND product_id = ?').get(branchId, productId).quantity, 1)
  } finally { db.close() }
})

check('without the epoch seed even a permitted stock write is refused, which is why the three constants are seeded', () => {
  const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
  const db = new Database(':memory:')
  try {
    base.provision(db, { baselineSql: built.text, stampNames: built.stampNames, expectedFingerprint: built.fingerprint })
    db.exec("INSERT INTO branches (name) VALUES ('Probe Branch')")
    const branchId = db.prepare('SELECT last_insert_rowid() AS id').get().id
    seedStockFixture(db, () => db.exec("INSERT INTO products (name) VALUES ('Probe Product')"))
    const productId = db.prepare('SELECT last_insert_rowid() AS id').get().id
    db.exec("DELETE FROM system_flags WHERE key = 'stock_schema_epoch'")
    db.exec("INSERT INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
    assert.throws(() => db.prepare('INSERT INTO branch_stock (branch_id, product_id, quantity) VALUES (?, ?, 1)').run(branchId, productId), /stock_transaction_required/)
  } finally { db.close() }
})

// ---------------------------------------------------------------- 4. remote plan, verification

// A made-up client's own wrangler file, outside the repository. realpath: a short Windows temp name holds a ~.
const CLOUDFLARE = path.join(ROOT, 'cloudflare')
const realTmp = fs.realpathSync.native(tmp)
const slashed = (file) => file.replace(/\\/g, '/')
function configFile(name, lines) {
  const file = path.join(realTmp, name)
  fs.writeFileSync(file, `${lines.join('\r\n')}\r\n`)
  return slashed(file)
}
const account = (hex) => `account_id = "${hex.repeat(32 / hex.length)}"`
const CLIENT_ACCOUNT = account('d')
const CLIENT_CONFIG = configFile('wrangler.client-two.toml', ['# made up', CLIENT_ACCOUNT, '[[d1_databases]]', 'binding = "DB"', 'database_name = "client-two"'])

// A stand-in repository: the script beside made-up wrangler files, so no real account or database value is read here.
const STAND_IN = path.join(realTmp, 'repo')
function standIn(relative, text) {
  const file = path.join(STAND_IN, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
const STAND_IN_PROVISION = path.join(STAND_IN, 'ops', 'scripts', 'client', 'provision-database.mjs')
standIn('ops/scripts/client/provision-database.mjs', fs.readFileSync(PROVISION))
standIn('cloudflare/scripts/harness/client_baseline.cjs', `module.exports = require(${JSON.stringify(require.resolve('./harness/client_baseline.cjs'))})\n`)
standIn('cloudflare/node_modules/better-sqlite3/index.js', `module.exports = require(${JSON.stringify(require.resolve('better-sqlite3'))})\n`)
const OWN = {
  account: '0123456789abcdef'.repeat(2), freeAccount: 'b'.repeat(32), consoleAccount: 'c'.repeat(32),
  id: 'aaaaaaaa-1111-1111-1111-111111111111', freeId: 'bbbbbbbb-2222-2222-2222-222222222222', consoleId: 'cccccccc-3333-3333-3333-333333333333',
}
standIn('cloudflare/wrangler.toml', `account_id = "${OWN.account}"\n[[d1_databases]]\ndatabase_name = "first-shop" # made up\ndatabase_id = "${OWN.id}"\n`)
standIn('cloudflare/wrangler.free.toml', `account_id = "${OWN.freeAccount}"\n[[d1_databases]]\ndatabase_name = "first-shop-free"\ndatabase_id = "${OWN.freeId}"\n`)
standIn('cloudflare/console/wrangler.toml', `account_id = "${OWN.consoleAccount}"\nd1_databases = [{ binding = "DB", database_name = "first-shop-console", database_id = "${OWN.consoleId}" }]\n`)

check('--remote prints a plan and runs nothing: the script imports no process or network module', () => {
  const source = fs.readFileSync(PROVISION, 'utf8')
  const imports = [...source.matchAll(/\bfrom '([^']+)'/g)].map((m) => m[1]).sort()
  assert.deepEqual(imports, ['node:fs', 'node:module', 'node:path', 'node:url'], 'only file, path and module-resolution imports')
  const required = [...source.matchAll(/\brequire\(([^)]*)\)/g)].map((m) => m[1].replace(/\s+/g, ' '))
  assert.equal(required.length, 2, 'the only require calls load the baseline harness and better-sqlite3')
  assert.ok(required.every((r) => /client_baseline\.cjs|better-sqlite3/.test(r)), required.join(' | '))
  assert.ok(!/\bfetch\s*\(|child_process|\bexec(Sync)?\s*\(|process\.binding/.test(source))
  const result = run(PROVISION, ['--remote', '--database', 'client-two', '--config', CLIENT_CONFIG])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^PLAN ONLY\. Nothing below has been run\./)
  assert.match(result.stdout, /WRITE  apply the schema baseline/)
  assert.ok(result.stdout.includes(`wrangler d1 execute client-two --remote --config ${CLIENT_CONFIG} --file baseline/schema-0269.sql`), result.stdout)
  assert.match(result.stdout, /stamp the ledger with 215 migration names/)
  assert.ok(result.stdout.includes(`\n7. WRITE  apply 0270 and later only:\n   wrangler d1 migrations apply client-two --remote --config ${CLIENT_CONFIG}\n`), result.stdout)
  const commands = result.stdout.split('\n').filter((line) => line.includes('wrangler '))
  assert.equal(commands.length, 9, commands.join('\n'))
  assert.deepEqual(commands.filter((line) => !line.includes(`--config ${CLIENT_CONFIG}`)), [], 'every command names the client config')
  const bare = run(PROVISION, ['--remote', '--database', 'client-two'])
  assert.notEqual(bare.status, 0, '--remote without --config is refused')
  assert.match(bare.stderr, /--config/)
  assert.ok(!bare.stdout.includes('wrangler '), bare.stdout)
  assert.match(result.stdout, /0313_cost_4dp_repair aborts above 500 products or 5000 lots/, 'the plan says why 0313 cannot abort a new client')
  assert.equal(fs.readdirSync(tmp).includes('client-two'), false)
  assert.notEqual(run(PROVISION, ['--remote']).status, 0, '--remote without --database is refused')
})

const BAD_DATABASE = '--database must be 1 to 63 of the characters A-Z a-z 0-9 _ - and must not start with -.'
const BAD_CONFIG = '--config must be a path of letters, digits and . _ - / \\ : only, not empty and not starting with -.'
const NO_EQUALS = '--database and --config take their value after a space, not after an equals sign.'
const ONCE = 'Give --database and --config once each.'

// A refusal is exit 1, exactly one sentence on stderr and no command at all.
function refused(args, sentence, script = PROVISION) {
  const result = run(script, ['--remote', ...args])
  const label = JSON.stringify(args)
  assert.equal(result.status, 1, `${label} must exit 1`)
  assert.equal(result.stdout, '', `${label} must print nothing on stdout`)
  assert.equal(result.stderr.trim(), sentence, label)
}

check('--remote refuses a database name or config path that is unsafe to paste, before printing anything', () => {
  for (const name of ['a b', 'a;b', 'a&b', 'a$(x)', 'a"b', "a'b", 'a`b', 'a\nb', '#a', '-a', 'a.b', 'd --config other.toml', 'a\n', '', 'a'.repeat(64)]) refused(['--database', name, '--config', 'a.toml'], BAD_DATABASE)
  refused(['--database', '--config', 'a.toml'], BAD_DATABASE)
  for (const file of ['a b.toml', 'a;b', 'a&b', '$(x).toml', 'a"b', "a'b", 'a`b', 'a\nb', '#a', '-x', 'a.toml\n', ' ', '', '~a.toml', 'a|b', 'a>b']) refused(['--database', 'client-two', '--config', file], BAD_CONFIG)
  refused(['--config', '--database', 'client-two'], BAD_CONFIG)
  refused(['--database=client-two', '--config', 'a.toml'], NO_EQUALS)
  refused(['--database', 'client-two', '--config=a.toml'], NO_EQUALS)
  refused(['--database', 'client-two', '--config', 'a.toml', '--config', 'b.toml'], ONCE)
  refused(['--database', 'client-two', '--database', 'other', '--config', 'a.toml'], ONCE)
})

const SHIPPED_ONLY = '--remote prints the plan for the shipped baseline only: do not give --through or --baseline with it.'

check('--remote takes no --through or --baseline: the stamp command it prints would not follow them', () => {
  const use = ['--database', 'client-two', '--config', CLIENT_CONFIG]
  for (const extra of [['--through', '268'], ['--through=268'], ['--through', '269'], ['--through'], ['--baseline', 'x'], ['--baseline=x'], ['--baseline', `${slashed(base.baselinePath())} --config wrangler.toml`]]) refused([...use, ...extra], SHIPPED_ONLY)
})

const NOT_TOML = '--config must end in .toml.'

check('--remote refuses a --config wrangler would read as empty: it must end in lower-case .toml', () => {
  const lines = fs.readFileSync(CLIENT_CONFIG, 'utf8').trimEnd().split('\r\n')
  for (const name of ['client.txt', 'client.TOML', 'client-toml', 'client.toml.bak']) refused(['--database', 'client-two', '--config', configFile(name, lines)], NOT_TOML)
})

const UNREADABLE = '--config: the file does not exist or cannot be read (a relative path is read from the cloudflare/ directory).'
const OWN_FILE = '--config is one of this repository\'s own wrangler files: use the new client\'s own file.'
const SAME_ACCOUNT = '--config has the same account_id as this repository\'s wrangler.toml: a new client never lives in that account.'
const NO_DATABASE = '--config does not list the --database name as a database_name: check that both belong to the new client.'

check('--remote opens the config: it must exist, be the client\'s own, be in another account and list the database', () => {
  const use = (config) => ['--database', 'client-two', '--config', config]
  refused(use(slashed(path.join(realTmp, 'missing.toml'))), UNREADABLE)
  fs.mkdirSync(path.join(realTmp, 'folder.toml'))
  refused(use(slashed(path.join(realTmp, 'folder.toml'))), UNREADABLE)

  // A relative path is read from cloudflare/, so a good file of the same name in the working folder is not used.
  configFile('wrangler.toml', ['database_name = "client-two"'])
  refused(use('wrangler.toml'), OWN_FILE)
  for (const own of fs.readdirSync(CLOUDFLARE).filter((f) => /^wrangler.*\.toml$/.test(f))) {
    refused(use(`./${own}`), OWN_FILE)
    const absolute = slashed(path.join(CLOUDFLARE, own))
    if (/^[A-Za-z0-9._\-/:]+$/.test(absolute)) refused(use(absolute), OWN_FILE)
  }
  const relative = slashed(path.relative(CLOUDFLARE, CLIENT_CONFIG))
  assert.equal(run(PROVISION, ['--remote', ...use(relative)]).status, 0, 'a relative path from cloudflare/ is accepted')

  refused(use(configFile('other-database.toml', [CLIENT_ACCOUNT, 'database_name = "client-three"'])), NO_DATABASE)
  refused(use(configFile('commented-database.toml', [CLIENT_ACCOUNT, '# database_name = "client-two"', '  #database_name = "client-two"', 'name = "client-two"'])), NO_DATABASE)
  refused(use(configFile('longer-database.toml', [CLIENT_ACCOUNT, 'database_name = "client-two-old"', 'preview_database_name = "client-two"'])), NO_DATABASE)
})

const NO_ACCOUNT = '--config has no account_id at the top: a new client\'s file must name the client\'s own account.'
const BAD_ACCOUNT = '--config has an account_id that is not 32 hex characters.'
const UNPLAIN_DATABASE = '--config has a database_id or database_name that is not one plain quoted value on its own line.'
const HARD_TO_READ = '--config has triple quotes or a \\u or \\x escape, which this check cannot read: write plain quoted values.'
const OWN_DATABASE = '--config names a database of this repository\'s own files: a new client has its own database.'
const OWN_DATABASE_NAME = '--database is a database of this repository\'s own files: a new client has its own database.'

const NAMED = 'database_name = "client-two"'
let configs = 0
const standInArgs = (lines, name = 'client-two') => ['--database', name, '--config', configFile(`stand-in-${configs += 1}.toml`, lines)]
const standInRefuses = (lines, sentence, name) => refused(standInArgs(lines, name), sentence, STAND_IN_PROVISION)
const standInAccepts = (lines) => {
  const result = run(STAND_IN_PROVISION, ['--remote', ...standInArgs(lines)])
  assert.equal(result.status, 0, `${lines.join(' | ')}: ${result.stderr}`)
  assert.equal(result.stdout.split('\n').filter((line) => line.includes('wrangler ')).length, 9)
}

check('--remote needs the client\'s own account at the top of the config, readable as 32 hex characters', () => {
  standInRefuses([NAMED], NO_ACCOUNT)
  standInRefuses([`# ${CLIENT_ACCOUNT}`, NAMED], NO_ACCOUNT)
  standInRefuses([NAMED, '[env.x]', CLIENT_ACCOUNT], NO_ACCOUNT)
  // The accepted case that reached the first database: no account, its database_id under a new name.
  standInRefuses([NAMED, `database_id = "${OWN.id}"`], NO_ACCOUNT)
  const hex = 'd'.repeat(32)
  for (const value of ['""', `" ${hex}"`, `"${hex.slice(0, 16)} ${hex.slice(16)}"`, `"""${hex}"""`, `'''${hex}'''`, `"\\u0064${hex.slice(1)}"`, `"${hex.slice(1)}"`, `"${hex}d"`, `"${'g'.repeat(32)}"`, hex, `"${hex}" account_id = "${hex}"`, `"${hex}', `]) {
    standInRefuses([`account_id = ${value}`, NAMED], BAD_ACCOUNT)
  }
  standInRefuses([CLIENT_ACCOUNT, NAMED, '[env.x]', 'account_id = ""'], BAD_ACCOUNT)
  standInRefuses([CLIENT_ACCOUNT, NAMED, `env = { x = { account_id = "${hex}" } }`], BAD_ACCOUNT)
  standInRefuses([CLIENT_ACCOUNT, NAMED, `env.x.account_id = "${hex}"`], BAD_ACCOUNT)
})

check('--remote refuses an account of any of the repository\'s own wrangler files, however it is cased or quoted', () => {
  for (const own of [OWN.account, OWN.freeAccount, OWN.consoleAccount]) standInRefuses([`account_id = "${own}"`, NAMED], SAME_ACCOUNT)
  standInRefuses([`"account_id"='${OWN.account.toUpperCase()}' # theirs`, NAMED], SAME_ACCOUNT)
  standInRefuses([`\ufeff  account_id   =   "${OWN.account}"`, NAMED], SAME_ACCOUNT)
  standInRefuses([CLIENT_ACCOUNT, NAMED, '[env.x]', `  account_id = '${OWN.freeAccount}'`], SAME_ACCOUNT)
})

check('--remote refuses a database_id or database_name of the repository\'s own files, and one it cannot read', () => {
  for (const id of [OWN.id, OWN.freeId, OWN.consoleId, OWN.id.toUpperCase()]) standInRefuses([CLIENT_ACCOUNT, NAMED, `database_id = "${id}"`], OWN_DATABASE)
  standInRefuses([CLIENT_ACCOUNT, NAMED, '[env.x]', `  database_id='${OWN.id}' # theirs`], OWN_DATABASE)
  for (const name of ['first-shop', 'first-shop-free', 'first-shop-console', 'First-Shop']) standInRefuses([CLIENT_ACCOUNT, NAMED, '[[d1_databases]]', `database_name = "${name}"`], OWN_DATABASE)

  for (const name of ['first-shop', 'first-shop-free', 'first-shop-console', 'FIRST-SHOP']) standInRefuses([CLIENT_ACCOUNT, `database_name = "${name}"`], OWN_DATABASE_NAME, name)
  // The other accepted case: no account, the repository's own database name.
  standInRefuses(['database_name = "first-shop"'], OWN_DATABASE_NAME, 'first-shop')

  for (const line of [`database_id = """${OWN.id}"""`, `database_id = "\\u0061${OWN.id.slice(1)}"`, `database_id = ${OWN.id}`, `d1_databases = [{ database_name = "client-two", database_id = "${OWN.id}" }]`, `database_id = "x" database_name = "y"`, "database_name = '''client-two'''"]) {
    standInRefuses([CLIENT_ACCOUNT, NAMED, line], UNPLAIN_DATABASE)
  }
  standInRefuses([CLIENT_ACCOUNT, NAMED, `"database\\u005fid" = "${OWN.id}"`], HARD_TO_READ)
  // A text block could pose as the account or the name that the file does not really have.
  standInRefuses(['note = """', CLIENT_ACCOUNT, '"""', NAMED], HARD_TO_READ)
  standInRefuses([CLIENT_ACCOUNT, "note = '''", NAMED, "'''"], HARD_TO_READ)
})

check('--remote still accepts a fitting client file: comments, single quotes, spaces, upper-case hex', () => {
  standInAccepts([CLIENT_ACCOUNT, NAMED, 'database_id = "eeeeeeee-4444-4444-4444-444444444444"'])
  standInAccepts([`  account_id='${'D'.repeat(32)}'   # not """ ${OWN.account}`, `# database_id = "${OWN.id}"`, 'note = "a # in quotes"', '[[d1_databases]]', `  database_name  =  'client-two'  # was database_name = "first-shop"`])
})

check('--remote prints forward slashes for a path typed with backslashes', () => {
  const result = run(PROVISION, ['--remote', '--database', 'client-two', '--config', CLIENT_CONFIG.replace(/\//g, '\\')])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes(`wrangler d1 migrations apply client-two --remote --config ${CLIENT_CONFIG}\n`), result.stdout)
  assert.ok(result.stdout.split('\n').filter((line) => line.includes('wrangler ')).every((line) => line.includes(`--config ${CLIENT_CONFIG}`)))
})

check('the whole plan is pinned: steps in order, each marked, the mark fits the command, every command names database and config', () => {
  const result = run(PROVISION, ['--remote', '--database', 'client-two', '--config', CLIENT_CONFIG])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.split('\n')
  assert.ok(lines.includes('A relative --config path is read from the cloudflare/ directory.'))
  assert.ok(lines.includes('Write <tmp> as an absolute path: the node commands and the D1 commands run from different folders.'))
  assert.ok(lines.includes('Run every line that uses > in Git Bash or PowerShell 7: Windows PowerShell 5.1 writes such a file as UTF-16, which the next command cannot read.'))
  assert.equal(lines.filter((line) => / > <tmp>/.test(line)).length, 4)

  const target = `client-two --remote --config ${CLIENT_CONFIG}`
  const execute = `wrangler d1 execute ${target} `
  let step = null
  const found = []
  for (const line of lines) {
    if (/^\d+\./.test(line)) {
      assert.match(line, /^\d+\. (READ {3}|WRITE {2})\S/, `a step without its mark: ${line}`)
      step = line.match(/^\d+\. (READ|WRITE)/)[0]
      found.push(step)
    } else if (line.includes('wrangler ') || line.startsWith('   ')) {
      found.push(line.trim())
    }
  }
  // A READ is one SELECT: no second statement, no file.
  const select = (rest) => new RegExp(`^--json --command "${rest}[^";]*"`)
  const want = [
    '0. READ',
    [execute, select('SELECT type, name FROM sqlite_master WHERE '), ''],
    '1. WRITE',
    `${execute}--file baseline/schema-0269.sql`,
    '2. WRITE',
    'node ops/scripts/client/provision-database.mjs --emit-stamp-sql > <tmp>/stamp-0269.sql',
    `${execute}--file <tmp>/stamp-0269.sql`,
    'If this ends with UNIQUE constraint failed: system_flags.key, the database is not new; stop, nothing was written.',
    '3. READ',
    [execute, select('SELECT type, name, tbl_name, sql FROM sqlite_master '), ' > <tmp>/schema.json'],
    'node ops/scripts/client/provision-database.mjs --verify-schema-json <tmp>/schema.json',
    '4. READ',
    [execute, select('SELECT key, value FROM system_flags '), ' > <tmp>/flags.json'],
    'node ops/scripts/client/provision-database.mjs --verify-flags-json <tmp>/flags.json',
    'Run step 5 and then this step again only when the one difference is: read_switches is missing. If the read failed, run this step again; for anything else stop and do not use this database.',
    '5. WRITE',
    'node ops/scripts/client/provision-database.mjs --emit-switches-sql > <tmp>/switches.sql',
    `${execute}--file <tmp>/switches.sql`,
    'The file holds:',
    base.REFUSE_FILLED_SHOP_SQL,
    [`INSERT INTO system_flags (key, value, updated_at) VALUES ('read_switches', `, /^'\{"epoch":1,.*'/, ', CURRENT_TIMESTAMP);'],
    '6. READ',
    [execute, select('SELECT COUNT\\(\\*\\) AS stamped FROM d1_migrations'), ''],
    [execute, select('SELECT \\(SELECT COUNT\\(\\*\\) FROM fees\\) fees, '), ''],
    '7. WRITE',
    `wrangler d1 migrations apply ${target}`,
  ]
  assert.equal(found.length, want.length, found.join('\n'))
  want.forEach((expected, i) => {
    if (typeof expected === 'string') return assert.equal(found[i], expected)
    const [prefix, command, suffix] = expected
    assert.ok(found[i].startsWith(prefix), `${found[i]} does not start with ${prefix}`)
    const rest = found[i].slice(prefix.length)
    const read = rest.match(command)
    assert.ok(read, `not the expected single SELECT: ${rest}`)
    assert.equal(rest.slice(read[0].length), suffix, found[i])
  })
})

check('--emit-stamp-sql prints the ledger DDL, one INSERT per migration and the read switches row', () => {
  const result = run(PROVISION, ['--emit-stamp-sql'])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.equal(lines[0], base.REFUSE_FILLED_SHOP_SQL)
  assert.equal(lines[1], `${base.D1_MIGRATIONS_DDL};`)
  assert.equal(lines.length, 218)
  assert.match(lines[217],/^INSERT INTO system_flags \(key, value, updated_at\) VALUES \('read_switches', /)
  const db = new Database(':memory:')
  db.exec(built.text)
  db.exec(result.stdout)
  assert.deepEqual(db.prepare('SELECT name FROM d1_migrations ORDER BY id').all().map((r) => r.name), base.chainFiles({ through: 269 }))
  db.close()
})

check('--verify-schema-json accepts a D1-shaped export of the right schema and rejects a tampered one', () => {
  const db = base.replayChain({ through: 269 })
  const rows = db.prepare(base.SCHEMA_SELECT_SQL).all()
  db.close()
  const good = path.join(tmp, 'schema-good.json')
  fs.writeFileSync(good, JSON.stringify([{ results: rows, success: true, meta: {} }]))
  const ok = run(PROVISION, ['--verify-schema-json', good])
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(ok.stdout, new RegExp(`^MATCH ${built.fingerprint}`))

  const tampered = rows.slice()
  const target = tampered.findIndex((r) => r.type === 'trigger')
  tampered[target] = { ...tampered[target], sql: tampered[target].sql.replace('BEGIN', 'BEGIN SELECT 1;') }
  const bad = path.join(tmp, 'schema-bad.json')
  fs.writeFileSync(bad, JSON.stringify([{ results: tampered, success: true }]))
  const refused = run(PROVISION, ['--verify-schema-json', bad])
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /MISMATCH/)
  assert.match(refused.stderr, /differing 1:/)

  const empty = path.join(tmp, 'schema-empty.json')
  fs.writeFileSync(empty, JSON.stringify([{ results: [], success: true }]))
  assert.notEqual(run(PROVISION, ['--verify-schema-json', empty]).status, 0)
})

// ---------------------------------------------------------------- 5. one client's identity never enters another's file
//
// The real values are read at run time and held in memory only. Every assertion here is assert.ok with a fixed
// label: assert.equal would print the value into the log.

const ownFiles = [CLOUDFLARE, path.join(CLOUDFLARE, 'console')]
  .filter((dir) => fs.existsSync(dir))
  .flatMap((dir) => fs.readdirSync(dir).filter((f) => /^wrangler.*\.toml$/.test(f)).map((f) => path.join(dir, f)))
const ownLines = ownFiles.flatMap((f) => fs.readFileSync(f, 'utf8').split(/\r?\n/)).filter((l) => !/^\s*#/.test(l))
const ownPairs = ownLines.flatMap((l) => [...l.matchAll(/\b([A-Za-z0-9_]+)\s*=\s*"([^"]*)"/g)].map((m) => ({ key: m[1], value: m[2] })))
const PUBLIC_MAIL = /^(gmail|googlemail|outlook|hotmail|live|yahoo|icloud)\.com$|^(proton\.me|protonmail\.com)$/i
const hostOf = (url) => { try { return new URL(url).hostname } catch { return null } }
const first = (test) => ownPairs.find(test)?.value
const real = {
  sender: first((p) => !p.value.includes('://') && /@[\w-]+\./.test(p.value)),
  login: first((p) => p.key === 'GOOGLE_LOGIN_CLIENT_ID' && p.value),
  drive: first((p) => p.key === 'GOOGLE_DRIVE_CLIENT_ID' && p.value),
  url: first((p) => p.key !== 'SENTRY_DSN' && /^https?:\/\//.test(p.value) && hostOf(p.value)),
  dsn: first((p) => p.key === 'SENTRY_DSN' && hostOf(p.value)),
  route: first((p) => p.key === 'pattern' && p.value),
}
const senderAddress = real.sender?.match(/[^\s<>]+@[^\s<>]+/)[0]
const senderDomain = senderAddress?.split('@')[1]
const DRIVE_NOTICE = 'NOTICE: GOOGLE_DRIVE_CLIENT_ID equals this repository\'s own. This is allowed only by the owner\'s decision that shops may share the Drive client.'

const outputs = []
function realRun(lines, script = PROVISION) {
  const result = run(script, ['--remote', ...standInArgs(lines)])
  outputs.push(`${result.stdout}\n${result.stderr}`)
  return result
}
const clientLines = (...extra) => [CLIENT_ACCOUNT, '[[d1_databases]]', NAMED, ...extra]
function identityRefused(lines, key, kind, script) {
  const result = realRun(lines, script)
  assert.ok(result.status === 1, `${key}: ${kind} must be refused`)
  assert.ok(result.stdout === '', `${key}: a refusal prints no plan`)
  assert.ok(result.stderr.startsWith(`--config: ${key}: ${kind} of this repository's own files. A new client `), `${key}: the refusal must name the key and ${kind}`)
  assert.ok(result.stderr.trim().split('\n').length === 1, `${key}: one line`)
}
function identityAccepted(lines, label, script) {
  const result = realRun(lines, script)
  assert.ok(result.status === 0, `${label} must be accepted`)
  return result
}
let identityCases = 0
function realCase(name, value, fn) {
  if (!value) return console.log(`SKIPPED: ${name} (this repository's own files hold no such value)`)
  check(name, fn)
  identityCases += 1
}

realCase('the first shop\'s sender address is refused: in [vars], [env.x.vars], upper case, inside a display name', senderAddress, () => {
  identityRefused(clientLines('[vars]', `RESEND_FROM_EMAIL = "${real.sender}"`), 'RESEND_FROM_EMAIL', 'an email address')
  identityRefused(clientLines('[env.x.vars]', `REPLY_TO = "${senderAddress.toUpperCase()}"`), 'REPLY_TO', 'an email address')
  identityRefused(clientLines('[vars]', `MAIL_FROM = 'Client Two <${senderAddress}>'`), 'MAIL_FROM', 'an email address')
  identityRefused(clientLines(`vars = { A = "x", MAIL_FROM = "${senderAddress}" }`), 'MAIL_FROM', 'an email address')
})

realCase('another address at the first shop\'s own email domain is refused', senderDomain && !PUBLIC_MAIL.test(senderDomain), () => {
  identityRefused(clientLines('[vars]', `RESEND_FROM_EMAIL = "Client Two <client-two@${senderDomain.toUpperCase()}>"`), 'RESEND_FROM_EMAIL', 'an email domain')
})

realCase('the first shop\'s Google sign-in client id is refused', real.login, () => {
  identityRefused(clientLines('[vars]', `GOOGLE_LOGIN_CLIENT_ID = "${real.login}"`), 'GOOGLE_LOGIN_CLIENT_ID', 'a Google client id')
  identityRefused(clientLines('[env.x.vars]', `SIGN_IN = "${real.login.toUpperCase()}"`), 'SIGN_IN', 'a Google client id')
})

realCase('the first shop\'s URLs are refused by host: whole, another path, upper case', real.url, () => {
  const host = hostOf(real.url)
  identityRefused(clientLines('[vars]', `BUSINESS_OS_PUBLIC_URL = "${real.url}"`), 'BUSINESS_OS_PUBLIC_URL', 'a host')
  identityRefused(clientLines('[env.x.vars]', `GOOGLE_LOGIN_REDIRECT_URI = "https://${host.toUpperCase()}/another/path"`), 'GOOGLE_LOGIN_REDIRECT_URI', 'a host')
  identityRefused(clientLines('[vars]', `SOME_NEW_SETTING = "${host}"`), 'SOME_NEW_SETTING', 'a host')
  identityRefused(clientLines(`routes = [{ pattern = "${host}/*", custom_domain = true }]`), 'pattern', 'a host')
  identityRefused(clientLines('[[routes]]', `zone_name = "${host}"`), 'zone_name', 'a host')
  identityRefused(clientLines('routes = [', `  "${host}/api/*",`, ']'), 'routes', 'a host')
})

realCase('the first shop\'s route pattern is refused', real.route, () => {
  identityRefused(clientLines('[[routes]]', `pattern = "${real.route}"`), 'pattern', 'a host')
})

realCase('the first shop\'s error-tracking address is refused: whole, and its host under another project', real.dsn, () => {
  identityRefused(clientLines('[vars]', `SENTRY_DSN = "${real.dsn}"`), 'SENTRY_DSN', 'a host')
  identityRefused(clientLines('[env.x.vars]', `SENTRY_DSN = "https://madeupkey@${hostOf(real.dsn)}/1"`), 'SENTRY_DSN', 'a host')
})

realCase('the Drive client id may be shared, under its own key only, and the plan says so', real.drive, () => {
  const result = identityAccepted(clientLines('[vars]', `GOOGLE_DRIVE_CLIENT_ID = "${real.drive}"`), 'the Drive client id')
  assert.ok(result.stdout.split('\n').filter((l) => l === DRIVE_NOTICE).length === 1, 'the plan carries the notice once')
  assert.ok(result.stdout.startsWith('PLAN ONLY.'), 'still the plan')
  identityRefused(clientLines('[vars]', `OTHER_CLIENT_ID = "${real.drive}"`), 'OTHER_CLIENT_ID', 'a Google client id')
})

const OWN_VALUES = {
  GOOGLE_DRIVE_CLIENT_ID: '111-madeupdrive.apps.googleusercontent.com',
  GOOGLE_LOGIN_CLIENT_ID: '222-madeuplogin.apps.googleusercontent.com',
}
// Built from parts: a literal address at a real provider could be a stranger's mailbox.
const MAIL_DOMAIN = ['gmail', 'com'].join('.')
const OWN_MAIL = `no-reply-made-up@${MAIL_DOMAIN}`
const CLIENT_MAIL = `no-reply-other-made-up@${MAIL_DOMAIN}`
fs.appendFileSync(path.join(STAND_IN, 'cloudflare', 'wrangler.toml'), [
  'routes = [',
  '  "array-only.first.test/*",',
  '  { pattern = "*.pattern-only.first.test/*", zone_name = "zone-only.first.test" }',
  ']',
  '[vars]',
  `SENDER = "First Shop <${OWN_MAIL}>"`,
  'API = "https://api.resend.com/emails"',
  'SIGN_IN_PAGE = "https://accounts.google.com/o/oauth2/v2/auth"',
  'PAGE = "https://first-shop.first-account.workers.dev"',
  ...Object.entries(OWN_VALUES).map(([key, value]) => `${key} = "${value}"`),
  '',
].join('\n'))

fs.appendFileSync(path.join(STAND_IN, 'cloudflare', 'wrangler.free.toml'), '[[routes]]\npattern = "table-pattern.first.test/*"\nzone_name = "table-zone.first.test"\n')

check('route hosts are the first shop\'s identity even when no URL names them', () => {
  for (const host of ['array-only.first.test', 'pattern-only.first.test', 'zone-only.first.test', 'table-pattern.first.test', 'table-zone.first.test']) {
    identityRefused(clientLines('[vars]', `URL = "https://${host}/x"`), 'URL', 'a host', STAND_IN_PROVISION)
  }
})

check('a public mail provider, a public platform host and another workers.dev name are not the first shop', () => {
  identityRefused(clientLines('[vars]', `SENDER = "${OWN_MAIL}"`), 'SENDER', 'an email address', STAND_IN_PROVISION)
  identityRefused(clientLines('[vars]', 'PAGE = "https://first-shop.first-account.workers.dev/x"'), 'PAGE', 'a host', STAND_IN_PROVISION)
  identityAccepted(clientLines(
    '[vars]',
    `SENDER = "Client Two <${CLIENT_MAIL}>"`,
    'API = "https://api.resend.com/emails"',
    'SIGN_IN_PAGE = "https://accounts.google.com/o/oauth2/v2/auth"',
    'PAGE = "https://client-two.first-account.workers.dev"',
  ), 'shared platforms', STAND_IN_PROVISION)
})

check('a client file with its own values is accepted, and a commented-out value of the first shop configures nothing', () => {
  const result = identityAccepted(clientLines(
    '[[routes]]',
    'pattern = "shop.client-two.test/*"',
    'zone_name = "client-two.test"',
    '[vars]',
    'RESEND_FROM_EMAIL = "Client Two <hello@client-two.test>"',
    'BUSINESS_OS_PUBLIC_URL = "https://shop.client-two.test"',
    'SENTRY_DSN = "https://madeupkey@errors.client-two.test/1"',
    'GOOGLE_LOGIN_CLIENT_ID = "333-clienttwo.apps.googleusercontent.com"',
    `GOOGLE_DRIVE_CLIENT_ID = "444-clienttwo.apps.googleusercontent.com" # was "${OWN_MAIL}"`,
    `# GOOGLE_LOGIN_CLIENT_ID = "${OWN_VALUES.GOOGLE_LOGIN_CLIENT_ID}"`,
  ), 'own values', STAND_IN_PROVISION)
  assert.ok(!result.stdout.includes('NOTICE:'), 'no notice for a client\'s own Drive client')
})

check('the Drive exception never covers the sign-in client id', () => {
  identityRefused(clientLines('[vars]', `GOOGLE_DRIVE_CLIENT_ID = "${OWN_VALUES.GOOGLE_LOGIN_CLIENT_ID}"`), 'GOOGLE_DRIVE_CLIENT_ID', 'a Google client id', STAND_IN_PROVISION)
  identityRefused(clientLines('[vars]', `GOOGLE_LOGIN_CLIENT_ID = "${OWN_VALUES.GOOGLE_DRIVE_CLIENT_ID}"`), 'GOOGLE_LOGIN_CLIENT_ID', 'a Google client id', STAND_IN_PROVISION)
  const result = identityAccepted(clientLines('[vars]', `GOOGLE_DRIVE_CLIENT_ID = "${OWN_VALUES.GOOGLE_DRIVE_CLIENT_ID}"`), 'the shared Drive client', STAND_IN_PROVISION)
  assert.ok(result.stdout.includes(DRIVE_NOTICE), 'the notice')
})

const ORG_KEY = /ORGANIZATION|ORGANISATION|SHOP_NAME|MEMBERSHIP_PREFIX/i
const ORG_KIND = 'the organisation name or address word'
const realOrg = ownPairs.filter((p) => ORG_KEY.test(p.key) && p.value.trim())

realCase('the first shop\'s organisation name and address word are refused under any key that names an organisation or shop', realOrg.length, () => {
  for (const { key, value } of realOrg) {
    identityRefused(clientLines('[vars]', `${key} = "${value}"`), key, ORG_KIND)
    identityRefused(clientLines('[env.x.vars]', `NEW_SHOP_NAME = "  ${value.toUpperCase()} "`), 'NEW_SHOP_NAME', ORG_KIND)
  }
})

fs.appendFileSync(path.join(STAND_IN, 'cloudflare', 'wrangler.toml'), 'BUSINESS_OS_ORGANIZATION_NAME = "First Shop Co"\nMEMBERSHIP_PREFIX = "fsc"\nSHOP_NAME = ""\n')

check('organisation keys are taken by pattern; Worker names, binding names, other keys and empty values are not compared', () => {
  for (const key of ['BUSINESS_OS_ORGANIZATION_SLUG', 'ORGANISATION_TITLE', 'PUBLIC_SHOP_NAME', 'MEMBERSHIP_PREFIX']) {
    identityRefused(clientLines('[vars]', `${key} = " first shop CO "`), key, ORG_KIND, STAND_IN_PROVISION)
  }
  identityRefused(clientLines('vars = { BUSINESS_OS_ORGANIZATION_SLUG = "FSC" }'), 'BUSINESS_OS_ORGANIZATION_SLUG', ORG_KIND, STAND_IN_PROVISION)
  identityAccepted(clientLines(
    'name = "fsc"',
    '[[kv_namespaces]]',
    'binding = "fsc"',
    '[vars]',
    'NOTE = "First Shop Co"',
    'SHOP_NAME = ""',
    'BUSINESS_OS_ORGANIZATION_NAME = "Client Two"',
    'BUSINESS_OS_ORGANIZATION_SLUG = "fsc-two"',
  ), 'own names', STAND_IN_PROVISION)
})

const realParentHost = [real.url && hostOf(real.url), real.route?.split('/')[0].replace(/^\*\./, '')]
  .find((host) => host && host.includes('.') && !host.endsWith('workers.dev'))

realCase('a subdomain of the first shop\'s own host is refused', realParentHost, () => {
  identityRefused(clientLines('[vars]', `BUSINESS_OS_PUBLIC_URL = "https://client-two.${realParentHost}"`), 'BUSINESS_OS_PUBLIC_URL', 'a host')
  identityRefused(clientLines('[[routes]]', `pattern = "deep.client-two.${realParentHost.toUpperCase()}/*"`), 'pattern', 'a host')
})

check('a host under an own host is refused; a lookalike and a name under a workers.dev host are not', () => {
  for (const host of ['client-two.array-only.first.test', 'deep.client-two.zone-only.first.test']) {
    identityRefused(clientLines('[vars]', `URL = "https://${host}/x"`), 'URL', 'a host', STAND_IN_PROVISION)
  }
  identityRefused(clientLines('[vars]', 'SENDER = "hello@mail.pattern-only.first.test"'), 'SENDER', 'a host', STAND_IN_PROVISION)
  identityAccepted(clientLines(
    '[vars]',
    'URL = "https://notarray-only.first.test"',
    'PAGE = "https://client-two.first-shop.first-account.workers.dev"',
  ), 'lookalikes', STAND_IN_PROVISION)
})

check('the parent of an own subdomain is accepted: the registrable part cannot be known', () => {
  identityAccepted(clientLines('[vars]', 'URL = "https://first.test"'), 'the parent host', STAND_IN_PROVISION)
})

const refusal = (...lines) => realRun(clientLines(...lines), STAND_IN_PROVISION).stderr

check('a host refusal asks for the client\'s own address and never offers leaving the key out; mail and sign-in do', () => {
  for (const line of ['URL = "https://array-only.first.test"', 'pattern = "zone-only.first.test/*"', 'SENTRY_DSN = "https://madeupkey@pattern-only.first.test/1"']) {
    const message = refusal('[vars]', line)
    assert.ok(message.includes('A new client sets its own address here.') && !message.includes('leaves the key out'), message)
  }
  for (const line of [`SENDER = "${OWN_MAIL}"`, `GOOGLE_LOGIN_CLIENT_ID = "${OWN_VALUES.GOOGLE_LOGIN_CLIENT_ID}"`]) {
    assert.ok(refusal('[vars]', line).includes(', or leaves the key out.'), line.split(' ')[0])
  }
})

check('a # inside quotes is part of the value, not the start of a comment', () => {
  for (const line of [`NOTE = "ref # ${OWN_MAIL}"`, `NOTE = 'ref # ${OWN_MAIL}' # theirs`]) {
    identityRefused(clientLines('[vars]', line), 'NOTE', 'an email address', STAND_IN_PROVISION)
  }
})

check('a lower-case or mixed-case key still names the organisation', () => {
  for (const key of ['business_os_organization_name', 'Shop_Name', 'Membership_Prefix']) {
    identityRefused(clientLines('[vars]', `${key} = "First Shop Co"`), key, ORG_KIND, STAND_IN_PROVISION)
  }
})

// Built from parts, like every address here that could be mistaken for a mailbox.
fs.appendFileSync(path.join(STAND_IN, 'cloudflare', 'wrangler.free.toml'), `[vars]\nREPLY_TO = "${['hello', 'mail-only.first.test'].join('@')}"\n`)

check('an own mail domain counts as an own host, a public mail provider does not', () => {
  for (const host of ['mail-only.first.test', 'client-two.mail-only.first.test']) {
    identityRefused(clientLines('[vars]', `URL = "https://${host}/x"`), 'URL', 'a host', STAND_IN_PROVISION)
    identityRefused(clientLines('[[routes]]', `pattern = "${host}/*"`), 'pattern', 'a host', STAND_IN_PROVISION)
  }
  identityAccepted(clientLines('[vars]', `URL = "https://${MAIL_DOMAIN}"`), 'a public provider', STAND_IN_PROVISION)
})

check('a value in a table header is named as such, not as the key above it', () => {
  const above = 'BUSINESS_OS_ORGANIZATION_NAME = "Client Two"'
  for (const header of ['[env."array-only.first.test".vars]', '  [[env."array-only.first.test".routes]]']) {
    identityRefused(clientLines('[vars]', above, header), 'a table header', 'a host', STAND_IN_PROVISION)
  }
  // A line that starts with [ inside an open array is still that array's value.
  identityRefused(clientLines('LIST = [', '  [ "https://array-only.first.test" ],', ']'), 'LIST', 'a host', STAND_IN_PROVISION)
})

check('no refusal and no plan printed any value of this repository\'s own files', () => {
  assert.ok(identityCases > 0, 'every identity case was skipped: nothing here was proven against the real files')
  const values = [real.sender, senderAddress, PUBLIC_MAIL.test(senderDomain || '') ? null : senderDomain, real.login, real.drive, real.url, real.url && hostOf(real.url), real.dsn, real.dsn && hostOf(real.dsn), real.route, ...realOrg.map((p) => p.value.trim())]
    .filter(Boolean).map((v) => v.toLowerCase())
  assert.ok(values.length > 0 && outputs.length > 0)
  values.forEach((value, i) => assert.ok(!outputs.some((o) => o.toLowerCase().includes(value)), `own value number ${i} appeared in the script's output`))
})

console.log(`\n${passed} checks passed`)
