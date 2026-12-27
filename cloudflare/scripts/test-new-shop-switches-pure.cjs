'use strict'
// A new shop starts with read switches stored: the set-up writes the system_flags row `read_switches` in the form
// lib/readSwitches.ts reads and the flip tools write. A name that is absent from the row is OFF, so the set-up names
// every known switch with the state a new shop gets (NEW_SHOP_SWITCHES in harness/client_baseline.cjs).
//
// Held here:
//   1. the list names every known switch once, in the known order, with a reason, and no unknown one
//   2. a provisioned shop reads back through the real functions of readSwitches.ts: state, rate, epoch
//   3. the stored text is the Worker's own canonical form, and the real flip tools accept it as the version to change
//   4. a database that already holds anything is refused and left byte for byte alone
//   5. the printed remote plan stamps the same row
//   6. with those switches on, a new shop with no product and then one product answers on every switched path
//
// Run: node scripts/test-new-shop-switches-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')
const Database = require('better-sqlite3')
const base = require('./harness/client_baseline.cjs')
const d1compat = require('./harness/d1compat.cjs')
const { MIGRATIONS_DIR } = require('./harness/migration_sql.cjs')

const ROOT = path.join(__dirname, '..', '..')
const SRC = path.join(ROOT, 'cloudflare', 'src')
const PROVISION = path.join(ROOT, 'ops', 'scripts', 'client', 'provision-database.mjs')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bos-new-shop-'))
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))

let passed = 0
async function check(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) {
    process.exitCode = 1
    console.error(`FAIL ${name}\n  ${String(error?.stack || error).split('\n').slice(0, 12).join('\n  ')}`)
  }
}

const moduleCache = new Map()
function loadSrc(rel) {
  if (moduleCache.has(rel)) return moduleCache.get(rel).exports
  const mod = { exports: {} }
  moduleCache.set(rel, mod)
  const file = path.join(SRC, rel)
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: file })
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => {
    if (!id.startsWith('.')) return require(id)
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), id))
    if (resolved === 'lib/db') return { getDb: (env) => env.DB }
    if (resolved === 'lib/analytics') return { recordAnalytics() {} }
    return loadSrc(`${resolved}.ts`)
  }, mod)
  return mod.exports
}
const switches = loadSrc('lib/readSwitches.ts')

// What the running shop runs on, written out here so that a changed list is seen as a changed decision.
const ON = ['report_atomic', 'report_atomic_long', 'ic_simple', 'ic_wired', 'catalog_ranked_scope', 'ic_lot_counts', 'products_typed_order_js']
const expectedState = (name) => (ON.includes(name) ? { state: 'on', rate: 0 } : name === 'governor' ? { state: 'shadow', rate: 0.1 } : { state: 'off', rate: 0 })

const run = (...args) => spawnSync(process.execPath, [PROVISION, ...args], { encoding: 'utf8', timeout: 120000, cwd: tmp })
function provisioned(name) {
  const file = path.join(tmp, name)
  const result = run('--local', file)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return file
}
function storedRow(file) {
  const db = new Database(file, { readonly: true })
  try { return db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get()?.value ?? null } finally { db.close() }
}
function openCompat(file) {
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA foreign_keys = OFF')
  raw.limits.exprDepth = 100
  return new d1compat.D1Compat(raw)
}

async function main() {
  await check('the set-up list names every known switch once, in the known order, with a reason', () => {
    const list = base.NEW_SHOP_SWITCHES
    assert.ok(Array.isArray(list), 'harness/client_baseline.cjs exports no NEW_SHOP_SWITCHES list')
    assert.deepEqual(list.map((row) => row[0]), [...switches.KNOWN_READ_SWITCHES], 'a switch added to or removed from KNOWN_READ_SWITCHES needs its line in NEW_SHOP_SWITCHES')
    for (const [name, token, why] of list) {
      assert.ok(typeof why === 'string' && why.trim().length >= 5, `${name} has no reason`)
      assert.deepEqual(switches.parseSwitchToken(token), expectedState(name), `${name}: ${token}`)
      assert.equal(switches.formatSwitchToken(switches.parseSwitchToken(token)), token, `${name}: ${token} is not the stored spelling`)
    }
  })

  await check('a provisioned shop reads the states, rate and epoch through the real reader', async () => {
    const file = provisioned('read.sqlite')
    const db = openCompat(file)
    try {
      const store = switches.createReadSwitchStore({ ttlMs: 60000 })
      const env = { DB: db }
      for (const name of switches.KNOWN_READ_SWITCHES) {
        const reading = await store.read(env, name)
        assert.deepEqual({ state: reading.state, rate: reading.rate }, expectedState(name), name)
        assert.equal(reading.epoch, 1, 'epoch')
        assert.equal(reading.on, ON.includes(name), name)
      }
    } finally { db.db.close() }
  })

  await check('the stored text is exactly what the Worker would write for the same states', () => {
    const value = storedRow(provisioned('canonical.sqlite'))
    const parsed = switches.parseReadSwitches(value)
    assert.equal(parsed.setBy, null, 'set by the set-up, no account')
    assert.ok(!Number.isNaN(Date.parse(parsed.setAt)), 'set_at')
    assert.equal(switches.serializeReadSwitches(value, { name: 'probe', entry: parsed.switches.probe }, { epoch: 1, setAt: parsed.setAt, setBy: 0 }), value)
  })

  await check('the ops flip task reads the new row, flips one switch and leaves the others', async () => {
    const tool = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'ops-read-switch.mjs')).href)
    const guard = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'ops-sql-guard.mjs')).href)
    const file = provisioned('flip.sqlite')
    const db = new Database(file)
    try {
      const d1 = async (sql) => {
        const sets = []
        db.exec('BEGIN')
        try {
          let statement = ''
          const statements = []
          for (const part of guard.scanSql(sql)) {
            if (part.type !== 'code') { statement += part.type === 'string' || part.type === 'ident' ? part.text : ' '; continue }
            const pieces = part.text.split(';')
            statement += pieces[0]
            for (const piece of pieces.slice(1)) { statements.push(statement.trim()); statement = piece }
          }
          statements.push(statement.trim())
          for (const text of statements.filter(Boolean)) {
            const prepared = db.prepare(text)
            let results = []
            let changes = 0
            if (prepared.reader) results = prepared.all()
            else changes = prepared.run().changes
            sets.push({ results, success: true, meta: { changes, rows_written: changes, rows_read: results.length, duration: 0.1 } })
          }
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          return { code: 1, stdout: JSON.stringify({ error: { text: String(error.message) } }), stderr: '', timedOut: false }
        }
        return { code: 0, stdout: JSON.stringify(sets), stderr: '', timedOut: false }
      }
      const result = await tool.runTask({ apply: true, rawInput: 'ic_simple=off', allowList: [...tool.loadSwitchNames()], d1, context: { runId: '1', commit: 'abcdef1' } })
      assert.equal(result.ok, true, JSON.stringify(result.report.problems))
      const after = switches.parseReadSwitches(db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get().value)
      assert.equal(after.epoch, 2)
      for (const name of switches.KNOWN_READ_SWITCHES) assert.deepEqual(after.switches[name], name === 'ic_simple' ? { state: 'off', rate: 0 } : expectedState(name), name)
      assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action = 'read_switch_set'").get().n, 1)
    } finally { db.close() }
  })

  await check('the admin flip statements accept the new row as the version they change', async () => {
    const file = provisioned('admin.sqlite')
    const db = openCompat(file)
    try {
      const expected = db.db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get().value
      const current = switches.parseReadSwitches(expected)
      const value = switches.serializeReadSwitches(expected, { name: 'products_parent_seek', entry: switches.parseFlipState('on') }, { epoch: current.epoch + 1, setAt: '2027-01-01T00:00:00.000Z', setBy: 1 })
      await db.batch(switches.buildFlipStatements({ record: { sql: "INSERT INTO audit_logs (action, entity) SELECT 'read_switch_set', 'read_switch'", params: {} }, value, expected, off: false }))
      assert.equal(db.db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get().value, value)
    } finally { db.db.close() }
  })

  await check('a database that already holds a shop is refused and left byte for byte alone', () => {
    const withRow = provisioned('filled.sqlite')
    let db = new Database(withRow)
    db.exec("INSERT INTO branches (name) VALUES ('Probe Branch')")
    db.close()
    // A shop from before this row existed: everything but the row, so a re-run must not add one.
    const without = provisioned('older.sqlite')
    db = new Database(without)
    db.exec("DELETE FROM system_flags WHERE key = 'read_switches'")
    db.close()
    for (const file of [withRow, without]) {
      const before = fs.readFileSync(file)
      const again = run('--local', file)
      assert.notEqual(again.status, 0, 'refused')
      assert.match(again.stderr, /refusing to provision: the database is not empty/)
      assert.ok(fs.readFileSync(file).equals(before), `${path.basename(file)} changed`)
    }
    assert.equal(storedRow(without), null)
  })

  await check('provisioning stays all or nothing with the row: a failure leaves the database empty', () => {
    const built = base.buildBaseline()
    const row = base.newShopSwitchRow('2027-01-01T00:00:00.000Z')
    for (const [label, options] of [
      ['an extra row in the baseline', { baselineSql: `${built.text}\nINSERT INTO system_flags (key, value) VALUES ('stray', '1');`, switchRow: row }],
      ['the row already in the baseline', { baselineSql: `${built.text}\nINSERT INTO system_flags (key, value) VALUES ('read_switches', '{}');`, switchRow: row }],
      // Same number of rows, another value: a count alone would let it through.
      ['a seed with another value', { baselineSql: built.text.replace("'stock_schema_receipt_boundary', '0'", "'stock_schema_receipt_boundary', '7'"), switchRow: row }],
    ]) {
      const db = new Database(':memory:')
      try {
        assert.throws(() => base.provision(db, { stampNames: built.stampNames, expectedFingerprint: built.fingerprint, ...options }), Error, label)
        assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").get().n, 0, `${label}: not rolled back`)
      } finally { db.close() }
    }
  })

  await check('the remote plan writes the same row with the stamp, in one file', () => {
    const stamp = run('--emit-stamp-sql')
    assert.equal(stamp.status, 0, stamp.stderr)
    const built = base.buildBaseline()
    const db = new Database(':memory:')
    try {
      db.exec(built.text)
      db.exec(stamp.stdout)
      const value = db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get()?.value
      assert.ok(value, 'the stamp file writes no read_switches row')
      const parsed = switches.parseReadSwitches(value)
      assert.equal(parsed.epoch, 1)
      for (const name of switches.KNOWN_READ_SWITCHES) assert.deepEqual(parsed.switches[name], expectedState(name), name)
      assert.equal(db.prepare('SELECT COUNT(*) n FROM d1_migrations').get().n, built.stampNames.length)
    } finally { db.close() }
  })

  // A file handed to a person goes wherever it is sent. It is sent here statement by statement with no surrounding
  // transaction (db.exec stops at the first error), so only what stands before the refusal could ever be written.
  const snapshot = (db) => JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]))
  const flipped = JSON.stringify({ epoch: 7, set_at: '2027-01-01T00:00:00.000Z', set_by: 1, switches: { ic_simple: 'off', governor: 'on' } })
  const filledShops = () => {
    const setFlags = `UPDATE system_flags SET value = '${flipped}' WHERE key = 'read_switches';`
    const branch = "INSERT INTO branches (name) VALUES ('Probe Branch');"
    return Object.entries({
      'a shop with a branch and its own switches': branch + setFlags,
      'the same without a ledger': `${branch}${setFlags} DROP TABLE d1_migrations;`,
      'only an account, no ledger': "INSERT INTO users (username, name, password) VALUES ('probe', 'Probe', 'x'); DROP TABLE d1_migrations; DELETE FROM system_flags WHERE key = 'read_switches';",
      'no stock_schema_epoch key, no ledger': `${branch} DELETE FROM system_flags WHERE key IN ('stock_schema_epoch', 'read_switches'); DROP TABLE d1_migrations;`,
      // Nothing for the first line to see: the ledger's and the row's own keys are what refuse here.
      'set up, a switch flipped, nothing entered yet': setFlags,
      'only a product, no ledger': (db) => {
        require('./harness/seed-stock-fixture.cjs').seedStockFixture(db, () => db.exec("INSERT INTO products (name) VALUES ('Probe Product')"))
        db.exec("DROP TABLE d1_migrations; DELETE FROM system_flags WHERE key = 'read_switches';")
      },
    }).map(([label, fill], index) => {
      const file = provisioned(`sent-${index}-${Math.random().toString(36).slice(2, 8)}.sqlite`)
      const db = new Database(file)
      try { if (typeof fill === 'function') fill(db); else db.exec(fill) } finally { db.close() }
      return { label, file }
    })
  }
  let shops = null
  /** The labels of the filled shops the file did not leave alone. */
  const notRefused = (sql) => {
    shops ||= filledShops()
    return shops.filter(({ file }) => {
      const copy = `${file}.copy`
      fs.copyFileSync(file, copy)
      const db = new Database(copy)
      try {
        const before = snapshot(db)
        let refused = false
        try { db.exec(sql) } catch { refused = true }
        return !refused || snapshot(db) !== before
      } finally { db.close() }
    }).map((shop) => shop.label)
  }
  const stampText = () => {
    const stamp = run('--emit-stamp-sql')
    assert.equal(stamp.status, 0, stamp.stderr)
    return stamp.stdout
  }

  await check('the stamp file refuses a filled shop by itself and leaves every row', () => {
    assert.deepEqual(notRefused(stampText()), [])
  })

  await check('the cases above do see a file that overwrites, and a file without its first line', () => {
    const lines = stampText().trim().split('\n')
    const overwriting = lines.map((line) => line.replace(/^INSERT INTO d1_migrations/, 'INSERT OR IGNORE INTO d1_migrations')
      .replace(/^(INSERT INTO system_flags \(key, value, updated_at\) VALUES \('read_switches'.*\));$/, '$1 ON CONFLICT(key) DO UPDATE SET value = excluded.value;')).join('\n')
    assert.match(overwriting, /ON CONFLICT\(key\) DO UPDATE/)
    assert.deepEqual(notRefused(overwriting), ['set up, a switch flipped, nothing entered yet'])
    assert.match(lines[0], /setup_refused_shop_not_empty/, 'the refusal is the first statement')
    assert.ok(notRefused(lines.slice(1).join('\n')).includes('the same without a ledger'))
    const productsUnseen = lines[0].replace(' OR EXISTS (SELECT 1 FROM products)', '')
    assert.notEqual(productsUnseen, lines[0])
    assert.deepEqual(notRefused([productsUnseen, ...lines.slice(1)].join('\n')), ['only a product, no ledger'])
  })

  const verifyFlags = (db) => {
    const saved = path.join(tmp, 'flags.json')
    fs.writeFileSync(saved, JSON.stringify([{ results: db.prepare('SELECT key, value FROM system_flags').all(), success: true }]))
    return run('--verify-flags-json', saved)
  }

  await check('a stamp file cut before its last line is noticed, and the row can be written alone, once', () => {
    const built = base.buildBaseline()
    const db = new Database(':memory:')
    try {
      db.exec(built.text)
      db.exec(stampText().trim().split('\n').slice(0, -1).join('\n'))
      const missing = verifyFlags(db)
      assert.equal(missing.status, 1, missing.stdout)
      assert.match(missing.stderr, /MISMATCH[\s\S]*read_switches is missing/)
      const alone = run('--emit-switches-sql')
      assert.equal(alone.status, 0, alone.stderr)
      const lines = alone.stdout.trim().split('\n')
      assert.equal(lines.length, 2, 'the refusal and the row')
      assert.equal(lines[0], stampText().split('\n')[0])
      db.exec(alone.stdout)
      const repaired = verifyFlags(db)
      assert.equal(repaired.status, 0, repaired.stderr)
      assert.match(repaired.stdout, /^MATCH/)
      db.prepare("UPDATE system_flags SET value = ? WHERE key = 'read_switches'").run(flipped)
      const differs = verifyFlags(db)
      assert.equal(differs.status, 1)
      assert.match(differs.stderr, /read_switches differs: .*ic_simple/)
      assert.throws(() => db.exec(alone.stdout), /UNIQUE/, 'an existing row is never overwritten')
      assert.equal(db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get().value, flipped)
      db.exec("DELETE FROM system_flags WHERE key = 'stock_schema_epoch'")
      assert.match(verifyFlags(db).stderr, /stock_schema_epoch is missing/)
    } finally { db.close() }
    assert.deepEqual(notRefused(run('--emit-switches-sql').stdout), [], 'the row alone refuses a filled shop too')
  })

  await check('the flags check reports every key a new shop does not have', () => {
    const db = new Database(provisioned('used.sqlite'))
    try {
      assert.equal(verifyFlags(db).status, 0)
      db.exec("INSERT INTO system_flags (key, value) VALUES ('data_epoch', 'x'), ('maintenance', '{}')")
      const used = verifyFlags(db)
      assert.equal(used.status, 1, used.stdout)
      assert.equal(used.stdout, '')
      assert.deepEqual(used.stderr.trim().split('\n'), ['MISMATCH', 'data_epoch is extra', 'maintenance is extra'])
    } finally { db.close() }
  })

  await check('a failed or empty read says so and nothing else', () => {
    const saved = path.join(tmp, 'unread.json')
    for (const text of ['[{"results":[],"success":true}]', '{"error":{"text":"request failed"}}', '', 'x not json', '[{"results":[{"name":"branches"}]}]']) {
      fs.writeFileSync(saved, text)
      const result = run('--verify-flags-json', saved)
      assert.equal(result.status, 1, text)
      assert.equal(result.stdout, '', text)
      assert.equal(result.stderr.trim(), 'the read failed: no rows', text)
    }
  })

  await check('the local way refuses a database with rows still in its write-ahead log, without touching a byte', () => {
    const source = provisioned('wal-source.sqlite')
    const file = path.join(tmp, 'wal.sqlite')
    const writer = new Database(source)
    try {
      writer.pragma('journal_mode = WAL')
      writer.pragma('wal_autocheckpoint = 0')
      writer.exec("INSERT INTO branches (name) VALUES ('Probe Branch')")
      // Copied while open: the row is only in the log, as after a process that stopped without closing.
      fs.copyFileSync(source, file)
      fs.copyFileSync(`${source}-wal`, `${file}-wal`)
    } finally { writer.close() }
    const before = [fs.readFileSync(file), fs.readFileSync(`${file}-wal`)]
    const again = run('--local', file)
    assert.notEqual(again.status, 0)
    assert.match(again.stderr, /refusing to provision: the database is not empty/)
    assert.ok(fs.readFileSync(file).equals(before[0]), 'the database file changed')
    assert.ok(fs.existsSync(`${file}-wal`) && fs.readFileSync(`${file}-wal`).equals(before[1]), 'the log changed')
  })

  await check('the list tells what the two switches that differ by plan do on Free', () => {
    const why = Object.fromEntries(base.NEW_SHOP_SWITCHES.map(([name, , reason]) => [name, reason]))
    assert.match(why.governor, /Free.*Telegram.*70, 85 and 95/)
    assert.match(why.products_typed_order_js, /processor time.*Free.*thousands of products/)
  })

  await check('a new shop answers on every switched path, empty and then with one product', async () => {
    const file = provisioned('serving.sqlite')
    const built = base.buildBaseline()
    let db = new Database(file)
    const before = db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get()?.value
    base.applyPending(db, base.chainFiles().filter((n) => !built.stampNames.includes(n)).map((name) => ({ name, sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8') })))
    assert.equal(db.prepare("SELECT value FROM system_flags WHERE key = 'read_switches'").get()?.value, before, 'the migrations after the baseline leave the row as set')
    db.close()
    // The route harness opens its own in-memory database; hand it this shop instead, before it is required.
    d1compat.openDb = () => openCompat(file)
    const { createInvApp } = require('./harness/inv-app.cjs')
    const app = createInvApp({ mount: { '/api/inventory-checks/products': 'routes/inventoryCheckProducts.ts', '/api/inventory-checks': 'routes/inventoryChecks.ts', '/api/products': 'routes/products.ts' } })
    // Free is the plan with the tighter paths; nothing below clears a cache, so a stale answer shows.
    app.env.PLAN_TIER = 'free'
    try {
      const reads = async (productCount) => {
        const get = async (url) => {
          const response = await app.get(url)
          assert.equal(response.status, 200, `${url}: ${response.status} ${response.text.slice(0, 300)}`)
          return response.json
        }
        const logged = []
        const original = console.error
        console.error = (...args) => { logged.push(args.join(' ')) }
        try {
          assert.equal((await get('/api/inventory-checks/products?page=1&pageSize=20')).items.length, productCount)
          const wired = await get('/api/inventory-checks/list?branchId=1&page=1&pageSize=20')
          assert.equal(wired.wired, true)
          assert.equal(wired.items.length, productCount)
          assert.equal(wired.capabilities.lotCounts, true)
          assert.equal((await get('/api/products/search?page=1&pageSize=20')).items.length, productCount)
          assert.equal((await get('/api/products/search?rankIds=1,2&page=1&pageSize=20')).items.length, productCount)
          const analytics = app.load('lib/salesAnalytics.ts')
          await analytics.readSalesReportSnapshot(app.env, {}, true)
          await analytics.getSalesTotals(app.env, {})
          const governor = app.load('lib/readBudgetCount.ts')
          const counter = governor.createGovernorCounter({ startMode: 'shadow' })
          counter.note(10, 1)
          await counter.flush({ DB: { prepare: (sql) => ({ bind: (...values) => ({ all: async () => { const rows = app.raw.db.prepare(sql).all(...values); return { results: rows, meta: {} } } }) }) } })
          assert.ok(app.raw.db.prepare('SELECT COUNT(*) n FROM quota_usage').get().n > 0, 'the governor wrote no count')
        } finally { console.error = original }
        assert.deepEqual(logged, [], 'a path fell back or failed')
        for (const name of ['ic_simple', 'ic_wired', 'ic_lot_counts', 'catalog_ranked_scope', 'products_typed_order_js']) {
          assert.equal((await app.load('lib/readSwitches.ts').readSwitchState(app.env, name)).on, true, name)
        }
      }
      await reads(0)
      const created = await app.send('POST', '/api/products', { name: 'Probe Product' })
      assert.ok(created.status < 300, `create: ${created.status} ${created.text.slice(0, 300)}`)
      await reads(1)
    } finally { app.raw.db.close() }
  })

  console.log(`\n${passed} checks passed${process.exitCode ? ', some FAILED' : ''}`)
}

main().catch((error) => { console.error(error); process.exit(1) })
