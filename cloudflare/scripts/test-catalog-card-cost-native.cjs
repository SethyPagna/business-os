'use strict'
// What the public catalogue ranking store costs on a REAL D1 (workerd/Miniflare, the read-budget world: 8,652 products of which 8,306 are active), billed as D1 bills: meta.rows_read and
// meta.rows_written of every call, indexes and the triggers' count rows included. The node SQLite shim under-reports writes and cannot be used for this.
//   fill      the first fill in show and in hide mode on the Free limits, on the Free visit limits with a 30,000-row day, and on the Paid limits: rows written/read, D1 calls and bound parameters
//             per visit and in total, visits and UTC days; a finished store is a one-call no-op visit;
//   plans     EXPLAIN QUERY PLAN of the claim, the stale-claim reopen and every derive statement (marks and key list) without and with ANALYZE: no scan of products, idx_ccd_claim seeked;
//   recompute 1, 10 and 164 families unchanged (0 rows written) and changed, the marks path, 565 (largest brand) and 1,273 (largest category) families through the Free visits;
//   events    a price edit, a name edit, a description edit (0), a product leaving stock in hide mode, an import of 100 products, as the recompute of the families they touch;
//   cpu       the Worker-side CPU of one fill chunk and one recompute visit (statement building and the D1 wrapper's parameter translation; D1's own execution is not Worker CPU).
// CATALOG_COST_PART = fill-show | fill-hide | plans | recompute | events | cpu (default: all); CATALOG_COST_PRINT=1 prints the figures without asserting the pins.
// CATALOG_CARD_STORE_SOURCE=<copy of lib/catalogCardStore.ts> runs a mutant (recompute that rewrites unchanged families: the recompute part must go red).
// Run (from cloudflare/): node scripts/test-catalog-card-cost-native.cjs      (native: through Records/Recovery/tools/native-lock.sh)
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')
const F = require('./harness/catalog-card-fixtures.cjs')

const PART = process.env.CATALOG_COST_PART || 'all'
const PRINT = process.env.CATALOG_COST_PRINT === '1'
const wanted = (name) => PART === 'all' || PART.split(',').includes(name)
const { S, T, loader } = F.loadStore(process.env.CATALOG_CARD_STORE_SOURCE)
const STORE_SOURCE = require('node:fs').readFileSync(process.env.CATALOG_CARD_STORE_SOURCE || require('node:path').join(__dirname, '..', 'src', 'lib', 'catalogCardStore.ts'), 'utf8')
const { D1Compat } = loader.src('lib/db.ts')
const D1_CALL_CEILING = 50
const D1_PARAM_CEILING = 100
const DAY = 86400000
const T0 = Date.UTC(2026, 11, 3, 3, 0, 0)
const COST_EPOCH = 'epoch-cost'
const readOf = (mode) => ({ epoch: COST_EPOCH, mode })

// Measured on real D1 (6.0.3310). Rows written are pinned exactly; rows read may move by 2 percent (at least 2 rows) before the test turns red.
const FILL_PINS = {
  'free show': [13, 5, 91885, 237338, 158, 15, 8616, 1533, 21964, 21319, 6273, 8306, 7],
  'free-30k show': [12, 3, 91884, 237329, 156, 15, 8616, 1533, 21972, 31233, 6273, 8306, 7],
  'paid show': [2, 1, 91822, 236927, 32, 27, 84942, 7169, 219117, 91822, 6273, 8306, 7],
  'free hide': [10, 4, 64658, 214527, 152, 20, 8733, 1265, 29290, 20464, 2870, 8306, 8],
  'free-30k hide': [9, 3, 64657, 214517, 150, 19, 8733, 1265, 26948, 30187, 2870, 8306, 8],
  'paid hide': [1, 1, 64597, 214125, 30, 30, 64597, 5513, 214125, 64597, 2870, 8306, 8],
}
const FILL_KEYS = ['visits', 'days', 'written', 'read', 'calls', 'maxCalls', 'maxWritten', 'maxCallWritten', 'maxRead', 'dayMax', 'families', 'segments', 'noopRead']
const PINS = {
  'recompute plain 1 unchanged read': 89, 'recompute plain 1 unchanged read per family x10': 890,
  'recompute plain 10 unchanged read': 530, 'recompute plain 10 unchanged read per family x10': 530,
  'recompute plain 164 unchanged read': 9016, 'recompute plain 164 unchanged read per family x10': 550,
  'recompute analyze 1 unchanged read': 89, 'recompute analyze 1 unchanged read per family x10': 890,
  'recompute analyze 10 unchanged read': 530, 'recompute analyze 10 unchanged read per family x10': 530,
  'recompute analyze 164 unchanged read': 9016, 'recompute analyze 164 unchanged read per family x10': 550,
  'recompute 1 price-changed read': 49, 'recompute 1 price-changed written': 5,
  'recompute 10 price-changed read': 490, 'recompute 10 price-changed written': 50,
  'recompute 164 price-changed read': 8036, 'recompute 164 price-changed written': 820,
  "marks 1 written (the marks' own rows: claim and delete)": 3, 'marks 1 calls': 2, 'marks 1 read': 97, 'marks 1 visits': 1,
  "marks 10 written (the marks' own rows: claim and delete)": 30, 'marks 10 calls': 2, 'marks 10 read': 592, 'marks 10 visits': 1,
  "marks 164 written (the marks' own rows: claim and delete)": 492, 'marks 164 calls': 2, 'marks 164 read': 10002, 'marks 164 visits': 1,
  'largest brand 565 written': 1695, 'largest brand 565 visits': 3, 'largest brand 565 max calls in a visit': 2, 'largest brand 565 read': 35121,
  'largest category 1273 written': 3819, 'largest category 1273 visits': 7, 'largest category 1273 max calls in a visit': 2, 'largest category 1273 read': 78459,
  'event price edit written': 5, 'event price edit read': 49,
  'event name edit written': 18, 'event name edit read': 79,
  'event description edit written': 0, 'event description edit read': 49,
  'event import 100 written': 1300, 'event import 100 read': 3300, 'event import per product written x10': 130,
  'event out of stock (hide) written': 10, 'event out of stock (hide) read': 63,
}
for (const [label, values] of Object.entries(FILL_PINS)) FILL_KEYS.forEach((key, i) => { PINS[`${label} ${key}`] = values[i] })
function pin(label, actual) {
  console.log(`FIGURE ${label} = ${actual}`)
  if (PRINT) return
  assert.ok(label in PINS, `unpinned figure ${label} = ${actual}`)
  const expected = PINS[label]
  const exact = /written|dayMax/i.test(label)
  assert.ok(exact ? actual === expected : Math.abs(actual - expected) <= Math.max(2, Math.abs(expected) * 0.02), `${label}: measured ${actual}, pinned ${expected}${exact ? ' (rows written are pinned exactly)' : ''}`)
}

function meter(binding) {
  const m = { calls: 0, statements: 0, read: 0, written: 0, maxBound: 0, maxCall: 0 }
  m.reset = () => { m.calls = 0; m.statements = 0; m.read = 0; m.written = 0; m.maxCall = 0 }
  const add = (meta) => { m.read += Number(meta?.rows_read ?? 0); m.written += Number(meta?.rows_written ?? 0) }
  const wrap = (inner) => new Proxy(inner, {
    get(target, key) {
      if (key === '__inner') return target
      if (key === 'bind') return (...values) => { m.maxBound = Math.max(m.maxBound, values.length); return wrap(target.bind(...values)) }
      if (key === 'all' || key === 'run') return async (...args) => { m.calls += 1; m.statements += 1; const r = await target[key](...args); add(r.meta); m.maxCall = Math.max(m.maxCall, Number(r.meta?.rows_written ?? 0)); return r }
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const db = new Proxy(binding, {
    get(target, key) {
      if (key === 'prepare') return (sql) => wrap(target.prepare(sql))
      if (key === 'batch') return async (items) => { m.calls += 1; m.statements += items.length; const out = await target.batch(items.map((item) => item.__inner || item)); out.forEach((r) => add(r.meta)); m.maxCall = Math.max(m.maxCall, out.reduce((sum, r) => sum + Number(r.meta?.rows_written ?? 0), 0)); return out }
      const value = target[key]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: new D1Compat(db), m }
}

async function setMode(world, name) {
  await world.db.prepare("DELETE FROM settings WHERE key LIKE 'customer_portal_%'").run()
  for (const [key, value] of F.MODES[name].settings) await world.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').bind(key, value).run()
  await world.db.prepare("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('data_epoch', ?1)").bind(COST_EPOCH).run()
}

async function clearStore(world) {
  for (const table of ['catalog_card_segments', 'catalog_card_families', 'catalog_card_dirty']) await world.db.prepare(`DELETE FROM ${table}`).run()
  for (const table of ['catalog_card_groups', 'catalog_card_rail']) assert.equal((await world.all(`SELECT COUNT(*) AS n FROM ${table}`))[0].n, 0, `${table} must be empty once the segments and families are gone (its triggers)`)
  await world.db.prepare("DELETE FROM system_flags WHERE key IN ('catalog_cards_state', 'catalog_cards_out_level')").run()
}

async function largestFillChunkRows(world, size) {
  const names = (await world.all("SELECT DISTINCT name_key AS k FROM products WHERE name_key <> '' ORDER BY name_key")).map((r) => r.k)
  const blanks = (await world.all("SELECT id FROM products WHERE name_key IS NULL OR name_key = '' ORDER BY id")).map((r) => `id:${r.id}`)
  let largest = 0
  for (const keys of [names, blanks]) {
    for (let i = 0; i < keys.length; i += size) {
      const json = JSON.stringify(keys.slice(i, i + size))
      const row = (await world.db.prepare('SELECT (SELECT COUNT(*) FROM catalog_card_families WHERE family_key IN (SELECT value FROM json_each(?1))) + (SELECT COUNT(*) FROM catalog_card_segments WHERE family_key IN (SELECT value FROM json_each(?1))) AS n').bind(json).all()).results[0]
      largest = Math.max(largest, row.n)
    }
  }
  return largest
}

async function fillAll(world, mode, limits, label) {
  await setMode(world, mode)
  await clearStore(world)
  const { db, m } = meter(world.db)
  const visits = []
  let now = T0
  for (let i = 0; i < 600; i += 1) {
    m.reset()
    const visit = await S.runCatalogCardFill(db, limits, now, { restart: i === 0 })
    assert.notEqual(visit.stopped, 'superseded', 'a lone fill was superseded')
    visits.push({ calls: m.calls, read: m.read, written: m.written, maxCall: m.maxCall, bound: m.maxBound, families: visit.families, chunks: visit.chunks, stopped: visit.stopped, status: visit.status, day: new Date(now).toISOString().slice(0, 10) })
    if (visit.status === 'current') break
    now += visit.stopped === 'day_writes' ? DAY : 60000
  }
  assert.equal(visits[visits.length - 1].status, 'current', `${label}: the fill did not finish`)
  const sum = (key) => visits.reduce((acc, v) => acc + v[key], 0)
  const out = { visits: visits.length, days: new Set(visits.map((v) => v.day)).size, written: sum('written'), read: sum('read'), calls: sum('calls'),
    maxCalls: Math.max(...visits.map((v) => v.calls)), maxWritten: Math.max(...visits.map((v) => v.written)), maxRead: Math.max(...visits.map((v) => v.read)), maxBound: m.maxBound,
    families: (await world.all('SELECT COUNT(*) AS n FROM catalog_card_families'))[0].n, segments: (await world.all('SELECT COUNT(*) AS n FROM catalog_card_segments'))[0].n }
  const perDay = new Map()
  for (const v of visits) perDay.set(v.day, (perDay.get(v.day) || 0) + v.written)
  out.dayMax = Math.max(...perDay.values())
  out.maxCallWritten = Math.max(...visits.map((v) => v.maxCall))
  const rowsInChunk = await largestFillChunkRows(world, limits.catalogCardFillFamiliesPerBatch)
  const bounds = S.catalogCardFillHardBounds(limits, rowsInChunk)
  console.log(`HARD BOUND ${label}: largest fill chunk ${rowsInChunk} rows, one chunk at most ${bounds.chunk} written (measured ${out.maxCallWritten}), a visit at most ${bounds.visit} (cap ${limits.catalogCardFillWritesPerVisit}, measured ${out.maxWritten}), a day at most ${bounds.day(0)} + visits (cap ${limits.catalogCardFillWritesPerDay}, measured ${out.dayMax})`)
  assert.ok(out.maxCallWritten <= bounds.chunk, `${label}: a batch wrote ${out.maxCallWritten}, more than the chunk bound ${bounds.chunk}`)
  for (const v of visits) assert.ok(v.written <= bounds.visit, `${label}: a visit wrote ${v.written}, past the hard bound ${bounds.visit}`)
  for (const [day, n] of perDay) assert.ok(n <= bounds.day(visits.filter((v) => v.day === day).length), `${label}: day ${day} wrote ${n}, past the hard bound ${bounds.day(visits.filter((v) => v.day === day).length)}`)
  assert.ok(out.maxCalls <= D1_CALL_CEILING, `${label}: a visit used ${out.maxCalls} D1 calls`)
  assert.ok(out.maxBound <= D1_PARAM_CEILING, `${label}: a statement bound ${out.maxBound} parameters`)
  m.reset()
  const noop = await S.runCatalogCardFill(db, limits, now + 1000, {})
  assert.equal(noop.status, 'current')
  assert.deepEqual([m.calls, m.written], [1, 0], `${label}: a finished store must cost one call and write nothing`)
  out.noopRead = m.read
  for (const key of FILL_KEYS) pin(`${label} ${key}`, out[key])
  return out
}

async function fillOnce(world, mode) {
  await setMode(world, mode)
  await clearStore(world)
  const { db } = meter(world.db)
  for (let i = 0; ; i += 1) { const v = await S.runCatalogCardFill(db, F.limitsOf(T, 'paid'), T0 + i * 1000, { restart: i === 0 }); if (v.status === 'current') return }
}

async function fillPart(world, mode) {
  const free = F.limitsOf(T, 'free'), paid = F.limitsOf(T, 'paid')
  const show = mode === 'show'
  const a = await fillAll(world, mode, free, `free ${mode}`)
  const b = await fillAll(world, mode, F.limitsOf(T, 'free', { catalogCardFillWritesPerDay: 30000 }), `free-30k ${mode}`)
  const c = await fillAll(world, mode, paid, `paid ${mode}`)
  if (show) {
    const roots = (await world.all("SELECT COUNT(*) AS n FROM (SELECT 1 FROM products WHERE is_active = 1 AND name_key <> '' GROUP BY name_key)"))[0].n
    assert.equal(a.families, roots, 'show mode lists one family per active name group')
  }
  assert.equal(a.families, c.families)
  const stateRowsAllowance = 10 * Math.max(a.visits, b.visits)
  assert.ok(Math.abs(a.written - c.written) <= stateRowsAllowance && Math.abs(b.written - c.written) <= stateRowsAllowance, 'the limits move the visits (each one rewrites the state row), not the rows written in all')
  console.log(`DAYS to fill ${mode}: free (20,000 a day) ${a.days}, free (30,000 a day) ${b.days}, paid ${c.days}; total rows written ${a.written}`)
}

const planOf = async (db, sql, params) => (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params)).map((row) => row.detail)

async function planPart(world, label) {
  await setMode(world, 'show')
  const { db } = meter(world.db)
  const hide = F.MODES.hide.mode
  const statements = [
    { name: 'stale reopen', sql: 'UPDATE catalog_card_dirty SET claim = 0 WHERE claim > 0 AND claim < @staleBefore', params: { staleBefore: 1 }, expect: /idx_ccd_claim/ },
    { name: 'claim', sql: 'UPDATE catalog_card_dirty SET claim = @claim WHERE id IN (SELECT id FROM catalog_card_dirty WHERE claim = 0 ORDER BY family_key LIMIT @limit)', params: { claim: 5, limit: 10 }, expect: /idx_ccd_claim/ },
    { name: 'delete marks', sql: `DELETE FROM catalog_card_dirty INDEXED BY idx_ccd_claim WHERE claim = @claim AND ${S.CATALOG_CARD_READ_GATE}`, inSource: 'DELETE FROM catalog_card_dirty INDEXED BY idx_ccd_claim WHERE claim = @claim AND ${CATALOG_CARD_READ_GATE}',
      params: { claim: 5, ...S.catalogCardReadParams(readOf(hide)) }, expect: /idx_ccd_claim/ },
  ]
  for (const [kind, source, params] of [['claim', S.CATALOG_CARD_KEYS_FROM_CLAIM, { claim: 5 }], ['keys', S.CATALOG_CARD_KEYS_FROM_JSON, { keys: JSON.stringify(['a', 'b']) }]]) {
    for (const [modeName, mode] of [['show', F.MODES.show.mode], ['hide', hide]]) {
      S.catalogCardDeriveStatements(source, mode, { ...params, ...S.catalogCardReadParams(readOf(mode)) }).forEach((s, i) => statements.push({ name: `derive ${kind} ${modeName} #${i + 1}`, sql: s.sql, params: s.params, expect: null }))
    }
  }
  for (const s of statements.filter((x) => !x.name.startsWith('derive'))) assert.ok(STORE_SOURCE.includes(s.inSource || s.sql), `${s.name}: the statement planned here is not the one in the store source`)
  for (const s of statements) {
    const plan = await planOf(db, s.sql, s.params)
    console.log(`PLAN ${label} | ${s.name}\n  ${plan.join('\n  ')}`)
    assert.ok(!plan.some((line) => /^SCAN (products|p)\b/.test(line)), `${label} ${s.name}: scans products`)
    if (s.expect) assert.ok(plan.some((line) => s.expect.test(line)), `${label} ${s.name}: must use ${s.expect}`)
    if (s.name.startsWith('derive claim')) assert.ok(plan.some((line) => /catalog_card_dirty.*idx_ccd_claim/.test(line)), `${label} ${s.name}: the claim keys must seek idx_ccd_claim`)
  }
}

const sample = (rows, n) => (rows.length <= n ? rows.slice() : Array.from({ length: n }, (_, i) => rows[Math.floor((i * rows.length) / n)]))
const recompute = async (db, m, keys, mode, limits) => { m.reset(); const r = await S.recomputeCatalogCardKeys(db, keys, readOf(mode), limits); return { ...r, rr: m.read, rw: m.written, calls: m.calls, bound: m.maxBound } }

async function marksLoop(world, db, m, keys, mode, limits, label) {
  await world.db.prepare("INSERT INTO catalog_card_dirty (family_key) SELECT value FROM json_each(?1)").bind(JSON.stringify(keys)).run()
  const total = { visits: 0, calls: 0, read: 0, written: 0, maxCalls: 0, claimed: 0 }
  for (let i = 1; i < 100; i += 1) {
    m.reset()
    const r = await S.recomputeCatalogCardMarks(db, readOf(mode), limits, T0 + i * 1000)
    if (r.claimed === 0) break
    total.visits += 1; total.claimed += r.claimed; total.calls += m.calls; total.read += m.read; total.written += m.written; total.maxCalls = Math.max(total.maxCalls, m.calls)
    assert.ok(m.calls <= D1_CALL_CEILING && m.maxBound <= D1_PARAM_CEILING, `${label}: calls ${m.calls} bound ${m.maxBound}`)
  }
  assert.equal(total.claimed, keys.length, `${label}: every marked family was recomputed`)
  assert.equal((await world.all('SELECT COUNT(*) AS n FROM catalog_card_dirty'))[0].n, 0)
  return total
}

async function recomputePart(world) {
  const free = F.limitsOf(T, 'free')
  await setMode(world, 'show')
  await clearStore(world)
  const { db, m } = meter(world.db)
  const mode = F.MODES.show.mode
  for (let i = 0; ; i += 1) { const v = await S.runCatalogCardFill(db, F.limitsOf(T, 'paid'), T0 + i * 1000, { restart: i === 0 }); if (v.status === 'current') break }
  const keys = (await world.all('SELECT family_key FROM catalog_card_families ORDER BY id')).map((r) => r.family_key)
  const single = await world.all("SELECT name_key AS k, MIN(id) AS id FROM products WHERE is_active = 1 AND name_key <> '' GROUP BY name_key HAVING COUNT(*) = 1 ORDER BY name_key")
  for (const analyzed of [false, true]) {
    if (analyzed) await world.analyze()
    const tag = analyzed ? 'analyze' : 'plain'
    for (const n of [1, 10, 164]) {
      const same = await recompute(db, m, sample(keys, n), mode, free)
      assert.equal(same.rw, 0, `${tag}: ${n} unchanged families must write 0 rows (wrote ${same.rw})`)
      assert.equal(same.calls, 1)
      pin(`recompute ${tag} ${n} unchanged read`, same.rr)
      pin(`recompute ${tag} ${n} unchanged read per family x10`, Math.round((same.rr / n) * 10))
    }
  }
  for (const n of [1, 10, 164]) {
    const picked = sample(single, n)
    await world.db.prepare('UPDATE products SET selling_price_usd = selling_price_usd + 1 WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(picked.map((r) => r.id))).run()
    const changed = await recompute(db, m, picked.map((r) => r.k), mode, free)
    pin(`recompute ${n} price-changed read`, changed.rr)
    pin(`recompute ${n} price-changed written`, changed.rw)
    const again = await recompute(db, m, picked.map((r) => r.k), mode, free)
    assert.equal(again.rw, 0, 'a second pass over the same families writes nothing')
  }
  for (const n of [1, 10, 164]) {
    const t = await marksLoop(world, db, m, sample(keys, n), mode, free, `marks ${n}`)
    pin(`marks ${n} written (the marks' own rows: claim and delete)`, t.written)
    pin(`marks ${n} calls`, t.calls); pin(`marks ${n} read`, t.read); pin(`marks ${n} visits`, t.visits)
  }
  for (const [name, n] of [['largest brand 565', 565], ['largest category 1273', 1273]]) {
    const t = await marksLoop(world, db, m, sample(keys, n), mode, free, name)
    pin(`${name} written`, t.written)
    pin(`${name} visits`, t.visits); pin(`${name} max calls in a visit`, t.maxCalls); pin(`${name} read`, t.read)
    console.log(`${name}: the Free run takes ${free.catalogCardRecomputeFamiliesPerRun} families, so ${t.visits} visits of at most ${t.maxCalls} D1 calls`)
  }
}

async function eventsPart(world) {
  const free = F.limitsOf(T, 'free'), paid = F.limitsOf(T, 'paid')
  await setMode(world, 'show')
  await clearStore(world)
  const { db, m } = meter(world.db)
  const fill = async (modeName) => { await setMode(world, modeName); for (let i = 0; ; i += 1) { const v = await S.runCatalogCardFill(db, paid, T0 + i * 1000, { restart: i === 0 }); if (v.status === 'current') break } }
  await fill('show')
  const single = await world.all("SELECT name_key AS k, MIN(id) AS id FROM products WHERE is_active = 1 AND name_key <> '' GROUP BY name_key HAVING COUNT(*) = 1 ORDER BY name_key")
  const show = F.MODES.show.mode, hide = F.MODES.hide.mode
  const [a, b, c] = [single[100], single[300], single[500]]
  await world.db.prepare('UPDATE products SET selling_price_usd = selling_price_usd + 3 WHERE id = ?1').bind(a.id).run()
  const price = await recompute(db, m, [a.k], show, free)
  pin('event price edit written', price.rw); pin('event price edit read', price.rr)
  await world.db.prepare("UPDATE products SET name = 'Renamed Cost Cream', name_key = 'renamed cost cream', name_normalized = 'renamed cost cream' WHERE id = ?1").bind(b.id).run()
  const name = await recompute(db, m, [b.k, 'renamed cost cream'], show, free)
  pin('event name edit written', name.rw); pin('event name edit read', name.rr)
  await world.db.prepare("UPDATE products SET description = 'A longer description of this product' WHERE id = ?1").bind(c.id).run()
  const description = await recompute(db, m, [c.k], show, free)
  assert.equal(description.rw, 0, 'a description edit must write 0 rows')
  pin('event description edit written', description.rw); pin('event description edit read', description.rr)
  await world.db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES('stock_transaction_permit', 'legacy-separate-pool-v1')").run()
  await world.db.prepare(`WITH RECURSIVE n(j) AS (SELECT 0 UNION ALL SELECT j+1 FROM n WHERE j<99)
    INSERT INTO products(id,name,name_key,name_normalized,barcode,sku,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,purchase_price_usd,is_active,brand,brand_compact,category,low_stock_threshold,created_at,updated_at)
    SELECT 900000+j,'Imported '||j,'imported '||j,'imported '||j,'777'||printf('%010d',j),'IMP-'||j,0,9,36000,1,4000,1,1,'Brand '||(j%60),'brand'||(j%60),'Category '||(j%30),2,'2026-12-03 00:00:00','2026-12-03 00:00:00' FROM n`).run()
  await world.db.prepare("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'").run()
  const imported = await recompute(db, m, Array.from({ length: 100 }, (_, j) => `imported ${j}`), show, free)
  pin('event import 100 written', imported.rw); pin('event import 100 read', imported.rr)
  pin('event import per product written x10', Math.round(imported.rw / 10))
  await fill('hide')
  const stocked = await world.all("SELECT name_key AS k, MIN(id) AS id FROM products WHERE is_active = 1 AND name_key <> '' AND stock_quantity > 0 GROUP BY name_key HAVING COUNT(*) = 1 ORDER BY name_key")
  const d = stocked[50]
  await world.db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES('stock_transaction_permit', 'legacy-separate-pool-v1')").run()
  await world.db.prepare('UPDATE branch_stock SET quantity = 0 WHERE product_id = ?1').bind(d.id).run()
  await world.db.prepare('UPDATE products SET stock_quantity = 0 WHERE id = ?1').bind(d.id).run()
  await world.db.prepare("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'").run()
  const out = await recompute(db, m, [d.k], hide, free)
  pin('event out of stock (hide) written', out.rw); pin('event out of stock (hide) read', out.rr)
}

async function cpuPart() {
  const stub = { prepare: (sql) => ({ bind: (...values) => ({ sql, values }) }), batch: async (items) => items.map(() => ({ results: [], meta: { rows_written: 0, rows_read: 0, changes: 0 } })) }
  const db = new D1Compat(stub)
  const free = F.limitsOf(T, 'free')
  const median = (values) => values.slice().sort((x, y) => x - y)[Math.floor(values.length / 2)]
  const time = async (fn) => { const out = []; for (let i = 0; i < 20; i += 1) { const t = process.hrtime.bigint(); await fn(); out.push(Number(process.hrtime.bigint() - t) / 1e6) } return median(out) }
  const keys = (n) => Array.from({ length: n }, (_, i) => `family key number ${i}`)
  const chunk = await time(() => db.batch(S.catalogCardDeriveStatements(S.CATALOG_CARD_KEYS_FROM_JSON, F.MODES.show.mode, { keys: JSON.stringify(keys(free.catalogCardFillFamiliesPerBatch)), ...S.catalogCardReadParams(readOf(F.MODES.show.mode)) })))
  const recomputeVisit = await time(() => S.recomputeCatalogCardKeys(db, keys(free.catalogCardRecomputeFamiliesPerRun), readOf(F.MODES.show.mode), free))
  console.log(`CPU (node, not the Worker) median of 20: one fill chunk of ${free.catalogCardFillFamiliesPerBatch} families ${chunk.toFixed(3)} ms; one recompute visit of ${free.catalogCardRecomputeFamiliesPerRun} families ${recomputeVisit.toFixed(3)} ms`)
  assert.ok(chunk < 3 && recomputeVisit < 3, 'building and translating one batch must stay well under the 10 ms of a Free request')
}

async function main() {
  const needsWorld = ['fill-show', 'fill-hide', 'plans', 'recompute', 'events'].some(wanted)
  const world = needsWorld ? await bootWorld({ tier: 'free' }) : null
  try {
    if (wanted('fill-show')) await fillPart(world, 'show')
    if (wanted('fill-hide')) await fillPart(world, 'hide')
    if (wanted('plans')) {
      await fillOnce(world, 'show')
      await world.db.prepare('INSERT INTO catalog_card_dirty (family_key) SELECT family_key FROM catalog_card_families ORDER BY id LIMIT 300').run()
      assert.equal((await world.all("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'"))[0].n, 0, 'the first pass runs without planner statistics')
      await planPart(world, 'no statistics'); await world.analyze(); await planPart(world, 'analyzed')
    }
    if (wanted('recompute')) await recomputePart(world)
    if (wanted('events')) await eventsPart(world)
    if (wanted('cpu')) await cpuPart()
  } finally {
    if (world) await world.dispose()
  }
  console.log('catalog card cost: ok')
}

main().catch((error) => { console.error(error); process.exit(1) })
