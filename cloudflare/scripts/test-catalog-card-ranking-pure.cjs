'use strict'
// The catalogue ranking store against the REAL public route (routes/portal.ts over real SQLite with every migration, scripts/harness/portal-world.cjs): for the browse of the storefront (no typed text) in
// every view and sort, in each stock mode, the family keys in store order, the total and the letter rail equal what the route returns today for the same world, on EVERY page of 24 (not a sample), on the
// storefront's fixture and on the edge world. The settings values the route reads as "hide" and "show" give the mode lib/catalogCardStore.ts derives from them.
// Run (from cloudflare/): node scripts/test-catalog-card-ranking-pure.cjs
const assert = require('node:assert/strict')
const O = require('./harness/catalog-card-oracle.cjs')
const F = require('./harness/catalog-card-fixtures.cjs')

const { S, T } = F.loadStore(process.env.CATALOG_CARD_STORE_SOURCE)
const PAGE = 24
const VIEWS = ['brand', 'category', 'all']
const SORTS = ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc']

// The order of the stored families per view and sort (ties end on family_key, the route's family_root_id).
const GROUP_KEY = { brand: 'brand_sort', category: 'category_sort', all: null }
function orderSql(view, sort) {
  const group = GROUP_KEY[view] ? `${GROUP_KEY[view]}, ` : ''
  const price = { price_asc: 'price_max ASC, ', price_desc: 'price_max DESC, ' }[sort] || ''
  return `${group}${price}family_name ${sort === 'name_desc' ? 'DESC' : 'ASC'}, family_key`
}

// `featured` puts the promoted families first (the route computes that live); the store only has to hold the candidates and the order of the rest.
function promotedKeysOf(raw, mode) {
  const products = O.readProducts(raw)
  const byId = new Map(products.map((p) => [p.id, p]))
  const keys = new Set()
  for (const p of products) {
    const listed = p.is_active === 1 && (!mode.hide || (p.stock_quantity ?? 0) > (mode.outLevel !== null ? mode.outLevel : (p.out_of_stock_threshold ?? 0)))
    if (listed && p.discount_enabled === 1) keys.add(O.familyKeyOf(p, byId))
  }
  return keys
}

async function routeFamilies(world, route, query, byId) {
  const keys = []
  let total = null
  let initials = null
  let pages = 0
  for (let page = 1; ; page += 1) {
    const res = await world.get(route, `/catalog/products/search?${query}&page=${page}&pageSize=${PAGE}`)
    assert.equal(res.status, 200)
    if (page === 1) { total = res.body.total; initials = res.body.initials; pages = res.body.totalPages }
    const pageKeys = []
    for (const item of res.body.items) {
      const key = O.familyKeyOf(byId.get(item.id), byId)
      if (pageKeys[pageKeys.length - 1] !== key) pageKeys.push(key)
    }
    keys.push(pageKeys)
    if (page >= pages) break
  }
  return { keys, total, initials }
}

// Every page, total and letter rail of every view and sort, store against the route, for the world as it is now (the current settings are the route's own).
async function compareWithRoute(w, mode, name) {
  const byId = new Map(O.readProducts(w.raw).map((p) => [p.id, p]))
  const route = w.world.loadPortal({})
  const promotedKeys = promotedKeysOf(w.raw, mode)
  let comparedPages = 0
  let comparedFamilies = 0
  for (const view of VIEWS) {
    for (const sort of SORTS) {
      const label = `${name}/${view}/${sort}`
      const got = await routeFamilies(w.world, route, `view=${view}&sort=${sort}`, byId)
      const stored = w.raw.prepare(`SELECT family_key FROM catalog_card_families ORDER BY ${orderSql(view, sort)}`).all().map((r) => r.family_key)
      assert.equal(got.total, stored.length, `${label}: total`)
      assert.equal(got.keys.flat().length, stored.length, `${label}: the route's pages hold every family once`)
      let expected = stored
      if (sort === 'featured') {
        const candidates = new Set(w.raw.prepare('SELECT family_key FROM catalog_card_families WHERE promo_candidate = 1').all().map((r) => r.family_key))
        for (const key of promotedKeys) assert.ok(candidates.has(key), `${label}: promoted family ${key} is a stored promotion candidate`)
        expected = [...stored.filter((k) => promotedKeys.has(k)), ...stored.filter((k) => !promotedKeys.has(k))]
      }
      got.keys.forEach((pageKeys, i) => {
        assert.deepEqual(pageKeys, expected.slice(i * PAGE, (i + 1) * PAGE), `${label}: page ${i + 1}`)
        comparedPages += 1
      })
      comparedFamilies += stored.length
      const rail = w.raw.prepare('SELECT initial AS value, keys AS count FROM catalog_card_rail ORDER BY initial').all().map((r) => ({ ...r }))
      assert.deepEqual([...got.initials].sort((a, b) => (a.value < b.value ? -1 : 1)), rail, `${label}: letter rail`)
    }
  }
  return `${name}: ${VIEWS.length * SORTS.length} view x sort rankings, ${comparedPages} pages, ${comparedFamilies} family positions, totals and letter rail: 0 differences`
}

const settingsOf = (raw) => Object.fromEntries(raw.prepare("SELECT key, value FROM settings WHERE key LIKE 'customer_portal_%'").all().map((r) => [r.key, r.value]))
const setThreshold = (raw, mode, threshold) => {
  raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('customer_portal_stock_threshold_mode', ?)").run(mode)
  raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('customer_portal_out_of_stock_threshold', ?)").run(threshold)
}

;(async () => {
  const proof = []
  for (const kind of ['portal', 'edge']) {
    for (const modeName of Object.keys(F.MODES)) {
      const w = F.openWorld(kind, modeName)
      await F.fillToEnd(S, w.db, F.limitsOf(T, 'free'), Date.UTC(2026, 11, 2), {})
      proof.push(await compareWithRoute(w, w.mode, `${kind}/${modeName}`))
    }
  }

  // a change of ONLY the website out level threshold: show mode ignores it (the store stays current, 0 rows written); the two hide modes that use it refill; every page equals the route either way
  for (const kind of ['portal', 'edge']) {
    for (const modeName of Object.keys(F.MODES)) {
      const w = F.openWorld(kind, modeName)
      const limits = F.limitsOf(T, 'free')
      await F.fillToEnd(S, w.db, limits, Date.UTC(2026, 11, 2), {})
      const hide = settingsOf(w.raw).customer_portal_show_out_of_stock_products !== undefined && S.catalogCardModeFromSettings(settingsOf(w.raw)).hide
      const total = () => w.raw.prepare('SELECT total_changes() AS n').get().n
      for (const [i, [mode, threshold]] of [['global', '3'], ['global', '5'], ['global', '0']].entries()) {
        const previousLevel = S.catalogCardModeFromSettings(settingsOf(w.raw)).outLevel
        setThreshold(w.raw, mode, threshold)
        const mine = S.catalogCardModeFromSettings(settingsOf(w.raw))
        assert.equal(mine.hide, hide)
        assert.equal(mine.outLevel, hide ? Number(threshold) : null, `${kind}/${modeName}: the out level is part of the mode only where it is used`)
        const before = total()
        const visits = await F.fillToEnd(S, w.db, limits, Date.UTC(2026, 11, 3 + i), { restart: false })
        const wrote = total() - before
        if (hide && mine.outLevel !== previousLevel) assert.ok(wrote > 0, `${kind}/${modeName}: a new out level refills the store`)
        else assert.deepEqual([wrote, visits.length, visits[0].written], [0, 1, 0], `${kind}/${modeName}: a change that leaves the mode as it was wrote ${wrote} rows`)
        proof.push(await compareWithRoute(w, mine, `${kind}/${modeName}/threshold ${threshold}`))
      }
    }
  }

  // the settings values the route reads as hide / show, and the mode the store derives from them
  const w = F.openWorld('edge', 'show')
  const route = w.world.loadPortal({})
  const byId = new Map(O.readProducts(w.raw).map((p) => [p.id, p]))
  const families = (mode) => O.deriveOracle([...byId.values()], mode).families.length
  for (const [value, hide] of [['false', true], ['0', true], ['no', true], ['', true], ['off', true], ['true', false], ['1', false], ['yes', false], ['on', false], [null, false]]) {
    w.raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
    if (value !== null) w.raw.prepare("INSERT INTO settings (key, value) VALUES ('customer_portal_show_out_of_stock_products', ?)").run(value)
    const mode = S.catalogCardModeFromSettings(value === null ? {} : { customer_portal_show_out_of_stock_products: value })
    assert.equal(mode.hide, hide, `setting ${JSON.stringify(value)}`)
    const got = await routeFamilies(w.world, route, 'view=all&sort=name_asc', byId)
    assert.equal(got.total, families(mode), `setting ${JSON.stringify(value)}: the route lists as many families as the store's mode`)
  }
  for (const [threshold, level] of [['3', 3], [' 3 ', 3], ['0', 0], ['', null], ['-1', null], ['x', null]]) {
    w.raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
    for (const [key, value] of [['customer_portal_show_out_of_stock_products', 'false'], ['customer_portal_stock_threshold_mode', 'global'], ['customer_portal_out_of_stock_threshold', threshold]]) w.raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
    const mode = S.catalogCardModeFromSettings({ customer_portal_show_out_of_stock_products: 'false', customer_portal_stock_threshold_mode: 'global', customer_portal_out_of_stock_threshold: threshold })
    assert.equal(mode.outLevel, level, `threshold ${JSON.stringify(threshold)}`)
    const got = await routeFamilies(w.world, route, 'view=all&sort=name_asc', byId)
    assert.equal(got.total, families(mode), `threshold ${JSON.stringify(threshold)}: the route lists as many families as the store's out level`)
  }
  proof.push('settings: 10 show/hide values and 6 website out levels give the same family count in the route and in the store mode')

  for (const line of proof) console.log(line)
  console.log('catalog-card ranking: OK')
})().catch((error) => { console.error(error); process.exit(1) })
