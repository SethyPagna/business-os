'use strict'
// The fill's day tally and visit cap (lib/catalogCardStore.ts, "THE HARD BOUNDS"). The tally is the one number of rows written per UTC day in the state row; it is written INSIDE the batch it
// counts, as that batch's planned maximum, so it is never below what the day really wrote (less the state rows outside it: CATALOG_CARD_VISIT_STATE_WRITES per visit).
//   a. refills that are ONE chunk each, on one UTC day: the chunk that finishes a fill is counted.
//   b. a visit that throws right after its first chunk leaves that chunk in the tally; if every visit dies there, the day cap still stops the fill.
//   c. a visit stamped before the state's day neither resets nor lowers the tally (the later day wins).
//   d. the visit cap is a cap (a mutant that multiplies it must turn this red by name).
// Real rows written are the node SQLite shim's total_changes() (rows the store really changes, triggers included, index entries not); the billed figures are in the native cost test.
// CATALOG_CARD_STORE_SOURCE = a scratch copy of the module (a mutant or an older version) runs against it. Run (from cloudflare/): node scripts/test-catalog-card-day-tally-pure.cjs
const assert = require('node:assert/strict')
const F = require('./harness/catalog-card-fixtures.cjs')

const { S, T } = F.loadStore(process.env.CATALOG_CARD_STORE_SOURCE)
const T0 = Date.UTC(2026, 11, 2, 3, 0, 0)
const tiny = (over = {}) => F.limitsOf(T, 'free', { catalogCardFillFamiliesPerBatch: 7, catalogCardClearRowsPerBatch: 5, catalogCardFillWritesPerVisit: 64, ...over })
const total = (raw) => raw.prepare('SELECT total_changes() AS n').get().n
const readTally = (raw) => JSON.parse(raw.prepare("SELECT value FROM system_flags WHERE key = 'catalog_cards_state'").get().value).writes
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10)
const outside = S.CATALOG_CARD_VISIT_STATE_WRITES

function openWorld(kind, modeName) {
  const w = F.openWorld(kind, modeName)
  const inner = w.db
  w.db = {
    prepare: (sql) => inner.prepare(sql),
    batch: async (statements) => { const before = total(w.raw); const out = await inner.batch(statements); const delta = total(w.raw) - before; return out.map((r, i) => ({ ...r, meta: { ...r.meta, rows_written: i === 0 ? delta : 0 } })) },
  }
  return w
}

const parts = {
  async 'a. one-chunk refills on one UTC day'() {
    const w = openWorld('edge', 'show')
    const dayCap = 1500
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 1000, catalogCardClearRowsPerBatch: 1000, catalogCardFillWritesPerVisit: dayCap, catalogCardFillWritesPerDay: dayCap })
    const fb = S.catalogCardFillBounds(limits)
    const start = total(w.raw)
    let stopped = null
    let visits = 0
    while (visits < 200 && !stopped) {
      const v = await S.runCatalogCardFill(w.db, limits, T0 + visits * 1000, { restart: true })
      visits += 1
      stopped = v.stopped === 'day_writes' ? v : null
      const real = total(w.raw) - start
      const tally = readTally(w.raw)
      assert.equal(tally.day, dayOf(T0))
      assert.ok(tally.n >= real - outside * visits, `after ${visits} visits the day tally is ${tally.n} but ${real} rows were written (${outside} per visit are outside it)`)
    }
    assert.ok(stopped, 'the day cap stopped the refills of one UTC day')
    const real = total(w.raw) - start
    assert.ok(real <= dayCap + outside * visits, `one-chunk refills wrote ${real} rows on one UTC day against a cap of ${dayCap} + ${outside} per visit`)
    assert.ok(real <= fb.day(visits), `the stated day bound ${fb.day(visits)}`)
    return `${visits} one-chunk refills on one UTC day wrote ${real} rows against a cap of ${dayCap} (bound ${fb.day(visits)})`
  },

  async 'b. a visit that dies after its first chunk'() {
    const w = openWorld('portal', 'hide')
    const dayCap = 400
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 3, catalogCardClearRowsPerBatch: 1000, catalogCardFillWritesPerVisit: 1e9, catalogCardFillWritesPerDay: dayCap })
    const dyingAfterFirstChunk = (db) => {
      let committed = 0
      return {
        prepare: (sql) => db.prepare(sql),
        batch: async (statements) => {
          if (committed >= 1) throw new Error('visit dies')
          const out = await db.batch(statements)
          if (statements[statements.length - 1].sql.startsWith('UPDATE system_flags SET value = @state')) committed += 1
          return out
        },
      }
    }
    const start = total(w.raw)
    let ended = null
    let visits = 0
    let crashes = 0
    while (visits < 400 && !ended) {
      const before = total(w.raw)
      try {
        ended = await S.runCatalogCardFill(dyingAfterFirstChunk(w.db), limits, T0 + visits * 1000, { restart: visits === 0 })
      } catch (error) {
        assert.equal(error.message, 'visit dies')
        crashes += 1
      }
      visits += 1
      const tally = readTally(w.raw)
      const real = total(w.raw) - start
      assert.ok(tally.n >= real - outside * visits, `a visit that died after its first chunk: tally ${tally.n} but ${real} rows were written after ${visits} visits (${outside} per visit are outside it)`)
      assert.ok(total(w.raw) > before, 'each visit committed its first chunk')
    }
    assert.ok(crashes > 3 && ended, 'the visits died one after the other until the day cap ended the fill')
    assert.equal(ended.stopped, 'day_writes', 'the cap stops a fill whose every visit dies')
    const real = total(w.raw) - start
    assert.ok(real <= dayCap + outside * visits, `${visits} dying visits wrote ${real} rows against a day cap of ${dayCap}`)
    return `${crashes} visits that died after their first chunk wrote ${real} rows against a day cap of ${dayCap}`
  },

  async 'b2. a visit that dies after a clear batch'() {
    const w = openWorld('portal', 'hide')
    await F.fillToEnd(S, w.db, tiny({ catalogCardFillFamiliesPerBatch: 50, catalogCardFillWritesPerVisit: 1e9, catalogCardFillWritesPerDay: 1e9 }), T0, {})
    const dayCap = 420
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 3, catalogCardClearRowsPerBatch: 5, catalogCardFillWritesPerVisit: 1e9, catalogCardFillWritesPerDay: dayCap })
    const dyingAfterFirstClear = (db) => {
      let cleared = 0
      return {
        prepare: (sql) => db.prepare(sql),
        batch: async (statements) => {
          if (cleared >= 1) throw new Error('visit dies')
          const out = await db.batch(statements)
          if (statements[0].sql.startsWith('DELETE FROM catalog_card_segments WHERE id IN')) cleared += 1
          return out
        },
      }
    }
    const start = total(w.raw)
    let ended = null
    let visits = 0
    while (visits < 400 && !ended) {
      try {
        ended = await S.runCatalogCardFill(dyingAfterFirstClear(w.db), limits, T0 + 86400000 + visits * 1000, { restart: visits === 0 })
      } catch (error) {
        assert.equal(error.message, 'visit dies')
      }
      visits += 1
      const tally = readTally(w.raw)
      const real = total(w.raw) - start
      assert.ok(tally.n >= real - outside * visits, `a visit that died after a clear batch: tally ${tally.n} but ${real} rows were written after ${visits} visits (${outside} per visit are outside it)`)
    }
    assert.ok(ended && ended.stopped === 'day_writes', 'the day cap stops a refill whose every visit dies after a clear batch')
    const real = total(w.raw) - start
    assert.ok(real <= dayCap + outside * visits, `${visits} dying visits wrote ${real} rows against a day cap of ${dayCap}`)
    return `${visits} visits that died after a clear batch wrote ${real} rows against a day cap of ${dayCap}`
  },

  async 'c. a visit stamped before the state day'() {
    const w = openWorld('portal', 'hide')
    const dayCap = 400
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 3, catalogCardClearRowsPerBatch: 1000, catalogCardFillWritesPerVisit: dayCap, catalogCardFillWritesPerDay: dayCap })
    const midnight = Date.UTC(2026, 11, 4)
    const start = total(w.raw)
    await S.runCatalogCardFill(w.db, limits, midnight + 1000, { restart: true })
    let last = readTally(w.raw)
    assert.deepEqual([last.day, last.n > 0], [dayOf(midnight), true])
    let visits = 1
    let stopped = 0
    for (let i = 0; i < 40; i += 1) {
      const behind = i % 2 === 0
      const v = await S.runCatalogCardFill(w.db, limits, behind ? midnight - 500 : midnight + 2000 + i, {})
      visits += 1
      if (v.stopped === 'day_writes') stopped += 1
      const now = readTally(w.raw)
      assert.equal(now.day, dayOf(midnight), `a visit stamped before midnight moved the tally to ${now.day}`)
      assert.ok(now.n >= last.n, `a visit stamped before the state's day lowered the tally from ${last.n} to ${now.n}`)
      last = now
    }
    assert.ok(stopped > 0, 'the cap bit')
    const real = total(w.raw) - start
    assert.ok(real <= dayCap + outside * visits, `visits with a clock behind wrote ${real} rows on one UTC day against a cap of ${dayCap}`)
    return `${visits} visits, half stamped before midnight, wrote ${real} rows on one UTC day against a cap of ${dayCap}`
  },

  async 'd. the visit cap is a cap'() {
    const w = openWorld('portal', 'show')
    const visitCap = 120
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 7, catalogCardClearRowsPerBatch: 1000, catalogCardFillWritesPerVisit: visitCap, catalogCardFillWritesPerDay: 1e9 })
    const fb = S.catalogCardFillBounds(limits)
    const visits = []
    for (let i = 0; i < 400; i += 1) {
      const before = total(w.raw)
      const v = await S.runCatalogCardFill(w.db, limits, T0 + i * 1000, { restart: i === 0 })
      visits.push({ stopped: v.stopped, real: total(w.raw) - before })
      if (v.status === 'current') break
    }
    const full = visits.filter((v) => v.stopped === 'visit_writes')
    assert.ok(full.length >= 5, `the visit cap ended only ${full.length} visits: a cap of ${visitCap} rows must cut this fill into at least 6 visits`)
    for (const v of visits) assert.ok(v.real <= visitCap + outside && v.real <= fb.visit, `the visit cap: a visit wrote ${v.real} rows against a cap of ${visitCap} (bound ${fb.visit})`)
    assert.ok(Math.max(...full.map((v) => v.real)) > visitCap / 2, 'a visit that stops at the cap has used most of it')
    return `${full.length} visits stopped at a cap of ${visitCap}, the largest wrote ${Math.max(...visits.map((v) => v.real))}`
  },
}

;(async () => {
  let red = 0
  for (const [name, run] of Object.entries(parts)) {
    try { console.log(`${name}: ${await run()}`) } catch (error) { red += 1; console.error(`RED ${name}: ${error.message}`) }
  }
  if (red) process.exit(1)
  console.log('catalog-card day tally: OK')
})()
