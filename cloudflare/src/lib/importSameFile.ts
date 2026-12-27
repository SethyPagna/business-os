import { BUSINESS_UTC_OFFSET_MINUTES } from './businessDateWindow'
import type { D1Compat } from './db'

// Rows that add, take away or count stock are known one by one (importRowsWritten.ts), and receipts by their number. For the rest (a
// file that sets the stock, sales without a number, rows without a date after some days) the whole file is known by a fingerprint in
// its import's policy: what already wrote something is applied again only after a yes. What counts is what the first import wrote,
// not the state it is in now: it may wait again after Retry, or be cancelled or deleted. A deleted one leaves its line in the history.

/** Policy keys only the server writes. */
export const IMPORT_SAME_FILE_POLICY_KEYS = ['file_hash', 'same_file_confirmed', 'wrote_before', 'write_again'] as const

/**
 * `counted`: a counted stock sheet, whose rows are known; it only has to wait while the other one is `running`.
 * `sales`: a sales file with sales that carry no receipt number, which would be booked again.
 */
export interface EarlierImport { id: string; at: string; by: string; counted?: true; running?: boolean; sales?: true }

type ImportOfFile = { id: string; type: string }

export async function importFileHash(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const setting = (key: string) => `COALESCE(json_extract(o.policy_json, '$.${key}'), '')`
const ACTION_KEYS = ['inventory_action', 'stock_action_mode', 'import_mode'] as const
// One name for a file and what is done with it, in SQL (for the import "o") and in code.
const FILE_KEY_SQL = `'file:' || o.type || ':' || ${ACTION_KEYS.map(setting).join(" || ':' || ")} || ':' || ${setting('file_hash')}`
const fileKeyOf = (job: ImportOfFile, policy: Record<string, unknown>) => ['file', job.type, ...ACTION_KEYS.map((key) => String(policy[key] ?? '')), String(policy.file_hash ?? '')].join(':')

const SETTLED = "('awaiting_review', 'completed', 'completed_with_errors', 'failed', 'cancelled')"
// The import "o" wrote something, or is writing now. The ledgers of its writes outlive Retry; the count of its rows does not.
const WROTE_SQL = `(o.status NOT IN ${SETTLED} OR COALESCE(o.processed_rows, 0) > 0 OR json_extract(o.policy_json, '$.wrote_before') = 1
    OR EXISTS (SELECT 1 FROM import_stock_action_commits w WHERE w.job_id = o.id AND w.status = 'applied')
    OR EXISTS (SELECT 1 FROM import_stock_action_guards w WHERE w.job_id = o.id)
    OR EXISTS (SELECT 1 FROM import_sales_commits w WHERE w.job_id = o.id AND w.status = 'applied'))`

// What was written before the shop's stock or sales were reset is gone, so the file is new again. A reset of contacts or loyalty points alone is none.
export const LAST_RESET_SQL = `COALESCE((SELECT MAX(replace(r.created_at, ' ', 'T')) FROM audit_logs r
    WHERE r.action = 'factory_reset' OR (r.action = 'reset_data' AND json_extract(r.details, '$.mode') IN ('sales', 'products', 'all'))), '')`
// Another import of this file and action that was confirmed after @since and wrote, or is about to write; then the same of a deleted one.
const EARLIER_JOB = `FROM import_jobs o LEFT JOIN users u ON u.id = json_extract(o.policy_json, '$.apply_authorized_by_id')
  WHERE o.id <> @id AND o.type = @type AND ${setting('file_hash')} <> '' AND ${FILE_KEY_SQL} = @file AND ${setting('apply_authorized_at')} > MAX(@since, ${LAST_RESET_SQL}) AND ${WROTE_SQL}`
const EARLIER_LINE = `FROM audit_logs a WHERE a.entity = 'import_job' AND a.entity_id = @file AND json_extract(a.details, '$.jobId') <> @id AND json_extract(a.details, '$.at') > MAX(@since, ${LAST_RESET_SQL})`

const sameFileParams = (job: ImportOfFile, policy: Record<string, unknown>, since: string) => ({ id: job.id, type: job.type, file: fileKeyOf(job, policy), since })

/** The last import that wrote the same file with the same action, or null. */
export async function lastUseOfFile(db: D1Compat, job: ImportOfFile, policy: Record<string, unknown>): Promise<EarlierImport | null> {
  if (!policy.file_hash) return null
  const last = await db.prepare(`SELECT o.id AS id, json_extract(o.policy_json, '$.apply_authorized_at') AS at, COALESCE(NULLIF(TRIM(u.name), ''), u.username, '') AS by,
      o.status NOT IN ${SETTLED} AS running ${EARLIER_JOB}
    UNION ALL SELECT json_extract(a.details, '$.jobId'), json_extract(a.details, '$.at'), json_extract(a.details, '$.by'), 0 ${EARLIER_LINE}
    ORDER BY at DESC LIMIT 1`).get<{ id: string; at: string; by: string; running: number }>(sameFileParams(job, policy, ''))
  if (!last) return null
  const seen = { id: last.id, at: last.at, by: last.by }
  return job.type === 'stock_actions' && policy.stock_action_mode === 'reconcile' ? { ...seen, counted: true, running: Boolean(last.running) } : seen
}

/** For the UPDATE that confirms an import: true while no other import of the same file was confirmed after the one the person saw. */
export function noNewerImportOfFile(job: ImportOfFile, policy: Record<string, unknown>, seen: EarlierImport | null): { sql: string; params: Record<string, unknown> } {
  return { sql: `NOT EXISTS (SELECT 1 ${EARLIER_JOB}) AND NOT EXISTS (SELECT 1 ${EARLIER_LINE})`, params: sameFileParams(job, policy, seen?.at ?? '') }
}

/** Before an import is deleted, what it did with its file goes to the history, once. An import that wrote nothing leaves no line. */
export async function keepFileInHistory(db: D1Compat, jobId: string): Promise<void> {
  await db.prepare(`INSERT INTO audit_logs (user_id, user_name, action, entity, entity_id, details, table_name, record_id)
    SELECT u.id, COALESCE(NULLIF(TRIM(u.name), ''), u.username, ''), 'import_file_kept', 'import_job', ${FILE_KEY_SQL},
      json_object('jobId', o.id, 'at', json_extract(o.policy_json, '$.apply_authorized_at'), 'by', COALESCE(NULLIF(TRIM(u.name), ''), u.username, '')), 'import_job', o.id
    FROM import_jobs o LEFT JOIN users u ON u.id = json_extract(o.policy_json, '$.apply_authorized_by_id')
    WHERE o.id = @id AND ${setting('file_hash')} <> '' AND ${setting('apply_authorized_at')} <> '' AND ${WROTE_SQL}
      AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity = 'import_job' AND a.entity_id = ${FILE_KEY_SQL} AND json_extract(a.details, '$.jobId') = o.id)`)
    .run({ id: jobId })
}

/** A moment as the shop reads it, `YYYY-MM-DD HH:MM`. */
export const businessTimeText = (at: string) => new Date(Date.parse(at) + BUSINESS_UTC_OFFSET_MINUTES * 60_000).toISOString().slice(0, 16).replace('T', ' ')

export function sameFileRefusal(earlier: EarlierImport) {
  const date = businessTimeText(earlier.at)
  return {
    error: `This file was already imported on ${date} by ${earlier.by}. Nothing was changed. Reload the page to look at it and confirm it again.`,
    code: 'import_same_file', params: { date, person: earlier.by }, confirm: { confirm_same_file: earlier.id },
  }
}
