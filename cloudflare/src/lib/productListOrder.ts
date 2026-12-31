// The order of the unfiltered product list (the till's grid, the Products page) read from an index instead of sorted.
//
// lib/familyPagination.ts rankProductFamilies groups every active product into name families and sorts the families: with no filter that
// reads each product, sorts it once to group and sorts every family again, and D1 counts the rows of both sorts. The order is already
// stored: products.name_key is lower(trim(name)) on every row (the triggers of migration 0010), so for a product without a parent the
// family key and the family name are the same text, and an index on name_key holds the families in list order. One walk of
// idx_products_list_order (migration 0339) answers them. The few rows that index does not decide are read by their own seeks and merged
// here: products with a parent (their family is the parent's), products with a blank name (each its own family) and the families that lead
// the list because of a discount or a promotion rule.
//
// Same families, same order, same total as the sorted statement. Anything this module does not recognise answers null and the caller runs
// the sorted statement.
import type { D1Compat } from './db'
import { compareStored, LIST_ORDER_INDEX } from './familyPagination'
import { promotedRankReadsDiscountOnly } from './promotionRulesSql'

export const LIST_ORDER_SWITCH = 'list_walk'

type ListOrder = 'name' | 'newest' | 'plain' | 'plain-desc'
const ORDERS: Record<string, ListOrder> = {
  'family_promoted DESC, family_name ASC': 'name',
  'family_promoted DESC, latest_created_at DESC, family_name ASC': 'newest',
}
// A list without promotions (the pictures-only role): its own orders, so a kept one is never the till's, which leads with promoted products.
const PLAIN_ORDERS: Record<string, ListOrder> = { 'family_name ASC': 'plain', 'family_name DESC': 'plain-desc' }

export interface ListOrderRead {
  db: D1Compat
  params: Record<string, unknown>
  whereSql: string
  joinSql: string
  familyOrderSql: string
  promotedRankSql?: string
  /** Any other option that changes which rows are ranked or how: the walk answers none of them. */
  other: boolean
  /** See RankedScope.plain. */
  plain?: boolean
}

/** Which stored order answers this read, or null when only the sorted statement does: no filter, no join, a known order. */
export function storedListOrder(read: ListOrderRead): ListOrder | null {
  if (read.other || read.joinSql.trim() !== '' || Boolean(read.plain) === Boolean(read.promotedRankSql)) return null
  if (read.whereSql.replace(/\s+/g, ' ').trim() !== 'WHERE p.is_active = 1') return null
  return (read.plain ? PLAIN_ORDERS : ORDERS)[read.familyOrderSql] ?? null
}

// What decides which products lead: the promoted condition and the rule values it binds. Its clock (@promoNow) is not part of it: the kept order ends at the next promotion edge.
const promotedKey = (read: ListOrderRead): string => JSON.stringify([read.promotedRankSql, Object.entries(read.params).filter(([name]) => name.startsWith('promoRule')).sort(([a], [b]) => (a < b ? -1 : 1))])

/** The kept order's request. An unfiltered list depends on its order and on which products lead, on nothing else a screen asks for: every screen, branch and page shares this one entry. */
export function listOrderRequest(order: ListOrder, read: ListOrderRead): Request {
  const url = new URL(`https://ranked.invalid/__bos/list-order?rk_list=${order}`)
  url.searchParams.set('rk_promo', promotedKey(read))
  return new Request(url.toString())
}

/** One family: its key, its name as the list sorts it, and its newest created_at (null when no row has one). */
export type ListFamily = { k: string; fn: string; c: string | null }
const byName = (a: ListFamily, b: ListFamily): number => compareStored(a.fn, b.fn) || compareStored(a.k, b.k)
const newer = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : compareStored(a, b) >= 0 ? a : b)

/**
 * The ordered family keys. `walk` is the index walk (each family once, in name order), `apart` the rows the index does not decide (a family
 * may appear several times, and may also be in the walk), `promoted` the keys of the families that lead.
 */
export function mergeListOrder(walk: readonly ListFamily[], apart: readonly ListFamily[], promoted: ReadonlySet<string>, order: ListOrder): string[] {
  let families: ListFamily[] = [...walk]
  if (apart.length) {
    const extra = new Map<string, ListFamily>()
    for (const row of apart) {
      const had = extra.get(row.k)
      extra.set(row.k, had ? { k: row.k, fn: compareStored(row.fn, had.fn) < 0 ? row.fn : had.fn, c: newer(row.c, had.c) } : row)
    }
    const kept: ListFamily[] = []
    for (const family of walk) {
      const more = extra.get(family.k)
      if (!more) kept.push(family)
      else extra.set(family.k, { k: family.k, fn: compareStored(more.fn, family.fn) < 0 ? more.fn : family.fn, c: newer(more.c, family.c) })
    }
    const added = [...extra.values()].sort(byName)
    families = []
    let next = 0
    for (const family of kept) {
      while (next < added.length && byName(added[next], family) < 0) families.push(added[next++])
      families.push(family)
    }
    families.push(...added.slice(next))
  }
  // The sort is stable, so families with one name stay in key order, as the statement's ties do.
  if (order === 'plain-desc') families.sort((a, b) => compareStored(b.fn, a.fn))
  // The sort is stable, so families created at the same moment stay in name order.
  if (order === 'newest') families.sort((a, b) => (a.c === b.c ? 0 : a.c === null ? 1 : b.c === null ? -1 : compareStored(b.c, a.c)))
  if (!promoted.size) return families.map((family) => family.k)
  const lead: string[] = [], rest: string[] = []
  for (const family of families) (promoted.has(family.k) ? lead : rest).push(family.k)
  return [...lead, ...rest]
}

const FAMILY_KEY = "COALESCE(NULLIF(COALESCE(parent.name_key, p.name_key), ''), 'id:' || COALESCE(parent.id, p.id))"
const WALK = `FROM products INDEXED BY ${LIST_ORDER_INDEX} WHERE is_active = 1 AND parent_id IS NULL`

// While a backup is put back, products come and go and the triggers of 0340 stand down: nothing proves an order then, and lists may still be read.
const IN_RESTORE = "EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') = 'restore' ELSE 1 END)"
/** What a kept order is compared with on every use. It is read with the order, or before it, and the same value now means the order is still right. Null proves nothing: such an order is not kept. */
export type ListProof = string | number | null
// The database's own version of the order (migration 0340): every write that can move a product raises it, whoever makes it. An order under it needs no other version, so a price or a photo keeps it.
const LIST_STAMP_SQL = `SELECT value AS proof FROM system_flags WHERE key = 'product_list_stamp' AND NOT ${IN_RESTORE}`
// Without that row the order is kept under the products version, and the newest product notices one that no version announced.
const NEWEST_PRODUCT_SQL = `SELECT CASE WHEN ${IN_RESTORE} THEN NULL ELSE (SELECT COALESCE(MAX(id), 0) FROM products) END AS proof`
/** The version of every order that the database's stamp proves, and how long one is kept: the stamp ends it, the hour is only a ceiling. */
export const STAMPED_ORDER = { versions: 'stamped', ttlSeconds: 3600 }

// A database without the stamp is asked again after a minute.
let noStampUntil = 0
export const listOrderIsStamped = (now: number = Date.now()): boolean => now >= noStampUntil

function proofOf(row: Record<string, unknown> | null | undefined, stamped: boolean): ListProof {
  const proof = row?.proof
  if (!stamped) return proof === null || proof === undefined ? null : Number(proof)
  if (typeof proof === 'string' && proof) return proof
  noStampUntil = Date.now() + 60_000
  return null
}
export const readListProof = async (db: D1Compat, stamped: boolean): Promise<ListProof> => proofOf(await db.prepare(stamped ? LIST_STAMP_SQL : NEWEST_PRODUCT_SQL).get<Record<string, unknown>>(), stamped)

/** The three reads of one ranking. `discountOnly`: no promotion rule is active, so only products with their own discount can lead. */
export function listOrderStatements(order: ListOrder, promotedRankSql: string, discountOnly: boolean): string[] {
  return [
    `SELECT name_key AS k${order === 'newest' ? ', MAX(created_at) AS c' : ''} ${WALK} AND name_key > '' GROUP BY name_key ORDER BY name_key`,
    `SELECT ${FAMILY_KEY} AS k, lower(trim(COALESCE(parent.name, p.name))) AS fn, p.created_at AS c
      FROM products p INDEXED BY idx_products_parent_pg LEFT JOIN products parent ON parent.id = p.parent_id
      WHERE p.parent_id IS NOT NULL AND +p.is_active = 1
    UNION ALL SELECT 'id:' || id, lower(trim(name)), created_at ${WALK} AND name_key = ''
    UNION ALL SELECT 'id:' || id, lower(trim(name)), created_at ${WALK} AND name_key IS NULL`,
    `SELECT DISTINCT ${FAMILY_KEY} AS k FROM products p LEFT JOIN products parent ON parent.id = p.parent_id
      WHERE ${discountOnly ? 'p.discount_enabled = 1 AND +p.is_active = 1' : 'p.is_active = 1'} AND (${promotedRankSql}) = 1`,
  ]
}

const textOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string'

/** The ordered keys and total of an unfiltered list, or null when the walk does not answer this read (the caller runs the sorted statement). */
export async function readStoredListOrder(read: ListOrderRead, stamped: boolean): Promise<{ keys: string[]; total: number; proof: ListProof } | null> {
  const order = storedListOrder(read)
  if (!order) return null
  const promotedSql = read.promotedRankSql
  const [walk, apart, lead] = listOrderStatements(order, promotedSql || '0', Boolean(promotedSql) && promotedRankReadsDiscountOnly(promotedSql as string))
  // A list without promotions has nothing to lead: it asks no third statement.
  const statements = [{ sql: walk }, { sql: apart }, ...(promotedSql ? [{ sql: lead, params: read.params }] : []), { sql: stamped ? LIST_STAMP_SQL : NEWEST_PRODUCT_SQL }]
  const answers = await read.db.batch(statements)
  // Never a partial list: an answer that is not whole is no answer.
  if (answers.length !== statements.length || answers.some((answer) => !Array.isArray(answer?.results))) return null
  const rowsOf = (index: number) => answers[index].results as Array<Record<string, unknown>>
  const families: ListFamily[] = [], others: ListFamily[] = []
  for (const row of rowsOf(0)) {
    const c = order === 'newest' ? row.c : null
    if (typeof row.k !== 'string' || !textOrNull(c)) return null
    families.push({ k: row.k, fn: row.k, c })
  }
  for (const row of rowsOf(1)) {
    if (typeof row.k !== 'string' || typeof row.fn !== 'string' || !textOrNull(row.c)) return null
    others.push({ k: row.k, fn: row.fn, c: row.c })
  }
  const keys = mergeListOrder(families, others, new Set(promotedSql ? rowsOf(2).map((row) => String(row.k)) : []), order)
  return { keys, total: keys.length, proof: proofOf(rowsOf(statements.length - 1)[0], stamped) }
}
