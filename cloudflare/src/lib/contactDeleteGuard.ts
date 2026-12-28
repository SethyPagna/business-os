// A delivery person (delivery_contacts row) is named by sales.delivery_contact_id and fees.delivery_contact_id. A hard
// delete of one that is still named leaves those rows pointing at an id that no longer exists, and the Deliveries
// report, the fee list and a sale's driver edit then lose the person. History is never deleted (owner rule), so a
// delete is refused while any sale or delivery fee names the person; merging into another delivery person repoints
// both columns (lib/contactMerge.ts) and is the way to retire a duplicate.
//
// Every hard-delete writer for delivery_contacts uses this module: DELETE /delivery-contacts/:id and the bulk-delete
// engine. The in-batch guard closes the gap between the usage read and the delete.
import type { D1Compat } from './db'

export const CONTACT_HAS_SALES_CODE = 'contact_has_sales'
export const DELIVERY_CONTACT_IN_USE_MARKER = 'delivery_contact_in_use'

export type DeliveryContactUsage = { sales: number; fees: number }

type Statement = { sql: string; params: Record<string, unknown> }

// One read for any number of ids (json_each), so a bulk chunk costs one call whatever its size.
export async function loadDeliveryContactUsage(db: D1Compat, ids: number[]): Promise<Map<number, DeliveryContactUsage>> {
  const usage = new Map<number, DeliveryContactUsage>()
  if (!ids.length) return usage
  const rows = await db.prepare(`
    SELECT contact_id, kind, COUNT(*) AS n FROM (
      SELECT delivery_contact_id AS contact_id, 'sales' AS kind FROM sales
        WHERE delivery_contact_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids))
      UNION ALL
      SELECT delivery_contact_id AS contact_id, 'fees' AS kind FROM fees
        WHERE delivery_contact_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids))
    ) GROUP BY contact_id, kind`).all<{ contact_id: number; kind: 'sales' | 'fees'; n: number }>({ ids: JSON.stringify(ids) })
  for (const row of rows) {
    const id = Number(row.contact_id)
    const entry = usage.get(id) ?? { sales: 0, fees: 0 }
    entry[row.kind] = Number(row.n) || 0
    usage.set(id, entry)
  }
  return usage
}

// Aborts the batch it sits in when any of the ids is named by a sale or fee.
export function buildDeliveryContactUsageGuard(ids: number[]): Statement {
  const named = `delivery_contact_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids))`
  return {
    sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM sales WHERE ${named}) OR EXISTS (SELECT 1 FROM fees WHERE ${named})
      THEN json_extract('[]', '$[${DELIVERY_CONTACT_IN_USE_MARKER}]') ELSE 1 END AS delivery_contact_guard`,
    params: { ids: JSON.stringify(ids) },
  }
}

export function isDeliveryContactInUseError(error: unknown): boolean {
  return String(error instanceof Error ? error.message : error).includes(DELIVERY_CONTACT_IN_USE_MARKER)
}

export function deliveryContactInUseBody(name: unknown, usage: DeliveryContactUsage | undefined) {
  const sales = usage?.sales ?? 0
  const fees = usage?.fees ?? 0
  const label = String(name || '').trim() || 'This delivery person'
  return {
    error: `${label} is on ${sales} sale(s) and ${fees} delivery fee(s), so it can't be deleted. If it's a duplicate, merge it in Conflicts.`,
    code: CONTACT_HAS_SALES_CODE,
    sales,
    fees,
  }
}

// DELETE /delivery-contacts/:id: one atomic batch, the guard then the delete. A person a sale or fee names aborts the batch and
// nothing is deleted; only then are the counts read, for the message. A successful delete therefore costs one D1 call and no scan.
export async function deleteDeliveryContactUnlessUsed(db: D1Compat, id: number, name: unknown): Promise<{ deleted: true } | { deleted: false; body: ReturnType<typeof deliveryContactInUseBody> }> {
  try {
    await db.batch([buildDeliveryContactUsageGuard([id]), { sql: 'DELETE FROM delivery_contacts WHERE id = @id', params: { id } }])
  } catch (error) {
    if (!isDeliveryContactInUseError(error)) throw error
    return { deleted: false, body: deliveryContactInUseBody(name, (await loadDeliveryContactUsage(db, [id])).get(id)) }
  }
  return { deleted: true }
}

// Customers and suppliers follow the same rule (owner rule: history is never deleted). A restored contact gets a new id,
// so a deleted one's sales, returns, points, lots, invoices and website account would point at nothing for good.
export const CONTACT_HAS_HISTORY_CODE = 'contact_has_history'
const CONTACT_HISTORY_MARKER = 'contact_history_in_use'

export type HistoryContactTable = 'customers' | 'suppliers'

// [table, id column, indexed condition]. Indexed tables are probed per contact and stop at the first row. The two tables
// with no index on the column (returns for a customer, share submissions) are read once per check, whatever the ids.
const CONTACT_HISTORY_PROBES: Record<HistoryContactTable, { indexed: Array<[string, string, string?]>; scanned: Array<[string, string]> }> = {
  customers: {
    indexed: [['sales', 'customer_id'], ['loyalty_point_adjustments', 'customer_id'], ['portal_accounts', 'contact_id'], ['customer_receivables', 'customer_id']],
    scanned: [['returns', 'customer_id'], ['customer_share_submissions', 'customer_id']],
  },
  suppliers: {
    // A supplier return never carries a sale_id, so that index narrows the read to the returns without a sale.
    indexed: [['product_batches', 'supplier_id'], ['supplier_invoices', 'supplier_id'], ['returns', 'supplier_id', 'sale_id IS NULL AND ']],
    scanned: [],
  },
}

const CHECKED_IDS_SQL = `SELECT CAST(value AS INTEGER) FROM json_each(@ids)`

// Goods and old invoices saved under a supplier's typed name only (no id) are that supplier's history too, unless a
// supplier that stays carries the same name. The lot probe is the expression of idx_product_batches_supplier_name_key.
function namedOnlySql(one: string, kept: string): string {
  const sameName = (column: string) => `lower(trim(${column})) = lower(trim(s.name))`
  return `SELECT 1 FROM suppliers s WHERE ${one} AND trim(COALESCE(s.name, '')) <> ''
    AND NOT EXISTS (SELECT 1 FROM suppliers other WHERE ${sameName('other.name')} AND other.id NOT IN (${kept}))
    AND (EXISTS (SELECT 1 FROM product_batches pb WHERE pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND ${sameName('pb.supplier_name')})
      OR EXISTS (SELECT 1 FROM supplier_invoices i WHERE i.supplier_id IS NULL AND ${sameName('i.supplier_name')}))`
}

// Aborts the batch it sits in when any of the ids has history.
export function buildContactHistoryGuard(table: HistoryContactTable, ids: number[]): Statement {
  const probes = CONTACT_HISTORY_PROBES[table]
  const named = [...probes.indexed, ...probes.scanned]
    .map(([from, column, narrow = '']) => `EXISTS (SELECT 1 FROM ${from} WHERE ${narrow}${column} IN (${CHECKED_IDS_SQL}))`)
    .concat(table === 'suppliers' ? [`EXISTS (${namedOnlySql(`s.id IN (${CHECKED_IDS_SQL})`, CHECKED_IDS_SQL)})`] : [])
    .join(' OR ')
  return {
    sql: `SELECT CASE WHEN ${named}
      THEN json_extract('[]', '$[${CONTACT_HISTORY_MARKER}]') ELSE 1 END AS contact_history_guard`,
    params: { ids: JSON.stringify(ids) },
  }
}

export function isContactHasHistoryError(error: unknown): boolean {
  return String(error instanceof Error ? error.message : error).includes(CONTACT_HISTORY_MARKER)
}

// Which of the ids have history, in one read.
export async function loadContactsWithHistory(db: D1Compat, table: HistoryContactTable, ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set()
  const probes = CONTACT_HISTORY_PROBES[table]
  const named = [
    ...probes.indexed.map(([from, column, narrow = '']) => `EXISTS (SELECT 1 FROM ${from} WHERE ${narrow}${column} = c.id)`),
    ...probes.scanned.map(([from, column]) => `c.id IN (SELECT ${column} FROM ${from} WHERE ${column} IS NOT NULL)`),
    ...(table === 'suppliers' ? [`EXISTS (${namedOnlySql('s.id = c.id', CHECKED_IDS_SQL)})`] : []),
  ].join(' OR ')
  const rows = await db.prepare(`WITH c(id) AS (${CHECKED_IDS_SQL}) SELECT id FROM c WHERE ${named}`)
    .all<{ id: number }>({ ids: JSON.stringify(ids) })
  return new Set(rows.map((row) => Number(row.id)))
}

export function contactHasHistoryBody(table: HistoryContactTable, name: unknown) {
  const label = String(name || '').trim() || (table === 'customers' ? 'This customer' : 'This supplier')
  const history = table === 'customers' ? 'sales, returns, points or a website account' : 'stock received, returns or invoices'
  return { error: `${label} has ${history}, so it can't be deleted. If it's a duplicate, merge it in Conflicts.`, code: CONTACT_HAS_HISTORY_CODE }
}

// reset-section "Delivery contacts": clears every delivery person no sale or fee names. Named ones stay, so no sale or
// fee is left pointing at a missing id; the rest of the table is what remains after this runs (the kept count).
export const RESET_UNUSED_DELIVERY_CONTACTS_SQL = `DELETE FROM delivery_contacts
  WHERE NOT EXISTS (SELECT 1 FROM sales WHERE sales.delivery_contact_id = delivery_contacts.id)
    AND NOT EXISTS (SELECT 1 FROM fees WHERE fees.delivery_contact_id = delivery_contacts.id)`

// The reverse of the delete guard: a sale or fee that names a delivery person must find that person INSIDE its own write
// batch, so a delete that lands between the route's read and its write aborts the write instead of leaving a link to a
// missing id.
export const DELIVERY_CONTACT_MISSING_CODE = 'delivery_contact_missing'

export function buildDeliveryContactExistsGuard(id: number): Statement {
  return {
    sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM delivery_contacts WHERE id = @id)
      THEN 1 ELSE json_extract('[]', '$[${DELIVERY_CONTACT_MISSING_CODE}]') END AS delivery_contact_exists_guard`,
    params: { id },
  }
}

export function isDeliveryContactMissingError(error: unknown): boolean {
  return String(error instanceof Error ? error.message : error).includes(DELIVERY_CONTACT_MISSING_CODE)
}
