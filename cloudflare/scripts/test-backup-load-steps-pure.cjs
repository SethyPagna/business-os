'use strict'
// The order and the refusals of the backup-load tool (ops/scripts/ops-backup-load.mjs) against a stand-in for its local
// Worker, and the lines the tool runs after a restore (src/lib/backupLoad.ts AFTER_LOAD_SQL) on a real database. No workerd;
// the whole road is test-backup-load-native.cjs.
// Run: node scripts/test-backup-load-steps-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { migrated, permitted, TOKEN, TURSO_URL } = require('./harness/db_copy_world.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { d1Over } = require('./harness/db_backend_world.cjs')
const { bundleRoutes, openWorld } = require('./harness/restore_world.cjs')

const ROOT = path.resolve(__dirname, '..')
const READ = { createdAt: '2026-12-28T18:30:00.000Z', tables: { customers: 3, sales: 2 }, restored: ['customers', 'sales'], organizations: [1], organizationGroups: [1], refusal: null }
const job = (rows = READ.tables, more = {}) => ({ tables: Object.entries(rows).map(([name, n]) => ({ name, rows: n, verified: true })), figures: [{ name: 'customers', same: true }], failure: null, ...more })

/** A local Worker that answers what it is told and keeps what it was asked. */
function fake({ read = READ, local = READ.tables, empty = [true, true], steps = ['more', 'verified'], finished = job(), answers = {} } = {}) {
  const asked = []
  const emptiness = [...empty]
  const outcomes = [...steps]
  return {
    asked,
    put: () => asked.push('put'),
    async ask(action) {
      asked.push(action)
      if (answers[action]?.length) return answers[action].shift()
      if (action === 'target') return { empty: emptiness.shift() }
      if (action === 'read') return read
      if (action === 'load') return { ...read, local }
      if (action === 'step') return { outcome: outcomes.shift() }
      if (action === 'job') return finished
      return {}
    },
  }
}

async function main() {
  const tool = await import(pathToFileURL(path.join(ROOT, '..', 'ops', 'scripts', 'ops-backup-load.mjs')).href)
  const run = async (world, apply = true) => {
    const out = await tool.loadBackup({ world, apply, pause: async () => {}, readFile: async () => { world.asked.push('file'); return new Uint8Array(3) } })
    return { out, asked: world.asked.join(' '), code: out.detail.refusal?.code }
  }

  const good = await run(fake())
  assert.equal(good.out.ok, true, good.code)
  assert.equal(good.asked, 'target file put read load target create step step job lift')
  console.log('PASS the order: empty, file, read, load, empty again, copy, compare, lift')

  const dry = await run(fake(), false)
  assert.deepEqual([dry.out.ok, dry.asked], [true, 'file put read'])
  console.log('PASS a dry run only reads')

  const filled = await run(fake({ empty: [false] }))
  assert.deepEqual([filled.out.ok, filled.code, filled.asked], [false, 'target_not_empty', 'target'])
  const late = await run(fake({ empty: [true, false] }))
  assert.deepEqual([late.out.ok, late.code, late.asked], [false, 'target_not_empty', 'target file put read load target'])
  console.log('PASS a filled target is refused before the file is read, and again before the first write')

  for (const apply of [true, false]) {
    const two = await run(fake({ read: { ...READ, organizations: [1, 2] } }), apply)
    assert.deepEqual([two.out.ok, two.code, two.asked.includes('load')], [false, 'organization_ids_differ', false])
  }
  console.log('PASS two organisation ids stop the load and the dry run')

  for (const apply of [true, false]) {
    const bad = await run(fake({ read: { ...READ, refusal: { error: 'restore_newer_version' } } }), apply)
    assert.deepEqual([bad.out.ok, bad.code, bad.asked.includes('load')], [false, 'restore_newer_version', false])
  }
  console.log('PASS a file the app refuses is not loaded')

  for (const [name, local, finished] of [
    ['the local database holds fewer rows than the file', { customers: 2, sales: 2 }, job()],
    ['the new database holds fewer rows than the file', READ.tables, job({ customers: 3, sales: 1 })],
    ['a figure differs', READ.tables, job(READ.tables, { figures: [{ name: 'sales', same: false }] })],
  ]) {
    const unequal = await run(fake({ local, finished }))
    assert.deepEqual([unequal.out.ok, unequal.code, unequal.asked.includes('lift')], [false, 'rows_differ', false], name)
  }
  const failed = await run(fake({ steps: ['failed'], finished: job(READ.tables, { failure: { code: 'target_differs' } }) }))
  assert.deepEqual([failed.out.ok, failed.code, failed.asked.includes('lift')], [false, 'target_differs', false])
  console.log('PASS the lock is lifted only when every table, figure and the job agree')

  const lost = await run(fake({ answers: { step: [{ failed: true, error: 'network' }, { failed: true, error: 'outcome_unknown' }] } }))
  assert.equal(lost.out.ok, true, lost.code)
  const broken = await run(fake({ answers: { step: [{ failed: true, error: 'internal' }] } }))
  assert.deepEqual([broken.out.ok, broken.code, broken.asked.includes('lift')], [false, 'internal', false])
  console.log('PASS a lost answer is asked again; any other error stops')

  // A write that lands late makes one step answer stale: look again a minute later, as the app's runner does, not for ever.
  const waited = []
  const later = fake({ steps: ['more', 'stale', 'stale', 'verified'] })
  const went = await tool.loadBackup({ world: later, apply: true, pause: async (ms) => { waited.push(ms) }, readFile: async () => new Uint8Array(3) })
  assert.deepEqual([went.ok, waited], [true, [60_000, 60_000]], JSON.stringify(went.detail.refusal))
  const always = fake({ steps: Array(40).fill('stale') })
  const gave = await run(always)
  assert.deepEqual([gave.out.ok, gave.code, always.asked.filter((action) => action === 'step').length], [false, 'stale', 31])
  console.log('PASS a stale step waits and goes on, at most 30 times')

  const lines = (out) => out.lines.map(([template, values = {}]) => template.replace(/\{(\w+)\}/g, (_, name) => {
    const value = values[name]
    return value && typeof value === 'object' ? Object.getOwnPropertySymbols(value).map((symbol) => value[symbol]).join('') : String(value)
  }))
  const estimate = 'a load writes about 31 rows on Turso; the free month holds 10000000'
  assert.ok(lines((await run(fake(), false)).out).includes(estimate), 'a dry run says what a load will write: records x 6.1')
  console.log('PASS a dry run says the rows a load writes on Turso')

  // The folder of the local database that cannot be deleted does not replace the result.
  for (const ok of [true, false]) {
    const done = await tool.runInWorld(async () => ({ dispose: async () => { throw new Error('EBUSY') } }), async () => ({ ok, lines: [['done']], detail: {} }))
    assert.deepEqual([done.out.ok, done.failure, lines(done.out)], [ok, null, ['done', 'the folder of the local database was not deleted']])
  }
  const stopped = await tool.runInWorld(async () => ({ dispose: async () => { throw new Error('EBUSY') } }), async () => { throw new Error('first') })
  assert.deepEqual([stopped.out.ok, stopped.failure.message], [false, 'first'])
  console.log('PASS a failed clean-up is one line; the result stays')

  Object.assign(process.env, { TURSO_DB_URL: 'libsql://shop', TURSO_MIGRATE_TOKEN: 'shop-key', TURSO_TEST_DB_URL: 'libsql://test', TURSO_TEST_AUTH_TOKEN: 'test-key' })
  assert.deepEqual(tool.tursoFor('test'), { url: 'libsql://test', token: 'test-key' })
  assert.deepEqual(tool.tursoFor('shop'), { url: 'libsql://shop', token: 'shop-key' })
  assert.throws(() => tool.tursoFor(''), (error) => error.code === 'bad-target')
  delete process.env.TURSO_TEST_DB_URL
  assert.throws(() => tool.tursoFor('test'), (error) => error.code === 'missing-environment', 'a rehearsal never takes the shop\'s pair')
  console.log('PASS test and shop each take their own pair')

  assert.equal(tool.dayOf('2026-12-28T18:30:00.000Z'), '2026-12-29')
  assert.equal(tool.backupKeyOf('business-os-cloudflare-20261229-183000Z.json'), 'backups/cloudflare/business-os-cloudflare-20261229-183000Z.json')
  for (const bad of ['', '../x', 'backups/cloudflare/business-os-cloudflare-20261229-183000Z', 'business-os-cloudflare-20261229-183000Z/state']) assert.throws(() => tool.backupKeyOf(bad), bad)
  console.log('PASS the date is Cambodia\'s, and only a backup name is read')

  // The download: GET only, a missing name is said as such, a server error is asked again.
  const calls = []
  const get = (statuses) => tool.downloadBackup({ accountId: 'a'.repeat(32), token: 'made-up', key: 'backups/cloudflare/x.json', pause: async () => {},
    fetchImpl: async (url, init) => { calls.push(init.method); const status = statuses.shift(); return new Response(status === 200 ? 'abc' : '', { status }) } })
  assert.equal(Buffer.from(await get([500, 200])).toString(), 'abc')
  await assert.rejects(get([404]), (error) => error.code === 'backup-not-found')
  assert.deepEqual([...new Set(calls)], ['GET'])
  console.log('PASS the file is read with GET only')

  // The lines after a restore, on a database as a restore of an older shop leaves it.
  const built = require('esbuild').buildSync({ entryPoints: [path.join(ROOT, 'src', 'lib', 'backupLoad.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent', alias: { 'cloudflare:workers': path.join(ROOT, 'scripts/read-budget/cloudflare-workers-stub.mjs') } })
  const module_ = new Module(path.join(ROOT, 'backup-load-bundle.cjs'))
  module_.filename = module_.id
  module_.paths = Module._nodeModulePaths(ROOT)
  module_._compile(built.outputFiles[0].text, module_.filename)
  const db = migrated()
  permitted(db, () => db.exec(`
    INSERT INTO users(id, username, name, password, is_active, organization_id, organization_group_id) VALUES (1, 'a', 'A', 'x', 1, 7, 9), (2, 'b', 'B', 'x', 1, NULL, NULL);
    INSERT INTO products(id, name, is_active) VALUES (41, 'Item', 1);
    UPDATE audit_logs SET new_value = json_set(new_value, '$.sales', 3) WHERE record_id = 'loyalty_points_reset';
  `))
  assert.deepEqual(Object.keys(module_.exports), ['default'], 'the entry of a Worker exports its handlers and nothing else')
  for (const sql of module_.exports.default.afterLoadSql) db.exec(sql)
  const one = (sql) => ({ ...db.prepare(sql).get() })
  assert.deepEqual(one('SELECT id FROM organizations'), { id: 7 })
  assert.deepEqual(one('SELECT id, organization_id FROM organization_groups'), { id: 9, organization_id: 7 })
  assert.deepEqual(one("SELECT json_extract(value, '$.sales') AS n FROM system_flags WHERE key = 'loyalty_points_reset'"), { n: 3 })
  assert.deepEqual(one("SELECT COUNT(*) AS n FROM system_flags WHERE key = 'multilot_revert_watermark'"), { n: 0 })
  assert.deepEqual(one("SELECT value FROM system_flags WHERE key = 'cost_zero_watermark'"), { value: '41' })
  console.log('PASS the organisation, its group and the three marks are what a loaded shop needs')

  // What a database fresh from the migrations holds in rows: anything new here needs a decision for a loaded shop.
  const fresh = migrated()
  const holding = fresh.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
    .filter((table) => !/^CREATE VIRTUAL/i.test(table.sql) && !/_fts/.test(table.name) && fresh.prepare(`SELECT 1 FROM "${table.name}" LIMIT 1`).get()).map((table) => table.name).sort()
  assert.deepEqual(holding, ['audit_logs', 'd1_migrations', 'imported_sale_stock_skip_guard_0235', 'inventory_population_token', 'loyalty_points_reset_log', 'organization_groups', 'organizations', 'settings', 'system_flags'])
  console.log('PASS the tables a fresh database seeds are the ones looked at for a loaded shop')

  await wholeSets(tool, module_.exports.default, lines)
  await liftedBefore(module_.exports.default)
}

/** The tool's own Worker file over node:sqlite, given one file. */
const entryWorld = (entry, db, bytes) => {
  const env = { DB: d1Over(db), FILE: { fetch: async () => new Response(bytes, { headers: { 'x-size': String(bytes.length) } }) } }
  return { put() {}, async ask(action) { return (await entry.fetch(new Request('http://x.local/', { method: 'POST', body: JSON.stringify({ action }) }), env)).json() } }
}

/** Sets the app itself writes: only a whole one is loaded, and a whole one that lacks a table says so. */
async function wholeSets(tool, entry, lines) {
  const lib = (await bundleRoutes()).backupLib
  const world = openWorld({ planTier: 'free' })
  const local = migrated()
  const bytesOf = async (made) => Buffer.from(await new Response((await world.env.ASSETS.get(made.key)).body).arrayBuffer())
  const tryOut = async (bytes, apply) => {
    const asked = entryWorld(entry, local, bytes)
    const out = await tool.loadBackup({ world: { ...asked, ask: async (action) => (action === 'target' ? { empty: true } : asked.ask(action)) }, apply, readFile: async () => bytes })
    return { out, said: lines(out) }
  }
  const lacks = (said) => said.filter((line) => line.startsWith('the file lacks table '))

  for (const tables of [['customers', 'action_history', 'audit_logs'], ['settings'], ['users']]) {
    const bytes = await bytesOf(await lib.createSectionBackup(world.env, tables, 'manual'))
    for (const apply of [true, false]) {
      const { out } = await tryOut(bytes, apply)
      assert.deepEqual([out.ok, out.detail.refusal?.code], [false, 'restore_parts_missing'], `${tables} apply ${apply}`)
    }
  }
  console.log('PASS a file without settings and users is refused, in the dry run too')

  const full = await bytesOf(await lib.createCloudflareBackup(world.env, 'manual'))
  const whole = await tryOut(full, false)
  assert.deepEqual([whole.out.ok, lacks(whole.said)], [true, []], JSON.stringify(whole.out.detail.refusal))
  const document = JSON.parse(full.toString('utf8'))
  assert.equal(document.tables.ai_provider_configs.rows.length, 0)
  delete document.tables.ai_provider_configs
  document.summary.tableCount -= 1
  const { r2, summary, ...rest } = document
  const older = await tryOut(Buffer.from(JSON.stringify({ ...rest, r2, summary })), false)
  assert.deepEqual([older.out.ok, lacks(older.said)], [true, ['the file lacks table ai_provider_configs']], JSON.stringify(older.out.detail.refusal))
  console.log('PASS a whole set that lacks a table is taken, and the table is named')
}

/** The lock's removal was saved and its answer lost: asked again, there is no lock left and that counts as lifted. */
async function liftedBefore(entry) {
  const server = createFakeHranaServer({ token: TOKEN })
  server.db.exec('CREATE TABLE system_flags(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)')
  const env = { DB: d1Over(migrated()), TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => server.fetch(String(input?.url ?? input), init)
  const lift = async () => (await entry.fetch(new Request('http://x.local/', { method: 'POST', body: JSON.stringify({ action: 'lift', jobId: 'job-1' }) }), env)).json()
  try {
    assert.deepEqual(await lift(), {})
    server.db.prepare("INSERT INTO system_flags(key, value) VALUES ('maintenance', ?)").run(JSON.stringify({ mode: 'database-move', token: 't', jobId: 'another', direction: 'to-turso' }))
    assert.equal((await lift()).error, 'not_locked', 'a lock that stays is not lifted')
  } finally {
    globalThis.fetch = real
    server.close()
  }
  console.log('PASS a lift asked again after a lost answer is done; a lock of another job is not')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
