import { buildContactMatchClause, type ContactMatchClause } from './contactSearch'
import { customerIsProfileSql } from './anonymousCustomer'
import type { getDb } from './db'
import { fullPhoneColumnClause, phoneProbeOf } from './phoneSearchGuard'

// The Sales/POS picker searches exactly like the Contacts directory: the digit and separator handling of a typed number lives in
// buildContactMatchClause, so the two surfaces cannot disagree about who a number names.
export function buildSalesCustomerMatchClause(rawSearch: unknown): ContactMatchClause | undefined {
  return buildContactMatchClause('customers', rawSearch, 'picker')
}

/** Puts the customer's present name on each row of the sales-by-customer report (row key "id:<customer id>"): a sale keeps the name it was made with. */
export async function labelWithPresentCustomerNames(db: Pick<ReturnType<typeof getDb>, 'prepare'>, rows: Array<{ key: string; label: string }>): Promise<void> {
  const ids = rows.flatMap((row) => (row.key.startsWith('id:') ? [Number(row.key.slice(3))] : []))
  if (!ids.length) return
  const present = await db.prepare(`SELECT 'id:' || id AS key, trim(name) AS name FROM customers WHERE id IN (SELECT value FROM json_each(@ids)) AND trim(COALESCE(name, '')) <> ''`)
    .all<{ key: string; name: string }>({ ids: JSON.stringify(ids) })
  const names = new Map(present.map((row) => [row.key, row.name]))
  for (const row of rows) row.label = names.get(row.key) ?? row.label
}

/** The sales whose customer's present name or phone matches as salesReportSearchMatcher matches the ones on the sale. `search` is trimmed and lower-cased. */
export async function salesOfMatchingCustomers(db: Pick<ReturnType<typeof getDb>, 'prepare'>, search: string): Promise<ReadonlySet<number>> {
  if (!search) return new Set()
  const probe = phoneProbeOf(search)
  const whole = probe.kind === 'full' ? fullPhoneColumnClause("COALESCE(c.phone, '')", probe, 'presentPhone') : { sql: '0', params: {} }
  const rows = await db.prepare(`SELECT id FROM sales WHERE customer_id IN (SELECT c.id FROM customers c WHERE ${customerIsProfileSql('c')}
    AND (instr(lower(COALESCE(c.name, '') || char(10) || COALESCE(c.phone, '')), @search) > 0 OR ${whole.sql}))`).all<{ id: number }>({ search, ...whole.params })
  return new Set(rows.map((row) => Number(row.id)))
}
