'use strict'
// The public catalogue ranking store (migration 0334, lib/catalogCardStore.ts): the ONE derivation and the first fill / refill, proven against an independent derivation in plain JS over the raw
// products rows (scripts/harness/catalog-card-oracle.cjs shares no SQL and no code with the store).
//   1. WHOLE TABLES: on the storefront's fixture and on a hand-made edge world, in each stock mode (show, hide, hide with the website's out level 3), a fill with tiny chunks over many visits has, at EVERY visit
//      boundary, counts equal to a plain GROUP BY, every family present equal to the oracle's rows of that family and every family row equal to the roll-up of its own segments; after the last visit all four
//      tables equal the oracle with 0 differences. The same on real Free and Paid limits, with every visit inside its D1-call budget and every statement under 100 bound parameters.
//   2. REFILLS: a mode, out-level or epoch change, or `restart`, rebuilds to the oracle; a store built for the other mode never reads as current.
//   3. BUDGETS: the visit, day and D1-call stops.
//   4. TWO VISITS AT ONCE (compare-and-set): a visit that read the state before another moved it writes nothing, never moves the cursor back, never marks the store current; the end is the oracle.
//   5. A CRASH BEFORE ANY BATCH leaves every family wholly old or wholly new (the family row always equals the roll-up of its segments), and the next visits finish with 0 differences.
//   6. POSITIVE CONTROLS: a corrupted row and a wrong count are reported; the edge world holds every shape it claims.
// Mutants (CATALOG_CARD_STORE_SOURCE = a scratch copy of the module, CATALOG_CARD_DB_MUTANT = a named schema breakage) must turn it red. Run (from cloudflare/): node scripts/test-catalog-card-store-pure.cjs
const assert = require('node:assert/strict')
const O = require('./harness/catalog-card-oracle.cjs')
const F = require('./harness/catalog-card-fixtures.cjs')

const { S, T } = F.loadStore(process.env.CATALOG_CARD_STORE_SOURCE)
const DAY = 86400000
const T0 = Date.UTC(2026, 11, 2, 3, 0, 0)

const readState = (raw) => {
  const row = raw.prepare("SELECT value FROM system_flags WHERE key = 'catalog_cards_state'").get()
  return row ? S.parseCatalogCardState(row.value) : null
}
const stateText = (raw) => raw.prepare("SELECT value FROM system_flags WHERE key = 'catalog_cards_state'").get()?.value ?? null
const outLevelFlag = (raw) => raw.prepare("SELECT value FROM system_flags WHERE key = 'catalog_cards_out_level'").get()?.value ?? null
// A visit of 64 rows holds about four chunks of one family: many visits, and no family of the fixtures is larger than the cap (10 + 7 x rows + 4 <= 64 for up to 7 rows).
const tiny = (over = {}) => F.limitsOf(T, 'free', { catalogCardFillFamiliesPerBatch: 7, catalogCardClearRowsPerBatch: 5, catalogCardFillWritesPerVisit: 64, ...over })
// The node SQLite shim reports one change per statement; D1 bills every row of every index and trigger. The shim's total_changes() counts the rows the store really changes (triggers
// included, index entries not), which is what the caps must be tested against here; the billed figures come from the native cost test.
function openWorld(kind, modeName) {
  const w = F.openWorld(kind, modeName)
  const inner = w.db
  const total = () => w.raw.prepare('SELECT total_changes() AS n').get().n
  w.db = {
    prepare: (sql) => inner.prepare(sql),
    batch: async (statements) => { const before = total(); const out = await inner.batch(statements); const delta = total() - before; return out.map((r, i) => ({ ...r, meta: { ...r.meta, rows_written: i === 0 ? delta : 0 } })) },
  }
  return w
}
const epochOf = (raw) => raw.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get().value
const dumpText = (raw) => JSON.stringify(Object.entries(O.dumpStore(raw)).map(([name, rows]) => [name, rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]))).sort()]))

function recording(db, log) {
  return {
    prepare: (sql) => db.prepare(sql),
    batch: (statements) => { for (const s of statements) log.push(s); return db.batch(statements) },
  }
}
function crashing(db, k) {
  let n = 0
  return { prepare: (sql) => db.prepare(sql), batch: (statements) => { n += 1; if (n === k) throw new Error('crash'); return db.batch(statements) }, calls: () => n }
}
const bindCount = (sql) => (sql.match(/@\w+/g) || []).length

// What is in the store now, for the families the store holds, against the oracle's rows of exactly those families.
function partialDiff(raw, oracle) {
  const have = O.dumpStore(raw)
  const keys = new Set(have.segments.map((s) => s.family_key).concat(have.families.map((f) => f.family_key)))
  const want = { families: oracle.families.filter((f) => keys.has(f.family_key)), segments: oracle.segments.filter((s) => keys.has(s.family_key)), groups: [], rail: [] }
  return O.diffStore(want, { families: have.families, segments: have.segments, groups: [], rail: [] }).total
}
const consistencyDiff = (raw) => {
  const have = O.dumpStore(raw)
  return O.diffStore({ ...O.rollup(have.segments), segments: have.segments }, have).total
}
function boundary(raw, oracle, label) {
  const st = readState(raw)
  assert.equal(F.countDiff(raw), 0, `${label}: counts equal a plain GROUP BY`)
  if (st && st.cursor && st.cursor.phase === 'clear') return
  assert.equal(partialDiff(raw, oracle), 0, `${label}: families present equal the oracle`)
  assert.equal(consistencyDiff(raw), 0, `${label}: every family row equals the roll-up of its segments`)
}
function wholeDiff(raw, mode, label) {
  const d = F.storeDiff(raw, mode)
  assert.equal(d.total, 0, `${label}: whole-table differences ${JSON.stringify(d.report)}`)
  assert.equal(F.countDiff(raw), 0, `${label}: counts equal GROUP BY`)
}
async function finish(db, limits, start) {
  const visits = await F.fillToEnd(S, db, limits, start, { restart: false })
  return visits
}

;(async () => {
  const proof = []

  // 1. whole tables, every mode, tiny chunks, many visits
  for (const kind of ['portal', 'edge']) {
    for (const modeName of Object.keys(F.MODES)) {
      const w = openWorld(kind, modeName)
      const oracle = O.deriveOracle(O.readProducts(w.raw), w.mode)
      assert.ok(oracle.families.length > 5, 'the world lists families')
      const limits = tiny()
      let visits = 0
      for (let i = 0; i < 2000; i += 1) {
        const visit = await S.runCatalogCardFill(w.db, limits, T0 + i * 1000, { restart: i === 0 })
        visits += 1
        boundary(w.raw, oracle, `${kind}/${modeName} visit ${i}`)
        assert.ok(visit.stopped !== 'superseded')
        if (visit.status === 'current') break
      }
      assert.equal(readState(w.raw).status, 'current')
      assert.ok(visits > 2, `${kind}/${modeName}: the fill took ${visits} visits`)
      wholeDiff(w.raw, w.mode, `${kind}/${modeName} after the last visit`)
      assert.ok(S.catalogCardStateIsCurrent(readState(w.raw), epochOf(w.raw), w.mode))
      proof.push(`${kind}/${modeName}: ${oracle.families.length} families, ${oracle.segments.length} segments, ${visits} visits, 0 differences`)
    }
  }

  // 1b. real Free and Paid limits: budgets, one JSON parameter for the key list, under 100 bound parameters per statement
  for (const tier of ['free', 'paid']) {
    const limits = F.limitsOf(T, tier)
    for (const modeName of Object.keys(F.MODES)) {
      const w = openWorld('portal', modeName)
      const log = []
      const db = recording(w.db, log)
      const visits = await F.fillToEnd(S, db, limits, T0, {})
      for (const v of visits) assert.ok(v.calls <= limits.d1QueriesPerInvocation - limits.catalogCardQueryReserve, `${tier}: a visit made ${v.calls} calls`)
      wholeDiff(w.raw, w.mode, `${tier}/${modeName}`)
      const most = Math.max(...log.map((s) => bindCount(s.sql)))
      assert.ok(most <= 100, `${most} bound parameters in a statement`)
      assert.ok(log.some((s) => s.params && typeof s.params.keys === 'string' && s.params.keys.startsWith('[')), 'the key list is one JSON parameter')
      assert.ok(log.every((s) => !s.params || !Object.keys(s.params).some((k) => /^keys\d/.test(k))))
      proof.push(`${tier}/${modeName}: ${visits.length} visit(s), most ${Math.max(...visits.map((v) => v.calls))} calls, most ${most} bound parameters`)
    }
  }

  // 2. refills: mode, out level, epoch, restart
  {
    const w = openWorld('edge', 'show')
    await F.fillToEnd(S, w.db, tiny(), T0, {})
    wholeDiff(w.raw, w.mode, 'show built')
    for (const next of ['hide', 'hide_level3', 'show']) {
      const mode = F.setMode(w.raw, next)
      assert.equal(S.catalogCardStateIsCurrent(readState(w.raw), epochOf(w.raw), mode), false, `a store built for the other mode is not current (${next})`)
      const oracle = O.deriveOracle(O.readProducts(w.raw), mode)
      let first = true
      for (let i = 0; i < 400; i += 1) {
        const visit = await S.runCatalogCardFill(w.db, tiny(), T0 + (i + 10) * 1000)
        if (first) { assert.equal(visit.status, 'building'); first = false }
        const st = readState(w.raw)
        assert.equal(S.catalogCardStateIsCurrent(st, epochOf(w.raw), mode), visit.status === 'current')
        boundary(w.raw, oracle, `refill to ${next} visit ${i}`)
        if (visit.status === 'current') break
      }
      wholeDiff(w.raw, mode, `refill to ${next}`)
      assert.equal(readState(w.raw).outLevel, mode.outLevel)
      assert.equal(outLevelFlag(w.raw), mode.outLevel === null ? null : String(mode.outLevel))
    }
    const idle = await S.runCatalogCardFill(w.db, tiny(), T0 + 900000)
    assert.deepEqual([idle.status, idle.written, idle.chunks], ['current', 0, 0], 'a current store is left alone')
    F.setEpoch(w.raw, 'epoch-2')
    assert.equal(S.catalogCardStateIsCurrent(readState(w.raw), 'epoch-2', w.mode), false)
    await finish(w.db, tiny(), T0 + 1000000)
    assert.equal(readState(w.raw).epoch, 'epoch-2')
    wholeDiff(w.raw, w.mode, 'refill on a new epoch')
    const again = await F.fillToEnd(S, w.db, tiny(), T0 + 2000000, { restart: true })
    assert.ok(again.length > 5)
    wholeDiff(w.raw, w.mode, 'restart')
    proof.push('refill on mode, out level, epoch and restart: 0 differences each; a store for the other mode is never current')
  }

  // 3. budgets
  {
    const w = openWorld('portal', 'hide')
    const perDay = tiny({ catalogCardFillWritesPerDay: 80, catalogCardFillWritesPerVisit: 1000 })
    const day1 = await S.runCatalogCardFill(w.db, perDay, T0, { restart: true })
    assert.equal(day1.stopped, 'day_writes')
    const written = readState(w.raw).writes.n
    assert.ok(written <= 80 && written > 80 - 60, `the tally stops under the cap, within one family of it (${written})`)
    const same = await S.runCatalogCardFill(w.db, perDay, T0 + 1000)
    assert.equal(same.chunks, 0, 'the same day makes no more progress')
    assert.equal(same.stopped, 'day_writes')
    const next = await S.runCatalogCardFill(w.db, perDay, T0 + DAY)
    assert.equal(next.stopped, 'day_writes', 'a new day starts a new tally and stops at it again')
    assert.ok(next.chunks > 0)
    assert.equal(readState(w.raw).writes.day, new Date(T0 + DAY).toISOString().slice(0, 10))
    // the day's tally is one number per UTC day: a restart, a mode change, an out-level change or a new epoch on the same day starts no fresh allowance
    const w3 = openWorld('portal', 'hide')
    const dayCap = 80
    const spend = tiny({ catalogCardFillFamiliesPerBatch: 5, catalogCardClearRowsPerBatch: 20, catalogCardFillWritesPerVisit: 1e9, catalogCardFillWritesPerDay: dayCap })
    let sameDay = 0
    const visitOf = async (offset, options) => { const v = await S.runCatalogCardFill(w3.db, spend, T0 + offset, options); sameDay += v.written; return v }
    const first = await visitOf(0, { restart: true })
    assert.equal(first.stopped, 'day_writes', 'the first visit spent the day')
    const visits = [first]
    visits.push(await visitOf(1000, {}))
    visits.push(await visitOf(2000, { restart: true }))
    F.setMode(w3.raw, 'show'); visits.push(await visitOf(3000, {}))
    F.setMode(w3.raw, 'hide'); visits.push(await visitOf(4000, {}))
    F.setMode(w3.raw, 'hide_level3'); visits.push(await visitOf(5000, {}))
    F.setEpoch(w3.raw, 'epoch-restored'); visits.push(await visitOf(6000, {}))
    assert.ok(visits.every((v) => v.stopped === 'day_writes'), 'every visit of the spent day stops at the day cap')
    assert.ok(sameDay <= dayCap, `seven visits and refills on one UTC day wrote ${sameDay} rows against a day cap of ${dayCap}`)
    assert.equal(readState(w3.raw).writes.n, sameDay, 'the tally was carried through every refill of the day')
    const tomorrow = await S.runCatalogCardFill(w3.db, spend, T0 + DAY, {})
    assert.ok(tomorrow.chunks > 0 && tomorrow.written > 0, 'the next UTC day starts a fresh tally and makes progress')
    assert.equal(readState(w3.raw).writes.day, new Date(T0 + DAY).toISOString().slice(0, 10))
    const calls = F.limitsOf(T, 'free', { catalogCardFillFamiliesPerBatch: 3, catalogCardFillWritesPerVisit: 1e9, catalogCardFillWritesPerDay: 1e9 })
    const w2 = openWorld('portal', 'hide')
    const visit = await S.runCatalogCardFill(w2.db, calls, T0, { restart: true })
    assert.equal(visit.stopped, 'calls')
    assert.ok(visit.calls <= calls.d1QueriesPerInvocation - calls.catalogCardQueryReserve + 1, `calls ${visit.calls}`)
    assert.ok(visit.calls >= calls.d1QueriesPerInvocation - calls.catalogCardQueryReserve - 1)
    await finish(w2.db, calls, T0 + 1000)
    wholeDiff(w2.raw, w2.mode, 'finished after a call-budget stop')
    proof.push(`budget stops: day writes, call budget (${visit.calls} calls of ${calls.d1QueriesPerInvocation - calls.catalogCardQueryReserve})`)
  }

  // 4. two visits at once
  {
    const limits = tiny({ catalogCardFillFamiliesPerBatch: 5 })
    // A reads the cursor, B completes a chunk, A tries to complete its chunk
    let w = openWorld('edge', 'hide')
    await S.runCatalogCardFill(w.db, limits, T0, { restart: true })
    const before = readState(w.raw).cursor
    let snap
    const a = await S.runCatalogCardFill(w.db, limits, T0 + 1000, { afterRead: async () => { await S.runCatalogCardFill(w.db, limits, T0 + 2000); snap = { dump: dumpText(w.raw), state: stateText(w.raw), cursor: readState(w.raw).cursor } } })
    assert.notDeepEqual(snap.cursor, before, 'B moved the cursor')
    assert.equal(a.stopped, 'superseded')
    assert.equal(a.families, 0)
    assert.equal(a.written, 0, 'the stale chunk wrote nothing')
    assert.equal(dumpText(w.raw), snap.dump, 'the stale visit changed no row')
    assert.equal(stateText(w.raw), snap.state, 'the stale visit did not move the cursor back')
    await finish(w.db, limits, T0 + 3000)
    wholeDiff(w.raw, w.mode, 'after the interleaved visits')

    // B finishes the whole fill while A is stale
    w = openWorld('edge', 'hide')
    await S.runCatalogCardFill(w.db, limits, T0, { restart: true })
    const done = await S.runCatalogCardFill(w.db, limits, T0 + 1000, { afterRead: async () => { await F.fillToEnd(S, w.db, F.limitsOf(T, 'free'), T0 + 2000, { restart: false }); snap = { dump: dumpText(w.raw), state: stateText(w.raw) } } })
    assert.equal(done.stopped, 'superseded')
    assert.equal(dumpText(w.raw), snap.dump)
    assert.equal(stateText(w.raw), snap.state)
    assert.equal(readState(w.raw).status, 'current', 'a stale visit does not undo or redo a finished fill')
    wholeDiff(w.raw, w.mode, 'B finished first')

    // both start a refill: the later start finds the state changed
    w = openWorld('edge', 'show')
    await F.fillToEnd(S, w.db, limits, T0, {})
    F.setMode(w.raw, 'hide')
    const hideMode = F.MODES.hide.mode
    const started = await S.runCatalogCardFill(w.db, limits, T0 + 1000, { afterRead: async () => {
      F.setMode(w.raw, 'hide_level3')
      await S.runCatalogCardFill(w.db, limits, T0 + 2000)
      snap = { dump: dumpText(w.raw), state: stateText(w.raw) }
    } })
    assert.equal(started.stopped, 'superseded')
    assert.equal(dumpText(w.raw), snap.dump)
    assert.equal(stateText(w.raw), snap.state)
    assert.equal(readState(w.raw).outLevel, 3)
    assert.equal(outLevelFlag(w.raw), '3', 'the loser did not overwrite the out level')
    assert.equal(S.catalogCardStateIsCurrent(readState(w.raw), epochOf(w.raw), hideMode), false)
    F.setMode(w.raw, 'hide_level3')
    await finish(w.db, limits, T0 + 3000)
    wholeDiff(w.raw, F.MODES.hide_level3.mode, 'after the competing starts')

    // the mode changes under a stale visit that is mid-fill
    w = openWorld('edge', 'show')
    await S.runCatalogCardFill(w.db, limits, T0, { restart: true })
    await S.runCatalogCardFill(w.db, limits, T0 + 500)
    const stale = await S.runCatalogCardFill(w.db, limits, T0 + 1000, { afterRead: async () => {
      F.setMode(w.raw, 'hide')
      await S.runCatalogCardFill(w.db, limits, T0 + 2000)
      snap = { dump: dumpText(w.raw), state: stateText(w.raw) }
    } })
    assert.equal(stale.stopped, 'superseded')
    assert.equal(stale.written, 0)
    assert.equal(dumpText(w.raw), snap.dump, 'a visit with the old mode wrote no row of the old mode')
    await finish(w.db, limits, T0 + 3000)
    wholeDiff(w.raw, F.MODES.hide.mode, 'after the mode changed under a stale visit')

    // only the website's out level changes (none -> 5) under a stale visit that is in the clear phase: the cursor and the mode are the same, so only the out-level comparison refuses it
    const level5 = { hide: true, outLevel: 5 }
    const setLevel5 = (raw) => { F.setMode(raw, 'hide_level3'); raw.exec("UPDATE settings SET value = '5' WHERE key = 'customer_portal_out_of_stock_threshold'") }
    const clearOnly = tiny({ catalogCardClearRowsPerBatch: 3, d1QueriesPerInvocation: 7, catalogCardQueryReserve: 1, catalogCardFillWritesPerVisit: 1e9 })
    w = openWorld('edge', 'hide')
    await F.fillToEnd(S, w.db, limits, T0, {})
    await S.runCatalogCardFill(w.db, clearOnly, T0 + 500, { restart: true })
    assert.deepEqual(readState(w.raw).cursor, { phase: 'clear', after: null }, 'the store is being cleared')
    assert.ok(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_segments').get().n > 10, 'rows are left to clear')
    const levelStale = await S.runCatalogCardFill(w.db, clearOnly, T0 + 1000, { afterRead: async () => {
      setLevel5(w.raw)
      await S.runCatalogCardFill(w.db, clearOnly, T0 + 2000)
      snap = { dump: dumpText(w.raw), state: stateText(w.raw) }
    } })
    assert.equal(readState(w.raw).outLevel, 5, 'the winner started the refill for level 5')
    assert.deepEqual(readState(w.raw).cursor, { phase: 'clear', after: null }, 'the winner is still clearing: only the out level differs from the stale visit gate')
    assert.equal(levelStale.stopped, 'superseded')
    assert.equal(levelStale.written, 0, 'the stale visit that read no out level cleared nothing')
    assert.equal(dumpText(w.raw), snap.dump)
    assert.equal(stateText(w.raw), snap.state)
    await finish(w.db, limits, T0 + 3000)
    wholeDiff(w.raw, level5, 'after the website out level changed under a stale visit')

    // a stale visit in the clear phase while the winner has already written families: its deletes find the gate shut and take none of the winner's rows
    w = openWorld('edge', 'hide')
    await F.fillToEnd(S, w.db, limits, T0, {})
    await S.runCatalogCardFill(w.db, clearOnly, T0 + 500, { restart: true })
    const clearStale = await S.runCatalogCardFill(w.db, clearOnly, T0 + 1000, { afterRead: async () => {
      for (let i = 0; i < 400; i += 1) {
        await S.runCatalogCardFill(w.db, limits, T0 + 2000 + i)
        const cursor = readState(w.raw).cursor
        if (cursor && cursor.phase === 'names' && cursor.after) break
      }
      assert.equal(readState(w.raw).cursor.phase, 'names', 'the winner has reached the names phase')
      snap = { dump: dumpText(w.raw), state: stateText(w.raw) }
    } })
    assert.equal(clearStale.stopped, 'superseded')
    assert.equal(clearStale.written, 0, 'the stale clear deleted nothing')
    assert.equal(dumpText(w.raw), snap.dump, 'no row the winner wrote was deleted')
    await finish(w.db, limits, T0 + 100000)
    wholeDiff(w.raw, w.mode, 'after a stale clear met a winner in the names phase')

    // two visits that alternate chunk by chunk to the end
    w = openWorld('portal', 'hide')
    await S.runCatalogCardFill(w.db, limits, T0, { restart: true })
    let lost = 0
    for (let i = 0; i < 400; i += 1) {
      let status = 'building'
      const v = await S.runCatalogCardFill(w.db, limits, T0 + i * 10, { afterRead: async () => { const b = await S.runCatalogCardFill(w.db, limits, T0 + i * 10 + 5); if (b.status === 'current') status = 'current' } })
      if (v.stopped === 'superseded') lost += 1
      if (status === 'current' || v.status === 'current') break
    }
    assert.ok(lost > 5, 'the stale visits were refused')
    assert.equal(readState(w.raw).status, 'current')
    wholeDiff(w.raw, w.mode, 'alternating visits')
    proof.push(`two visits at once: ${lost} stale visits refused with no write, cursor never moved back, out level kept; store = oracle`)
  }

  // 5. a crash before any batch of a fill
  for (const modeName of ['show', 'hide']) {
    let completedAt = 0
    for (let k = 1; k < 400; k += 1) {
      const w = openWorld('edge', modeName)
      const oracle = O.deriveOracle(O.readProducts(w.raw), w.mode)
      const crash = crashing(w.db, k)
      const limits = F.limitsOf(T, 'free', { catalogCardFillFamiliesPerBatch: 6, catalogCardClearRowsPerBatch: 5 })
      let crashed = false
      try { await S.runCatalogCardFill(crash, limits, T0, { restart: true }) } catch (error) { assert.equal(error.message, 'crash'); crashed = true }
      boundary(w.raw, oracle, `${modeName} crash before batch ${k}`)
      if (!crashed) { completedAt = k; break }
      await finish(w.db, limits, T0 + 5000)
      wholeDiff(w.raw, w.mode, `${modeName} resumed after a crash before batch ${k}`)
    }
    assert.ok(completedAt > 3, 'the crash loop reached a fill that did not crash')
    proof.push(`${modeName}: a crash before each of the ${completedAt - 1} batches leaves whole families and resumes to 0 differences`)
  }

  // 6. positive controls
  {
    const w = openWorld('edge', 'hide')
    await F.fillToEnd(S, w.db, F.limitsOf(T, 'free'), T0, {})
    wholeDiff(w.raw, w.mode, 'control baseline')
    const have = O.dumpStore(w.raw)
    assert.ok(!have.segments.some((s) => s.family_key === 'id:14' || s.family_key === 'lumi parent' && s.name_key === 'lumi child two'), 'a sold-out row of hide mode has no segment (no brand, category or name of it is in the store)')
    assert.ok(have.segments.every((s) => !('sellable' in s)), 'the segment key carries no sold-out flag')
    assert.ok(have.segments.some((s) => s.promo === 1) && have.segments.some((s) => s.promo === 0), 'both promo bits occur')
    assert.ok(have.families.some((f) => f.family_key.startsWith('id:')), 'blank-named families occur')
    assert.ok(have.families.some((f) => f.segments > 1), 'a family with several segments (brand or category disagree)')
    assert.ok(have.segments.some((s) => s.initial === F.KH_BRAND.slice(0, 1)) || have.segments.some((s) => /[^\x00-\x7f]/.test(s.initial)), 'a Khmer initial occurs')
    assert.ok(have.segments.some((s) => s.rows_n === 3), 'three names that differ only in case and spaces make one segment')
    assert.ok(have.groups.some((g) => g.families > 1) && have.rail.length > 1)
    const keyOf = (id) => O.familyKeyOf(O.readProducts(w.raw).find((p) => p.id === id), new Map(O.readProducts(w.raw).map((p) => [p.id, p])))
    assert.equal(keyOf(5), 'lumi parent', 'children of an inactive parent keep the parent key')
    assert.ok(have.families.some((f) => f.family_key === 'lumi parent'), 'an inactive parent with active children is a family')
    assert.ok(have.families.some((f) => f.family_key === 'id:15'), 'a blank-named parent roots its child')
    assert.ok(have.families.some((f) => f.family_key === 'header title'), 'a group header row roots its children')
    assert.ok(!have.segments.some((s) => s.family_key === 'gone for good'), 'an inactive product has no segment')
    const flat = openWorld('edge', 'show')
    await F.fillToEnd(S, flat.db, F.limitsOf(T, 'free'), T0, {})
    assert.ok(O.dumpStore(flat.raw).families.length > have.families.length, 'hide mode lists fewer families than show mode')
    w.raw.exec('UPDATE catalog_card_segments SET rows_n = rows_n + 1 WHERE id = (SELECT MIN(id) FROM catalog_card_segments)')
    assert.ok(F.storeDiff(w.raw, w.mode).total >= 1, 'a corrupted segment is reported')
    w.raw.exec('UPDATE catalog_card_groups SET families = families + 1 WHERE id = (SELECT MIN(id) FROM catalog_card_groups)')
    assert.ok(F.countDiff(w.raw) >= 1, 'a wrong count is reported')
    w.raw.exec('UPDATE catalog_card_families SET price_max = price_max + 1 WHERE id = (SELECT MIN(id) FROM catalog_card_families)')
    assert.ok(consistencyDiff(w.raw) >= 1, 'a family that disagrees with its segments is reported')
    proof.push('positive controls: corrupted segment, wrong count and a family off its segments are all reported; the edge world holds every shape')
  }

  // 7. THE HARD BOUNDS: every batch is planned from its largest possible write, so a visit and a day cannot pass their caps
  {
    // 50 children, each with its own brand and category: 50 segments in one family
    const addOneBig = (w, base, label) => w.world.seedStockFixture(() => w.raw.exec(`INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, is_active, name_normalized, selling_price_usd, name_key)
      VALUES (${base}, 'Big Family${label}', 'BIG-${base}', 'BIGB-${base}', 'Zeta', 'Face', 'pcs', 0, 1, 'big family${label}', 5, 'big family${label}');
      WITH RECURSIVE n(j) AS (SELECT 1 UNION ALL SELECT j + 1 FROM n WHERE j < 50)
      INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, is_active, name_normalized, selling_price_usd, name_key, parent_id)
      SELECT ${base} + j, 'Big Child ${label}' || j, 'BIG-${base}-' || j, 'BIGB-${base}-' || j, 'Brand ' || j, 'Cat ' || j, 'pcs', 5, 1, 'big child ${label}' || j, 5, 'big child ${label}' || j, ${base} FROM n`))
    const addBigFamily = (w) => { addOneBig(w, 700, ''); addOneBig(w, 800, ' b'); addOneBig(w, 900, ' c') }
    const candidateRows = (raw, key) => {
      const own = key.startsWith('id:')
        ? 1 + raw.prepare('SELECT COUNT(*) AS n FROM products WHERE parent_id = ?').get(Number(key.slice(3))).n
        : raw.prepare('SELECT COUNT(*) AS n FROM products WHERE name_key = ?').get(key).n + raw.prepare('SELECT COUNT(*) AS n FROM products WHERE parent_id IN (SELECT id FROM products WHERE name_key = ?)').get(key).n
      return own
    }
    const size = (over) => tiny({ catalogCardFillFamiliesPerBatch: 7, catalogCardClearRowsPerBatch: 500, ...over })

    const free = F.limitsOf(T, 'free')
    const fb = S.catalogCardFillBounds(free)
    assert.deepEqual([S.catalogCardClearRows(free), fb.clearBatch, fb.chunkBudget, fb.visit, fb.day(3)], [100, 2000, 2000, 8012, 20036], 'the Free bounds are constants of the two caps')
    assert.equal(S.catalogCardChunkWritesMax(1, 1), S.CATALOG_CARD_FAMILY_WRITES_MAX + S.CATALOG_CARD_SEGMENT_WRITES_MAX + S.CATALOG_CARD_BATCH_STATE_WRITES)

    for (const modeName of ['show', 'hide']) {
      const w = openWorld('edge', modeName)
      addBigFamily(w)
      const limits = size({ catalogCardFillWritesPerVisit: 400, catalogCardFillWritesPerDay: 800 })
      const bounds = S.catalogCardFillBounds(limits)
      const log = []
      const db = recording(w.db, log)
      const visits = []
      const perDay = new Map()
      for (let i = 0; i < 4000; i += 1) {
        const at = T0 + Math.floor(i / 3) * DAY + (i % 3) * 1000
        const v = await S.runCatalogCardFill(db, limits, at, { restart: i === 0 })
        visits.push(v)
        const day = new Date(at).toISOString().slice(0, 10)
        perDay.set(day, (perDay.get(day) || 0) + v.written)
        assert.ok(v.written <= limits.catalogCardFillWritesPerVisit, `${modeName}: a visit wrote ${v.written} against a cap of ${limits.catalogCardFillWritesPerVisit}`)
        if (v.status === 'current') break
      }
      assert.equal(readState(w.raw).status, 'current')
      for (const [day, n] of perDay) assert.ok(n <= limits.catalogCardFillWritesPerDay, `${modeName}: ${day} wrote ${n} against a day cap of ${limits.catalogCardFillWritesPerDay}`)
      assert.ok(visits.some((v) => v.stopped === 'visit_writes'), `${modeName}: the visit cap was reached`)
      const lists = [...new Set(log.filter((s) => s.params && typeof s.params.keys === 'string').map((s) => s.params.keys))].map((text) => JSON.parse(text))
      assert.ok(lists.some((keys) => keys.includes('big family') && keys.length === 1), `${modeName}: the large family runs alone`)
      for (const keys of lists) {
        const rows = keys.reduce((sum, k) => sum + candidateRows(w.raw, k), 0)
        assert.ok(keys.length === 1 || S.catalogCardChunkWritesMax(keys.length, rows) <= bounds.chunkBudget, `${modeName}: a chunk of ${keys.length} families holds ${rows} rows, planned ${S.catalogCardChunkWritesMax(keys.length, rows)} against ${bounds.chunkBudget}`)
      }
      assert.ok(lists.some((keys) => keys.length > 1), 'small families still share a chunk')
      wholeDiff(w.raw, w.mode, `${modeName} with a large family under tight caps`)
      proof.push(`bounds ${modeName}: ${visits.length} visits over ${perDay.size} days under caps ${limits.catalogCardFillWritesPerVisit}/${limits.catalogCardFillWritesPerDay}; chunks cut by rows (the large family alone); store = oracle`)
    }

    // a family that alone could pass the cap is never written: it is listed in the state and the store is never current
    {
      const w = openWorld('edge', 'show')
      addBigFamily(w)
      const limits = size({ catalogCardFillWritesPerVisit: 300, catalogCardFillWritesPerDay: 300 })
      const log = []
      const db = recording(w.db, log)
      let last
      for (let i = 0; i < 4000; i += 1) {
        last = await S.runCatalogCardFill(db, limits, T0 + i * DAY, { restart: i === 0 })
        if (last.status !== 'building') break
      }
      assert.equal(last.status, 'quarantined', 'a fill that skipped a family does not end current')
      const bigKeys = ['big family', 'big family b', 'big family c']
      assert.deepEqual(last.oversize, bigKeys)
      assert.deepEqual(readState(w.raw).oversize, bigKeys)
      assert.equal(S.catalogCardStateIsCurrent(readState(w.raw), epochOf(w.raw), w.mode), false)
      const have = O.dumpStore(w.raw)
      assert.ok(!have.families.some((f) => bigKeys.includes(f.family_key)) && !have.segments.some((s) => bigKeys.includes(s.family_key)), 'the large families are left unwritten')
      const oracle = O.deriveOracle(O.readProducts(w.raw), w.mode)
      const expected = O.rollup(oracle.segments.filter((s) => !bigKeys.includes(s.family_key)))
      assert.equal(O.diffStore(expected, have).total, 0, 'every other family equals the oracle')
      assert.ok(!log.some((s) => s.params && typeof s.params.keys === 'string' && bigKeys.some((k) => JSON.parse(s.params.keys).includes(k))), 'no statement carried a large family')
      const idle = await S.runCatalogCardFill(w.db, limits, T0 + 9000 * DAY)
      assert.deepEqual([idle.status, idle.written], ['quarantined', 0], 'a quarantined store is left alone until a restart')
      const refused = await S.recomputeCatalogCardKeys(w.db, ['serum'], { epoch: epochOf(w.raw), mode: w.mode }, limits)
      assert.equal(refused.refused, true, 'nothing recomputes into a quarantined store')
      proof.push('oversize: a family above the cap is listed in the state, left unwritten, the store ends quarantined and every other family equals the oracle')
    }

    // the clear phase is sized from the cap and every clear batch stays under it
    {
      const w = openWorld('edge', 'show')
      await F.fillToEnd(S, w.db, F.limitsOf(T, 'free'), T0, {})
      const limits = size({ catalogCardFillWritesPerVisit: 1000, catalogCardFillWritesPerDay: 100000 })
      const bounds = S.catalogCardFillBounds(limits)
      assert.equal(S.catalogCardClearRows(limits), 12, 'the clear batch is cut from the cap, not taken from the plan (500)')
      const log = []
      const db = recording(w.db, log)
      const visits = []
      for (let i = 0; i < 4000; i += 1) {
        visits.push(await S.runCatalogCardFill(db, limits, T0 + 1000 + i * 1000, { restart: i === 0 }))
        if (visits[visits.length - 1].status === 'current') break
      }
      const clears = log.filter((s) => s.sql.startsWith('DELETE FROM catalog_card_segments WHERE id IN'))
      assert.ok(clears.length > 3 && clears.every((s) => s.params.n === 12), 'the clear deletes 12 rows of each table at a time')
      for (const v of visits) assert.ok(v.written <= limits.catalogCardFillWritesPerVisit, `a visit wrote ${v.written}`)
      assert.ok(bounds.clearBatch <= limits.catalogCardFillWritesPerVisit / 4)
      wholeDiff(w.raw, w.mode, 'a refill whose clear phase is cut from the cap')
      proof.push(`clear phase: ${clears.length} clear batches of ${S.catalogCardClearRows(limits)} rows per table, every visit under its cap`)
    }
  }

  for (const line of proof) console.log(line)
  console.log('catalog-card store: OK')
})().catch((error) => { console.error(error); process.exit(1) })
