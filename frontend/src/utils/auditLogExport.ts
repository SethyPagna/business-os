import { readAllByCursor, type ExportRequest } from './exportSteps.ts'

/** A hundred requests of a hundred entries. */
export const AUDIT_EXPORT_MAX_ROWS = 10_000

type Page<T> = { items?: T[]; nextCursor?: string | null; hasMore?: boolean; partial?: boolean }

/**
 * Every entry the activity log's filters match, page by page to the server's last one. Over `max` it throws `overLimit` instead
 * of handing over the newest ones. The server counts no total: its own "no more" is what shows the walk is whole.
 */
export async function readAllAuditRows<T extends { id?: string | number | null }>(
  readPage: (cursor: string | null, signal: AbortSignal) => Promise<Page<T>>,
  options: Pick<ExportRequest, 'signal' | 'onProgress'>,
  { max = AUDIT_EXPORT_MAX_ROWS, overLimit }: { max?: number; overLimit: string },
): Promise<{ rows: T[]; total: number; stopped: boolean }> {
  let read = 0
  let unreadable = false
  const answer = await readAllByCursor<T>(async (cursor, signal) => {
    const page = await readPage(cursor, signal)
    const rows = page.items || []
    read += rows.length
    if (read > max || (read === max && page.hasMore)) throw new Error(overLimit)
    if (page.partial || (page.hasMore && !page.nextCursor)) unreadable = true
    return { rows, next: unreadable || !page.hasMore ? null : page.nextCursor! }
  }, (row) => String(row.id), options)
  const stopped = answer.stopped || unreadable
  return { rows: answer.rows, total: stopped ? Number.NaN : answer.rows.length, stopped }
}
