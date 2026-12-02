'use strict'
// An independent derivation of the public catalogue ranking store (migration 0334) in plain JS over the raw products rows, for the tests of lib/catalogCardStore.ts. It shares no SQL
// and no code with the store: it re-implements SQLite's own semantics where the store leans on them (lower() and upper() fold ASCII only, trim() removes spaces only, text compares by
// UTF-8 bytes, substr counts characters), so a store row that differs is a store defect or a misread of SQLite, never a shared mistake.
const PRODUCT_COLUMNS = 'id, name, name_key, parent_id, brand, category, brands, categories, selling_price_usd, is_active, stock_quantity, out_of_stock_threshold, discount_enabled'

const lowerA = (text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase())
const upperA = (text) => text.replace(/[a-z]/g, (c) => c.toUpperCase())
const trimSpaces = (text) => text.replace(/^ +/, '').replace(/ +$/, '')
const utf8 = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
const minText = (values) => values.filter((v) => v !== null).reduce((best, v) => (best === null || utf8(v, best) < 0 ? v : best), null)
const maxNumber = (values) => values.reduce((best, v) => (best === null || v > best ? v : best), null)

function readProducts(raw) {
  return raw.prepare(`SELECT ${PRODUCT_COLUMNS} FROM products ORDER BY id`).all().map((r) => ({ ...r }))
}

function parentOf(row, byId) {
  return row.parent_id === null || row.parent_id === undefined ? null : byId.get(row.parent_id) ?? null
}

function familyKeyOf(row, byId) {
  const parent = parentOf(row, byId)
  const first = parent !== null && parent.name_key !== null ? parent.name_key : row.name_key
  return first !== null && first !== undefined && first !== '' ? String(first) : `id:${parent !== null ? parent.id : row.id}`
}

const multiValue = (multi, primary) => (multi ?? '') !== '' && `||${lowerA(String(multi))}||` !== `||${primary}||`

function deriveOracle(products, mode) {
  const byId = new Map(products.map((p) => [p.id, p]))
  const buckets = new Map()
  for (const p of products) {
    if (p.is_active !== 1) continue
    const parent = parentOf(p, byId)
    const brand = lowerA(trimSpaces(String(p.brand ?? '')))
    const category = lowerA(trimSpaces(String(p.category ?? '')))
    const nameKey = p.name_key !== null && p.name_key !== '' ? String(p.name_key) : String(p.id)
    const listed = !mode.hide || (p.stock_quantity ?? 0) > (mode.outLevel !== null ? mode.outLevel : (p.out_of_stock_threshold ?? 0))
    const name = parent !== null && parent.name !== null ? parent.name : p.name
    const key = JSON.stringify([familyKeyOf(p, byId), brand, category, nameKey, listed ? 1 : 0])
    if (!buckets.has(key)) buckets.set(key, { names: [], prices: [], promo: 0, rows: 0 })
    const bucket = buckets.get(key)
    bucket.names.push(name === null || name === undefined ? null : lowerA(trimSpaces(String(name))))
    bucket.prices.push(p.selling_price_usd ?? 0)
    bucket.rows += 1
    if (p.discount_enabled === 1 || multiValue(p.brands, brand) || multiValue(p.categories, category)) bucket.promo = 1
  }
  const segments = [...buckets.entries()].map(([key, b]) => {
    const [family_key, brand_norm, category_norm, name_key, sellable] = JSON.parse(key)
    return { family_key, brand_norm, category_norm, name_key, sellable, initial: upperA(Array.from(brand_norm)[0] ?? ''), family_name: minText(b.names), price_max: maxNumber(b.prices), rows_n: b.rows, promo: b.promo }
  })
  return rollup(segments)
}

/** The families, group counts and rail counts that a set of segments implies (what the store's own rows must always agree with). */
function rollup(segments) {
  const byFamily = new Map()
  for (const s of segments.filter((x) => x.sellable === 1)) {
    if (!byFamily.has(s.family_key)) byFamily.set(s.family_key, [])
    byFamily.get(s.family_key).push(s)
  }
  const sortKey = (value) => `${value === '' ? '1' : '0'}${value}`
  const minSort = (list) => list.reduce((best, v) => (best === null || utf8(v, best) < 0 ? v : best), null)
  const families = [...byFamily.entries()].map(([family_key, list]) => ({
    family_key, family_name: minText(list.map((s) => s.family_name)), brand_sort: minSort(list.map((s) => sortKey(s.brand_norm))), category_sort: minSort(list.map((s) => sortKey(s.category_norm))),
    price_max: maxNumber(list.map((s) => s.price_max)), promo_candidate: Math.max(...list.map((s) => s.promo)), segments: list.length,
  }))
  const groupCount = new Map()
  for (const f of families) for (const [view, sort] of [['brand', f.brand_sort], ['category', f.category_sort]]) groupCount.set(`${view}\u0000${sort}`, (groupCount.get(`${view}\u0000${sort}`) || 0) + 1)
  const groups = [...groupCount.entries()].map(([k, families]) => { const [view, group_sort] = k.split('\u0000'); return { view, group_sort, families } })
  const railKeys = new Map()
  for (const s of segments.filter((x) => x.sellable === 1 && x.brand_norm !== '')) {
    if (!railKeys.has(s.initial)) railKeys.set(s.initial, new Set())
    railKeys.get(s.initial).add(s.name_key)
  }
  const rail = [...railKeys.entries()].map(([initial, set]) => ({ initial, keys: set.size }))
  return { families, segments, groups, rail }
}

const ORDER = {
  families: ['family_key'], segments: ['family_key', 'brand_norm', 'category_norm', 'name_key', 'sellable'], groups: ['view', 'group_sort'], rail: ['initial'],
}
const TABLE = { families: 'catalog_card_families', segments: 'catalog_card_segments', groups: 'catalog_card_groups', rail: 'catalog_card_rail' }
const canon = (row) => JSON.stringify(Object.keys(row).sort().map((k) => [k, row[k]]))

function dumpStore(raw) {
  const out = {}
  for (const [name, table] of Object.entries(TABLE)) out[name] = raw.prepare(`SELECT * FROM ${table}`).all().map((r) => { const { id, ...rest } = r; return { ...rest } })
  return out
}

/** Whole-table comparison of the store with an expected derivation: the number of rows that are missing, extra or different, per table. */
function diffStore(expected, actual) {
  const report = {}
  let total = 0
  for (const name of Object.keys(TABLE)) {
    const want = expected[name].map(canon).sort()
    const have = actual[name].map(canon).sort()
    const wantSet = new Map(); for (const k of want) wantSet.set(k, (wantSet.get(k) || 0) + 1)
    const haveSet = new Map(); for (const k of have) haveSet.set(k, (haveSet.get(k) || 0) + 1)
    let differences = 0
    for (const [k, n] of wantSet) differences += Math.abs(n - (haveSet.get(k) || 0))
    for (const [k, n] of haveSet) if (!wantSet.has(k)) differences += n
    report[name] = { expected: want.length, actual: have.length, differences, sample: differences ? [...wantSet.keys()].filter((k) => haveSet.get(k) !== wantSet.get(k)).slice(0, 2).concat([...haveSet.keys()].filter((k) => !wantSet.has(k)).slice(0, 2)) : [] }
    total += differences
  }
  return { total, report }
}

/** The counts of the store's own rows, by plain GROUP BY: what the triggers must have kept (independent of the oracle and of the triggers). */
function groupByCounts(raw) {
  const groups = []
  for (const [view, column] of [['brand', 'brand_sort'], ['category', 'category_sort']]) {
    for (const r of raw.prepare(`SELECT ${column} AS group_sort, COUNT(*) AS families FROM catalog_card_families GROUP BY ${column}`).all()) groups.push({ view, group_sort: r.group_sort, families: r.families })
  }
  const rail = raw.prepare(`SELECT initial, COUNT(DISTINCT name_key) AS keys FROM catalog_card_segments WHERE sellable = 1 AND brand_norm <> '' GROUP BY initial`).all().map((r) => ({ ...r }))
  return { groups, rail }
}

module.exports = { readProducts, deriveOracle, rollup, familyKeyOf, dumpStore, diffStore, groupByCounts, lowerA, upperA, trimSpaces }
