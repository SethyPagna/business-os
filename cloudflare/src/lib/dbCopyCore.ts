// Pure parts of the database copy tool (lib/dbCopy.ts): which tables are copied, the page statements, the value format,
// the per-table fingerprint and the schema plan. No database and no environment here.
//
// Rows are read UNREDACTED (users, passwords, keys): the move must arrive complete. ops/ has its own, redacting reader and
// cannot reach this one.

import { createHash } from 'node:crypto'
import type { SqlValue, Stmt } from './sql/driver'

/** One page is at most this many rows and about this many bytes of values, whichever comes first; an operator may set fewer or more rows, up to the maximum. */
export const COPY_PAGE_ROWS = 200
export const COPY_PAGE_ROWS_MAX = 500
export const COPY_PAGE_BYTES = 256 * 1024

/** The copy tool's own table, in the database it is writing to. */
export const COPY_JOB_TABLE = '_copy_job'

const words = (text: string): readonly string[] => Object.freeze(text.trim().split(/\s+/))

/**
 * Every table of the migrated schema, by exact name (scripts/test-db-copy-core-pure.cjs fails on a table that is in none).
 *   skip    created empty: sign-in sessions, one-time codes, lockouts, rate limits and usage counters. Everyone signs in again.
 *   rebuild search indexes over another table's rows: recreated from those rows on the target.
 *   copy    everything else, and every table this list does not know.
 */
export const TABLE_CLASSES = Object.freeze({
  skip: words(`login_lockouts portal_auth_lockouts portal_password_resets portal_sessions quota_usage rate_limit_events user_sessions verification_codes`),
  rebuild: words(`customers_fts customers_fts_phone delivery_contacts_fts delivery_contacts_fts_phone products_fts products_fts_code products_fts_name_trigram suppliers_fts suppliers_fts_phone`),
  copy: words(`
    action_history ai_provider_configs ai_response_logs audit_logs branch_batch_stock branch_cutovers branch_stock branches
    bulk_delete_jobs business_os_migration_status cache_versions catalog_card_dirty catalog_card_families catalog_card_groups
    catalog_card_rail catalog_card_segments catalog_cost_recompute_0175 catalog_cost_repair_0195_backup categories
    contact_duplicate_dismissals cost_4dp_repair_0313 custom_fields custom_tables customer_membership_number_repair
    customer_merge_map_0166 customer_receivables customer_receivables_paid_multiple_repair customer_share_submissions customers
    customers_phone_digits_fts d1_migrations damaged_stock_lots dated_stock_count_batch_actions delivery_contacts fee_labels
    fee_operation_receipts fee_types fees file_assets google_drive_sync_entries image_audit image_audit_state import_auto_merges
    import_job_batches import_job_errors import_job_files import_job_image_matches import_job_image_renames
    import_job_row_signatures import_job_rows import_job_source_rows import_jobs import_sales_commits import_stock_action_commits
    import_stock_action_groups import_stock_action_guards imported_sale_stock_skip_0235 imported_sale_stock_skip_guard_0235
    inventory_check_approvals inventory_check_events inventory_check_items inventory_check_lot_lines inventory_check_sessions
    inventory_movements inventory_population_token legacy_deleted_sale_items legacy_inventory_effects legacy_sale_date_corrections
    legacy_sale_item_corrections loyalty_point_adjustments loyalty_points_reset_log organization_groups organizations
    password_reset_requests pending_actions permission_extras_0270_fix permission_extras_0270_state portal_accounts product_batches
    product_conflict_action_group_members product_conflict_action_groups product_conflict_action_reviews product_conflict_marks
    product_conflict_merge_run_cases product_conflict_merge_runs product_cost_entries product_cost_mirror_0269
    product_duplicate_dismissals product_images product_merge_map_0165 product_merge_map_0168 product_merge_map_0174
    product_merge_pairs_0168 product_merge_pairs_0174 product_remove_operations products promotion_rules promotions
    return_bulk_guards return_bulk_members return_bulk_operations return_create_guards return_create_receipts
    return_item_batch_allocations return_items return_mutation_receipts return_replacement_items return_write_revisions returns
    rfid_events rfid_scan_sessions rfid_session_items rfid_tags roles sale_amendments sale_bulk_guards sale_bulk_members
    sale_bulk_operations sale_incident_recovery_guards sale_incident_recovery_members sale_incident_recovery_receipts
    sale_item_batch_allocations sale_items sale_mutation_guards sale_mutation_members sale_mutation_receipts
    sale_not_paid_repair_0173 sale_not_paid_stock_recovery_guards sale_not_paid_stock_recovery_members
    sale_not_paid_stock_recovery_receipts sale_payment_events sale_record_events sale_status_normalization_ledger
    sale_write_revisions sales sales_daily_totals sales_day_group sales_day_money sales_day_product sales_day_remainder
    sales_day_row settings shift_close_figures shift_session_amendments shift_sessions shop_devices stock_crossing_alerts
    stock_lot_adjustment_operations stock_mutation_receipts stock_row_moves stock_session_guards stock_session_members
    stock_session_operations stock_session_revisions stock_transfers supplier_invoices suppliers system_flags
    telegram_scheduled_sends telegram_shift_report_sends transfer_operation_members transfer_operation_receipts trusted_devices
    undo_snapshots units user_aliases user_notes users`),
})

export type TableClass = 'copy' | 'skip' | 'rebuild'

const SKIP = new Set(TABLE_CLASSES.skip)
const REBUILD = new Set(TABLE_CLASSES.rebuild)

export const classOfTable = (name: string): TableClass => (SKIP.has(name) ? 'skip' : REBUILD.has(name) ? 'rebuild' : 'copy')

/** A refusal with a fixed code: no name, no value, nothing from a database. */
export class CopyRefusal extends Error {
  constructor(readonly code: string, readonly table: string | null = null) {
    super(code)
    this.name = 'CopyRefusal'
  }
}

export interface MasterRow { type: string; name: string; tbl_name: string; sql: string | null }

export interface SchemaTable { name: string; sql: string; cls: TableClass; virtual: boolean }
export interface SchemaObject { name: string; table: string; sql: string }

export interface SchemaPlan {
  tables: SchemaTable[]
  indexes: SchemaObject[]
  views: SchemaObject[]
  triggers: SchemaObject[]
}

const SHADOWS = ['_data', '_idx', '_content', '_docsize', '_config']
const INTERNAL = /^(?:sqlite_|_cf_|_copy_|_move_|_litestream|libsql_)/i
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,127}$/

export function quoteIdent(name: string): string {
  if (!IDENT.test(name)) throw new CopyRefusal('identifier_unsupported')
  return `"${name}"`
}

const virtualTables = (rows: MasterRow[]): Set<string> =>
  new Set(rows.filter((row) => row.type === 'table' && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(row.sql ?? '')).map((row) => row.name))

const shadowOf = (virtual: Set<string>, name: string): boolean => [...virtual].some((owner) => SHADOWS.some((suffix) => name === `${owner}${suffix}`))

/** sqlite_master rows to what the copy creates. Search shadow tables and the engines' own tables are left to the database. */
export function planSchema(rows: MasterRow[]): SchemaPlan {
  const virtual = virtualTables(rows)
  const hidden = (name: string) => INTERNAL.test(name) || shadowOf(virtual, name)
  const plan: SchemaPlan = { tables: [], indexes: [], views: [], triggers: [] }
  const byName = [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const row of byName) {
    if (hidden(row.name) || hidden(row.tbl_name) || !row.sql) continue
    quoteIdent(row.name)
    if (row.type === 'table') {
      if (/\bWITHOUT\s+ROWID\b/i.test(row.sql)) throw new CopyRefusal('without_rowid_unsupported', row.name)
      plan.tables.push({ name: row.name, sql: row.sql, cls: classOfTable(row.name), virtual: virtual.has(row.name) })
    } else {
      const list = row.type === 'index' ? plan.indexes : row.type === 'view' ? plan.views : row.type === 'trigger' ? plan.triggers : null
      list?.push({ name: row.name, table: row.tbl_name, sql: row.sql })
    }
  }
  return plan
}

/**
 * The only tables, besides search shadows and SQLite's reserved `sqlite_` names, that a copy may leave out, each by its
 * exact name: D1's (read in workerd), Litestream's and libSQL's, and this tool's. Any other stops a start by name.
 */
const OWN_TABLES = /^(?:sqlite_\w*|_cf_(?:KV|METADATA|ALARM|EXTERNALS)|_litestream_(?:seq|lock)|libsql_(?:wasm_func_table|vector_meta_shadow)|_copy_job|_move_(?:route|log|key|gap|tail|state))$/i

/**
 * Tables the plan does not create and nobody else made: they would be missing on the new database. Read from the database's
 * own list, so that a wrong rule of the plan shows too.
 */
export function tablesNotPlanned(rows: MasterRow[]): string[] {
  const planned = new Set(planSchema(rows).tables.map((table) => table.name))
  const virtual = virtualTables(rows)
  return rows.filter((row) => row.type === 'table' && !planned.has(row.name) && !shadowOf(virtual, row.name) && !OWN_TABLES.test(row.name)).map((row) => row.name).sort()
}

const REFERENCE = /\bREFERENCES\s+["`[]?([A-Za-z_]\w*)/gi
const COMMENT = /--[^\n]*|\/\*[\s\S]*?\*\//g

/** Parents before children, so a database that always enforces foreign keys (D1) accepts the rows. A self reference and a cycle are left in name order. */
export function loadOrder(tables: SchemaTable[]): string[] {
  const known = new Map(tables.map((table) => [table.name, table]))
  const done = new Set<string>()
  const order: string[] = []
  const visit = (table: SchemaTable, path: Set<string>) => {
    if (done.has(table.name) || path.has(table.name)) return
    path.add(table.name)
    for (const match of table.sql.replace(COMMENT, ' ').matchAll(REFERENCE)) {
      const parent = known.get(match[1])
      if (parent) visit(parent, path)
    }
    path.delete(table.name)
    done.add(table.name)
    order.push(table.name)
  }
  for (const table of tables) visit(table, new Set())
  return order
}

export const ROWID_NAMES = ['rowid', '_rowid_', 'oid'] as const

/** The first rowid name no column hides. */
export function ridColumnFor(columns: readonly string[]): string {
  const taken = new Set(columns.map((column) => column.toLowerCase()))
  const rid = ROWID_NAMES.find((name) => !taken.has(name))
  if (!rid) throw new CopyRefusal('rowid_shadowed')
  return rid
}

const RID = /^-?\d{1,19}$/

/** quote() stops at a NUL inside text, so such a value travels as T followed by the hex of its bytes. */
const valueExpr = (column: string): string => {
  const c = quoteIdent(column)
  return `CASE WHEN typeof(${c})='text' AND instr(${c},char(0))>0 THEN 'T'||hex(${c}) ELSE quote(${c}) END`
}

/** One keyset page: a b-tree seek plus `limit` rows, never an OFFSET. */
/** The mark `unlock` leaves on the database being left (lib/dbCopy.ts). */
export const MOVE_LIVE_KEY = 'database_move_live'

/** How change capture's used-`gen` marks begin (lib/moveCapture.ts). Compared with substr: `_` is a wildcard in LIKE. */
export const MOVE_GEN_KEY_PREFIX = 'database_move_gen:'

/** Rows that are not copied or compared: the start-up check's per-build cache, and the marks one database keeps for itself. */
export const NOT_COPIED_ROWS: Readonly<Record<string, string>> = {
  system_flags: `key NOT IN ('core_invariants_build', '${MOVE_LIVE_KEY}') AND substr(key, 1, ${MOVE_GEN_KEY_PREFIX.length}) <> '${MOVE_GEN_KEY_PREFIX}'`,
}

function rowFilter(table: string, rid: string, after: string | null): string {
  const parts = [...(after === null ? [] : [`${rid} > ${after}`]), ...(NOT_COPIED_ROWS[table] ? [NOT_COPIED_ROWS[table]] : [])]
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}

export function pageSql(table: string, columns: readonly string[], rid: string, after: string | null, limit: number): string {
  if (after !== null && !RID.test(after)) throw new CopyRefusal('keyset_invalid', table)
  if (!Number.isInteger(limit) || limit < 1 || limit > COPY_PAGE_ROWS_MAX) throw new CopyRefusal('page_limit_invalid', table)
  const select = columns.map((column, i) => `${valueExpr(column)} AS c${i}`).join(', ')
  return `SELECT CAST(${rid} AS TEXT) AS r, ${select} FROM ${quoteIdent(table)}${rowFilter(table, rid, after)} ORDER BY ${rid} LIMIT ${limit}`
}

/** The sizes of the rows the next page would hold, read first so that the page itself is bounded in bytes. */
export function sizeSql(table: string, columns: readonly string[], rid: string, after: string | null, limit: number): string {
  if (after !== null && !RID.test(after)) throw new CopyRefusal('keyset_invalid', table)
  return `SELECT CAST(${rid} AS TEXT) AS k, ${rowBytes(columns)} AS b FROM ${quoteIdent(table)}${rowFilter(table, rid, after)} ORDER BY ${rid} LIMIT ${limit}`
}

/** The bytes of one row's values, as an SQL expression. */
export const rowBytes = (columns: readonly string[]): string => balancedSum(columns.map((column) => `coalesce(length(CAST(${quoteIdent(column)} AS BLOB)),0)`))

/** How many of the sized rows one page takes (a row over the limit goes alone), and whether that reaches the table's end. */
export function fitPage(sizes: ReadonlyArray<{ b?: unknown }>, asked: number, most = COPY_PAGE_BYTES): { rows: number; ended: boolean } {
  let bytes = 0
  let rows = 0
  while (rows < sizes.length && (!rows || bytes + Number(sizes[rows].b) <= most)) bytes += Number(sizes[rows++].b)
  return { rows, ended: sizes.length < asked && rows === sizes.length }
}

/** D1 limits how deep an expression may nest, and a table has many columns. */
function balancedSum(terms: string[]): string {
  if (terms.length === 1) return terms[0]
  const half = terms.length >> 1
  return `(${balancedSum(terms.slice(0, half))}+${balancedSum(terms.slice(half))})`
}

/** `bytes` counts the letters of the literals, not bytes: it only shares a page, already bounded in bytes, into writes. */
export interface PageRow { rid: string; values: string[]; bytes: number }

export function pageRows(rows: ReadonlyArray<Record<string, unknown>>, width: number, table: string): PageRow[] {
  return rows.map((row) => {
    const rid = row.r
    if (typeof rid !== 'string' || !RID.test(rid)) throw new CopyRefusal('row_malformed', table)
    const values: string[] = []
    let bytes = rid.length
    for (let i = 0; i < width; i += 1) {
      const value = row[`c${i}`]
      if (typeof value !== 'string') throw new CopyRefusal('row_malformed', table)
      values.push(value)
      bytes += value.length
    }
    return { rid, values, bytes }
  })
}

const REAL = /^-?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/
const INTEGER = /^-?\d+$/

/** Two database builds may write the same real differently, so a real is fingerprinted by its value. */
function canonical(value: string): string {
  if (INTEGER.test(value) || !REAL.test(value)) return value
  const number = Number(value)
  return Object.is(number, -0) ? 'r:-0' : `r:${number}`
}

export const EMPTY_HASH = ''

/** A chain over rows in rowid order: it can stop and resume at any row, and does not depend on how rows were paged. */
export function chainHash(previous: string, row: Pick<PageRow, 'rid' | 'values'>): string {
  return createHash('sha256').update(previous).update(JSON.stringify([row.rid, row.values.map(canonical)])).digest('hex')
}

const hexBytes = (hex: string): Uint8Array => {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/** A quote() literal as an insert value: numbers stay SQL text (exact to 64 bits), text and blobs are bound (D1 limits a statement to 100 KB). */
function insertValue(value: string, table: string): { sql: string } | { bind: SqlValue } {
  if (value === 'NULL' || INTEGER.test(value) || REAL.test(value)) return { sql: value }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return { bind: value.slice(1, -1).replace(/''/g, "'") }
  const blob = /^X'((?:[0-9A-Fa-f]{2})*)'$/.exec(value)
  if (blob) return { bind: hexBytes(blob[1]) }
  if (/^T(?:[0-9A-Fa-f]{2})*$/.test(value)) return { bind: new TextDecoder('utf-8', { ignoreBOM: true, fatal: false }).decode(hexBytes(value.slice(1))) }
  throw new CopyRefusal('value_malformed', table)
}

export function insertStmt(table: string, rid: string, columns: readonly string[], row: PageRow): Stmt {
  const args: SqlValue[] = []
  const values = row.values.map((value) => {
    const next = insertValue(value, table)
    if ('sql' in next) return next.sql
    args.push(next.bind)
    return '?'
  })
  return { sql: `INSERT INTO ${quoteIdent(table)}(${[rid, ...columns.map(quoteIdent)].join(',')}) VALUES(${[row.rid, ...values].join(',')})`, args }
}

/** Rows split so that no write carries more than the page's row count or about its byte count. */
export function chunkRows(rows: PageRow[], maxRows: number, maxBytes = COPY_PAGE_BYTES): PageRow[][] {
  const chunks: PageRow[][] = []
  let chunk: PageRow[] = []
  let bytes = 0
  for (const row of rows) {
    if (chunk.length && (chunk.length >= maxRows || bytes + row.bytes > maxBytes)) {
      chunks.push(chunk)
      chunk = []
      bytes = 0
    }
    chunk.push(row)
    bytes += row.bytes
  }
  if (chunk.length) chunks.push(chunk)
  return chunks
}

export const collapseSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
