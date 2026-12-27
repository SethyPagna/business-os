import { BUSINESS_UTC_OFFSET_MINUTES } from './businessDateWindow'
import type { D1Compat } from './db'

// The same file imported twice adds its stock twice. Each upload keeps a fingerprint in its import's policy, and a file that was
// already applied with the same action is applied again only after a yes. Imports are kept for some days, so that is how far back it sees.

/** Policy keys only the server writes. */
export const IMPORT_SAME_FILE_POLICY_KEYS = ['file_hash', 'same_file_confirmed'] as const

/**
 * `counted`: a counted stock sheet, which writes no line twice (stockSheetWritten.ts); it only has to wait while the other one is
 * `running`. `sales`: a sales file with sales that carry no receipt number, which would be booked again.
 */
export interface EarlierImport { id: string; at: string; by: string; counted?: true; running?: boolean; sales?: true }

export async function importFileHash(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const setting = (key: string) => `COALESCE(json_extract(o.policy_json, '$.${key}'), '')`

/** Another import `o` of this file and action that was confirmed after @since and wrote, or is about to write. */
const EARLIER_SQL = `o.id <> @id AND o.type = @type AND ${setting('file_hash')} = @hash AND @hash <> ''
  AND ${setting('inventory_action')} = @inventory_action AND ${setting('stock_action_mode')} = @stock_action_mode AND ${setting('import_mode')} = @import_mode
  AND ${setting('apply_authorized_at')} > @since AND o.status <> 'awaiting_review'
  AND (o.status NOT IN ('failed', 'cancelled', 'cancelling') OR o.processed_rows > 0)`

function sameFileParams(job: { id: string; type: string }, policy: Record<string, unknown>, since: string) {
  const text = (key: string) => String(policy[key] ?? '')
  return {
    id: job.id, type: job.type, hash: text('file_hash'), since,
    inventory_action: text('inventory_action'), stock_action_mode: text('stock_action_mode'), import_mode: text('import_mode'),
  }
}

/** The last import that applied the same file with the same action, or null. */
export async function earlierImportOfFile(db: D1Compat, job: { id: string; type: string }, policy: Record<string, unknown>): Promise<EarlierImport | null> {
  if (!policy.file_hash) return null
  const earlier = await db.prepare(`SELECT o.id, json_extract(o.policy_json, '$.apply_authorized_at') AS at, COALESCE(NULLIF(TRIM(u.name), ''), u.username, '') AS by, o.status
    FROM import_jobs o LEFT JOIN users u ON u.id = json_extract(o.policy_json, '$.apply_authorized_by_id')
    WHERE ${EARLIER_SQL} ORDER BY at DESC LIMIT 1`).get<EarlierImport & { status: string }>(sameFileParams(job, policy, ''))
  if (!earlier) return null
  const { status, ...seen } = earlier
  return job.type === 'stock_actions' && policy.stock_action_mode === 'reconcile'
    ? { ...seen, counted: true, running: !['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(status) } : seen
}

/** For the UPDATE that confirms an import: true while no other import of the same file was confirmed after the one the person saw. */
export function noNewerImportOfFile(job: { id: string; type: string }, policy: Record<string, unknown>, seen: EarlierImport | null): { sql: string; params: Record<string, unknown> } {
  return { sql: `NOT EXISTS (SELECT 1 FROM import_jobs o WHERE ${EARLIER_SQL})`, params: sameFileParams(job, policy, seen?.at ?? '') }
}

export function sameFileRefusal(earlier: EarlierImport) {
  const date = new Date(Date.parse(earlier.at) + BUSINESS_UTC_OFFSET_MINUTES * 60_000).toISOString().slice(0, 16).replace('T', ' ')
  return {
    error: `This file was already imported on ${date} by ${earlier.by}. Nothing was changed. Reload the page to look at it and confirm it again.`,
    code: 'import_same_file', params: { date, person: earlier.by }, confirm: { confirm_same_file: earlier.id },
  }
}
