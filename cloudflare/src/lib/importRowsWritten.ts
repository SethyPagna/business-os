import { businessTimeText, LAST_RESET_SQL } from './importSameFile'
import type { D1Compat } from './db'

// What the imports of this shop have written, row by row. People correct the one refused row and send the whole file again: the
// rows that were written then are known by what they say (product, branch, what is done, how much, the file's date), not by the
// file they stand in. They are left out and listed, and the person can have them written again.

/** The marks stand beside the guards of the imports, in the place of an import's id, so they stay when an import is deleted. */
export const MARKS = 'written_rows'
/** The marks of rows without a date, which are forgotten after some days (forgetUndatedMarks). */
export const UNDATED_MARKS = 'written_rows_undated'
export const ROW_WRITTEN_BEFORE_CODE = 'import_row_written_before'
/** A row without a date says "now". A week later the same row is more likely a new delivery or a new count than the old file. */
const UNDATED_DAYS = 7
const undatedSince = () => new Date(Date.now() - UNDATED_DAYS * 86_400_000).toISOString()

/** `count`: a line of a counted sheet, with its date. `set`: "Set exact count", what is there now. `date`: the day the file gives, or ''. */
export interface WrittenRow { productId: number; branchId: number; kind: 'add' | 'remove' | 'sale' | 'count' | 'set'; quantity: number; date: string }
/** `ids`: every import that wrote a row like this, the named one included. */
export interface WrittenBy { id: string; at: string; by: string; ids: string[] }

const contentOf = (row: WrittenRow) => [row.productId, row.branchId, row.kind, Math.round(row.quantity * 1e6) / 1e6, row.date.slice(0, 10)].join(':')
const placeOf = (row: WrittenRow) => row.date ? MARKS : UNDATED_MARKS
/**
 * When the import was confirmed, who sent the file, the import and the row. Not the day the file was sent: it may wait while the
 * shop is reset. Confirmed again after Retry it has another time, so a row can stand here twice (findWrittenRows counts it once).
 */
const markSql = (row: string) => `replace(COALESCE(json_extract(o.policy_json, '$.apply_authorized_at'), o.created_at), ' ', 'T') || '|' || COALESCE(o.created_by_id, '') || '|' || o.id || '|' || CAST(${row} AS INTEGER)`

interface StockRow { rowNumber: number; action: string; existingId: unknown; plannedMode?: string; stockTarget?: { branchId: number; quantity: number }; code?: string; params?: Record<string, string | number>; message: string | null; data: Record<string, unknown>; known?: WrittenBy; changes?: Record<string, unknown>; unused?: unknown[] }

/** What a row of a products or stock file adds, takes away or sets, or null. In a products file only a row that adds is known. */
export function writtenRowOf(type: string, result: StockRow): WrittenRow | null {
  const data = result.data
  const isProduct = type === 'products'
  if (!isProduct && result.stockTarget) return { productId: Number(result.existingId), branchId: Number(result.stockTarget.branchId), kind: 'set', quantity: Number(result.stockTarget.quantity), date: '' }
  const adds = !isProduct || result.action === 'create' || result.plannedMode === 'merge_stock' || result.plannedMode === 'override_add'
  const moved = Number(isProduct ? data.stock_quantity : data.signedQuantity) || 0
  const productId = Number(isProduct ? result.existingId || data.__importAssignedId : data.product_id)
  const branchId = Number(data.branch_id)
  if (!adds || !moved || !(productId > 0) || !(branchId > 0)) return null
  const date = isProduct ? (data.__receivedDateGiven ? data.received_date : '') : data.receipt_date_explicit === false ? '' : data.created_at
  return { productId, branchId, kind: moved > 0 ? 'add' : 'remove', quantity: Math.abs(moved), date: String(date ?? '') }
}

/** Adds the mark of what a row said to the INSERT of its guard (`... VALUES (...)`, with @jobId): one statement, both or none. */
export function withWrittenMark(guard: { sql: string; params: Record<string, unknown> }, rowNumber: number, row: WrittenRow | null): { sql: string; params: Record<string, unknown> } {
  if (!row) return guard
  return {
    sql: `${guard.sql}, ('${placeOf(row)}', @content, (SELECT ${markSql('@rowNumber')} FROM import_jobs o WHERE o.id = @jobId), 1)`,
    params: { ...guard.params, content: contentOf(row), rowNumber },
  }
}

const MARKS_PER_STATEMENT = 5000
/** The same marks for rows that have no guard of this kind (stockSheetWritten.ts, unchanged counts). Noting them twice changes nothing. */
export async function markRowsWritten(db: D1Compat, jobId: string, rows: ReadonlyArray<{ rowNumber: number; row: WrittenRow }>): Promise<void> {
  for (let from = 0; from < rows.length; from += MARKS_PER_STATEMENT) {
    const marks = rows.slice(from, from + MARKS_PER_STATEMENT).map(({ rowNumber, row }) => [contentOf(row), rowNumber, placeOf(row)])
    await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
      SELECT json_extract(mark.value, '$[2]'), json_extract(mark.value, '$[0]'), ${markSql("json_extract(mark.value, '$[1]')")}, 1 FROM import_jobs o, json_each(@marks) mark WHERE o.id = @id`)
      .run({ id: jobId, marks: JSON.stringify(marks) })
  }
}

/** "Set exact count" rows that found their count already there: they are done as well, for this import and for the same row in another file. */
export async function noteUnchangedCounts(db: D1Compat, jobId: string, guardAction: string, results: readonly StockRow[], isOwn: (rowNumber: number) => boolean): Promise<void> {
  const rows = results.filter((result) => result.action === 'skip' && result.stockTarget && !result.known && !isOwn(result.rowNumber))
  if (!rows.length) return
  await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) SELECT @id, @action, 'row:' || CAST(value AS INTEGER), 1 FROM json_each(@rows)`)
    .run({ id: jobId, action: guardAction, rows: JSON.stringify(rows.map((result) => result.rowNumber)) })
  await markRowsWritten(db, jobId, rows.map((result) => ({ rowNumber: result.rowNumber, row: writtenRowOf('inventory', result)! })))
}

/** Marks of rows without a date say nothing after some days. A few at a time: the clean-up of old imports comes by again and again. */
export async function forgetUndatedMarks(db: D1Compat, atMost: number): Promise<void> {
  await db.prepare(`DELETE FROM import_stock_action_guards WHERE rowid IN (SELECT rowid FROM import_stock_action_guards WHERE job_id = '${UNDATED_MARKS}' AND guard_key < @before LIMIT ${atMost})`)
    .run({ before: undatedSince() })
}

/** The imports whose rows the person chose to write once more (POST /:id/approve, write_again). */
export const writeAgainOf = (policy: Record<string, unknown>): string[] => Array.isArray(policy.write_again) ? policy.write_again.map(String) : []

/**
 * Which of these rows another import wrote already, by their place in the list. Each written row answers for one row only, so a
 * file with one more equal row than before brings one new row.
 */
export async function findWrittenRows(db: D1Compat, job: { id: string; policy: Record<string, unknown> }, rows: ReadonlyArray<WrittenRow | null>): Promise<Map<number, WrittenBy>> {
  const known = new Map<number, WrittenBy>()
  const contents = [...new Set(rows.flatMap((row) => (row ? [contentOf(row)] : [])))]
  if (!contents.length) return known
  const marks = await db.prepare(`SELECT mark.action_key AS content, mark.guard_key AS mark, COALESCE(NULLIF(TRIM(u.name), ''), u.username, '') AS by
    FROM json_each(@contents) wanted CROSS JOIN import_stock_action_guards mark ON mark.job_id = CASE WHEN wanted.value LIKE '%:' THEN '${UNDATED_MARKS}' ELSE '${MARKS}' END AND mark.action_key = wanted.value
    LEFT JOIN users u ON u.id = CAST(substr(mark.guard_key, instr(mark.guard_key, '|') + 1) AS INTEGER)
    WHERE mark.guard_key > ${LAST_RESET_SQL} ORDER BY mark.guard_key`).all<{ content: string; mark: string; by: string }>({ contents: JSON.stringify(contents) })
  const again = writeAgainOf(job.policy)
  const since = undatedSince()
  const free = new Map<string, { ids: Set<string>; marks: Array<Omit<WrittenBy, 'ids'>> }>()
  const counted = new Set<string>()
  for (const { content, mark, by } of marks) {
    const [at, , id, line] = mark.split('|')
    const place = `${content}|${id}|${line}`
    if (id === job.id || again.includes(id) || counted.has(place) || (content.endsWith(':') && at < since)) continue
    counted.add(place)
    const same = free.get(content) ?? { ids: new Set(), marks: [] }
    free.set(content, same)
    same.ids.add(id)
    same.marks.push({ id, at: at.endsWith('Z') ? at : `${at}Z`, by })
  }
  rows.forEach((row, index) => {
    const same = row ? free.get(contentOf(row)) : undefined
    const by = same?.marks.pop()
    if (by) known.set(index, { ...by, ids: [...same!.ids] })
  })
  return known
}

export const rowWrittenBefore = (known: WrittenBy) => {
  const [date, person] = [businessTimeText(known.at), known.by]
  return { code: ROW_WRITTEN_BEFORE_CODE, params: { date, person }, message: `Already written by the import of ${date} (${person}). It is not written again.` }
}

/**
 * Takes the rows of a products or stock file that another import wrote already out of this one. `details`: the columns a products
 * file writes besides the stock. `shown`: the rows the step before applying showed as left out; they stay so, also when their
 * mark was forgotten since.
 */
export async function leaveOutWrittenRows(
  db: D1Compat, job: { id: string; type: string; policy: Record<string, unknown> }, results: readonly StockRow[], details: readonly string[],
  isOwn: (rowNumber: number) => boolean = () => false, shown: ReadonlyMap<number, WrittenBy> = new Map(),
): Promise<void> {
  const open = results.filter((result) => (['create', 'update'].includes(result.action) || (result.action === 'skip' && result.stockTarget)) && !isOwn(result.rowNumber))
  const found = await findWrittenRows(db, job, open.map((result) => writtenRowOf(job.type, result)))
  for (const [index, result] of open.entries()) {
    const known = shown.get(result.rowNumber) ?? found.get(index)
    if (!known) continue
    result.known = known
    // A count that is there now has nothing to leave out, whoever set it.
    if (result.action === 'skip') continue
    Object.assign(result, rowWrittenBefore(known))
    // A row that also changes details of its product, or names values that are not used, stays; only its stock was written.
    const writes = result.plannedMode === 'override_add' ? details : ['image_path']
    if (writes.some((column) => result.changes?.[column]) || result.unused?.length) Object.assign(result.data, { stock_quantity: 0, __stockGiven: 0 })
    else result.action = 'skip'
  }
}

const SHOWN_LEFT_OUT = 50
/** Rows that were left out when the file was written, though the step before applying still showed them as to be written. */
export async function leftOutSince(db: D1Compat, jobId: string): Promise<{ count: number; skipped: number; rows: Array<{ row: number; name: string; at: string; by: string }> } | null> {
  const rows = await db.staging.prepare(`SELECT done.row_number AS row, COALESCE(json_extract(done.result_json,'$.data.productName'), json_extract(done.result_json,'$.data.product_name'), json_extract(done.result_json,'$.data.name'), done.identifier, '') AS name,
      json_extract(done.result_json,'$.known.at') AS at, json_extract(done.result_json,'$.known.by') AS by, COUNT(*) OVER () AS n, SUM(done.action='skip') OVER () AS skipped
    FROM import_job_rows done JOIN import_job_rows shown ON shown.job_id=done.job_id AND shown.phase='analyze' AND shown.row_number=done.row_number
    WHERE done.job_id=@id AND done.phase='apply' AND json_extract(done.result_json,'$.known') IS NOT NULL AND json_extract(shown.result_json,'$.known') IS NULL
    ORDER BY done.row_number LIMIT ${SHOWN_LEFT_OUT}`).all<{ row: number; name: string; at: string; by: string; n: number; skipped: number }>({ id: jobId })
  return rows.length ? { count: Number(rows[0].n), skipped: Number(rows[0].skipped), rows: rows.map(({ row, name, at, by }) => ({ row, name: String(name), at, by })) } : null
}

/** The rows of this part of the file that the step before applying showed as left out. */
export async function readShownWrittenRows(db: D1Compat, jobId: string, rowNumbers: readonly number[]): Promise<Map<number, WrittenBy>> {
  if (!rowNumbers.length) return new Map()
  const rows = await db.staging.prepare(`SELECT row_number, json_extract(result_json,'$.known') AS known FROM import_job_rows
      WHERE job_id=@id AND phase='analyze' AND row_number IN (SELECT value FROM json_each(@rows)) AND json_extract(result_json,'$.known') IS NOT NULL`)
    .all<{ row_number: number; known: string }>({ id: jobId, rows: JSON.stringify(rowNumbers) })
  return new Map(rows.map((row) => [Number(row.row_number), JSON.parse(row.known) as WrittenBy]))
}
