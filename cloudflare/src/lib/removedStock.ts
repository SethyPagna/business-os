// Which removed products still hold stock.
//
// The bell and the Dashboard count every product that is sold or that still has stock, so each fresh answer asked every removed product (30% of the catalogue) for leftover stock in four tables: 22,345
// rows to learn that there is none. The database refuses every write that would make one (the twelve triggers of migration 0242; a restore keeps them on), so the set of these products cannot grow. It
// is looked up once a day all the same, for a row older than the triggers. The statements then ask only the products of that list, live: one that was sold out or put back since is judged as it is now.
//
// The list is kept in KV under the database's data epoch: a restore makes a new one at once. Without an epoch, or with a list too long to hand over, the answer is null and the statement asks every
// removed product itself, as before.
import type { Env } from '../index'
import { getDb } from './db'
import { removedWithStockSql } from './productStockGuard'
import { readDataEpoch } from './readSwitches'

const KEEP_SECONDS = 86_400
const MOST_IDS = 500

export const REMOVED_WITH_STOCK_SQL = `SELECT p.id FROM products p WHERE ${removedWithStockSql(false)} ORDER BY p.id LIMIT ${MOST_IDS + 1}`

const idsOf = (text: string | null): string | null => (text !== null && /^\[(\d+(,\d+)*)?\]$/.test(text) ? text : null)

// A list that cannot be kept is still the answer of this request.
function warned(error: unknown): null {
  console.warn('[removed-stock] not kept', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
  return null
}

async function lookUp(env: Env): Promise<string | null> {
  const epoch = await readDataEpoch(env)
  if (!epoch) return null
  const key = `removed-with-stock:v1:${epoch}`
  const kept = idsOf(await env.CACHE.get(key).catch(warned))
  if (kept !== null) return kept
  const rows = await getDb(env).prepare(REMOVED_WITH_STOCK_SQL).all<{ id: number }>()
  if (rows.length > MOST_IDS) return null
  const found = JSON.stringify(rows.map((row) => Number(row.id)))
  await env.CACHE.put(key, found, { expirationTtl: KEEP_SECONDS }).catch(warned)
  return found
}

/** The ids as JSON for @removed, or null when the statement must ask every removed product: also when the list cannot be read, so a fault here costs rows and never the bell. */
export async function removedProductsWithStock(env: Env): Promise<string | null> {
  try {
    return await lookUp(env)
  } catch (error) {
    console.warn('[removed-stock] every removed product is asked', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
    return null
  }
}
