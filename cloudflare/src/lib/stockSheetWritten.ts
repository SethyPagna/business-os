import type { D1Compat } from './db'
import { keepFileInHistory, lastUseOfFile } from './importSameFile'
import type { StockActionPlan } from './stockActionResolver'

// What a stock sheet has already written, row by row and branch by branch. Retry and Resume read the file again, and the same
// file can be sent a second time: a row that is written is then done, whatever was sold since, and is not measured again.

const WRITTEN = 'stock_sheet_written'
/** The guards of the rows a stock sheet lowers (importEngine.ts planStockSheetLowering). */
export const STOCK_SHEET_LOWER_ACTION = 'stock_sheet_lower'

const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
/** Rows sort as text, so a window of rows is one range of the key. */
const rowKey = (rowNumber: number) => String(rowNumber).padStart(9, '0')

/**
 * Notes what the last run of an import wrote, before its rows are cleared for a new one. The proof is the seal each write
 * left; a row that had nothing to change is done as well, once the rows it was measured against are.
 */
export async function noteWrittenSheetRows(db: D1Compat, jobId: string): Promise<void> {
  const rows = await db.staging.prepare(`SELECT row_number, action, json_extract(result_json,'$.data.plan') AS plan FROM import_job_rows
      WHERE job_id=@id AND phase='apply' AND json_type(result_json,'$.data.plan')='object'`).all<{ row_number: number; action: string; plan: string }>({ id: jobId })
  if (!rows.length) return
  const seals = new Set((await db.prepare(`SELECT action_key AS seal FROM import_stock_action_commits WHERE job_id=@id AND status='applied'
      UNION ALL SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key=@lower`).all<{ seal: string }>({ id: jobId, lower: STOCK_SHEET_LOWER_ACTION })).map((row) => row.seal))
  const byNumber = new Map(rows.map((row) => [Number(row.row_number), { action: row.action, plan: JSON.parse(row.plan) as StockActionPlan }]))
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
  for (const [rowNumber, { plan }] of byNumber) {
    for (const branchId of new Set([...plan.branchActions.map((step) => step.branchId), ...(plan.settled ?? [])])) {
      if (plan.settled?.includes(branchId) || isWhole(rowNumber) || isAdded(rowNumber, branchId)) written.push(`${rowKey(rowNumber)}:${branchId}`)
    }
  }
  await markWritten(db, jobId, written)
}

async function markWritten(db: D1Compat, jobId: string, written: readonly string[]): Promise<void> {
  if (!written.length) return
  await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) SELECT @id, @action, value, 1 FROM json_each(@written)`)
    .run({ id: jobId, action: WRITTEN, written: JSON.stringify(written) })
}

/** The same counted file was applied by another import before: what that one wrote counts as written here too. */
export async function takeOverWrittenSheetRows(db: D1Compat, jobId: string): Promise<void> {
  const job = await db.prepare('SELECT type, policy_json FROM import_jobs WHERE id=@id').get<{ type: string; policy_json: string | null }>({ id: jobId })
  let policy: Record<string, unknown> = {}
  try { policy = JSON.parse(job?.policy_json || '{}') ?? {} } catch { /* no policy, no earlier import */ }
  const last = policy.stock_action_mode === 'reconcile' ? await lastUseOfFile(db, { id: jobId, type: String(job?.type) }, policy) : null
  if (!last) return
  if (last.written) return markWritten(db, jobId, rowsOfRanges(last.written))
  await noteWrittenSheetRows(db, last.earlier.id)
  await db.prepare(`INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
      SELECT @id, action_key, guard_key, 1 FROM import_stock_action_guards WHERE job_id=@earlier AND action_key=@action`).run({ id: jobId, earlier: last.earlier.id, action: WRITTEN })
}

/** Before an import and its ledgers are deleted: the same file must still be known, with the rows a counted sheet wrote. */
export async function keepImportInHistory(db: D1Compat, jobId: string, type: string): Promise<void> {
  if (type !== 'stock_actions') return keepFileInHistory(db, jobId, '')
  await noteWrittenSheetRows(db, jobId)
  const noted = await db.prepare('SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key=@action ORDER BY guard_key').all<{ guard_key: string }>({ id: jobId, action: WRITTEN })
  await keepFileInHistory(db, jobId, rangesOfRows(noted.map((row) => row.guard_key)))
}

/** The noted rows as one short text, `branch:2-20,22;branch:...`, and back. */
function rangesOfRows(keys: readonly string[]): string {
  const byBranch = new Map<string, Array<[number, number]>>()
  for (const key of keys) {
    const [row, branch] = [Number(key.split(':')[0]), key.split(':')[1]]
    const ranges = byBranch.get(branch) ?? []
    byBranch.set(branch, ranges)
    const last = ranges[ranges.length - 1]
    if (last && last[1] + 1 === row) last[1] = row
    else ranges.push([row, row])
  }
  return [...byBranch].map(([branch, ranges]) => `${branch}:${ranges.map(([from, to]) => from === to ? from : `${from}-${to}`).join(',')}`).join(';')
}
const rowsOfRanges = (text: string) => text.split(';').flatMap((part) => {
  const [branch, ranges] = part.split(':')
  return ranges.split(',').flatMap((range) => {
    const [from, to] = range.split('-').map(Number)
    return Array.from({ length: (to ?? from) - from + 1 }, (_, at) => `${rowKey(from + at)}:${branch}`)
  })
})

/** `${row}:${branch}` of what is noted, for these rows of the file. */
export async function readWrittenSheetRows(db: D1Compat, jobId: string, rowNumbers: readonly number[]): Promise<ReadonlySet<string>> {
  if (!rowNumbers.length) return new Set()
  const bounds = rowNumbers.reduce(([first, last], row) => [Math.min(first, row), Math.max(last, row)], [Infinity, 0])
  const noted = await db.prepare('SELECT guard_key FROM import_stock_action_guards WHERE job_id=@id AND action_key=@action AND guard_key>=@first AND guard_key<@after')
    .all<{ guard_key: string }>({ id: jobId, action: WRITTEN, first: rowKey(bounds[0]), after: rowKey(bounds[1] + 1) })
  return new Set(noted.map((row) => row.guard_key.replace(/^0+/, '')))
}
