import { buildContactMatchClause, type ContactMatchClause } from './contactSearch'
import { customerIsProfileSql } from './anonymousCustomer'
import type { getDb } from './db'
import { fullPhoneColumnClause, phoneProbeOf } from './phoneSearchGuard'

// The Sales/POS picker searches exactly like the Contacts directory: the digit and separator handling of a typed number lives in
// buildContactMatchClause, so the two surfaces cannot disagree about who a number names.
export function buildSalesCustomerMatchClause(rawSearch: unknown): ContactMatchClause | undefined {
  return buildContactMatchClause('customers', rawSearch, 'picker')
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
