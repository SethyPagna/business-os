import { businessTimeText, LAST_RESET_SQL } from './importSameFile'
import type { D1Compat } from './db'

// What the imports of this shop have written, row by row. People correct the one refused row and send the whole file again: the
// rows that were written then are known by what they say (product, branch, what is done, how much, the file's date), not by the
// file they stand in. They are left out and listed, and the person can have them written again.

/** The marks stand beside the guards of the imports, in the place of an import's id, so they stay when an import is deleted. */
export const MARKS = 'written_rows'
export const ROW_WRITTEN_BEFORE_CODE = 'import_row_written_before'
/** A row without a date says "now". A week later the same row is more likely a new delivery than the old file. */
const UNDATED_DAYS = 7

/** `date`: the day the file gives, or '' when it gives none. */
export interface WrittenRow { productId: number; branchId: number; kind: 'add' | 'remove' | 'sale' | 'count'; quantity: number; date: string }
/** `ids`: every import that wrote a row like this, the named one included. */
export interface WrittenBy { id: string; at: string; by: string; ids: string[] }

const contentOf = (row: WrittenRow) => [row.productId, row.branchId, row.kind, Math.round(row.quantity * 1e6) / 1e6, row.date.slice(0, 10)].join(':')
/** When and by whom the file was sent, the import and the row: the same however often the import is tried again. */
const markSql = (row: string) => `replace(o.created_at, ' ', 'T') || '|' || COALESCE(o.created_by_id, '') || '|' || o.id || '|' || CAST(${row} AS INTEGER)`

/** What a row of a products or stock file adds or takes away, or null. A row that states the stock itself is no such row. */
export function writtenRowOf(type: string, result: { action: string; existingId: unknown; plannedMode?: string; stockTarget?: unknown; data: Record<string, unknown> }): WrittenRow | null {
  const data = result.data
  const isProduct = type === 'products'
  const adds = isProduct ? result.action === 'create' || result.plannedMode === 'merge_stock' || result.plannedMode === 'override_add' : !result.stockTarget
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
    sql: `${guard.sql}, ('${MARKS}', @content, (SELECT ${markSql('@rowNumber')} FROM import_jobs o WHERE o.id = @jobId), 1)`,
    params: { ...guard.params, content: contentOf(row), rowNumber },
  }
}

const MARKS_PER_STATEMENT = 5000
/** The same marks for rows whose own writer left a seal (stockSheetWritten.ts). Noting them twice changes nothing. */
export async function markRowsWritten(db: D1Compat, jobId: string, rows: ReadonlyArray<{ rowNumber: number; row: WrittenRow }>): Promise<void> {
  for (let from = 0; from < rows.length; from += MARKS_PER_STATEMENT) {
    const marks = rows.slice(from, from + MARKS_PER_STATEMENT).map(({ rowNumber, row }) => [contentOf(row), rowNumber])
    await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
      SELECT '${MARKS}', json_extract(mark.value, '$[0]'), ${markSql("json_extract(mark.value, '$[1]')")}, 1 FROM import_jobs o, json_each(@marks) mark WHERE o.id = @id`)
      .run({ id: jobId, marks: JSON.stringify(marks) })
  }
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
    FROM json_each(@contents) wanted CROSS JOIN import_stock_action_guards mark ON mark.job_id = '${MARKS}' AND mark.action_key = wanted.value
    LEFT JOIN users u ON u.id = CAST(substr(mark.guard_key, instr(mark.guard_key, '|') + 1) AS INTEGER)
    WHERE mark.guard_key > ${LAST_RESET_SQL} ORDER BY mark.guard_key`).all<{ content: string; mark: string; by: string }>({ contents: JSON.stringify(contents) })
  const again = writeAgainOf(job.policy)
  const undatedSince = new Date(Date.now() - UNDATED_DAYS * 86_400_000).toISOString()
  const free = new Map<string, { ids: Set<string>; marks: Array<Omit<WrittenBy, 'ids'>> }>()
  for (const { content, mark, by } of marks) {
    const [at, , id] = mark.split('|')
    if (id === job.id || again.includes(id) || (content.endsWith(':') && at < undatedSince)) continue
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

interface JudgedRow { rowNumber: number; action: string; existingId: unknown; plannedMode?: string; code?: string; params?: Record<string, string | number>; message: string | null; data: Record<string, unknown>; known?: WrittenBy }
/** Takes the rows of a products or stock file that another import wrote already out of this one. */
export async function leaveOutWrittenRows(db: D1Compat, job: { id: string; type: string; policy: Record<string, unknown> }, results: readonly JudgedRow[], isOwn: (rowNumber: number) => boolean = () => false): Promise<void> {
  const open = results.filter((result) => ['create', 'update'].includes(result.action) && !isOwn(result.rowNumber))
  for (const [index, by] of await findWrittenRows(db, job, open.map((result) => writtenRowOf(job.type, result)))) {
    const result = open[index]
    Object.assign(result, { known: by, ...rowWrittenBefore(by) })
    // A row that also writes details of its product keeps them; only its stock was written.
    if (result.plannedMode === 'override_add' || result.data.image_path) Object.assign(result.data, { stock_quantity: 0, __stockGiven: 0 })
    else result.action = 'skip'
  }
}
