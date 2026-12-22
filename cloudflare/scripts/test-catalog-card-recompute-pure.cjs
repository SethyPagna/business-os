'use strict'
// Recompute of the catalogue ranking store (lib/catalogCardStore.ts): after editing products through the writes the tests already use (name, blank name, parent rename, brand, category, price, active
// flag, parent move and detach, stock to zero and back, a new row in an existing segment, hard delete, multi-value brands and categories, discount, new product), recomputing ONLY the families the
// edit touched (old and new key of every changed row and of its children) leaves the store equal to the independent oracle and to a from-scratch fill, in every stock mode, with 0 differences, and a
// second pass over the same keys changes nothing. The dirty-mark path (claim, stale claim, fresh claim kept, a mark made during the claim, the per-run limit) is checked the same way.
// Mutants: a schema without a count trigger (CATALOG_CARD_DB_MUTANT), a module copy (CATALOG_CARD_STORE_SOURCE). Run (from cloudflare/): node scripts/test-catalog-card-recompute-pure.cjs
const assert = require('node:assert/strict')
const O = require('./harness/catalog-card-oracle.cjs')
const F = require('./harness/catalog-card-fixtures.cjs')

const { S, T } = F.loadStore(process.env.CATALOG_CARD_STORE_SOURCE)
const T0 = Date.UTC(2026, 11, 2, 3, 0, 0)
const dumpText = (raw) => JSON.stringify(Object.entries(O.dumpStore(raw)).map(([name, rows]) => [name, rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]))).sort()]))
const readOf = (w) => ({ epoch: w.raw.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get().value, mode: w.mode })
const withIds = (raw) => JSON.stringify(['catalog_card_families', 'catalog_card_segments'].map((t) => raw.prepare(`SELECT * FROM ${t} ORDER BY id`).all()))

// The family keys an edit can touch: the key, before and after, of every changed row and of every child of one.
function affectedKeys(before, after) {
  const byBefore = new Map(before.map((p) => [p.id, p]))
  const byAfter = new Map(after.map((p) => [p.id, p]))
  const changed = new Set()
  for (const id of new Set([...byBefore.keys(), ...byAfter.keys()])) if (JSON.stringify(byBefore.get(id) ?? null) !== JSON.stringify(byAfter.get(id) ?? null)) changed.add(id)
  const keys = new Set()
  for (const [rows, byId] of [[before, byBefore], [after, byAfter]]) {
    for (const p of rows) if (changed.has(p.id) || changed.has(p.parent_id)) keys.add(O.familyKeyOf(p, byId))
  }
  return [...keys]
}

const setStock = (raw, id, quantity, extra = '') => raw.exec(`UPDATE branch_stock SET quantity = ${quantity} WHERE product_id = ${id} AND branch_id = 1; UPDATE branch_stock SET quantity = 0 WHERE product_id = ${id} AND branch_id = 2;
  UPDATE products SET stock_quantity = ${quantity}${extra} WHERE id = ${id}`)
const edits = () => [
  ['rename', (r) => r.exec("UPDATE products SET name = 'Glow Cream Plus' WHERE id = 1")],
  ['rename to blank', (r) => r.exec("UPDATE products SET name = '' WHERE id = 20")],
  ['rename back from blank', (r) => r.exec("UPDATE products SET name = 'Serum' WHERE id = 20")],
  ['parent rename', (r) => r.exec("UPDATE products SET name = 'Rose Parent Renamed' WHERE id = 7")],
  ['brand', (r) => r.exec("UPDATE products SET brand = 'Omega' WHERE id = 2")],
  ['category', (r) => r.exec("UPDATE products SET category = 'Skin' WHERE id = 5")],
  ['price', (r) => r.exec('UPDATE products SET selling_price_usd = 30 WHERE id = 3')],
  ['deactivate', (r) => { setStock(r, 17, 0); r.exec('UPDATE products SET is_active = 0 WHERE id = 17') }],
  ['reactivate', (r) => { r.exec('UPDATE products SET is_active = 1 WHERE id = 17'); setStock(r, 17, 5) }],
  ['parent move', (r) => r.exec('UPDATE products SET parent_id = 4 WHERE id = 8')],
  ['parent detach', (r) => r.exec('UPDATE products SET parent_id = NULL WHERE id = 9')],
  ['stock to zero', (r) => setStock(r, 5, 0)],
  ['stock back', (r) => setStock(r, 5, 7)],
  ['stock over the website level', (r) => setStock(r, 57, 4)],
  ['own out level raised', (r) => r.exec('UPDATE products SET out_of_stock_threshold = 9 WHERE id = 56')],
  ['new row in an existing segment', (r) => r.exec("INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, is_active, name_normalized, selling_price_usd, name_key) VALUES (60, ' Serum', 'S60', 'B60', 'Zed', 'Face', 'pcs', 0, 1, 'serum', 15, 'serum')")],
  ['new product', (r) => r.exec("INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, is_active, name_normalized, selling_price_usd, name_key) VALUES (61, 'Brand New', 'S61', 'B61', 'Newbrand', 'Newcat', 'pcs', 0, 1, 'brand new', 2, 'brand new')")],
  ['hard delete', (r) => r.exec('DELETE FROM products WHERE id = 53')],
  ['multi-value brands', (r) => r.exec("UPDATE products SET brands = 'alpha||gamma' WHERE id = 51")],
  ['multi-value categories cleared', (r) => r.exec('UPDATE products SET categories = NULL WHERE id = 50')],
  ['discount off', (r) => r.exec('UPDATE products SET discount_enabled = 0 WHERE id = 52')],
  ['hard delete of a parent under children', (r) => { setStock(r, 10, 0); r.exec('DELETE FROM branch_stock WHERE product_id = 10; DELETE FROM products WHERE id = 10') }],
]

async function runEdits(kind, modeName) {
  const w = F.openWorld(kind, modeName)
  const limits = F.limitsOf(T, 'free')
  await F.fillToEnd(S, w.db, limits, T0, {})
  const list = kind === 'edge' ? edits() : portalEdits(w.raw)
  let step = 0
  for (const [name, apply] of list) {
    const before = O.readProducts(w.raw)
    w.world.seedStockFixture(() => apply(w.raw))
    const after = O.readProducts(w.raw)
    const keys = affectedKeys(before, after)
    assert.ok(keys.length > 0, `${name}: the edit touched a family`)
    const result = await S.recomputeCatalogCardKeys(w.db, keys, readOf(w), limits)
    assert.equal(result.rest.length, 0)
    const d = F.storeDiff(w.raw, w.mode)
    assert.equal(d.total, 0, `${kind}/${modeName} after ${name}: ${JSON.stringify(d.report)}`)
    assert.equal(F.countDiff(w.raw), 0, `${kind}/${modeName} after ${name}: counts equal GROUP BY`)
    const ids = withIds(w.raw)
    const again = await S.recomputeCatalogCardKeys(w.db, keys, readOf(w), limits)
    assert.equal(again.written, 0, `${name}: a second pass writes 0`)
    assert.equal(withIds(w.raw), ids, `${name}: a second pass replaces no row`)
    step += 1
  }
  const incremental = dumpText(w.raw)
  await F.fillToEnd(S, w.db, limits, T0 + 100000, { restart: true })
  assert.equal(dumpText(w.raw), incremental, `${kind}/${modeName}: the incrementally kept store equals a from-scratch fill`)
  assert.equal(F.storeDiff(w.raw, w.mode).total, 0)
  return step
}

function portalEdits(raw) {
  const idOf = (name, brand) => raw.prepare('SELECT id FROM products WHERE name = ? AND (? IS NULL OR brand = ?) ORDER BY id LIMIT 1').get(name, brand ?? null, brand ?? null).id
  const parent = idOf('Lumi Serum Parent')
  const child = idOf('Lumi Variant Different Name')
  const twin = idOf('Twin Pair', 'Zed Brand')
  const mega = raw.prepare("SELECT id FROM products WHERE name = 'Mega Serum' ORDER BY id").all().map((r) => r.id)
  return [
    ['portal rename', (r) => r.exec(`UPDATE products SET name = 'Lumi Renamed Parent' WHERE id = ${parent}`)],
    ['portal brand', (r) => r.exec(`UPDATE products SET brand = 'Brand Moved' WHERE id = ${twin}`)],
    ['portal category', (r) => r.exec(`UPDATE products SET category = 'Hair' WHERE id = ${child}`)],
    ['portal price', (r) => r.exec(`UPDATE products SET selling_price_usd = 99 WHERE id = ${mega[0]}`)],
    ['portal deactivate', (r) => { setStock(r, mega[1], 0); r.exec(`UPDATE products SET is_active = 0 WHERE id = ${mega[1]}`) }],
    ['portal stock to zero', (r) => setStock(r, mega[2], 0)],
    ['portal stock back', (r) => setStock(r, mega[2], 12)],
    ['portal parent detach', (r) => r.exec(`UPDATE products SET parent_id = NULL WHERE id = ${child}`)],
  ]
}

;(async () => {
  const proof = []
  for (const modeName of Object.keys(F.MODES)) {
    const n = await runEdits('edge', modeName)
    proof.push(`edge/${modeName}: ${n} edits, each recomputed on its affected families only: 0 differences, second pass 0 writes, equal to a from-scratch fill`)
  }
  for (const modeName of ['show', 'hide']) proof.push(`portal/${modeName}: ${await runEdits('portal', modeName)} edits: 0 differences`)

  // the dirty-mark path
  {
    const w = F.openWorld('edge', 'hide')
    const limits = F.limitsOf(T, 'free', { catalogCardRecomputeFamiliesPerRun: 3 })
    await F.fillToEnd(S, w.db, limits, T0, {})
    const mark = (key, claim = 0) => w.raw.prepare('INSERT INTO catalog_card_dirty (family_key, claim) VALUES (?, ?) ON CONFLICT (family_key) DO UPDATE SET claim = 0 WHERE claim <> 0').run(key, claim)
    const dirty = () => w.raw.prepare('SELECT family_key, claim FROM catalog_card_dirty ORDER BY family_key').all().map((r) => ({ ...r }))
    const before = O.readProducts(w.raw)
    w.world.seedStockFixture(() => w.raw.exec("UPDATE products SET brand = 'Moved' WHERE id IN (1, 20, 50, 51, 55)"))
    const keys = affectedKeys(before, O.readProducts(w.raw))
    assert.ok(keys.length >= 4)
    for (const key of keys) mark(key)
    let calls = 0
    for (; dirty().length > 0 && calls < 10; calls += 1) {
      const r = await S.recomputeCatalogCardMarks(w.db, readOf(w), limits, T0 + 1000 * calls)
      assert.ok(r.claimed <= limits.catalogCardRecomputeFamiliesPerRun, 'a run claims at most the per-run limit')
    }
    assert.ok(calls >= 2, `${keys.length} marks needed ${calls} runs of at most ${limits.catalogCardRecomputeFamiliesPerRun}`)
    assert.equal(F.storeDiff(w.raw, w.mode).total, 0)
    assert.equal((await S.recomputeCatalogCardMarks(w.db, readOf(w), limits, T0 + 99000)).calls, 1, 'nothing marked: one call')

    mark('serum', T0 + 1000 * 3 - 10000)
    const kept = await S.recomputeCatalogCardMarks(w.db, readOf(w), limits, T0 + 3000)
    assert.equal(kept.claimed, 0, 'a fresh claim of another visit is left alone')
    assert.deepEqual(dirty().map((r) => r.family_key), ['serum'])
    const stale = await S.recomputeCatalogCardMarks(w.db, readOf(w), limits, T0 + 3000 + limits.catalogCardClaimStaleSeconds * 1000 + 1)
    assert.equal(stale.claimed, 1, 'a stale claim is opened again and recomputed')
    assert.deepEqual(dirty(), [])

    mark('glow cream')
    let seen = 0
    const hooked = { prepare: (sql) => w.db.prepare(sql), batch: async (statements) => { const out = await w.db.batch(statements); seen += 1; if (seen === 1) mark('glow cream', 1); return out } }
    const mid = await S.recomputeCatalogCardMarks(hooked, readOf(w), limits, T0 + 500000)
    assert.equal(mid.claimed, 1)
    assert.deepEqual(dirty(), [{ family_key: 'glow cream', claim: 0 }], 'a mark made during the claim stays open')
    await S.recomputeCatalogCardMarks(w.db, readOf(w), limits, T0 + 600000)
    assert.deepEqual(dirty(), [])
    assert.equal(F.storeDiff(w.raw, w.mode).total, 0)

    const many = Array.from({ length: 7 }, (_, i) => `k${i}`)
    const listed = await S.recomputeCatalogCardKeys(w.db, many, readOf(w), limits)
    assert.equal(listed.families, limits.catalogCardRecomputeFamiliesPerRun)
    assert.equal(listed.rest.length, many.length - limits.catalogCardRecomputeFamiliesPerRun)
    assert.equal(F.storeDiff(w.raw, w.mode).total, 0, 'keys of no family change nothing')
    proof.push(`marks: ${keys.length} marks in ${calls} runs of at most ${limits.catalogCardRecomputeFamiliesPerRun}; fresh claim kept, stale claim recomputed, mid-claim mark kept; 0 differences`)
  }

  // a recompute that read an older state commits after the store was refilled for the new one: it writes nothing, on both paths
  {
    const limits = F.limitsOf(T, 'free')
    const w = F.openWorld('edge', 'show')
    await F.fillToEnd(S, w.db, limits, T0, {})
    const staleRead = readOf(w)
    const hide = F.setMode(w.raw, 'hide')
    await F.fillToEnd(S, w.db, limits, T0 + 1000, { restart: false })
    assert.equal(F.storeDiff(w.raw, hide).total, 0, 'the refill for hide mode finished')
    const settled = dumpText(w.raw)
    const direct = await S.recomputeCatalogCardKeys(w.db, ['lumi parent', 'glow cream', 'id:14'], staleRead, limits)
    assert.deepEqual([direct.refused, direct.written, direct.families], [true, 0, 0], 'a recompute that read show mode is refused')
    assert.equal(dumpText(w.raw), settled, 'the direct path changed no row')
    assert.equal(F.storeDiff(w.raw, hide).total, 0)
    const oldEpoch = await S.recomputeCatalogCardKeys(w.db, ['glow cream'], { epoch: 'epoch-before', mode: hide }, limits)
    assert.deepEqual([oldEpoch.refused, oldEpoch.written], [true, 0], 'a recompute that read an older data epoch is refused')
    const level = await S.recomputeCatalogCardKeys(w.db, ['glow cream'], { epoch: readOf(w).epoch, mode: { hide: true, outLevel: 3 } }, limits)
    assert.deepEqual([level.refused, level.written], [true, 0], 'a recompute that read another out level is refused')
    w.raw.exec("INSERT INTO catalog_card_dirty (family_key) VALUES ('rose parent'), ('header title')")
    const marks = await S.recomputeCatalogCardMarks(w.db, staleRead, limits, T0 + 9000)
    assert.deepEqual([marks.refused, marks.written], [true, 0], 'the marks path is refused too')
    assert.equal(dumpText(w.raw), settled, 'the marks path changed no row')
    assert.equal(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_dirty').get().n, 2, 'a refused recompute leaves its marks')
    // extra statements run under the same gate: a refused recompute changes nothing at all, marks included; an accepted one applies them; an ungated one is refused before any write
    const dropMarks = (gate) => ({ sql: `DELETE FROM catalog_card_dirty WHERE ${gate}`, params: {} })
    const refusedExtra = await S.recomputeCatalogCardKeys(w.db, ['glow cream'], staleRead, limits, [dropMarks])
    assert.deepEqual([refusedExtra.refused, refusedExtra.written], [true, 0])
    assert.equal(dumpText(w.raw), settled, 'a refused recompute with an extra statement changed no row')
    assert.equal(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_dirty').get().n, 2, 'a refused recompute left the marks its extra statement would delete')
    await assert.rejects(() => S.recomputeCatalogCardKeys(w.db, ['glow cream'], { epoch: readOf(w).epoch, mode: hide }, limits, [() => ({ sql: 'DELETE FROM catalog_card_dirty', params: {} })]), /read gate/)
    assert.equal(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_dirty').get().n, 2, 'an extra statement without the gate is refused before anything runs')
    const acceptedExtra = await S.recomputeCatalogCardKeys(w.db, ['glow cream'], { epoch: readOf(w).epoch, mode: hide }, limits, [dropMarks])
    assert.equal(acceptedExtra.refused, false)
    assert.equal(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_dirty').get().n, 0, 'an accepted recompute applies its extra statement')
    w.raw.exec("INSERT INTO catalog_card_dirty (family_key) VALUES ('rose parent'), ('header title')")
    const marksAgain = await S.recomputeCatalogCardMarks(w.db, staleRead, limits, T0 + 9500)
    assert.equal(marksAgain.refused, true)
    const later = T0 + 9500 + (limits.catalogCardClaimStaleSeconds + 1) * 1000
    const right = await S.recomputeCatalogCardMarks(w.db, { epoch: staleRead.epoch, mode: hide }, limits, later)
    assert.deepEqual([right.refused, right.claimed], [false, 2], 'the right state recomputes the reopened claims')
    assert.equal(w.raw.prepare('SELECT COUNT(*) n FROM catalog_card_dirty').get().n, 0)
    assert.equal(F.storeDiff(w.raw, hide).total, 0)
    proof.push('stale read: a recompute under an older mode, epoch or out level writes 0 rows and keeps its marks on both paths; the store stays equal to the oracle')
  }

  for (const line of proof) console.log(line)
  console.log('catalog-card recompute: OK')
})().catch((error) => { console.error(error); process.exit(1) })
