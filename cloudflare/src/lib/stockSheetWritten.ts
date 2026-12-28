import type { D1Compat } from './db'
import { markRowsWritten, type WrittenRow } from './importRowsWritten'
import { businessTimeText, keepFileInHistory } from './importSameFile'
import type { UnifiedStockResolvedRow } from './stockActionImport'
import { parseStockAction, type StockActionPlan } from './stockActionResolver'

// What a stock sheet has already written, row by row and branch by branch. Retry and Resume read the file again: a row that is
// written is then done, whatever was sold since, and is not measured again. The same rows in another file: importRowsWritten.ts.

const WRITTEN = 'stock_sheet_written'
/** The guards of the rows a stock sheet lowers (importEngine.ts planStockSheetLowering). */
export const STOCK_SHEET_LOWER_ACTION = 'stock_sheet_lower'

export const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
/** Rows sort as text, so a window of rows is one range of the key. */
const rowKey = (rowNumber: number) => String(rowNumber).padStart(9, '0')

/** What a row of a sheet says about each branch: the count it states, or what came in or was sold. */
export function sheetRowContents(row: Pick<UnifiedStockResolvedRow, 'branchRefs' | 'action' | 'date'>, productId: number | null, counted: boolean): WrittenRow[] {
  if (!productId) return []
  const kind = counted ? 'count' : parseStockAction(row.action).kind === 'sale' ? 'sale' : 'add'
  const byBranch = new Map<number, number>()
  for (const ref of row.branchRefs) if (ref.branchId > 0) byBranch.set(ref.branchId, (byBranch.get(ref.branchId) ?? 0) + ref.value)
  return [...byBranch].filter(([, quantity]) => counted || quantity > 0).map(([branchId, quantity]) => ({ productId, branchId, kind, quantity, date: row.date }))
}

/**
 * Notes what the last run of an import wrote, before its rows are cleared for a new one. The proof is the seal each write
 * left; a row that had nothing to change is done as well, once the rows it was measured against are.
 */
export async function noteWrittenSheetRows(db: D1Compat, jobId: string): Promise<void> {
  const rows = await db.staging.prepare(`SELECT row_number, action, json_extract(result_json,'$.existingId') AS product_id, json_extract(result_json,'$.data.plan') AS plan,
      json_extract(result_json,'$.data.branchRefs') AS branch_refs, json_extract(result_json,'$.data.action') AS said, json_extract(result_json,'$.data.date') AS day, json_extract(result_json,'$.data.knownBranches') AS known
    FROM import_job_rows WHERE job_id=@id AND phase='apply' AND json_type(result_json,'$.data.plan')='object'`)
    .all<{ row_number: number; action: string; product_id: number | null; plan: string; branch_refs: string | null; said: string | null; day: string | null; known: string | null }>({ id: jobId })
  if (!rows.length) return
  const seals = new Set((await db.prepare(`SELECT action_key AS seal FROM import_stock_action_commits WHERE job_id=@id AND status='applied'
      UNION ALL SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key=@lower
      UNION ALL SELECT 'mode:' || COALESCE(json_extract(policy_json,'$.stock_action_mode'),'') FROM import_jobs WHERE id=@id`).all<{ seal: string }>({ id: jobId, lower: STOCK_SHEET_LOWER_ACTION })).map((row) => row.seal))
  const byNumber = new Map(rows.map((row) => [Number(row.row_number), { row, action: row.action, plan: JSON.parse(row.plan) as StockActionPlan }]))
  const soldSeals = new Map<string, string>()
  for (const { plan } of byNumber.values()) {
    if (plan.saleGroupKey && !soldSeals.has(plan.saleGroupKey)) soldSeals.set(plan.saleGroupKey, `sale:${(await sha256Hex(plan.saleGroupKey)).slice(0, 32)}`)
  }
  const isAdded = (rowNumber: number, branchId: number) => seals.has(`row:${rowNumber}:add:branch:${branchId}`)
  const wholeRows = new Map<number, boolean>()
  const isWhole = (rowNumber: number): boolean => {
    const known = wholeRows.get(rowNumber)
    const row = byNumber.get(rowNumber)
    if (known != null || !row) return known ?? false
    const { action, plan } = row
    const adds = plan.branchActions.filter((step) => step.direction === 'add' && step.quantity > 0)
    const whole = seals.has(`row:${rowNumber}:0`) || (adds.length > 0 && adds.every((step) => isAdded(rowNumber, step.branchId)))
      || (action !== 'error' && (plan.kind === 'noop' ? (plan.follows ?? []).every(isWhole) : plan.saleGroupKey != null && seals.has(soldSeals.get(plan.saleGroupKey)!)))
    wholeRows.set(rowNumber, whole)
    return whole
  }
  const written: string[] = []
  const marks: Array<{ rowNumber: number; row: WrittenRow }> = []
  for (const [rowNumber, { row, plan }] of byNumber) {
    // What was left out because another import wrote it belongs to that one.
    const known: number[] = JSON.parse(row.known ?? '[]')
    const done = new Set([...plan.branchActions.map((step) => step.branchId), ...(plan.settled ?? [])]
      .filter((branchId) => !known.includes(branchId) && (plan.settled?.includes(branchId) || isWhole(rowNumber) || isAdded(rowNumber, branchId))))
    for (const branchId of done) written.push(`${rowKey(rowNumber)}:${branchId}`)
    const contents = sheetRowContents({ branchRefs: JSON.parse(row.branch_refs ?? '[]'), action: row.said ?? '', date: row.day ?? '' }, row.product_id, seals.has('mode:reconcile'))
    for (const content of contents) if (done.has(content.branchId)) marks.push({ rowNumber, row: content })
  }
  if (written.length) {
    await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) SELECT @id, @action, value, 1 FROM json_each(@written)`)
      .run({ id: jobId, action: WRITTEN, written: JSON.stringify(written) })
  }
  await markRowsWritten(db, jobId, marks)
}

/** A finished sheet has noted its rows. One that was stopped or cancelled, or waits after Retry, may not have: that is done before another file is read. */
export async function noteUnfinishedSheets(db: D1Compat, jobId: string): Promise<void> {
  const sheets = await db.prepare(`SELECT id FROM import_jobs WHERE type='stock_actions' AND id<>@id AND status NOT IN ('pending','completed','completed_with_errors')
      AND json_extract(policy_json,'$.apply_authorized_at') IS NOT NULL`).all<{ id: string }>({ id: jobId })
  for (const sheet of sheets) await noteWrittenSheetRows(db, sheet.id)
}

// A sheet looks for the rows of other sheets when it starts to write and notes its own at its end, so two are never written at one
// time. One that failed and is being tried again holds its lease; one without a sign of life for so many minutes has died.
const writingSheet = (stalledMinutes: number) => `FROM import_jobs o WHERE o.type = 'stock_actions' AND o.id <> @id AND json_extract(o.policy_json, '$.apply_authorized_at') IS NOT NULL
    AND (o.status IN ('approved', 'applying', 'cancelling') OR (o.status = 'failed' AND o.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))
    AND o.updated_at >= datetime('now', '-${stalledMinutes} minutes')`

/** For the UPDATE that confirms a sheet (@id): true while no other one is being written. */
export const noOtherSheetWriting = (stalledMinutes: number) => `NOT EXISTS (SELECT 1 ${writingSheet(stalledMinutes)})`

/** The answer to the person whose sheet has to wait, or null: who imports which file, and since when. */
export async function otherSheetWriting(db: D1Compat, jobId: string, stalledMinutes: number) {
  const other = await db.prepare(`SELECT json_extract(o.policy_json, '$.apply_authorized_at') AS at,
      (SELECT COALESCE(NULLIF(TRIM(u.name), ''), u.username) FROM users u WHERE u.id = json_extract(o.policy_json, '$.apply_authorized_by_id')) AS by,
      (SELECT f.original_name FROM import_job_files f WHERE f.job_id = o.id AND f.kind = 'csv' ORDER BY f.id DESC LIMIT 1) AS file
    ${writingSheet(stalledMinutes)} ORDER BY at DESC LIMIT 1`).get<{ at: string; by: string | null; file: string | null }>({ id: jobId })
  if (!other) return null
  const params = { person: other.by ?? '', file: other.file ?? '', date: businessTimeText(other.at) }
  return {
    error: `${params.person} is importing the stock sheet ${params.file} since ${params.date}. Nothing was changed. Wait until it is finished, then confirm again.`,
    code: 'import_sheet_running', params,
  }
}

/** Before an import and its ledgers are deleted: its file and its rows must still be known. */
export async function keepImportInHistory(db: D1Compat, jobId: string, type: string): Promise<void> {
  if (type === 'stock_actions') await noteWrittenSheetRows(db, jobId)
  await keepFileInHistory(db, jobId)
}

/** `${row}:${branch}` of what is noted, for these rows of the file. */
export async function readWrittenSheetRows(db: D1Compat, jobId: string, rowNumbers: readonly number[]): Promise<ReadonlySet<string>> {
  if (!rowNumbers.length) return new Set()
  const bounds = rowNumbers.reduce(([first, last], row) => [Math.min(first, row), Math.max(last, row)], [Infinity, 0])
  const noted = await db.prepare('SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key=@action AND guard_key>=@first AND guard_key<@after')
    .all<{ guard_key: string }>({ id: jobId, action: WRITTEN, first: rowKey(bounds[0]), after: rowKey(bounds[1] + 1) })
  return new Set(noted.map((row) => row.guard_key.replace(/^0+/, '')))
}
