// The website's product lists without a typed text: the order of the cards, the letters above them and the brand and category menus, each read once from an index instead of grouped and sorted by the
// database (which counts every row of every such pass: about 65,000 rows for one page of 24 cards).
//
// The products come in name order from idx_products_list_order (migration 0339: name_key is lower(trim(name)) on every row). The website sorts by brand or category first, so the Worker drops the
// families, already in name order, into one box per brand; it compares names only for the few products that index does not decide (a parent, a blank name). Sorting 6,000 names in the Worker would take
// 8 to 19 ms of processor time, the boxes take under one.
//
// Same families, same order, same total and same letters as the statements in routes/portal.ts. Anything this module does not recognise answers null, and the caller runs those statements.
import type { D1Compat } from './db'
import { compareStored, FAMILY_ROOT_KEY_SQL, LIST_ORDER_INDEX } from './familyPagination'

export type LetterCount = { value: string; count: number }
export type WebsiteList = { keys: string[]; letters: LetterCount[] }

export interface WebsiteListRead {
  db: D1Compat
  params: Record<string, unknown>
  /** The conditions on `p`, joined by AND: active products and whatever the shopper chose. No typed text. */
  where: readonly string[]
  joinSql: string
  familyOrderSql: string
  promotedRankSql: string
  groupSortSql: string | null
  numericSortSql: string | null
}

type Order = { promoted: boolean; group: boolean; number: 'ASC' | 'DESC' | null; name: 'ASC' | 'DESC' }

/** The order a list asks for, or null when it is not one of the website's own (routes/portal.ts buildPortalBrowseOrder). */
export function websiteOrder(sql: string): Order | null {
  const match = /^(family_promoted DESC, )?(family_sort_value ASC, )?(?:family_num_sort (ASC|DESC), )?family_name (ASC|DESC)$/.exec(sql)
  return match && { promoted: Boolean(match[1]), group: Boolean(match[2]), number: (match[3] as Order['number']) ?? null, name: match[4] as Order['name'] }
}

// Written out, so that test-indexed-by-exists-pure.cjs finds each name in the migrations.
const FROM_INDEX = { brand: 'INDEXED BY idx_products_portal_brands', category: 'INDEXED BY idx_products_portal_categories', initial: 'INDEXED BY idx_products_portal_letters' } as const

// A chosen brand, category or letter: the condition as routes/portal.ts writes it, and the same condition as the index of migration 0329 can seek it. The value is never blank, so both admit the same rows.
const CHOSEN: ReadonlyArray<{ condition: string; index: string; seek: string }> = (['brand', 'category'] as const).flatMap((column) => (
  [`= @${column}`, `IN (SELECT value FROM json_each(@${column}List))`].map((test): { condition: string; index: string; seek: string } => ({ condition: `lower(trim(COALESCE(p.${column}, ''))) ${test}`, index: FROM_INDEX[column], seek: `trim(COALESCE(p.${column}, '')) <> '' AND lower(trim(p.${column})) ${test}` }))
)).concat({ condition: "upper(substr(trim(COALESCE(p.brand, '')), 1, 1)) = @initial", index: FROM_INDEX.initial, seek: "trim(COALESCE(p.brand, '')) <> '' AND upper(substr(trim(p.brand), 1, 1)) = @initial" })

export const BRAND_LETTER_SQL = "upper(substr(trim(COALESCE(p.brand, '')), 1, 1))"
const LETTER_CARD_SQL = "COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))"

/** The rows of one list: first the products in name order (of a chosen brand, category or letter: those products alone, put in name order), then those the index does not decide. */
export function websiteListStatements(read: WebsiteListRead, order: Order): [string, string] {
  const where = read.where.join(' AND ')
  const values = [order.group ? `, (${read.groupSortSql}) AS g` : '', order.number ? `, (${read.numericSortSql}) AS n` : '', order.promoted ? `, (${read.promotedRankSql}) AS pr` : '', `, ${BRAND_LETTER_SQL} AS l`].join('')
  const alone = (name: string) => `SELECT 'id:' || p.id AS k, lower(trim(p.name)) AS fn, ${LETTER_CARD_SQL} AS card${values}
      FROM products p INDEXED BY ${LIST_ORDER_INDEX} ${read.joinSql} WHERE ${where} AND p.parent_id IS NULL AND p.name_key ${name}`
  const chosen = CHOSEN.find((one) => read.where.includes(one.condition))
  return [
    `SELECT p.name_key AS k${values} FROM products p ${chosen?.index ?? `INDEXED BY ${LIST_ORDER_INDEX}`} ${read.joinSql}
      WHERE ${where}${chosen ? ` AND ${chosen.seek}` : ''} AND p.parent_id IS NULL AND p.name_key > '' ORDER BY p.name_key`,
    `SELECT ${FAMILY_ROOT_KEY_SQL} AS k, lower(trim(COALESCE(parent.name, p.name))) AS fn, ${LETTER_CARD_SQL} AS card${values}
      FROM products p INDEXED BY idx_products_parent_pg LEFT JOIN products parent ON parent.id = p.parent_id ${read.joinSql}
      WHERE ${where} AND p.parent_id IS NOT NULL
    UNION ALL ${alone("= ''")}
    UNION ALL ${alone('IS NULL')}`,
  ]
}

type Family = { k: string; fn: string; g: string; n: number; pr: number }
const byName = (a: Family, b: Family): number => compareStored(a.fn, b.fn) || compareStored(a.k, b.k)
const byText = (a: string, b: string): number => compareStored(a, b)

/** Counts the cards under each letter: a card once per letter, however many products it holds. */
class Letters {
  private readonly cards = new Map<string, Set<string>>()
  add(letter: string, card: string): void {
    if (!letter) return
    const had = this.cards.get(letter)
    if (had) had.add(card)
    else this.cards.set(letter, new Set([card]))
  }
  list(): LetterCount[] {
    return [...this.cards.keys()].sort(byText).map((value) => ({ value, count: this.cards.get(value)!.size }))
  }
}

/** Puts families that are in name order (then key) into the asked order. Every step keeps the order of equals, so the name decides last, as in the statement. */
function arrange(families: Family[], order: Order): string[] {
  let list = families
  if (order.name === 'DESC') {
    // Z to A, but families that share a name stay by key: only blank names can.
    const blank = list.filter((family) => family.fn === '')
    list = [...list.slice(blank.length).reverse(), ...blank]
  }
  if (order.number) list = [...list].sort((a, b) => (order.number === 'ASC' ? a.n - b.n : b.n - a.n))
  if (order.group) {
    const boxes = new Map<string, Family[]>()
    for (const family of list) {
      const box = boxes.get(family.g)
      if (box) box.push(family)
      else boxes.set(family.g, [family])
    }
    list = [...boxes.keys()].sort(byText).flatMap((group) => boxes.get(group)!)
  }
  if (!order.promoted) return list.map((family) => family.k)
  return [...list.filter((family) => family.pr), ...list.filter((family) => !family.pr)].map((family) => family.k)
}

function familyOf(row: Record<string, unknown>, order: Order, name: unknown): Family | null {
  const g = order.group ? row.g : '', n = order.number ? row.n : 0, pr = order.promoted ? row.pr : 0
  if (typeof row.k !== 'string' || typeof name !== 'string' || typeof g !== 'string' || typeof n !== 'number' || typeof pr !== 'number' || typeof row.l !== 'string') return null
  return { k: row.k, fn: name, g, n, pr }
}

function join(into: Family, more: Family): void {
  if (compareStored(more.fn, into.fn) < 0) into.fn = more.fn
  if (compareStored(more.g, into.g) < 0) into.g = more.g
  if (more.n > into.n) into.n = more.n
  if (more.pr > into.pr) into.pr = more.pr
}

/** The cards of a list in order and the letters above it, or null when the order or a value is not one this module reproduces exactly. */
export async function readWebsiteList(read: WebsiteListRead): Promise<WebsiteList | null> {
  const order = websiteOrder(read.familyOrderSql)
  if (!order || (order.group && !read.groupSortSql) || (order.number && !read.numericSortSql)) return null
  // A promotion that is not running admits nothing: its condition is the constant 0, for which no index has an answer.
  if (read.where.includes('0')) return { keys: [], letters: [] }
  const answers = await read.db.batch(websiteListStatements(read, order).map((sql) => ({ sql, params: read.params })))
  // Never a partial list: an answer that is not whole is no answer.
  if (answers.length !== 2 || answers.some((answer) => !Array.isArray(answer?.results))) return null
  const letters = new Letters()
  const walked: Family[] = []
  for (const row of answers[0].results as Array<Record<string, unknown>>) {
    const family = familyOf(row, order, row.k)
    if (!family) return null
    const last = walked[walked.length - 1]
    if (last?.k === family.k) join(last, family)
    else walked.push(family)
    letters.add(row.l as string, family.k)
  }
  const apart = new Map<string, Family>()
  for (const row of answers[1].results as Array<Record<string, unknown>>) {
    const family = familyOf(row, order, row.fn)
    if (!family || typeof row.card !== 'string') return null
    const had = apart.get(family.k)
    if (had) join(had, family)
    else apart.set(family.k, family)
    letters.add(row.l as string, row.card)
  }
  let families = walked
  if (apart.size) {
    const kept: Family[] = []
    for (const family of walked) {
      const more = apart.get(family.k)
      if (more) join(more, family)
      else kept.push(family)
    }
    const added = [...apart.values()].sort(byName)
    families = []
    let next = 0
    for (const family of kept) {
      while (next < added.length && byName(added[next], family) < 0) families.push(added[next++])
      families.push(family)
    }
    families.push(...added.slice(next))
  }
  return { keys: arrange(families, order), letters: letters.list() }
}

/** The letters of a list on their own (the list is narrowed to one of them, or was kept without them). */
export async function readWebsiteLetters(db: D1Compat, where: readonly string[], joinSql: string, params: Record<string, unknown>): Promise<LetterCount[]> {
  const letters = new Letters()
  for (const row of await db.prepare(`SELECT ${BRAND_LETTER_SQL} AS l, ${LETTER_CARD_SQL} AS card FROM products p ${joinSql} WHERE ${where.join(' AND ')}`).all<{ l: string; card: string }>(params)) letters.add(row.l, row.card)
  return letters.list()
}

/**
 * The names in the brand or the category menu, when the website shows every active product: from one name to the next in the index of migration 0329, two short seeks per name instead of every product.
 * A name written in several ways is listed once, in the first of its spellings.
 */
export function websiteMenuSql(column: 'brand' | 'category'): string {
  const from = `FROM products ${FROM_INDEX[column]} WHERE is_active = 1 AND trim(COALESCE(${column}, '')) <> ''`
  const key = `lower(trim(${column}))`
  return `WITH RECURSIVE menu(v) AS (
      SELECT (SELECT ${key} ${from} ORDER BY ${key} LIMIT 1)
      UNION ALL SELECT (SELECT ${key} ${from} AND ${key} > menu.v ORDER BY ${key} LIMIT 1) FROM menu WHERE menu.v IS NOT NULL
    )
    SELECT (SELECT trim(${column}) ${from} AND ${key} = menu.v ORDER BY trim(${column}) LIMIT 1) AS name FROM menu WHERE menu.v IS NOT NULL ORDER BY menu.v`
}
