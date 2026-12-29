// Products -> Conflicts -> missing details (owner A196, A277): no brand, category, unit or barcode, and one name for each category.
// One read of the active products. A value is proposed by the stored analysis of this shop (productProposals.ts) or by the shop's own
// products: a brand is the one the name starts with, else the one that 95% of at least 3 other products with the same first words carry;
// a category or unit is the one 80% of at least 3 products with the same words carry, first within the brand. A barcode is never
// proposed. A save writes only empty fields (or renames a category that still has its old name), in batches of at most 50 products,
// each with its audit row, all batches of one step in one undo record.
import type { getDb } from './db'
import { buildAuditStatement } from './audit'
import { ordinaryBusinessMaintenanceGuard } from './businessMaintenanceGuard'
import { ProductConflictReplayError, type ConflictActor } from './productDataGaps'
import { normalizeMultiValue } from './productWrites'
import { compactSearchText, foldNativeDigits, normalizeSearchText } from './searchMatch'
import { isRuleActive, normalizePromotionRule } from './promotionRules'
import { buildBrandLibraryMutationPlan, replaceMultiMembers } from './renameCascade'
import type { StoredProposals } from './productProposals'

type Db = ReturnType<typeof getDb>

export const PRODUCT_FILL_APPLIER = 'product.fill_details'
export const PRODUCT_FILL_MAX_ITEMS = 50
/** Bytes of one side of an undo record: about 250 products, so that one Undo stays a small request. A longer step goes on in a new one. */
export const PRODUCT_STEP_MAX_BYTES = 40_000
const MAX_VALUE_LENGTH = 200
export const MAX_BARCODE_LENGTH = 100

export const FILL_FIELDS = ['brand', 'category', 'unit', 'barcode'] as const
export type FillField = typeof FILL_FIELDS[number]
/** Fields a person can say are right as they are; a barcode uses the "no barcode" mark instead. */
export const DISMISS_FIELDS = ['brand', 'category', 'unit'] as const
export type DismissField = typeof DISMISS_FIELDS[number]
export const dismissType = (field: DismissField): string => `missing_${field}`
export type FillSource = 'start' | 'learned' | 'stored'
export type Suggestion = { value: string; source: FillSource; sure?: boolean; is_new?: boolean }

/** A barcode that is blank or only zeros counts as none. */
export const noBarcode = (value: unknown): boolean => /^0*$/.test(String(value ?? '').trim())

export type FillProductRow = {
  id: number
  name: string | null
  sku?: string | null
  image_path?: string | null
  brand: string | null
  brands: string | null
  category: string | null
  categories: string | null
  unit?: string | null
  barcode?: string | null
  updated_at?: string | null
}

export type MissingProduct = {
  id: number
  name: string
  sku: string | null
  image_path: string | null
  updated_at: string | null
  need: FillField[]
  brand: Suggestion | null
  category: Suggestion | null
  unit: Suggestion | null
}

/** One brand written in several ways; `target` is the spelling most products use, null on a tie. */
export type BrandDouble = { target: string | null; spellings: Array<{ value: string; count: number }> }

/** A stored line that still fits: the product's category is still `from`. */
export type NameChange = { id: number; name: string; from: string; to: string; sure: boolean; note: string }

export type MissingDetails = {
  products: MissingProduct[]
  brands: string[]
  categories: string[]
  units: string[]
  brand_doubles: BrandDouble[]
  names: NameChange[]
  /** Products that carry each old category name today, for "a whole name moves". */
  name_counts: Record<string, number>
}

export type MissingExtra = {
  proposals?: StoredProposals | null
  /** `field:id` of every "this is right as it is". */
  dismissed?: ReadonlySet<string>
  /** Products marked "has no barcode" for the barcode they hold now. */
  noBarcodeMarked?: ReadonlySet<number>
}

const members = (primary: string | null, multi: string | null): string[] =>
  [...new Set([primary ?? '', ...(multi ?? '').split('||')].map((value) => value.trim()).filter(Boolean))]

// Accents go (only the Latin combining block, so Khmer vowel signs stay), apostrophes are dropped, "&" counts as a letter.
const tokens = (value: string): string[] =>
  value.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase().replace(/['’‘`´]/g, '')
    .match(/[\p{L}\p{M}\p{N}&]+/gu) ?? []

const letterCount = (value: string): number => value.match(/\p{L}/gu)?.length ?? 0

type Tally = Map<string, Map<string, number>>

function tally(map: Tally, key: string, value: string): void {
  let counts = map.get(key)
  if (!counts) map.set(key, (counts = new Map()))
  counts.set(value, (counts.get(value) ?? 0) + 1)
}

/** The value with at least `share` of at least 3 votes, else null. */
function winner(counts: Map<string, number> | undefined, share: number): { key: string; share: number; votes: number } | null {
  if (!counts) return null
  let votes = 0
  let key = ''
  let top = 0
  for (const [value, count] of counts) {
    votes += count
    if (count > top) { top = count; key = value }
  }
  return votes >= 3 && top / votes >= share ? { key, share: top / votes, votes } : null
}

const spellingKey = (value: string): string => tokens(value).join(' ')

/** How many products use each spelling, per folded key; the most used first. */
function spellingCounts(lists: string[][]): Map<string, Array<[string, number]>> {
  const seen: Tally = new Map()
  for (const list of lists) {
    for (const value of list) {
      const key = spellingKey(value)
      if (key) tally(seen, key, value)
    }
  }
  return new Map([...seen].map(([key, counts]) => [key, [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))]))
}

/** What open pages are told when the saved brand list changed. */
export const BRAND_LIBRARY_CHANGED = { action: 'update', keys: ['product_brand_options', 'product_brand_color_map'] }

const mostUsed = (counts: Map<string, Array<[string, number]>>): Map<string, string> =>
  new Map([...counts].map(([key, list]) => [key, list[0][0]]))

const brandDoubles = (counts: Map<string, Array<[string, number]>>): BrandDouble[] => [...counts.values()]
  .filter((list) => list.length > 1)
  .map((list) => ({
    target: list[0][1] > list[1][1] ? list[0][0] : null,
    spellings: list.map(([value, count]) => ({ value, count })),
  }))
  .sort((a, b) => a.spellings[0].value.localeCompare(b.spellings[0].value))

function grams(words: string[], size: number): string[] {
  const found = new Set<string>()
  for (let at = 0; at + size <= words.length; at++) {
    if (size === 1 && letterCount(words[at]) < 4) continue
    found.add(words.slice(at, at + size).join(' '))
  }
  return [...found]
}

/** The stored category-name lines that still fit, and how many products carry each old name today. */
function nameChanges(rows: FillProductRow[], stored: StoredProposals['names']): { names: NameChange[]; name_counts: Record<string, number> } {
  const byId = new Map(rows.map((row) => [Number(row.id), row]))
  const names: NameChange[] = []
  for (const [id, from, to, sure, note] of stored ?? []) {
    const row = byId.get(id)
    if (row && to !== from && String(row.category ?? '').trim() === from) {
      names.push({ id, name: row.name ?? '', from, to, sure: sure === 'sure', note })
    }
  }
  const counts = new Map(names.map((change) => [change.from, 0]))
  if (counts.size) {
    for (const row of rows) {
      const category = String(row.category ?? '').trim()
      if (counts.has(category)) counts.set(category, counts.get(category)! + 1)
    }
  }
  return { names, name_counts: Object.fromEntries(counts) }
}

export function suggestMissingDetails(rows: FillProductRow[], extra: MissingExtra = {}): MissingDetails {
  const parsed = rows.map((row) => ({
    row,
    words: tokens(row.name ?? ''),
    brands: members(row.brand, row.brands),
    categories: members(row.category, row.categories),
    units: members(row.unit ?? null, null),
  }))
  type Item = (typeof parsed)[number]
  const brandCounts = spellingCounts(parsed.map((item) => item.brands))
  const brandSpelling = mostUsed(brandCounts)
  const categorySpelling = mostUsed(spellingCounts(parsed.map((item) => item.categories)))
  const unitSpelling = mostUsed(spellingCounts(parsed.map((item) => item.units)))
  const longestBrand = Math.max(0, ...[...brandSpelling.keys()].map((key) => key.split(' ').length))

  const startBrand = (words: string[]): string | null => {
    for (let size = Math.min(longestBrand, words.length); size > 0; size--) {
      const key = words.slice(0, size).join(' ')
      if (brandSpelling.has(key)) return key
    }
    return null
  }

  // `unit` is only checked when the rows carry it, so a caller without the column asks for nothing.
  const missingOf = (item: Item): FillField[] => {
    const wanting: Record<FillField, boolean> = {
      brand: !item.brands.length,
      category: !item.categories.length,
      unit: item.row.unit !== undefined && !item.units.length,
      barcode: item.row.barcode !== undefined && noBarcode(item.row.barcode) && !extra.noBarcodeMarked?.has(Number(item.row.id)),
    }
    return FILL_FIELDS.filter((field) => wanting[field] && !(field !== 'barcode' && extra.dismissed?.has(`${field}:${item.row.id}`)))
  }
  const needs = new Map(parsed.map((item) => [item, missingOf(item)]))
  const targets = parsed.filter((item) => needs.get(item)!.length)

  // Count only the word groups a target can ask about.
  const depth = Math.max(3, longestBrand)
  const prefixes = new Set<string>()
  for (const item of targets) {
    if (item.brands.length) continue
    for (let size = 1; size <= Math.min(depth, item.words.length); size++) prefixes.add(item.words.slice(0, size).join(' '))
  }
  const byPrefix: Tally = new Map()
  for (const item of parsed) {
    if (!item.brands.length) continue
    const brandKey = tokens(item.brands[0]).join(' ')
    for (let size = 1; size <= Math.min(depth, item.words.length); size++) {
      const prefix = item.words.slice(0, size).join(' ')
      if (brandKey && prefixes.has(prefix)) tally(byPrefix, prefix, brandKey)
    }
  }

  const suggestBrand = (words: string[]): { key: string; source: FillSource } | null => {
    const start = startBrand(words)
    if (start) {
      // The products already filed decide: a line of a parent brand is not its own brand because one stray product says so.
      const filed = byPrefix.get(start)
      const own = filed?.get(start) ?? 0
      if (own >= Math.max(0, ...(filed?.values() ?? [])) && (own > 0 || letterCount(start) > 2)) return { key: start, source: 'start' }
    }
    for (let size = Math.min(3, words.length); size > 0; size--) {
      if (size === 1 && letterCount(words[0]) < 4) continue
      const found = winner(byPrefix.get(words.slice(0, size).join(' ')), 0.95)
      if (found) return { key: found.key, source: 'learned' }
    }
    return null
  }

  const typeWords = (words: string[], brandKey: string): string[] => {
    const lead = brandKey ? brandKey.split(' ') : []
    return lead.length && lead.every((word, at) => words[at] === word) ? words.slice(lead.length) : words
  }

  const brandFor = new Map(targets.map((item) => [item.row.id, item.brands.length ? null : suggestBrand(item.words)]))
  const brandKeyOf = (item: Item): string =>
    item.brands.length ? tokens(item.brands[0]).join(' ') : brandFor.get(item.row.id)?.key ?? ''

  /** Category and unit are learned the same way: what the products with the same words (first of the same brand) carry. */
  const learner = (field: 'category' | 'unit', valueOf: (item: Item) => string[], spelling: Map<string, string>) => {
    const wanted = new Set<string>()
    for (const item of targets) {
      if (!needs.get(item)!.includes(field)) continue
      const words = typeWords(item.words, brandKeyOf(item))
      for (let size = 1; size <= 3; size++) for (const gram of grams(words, size)) wanted.add(gram)
    }
    const overall: Tally = new Map()
    const withinBrand: Tally = new Map()
    if (wanted.size) {
      for (const item of parsed) {
        const key = tokens(valueOf(item)[0] ?? '').join(' ')
        if (!key) continue
        const brandKey = item.brands.length ? tokens(item.brands[0]).join(' ') : ''
        const words = typeWords(item.words, brandKey)
        for (let size = 1; size <= 3; size++) {
          for (const gram of grams(words, size)) {
            if (!wanted.has(gram)) continue
            tally(overall, gram, key)
            if (brandKey) tally(withinBrand, `${brandKey}\n${gram}`, key)
          }
        }
      }
    }
    return (words: string[], brandKey: string): Suggestion | null => {
      const stages: Array<[Tally, string]> = brandKey ? [[withinBrand, `${brandKey}\n`], [overall, '']] : [[overall, '']]
      for (const [map, lead] of stages) {
        for (let size = 3; size > 0; size--) {
          const best = grams(words, size)
            .map((gram) => winner(map.get(lead + gram), 0.8))
            .filter((found): found is NonNullable<typeof found> => found !== null)
            .sort((a, b) => b.share - a.share || b.votes - a.votes || a.key.localeCompare(b.key))[0]
          if (best) return { value: spelling.get(best.key)!, source: 'learned' }
        }
      }
      return null
    }
  }
  const suggestCategory = learner('category', (item) => item.categories, categorySpelling)
  const suggestUnit = learner('unit', (item) => item.units, unitSpelling)

  const stored = new Map((extra.proposals?.fill ?? []).map((line) => [line.id, line]))
  const fromStore = (id: number, field: DismissField): Suggestion | null => {
    const line = stored.get(id)
    const value = line?.[field]
    if (!value) return null
    return { value, source: 'stored', sure: line![`${field}_sure`] === true, ...(field === 'brand' && line!.brand_new ? { is_new: true } : {}) }
  }

  const products = targets.map((item): MissingProduct => {
    const id = Number(item.row.id)
    const need = needs.get(item)!
    const brand = brandFor.get(item.row.id)
    const brandKey = brandKeyOf(item)
    const words = typeWords(item.words, brandKey)
    return {
      id: item.row.id,
      name: item.row.name ?? '',
      sku: item.row.sku ?? null,
      image_path: item.row.image_path ?? null,
      updated_at: item.row.updated_at ?? null,
      need,
      brand: need.includes('brand') ? fromStore(id, 'brand') ?? (brand ? { value: brandSpelling.get(brand.key)!, source: brand.source } : null) : null,
      category: need.includes('category') ? fromStore(id, 'category') ?? suggestCategory(words, brandKey) : null,
      unit: need.includes('unit') ? fromStore(id, 'unit') ?? suggestUnit(words, brandKey) : null,
    }
  })

  const sorted = (map: Map<string, string>) => [...map.values()].sort((a, b) => a.localeCompare(b))
  return {
    products,
    brands: sorted(brandSpelling),
    categories: sorted(categorySpelling),
    units: sorted(unitSpelling),
    brand_doubles: brandDoubles(brandCounts),
    ...nameChanges(rows, extra.proposals?.names ?? []),
  }
}

// One read of the product table; `+is_active` keeps the planner from walking an index and seeking every row.
export const MISSING_DETAILS_SQL = `SELECT id, name, sku, image_path, brand, brands, category, categories, unit, barcode, updated_at FROM products p
  WHERE +p.is_active = 1 AND NOT (COALESCE(p.is_group, 0) = 1 AND COALESCE(p.parent_id, 0) = 0) ORDER BY p.id`

// The small lists beside the product read, in one statement: what was kept as it is, the "no barcode" marks that still hold, the
// shop's category and unit lists, and the promotions that hold a category or brand by name. CROSS JOIN keeps the marks outside, so
// the products are never scanned for them. D1 takes at most 5 arms in one compound SELECT, and there are 5.
export const MISSING_EXTRAS_SQL = `SELECT 'dismissed' AS kind, cluster_type AS a, cluster_value AS b FROM product_duplicate_dismissals
    WHERE cluster_type IN (${DISMISS_FIELDS.map((field) => `'${dismissType(field)}'`).join(', ')})
  UNION ALL SELECT 'marked', m.product_id, NULL FROM product_conflict_marks m CROSS JOIN products p ON p.id = m.product_id
    WHERE m.mark = 'no_barcode' AND m.confirmed_barcode IS p.barcode
  UNION ALL SELECT 'category', name, NULL FROM categories
  UNION ALL SELECT 'unit', name, NULL FROM units
  UNION ALL SELECT 'promotion', title, json_object('id', id, 'rule_type', rule_type, 'min_quantity', min_quantity, 'save_usd', save_usd,
      'save_khr', save_khr, 'percent_off', percent_off, 'min_spend_usd', min_spend_usd, 'min_spend_khr', min_spend_khr,
      'scope_type', scope_type, 'category', category, 'brand', brand, 'ends_at', ends_at)
    FROM promotion_rules WHERE is_active = 1 AND scope_type IN ('category', 'brand')`

export type PromotionName = { title: string; field: 'brand' | 'category'; name: string }

/** Running and planned promotions held by a category or brand name: the start date is left out, so a later one counts too. */
function promotionNames(rows: Array<{ a: string | number | null; b: string | null }>, now: Date): PromotionName[] {
  return rows.flatMap((row) => {
    const rule = normalizePromotionRule({ ...JSON.parse(row.b ?? '{}') as Record<string, unknown>, title: row.a, is_active: 1 })
    if (!rule || rule.scope_type === 'products' || !isRuleActive(rule, now)) return []
    const name = rule.scope_type === 'brand' ? rule.brand : rule.category
    return [{ title: rule.title, field: rule.scope_type, name }]
  })
}

/** The unit and category names the shop keeps in its lists are offered too, so an unused one can still be picked. */
const withLibrary = (used: string[], library: Array<{ name: string | null }>): string[] => {
  const seen = new Set(used.map((value) => value.toLowerCase()))
  const extra = library.map((row) => String(row.name ?? '').trim()).filter((value) => value && !seen.has(value.toLowerCase()))
  return [...used, ...extra].sort((a, b) => a.localeCompare(b))
}

/** The category columns of every product the list above leaves out (removed, inactive, group heads): they hold a name too. */
const HELD_ELSEWHERE_SQL = `SELECT category, categories FROM products p
  WHERE p.is_active IS NOT 1 OR (COALESCE(p.is_group, 0) = 1 AND COALESCE(p.parent_id, 0) = 0)`

/** The old names that a whole move would still leave on some product: an unlisted one, or one that carries it as a second category. */
async function heldNames(db: Db, rows: FillProductRow[], names: NameChange[]): Promise<string[]> {
  if (!names.length) return []
  const others = await db.prepare(HELD_ELSEWHERE_SQL).all<{ category: string | null; categories: string | null }>({})
  const held = new Set([
    ...others.flatMap((row) => members(row.category, row.categories)),
    ...rows.flatMap((row) => members(null, row.categories).filter((name) => !sameName(name, row.category ?? ''))),
  ].map((name) => name.toLowerCase()))
  return [...new Set(names.map((change) => change.from))].filter((name) => held.has(name.toLowerCase()))
}

export async function listMissingDetails(db: Db, proposals: StoredProposals | null = null): Promise<MissingDetails & { promotions: PromotionName[]; held_names: string[] }> {
  const [rows, extras] = await Promise.all([
    db.prepare(MISSING_DETAILS_SQL).all<FillProductRow>({}),
    db.prepare(MISSING_EXTRAS_SQL).all<{ kind: string; a: string | number | null; b: string | null }>({}),
  ])
  const of = (kind: string) => extras.filter((row) => row.kind === kind)
  const library = (kind: string) => of(kind).map((row) => ({ name: row.a === null ? null : String(row.a) }))
  const found = suggestMissingDetails(rows, {
    proposals,
    dismissed: new Set(of('dismissed').map((row) => `${String(row.a).slice('missing_'.length)}:${row.b}`)),
    noBarcodeMarked: new Set(of('marked').map((row) => Number(row.a))),
  })
  return { ...found, categories: withLibrary(found.categories, library('category')), units: withLibrary(found.units, library('unit')),
    promotions: promotionNames(of('promotion'), new Date()), held_names: await heldNames(db, rows, found.names) }
}

// --- fill, undo, redo -------------------------------------------------------------------------------------------------------------

/** Fill the empty fields named in `values`, or, with `from`, give a category its new name while it still has the old one. */
export type FillItem = { id: number; updated_at: string | null; values: Partial<Record<FillField, string>>; from?: string }

export class ProductFillError extends Error {
  readonly statusCode: 400 | 409
  readonly code: string
  constructor(statusCode: 400 | 409, code: string, message: string) {
    super(message)
    this.name = 'ProductFillError'
    this.statusCode = statusCode
    this.code = code
  }
}

const invalid = (): ProductFillError => new ProductFillError(400, 'fill_invalid', 'Send 1 to 50 products, each with the values to save')

/** A typed value that may be stored: trimmed, within its length, no separator; a barcode in plain digits, and only zeros is none. */
function cleanValue(field: FillField, value: unknown): string | null {
  const text = typeof value === 'string' ? (field === 'barcode' ? foldNativeDigits(value) : value).trim() : ''
  if (!text || text.includes('||') || text.length > (field === 'barcode' ? MAX_BARCODE_LENGTH : MAX_VALUE_LENGTH)) return null
  return field === 'barcode' && noBarcode(text) ? null : text
}

export function parseProductFillBody(body: unknown): { items: FillItem[]; step_id: number | null } {
  const record = body as { items?: unknown; step_id?: unknown } | null
  const list = record?.items
  if (!Array.isArray(list) || !list.length || list.length > PRODUCT_FILL_MAX_ITEMS) throw invalid()
  const stepId = record!.step_id ?? null
  if (stepId !== null && !(Number.isInteger(stepId) && (stepId as number) > 0)) throw invalid()
  const seen = new Set<number>()
  const items = list.map((entry): FillItem => {
    const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const id = Number(item.id)
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) throw invalid()
    seen.add(id)
    const values: FillItem['values'] = {}
    for (const field of FILL_FIELDS) {
      if (item[field] === undefined) continue
      const value = cleanValue(field, item[field])
      if (value === null) throw invalid()
      values[field] = value
    }
    const given = Object.keys(values)
    if (!given.length) throw invalid()
    if (item.from !== undefined) {
      const from = typeof item.from === 'string' ? item.from.trim() : ''
      if (!from || from.length > MAX_VALUE_LENGTH || given.length !== 1 || values.category === undefined || values.category === from) throw invalid()
      return { id, values, from, updated_at: null }
    }
    if (!(item.updated_at === null || typeof item.updated_at === 'string')) throw invalid()
    return { id, values, updated_at: item.updated_at }
  })
  return { items, step_id: stepId as number | null }
}

const COLUMNS: Record<FillField, readonly string[]> = {
  brand: ['brand', 'brands', 'brand_compact'],
  category: ['category', 'categories'],
  unit: ['unit', 'unit_normalized'],
  barcode: ['barcode'],
}
const ALL_COLUMNS = FILL_FIELDS.flatMap((field) => COLUMNS[field])

type Values = Record<string, string | null>
type Change = { id: number; at?: string | null; before: Values; after: Values }

function filled(field: FillField, row: Values, value: string): Values {
  if (field === 'brand') return { brand: value, brands: normalizeMultiValue(value, row.brands)!, brand_compact: compactSearchText(value) }
  if (field === 'category') return { category: value, categories: normalizeMultiValue(value, row.categories)! }
  if (field === 'unit') return { unit: value, unit_normalized: normalizeSearchText(value) }
  return { barcode: value }
}

const CHANGED_TOKEN = 'product_fill_changed'
const isChangedError = (error: unknown): boolean => new RegExp(`JSON path error|${CHANGED_TOKEN}`, 'i').test(String((error as Error)?.message ?? error))

/**
 * Aborts the batch unless every product still holds the values it was read with, then writes the new ones in one statement.
 * A row writes only the columns it names, so a save (and its Undo) never touches what it did not change.
 */
function writeStatements(rows: Array<{ id: number; at?: string | null; from: Values; to: Values }>) {
  const pick = (values: Values, names: string[]) => Object.fromEntries(names.map((name) => [name, values[name]]))
  const packed = JSON.stringify(rows.map((row) => {
    const names = ALL_COLUMNS.filter((column) => row.to[column] !== undefined)
    return { id: row.id, ...(row.at !== undefined ? { at: row.at } : {}), f: pick(row.from, names), t: pick(row.to, names) }
  }))
  const columns = ALL_COLUMNS.filter((column) => rows.some((row) => row.to[column] !== undefined))
  const untouched = (column: string, v: string) => `json_type(${v}, '$.t.${column}') IS NULL`
  const same = columns.map((column) => `(${untouched(column, 'j.value')} OR p.${column} IS json_extract(j.value, '$.f.${column}'))`).join(' AND ')
  const set = columns.map((column) => `${column} = CASE WHEN ${untouched(column, 'j.v')} THEN products.${column} ELSE json_extract(j.v, '$.t.${column}') END`).join(', ')
  return [
    {
      sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(@rows) j JOIN products p ON p.id = json_extract(j.value, '$.id')
        WHERE (json_type(j.value, '$.at') IS NULL OR (p.is_active = 1 AND p.updated_at IS json_extract(j.value, '$.at'))) AND ${same}) = json_array_length(@rows)
        THEN 1 ELSE json_extract('[1]', '$[${CHANGED_TOKEN}]') END AS product_fill_guard`,
      params: { rows: packed },
    },
    {
      sql: `UPDATE products SET ${set}, updated_at = @now
        FROM (SELECT json_extract(value, '$.id') AS pid, value AS v FROM json_each(@rows)) AS j WHERE products.id = j.pid`,
      params: { rows: packed, now: new Date().toISOString() },
    },
  ]
}

export type FillSkip = { id: number; name: string; reason: 'not_found' | 'has_value' | 'changed' }
export type FillResult = { filled: number; skipped: FillSkip[]; action_history_id: number }

type CurrentRow = FillProductRow & { brand_compact: string | null; unit_normalized: string | null; is_active: number }

const hasValue = (field: FillField, row: CurrentRow): boolean => {
  if (field === 'brand') return members(row.brand, row.brands).length > 0
  if (field === 'category') return members(row.category, row.categories).length > 0
  if (field === 'unit') return members(row.unit ?? null, null).length > 0
  return !noBarcode(row.barcode)
}

// --- the category list beside a rename ---------------------------------------------------------------------------------------------

/** A row of the category list as it was, so that Undo can put it back. */
type ListRow = { id: number; name: string; color: string | null; created_at: string | null }
/** `listed` are the rows of the old names; `made` the new names that had no row. */
type NameList = { listed: ListRow[]; made: string[] }

const lowerNames = '(SELECT lower(trim(value)) FROM json_each(@names))'

/**
 * Drops the rows of these names that no product holds, the removed and inactive ones included. A name is first asked of the category
 * index, which stops at the first product; only a name found there on none costs a pass over the products (for second categories
 * and spaces around a name), and one pass serves all such names of the statement.
 */
const dropUnheld = (names: string[]) => (!names.length ? [] : [{
  sql: `WITH held(v) AS MATERIALIZED (SELECT DISTINCT '||' || lower(trim(COALESCE(category, ''))) || '||' || lower(COALESCE(categories, '')) || '||' FROM products)
    DELETE FROM categories WHERE lower(trim(name)) IN ${lowerNames}
      AND NOT EXISTS (SELECT 1 FROM products p WHERE lower(p.category) = lower(trim(categories.name)))
      AND NOT EXISTS (SELECT 1 FROM held h WHERE instr(h.v, '||' || lower(trim(categories.name)) || '||') > 0)`,
  params: { names: JSON.stringify(names) },
}])

const addMissing = (names: string[]) => (!names.length ? [] : [{
  sql: `INSERT OR IGNORE INTO categories (name, updated_at) SELECT value, CURRENT_TIMESTAMP FROM json_each(@names)`,
  params: { names: JSON.stringify(names) },
}])

/** A row comes back with its number when that is still free; a row somebody made with the same name meanwhile stays instead. */
const putBack = (rows: ListRow[]) => (!rows.length ? [] : [{
  sql: `INSERT OR IGNORE INTO categories (id, name, color, created_at, updated_at)
    SELECT CASE WHEN EXISTS (SELECT 1 FROM categories c WHERE c.id = json_extract(j.value, '$.id')) THEN NULL ELSE json_extract(j.value, '$.id') END,
      json_extract(j.value, '$.name'), json_extract(j.value, '$.color'), json_extract(j.value, '$.created_at'), CURRENT_TIMESTAMP
    FROM json_each(@rows) j WHERE NOT EXISTS (SELECT 1 FROM categories c WHERE lower(trim(c.name)) = lower(trim(json_extract(j.value, '$.name'))))`,
  params: { rows: JSON.stringify(rows) },
}])

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * What a rename does to the list, added to what the earlier batches of the same press noted: in one record and into the next, so
 * that whichever is undone last has every row. `leaving` are the old names of this batch, the only ones it can have emptied.
 */
async function nameList(db: Db, actor: ConflictActor, items: FillItem[], stepId: number | null): Promise<NameList & { leaving: string[] }> {
  const [rows, earlier] = await Promise.all([
    db.prepare('SELECT id, name, color, created_at FROM categories').all<ListRow>({}),
    stepId === null ? null : db.prepare(`SELECT json_extract(undo_payload, '$.listed') AS listed, json_extract(undo_payload, '$.made') AS made
      FROM action_history WHERE id = @id AND created_by_id IS @uid AND json_extract(undo_payload, '$.applier') = @applier`)
      .get<{ listed: string | null; made: string | null }>({ id: stepId, uid: actor.id, applier: PRODUCT_FILL_APPLIER }),
  ])
  const here = rows.filter((row) => items.some((item) => sameName(item.from!, row.name)))
  const listed = JSON.parse(earlier?.listed ?? '[]') as ListRow[]
  listed.push(...here.filter((row) => !listed.some((known) => known.id === row.id)))
  const made = JSON.parse(earlier?.made ?? '[]') as string[]
  for (const { values } of items) {
    const to = values.category!
    if (!rows.some((row) => sameName(row.name, to)) && !made.some((known) => sameName(known, to))) made.push(to)
  }
  return { listed, made, leaving: here.map((row) => row.name) }
}

/** The list follows the products, in their batch. Redo: add the new names, drop the emptied ones. Undo: the reverse. */
function listStatements(payload: Record<string, unknown>, direction: 'undo' | 'redo') {
  const { listed = [], made = [] } = payload as Partial<NameList>
  if (!Array.isArray(listed) || !Array.isArray(made) || listed.some((row) => typeof row?.name !== 'string')
    || made.some((name) => typeof name !== 'string')) throw unreadable()
  return direction === 'redo'
    ? [...addMissing(made), ...dropUnheld(listed.map((row) => row.name))]
    : [...putBack(listed), ...dropUnheld(made)]
}

/** The record this step already wrote, when it can take more rows. */
async function openStep(db: Db, actor: ConflictActor, stepId: number | null, adding: number): Promise<number | null> {
  if (stepId === null) return null
  const row = await db.prepare(`SELECT id, length(CAST(undo_payload AS BLOB)) AS bytes FROM action_history
    WHERE id = @id AND status = 'undoable' AND created_by_id IS @uid AND json_extract(undo_payload, '$.applier') = @applier
      AND json_extract(undo_payload, '$.step') = 1`).get<{ id: number; bytes: number }>({ id: stepId, uid: actor.id, applier: PRODUCT_FILL_APPLIER })
  return row && Number(row.bytes) + adding <= PRODUCT_STEP_MAX_BYTES ? Number(row.id) : null
}

const stepTexts = (count: number, renaming: boolean) => {
  const what = `${renaming ? 'the category' : 'details'} of ${count} product${count === 1 ? '' : 's'}`
  return { label: `${renaming ? 'Changed' : 'Filled'} ${what}`, undoLabel: `Undo changing ${what}`, redoLabel: `Redo changing ${what}` }
}

export async function fillProductDetails(db: Db, actor: ConflictActor, items: FillItem[], stepId: number | null = null, retried = false): Promise<FillResult> {
  const found = await db.prepare(`SELECT id, name, brand, brands, brand_compact, category, categories, unit, unit_normalized, barcode, updated_at, is_active FROM products
    WHERE id IN (SELECT value FROM json_each(@ids))`).all<CurrentRow>({ ids: JSON.stringify(items.map((item) => item.id)) })
  const current = new Map(found.map((row) => [Number(row.id), row]))
  const skipped: FillSkip[] = []
  const changes: Change[] = []
  for (const item of items) {
    const row = current.get(item.id)
    const skip = (reason: FillSkip['reason']) => skipped.push({ id: item.id, name: row?.name ?? `#${item.id}`, reason })
    if (!row || !row.is_active) { skip('not_found'); continue }
    const values = row as unknown as Values
    const fields = FILL_FIELDS.filter((field) => item.values[field] !== undefined)
    const after: Values = {}
    if (item.from !== undefined) {
      // A new name counts only while the product still has the old one.
      if (String(row.category ?? '').trim() !== item.from) { skip('changed'); continue }
      const to = item.values.category!
      after.category = to
      after.categories = row.categories === null ? null
        : [...new Set((replaceMultiMembers(row.categories, new Set([item.from.toLowerCase()]), to) ?? '').split('||').filter(Boolean))].join('||')
    } else {
      if (fields.some((field) => hasValue(field, row))) { skip('has_value'); continue }
      if ((row.updated_at ?? null) !== item.updated_at) { skip('changed'); continue }
      for (const field of fields) Object.assign(after, filled(field, values, item.values[field]!))
    }
    const before: Values = Object.fromEntries(Object.keys(after).map((column) => [column, values[column] ?? null]))
    changes.push({ id: item.id, at: item.from === undefined ? item.updated_at : row.updated_at ?? null, before, after })
  }
  if (!changes.length) return { filled: 0, skipped, action_history_id: stepId ?? 0 }

  const count = changes.length
  const renaming = items.every((item) => item.from !== undefined)
  const rows = changes.map(({ id, before, after }) => ({ id, before, after }))
  const moved = renaming ? items.filter((item) => changes.some((change) => change.id === item.id)) : []
  const { leaving = [], ...noted } = renaming ? await nameList(db, actor, moved, stepId) : {}
  const list = renaming ? noted as NameList : null
  const append = await openStep(db, actor, stepId, new TextEncoder().encode(JSON.stringify(rows)).length)
  let record: Array<{ sql: string; params?: Record<string, unknown> }>
  if (append !== null) {
    // Rows are added inside the database, so two batches of one step can never lose each other's.
    const noted = list ? `, '$.listed', json(@listed), '$.made', json(@made)` : ''
    const joined = (column: string) => `${column} = json_set(${column}, '$.rows', json((SELECT json_group_array(json(value)) FROM
      (SELECT value FROM json_each(action_history.${column}, '$.rows') UNION ALL SELECT value FROM json_each(@add))))${noted})`
    const total = `(json_array_length(undo_payload, '$.rows') + json_array_length(@add))`
    const verb = renaming ? 'Changed the category of ' : 'Filled details of '
    record = [
      { sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM action_history WHERE id = @id AND status = 'undoable') THEN 1
          ELSE json_extract('[1]', '$[${CHANGED_TOKEN}]') END AS product_fill_step_guard`, params: { id: append } },
      { sql: `UPDATE action_history SET label = '${verb}' || ${total} || ' products',
          undo_label = 'Undo changing ' || ${total} || ' products', redo_label = 'Redo changing ' || ${total} || ' products',
          ${joined('undo_payload')}, ${joined('redo_payload')} WHERE id = @id`,
      params: { id: append, add: JSON.stringify(rows), ...(list ? { listed: JSON.stringify(list.listed), made: JSON.stringify(list.made) } : {}) } },
    ]
  } else {
    const payload = JSON.stringify({ applier: PRODUCT_FILL_APPLIER, field: 'details', step: 1, rows, ...list })
    record = [{ sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
        VALUES ('products', 'product', NULL, @label, @undoLabel, @redoLabel, 1, 'undoable', @payload, @payload, @uid, @uname)`,
      params: { ...stepTexts(count, renaming), payload, uid: actor.id, uname: actor.name } }]
  }
  let results
  try {
    results = await db.batch([
      ...writeStatements(changes.map((change) => ({ id: change.id, at: change.at, from: change.before, to: change.after }))),
      ...record,
      ...(list ? [...addMissing(moved.map((item) => item.values.category!)), ...dropUnheld(leaving)] : []),
      buildAuditStatement(actor.id, actor.name, 'fill_details', 'product', null,
        { count, products: changes.map(({ id, after }) => ({ id, ...after })) }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    if (!retried) return fillProductDetails(db, actor, items, stepId, true)
    throw new ProductFillError(409, 'product_changed', 'These products changed while saving. Refresh and try again.')
  }
  return { filled: count, skipped, action_history_id: append ?? Number(results[2]?.meta?.last_row_id ?? 0) }
}

// --- "this is right as it is" ------------------------------------------------------------------------------------------------------

export function parseDismissBody(body: unknown): { id: number; fields: DismissField[] } {
  const record = (body && typeof body === 'object' ? body : {}) as { id?: unknown; fields?: unknown }
  const id = Number(record.id)
  const fields = Array.isArray(record.fields) ? [...new Set(record.fields)] : []
  if (!Number.isInteger(id) || id <= 0 || !fields.length || fields.some((field) => !DISMISS_FIELDS.includes(field as DismissField))) {
    throw new ProductFillError(400, 'dismiss_invalid', 'Send one product and the fields that are right as they are')
  }
  return { id, fields: fields as DismissField[] }
}

type Dismissal = { type: string; value: string }

const dismissStatements = (entries: Dismissal[], actor: ConflictActor, set: boolean) => entries.map(({ type, value }) => (set
  ? { sql: `INSERT INTO product_duplicate_dismissals (cluster_type, cluster_value, dismissed_by_id, dismissed_by_name, dismissed_at)
      VALUES (@type, @value, @uid, @uname, CURRENT_TIMESTAMP) ON CONFLICT(cluster_type, cluster_value) DO NOTHING`, params: { type, value, uid: actor.id, uname: actor.name } }
  : { sql: 'DELETE FROM product_duplicate_dismissals WHERE cluster_type = @type AND cluster_value = @value', params: { type, value } }))

/** The product stays out of these lists; History can put it back. */
export async function dismissMissingDetails(db: Db, actor: ConflictActor, id: number, fields: DismissField[]): Promise<{ action_history_id: number }> {
  const dismissed = fields.map((field) => ({ type: dismissType(field), value: String(id) }))
  const payload = JSON.stringify({ applier: PRODUCT_FILL_APPLIER, dismissed })
  const results = await db.batch([
    ...dismissStatements(dismissed, actor, true),
    { sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
        VALUES ('products', 'product', @entity, @label, @undoLabel, @redoLabel, 1, 'undoable', @payload, @payload, @uid, @uname)`,
    params: { entity: String(id), label: 'Kept a product as it is', undoLabel: 'Undo keeping the product as it is',
      redoLabel: 'Redo keeping the product as it is', payload, uid: actor.id, uname: actor.name } },
    buildAuditStatement(actor.id, actor.name, 'conflict_mark', 'product', String(id), { fields }),
    ordinaryBusinessMaintenanceGuard,
  ])
  return { action_history_id: Number(results[dismissed.length]?.meta?.last_row_id ?? 0) }
}

// --- one brand, one spelling ------------------------------------------------------------------------------------------------------

export const PRODUCT_MERGE_MAX_PRODUCTS = 2000

const mergeInvalid = (): ProductFillError => new ProductFillError(400, 'merge_invalid', 'Send the spellings of one brand and the one to keep')

export function parseBrandMergeBody(body: unknown): { from: string[]; to: string } {
  const record = (body && typeof body === 'object' ? body : {}) as { from?: unknown; to?: unknown }
  const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const to = clean(record.to)
  const from = Array.isArray(record.from) ? [...new Set(record.from.map(clean))].filter((value) => value !== to) : []
  const key = spellingKey(to)
  if (!key || to.length > MAX_VALUE_LENGTH || to.includes('||') || !from.length || from.length > 20
    || from.some((value) => !value || value.includes('||') || spellingKey(value) !== key)) throw mergeInvalid()
  return { from, to }
}

type Library = Record<string, string | null>
type LibraryChange = { before: Library; after: Library }

const unreadable = (): ProductConflictReplayError =>
  new ProductConflictReplayError('The saved details for this action are unreadable, so it cannot be replayed.', 'undo_history_unusable')

/** Writes the saved brand list and its colours back, only while they still hold what the other side of the action wrote. */
const librarySwap = (from: Library | undefined, to: Library | undefined) => {
  const sides = [{ ...from }, { ...to }]
  const keys = Object.keys({ ...from, ...to })
  if (!keys.length || keys.some((key) => !BRAND_LIBRARY_CHANGED.keys.includes(key)
    || sides.some((side) => side[key] !== null && typeof side[key] !== 'string'))) throw unreadable()
  const [old, next] = sides
  return keys.map((key) => {
    if (next[key] === null) return { sql: 'DELETE FROM settings WHERE key = @key AND value IS @from', params: { key, from: old[key] } }
    if (old[key] === null) return { sql: 'INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (@key, @to, CURRENT_TIMESTAMP)', params: { key, to: next[key] } }
    return { sql: 'UPDATE settings SET value = @to, updated_at = CURRENT_TIMESTAMP WHERE key = @key AND value IS @from', params: { key, to: next[key], from: old[key] } }
  })
}

export async function mergeBrandSpellings(db: Db, actor: ConflictActor, from: string[], to: string, retried = false): Promise<{ products: number; action_history_id: number }> {
  // Exact members, matched here: SQLite's lower() leaves accented capitals alone.
  const rows = await db.prepare(`SELECT id, brand, brands, brand_compact FROM products p
    WHERE EXISTS (SELECT 1 FROM json_each(@from) f
      WHERE trim(COALESCE(p.brand, '')) = f.value OR instr('||' || COALESCE(p.brands, '') || '||', '||' || f.value || '||') > 0)`)
    .all<{ id: number; brand: string | null; brands: string | null; brand_compact: string | null }>({ from: JSON.stringify(from) })
  if (rows.length > PRODUCT_MERGE_MAX_PRODUCTS) throw new ProductFillError(400, 'merge_too_large', 'Too many products to merge at once')
  if (!rows.length) return { products: 0, action_history_id: 0 }

  const old = new Set(from)
  const swap = (value: string): string => (old.has(value.trim()) ? to : value.trim())
  const changes: Change[] = rows.map((row) => {
    const brand = row.brand === null ? null : swap(row.brand)
    const brands = row.brands === null ? null : [...new Set(row.brands.split('||').map(swap).filter(Boolean))].join('||')
    return {
      id: Number(row.id),
      before: { brand: row.brand, brands: row.brands, brand_compact: row.brand_compact },
      after: { brand, brands, brand_compact: brand === row.brand ? row.brand_compact : compactSearchText(brand) },
    }
  })

  const saved = await db.prepare(`SELECT key, value FROM settings WHERE key IN ('product_brand_options', 'product_brand_color_map')`)
    .all<{ key: string; value: string | null }>({})
  const plan = await buildBrandLibraryMutationPlan(db, from, to)
  const library: LibraryChange = { before: {}, after: {} }
  for (const [key, value] of [['product_brand_options', plan.brands], ['product_brand_color_map', plan.colorMap]] as const) {
    library.before[key] = saved.find((row) => row.key === key)?.value ?? null
    library.after[key] = JSON.stringify(value)
  }

  const payload = JSON.stringify({ applier: PRODUCT_FILL_APPLIER, field: 'brand', rows: changes, library })
  const what = `spellings of ${to}`
  let results
  try {
    results = await db.batch([
      ...writeStatements(changes.map((change) => ({ id: change.id, from: change.before, to: change.after }))),
      ...plan.statements,
      { sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
          VALUES ('products', 'product', NULL, @label, @undoLabel, @redoLabel, 1, 'undoable', @payload, @payload, @uid, @uname)`,
      params: { label: `Merged the ${what}`, undoLabel: `Undo merging the ${what}`, redoLabel: `Redo merging the ${what}`, payload, uid: actor.id, uname: actor.name } },
      buildAuditStatement(actor.id, actor.name, 'merge_brand_spellings', 'product', null, { from, to, products: changes.length }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    if (!retried) return mergeBrandSpellings(db, actor, from, to, true)
    throw new ProductFillError(409, 'product_changed', 'These products changed while saving. Refresh and try again.')
  }
  return { products: changes.length, action_history_id: Number(results[2 + plan.statements.length]?.meta?.last_row_id ?? 0) }
}

// Manage brands: rename, merge (`to` is another brand) or delete (`to` null), recorded with both brand columns of every
// product so that Undo gives back second brands too. Null when there is nothing to record or too much for one record: the
// caller then writes without one.
export async function replaceBrandRecorded(db: Db, actor: ConflictActor, from: string[], to: string | null,
  // The product whose own save already carries the new brand, with what it had before: the record's Undo puts it back too.
  edited?: { id: number; brand: string | null; brands: string | null; brand_compact: string | null }, retried = false): Promise<{ products: number; action_history_id: number } | null> {
  const key = (value: unknown) => String(value ?? '').trim().toLowerCase()
  const keys = new Set(from.map(key).filter(Boolean))
  const all = await db.prepare(`SELECT id, brand, brands, brand_compact FROM products WHERE trim(COALESCE(brand, '')) <> '' OR trim(COALESCE(brands, '')) <> ''`)
    .all<{ id: number; brand: string | null; brands: string | null; brand_compact: string | null }>()
  const rows = all.filter((row) => keys.has(key(row.brand)) || String(row.brands ?? '').split('||').some((member) => keys.has(key(member))))
  if (!rows.length || rows.length > PRODUCT_MERGE_MAX_PRODUCTS) return null
  const changes: Change[] = rows.map((row) => {
    const brand = keys.has(key(row.brand)) ? to : row.brand
    const brands = String(row.brands ?? '').split('||').some((member) => keys.has(key(member))) ? replaceMultiMembers(row.brands, keys, to) : row.brands
    return {
      id: Number(row.id),
      before: { brand: row.brand, brands: row.brands, brand_compact: row.brand_compact },
      after: { brand, brands, brand_compact: brand === row.brand ? row.brand_compact : compactSearchText(brand) },
    }
  })
  const saved = await db.prepare(`SELECT key, value FROM settings WHERE key IN ('product_brand_options', 'product_brand_color_map')`)
    .all<{ key: string; value: string | null }>({})
  const plan = await buildBrandLibraryMutationPlan(db, from, to)
  const library: LibraryChange = { before: {}, after: {} }
  for (const [setting, value] of [['product_brand_options', plan.brands], ['product_brand_color_map', plan.colorMap]] as const) {
    library.before[setting] = saved.find((row) => row.key === setting)?.value ?? null
    library.after[setting] = JSON.stringify(value)
  }
  // A save sent again finds every product as it asked: nothing to record.
  const moves = changes.some((change) => JSON.stringify(change.before) !== JSON.stringify(change.after))
  if (!moves && Object.keys(library.after).every((setting) => library.after[setting] === library.before[setting])) return { products: 0, action_history_id: 0 }
  const own = edited && changes.find((change) => change.id === edited.id)
  if (own) own.before = { brand: edited.brand, brands: edited.brands, brand_compact: edited.brand_compact }
  const payload = JSON.stringify({ applier: PRODUCT_FILL_APPLIER, field: 'brand', rows: changes, library })
  const what = to ? `brand change to ${to}` : `removal of the brand ${from.join(', ')}`
  let results
  try {
    results = await db.batch([
      // The edited product holds the new brand already: its row is guarded as it stands, not as it was.
      ...writeStatements(changes.map((change) => ({ id: change.id, from: change === own ? change.after : change.before, to: change.after }))),
      ...plan.statements,
      { sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
          VALUES ('products', 'product', NULL, @label, @undoLabel, @redoLabel, 1, 'undoable', @payload, @payload, @uid, @uname)`,
      params: { label: `Saved the ${what}`, undoLabel: `Undo the ${what}`, redoLabel: `Redo the ${what}`, payload, uid: actor.id, uname: actor.name } },
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    if (!retried) return replaceBrandRecorded(db, actor, from, to, edited, true)
    throw new ProductFillError(409, 'product_changed', 'These products changed while saving. Refresh and try again.')
  }
  return { products: changes.length, action_history_id: Number(results[2 + plan.statements.length]?.meta?.last_row_id ?? 0) }
}

const COMPARED = ['brand', 'brands', 'category', 'categories', 'unit', 'barcode'] as const

/** NULL is empty text, and an empty second list says what the first column says, so an edit that writes it out changed nothing. */
function plain(values: Values, column: string): string {
  const first = column === 'categories' ? values.category : column === 'brands' ? values.brand : null
  return String(values[column] || first || '')
}

const holds = (current: Values, side: Values): boolean =>
  COMPARED.every((column) => side[column] === undefined || plain(current, column) === plain(side, column))

export type ReplayResult = { ids: number[]; kept: string[] }

/**
 * The record turns over in the batch that writes the products, so that the two never come apart. With `count`, the batch also
 * stops when a late save has added rows to the record since it was read.
 */
const turned = (record: number | undefined, direction: 'undo' | 'redo', count?: number) => (record === undefined ? [] : [
  ...(count === undefined ? [] : [{
    sql: `SELECT CASE WHEN (SELECT json_array_length(undo_payload, '$.rows') FROM action_history WHERE id = @record) = @count
      THEN 1 ELSE json_extract('[1]', '$[${CHANGED_TOKEN}]') END AS product_fill_count_guard`,
    params: { record, count },
  }]),
  {
    sql: 'UPDATE action_history SET status = @status, updated_at = CURRENT_TIMESTAMP WHERE id = @record',
    params: { status: direction === 'undo' ? 'redoable' : 'undoable', record },
  },
])

const recordGrew = async (db: Db, record: number, count: number): Promise<boolean> =>
  Number((await db.prepare("SELECT json_array_length(undo_payload, '$.rows') AS n FROM action_history WHERE id = @record").get<{ n: number }>({ record }))?.n) !== count

/**
 * A save of many products is put back one by one: every product that still holds what the save wrote gets its old values, one
 * already back is left, and any other is left as it is and named.
 */
async function replayStep(db: Db, actor: ConflictActor, direction: 'undo' | 'redo', rows: Change[], list: ReturnType<typeof listStatements>,
  record?: number, retried = false): Promise<ReplayResult> {
  const back = direction === 'undo'
  const found = await db.prepare(`SELECT id, name, brand, brands, brand_compact, category, categories, unit, unit_normalized, barcode FROM products
    WHERE id IN (SELECT value FROM json_each(@ids))`).all<Values & { id: number; name: string | null }>({ ids: JSON.stringify(rows.map((row) => row.id)) })
  const current = new Map(found.map((row) => [Number(row.id), row as unknown as Values]))
  const writes: Array<{ id: number; from: Values; to: Values }> = []
  const kept: string[] = []
  for (const row of rows) {
    const now = current.get(row.id)
    const target = back ? row.before : row.after
    if (now && holds(now, back ? row.after : row.before)) writes.push({ id: row.id, from: now, to: target })
    else if (!now || !holds(now, target)) kept.push(now?.name ?? `#${row.id}`)
  }
  const ids = writes.map((write) => write.id)
  try {
    await db.batch([
      ...(writes.length ? writeStatements(writes) : []),
      ...list,
      ...turned(record, direction, rows.length),
      buildAuditStatement(actor.id, actor.name, 'fill_details', 'product', null, { direction, count: writes.length, kept: kept.length, products: ids }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    if (record !== undefined && await recordGrew(db, record, rows.length)) {
      // A code of its own (undoAppliers UNDO_RECORD_GREW_CODE): the record is still to be undone, unlike a stale one.
      throw new ProductConflictReplayError('A save added products to this action. Try again.', 'undo_record_grew')
    }
    if (!retried) return replayStep(db, actor, direction, rows, list, record, true)
    throw new ProductConflictReplayError('These products changed while saving. Try again.', 'undo_record_changed')
  }
  return { ids: ids.length ? ids : rows.map((row) => row.id), kept }
}

export async function replayProductFill(db: Db, actor: ConflictActor, direction: 'undo' | 'redo', payload: Record<string, unknown>, record?: number): Promise<ReplayResult> {
  const back = direction === 'undo'
  if (payload.dismissed !== undefined) {
    const entries = Array.isArray(payload.dismissed) ? payload.dismissed as Dismissal[] : []
    if (!entries.length || entries.some((entry) => !DISMISS_FIELDS.some((f) => dismissType(f) === entry?.type) || !/^\d+$/.test(entry.value))) throw unreadable()
    await db.batch([
      ...dismissStatements(entries, actor, !back),
      ...turned(record, direction),
      buildAuditStatement(actor.id, actor.name, back ? 'conflict_unmark' : 'conflict_mark', 'product', entries[0].value, { direction }),
      ordinaryBusinessMaintenanceGuard,
    ])
    return { ids: entries.map((entry) => Number(entry.value)), kept: [] }
  }
  const rows = Array.isArray(payload.rows) ? payload.rows as Change[] : []
  const known = (values: unknown) => Boolean(values) && Object.keys(values as Values).every((column) => ALL_COLUMNS.includes(column))
  if (!rows.length || rows.some((row) => !Number.isInteger(row?.id) || !known(row.before) || !known(row.after))) throw unreadable()
  if (payload.step === 1) return replayStep(db, actor, direction, rows, listStatements(payload, direction), record)
  const library = payload.library as LibraryChange | undefined
  try {
    await db.batch([
      ...writeStatements(rows.map((row) => ({ id: row.id, from: back ? row.after : row.before, to: back ? row.before : row.after }))),
      ...(library ? librarySwap(back ? library.after : library.before, back ? library.before : library.after) : []),
      ...turned(record, direction),
      buildAuditStatement(actor.id, actor.name, 'fill_details', 'product', null, { direction, count: rows.length, products: rows.map((row) => row.id) }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    throw new ProductConflictReplayError(
      `A product changed after this action, so it can no longer be ${back ? 'undone' : 'redone'}. Nothing was changed.`, 'undo_record_changed')
  }
  return { ids: rows.map((row) => row.id), kept: [] }
}
