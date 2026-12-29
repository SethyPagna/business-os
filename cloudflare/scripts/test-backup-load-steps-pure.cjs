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
const { migrated, permitted } = require('./harness/db_copy_world.cjs')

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
      if (action === 'step') return { outcome: outcomes.shift() }
      if (action === 'job') return finished
      return {}
    },
    async askLong() { asked.push('load'); return { ...read, local } },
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
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'lib', 'backupLoad.ts')))
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
