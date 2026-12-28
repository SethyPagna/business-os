// Products -> Conflicts -> no brand / no category (owner A196): suggest a value from the shop's own products and fill only empty fields.
// The suggestion reads the active products once. A brand is the one the name starts with, else the one that 95% of at least 3 other
// products with the same first words carry; a category is the one 80% of at least 3 products with the same words carry, first within the
// brand. The fill is one batch of at most 50 products with its audit row and undo record.
import type { getDb } from './db'
import { buildAuditStatement } from './audit'
import { ordinaryBusinessMaintenanceGuard } from './businessMaintenanceGuard'
import { ProductConflictReplayError, type ConflictActor } from './productDataGaps'
import { normalizeMultiValue } from './productWrites'
import { compactSearchText } from './searchMatch'
import { buildBrandLibraryMutationPlan, replaceMultiMembers } from './renameCascade'

type Db = ReturnType<typeof getDb>

export const PRODUCT_FILL_APPLIER = 'product.fill_details'
export const PRODUCT_FILL_MAX_ITEMS = 50
const MAX_VALUE_LENGTH = 200

export type FillField = 'brand' | 'category'
export type FillSource = 'start' | 'learned'
export type Suggestion = { value: string; source: FillSource }

export type FillProductRow = {
  id: number
  name: string | null
  sku?: string | null
  image_path?: string | null
  brand: string | null
  brands: string | null
  category: string | null
  categories: string | null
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
}

/** One brand written in several ways; `target` is the spelling most products use, null on a tie. */
export type BrandDouble = { target: string | null; spellings: Array<{ value: string; count: number }> }

export type MissingDetails = { products: MissingProduct[]; brands: string[]; categories: string[]; brand_doubles: BrandDouble[] }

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

export function suggestMissingDetails(rows: FillProductRow[]): MissingDetails {
  const parsed = rows.map((row) => ({
    row,
    words: tokens(row.name ?? ''),
    brands: members(row.brand, row.brands),
    categories: members(row.category, row.categories),
  }))
  const brandCounts = spellingCounts(parsed.map((item) => item.brands))
  const brandSpelling = mostUsed(brandCounts)
  const categorySpelling = mostUsed(spellingCounts(parsed.map((item) => item.categories)))
  const longestBrand = Math.max(0, ...[...brandSpelling.keys()].map((key) => key.split(' ').length))

  const startBrand = (words: string[]): string | null => {
    for (let size = Math.min(longestBrand, words.length); size > 0; size--) {
      const key = words.slice(0, size).join(' ')
      if (brandSpelling.has(key)) return key
    }
    return null
  }

  const targets = parsed.filter((item) => !item.brands.length || !item.categories.length)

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
  const brandKeyOf = (item: (typeof parsed)[number]): string =>
    item.brands.length ? tokens(item.brands[0]).join(' ') : brandFor.get(item.row.id)?.key ?? ''

  const wanted = new Set<string>()
  for (const item of targets) {
    if (item.categories.length) continue
    const words = typeWords(item.words, brandKeyOf(item))
    for (let size = 1; size <= 3; size++) for (const gram of grams(words, size)) wanted.add(gram)
  }
  const overall: Tally = new Map()
  const withinBrand: Tally = new Map()
  if (wanted.size) {
    for (const item of parsed) {
      if (!item.categories.length) continue
      const categoryKey = tokens(item.categories[0]).join(' ')
      if (!categoryKey) continue
      const brandKey = item.brands.length ? tokens(item.brands[0]).join(' ') : ''
      const words = typeWords(item.words, brandKey)
      for (let size = 1; size <= 3; size++) {
        for (const gram of grams(words, size)) {
          if (!wanted.has(gram)) continue
          tally(overall, gram, categoryKey)
          if (brandKey) tally(withinBrand, `${brandKey}\n${gram}`, categoryKey)
        }
      }
    }
  }

  const suggestCategory = (words: string[], brandKey: string): Suggestion | null => {
    const stages: Array<[Tally, string]> = brandKey ? [[withinBrand, `${brandKey}\n`], [overall, '']] : [[overall, '']]
    for (const [map, lead] of stages) {
      for (let size = 3; size > 0; size--) {
        const best = grams(words, size)
          .map((gram) => winner(map.get(lead + gram), 0.8))
          .filter((found): found is NonNullable<typeof found> => found !== null)
          .sort((a, b) => b.share - a.share || b.votes - a.votes || a.key.localeCompare(b.key))[0]
        if (best) return { value: categorySpelling.get(best.key)!, source: 'learned' }
      }
    }
    return null
  }

  const products = targets.map((item): MissingProduct => {
    const brand = brandFor.get(item.row.id)
    const brandKey = brandKeyOf(item)
    return {
      id: item.row.id,
      name: item.row.name ?? '',
      sku: item.row.sku ?? null,
      image_path: item.row.image_path ?? null,
      updated_at: item.row.updated_at ?? null,
      need: [...(item.brands.length ? [] : ['brand' as const]), ...(item.categories.length ? [] : ['category' as const])],
      brand: brand ? { value: brandSpelling.get(brand.key)!, source: brand.source } : null,
      category: item.categories.length ? null : suggestCategory(typeWords(item.words, brandKey), brandKey),
    }
  })

  const sorted = (map: Map<string, string>) => [...map.values()].sort((a, b) => a.localeCompare(b))
  return { products, brands: sorted(brandSpelling), categories: sorted(categorySpelling), brand_doubles: brandDoubles(brandCounts) }
}

// One read of the product table; `+is_active` keeps the planner from walking an index and seeking every row.
export const MISSING_DETAILS_SQL = `SELECT id, name, sku, image_path, brand, brands, category, categories, updated_at FROM products p
  WHERE +p.is_active = 1 AND NOT (COALESCE(p.is_group, 0) = 1 AND COALESCE(p.parent_id, 0) = 0) ORDER BY p.id`

export async function listMissingDetails(db: Db): Promise<MissingDetails> {
  return suggestMissingDetails(await db.prepare(MISSING_DETAILS_SQL).all<FillProductRow>({}))
}

// --- fill, undo, redo -------------------------------------------------------------------------------------------------------------

export type FillItem = { id: number; value: string; updated_at: string | null }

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

const invalid = (): ProductFillError => new ProductFillError(400, 'fill_invalid', 'Send 1 to 50 products, all with a brand or all with a category')

export function parseProductFillBody(body: unknown): { field: FillField; items: FillItem[] } {
  const list = (body as { items?: unknown } | null)?.items
  if (!Array.isArray(list) || !list.length || list.length > PRODUCT_FILL_MAX_ITEMS) throw invalid()
  let field: FillField | null = null
  const seen = new Set<number>()
  const items = list.map((entry): FillItem => {
    const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>
    const given = (['brand', 'category'] as const).filter((key) => record[key] !== undefined)
    const id = Number(record.id)
    const value = given.length === 1 && typeof record[given[0]] === 'string' ? (record[given[0]] as string).trim() : ''
    const updatedAt = record.updated_at
    if (!Number.isInteger(id) || id <= 0 || seen.has(id) || !value || value.length > MAX_VALUE_LENGTH || value.includes('||')
      || (field !== null && field !== given[0]) || !(updatedAt === null || typeof updatedAt === 'string')) throw invalid()
    field = given[0]
    seen.add(id)
    return { id, value, updated_at: updatedAt }
  })
  return { field: field!, items }
}

const COLUMNS: Record<FillField, readonly string[]> = {
  brand: ['brand', 'brands', 'brand_compact'],
  category: ['category', 'categories'],
}

type Values = Record<string, string | null>
type Change = { id: number; at?: string | null; before: Values; after: Values }

const filled = (field: FillField, before: Values, value: string): Values => (field === 'brand'
  ? { brand: value, brands: normalizeMultiValue(value, before.brands)!, brand_compact: compactSearchText(value) }
  : { category: value, categories: normalizeMultiValue(value, before.categories)! })

const CHANGED_TOKEN = 'product_fill_changed'
const isChangedError = (error: unknown): boolean => new RegExp(`JSON path error|${CHANGED_TOKEN}`, 'i').test(String((error as Error)?.message ?? error))

/** Aborts the batch unless every product still holds the values it was read with, then writes the new ones in one statement. */
function writeStatements(field: FillField, rows: Array<{ id: number; at?: string | null; from: Values; to: Values }>) {
  const columns = COLUMNS[field]
  const packed = JSON.stringify(rows.map((row) => [row.id, row.at ?? null, ...columns.map((c) => row.from[c]), ...columns.map((c) => row.to[c])]))
  const checkAt = rows.some((row) => row.at !== undefined)
  const same = columns.map((column, i) => `p.${column} IS json_extract(j.value, '$[${2 + i}]')`).join(' AND ')
  const set = columns.map((column, i) => `${column} = j.c${i}`).join(', ')
  const picks = columns.map((_, i) => `json_extract(value, '$[${2 + columns.length + i}]') AS c${i}`).join(', ')
  return [
    {
      sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM json_each(@rows) j JOIN products p ON p.id = json_extract(j.value, '$[0]')
        WHERE ${checkAt ? `p.is_active = 1 AND p.updated_at IS json_extract(j.value, '$[1]') AND ` : ''}${same}) = json_array_length(@rows)
        THEN 1 ELSE json_extract('[1]', '$[${CHANGED_TOKEN}]') END AS product_fill_guard`,
      params: { rows: packed },
    },
    {
      sql: `UPDATE products SET ${set}, updated_at = @now
        FROM (SELECT json_extract(value, '$[0]') AS pid, ${picks} FROM json_each(@rows)) AS j WHERE products.id = j.pid`,
      params: { rows: packed, now: new Date().toISOString() },
    },
  ]
}

export type FillSkip = { id: number; name: string; reason: 'not_found' | 'has_value' | 'changed' }
export type FillResult = { filled: number; skipped: FillSkip[]; action_history_id: number }

type CurrentRow = FillProductRow & { brand_compact: string | null; is_active: number }

export async function fillProductDetails(db: Db, actor: ConflictActor, field: FillField, items: FillItem[], retried = false): Promise<FillResult> {
  const found = await db.prepare(`SELECT id, name, brand, brands, brand_compact, category, categories, updated_at, is_active FROM products
    WHERE id IN (SELECT value FROM json_each(@ids))`).all<CurrentRow>({ ids: JSON.stringify(items.map((item) => item.id)) })
  const current = new Map(found.map((row) => [Number(row.id), row]))
  const skipped: FillSkip[] = []
  const changes: Change[] = []
  for (const item of items) {
    const row = current.get(item.id)
    const skip = (reason: FillSkip['reason']) => skipped.push({ id: item.id, name: row?.name ?? `#${item.id}`, reason })
    if (!row || !row.is_active) { skip('not_found'); continue }
    if (members(field === 'brand' ? row.brand : row.category, field === 'brand' ? row.brands : row.categories).length) { skip('has_value'); continue }
    if ((row.updated_at ?? null) !== item.updated_at) { skip('changed'); continue }
    const before: Values = Object.fromEntries(COLUMNS[field].map((column) => [column, (row as unknown as Values)[column] ?? null]))
    changes.push({ id: item.id, at: item.updated_at, before, after: filled(field, before, item.value) })
  }
  if (!changes.length) return { filled: 0, skipped, action_history_id: 0 }

  const payload = JSON.stringify({ applier: PRODUCT_FILL_APPLIER, field, rows: changes.map(({ id, before, after }) => ({ id, before, after })) })
  const count = changes.length
  const what = `${field === 'brand' ? 'brand' : 'category'} of ${count} product${count === 1 ? '' : 's'}`
  let results
  try {
    results = await db.batch([
      ...writeStatements(field, changes.map((change) => ({ id: change.id, at: change.at, from: change.before, to: change.after }))),
      { sql: `INSERT INTO action_history (scope, entity, entity_id, label, undo_label, redo_label, reversible, status, undo_payload, redo_payload, created_by_id, created_by_name)
          VALUES ('products', 'product', NULL, @label, @undoLabel, @redoLabel, 1, 'undoable', @payload, @payload, @uid, @uname)`,
      params: { label: `Filled the ${what}`, undoLabel: `Undo filling the ${what}`, redoLabel: `Redo filling the ${what}`, payload, uid: actor.id, uname: actor.name } },
      buildAuditStatement(actor.id, actor.name, 'fill_details', 'product', null,
        { field, count, products: changes.map((change) => ({ id: change.id, value: change.after[field] })) }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    if (!retried) return fillProductDetails(db, actor, field, items, true)
    throw new ProductFillError(409, 'product_changed', 'These products changed while saving. Refresh and try again.')
  }
  return { filled: count, skipped, action_history_id: Number(results[2]?.meta?.last_row_id ?? 0) }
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
      ...writeStatements('brand', changes.map((change) => ({ id: change.id, from: change.before, to: change.after }))),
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
      ...writeStatements('brand', changes.map((change) => ({ id: change.id, from: change === own ? change.after : change.before, to: change.after }))),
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

export async function replayProductFill(db: Db, actor: ConflictActor, direction: 'undo' | 'redo', payload: Record<string, unknown>): Promise<number[]> {
  const field = payload.field === 'brand' || payload.field === 'category' ? payload.field : null
  const rows = Array.isArray(payload.rows) ? payload.rows as Change[] : []
  if (!field || !rows.length || rows.some((row) => !Number.isInteger(row?.id) || !row.before || !row.after)) throw unreadable()
  const back = direction === 'undo'
  const library = payload.library as LibraryChange | undefined
  try {
    await db.batch([
      ...writeStatements(field, rows.map((row) => ({ id: row.id, from: back ? row.after : row.before, to: back ? row.before : row.after }))),
      ...(library ? librarySwap(back ? library.after : library.before, back ? library.before : library.after) : []),
      buildAuditStatement(actor.id, actor.name, 'fill_details', 'product', null, { field, direction, count: rows.length, products: rows.map((row) => row.id) }),
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    if (!isChangedError(error)) throw error
    throw new ProductConflictReplayError(
      `A product changed after this action, so it can no longer be ${back ? 'undone' : 'redone'}. Nothing was changed.`, 'undo_record_changed')
  }
  return rows.map((row) => row.id)
}
