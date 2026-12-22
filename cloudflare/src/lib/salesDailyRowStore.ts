import { STORED_DIMENSIONS } from './salesDailyPayload'
import { SALES_DAILY_Q_OVERFLOW, SALES_DAILY_ROW_COLUMNS, salesDailyRowsFromPayload, type SalesDailyDayRows, type SalesDailyRowValue } from './salesDailyRows'
import {
  SALES_DAILY_FLAGS_SQL, SALES_DAILY_KERNEL_VERSION, commitStatement, salesDailyFlagsFromRows, salesDailyStoredReadAllowed,
  type SalesDailyCommit, type SalesDailyPayload, type SalesDailyStatement,
} from './salesDailyTotals'

// Where the stored day's ROWS (lib/salesDailyRows.ts) are written, read back and judged (migration 0333). Storage plumbing only: the rows are a pure function of the
// day's payload, so this file holds no stored key and sits outside the kernel fingerprint closure.
//
// One recompute commit is ONE db.batch: the 0308 day commit, then per table a DELETE of the day's old rows and an INSERT of the new ones (one JSON parameter per statement, so a
// statement never nears D1's 100 bound values). Every row statement carries the guard below: it holds only while the day's totals row is the one THIS commit just made clean
// (state 0, my claim_gen, my kernel and epoch). A commit that matched nothing (a write after the claim, a newer claim, a rotated epoch, a kernel mismatch) therefore deletes and
// writes no row, and the old rows stay beside the old payload. A refused day (the kernel's refusal, a payload over the plan's size, a value past 2^53 at 4 places) has its rows
// deleted and none written.
//
// What a day's rows are worth is decided by its totals row, never by the rows: a reader may use the rows of a day only while sales_daily_totals says state 0, no refusal, the
// current kernel and the current epoch (salesDayRowsReadable), and only after salesDailyRowReadsOpen. A day that goes dirty, claimed, quarantined or of an old epoch keeps its rows unread until the next commit
// replaces them; recover, a rotated epoch, a kernel bump, the rebuild route, the clear-range route and a failed day mark days and never delete rows (a full-history delete would
// write more rows than a Free day allows), so none of them can leave a readable stale row.
export const SALES_DAY_ROW_TABLES = Object.freeze({ money: 'sales_day_money', group: 'sales_day_group', product: 'sales_day_product', rem: 'sales_day_remainder', dayrow: 'sales_day_row' } as const)
export type SalesDayRowKind = keyof typeof SALES_DAY_ROW_TABLES
const KINDS = Object.keys(SALES_DAY_ROW_TABLES) as SalesDayRowKind[]
/** The statements one commit batch holds at most: the day commit, a delete per table and an insert per table. */
export const SALES_DAY_COMMIT_STATEMENTS_MAX = 1 + 2 * KINDS.length

const GUARD = 'EXISTS (SELECT 1 FROM sales_daily_totals WHERE business_date = @day AND state = 0 AND claim_gen = @claimGen AND kernel_version = @kernel AND data_epoch = @epoch)'
const GROUP_DIMENSIONS = `(${STORED_DIMENSIONS.map((_, index) => index).join(', ')})`

const READABLE_CLAUSES = [
  'state = 0',
  "(refusal IS NULL OR refusal = '')",
  `kernel_version = ${SALES_DAILY_KERNEL_VERSION}`,
  "data_epoch = (SELECT value FROM system_flags WHERE key = 'data_epoch')",
]
const DATE_COLUMN = /^[a-z_]+(\.[a-z_]+)?$/

/**
 * The ONE condition every reader puts on the business_date column of a sales_day_* table (test-sales-daily-reader-rule-pure.cjs lints it): the row counts only beside a
 * sales_daily_totals row that is clean, not refused, of the current kernel, and of the epoch system_flags holds when THIS statement runs (never a parameter: a rotation between two
 * statements of one request cannot make an old row readable). The kernel is a code constant. Pair it with salesDailyRowReadsOpen, which the global gate needs.
 */
function readableRule(dateColumn: string, window: string): string {
  if (!DATE_COLUMN.test(dateColumn)) throw new RangeError('sales_day_readable_column')
  return `${dateColumn} IN (SELECT business_date FROM sales_daily_totals WHERE ${window}${READABLE_CLAUSES.join(' AND ')})`
}

/**
 * The window form every reader of a dated window uses: the same rule, with the totals rows it looks at bounded to the statement's own @from and @to (the statement must bind both), so
 * the cost of the check follows the requested days and not the days of history. The outer statement keeps its own bounds, so a row outside the window never reaches the check.
 */
export function salesDayRowsReadable(dateColumn: string): string {
  return readableRule(dateColumn, 'business_date BETWEEN @from AND @to AND ')
}

/** The same rule over every day of history, for a statement with no window (a test or a one-off audit); a reader of a window must not use it. */
export function salesDayRowsReadableAnyDay(dateColumn: string): string {
  return readableRule(dateColumn, '')
}

/** A route calls this FIRST: false (a quarantine, a pending verify, a maintenance window, an uncovered epoch) means no stored day may be used, whatever the rows say. */
export async function salesDailyRowReadsOpen(db: { prepare(sql: string): { all<T>(): Promise<T[]> } }): Promise<boolean> {
  return salesDailyStoredReadAllowed(salesDailyFlagsFromRows(await db.prepare(SALES_DAILY_FLAGS_SQL).all<{ key: string; value: string }>()))
}

function assertStorable(rows: SalesDailyDayRows): void {
  for (const kind of KINDS) for (const row of rows[kind]) for (const value of row) {
    if (value !== null && typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) throw new RangeError('sales_daily_row_value')
  }
}

const deleteStatements = (claim: Record<string, unknown>): SalesDailyStatement[] => [
  { sql: `DELETE FROM sales_day_row WHERE business_date = @day AND ${GUARD}`, params: claim },
  { sql: `DELETE FROM sales_day_remainder WHERE business_date = @day AND ${GUARD}`, params: claim },
  { sql: `DELETE FROM sales_day_product WHERE business_date = @day AND ${GUARD}`, params: claim },
  { sql: `DELETE FROM sales_day_group WHERE dim IN ${GROUP_DIMENSIONS} AND business_date = @day AND ${GUARD}`, params: claim },
  { sql: `DELETE FROM sales_day_money WHERE business_date = @day AND ${GUARD}`, params: claim },
]

const INSERT_INTO: Record<SalesDayRowKind, string> = {
  money: 'INSERT INTO sales_day_money', group: 'INSERT INTO sales_day_group', product: 'INSERT INTO sales_day_product', rem: 'INSERT INTO sales_day_remainder', dayrow: 'INSERT INTO sales_day_row',
}

function insertStatement(kind: SalesDayRowKind, rows: SalesDailyRowValue[][], claim: Record<string, unknown>): SalesDailyStatement {
  const columns = SALES_DAILY_ROW_COLUMNS[kind]
  return {
    sql: `${INSERT_INTO[kind]} (${columns.join(', ')}) SELECT ${columns.map((_, index) => `json_extract(value, '$[${index}]')`).join(', ')} FROM json_each(@rows) WHERE ${GUARD}`,
    params: { ...claim, rows: JSON.stringify(rows) },
  }
}

function planCommit(commit: SalesDailyCommit, maxPayloadBytes: number): { main: SalesDailyStatement; rows: SalesDailyDayRows | null } {
  let main = commitStatement(commit, maxPayloadBytes)
  let rows: SalesDailyDayRows | null = null
  if (main.params.refusal === null) {
    try {
      rows = salesDailyRowsFromPayload(commit.day, commit.computed.payload)
    } catch (error) {
      if (!(error instanceof RangeError) || error.message !== SALES_DAILY_Q_OVERFLOW) throw error
      main = commitStatement({ ...commit, computed: { ...commit.computed, refusal: SALES_DAILY_Q_OVERFLOW } }, maxPayloadBytes)
    }
  }
  return { main, rows }
}

/** The refusal a commit of this computed day would store (the kernel's, else a payload over the size, else a value past 2^53 at 4 places), or null: the reconcile judges a stored refusal by it. */
export function salesDailyCommitRefusal(day: string, computed: SalesDailyCommit['computed'], maxPayloadBytes: number): string | null {
  const refusal = planCommit({ day, claimGen: 0, computed, epoch: '', kernel: 0, nowIso: '' }, maxPayloadBytes).main.params.refusal
  return typeof refusal === 'string' && refusal !== '' ? refusal : null
}

/**
 * The statements of one day's commit batch: the 0308 commit (unchanged), then the day's rows replaced under its guard. A value past 2^53 at 4 places is not stored: the day is
 * committed with the refusal sales_daily_q_overflow (a reader takes the raw path) and no rows. Throws what commitStatement throws (the caller isolates the day).
 */
export function salesDailyCommitStatements(commit: SalesDailyCommit, maxPayloadBytes: number): SalesDailyStatement[] {
  const { main, rows } = planCommit(commit, maxPayloadBytes)
  if (rows) assertStorable(rows)
  const claim = { day: commit.day, claimGen: commit.claimGen, kernel: commit.kernel, epoch: commit.epoch }
  return [main, ...deleteStatements(claim), ...(rows ? KINDS.filter((kind) => rows[kind].length > 0).map((kind) => insertStatement(kind, rows[kind], claim)) : [])]
}

const WIDTH = Math.max(...KINDS.map((kind) => SALES_DAILY_ROW_COLUMNS[kind].length))
const columnOf = (kind: SalesDayRowKind, index: number): string => (index < SALES_DAILY_ROW_COLUMNS[kind].length ? SALES_DAILY_ROW_COLUMNS[kind][index] : 'NULL')
const dayFilter = (kind: SalesDayRowKind): string => (kind === 'group' ? `dim IN ${GROUP_DIMENSIONS} AND business_date = @day` : 'business_date = @day')

/** Every stored row of one day, from all five tables, in ONE statement: a kind column (k) and the row's columns in SALES_DAILY_ROW_COLUMNS order (a0, a1, ...). */
export function salesDailyStoredRowsStatement(day: string): SalesDailyStatement {
  const selects = KINDS.map((kind) => `SELECT '${kind}' AS k, ${Array.from({ length: WIDTH }, (_, index) => `${columnOf(kind, index)} AS a${index}`).join(', ')} FROM ${SALES_DAY_ROW_TABLES[kind]} WHERE ${dayFilter(kind)}`)
  return { sql: selects.join(' UNION ALL '), params: { day } }
}

const canonical = (row: ReadonlyArray<SalesDailyRowValue>): string => JSON.stringify(row.map((value) => (typeof value === 'number' && value === 0 ? 0 : value)))

/**
 * The table kinds whose stored rows are not exactly the rows of the day's payload (a missing, extra or changed row). `payload` null is a day with none (a refusal): it has no
 * rows. Kinds only, never values. Throws what the row builder throws for a payload it cannot turn into rows.
 */
export function salesDailyStoredRowsDiffer(stored: ReadonlyArray<Record<string, unknown>>, day: string, payload: SalesDailyPayload | null): SalesDayRowKind[] {
  const expected = payload ? salesDailyRowsFromPayload(day, payload) : null
  const differing: SalesDayRowKind[] = []
  for (const kind of KINDS) {
    const width = SALES_DAILY_ROW_COLUMNS[kind].length
    const have = stored.filter((row) => row.k === kind).map((row) => canonical(Array.from({ length: width }, (_, index) => (row[`a${index}`] ?? null) as SalesDailyRowValue))).sort()
    const want = (expected ? expected[kind] : []).map(canonical).sort()
    if (have.length !== want.length || have.some((text, index) => text !== want[index])) differing.push(kind)
  }
  return differing
}
