'use strict'
// ops/scripts/ops-month-start.mjs (the month-start task of .github/workflows/ops.yml), against the real migrations in SQLite
// and a D1 that runs each wrangler command as one transaction. Held here: the app's own monthAllowanceOf reads the written
// row back as the figures typed, for that month and not the next; every refusal comes before anything is sent; a dry run
// writes nothing; the batch changes no other row of system_flags; a second run with the same values writes nothing.
// Run: node scripts/test-ops-month-start-pure.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { permitted } = require('./harness/db_copy_world.cjs')

const ROOT = path.resolve(__dirname, '..', '..')
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href)

/** The app's own reader of the row, bundled from its source. */
function loadApp() {
  const out = require('esbuild').buildSync({
    stdin: { contents: "export { monthAllowanceOf, MONTH_ALLOWANCE_KEY } from './src/lib/readBudget'\nexport { PLAN_LIMITS_BY_TIER } from './src/lib/planTier'", resolveDir: path.join(ROOT, 'cloudflare'), loader: 'ts' },
    bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent', alias: { 'cloudflare:workers': path.join(ROOT, 'cloudflare/scripts/read-budget/cloudflare-workers-stub.mjs') },
  })
  const Module = require('node:module')
  const mod = new Module(path.join(ROOT, 'cloudflare', 'month-bundle.cjs'))
  mod.filename = mod.id
  mod.paths = Module._nodeModulePaths(path.join(ROOT, 'cloudflare'))
  mod._compile(out.outputFiles[0].text, mod.filename)
  return mod.exports
}

async function main() {
  const tool = await load('ops/scripts/ops-month-start.mjs')
  const guard = await load('ops/scripts/ops-sql-guard.mjs')
  const app = loadApp()
  const db = openDb(loadAll())
  const statements = (sql) => {
    const out = []
    let current = ''
    for (const part of guard.scanSql(sql)) {
      if (part.type !== 'code') { current += part.type === 'string' || part.type === 'ident' ? part.text : ' '; continue }
      const pieces = part.text.split(';')
      current += pieces[0]
      for (const piece of pieces.slice(1)) { out.push(current.trim()); current = piece }
    }
    out.push(current.trim())
    return out.filter(Boolean)
  }
  const sent = []
  const d1 = async (sql) => {
    sent.push(sql)
    const sets = []
    db.db.exec('BEGIN')
    try {
      for (const statement of statements(sql)) {
        const before = db.db.prepare('SELECT total_changes() AS n').get().n
        const results = db.db.prepare(statement).all().map((row) => ({ ...row }))
        const changes = db.db.prepare('SELECT total_changes() AS n').get().n - before
        sets.push({ results, success: true, meta: { changes, rows_written: changes, changed_db: changes > 0 } })
      }
      db.db.exec('COMMIT')
    } catch (error) {
      db.db.exec('ROLLBACK')
      return { code: 1, stdout: JSON.stringify({ error: { text: String(error.message) } }), stderr: '', timedOut: false }
    }
    return { code: 0, stdout: JSON.stringify(sets), stderr: '', timedOut: false }
  }

  const NOW = Date.parse('2026-12-30T09:00:00Z') // a Wednesday: its week is 28 Dec to 3 Jan, the next one ends on 10 Jan
  const context = { runId: '1234', commit: 'c5b28762c5b28762c5b28762c5b28762c5b28762' }
  const inputs = (more = {}) => ({ month_from: '2027-01-05', month_read: '2800000', month_written: '0', ...more })
  const run = (over = {}, apply = true) => tool.runTask({ apply, inputs: inputs(over), d1, context, now: NOW, backend: 'd1' })
  const flags = () => db.db.prepare('SELECT key, value FROM system_flags ORDER BY key').all().map((row) => ({ ...row }))
  const stored = () => db.db.prepare("SELECT value FROM system_flags WHERE key = 'database_month'").get()?.value
  const audits = () => db.db.prepare("SELECT * FROM audit_logs WHERE action = 'database_month_set' ORDER BY id").all()
  const text = (out) => out.lines.map(([template, values = {}]) => template.replace(/\{(\w+)\}/g, (_, name) => {
    const value = values[name]
    return value && typeof value === 'object' ? (value.code ?? Object.getOwnPropertySymbols(value).map((symbol) => value[symbol]).join('')) : String(value)
  })).join('\n')

  const plan = tool.planMonth()
  assert.deepEqual(plan, { read: app.PLAN_LIMITS_BY_TIER.free.monthRowsRead, written: app.PLAN_LIMITS_BY_TIER.free.monthRowsWritten })

  for (const [over, code] of [
    [{ month_from: '2027-02-30' }, 'bad-day'], [{ month_from: '5 January' }, 'bad-day'], [{ month_from: '' }, 'bad-day'],
    [{ month_from: '2026-12-27' }, 'day-outside-weeks'], [{ month_from: '2027-01-11' }, 'day-outside-weeks'],
    [{ month_read: '' }, 'bad-month-read'], [{ month_read: '-1' }, 'bad-month-read'], [{ month_read: '1.5' }, 'bad-month-read'], [{ month_read: '2.8M' }, 'bad-month-read'], [{ month_read: '1e6' }, 'bad-month-read'],
    [{ month_written: '' }, 'bad-month-written'], [{ month_written: '2,000' }, 'bad-month-written'],
    [{ month_read: String(plan.read + 1) }, 'month-read-above-plan'], [{ month_written: String(plan.written + 1) }, 'month-written-above-plan'],
  ]) {
    const before = sent.length
    const out = await run(over)
    assert.equal(out.ok, false, JSON.stringify(over))
    assert.ok(text(out).includes(`refused: ${code}`), `${JSON.stringify(over)}: ${text(out)}`)
    assert.equal(sent.length, before, `${code}: nothing was sent`)
  }
  for (const edge of ['2026-12-28', '2027-01-10']) assert.equal((await run({ month_from: edge }, false)).ok, true, edge)
  assert.equal((await run({ month_read: String(plan.read), month_written: String(plan.written) }, false)).ok, true, 'the whole month')
  console.log('PASS every refusal comes before anything is sent; the weeks and the plan are the edges')

  const untouched = flags()
  const dry = await run({}, false)
  assert.ok(dry.ok && text(dry).includes('before: no figures') && text(dry).includes('dry run: nothing was written'), text(dry))
  assert.deepEqual([flags(), audits().length], [untouched, 0])
  console.log('PASS a dry run writes nothing')

  const first = await run()
  assert.equal(first.ok, true, text(first))
  assert.ok(text(first).includes('database: D1') && text(first).includes('asked: from 2027-01-05, read 2800000, written 0') && text(first).includes('written and read back: PASS'), text(first))
  assert.deepEqual(flags().filter((row) => row.key !== 'database_month'), untouched, 'no other row of system_flags changed')
  const month = app.monthAllowanceOf(stored(), app.PLAN_LIMITS_BY_TIER.free, '2027-01')
  assert.deepEqual([app.MONTH_ALLOWANCE_KEY, month.from, month.before, month.marginPercent], ['database_month', '2027-01-05', { read: 27_800_000, written: 0 }, 15])
  const next = app.monthAllowanceOf(stored(), app.PLAN_LIMITS_BY_TIER.free, '2027-02')
  assert.deepEqual([next.from, next.before], [null, { read: 25_000_000, written: 0 }], 'the start belongs to its month only')
  assert.equal(audits().length, 1)
  assert.deepEqual([audits()[0].entity, audits()[0].record_id, audits()[0].old_value, audits()[0].new_value, audits()[0].user_name], ['database_month', 'database_month', null, stored(), 'ops:month-start'])
  console.log('PASS the app reads the row back as typed, for that month only; one audit row')

  const again = await run()
  assert.ok(again.ok && text(again).includes('nothing changed') && audits().length === 1, text(again))
  console.log('PASS a second run with the same figures changes nothing')

  const changed = await run({ month_from: '2027-01-06', month_read: '5', month_written: '7' })
  assert.ok(changed.ok && text(changed).includes('before: from 2027-01-05, read 2800000, written 0'), text(changed))
  assert.deepEqual([app.monthAllowanceOf(stored(), app.PLAN_LIMITS_BY_TIER.free, '2027-01').before, audits().length], [{ read: 25_000_005, written: 7 }, 2])
  console.log('PASS other figures replace the old ones, which the log names')

  // Figures of the shop's own that a person set in the row stay, and are named once.
  permitted(db.db, () => db.db.prepare("UPDATE system_flags SET value = ? WHERE key = 'database_month'").run(JSON.stringify({ rowsRead: 2_500_000_000, rowsWritten: 90_000_000, marginPercent: 30, start: { from: '2027-01-05', read: 1, written: 1 } })))
  const own = await run({ month_read: '5', month_written: '7' })
  const allowed = app.monthAllowanceOf(stored(), app.PLAN_LIMITS_BY_TIER.free, '2027-01')
  assert.deepEqual([own.ok, allowed.limits.rowsRead, allowed.limits.rowsWritten, allowed.marginPercent, allowed.before], [true, 2_500_000_000, 90_000_000, 30, { read: 25_000_005, written: 7 }], text(own))
  assert.ok(text(own).includes('kept from the row: rowsRead true, rowsWritten true, marginPercent true, eachMonth false'), text(own))
  assert.ok(!text(changed).includes('kept from the row'), 'a row with only the job\'s own figures keeps nothing to speak of')
  console.log('PASS other fields of the row are kept and named')

  // Writes held, and a row that changed since it was read: nothing written, FAIL.
  permitted(db.db, () => db.db.exec("INSERT INTO system_flags(key, value) VALUES ('maintenance', '{}')"))
  const held = await run({ month_read: '9' })
  assert.deepEqual([held.ok, audits().length, stored().includes('"read":5,')], [false, 3, true], text(held))
  permitted(db.db, () => db.db.exec("DELETE FROM system_flags WHERE key = 'maintenance'"))
  const batch = tool.buildBatch({ stored: 'what nobody stored', value: tool.monthValue({ from: '2027-01-07', read: 1, written: 1 }), context })
  assert.equal((await d1(batch)).code, 1, 'a swap that matches nothing aborts')
  assert.equal(audits().length, 3)
  console.log('PASS while writes are held, or when the row moved, nothing is written')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
