'use strict'
// Worlds and helpers for the tests of lib/catalogCardStore.ts: the storefront's own fixture (the one test-portal-browse-seek-pure.cjs ranks), a hand-made edge world, the three stock
// modes, and a driver that fills the store to the end. Inactive products carry 0 stock (trigger product_has_stock); stock rows are written inside seedStockFixture.
const { createLoader } = require('./sales-daily-load.cjs')
const O = require('./catalog-card-oracle.cjs')

const khmer = (...codes) => String.fromCodePoint(...codes)
const KH_BRAND = khmer(0x1780, 0x17b6, 0x1794, 0x17bc, 0x1793)
const KH_CAT = khmer(0x1782, 0x17d2, 0x179a, 0x17b8, 0x1798)
const KH_NAME = khmer(0x1780, 0x17d2, 0x179a, 0x17c2, 0x1798)

const SHOW = 'customer_portal_show_out_of_stock_products'
const MODES = {
  show: { settings: [], mode: { hide: false, outLevel: null } },
  hide: { settings: [[SHOW, 'false']], mode: { hide: true, outLevel: null } },
  hide_level3: { settings: [[SHOW, 'false'], ['customer_portal_stock_threshold_mode', 'global'], ['customer_portal_out_of_stock_threshold', '3']], mode: { hide: true, outLevel: 3 } },
}

function setMode(raw, name) {
  raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
  for (const [key, value] of MODES[name].settings) raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
  return MODES[name].mode
}

function setEpoch(raw, value) {
  raw.prepare("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('data_epoch', ?)").run(value)
}

// Adds products inside seedStockFixture. add(name, options) returns the id. A product with a parent, a header row, blank names, multi-value brands: all by options.
function productAdder(world) {
  const { raw } = world
  const insert = raw.prepare(`INSERT INTO products (id, name, sku, barcode, brand, category, brands, categories, unit, stock_quantity, low_stock_threshold, out_of_stock_threshold, is_active, name_normalized, parent_id,
    is_group, selling_price_usd, discount_enabled, discount_type, discount_percent, created_at)
    VALUES (@id, @name, @sku, @barcode, @brand, @category, @brands, @categories, 'pcs', @stock, 5, @threshold, @active, @norm, @parent, @isGroup, @price, @disc, @dtype, @dpct, @created)`)
  const stockRow = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)')
  const state = { nextId: 1000 }
  const add = (name, o = {}) => {
    const id = o.id ?? state.nextId++
    const stock = o.active === 0 ? 0 : o.stock ?? (id % 7 === 0 ? 0 : id % 5 === 0 ? 3 : 20)
    insert.run({ id, name, sku: o.sku ?? `SKU-${id}`, barcode: o.barcode === undefined ? `88000000${String(id).padStart(5, '0')}` : o.barcode, brand: o.brand === undefined ? ['GlowCo', 'GlowCo ', 'Other'][id % 3] : o.brand,
      category: o.category === undefined ? (id % 2 ? 'Face' : 'Lip') : o.category, brands: o.brands ?? null, categories: o.categories ?? null, stock, threshold: o.threshold ?? 0, active: o.active ?? 1,
      norm: world.searchMatch.normalizeSearchText(name), parent: o.parent ?? null, isGroup: o.isGroup ?? 0, price: o.price === undefined ? 5 + (id % 11) : o.price, disc: o.disc ?? (id % 13 === 0 ? 1 : 0),
      dtype: o.disc || id % 13 === 0 ? 'percent' : null, dpct: o.disc || id % 13 === 0 ? 15 : null, created: `2026-0${1 + (id % 9)}-1${id % 9} 03:00:00` })
    stockRow.run(id, 1, stock)
    stockRow.run(id, 2, o.active === 0 || id % 3 === 0 ? 0 : 4)
    return id
  }
  return { add, state }
}

function seedBranches(raw) {
  raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1), (2, 'Second', 1, 0)")
}

function fixName(raw) {
  raw.exec("UPDATE products SET name_key = lower(trim(name)) WHERE COALESCE(name_key, '') = '' AND trim(name) <> ''")
}

/** The storefront's own fixture, as test-portal-browse-seek-pure.cjs builds it: 90 plain products, retired, twins, parent and children, Khmer, blank brands and names, promoted, same price. */
function seedPortalCatalogue(world) {
  world.seedStockFixture(() => {
    seedBranches(world.raw)
    const { add } = productAdder(world)
    const words = ['Glow', 'Rose', 'Matte', 'Serum', 'Cream', 'Robust']
    for (let i = 0; i < 90; i += 1) add(`${words[i % words.length]} ${words[(i * 5 + 3) % words.length]} Item ${Math.floor(i / 2)}`)
    add('Glow Serum Retired', { active: 0 })
    add('Mega Serum', { barcode: '8850005000001' }); add('Mega Serum', { barcode: '8850005000002' }); add('Mega Serum', { barcode: '8850005000003' }); add('Mega Serum', { barcode: '8850005000004', stock: 0 })
    const parent = add('Lumi Serum Parent'); add('Lumi Variant Different Name', { parent }); add('Lumi Other Child', { parent, brand: 'Zed Brand', category: 'Lip' })
    add('Twin Pair', { brand: 'Zed Brand' }); add('Twin Pair', { brand: 'Zed Brand', active: 0 }); add('Twin Pair', { brand: 'Other', category: 'Lip' })
    add(`${KH_BRAND} Cream`, { brand: KH_BRAND, category: KH_CAT }); add(`${KH_BRAND} Cream`, { brand: KH_BRAND, category: 'Face', barcode: '8850005100002' }); add('Khmer Category Mist', { brand: 'Zed Brand', category: KH_CAT })
    add(`${KH_CAT} Soap`, { brand: ` ${KH_BRAND} `, category: ` ${KH_CAT}` })
    add('Serum Exact', { brand: 'Zed Brand ' }); add('Serum', { brand: 'zed brand' }); add('Serum Prefix Lotion', { brand: 'ZED BRAND' })
    add('No Brand Soap', { brand: null }); add('No Brand Soap Two', { brand: '   ' })
    add('Promoted Booster', { disc: 1, brand: 'Zed Brand' }); add('Promoted Booster Two', { disc: 1 })
    for (let i = 0; i < 5; i += 1) add('', { brand: 'GlowCo', price: 7, sku: `BLANK-${i}`, barcode: `88100000${i}` })
    for (let i = 0; i < 4; i += 1) add(`Same Price Glow Soap ${String.fromCharCode(97 + i)}`, { brand: 'Zed Brand', price: 9, disc: 0 })
    fixName(world.raw)
  })
}

/** A small hand-made world with every shape the store must get right (see the comments per group). Ids are fixed so a test can edit a named row. */
function seedEdgeCatalogue(world) {
  const ids = {}
  world.seedStockFixture(() => {
    seedBranches(world.raw)
    const { add } = productAdder(world)
    // one family, rows that differ in case and surrounding spaces; its rows disagree on brand and on category; a multi-value brands on the odd row
    ids.glowA = add('Glow Cream', { id: 1, brand: 'Alpha', category: 'Face', stock: 5, price: 10 })
    ids.glowB = add('glow cream ', { id: 2, brand: 'alpha', category: 'Face', stock: 5, price: 10 })
    ids.glowC = add(' GLOW CREAM', { id: 3, brand: 'Beta', category: 'Lip', stock: 0, price: 12, brands: 'Beta||Alpha' })
    // an inactive parent whose children are active (one of them sold out); an active parent with a child, an inactive child and a group header row with two children
    ids.lumiParent = add('Lumi Parent', { id: 4, brand: 'Gamma', category: 'Face', active: 0 })
    ids.lumiOne = add('Lumi Child One', { id: 5, brand: 'Delta', category: 'Lip', stock: 7, parent: 4, price: 4 })
    ids.lumiTwo = add('Lumi Child Two', { id: 6, brand: 'Zed', category: 'Face', stock: 0, parent: 4, price: 6 })
    ids.roseParent = add('Rose Parent', { id: 7, brand: 'Gamma', category: 'Face', stock: 4, price: 8 })
    ids.roseOne = add('Rose Child', { id: 8, brand: 'Gamma', category: 'Face', stock: 2, parent: 7, price: 9 })
    ids.roseTwo = add('Rose Child B', { id: 9, brand: 'Gamma ', category: 'Lip', stock: 9, parent: 7, price: 5 })
    ids.header = add('Header Title', { id: 10, brand: 'Hdr', category: 'Face', stock: 1, isGroup: 1 })
    ids.headerOne = add('Header Variant One', { id: 11, brand: 'Hdr', category: 'Face', stock: 3, parent: 10 })
    ids.headerTwo = add('Header Variant Two', { id: 12, brand: 'Hdr2', category: 'Lip', stock: 0, parent: 10 })
    ids.roseGone = add('Rose Child Gone', { id: 54, brand: 'Gamma', category: 'Face', active: 0, parent: 7 })
    // blank names: each its own family 'id:<id>'; a blank-named parent with a child
    ids.blankOne = add('', { id: 13, brand: 'Alpha', category: 'Face', stock: 3, sku: 'BLANK-13', barcode: 'BC-13' })
    ids.blankTwo = add('', { id: 14, brand: 'Alpha', category: 'Face', stock: 0, sku: 'BLANK-14', barcode: 'BC-14' })
    ids.blankParent = add('', { id: 15, brand: 'Beta', category: 'Lip', stock: 2, sku: 'BLANK-15', barcode: 'BC-15' })
    ids.blankChild = add('Child Of Blank', { id: 16, brand: 'Beta', category: 'Face', stock: 5, parent: 15 })
    // Khmer names, brand and category (lower() and upper() fold ASCII only)
    ids.khmerA = add(KH_NAME, { id: 17, brand: KH_BRAND, category: KH_CAT, stock: 5 })
    ids.khmerB = add(` ${KH_NAME} `, { id: 18, brand: ` ${KH_BRAND}`, category: KH_CAT, stock: 5 })
    ids.khmerC = add('Khmer Mist', { id: 19, brand: KH_BRAND, category: 'Face', stock: 3 })
    // names differing only in case and spaces: one family, one segment, three rows
    ids.serumA = add('Serum', { id: 20, brand: 'Zed', category: 'Face', stock: 3 })
    ids.serumB = add('SERUM', { id: 21, brand: 'zed ', category: 'Face', stock: 3 })
    ids.serumC = add(' serum ', { id: 22, brand: 'ZED', category: 'Face', stock: 3 })
    // no brand and no category
    ids.noBrand = add('No Brand', { id: 23, brand: null, category: null, stock: 3 })
    ids.blankBrand = add('No Brand Two', { id: 24, brand: '   ', category: ' ', stock: 3 })
    // twenty families that tie on brand, category, price and (in hide mode) stock
    for (let i = 0; i < 20; i += 1) add(`Tie Item ${String(i).padStart(2, '0')}`, { id: 30 + i, brand: 'Same', category: 'Same', price: 9, stock: 3, disc: 0 })
    // multi-value brands / categories: one that differs from the primary value, one equal to it; a discount row
    ids.multiOne = add('Multi One', { id: 50, brand: 'Alpha', category: 'Face', brands: 'Alpha||Beta', categories: 'Face||Lip', stock: 3 })
    ids.multiTwo = add('Multi Two', { id: 51, brand: 'Alpha', category: 'Face', brands: 'alpha', categories: 'FACE', stock: 3 })
    ids.discount = add('Discounted', { id: 52, brand: 'Alpha', category: 'Face', disc: 1, stock: 3 })
    ids.gone = add('Gone For Good', { id: 53, brand: 'Alpha', category: 'Face', active: 0 })
    // out levels: the product's own threshold, and stocks of 3 and 4 against the website's level of 3
    ids.thresholdFive = add('Threshold Five', { id: 55, brand: 'Lvl', category: 'Face', stock: 5, threshold: 5 })
    ids.thresholdSix = add('Threshold Six', { id: 56, brand: 'Lvl', category: 'Face', stock: 6, threshold: 5 })
    ids.edgeThree = add('Edge Three', { id: 57, brand: 'Lvl', category: 'Lip', stock: 3 })
    ids.edgeFour = add('Edge Four', { id: 58, brand: 'Lvl', category: 'Lip', stock: 4 })
    ids.noPrice = add('No Price', { id: 59, brand: 'Lvl', category: 'Lip', stock: 4, price: null })
    fixName(world.raw)
  })
  return ids
}

// Deliberate breakages of the schema, switched on by CATALOG_CARD_DB_MUTANT, to prove that the tests see a count that is not kept.
const DB_MUTANTS = {
  family_move_trigger_dropped: 'DROP TRIGGER catalog_card_groups_family_move',
  family_insert_trigger_dropped: 'DROP TRIGGER catalog_card_groups_family_insert',
  rail_delete_trigger_dropped: 'DROP TRIGGER catalog_card_rail_segment_delete',
}

function openWorld(kind, modeName) {
  const { openPortalWorld } = require('./portal-world.cjs')
  const world = openPortalWorld()
  const mutant = process.env.CATALOG_CARD_DB_MUTANT
  if (mutant) world.raw.exec(DB_MUTANTS[mutant])
  let ids = {}
  if (kind === 'edge') ids = seedEdgeCatalogue(world)
  else seedPortalCatalogue(world)
  setEpoch(world.raw, 'epoch-1')
  const mode = setMode(world.raw, modeName)
  return { world, raw: world.raw, db: world.db, ids, mode }
}

// Fills the store to the end with the given limits (visits of a fresh isolate each), returning the visits. `first` forces a restart on the first visit.
async function fillToEnd(S, db, limits, startMs, { restart = true, maxVisits = 4000 } = {}) {
  const visits = []
  for (let i = 0; i < maxVisits; i += 1) {
    const visit = await S.runCatalogCardFill(db, limits, startMs + i * 1000, { restart: restart && i === 0 })
    visits.push(visit)
    if (visit.status === 'current' || visit.status === 'no_epoch') return visits
    if (visit.stopped === 'superseded') throw new Error('a lone fill was superseded')
  }
  throw new Error('fill did not finish')
}

function loadStore(sourceOverride) {
  const loader = createLoader()
  const T = loader.src('lib/planTier.ts')
  if (!sourceOverride) return { S: loader.src('lib/catalogCardStore.ts'), T, loader }
  const fs = require('node:fs')
  const ts = require('typescript')
  const { outputText } = ts.transpileModule(fs.readFileSync(sourceOverride, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: sourceOverride })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (r) => (r.startsWith('./') ? loader.src(`lib/${r.slice(2)}.ts`) : require(r)), mod)
  return { S: mod.exports, T, loader }
}

const limitsOf = (T, tier, over = {}) => ({ ...T.PLAN_LIMITS_BY_TIER[tier], ...over })

/** Compares the store with the oracle over the current products: { total, report } of whole-table differences. */
function storeDiff(raw, mode) {
  return O.diffStore(O.deriveOracle(O.readProducts(raw), mode), O.dumpStore(raw))
}

/** The count tables against a plain GROUP BY of the store's own rows: number of differences. */
function countDiff(raw) {
  const have = O.dumpStore(raw)
  const want = O.groupByCounts(raw)
  return O.diffStore({ families: [], segments: [], groups: want.groups, rail: want.rail }, { families: [], segments: [], groups: have.groups, rail: have.rail }).total
}

module.exports = { khmer, KH_BRAND, KH_CAT, KH_NAME, MODES, setMode, setEpoch, openWorld, seedPortalCatalogue, seedEdgeCatalogue, fillToEnd, loadStore, limitsOf, storeDiff, countDiff }
