'use strict'
// The backup-load tool (ops/scripts/ops-backup-load.mjs, src/lib/backupLoad.ts) end to end: a made-up shop is backed up by
// the app's own backup, loaded by the tool into a local D1 in workerd and copied to the fake Turso; then the real Worker
// opens on it. Refused runs leave Turso with nothing.
// COPY_SEED=read-budget: the shop padded to its real size, one load only, with minutes and rows written (for measuring).
// Run alone: node scripts/test-backup-load-native.cjs
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { Response } = require('miniflare')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { makeFakeR2 } = require('./harness/fake_r2.cjs')
const { bootBackendWorld, d1Over, ORIGIN, ROOT } = require('./harness/db_backend_world.cjs')
const { bundleRoutes } = require('./harness/restore_world.cjs')
const { loadDbCopy } = require('./harness/db_copy_load.cjs')
const { migrated, seed, seedShop, permitted, TOKEN, TURSO_URL } = require('./harness/db_copy_world.cjs')

const LARGE = process.env.COPY_SEED === 'read-budget'
const CUSTOMER = 'អតិថិជន Copy'

/** The made-up shop, with what a database fresh from the migrations would not have: another organisation id and real marks. */
function madeUpShop() {
  // The full-size shop brings its own rows and ids; the small copy shop would collide with them.
  const db = LARGE ? migrated() : seedShop(seed(migrated()))
  if (LARGE) {
    const { seedSql } = require('./read-budget/seed.cjs')
    const { sizeSeed } = require('./harness/db_copy_size.cjs')
    db.exec("INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Budget Org', 'budgetorg', 'budget-public')")
    for (const sql of seedSql({ variant: 'base' })) db.exec(sql)
    for (const sql of sizeSeed()) permitted(db, () => db.exec(sql))
  }
  permitted(db, () => db.exec(`
    UPDATE organizations SET id = 7;
    UPDATE organization_groups SET id = 9, organization_id = 7;
    UPDATE users SET organization_id = 7, organization_group_id = 9;
    UPDATE audit_logs SET new_value = json_set(new_value, '$.sales', 3) WHERE table_name = 'system_flags' AND record_id = 'loyalty_points_reset';
    UPDATE system_flags SET value = json_set(value, '$.sales', 3) WHERE key = 'loyalty_points_reset';
    UPDATE system_flags SET value = '123' WHERE key = 'multilot_revert_watermark';
    UPDATE system_flags SET value = '5' WHERE key = 'cost_zero_watermark';
    UPDATE branches SET role = 'shop' WHERE id = 990001;
    UPDATE products SET selling_price_usd = 5, selling_price_khr = 20000 WHERE id BETWEEN 991001 AND 991003;
  `))
  return db
}

/** The set the app itself writes of this database. `tier` free leaves it uncompressed, so that a test can damage it. */
async function backupOf(lib, db, tier = 'free') {
  const assets = makeFakeR2()
  const cache = new Map()
  const env = { DB: d1Over(db), ASSETS: assets, PLAN_TIER: tier, CACHE: { get: async (key) => cache.get(key) ?? null, put: async (key, value) => cache.set(key, value), delete: async (key) => cache.delete(key) } }
  const made = await lib.createCloudflareBackup(env, 'manual')
  const object = await assets.get(made.key)
  return Buffer.from(await new Response(object.body).arrayBuffer())
}

const rowsOnTurso = (server) => server.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n
const logLines = (out) => out.lines.map(([template, values = {}]) => template.replace(/\{(\w+)\}/g, (_, name) => {
  const value = values[name]
  return value && typeof value === 'object' ? Object.getOwnPropertySymbols(value).map((symbol) => value[symbol]).join('') : String(value)
}))

async function main() {
  const tool = await import(pathToFileURL(path.join(ROOT, '..', 'ops', 'scripts', 'ops-backup-load.mjs')).href)
  const { backupLib } = await bundleRoutes()
  const source = madeUpShop()
  const bytes = await backupOf(backupLib, source, LARGE ? 'paid' : 'free')
  console.log(`  the app's own backup: ${(bytes.length / 1e6).toFixed(1)} MB`)

  let server = createFakeHranaServer({ token: TOKEN })
  let served = false
  let written = 0
  // Counts down on requests that carry a batch; at zero the batch is saved and its answer is lost.
  let loseAnswer = 0
  let lost = 0
  const outbound = async (request) => {
    if (!request.url.startsWith('https://fake-database-fake-org.turso.io/')) return new Response('External network refused', { status: 503 })
    const body = await request.text()
    const asked = Date.now()
    const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body })
    const text = await answer.text()
    // When measuring: the long or refused requests, on made-up data only.
    if (LARGE && (Date.now() - asked > 20_000 || answer.status >= 300 || text.includes('"type":"error"'))) {
      console.log(`  stand-in ${answer.status} after ${Math.round((Date.now() - asked) / 1000)} s, ${body.length} bytes asked, ${text.length} answered: ${(text.match(/"message":"[^"]{0,160}/) || [''])[0]} | ${body.slice(0, 300)}`)
    }
    for (const one of JSON.parse(text).results ?? []) for (const step of one.response?.result?.step_results ?? [one.response?.result]) written += step?.rows_written ?? 0
    if (body.includes('"batch"') && loseAnswer > 0 && --loseAnswer === 0) {
      lost += 1
      return new Response('gateway', { status: 502 })
    }
    return new Response(text, { status: answer.status, headers: { 'content-type': 'application/json' } })
  }
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-load-test-'))
  const started = Date.now()
  const world = await tool.bootWorld({ turso: { url: TURSO_URL, token: TOKEN }, outbound, parent })
  console.log(`  local database ready in ${((Date.now() - started) / 1000).toFixed(0)} s`)
  const run = (file, { apply = true, over = {}, read } = {}) => tool.loadBackup({ world: { ...world, ...over }, readFile: read ?? (async () => file), apply, say: (template, values) => console.log(`  ${template} ${JSON.stringify(values)}`) })
  const good = async () => {
    const began = Date.now()
    const out = await run(bytes)
    for (const line of logLines(out)) console.log(`  | ${line}`)
    assert.equal(out.ok, true, JSON.stringify(out.detail.refusal))
    return { out, minutes: (Date.now() - began) / 60000 }
  }

  try {
    if (LARGE) {
      const { out, minutes } = await good()
      console.log(`FULL SIZE: load, copy, compare and unlock ${minutes.toFixed(1)} minutes; rows in the file's tables ${Object.values(out.detail.read.tables).reduce((a, b) => a + b, 0)}; rows written on the stand-in ${written}`)
      // This process also holds the made-up source and the stand-in Turso, which a runner does not.
      const peaks = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid}" | ForEach-Object { $_.Name + ' ' + [int]($_.PeakWorkingSetSize / 1024) + ' MB' }`
      console.log(`FULL SIZE memory: the tool's process at most ${Math.round(process.resourceUsage().maxRSS / 1024)} MB; its children at their peak: ${process.platform === 'win32' ? execFileSync('powershell', ['-NoProfile', '-Command', peaks], { encoding: 'utf8' }).trim().replace(/\s*\n\s*/g, ', ') : 'not asked'}`)
      return
    }

    const refused = async (name, file, code, options) => {
      const out = await run(file, options)
      assert.equal(out.ok, false, name)
      assert.equal(out.detail.refusal?.code, code, `${name}: ${JSON.stringify(out.detail.refusal)}`)
      assert.equal(rowsOnTurso(server), 0, `${name}: nothing was written on Turso`)
      console.log(`PASS ${name}: ${code}`)
    }
    const text = bytes.toString('utf8')
    const changed = (from, to) => { assert.ok(text.includes(from), from); return Buffer.from(text.replace(from, to)) }

    const dry = await run(bytes, { apply: false })
    assert.equal(dry.ok, true, JSON.stringify(dry.detail.refusal))
    const lines = logLines(dry)
    assert.ok(lines.includes('table sales: 7 rows') && lines.some((line) => /^date of the backup, in Cambodia: \d{4}-\d{2}-\d{2}$/.test(line)), lines.join('\n'))
    assert.ok(!lines.join('\n').includes(CUSTOMER) && !lines.join('\n').includes('Copy supplier'), 'the public lines hold no row')
    assert.ok(!lines.some((line) => line.startsWith('the file lacks table ')), 'the set the app writes today lacks no table')
    assert.equal(rowsOnTurso(server), 0)
    console.log('PASS a dry run says rows per table and the date, and writes nothing')

    await refused('a file cut short', bytes.subarray(0, bytes.length - 300), 'restore_unreadable')
    await refused('a file with one row more than it counted', changed('"name":"Copy supplier A"', '"name":"Copy supplier A"},{"id":990003,"name":"one more"'), 'restore_unreadable')
    await refused('a file of a newer version', changed('"schemaMigration":"', '"schemaMigration":"9999_later.sql","was":"'), 'restore_newer_version')
    await refused('a file whose accounts name two organisations', changed('"organization_id":7', '"organization_id":8'), 'organization_ids_differ')

    // A filled target: refused before the file is read, and nothing is written.
    server.db.exec('CREATE TABLE something(id INTEGER)')
    let read = 0
    const filled = await run(bytes, { read: async () => { read += 1; return bytes } })
    assert.deepEqual([filled.ok, filled.detail.refusal.code, read, rowsOnTurso(server)], [false, 'target_not_empty', 0, 1])
    console.log('PASS a filled target is refused before the file is read')
    server = createFakeHranaServer({ token: TOKEN })

    // Filled while the file was being loaded: asked again right before the first write.
    const late = await run(bytes, { over: { ask: async (action, more) => { const answer = await world.ask(action, more); if (action === 'load') server.db.exec('CREATE TABLE something(id INTEGER)'); return answer } } })
    assert.deepEqual([late.ok, late.detail.refusal.code, rowsOnTurso(server)], [false, 'target_not_empty', 1])
    console.log('PASS a target filled during the load is refused before the first write')
    server = createFakeHranaServer({ token: TOKEN })

    loseAnswer = 30
    const { out } = await good()
    assert.equal(lost, 1, 'control: one answer was lost on the way')
    const turso = (sql) => server.db.prepare(sql).all().map((row) => ({ ...row }))
    assert.equal(turso("SELECT COUNT(*) AS n FROM system_flags WHERE key = 'maintenance'")[0].n, 0, 'the lock is lifted')
    assert.notEqual(turso("SELECT value FROM system_flags WHERE key = 'data_epoch'")[0].value, source.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get().value)
    assert.equal(turso('SELECT COUNT(*) AS n FROM d1_migrations')[0].n, fs.readdirSync(path.join(ROOT, 'migrations')).filter((name) => name.endsWith('.sql')).length)
    assert.deepEqual(turso('SELECT id FROM organizations'), [{ id: 7 }])
    assert.deepEqual(turso('SELECT id, organization_id FROM organization_groups'), [{ id: 9, organization_id: 7 }])
    assert.equal(turso("SELECT json_extract(value, '$.sales') AS n FROM system_flags WHERE key = 'loyalty_points_reset'")[0].n, 3, 'the points checkpoint of the file')
    assert.deepEqual(['multilot_revert_watermark', 'cost_zero_watermark'].map((key) => turso(`SELECT value FROM system_flags WHERE key = '${key}'`)[0].value), ['123', '5'], 'the marks of the file')
    console.log('PASS the load: counts equal, the lock lifted, a new epoch, the ledger, the organisation and the marks')

    // The money figures of the copy tool, between the shop that was backed up and the loaded one.
    const core = loadDbCopy()
    const ends = core.copyEnds({ DB: d1Over(source), TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }, 'to-turso', server.fetch)
    for (const figure of core.SHOP_FIGURES) assert.equal(await core.compareShopFigure(ends.source, ends.target, figure), true, figure.name)
    console.log(`PASS all ${core.SHOP_FIGURES.length} shop figures equal the shop that was backed up`)

    // The real Worker on the loaded database: a search and two sales. Its close() also closes the fake Turso.
    served = true
    const shop = await bootBackendWorld({ backend: 'turso', seed: false, turso: server, env: { BUSINESS_OS_ORGANIZATION_SLUG: 'org', BUSINESS_OS_ORGANIZATION_NAME: 'Org' } })
    try {
      assert.equal(shop.orgId, 7, 'the Worker adopts the organisation the accounts are in')
      const found = await shop.send('GET', '/api/products?search=Shop%20item')
      assert.ok(found.status === 200 && found.text.includes('Shop item 1'), `search: ${found.status} ${found.text.slice(0, 200)}`)
      const actor = (await shop.all("SELECT id FROM users WHERE username = 'admin'"))[0].id
      const sell = async (key) => {
        const body = { branch_id: 990001, money_precision_version: 1, sale_status: 'completed', exchange_rate: 4000, payment_currency: 'USD', client_request_id: key,
          offline_owner: { version: 1, actor_id: actor, organization_id: 7, authority: ORIGIN, runtime: 'cloudflare-workers' }, amount_paid_usd: 0, amount_paid_khr: 0,
          items: [{ product_id: 991001, quantity: 1, branch_id: 990001, batch_id: 990001, client_line_key: `${key}-1`, pricing_source: 'selling', pricing_quote: {} }] }
        let answer = await shop.send('POST', '/api/sales', body)
        if (answer.json?.code === 'sale_pricing_quote_conflict') {
          body.items[0].pricing_quote = answer.json.pricing_quotes[0]
          delete body.items[0].pricing_quote.client_line_key
          Object.assign(body, { payment_method: 'Cash', payment_details: [{ method: 'Cash', amount_usd: 5, amount_khr: 0 }], amount_paid_usd: 5 })
          answer = await shop.send('POST', '/api/sales', body)
        }
        if (answer.json?.code === 'sale_header_quote_conflict') { body.expected_header_quote = answer.json.header_quote; answer = await shop.send('POST', '/api/sales', body) }
        assert.ok(answer.status < 300, `sale: ${answer.status} ${answer.text.slice(0, 300)}`)
        return (await shop.all('SELECT receipt_number AS n FROM sales WHERE client_request_id = ?', key))[0].n
      }
      const [first, second] = [await sell('after-load-1'), await sell('after-load-2')]
      assert.match(first, /^\d{8}-\d{6}(-\d+)?$/)
      assert.notEqual(second, first)
      assert.ok(second > first, 'the next receipt number follows')
      assert.equal((await shop.all('SELECT COUNT(*) AS n FROM sales WHERE receipt_number IN (?, ?)', first, second))[0].n, 2)
      console.log('PASS the loaded shop works: a search, a sale, and a second sale with the next receipt number')
    } finally {
      shop.close()
    }
    assert.ok(out.detail.job)
  } finally {
    await world.dispose()
    assert.deepEqual(fs.readdirSync(parent), [], 'the folder of the local database is gone')
    fs.rmSync(parent, { recursive: true, force: true })
    console.log('PASS the folder of the local database is deleted')
    if (!served) server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
